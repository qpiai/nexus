/**
 * Relay for client-hosted models. An API request for "<model>@<deviceId>" becomes a relay item; the
 * device (which opted in to sharing) long-polls for work, runs it on its own llama-server and posts the
 * SSE text back in small batches, which are streamed to the API caller. In memory; short-lived.
 */
export interface RelayItem {
  id: string; deviceId: string; userId: string; body: Record<string, unknown>;
  chunks: string[]; done: boolean; error?: string; status?: number; cancelled: boolean;
  createdAt: number; pickedUpAt?: number; lastActivity: number; notify?: () => void;
}

const g = globalThis as Record<string, unknown>;
if (!g.__nexus_relay) g.__nexus_relay = { items: new Map<string, RelayItem>(), queue: new Map<string, string[]>(), waiters: new Map<string, (id: string | null) => void>(), presence: new Map<string, { model: string; at: number; waiting: boolean }>() };
const R = g.__nexus_relay as { items: Map<string, RelayItem>; queue: Map<string, string[]>; waiters: Map<string, (id: string | null) => void>; presence: Map<string, { model: string; at: number; waiting: boolean }> };

export const RELAY = { pickupMs: 20_000, idleMs: 90_000, presenceMs: 40_000, maxQueue: 4 };

export function modelIdFor(model: string, deviceId: string) { return `${model}@${deviceId}`; }
export function parseDeviceModel(id: string): { model: string; deviceId: string } | null {
  const i = id.lastIndexOf('@'); if (i <= 0) return null;
  const deviceId = id.slice(i + 1); return /^[A-Za-z0-9_-]{1,64}$/.test(deviceId) ? { model: id.slice(0, i), deviceId } : null;
}

/** The model a device currently shares (it polled recently), or null. */
export function sharedModel(deviceId: string, now = Date.now()): string | null {
  const p = R.presence.get(deviceId);
  return p && now - p.at < RELAY.presenceMs ? p.model : null;
}

function prune(now = Date.now()) {
  R.items.forEach((it, id) => { if (now - it.lastActivity > 5 * 60_000) R.items.delete(id); });
}

/** Device side: wait up to waitMs for a request. Marks the device as sharing `model`. */
export function deviceNext(deviceId: string, model: string, waitMs: number): Promise<RelayItem | null> {
  R.presence.set(deviceId, { model, at: Date.now(), waiting: true });
  const take = (): RelayItem | null => {
    const q = R.queue.get(deviceId) ?? [];
    while (q.length) { const it = R.items.get(q.shift()!); if (it && !it.cancelled && !it.done) { it.pickedUpAt = Date.now(); it.lastActivity = Date.now(); R.queue.set(deviceId, q); return it; } }
    R.queue.set(deviceId, q); return null;
  };
  const ready = take(); if (ready) return Promise.resolve(ready);
  return new Promise((resolve) => {
    const t = setTimeout(() => { R.waiters.delete(deviceId); const p = R.presence.get(deviceId); if (p) p.at = Date.now(); resolve(null); }, waitMs);
    R.waiters.set(deviceId, () => { clearTimeout(t); R.waiters.delete(deviceId); resolve(take()); });
  });
}

/** API side: queue a request for a device. Throws if the device is not sharing / is saturated. */
export function createRelay(deviceId: string, userId: string, body: Record<string, unknown>): RelayItem {
  prune();
  if (!sharedModel(deviceId)) throw Object.assign(new Error('That device is offline or is not sharing a model right now'), { status: 503 });
  const q = R.queue.get(deviceId) ?? [];
  if (q.length >= RELAY.maxQueue) throw Object.assign(new Error('That device is busy; try again shortly'), { status: 429 });
  const now = Date.now();
  const it: RelayItem = { id: `rl_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`, deviceId, userId, body, chunks: [], done: false, cancelled: false, createdAt: now, lastActivity: now };
  R.items.set(it.id, it); q.push(it.id); R.queue.set(deviceId, q);
  R.waiters.get(deviceId)?.(null);
  return it;
}

/** Device side: results for a request. Returns whether the caller has gone away. */
export function pushChunks(id: string, deviceId: string, p: { chunks?: unknown; done?: unknown; error?: unknown; status?: unknown }): { ok: boolean; cancel: boolean } {
  const it = R.items.get(id);
  if (!it || it.deviceId !== deviceId) return { ok: false, cancel: true };
  if (Array.isArray(p.chunks)) for (const c of p.chunks) if (typeof c === 'string' && c) it.chunks.push(c.slice(0, 200_000));
  if (typeof p.error === 'string') { it.error = p.error.slice(0, 300); if (typeof p.status === 'number') it.status = p.status; }
  if (p.done === true) it.done = true;
  it.lastActivity = Date.now();
  it.notify?.();
  return { ok: true, cancel: it.cancelled };
}

export function cancelRelay(it: RelayItem) { it.cancelled = true; it.notify?.(); }

/** Waits for the next batch of text (or the end). */
async function nextBatch(it: RelayItem, from: number): Promise<{ text: string; next: number; end: boolean; error?: string }> {
  for (;;) {
    if (it.chunks.length > from) return { text: it.chunks.slice(from).join(''), next: it.chunks.length, end: false };
    if (it.done || it.error) return { text: '', next: from, end: true, error: it.error };
    if (it.cancelled) return { text: '', next: from, end: true };
    const now = Date.now();
    if (!it.pickedUpAt && now - it.createdAt > RELAY.pickupMs) return { text: '', next: from, end: true, error: 'The device did not pick up the request in time' };
    if (now - it.lastActivity > RELAY.idleMs) return { text: '', next: from, end: true, error: 'The device stopped responding' };
    await new Promise<void>((r) => { const t = setTimeout(r, 1000); it.notify = () => { clearTimeout(t); r(); }; });
  }
}

/** Streams the device's SSE text as bytes; an error after output starts becomes an SSE error event. */
export function relayStream(it: RelayItem, onEnd: () => void, onText?: (t: string) => void): ReadableStream<Uint8Array> {
  const enc = new TextEncoder(); let from = 0;
  return new ReadableStream({
    async pull(c) {
      const b = await nextBatch(it, from); from = b.next;
      if (b.text) { onText?.(b.text); c.enqueue(enc.encode(b.text)); }
      if (b.end) { if (b.error) c.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: b.error, type: 'server_error' } })}\n\ndata: [DONE]\n\n`)); c.close(); onEnd(); }
    },
    cancel() { cancelRelay(it); onEnd(); },
  });
}

/** Non-streaming: wait for the whole SSE text (the caller turns it into one chat.completion). */
export async function relayCollectText(it: RelayItem): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string }> {
  let from = 0; let buf = '';
  for (;;) { const b = await nextBatch(it, from); from = b.next; buf += b.text; if (b.end) { if (b.error && !buf) return { ok: false, status: it.status ?? 502, message: b.error }; return { ok: true, text: buf }; } }
}

export function sharedDevices(): { deviceId: string; model: string }[] {
  const out: { deviceId: string; model: string }[] = [];
  R.presence.forEach((p, deviceId) => { if (Date.now() - p.at < RELAY.presenceMs) out.push({ deviceId, model: p.model }); });
  return out;
}
