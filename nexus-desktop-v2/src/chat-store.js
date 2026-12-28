'use strict';
/**
 * Persistent chat history: one JSON file in the app-data folder, written atomically (temp file +
 * rename) so a crash never leaves a half-written history. Images are not stored (only a flag).
 */
const fs = require('fs');
const path = require('path');

const MAX_CHATS = 200;
const MAX_MESSAGES = 400;

function createChatStore(file) {
  let chats = null;
  const load = () => {
    if (chats) return chats;
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); chats = Array.isArray(j.chats) ? j.chats : []; }
    catch (_) {
      chats = [];
      // A corrupt file is kept aside rather than overwritten.
      try { if (fs.existsSync(file)) fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch (__) {}
    }
    return chats;
  };
  const flush = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, chats }));
    fs.renameSync(tmp, file);
  };
  const clean = (messages) => (Array.isArray(messages) ? messages : []).slice(-MAX_MESSAGES)
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 200000), ...(m.image ? { hadImage: true } : m.hadImage ? { hadImage: true } : {}) }));
  const titleOf = (messages) => {
    const first = messages.find((m) => m.role === 'user');
    return (first ? first.content : 'New chat').replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat';
  };
  return {
    list(model) {
      return load().filter((c) => !model || c.model === model)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(({ id, model: m, modelName, title, updatedAt }) => ({ id, model: m, modelName, title, updatedAt, count: (chats.find((c) => c.id === id)?.messages || []).length }));
    },
    get(id) { return load().find((c) => c.id === id) || null; },
    save({ id, model, modelName, messages }) {
      const list = load();
      const msgs = clean(messages);
      if (!msgs.length) return null;
      let c = id && list.find((x) => x.id === id);
      if (!c) { c = { id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, model: String(model || ''), modelName: String(modelName || ''), createdAt: Date.now() }; list.push(c); }
      c.messages = msgs; c.title = titleOf(msgs); c.updatedAt = Date.now();
      if (list.length > MAX_CHATS) { list.sort((a, b) => b.updatedAt - a.updatedAt); list.length = MAX_CHATS; }
      flush();
      return c.id;
    },
    remove(id) { chats = load().filter((c) => c.id !== id); flush(); },
  };
}

module.exports = { createChatStore };
