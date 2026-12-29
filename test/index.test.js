const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const PORT = 4317;
let server;

function call(url, { ip = '1.1.1.1', code, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: url, method: body ? 'POST' : 'GET',
      headers: { 'cf-connecting-ip': ip, ...(code ? { 'x-access-code': code } : {}), ...headers },
    }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

before(async () => {
  server = spawn(process.execPath, ['-r', path.join(__dirname, 'fakes.js'), path.join(__dirname, '..', 'index.js')], {
    env: { PATH: process.env.PATH, PORT, ACCESS_CODE: 'right-code', SUPABASE_URL: 'https://fake.test', SUPABASE_KEY: 'x', CLAUDE_KEY: 'x' },
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('exit', () => reject(new Error('server did not start')));
  });
});
after(() => server.kill());

test('the right code opens the site, no code does not', async () => {
  assert.equal((await call('/', { code: 'right-code' })).status, 200);
  assert.equal((await call('/')).status, 401);
});

test('after ten wrong codes even the right one has to wait', async () => {
  const ip = '2.2.2.2';
  for (let n = 0; n < 10; n++) assert.equal((await call('/', { ip, code: 'wrong' + n })).status, 401);
  assert.equal((await call('/', { ip, code: 'right-code' })).status, 429);
  assert.equal((await call('/', { ip: '2.2.2.3', code: 'right-code' })).status, 200, 'other people are not affected');
});

test('a made-up X-Forwarded-For does not get around the wait', async () => {
  const ip = '3.3.3.3';
  for (let n = 0; n < 10; n++) await call('/', { ip, code: 'wrong' + n, headers: { 'x-forwarded-for': '9.9.9.' + n } });
  assert.equal((await call('/', { ip, code: 'right-code', headers: { 'x-forwarded-for': '9.9.9.99' } })).status, 429);
});

test('one typo counts once, though the site sends five requests per try', async () => {
  const ip = '4.4.4.4';
  for (let n = 0; n < 25; n++) await call('/', { ip, code: 'same-typo' });
  assert.equal((await call('/', { ip, code: 'right-code' })).status, 200);
});

test('chat remembers the newest messages, oldest first', async () => {
  const { status, body } = await call('/chat', { ip: '5.5.5.5', code: 'right-code', body: { sessionId: 's', message: 'new question' } });
  assert.equal(status, 200);
  const sent = JSON.parse(body.reply);
  assert.deepEqual(sent.messages.slice(-3).map(m => m.content), ['message 29', 'message 30', 'new question']);
  assert.equal(sent.messages[0].role, 'user');
  assert.doesNotMatch(sent.system, /doesn't show hours/);
});
