const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createChatStore } = require('../src/chat-store');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chats-')), 'chats.json');

test('saves, lists newest first, reloads from disk', () => {
  const f = tmp(); const s = createChatStore(f);
  const a = s.save({ model: 'm.gguf', modelName: 'M', messages: [{ role: 'user', content: 'hello there' }, { role: 'assistant', content: 'hi' }] });
  const b = s.save({ model: 'm.gguf', modelName: 'M', messages: [{ role: 'user', content: 'second' }] });
  s.save({ id: a, model: 'm.gguf', modelName: 'M', messages: [{ role: 'user', content: 'hello there' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'more' }] });
  const again = createChatStore(f);
  const l = again.list('m.gguf');
  assert.equal(l.length, 2); assert.equal(l[0].id, a); assert.equal(l[0].count, 3); assert.equal(l[0].title, 'hello there');
  assert.equal(again.get(b).messages[0].content, 'second');
});
test('drops images and invalid messages, ignores empty chats', () => {
  const s = createChatStore(tmp());
  assert.equal(s.save({ model: 'm', messages: [] }), null);
  const id = s.save({ model: 'm', messages: [{ role: 'user', content: 'see', image: 'data:xxxx' }, { role: 'system', content: 'x' }, { role: 'assistant', content: 7 }] });
  const c = s.get(id); assert.equal(c.messages.length, 1); assert.equal(c.messages[0].hadImage, true); assert.ok(!('image' in c.messages[0]));
});
test('a corrupt history file is kept aside and does not crash', () => {
  const f = tmp(); fs.writeFileSync(f, '{not json');
  const s = createChatStore(f);
  assert.deepEqual(s.list(), []);
  assert.ok(fs.readdirSync(path.dirname(f)).some((n) => n.includes('corrupt')));
  assert.ok(s.save({ model: 'm', messages: [{ role: 'user', content: 'ok' }] }));
});
test('remove deletes', () => {
  const s = createChatStore(tmp()); const id = s.save({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
  s.remove(id); assert.equal(s.get(id), null);
});
