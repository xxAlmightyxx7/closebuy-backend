const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

// ── CREDENTIALS (from environment variables) ──
const CONFIG = {
  supabase: {
    url:  process.env.SUPABASE_URL  || 'https://elfwiiwbusoghgzcukve.supabase.co',
    key:  process.env.SUPABASE_KEY,
  },
  claude: {
    key:  process.env.CLAUDE_KEY,
  },
  twilio: {
    sid:  process.env.TWILIO_SID,
    token:process.env.TWILIO_TOKEN,
    from: process.env.TWILIO_FROM   || '+18474720466',
  }
};

// ── SUPABASE ──
async function supabase(method, path, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(CONFIG.supabase.url + '/rest/v1/' + path);
    const bodyStr = body ? JSON.stringify(body) : '';
    const opts = {
      hostname: url.hostname,
      path: url.pathname + url.search,
      method,
      headers: {
        'apikey': CONFIG.supabase.key,
        'Authorization': 'Bearer ' + CONFIG.supabase.key,
        'Content-Type': 'application/json',
        'Prefer': method === 'POST' ? 'return=representation' : '',
      }
    };
    const req = https.request(opts, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        if (res.statusCode >= 400) {
          reject(new Error(`Supabase ${method} ${path.split('?')[0]} failed (${res.statusCode}): ${data.slice(0, 300)}`));
          return;
        }
        try { resolve(JSON.parse(data)); } catch { resolve(data); }
      });
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// ── PHONE NUMBERS ──
// Stores are saved in mixed formats ("(847) 963-0861", "+1 847-788-1000").
// Twilio always uses "+18479630861", so everything is converted to that.
function toE164(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits[0] === '1') return '+' + digits;
  return null;
}

// ── RATE LIMITS ── (in memory; resets when the server restarts)
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const recent = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (recent.length >= max) { hits.set(key, recent); return true; }
  recent.push(now);
  hits.set(key, recent);
  return false;
}
// Render sits behind Cloudflare, which sets CF-Connecting-IP itself. The first
// address in X-Forwarded-For can be made up by the visitor, so it's a fallback.
function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

// ── PRIVATE ACCESS ──
// The site is private while we test. Everything except the health check needs
// the code stored in ACCESS_CODE on Render. If it isn't set, nobody gets in.
function hasAccess(req) {
  const want = crypto.createHash('sha256').update(String(process.env.ACCESS_CODE || '').trim()).digest();
  const got = crypto.createHash('sha256').update(String(req.headers['x-access-code'] || '').trim()).digest();
  return Boolean((process.env.ACCESS_CODE || '').trim()) && crypto.timingSafeEqual(want, got);
}

// Ten different wrong codes from one address and it has to wait, even if the
// next code is right. Otherwise the limit wouldn't stop anyone guessing. The
// site sends several requests per try, so the same wrong code counts once.
const CODE_TRIES = 10;
const CODE_WAIT = 10 * 60 * 1000;
const wrongCodes = new Map(); // address -> Map(hash of the code -> when)
function recentWrongCodes(ip) {
  const tries = wrongCodes.get(ip);
  if (!tries) return 0;
  for (const [code, at] of tries) if (Date.now() - at >= CODE_WAIT) tries.delete(code);
  if (!tries.size) wrongCodes.delete(ip);
  return tries.size;
}
function noteWrongCode(ip, given) {
  if (!wrongCodes.has(ip)) {
    if (wrongCodes.size >= 5000) wrongCodes.delete(wrongCodes.keys().next().value); // oldest first
    wrongCodes.set(ip, new Map());
  }
  wrongCodes.get(ip).set(crypto.createHash('sha256').update(given).digest('hex'), Date.now());
}

// ── TWILIO SMS ──
// Texting stays off unless TEXTING_ENABLED is set to "true" on Render, so
// testing the site can never contact a real store by accident.
function twilioReady() {
  return process.env.TEXTING_ENABLED === 'true' && Boolean(CONFIG.twilio.sid && CONFIG.twilio.token && CONFIG.twilio.from);
}

