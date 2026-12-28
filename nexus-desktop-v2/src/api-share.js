'use strict';
/**
 * Optional API sharing: lets the Nexus server forward OpenAI-style chat requests to the model that is
 * loaded on THIS device, so the owner's own apps can call it through the server's /v1 endpoint with a
 * Nexus API key. Off by default; one request at a time; only the loaded model; a short allow-list of
 * request fields. The device pulls work with a long-poll, so no inbound connection or push stream is
 * needed (works through tunnels and NAT).
 */
const ALLOWED = ['messages', 'temperature', 'top_p', 'top_k', 'min_p', 'max_tokens', 'stop', 'seed', 'presence_penalty', 'frequency_penalty', 'response_format', 'tools', 'tool_choice'];
const MAX_TOKENS = 2048;

/** Keeps only the fields we forward and bounds them; always streams (the server aggregates when needed). */
function sanitizeRequest(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 200) return null;
  const out = {};
  for (const k of ALLOWED) if (body[k] !== undefined) out[k] = body[k];
  out.max_tokens = Math.max(1, Math.min(MAX_TOKENS, Math.floor(Number(out.max_tokens) || 512)));
  out.stream = true;
  out.stream_options = { include_usage: true };
  return out;
}

/**
 * Runs one relayed request against the local llama-server and forwards the SSE text to the server in
 * small batches. `post(batch)` resolves to { cancel } so the server can tell us the caller went away.
 */
async function serveRequest({ port, body, post, signal, flushMs = 120 }) {
  const req = sanitizeRequest(body);
  if (!req) return post({ chunks: [], done: true, error: 'Invalid request', status: 400 });
  const ctl = new AbortController();
  signal?.addEventListener('abort', () => ctl.abort());
  let pending = []; let last = Date.now(); let cancelled = false;
  const flush = async (extra = {}) => {
    const chunks = pending; pending = []; last = Date.now();
    const r = await post({ chunks, ...extra });
    if (r && r.cancel) { cancelled = true; ctl.abort(); }
  };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req), signal: ctl.signal });
    if (!res.ok) { const t = await res.text(); return post({ chunks: [], done: true, error: t.slice(0, 300), status: res.status }); }
    const dec = new TextDecoder();
    for await (const part of res.body) {
      pending.push(dec.decode(part, { stream: true }));
      if (Date.now() - last >= flushMs) await flush();
      if (cancelled) return;
    }
    await flush({ done: true });
  } catch (e) {
    if (cancelled || e.name === 'AbortError') return;
    await post({ chunks: pending, done: true, error: `Local model error: ${e.message}`, status: 502 }).catch(() => {});
  }
}

module.exports = { sanitizeRequest, serveRequest, MAX_TOKENS };
