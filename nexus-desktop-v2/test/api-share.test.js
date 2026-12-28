const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { sanitizeRequest, serveRequest } = require('../src/api-share');

test('sanitizeRequest allow-lists fields, bounds tokens, forces streaming', () => {
  const r = sanitizeRequest({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 99999, evil: 'x', model: 'm', stream: false });
  assert.equal(r.max_tokens, 2048); assert.equal(r.stream, true); assert.ok(!('evil' in r)); assert.ok(!('model' in r));
  assert.equal(sanitizeRequest({ messages: [] }), null);
  assert.equal(sanitizeRequest(null), null);
  assert.equal(sanitizeRequest({ messages: new Array(201).fill({ role: 'user', content: 'x' }) }), null);
});

test('serveRequest relays the local stream in batches and finishes with done', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let i = 0; const t = setInterval(() => { res.write(`data: {"choices":[{"delta":{"content":"t${i}"}}]}\n\n`); if (++i === 5) { clearInterval(t); res.end('data: [DONE]\n\n'); } }, 30);
  }).listen(0);
  const posts = [];
  await serveRequest({ port: srv.address().port, body: { messages: [{ role: 'user', content: 'hi' }] }, post: async (b) => { posts.push(b); return {}; }, flushMs: 50 });
  srv.close();
  const all = posts.flatMap((p) => p.chunks).join('');
  assert.match(all, /t0/); assert.match(all, /t4/); assert.match(all, /\[DONE\]/);
  assert.equal(posts.at(-1).done, true);
});

test('serveRequest stops when the server says the caller cancelled', async () => {
  let closed = false;
  const srv = http.createServer((req, res) => {
    res.writeHead(200); const t = setInterval(() => res.write('data: {"x":1}\n\n'), 20);
    req.on('close', () => { closed = true; clearInterval(t); });
  }).listen(0);
  let n = 0;
  await serveRequest({ port: srv.address().port, body: { messages: [{ role: 'user', content: 'hi' }] }, post: async () => ({ cancel: ++n >= 2 }), flushMs: 10 });
  await new Promise((r) => setTimeout(r, 100));
  srv.close(); assert.ok(closed);
});

test('serveRequest reports a local error', async () => {
  const posts = [];
  await serveRequest({ port: 1, body: { messages: [{ role: 'user', content: 'hi' }] }, post: async (b) => { posts.push(b); return {}; } });
  assert.equal(posts.at(-1).done, true); assert.match(posts.at(-1).error, /Local model error/);
});