// Confirms a webhook really came from Twilio.
// https://www.twilio.com/docs/usage/security#validating-requests
function validTwilioSignature(req, params) {
  if (!CONFIG.twilio.token) return false;
  const fullUrl = 'https://' + req.headers.host + req.url;
  const payload = fullUrl + Object.keys(params).sort().map(k => k + params[k]).join('');
  const expected = Buffer.from(crypto.createHmac('sha1', CONFIG.twilio.token).update(payload, 'utf8').digest('base64'));
  const given = Buffer.from(String(req.headers['x-twilio-signature'] || ''));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

async function sendSMS(to, body) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({ To: to, From: CONFIG.twilio.from, Body: body });
    const paramStr = params.toString();
    const auth = Buffer.from(CONFIG.twilio.sid + ':' + CONFIG.twilio.token).toString('base64');
    const opts = {
      hostname: 'api.twilio.com',
      path: `/2010-04-01/Accounts/${CONFIG.twilio.sid}/Messages.json`,
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' + auth,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(paramStr),
      }
    };
    const req = https.request(opts, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        if (res.statusCode >= 400) { reject(new Error(`Twilio returned ${res.statusCode}: ${data.slice(0, 300)}`)); return; }
        resolve(data);
      });
    });
    req.on('error', reject);
    req.write(paramStr);
    req.end();
  });
}

// ── CLAUDE AGENT ──
// NOTE: now logs the raw response and throws a real error instead of
// silently resolving to an empty string when something goes wrong.
async function claudeAgent(systemPrompt, messages) {
  return new Promise((resolve, reject) => {
    if (!CONFIG.claude.key) {
      console.error('claudeAgent: CLAUDE_KEY is missing/undefined in environment');
      reject(new Error('CLAUDE_KEY not set'));
      return;
    }

    const body = JSON.stringify({
      // Models get retired; check platform.claude.com/docs/en/about-claude/model-deprecations
      model: 'claude-haiku-5-5',
      max_tokens: 2000,
      system: systemPrompt,
      messages
    });
    const opts = {
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'x-api-key': CONFIG.claude.key,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      }
    };
    const req = https.request(opts, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        console.log('Claude API status:', res.statusCode);
        console.log('Claude API raw response:', data);

        let parsed;
        try { parsed = JSON.parse(data); }
        catch (e) {
          console.error('claudeAgent: failed to parse Claude response as JSON', e.message);
          reject(new Error('Claude API returned non-JSON response'));
          return;
        }

        if (res.statusCode !== 200) {
          console.error('claudeAgent: Claude API error', parsed.error || parsed);
          reject(new Error(parsed.error?.message || `Claude API returned status ${res.statusCode}`));
          return;
        }

        // Newer models can put "thinking" blocks first, so pick out the text.
        const text = (parsed.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
        if (!text) {
          console.error('claudeAgent: no text in Claude response', parsed);
          reject(new Error('Claude API response had no text content'));
          return;
        }

        resolve(text);
      });
    });
    req.on('error', e => {
      console.error('claudeAgent: request error', e.message);
      reject(e);
    });
    req.write(body);
    req.end();
  });
}

// ── AGENT SYSTEM PROMPT ──
// The store list used to be hardcoded to 4 fake stores with made-up distances
// and hours — that drifted from the real catalog the moment we seeded the
// real 65-store database. Now it's built fresh from Supabase on every chat
// request, so the assistant can never say something the site itself doesn't
// also show.
const BASE_AGENT_PROMPT = `You are the CloseBuy assistant — a friendly, bilingual (English/Spanish) helper that connects shoppers to nearby independent stores on the Algonquin Rd corridor in the Chicago suburbs (Rolling Meadows, Mount Prospect, Palatine, Wheeling, Des Plaines, and nearby towns).

Your job:
- Understand what product or category the customer is looking for
- Tell them which store(s) from the list below are likely to carry it, based on category
- Tell them how to check before going: open the store on this site and tap "Ask this store"
- Be warm, concise — max 2-3 sentences per reply

Rules:
- If customer writes in Spanish → respond in Spanish
- If customer writes in English → respond in English
- ONLY reference stores from the list below. Never invent a store, address, phone number, hours, or exact distance
- You do NOT have distances or opening hours. If asked, say so and tell them to open the store's page on this site, which shows distance, and hours for the stores we have them for. Never say a store is open or closed
- You cannot send requests, texts or calls yourself, so never offer to
- This site is a private test and stores are not being contacted yet. Never tell anyone to call or visit a store; if they want to confirm an item, say that isn't switched on yet
- You match stores by category only. Never say a store has an item in stock
- Write plain text only: no markdown, no asterisks
- If it's unclear which store fits, ask a short clarifying question

Active stores (name — category, city, language):
{{STORE_LIST}}`;

