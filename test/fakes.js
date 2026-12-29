// Stands in for Supabase and Claude, so tests never touch the real ones.
// Loaded before index.js with "node -r".
const https = require('https');
const { EventEmitter } = require('events');

const chat = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'message ' + (i + 1) }));

https.request = (opts, onResponse) => {
  const req = new EventEmitter();
  let body = '';
  req.write = d => { body += d; };
  req.end = () => {
    let out = [];
    if (opts.hostname === 'api.anthropic.com') {
      // Answer with what we were sent, so the test can check it.
      out = { content: [{ type: 'text', text: JSON.stringify(JSON.parse(body)) }] };
    } else if (opts.method === 'GET' && opts.path.includes('/conversations?')) {
      const q = new URL('https://x' + opts.path).searchParams;
      const rows = q.get('order').endsWith('.desc') ? [...chat].reverse() : [...chat];
      out = rows.slice(0, Number(q.get('limit')));
    }
    const res = new EventEmitter();
    res.statusCode = 200;
    onResponse(res);
    res.emit('data', JSON.stringify(out));
    res.emit('end');
  };
  return req;
};