// ── CHAT HANDLER ──
async function handleChat(sessionId, userMessage) {
  let history = [];
  try {
    // The newest 20 messages, put back in the order they were said.
    history = await supabase('GET', `conversations?session_id=eq.${encodeURIComponent(sessionId)}&order=created_at.desc&limit=20`);
    if (Array.isArray(history)) {
      history.reverse();
      while (history[0]?.role === 'assistant') history.shift(); // a chat has to open with the shopper
    }
  } catch (e) {
    console.error('handleChat: failed to load history', e.message);
  }

  let storeListText = '(store list temporarily unavailable — tell the customer to check the site directly)';
  try {
    const stores = await supabase('GET', 'stores?select=name,category,city,language,cuisines&order=priority_rank.asc&active=eq.true');
    if (Array.isArray(stores) && stores.length) {
      storeListText = stores.map(s => `- ${s.name} — ${s.category}, ${s.city}, ${(s.cuisines || []).join('/') || s.language || 'English'}`).join('\n');
    }
  } catch (e) {
    console.error('handleChat: failed to load store list for prompt', e.message);
  }
  const systemPrompt = BASE_AGENT_PROMPT.replace('{{STORE_LIST}}', storeListText);

  const messages = Array.isArray(history) ? history.map(h => ({ role: h.role, content: h.content })) : [];
  messages.push({ role: 'user', content: userMessage });

  // Let errors from claudeAgent propagate up so the HTTP handler can
  // return a real error response instead of a silent empty reply.
  const reply = await claudeAgent(systemPrompt, messages);

  try {
    await supabase('POST', 'conversations', { session_id: sessionId, role: 'user', content: userMessage });
    await supabase('POST', 'conversations', { session_id: sessionId, role: 'assistant', content: reply });
  } catch (e) {
    console.error('handleChat: failed to save conversation', e.message);
  }

  return reply;
}

// ── STOCK, USAGE AND TRENDING ──
const STOCK_DAYS = 14; // older confirmations no longer count
const POPULAR_MIN = 5; // different devices needed before a product shows as popular
const daysAgo = n => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
const short = (v, n) => { const t = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n); return t || null; };
const isUuid = v => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(v || ''));
function cleanTypes(types) {
  const list = Array.isArray(types) ? types.map(t => short(t, 60)).filter(Boolean).slice(0, 20) : [];
  return list.length ? [...new Set(list)] : null;
}

// Product types we know, and which of them are health items.
let typeCache = { at: 0, known: new Set(), health: new Set() };
async function knownTypes() {
  if (Date.now() - typeCache.at > 10 * 60 * 1000) {
    const rows = await supabase('GET', 'products?select=name,department&hidden=eq.false');
    typeCache = {
      at: Date.now(), known: new Set(rows.map(r => r.name)),
      health: new Set(rows.filter(r => ['Medicine', 'Vitamins', 'Baby Care'].includes(r.department) || r.name === 'Pads & Tampons').map(r => r.name)),
    };
  }
  return typeCache;
}

const EVENT_KINDS = ['search', 'view', 'add', 'ask', 'directions', 'found', 'notfound', 'notgone'];
async function saveEvent(data) {
  if (!EVENT_KINDS.includes(data.kind)) return false;
  const { known, health } = await knownTypes();
  const type = known.has(data.type) ? data.type : null;
  const storeId = isUuid(data.storeId) ? data.storeId : null;
  // Search text and health items are never tied to a device.
  const anonymous = data.kind === 'search' || (data.type && !type) || health.has(type);
  await supabase('POST', 'events', {
    kind: data.kind, type, item: type ? short(data.item, 100) : null,
    query: data.kind === 'search' ? short(String(data.query || '').replace(/\S*@\S*|\d{5,}/g, ''), 60) : null,
    device: !anonymous && /^d-[a-z0-9]{10,40}$/.test(data.device || '') ? data.device : null,
    store_id: storeId, town: short(data.town, 40), lang: data.lang === 'es' ? 'es' : 'en',
  });
  if (type && storeId && (data.kind === 'found' || data.kind === 'notfound')) {
    await supabase('POST', 'store_stock', { store_id: storeId, type, item: short(data.item, 100), in_stock: data.kind === 'found', source: 'shopper' });
  }
  return true;
}

async function whatsHot() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const picks = await supabase('GET', `picks?select=type,kind,reason,reason_es,source&starts=lte.${today}&ends=gte.${today}&order=sort.asc`);
  const rows = await supabase('GET', `events?select=type,device&kind=in.(view,add,ask)&type=not.is.null&device=not.is.null&at=gte.${daysAgo(14)}&order=at.desc&limit=5000`);
  const people = {};
  for (const r of rows) (people[r.type] ||= new Set()).add(r.device);
  const popular = Object.entries(people).filter(([, d]) => d.size >= POPULAR_MIN).sort((a, b) => b[1].size - a[1].size).slice(0, 12).map(([type]) => type);
  return { picks, popular };
}

// ── REQUEST HANDLER ──
// The store's name and phone come from our own database, never from the
// browser. Otherwise anyone could make this text any number they like.
async function handleRequest({ requestId, productName, types, storeId, customerSession }) {
  const product = String(productName || '')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!product || !storeId) return { status: 400, body: { error: 'productName and storeId required' } };

  const found = await supabase('GET', `stores?select=id,name,phone&active=eq.true&id=eq.${encodeURIComponent(storeId)}`);
  const store = Array.isArray(found) ? found[0] : null;
  if (!store) return { status: 404, body: { error: 'Store not found' } };

  const id = /^req-[a-z0-9]{6,40}$/.test(requestId || '') ? requestId : 'req-' + crypto.randomBytes(8).toString('hex');
  const phone = toE164(store.phone);

  await supabase('POST', 'requests', {
    id, product,
    store_id: store.id, store_name: store.name,
    store_phone: phone, customer_session: String(customerSession || '').slice(0, 100),
    types: cleanTypes(types), status: 'pending', created_at: new Date().toISOString()
  });

  let texted = false;
  if (phone && twilioReady() && !rateLimited('store:' + store.id, 6, 60 * 60 * 1000)) {
    try {
      await sendSMS(phone, `CloseBuy: Someone nearby is looking for "${product}". Do you have it? Reply YES or NO.`);
      texted = true;
      console.log(`SMS sent to ${store.name}`);
    } catch (e) { console.error('SMS error:', e.message); }
  }

  // Auto-escalate after 8 minutes, only when the store was actually asked
  if (texted) {
    setTimeout(async () => {
      try {
        await supabase('PATCH', `requests?id=eq.${id}&status=eq.pending`, { status: 'escalated' });
      } catch (e) { console.error('Escalation error:', e.message); }
    }, 8 * 60 * 1000);
  }

  return { status: 200, body: { success: true, texted, message: texted ? `Request sent to ${store.name}` : `Request logged for ${store.name}` } };
}

// ── STORE REPLY HANDLER ──
async function handleSmsReply(params) {
  const from = toE164(params.From);
  const word = (params.Body || '').trim().toUpperCase().split(/[^A-ZÍ]+/)[0];
  const yes = ['YES', 'SI', 'SÍ', 'Y'].includes(word);
  const no = ['NO', 'N'].includes(word);
  if (!from || (!yes && !no)) { console.log('SMS reply not understood'); return; }

  // Late replies still count, so escalated requests are matched too.
  const reqs = await supabase('GET', `requests?store_phone=eq.${encodeURIComponent(from)}&status=in.(pending,escalated)&order=created_at.desc&limit=1`);
  if (!Array.isArray(reqs) || !reqs[0]) { console.log('SMS reply with no open request'); return; }
  await supabase('PATCH', `requests?id=eq.${encodeURIComponent(reqs[0].id)}`, {
    status: yes ? 'confirmed' : 'declined', store_reply: yes ? 'yes' : 'no', replied_at: new Date().toISOString()
  });
  console.log(`Store replied ${yes ? 'yes' : 'no'}: ${reqs[0].store_name}`);
  // One product asked about means the answer is about that product. With
  // several, a single YES or NO doesn't say which, so nothing is recorded.
  if (reqs[0].types?.length === 1) {
    await supabase('POST', 'store_stock', { store_id: reqs[0].store_id, type: reqs[0].types[0], in_stock: yes, source: 'store' });
  }
}

// ── HTTP SERVER ──
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Access-Code');
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }

  let body = '';
  req.on('data', d => { body += d; if (body.length > 100000) req.destroy(); });
  req.on('end', async () => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;

      // SMS reply from store owner (Twilio webhook). Twilio sends form data,
      // not JSON, so this is handled before the JSON parsing below.
      if (path === '/sms-reply' && req.method === 'POST') {
        const params = Object.fromEntries(new URLSearchParams(body));
        if (!validTwilioSignature(req, params)) { res.writeHead(403); res.end(JSON.stringify({ error: 'Invalid signature' })); return; }
        await handleSmsReply(params);
        res.setHeader('Content-Type', 'text/xml');
        res.writeHead(200);
        res.end('<Response></Response>');
        return;
      }

      // Is the site working? Public, but shows only a store count. It reads the
      // database, which also helps stop the free Supabase plan from pausing.
      if (path === '/health' && req.method === 'GET') {
        const rows = await supabase('GET', 'stores?select=id&active=eq.true');
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, stores: rows.length, locked: true }));
        return;
      }

      const ip = clientIp(req);
      if (recentWrongCodes(ip) >= CODE_TRIES) {
        res.writeHead(429);
        res.end(JSON.stringify({ error: 'Too many tries. Wait 10 minutes.' }));
        return;
      }
      if (!hasAccess(req)) {
        const given = String(req.headers['x-access-code'] || '').trim();
        if (given) noteWrongCode(ip, given);
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Access code needed' }));
        return;
      }

      let data = {};
      if (body) {
        try { data = JSON.parse(body); } catch { res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid JSON' })); return; }
      }

      // Health check
      if (path === '/' && req.method === 'GET') {
        res.writeHead(200);
        res.end(JSON.stringify({ status: 'CloseBuy backend running ✓', version: '1.0' }));
        return;
      }

      // Chat
      if (path === '/chat' && req.method === 'POST') {
        const { sessionId, message } = data;
        if (rateLimited('chat:' + clientIp(req), 30, 10 * 60 * 1000)) { res.writeHead(429); res.end(JSON.stringify({ error: 'Too many messages. Try again in a few minutes.' })); return; }
        if (!sessionId || !message) { res.writeHead(400); res.end(JSON.stringify({ error: 'sessionId and message required' })); return; }
        try {
          const reply = await handleChat(sessionId, message);
          res.writeHead(200);
          res.end(JSON.stringify({ reply }));
        } catch (e) {
          console.error('/chat error:', e.message);
          res.writeHead(502);
          res.end(JSON.stringify({ error: 'chat_failed', detail: e.message }));
        }
        return;
      }

      // Availability request
      if (path === '/request' && req.method === 'POST') {
        if (rateLimited('req:' + clientIp(req), 40, 10 * 60 * 1000)) { res.writeHead(429); res.end(JSON.stringify({ error: 'Too many requests. Try again in a few minutes.' })); return; }
        const result = await handleRequest(data);
        res.writeHead(result.status);
        res.end(JSON.stringify(result.body));
        return;
      }

      // Anonymous usage counting
      if (path === '/event' && req.method === 'POST') {
        if (rateLimited('event:' + clientIp(req), 200, 10 * 60 * 1000)) { res.writeHead(429); res.end(JSON.stringify({ error: 'Too many events' })); return; }
        const saved = await saveEvent(data);
        res.writeHead(saved ? 200 : 400);
        res.end(JSON.stringify({ ok: saved }));
        return;
      }

      // Recent confirmations of what stores have, newest first
      if (path === '/stock' && req.method === 'GET') {
        const stock = await supabase('GET', `store_stock?select=store_id,type,item,in_stock,price,source,checked_at&checked_at=gte.${daysAgo(STOCK_DAYS)}&order=checked_at.desc&limit=3000`);
        res.writeHead(200);
        res.end(JSON.stringify(stock));
        return;
      }

      // Seasonal and national picks, plus what's popular here once enough people use it
      if (path === '/hot' && req.method === 'GET') {
        const hot = await whatsHot();
        res.writeHead(200);
        res.end(JSON.stringify(hot));
        return;
      }

      // Get stores (public fields only; notes and scores stay private)
      if (path === '/stores' && req.method === 'GET') {
        const stores = await supabase('GET', 'stores?select=id,name,city,address,category,language,phone,lat,lng,cuisines,hours,hours_from,hours_checked&order=priority_rank.asc&active=eq.true');
        res.writeHead(200);
        res.end(JSON.stringify(stores));
        return;
      }

      // Get products
      if (path === '/products' && req.method === 'GET') {
        const cat = url.searchParams.get('cat');
        const q = url.searchParams.get('q');
        let endpoint = 'products?hidden=eq.false&order=name.asc';
        if (cat && cat !== 'all') endpoint += `&category=eq.${encodeURIComponent(cat)}`;
        if (q) endpoint += `&name=ilike.*${encodeURIComponent(q)}*`;
        const products = await supabase('GET', endpoint);
        res.writeHead(200);
        res.end(JSON.stringify(products));
        return;
      }

      // Brand-name products shown on each product page
      if (path === '/items' && req.method === 'GET') {
        const items = await supabase('GET', 'catalog_items?select=id,type,brand,name,size,description,description_es,cuisines,image_url,image_credit,image_source&order=type.asc,sort.asc');
        res.writeHead(200);
        res.end(JSON.stringify(items));
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Not found' }));

    } catch (err) {
      console.error('Server error:', err);
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'Server error' }));
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🚀 CloseBuy backend running on port ${PORT}`);
  console.log(`📍 Routes: GET / | POST /chat | POST /request | GET /stores | GET /products | POST /sms-reply\n`);
});
