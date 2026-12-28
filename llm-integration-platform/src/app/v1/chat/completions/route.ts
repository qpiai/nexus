import { NextRequest } from 'next/server';
import { authenticateKey, apiError, corsPreflight } from '@/lib/gateway-auth';
import { keyMayUseModel, recordUsage } from '@/lib/api-keys';
import { resolveGatewayModel } from '@/lib/model-gateway';
import { readGatewaySettings } from '@/lib/gateway-settings';
import { acquire, stateOf } from '@/lib/llama-pool';
import { normalizeChatRequest, aggregateSSE, CORS_HEADERS } from '@/lib/gateway-normalize';
import { parseDeviceModel, sharedModel, createRelay, relayStream, relayCollectText, cancelRelay } from '@/lib/device-relay';
import { getOwnedDevice } from '@/lib/device-registry';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const SSE_HEADERS = { ...CORS_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' };
const JSON_HEADERS = { ...CORS_HEADERS, 'Content-Type': 'application/json' };

export function OPTIONS() { return corsPreflight(); }

/** Reads prompt/completion token counts from the last part of a stream. */
function usageFrom(tail: string): [number, number] {
  const pt = /"prompt_tokens":\s*(\d+)/.exec(tail); const ct = /"completion_tokens":\s*(\d+)/.exec(tail);
  return [pt ? Number(pt[1]) : 0, ct ? Number(ct[1]) : 0];
}

export async function POST(req: NextRequest) {
  const auth = authenticateKey(req, 'chat', { slot: true });
  if ('error' in auth) return auth.error;
  const a = auth;
  let released = false;
  const done = () => { if (!released) { released = true; a.release(); } };
  const fail = (status: number, message: string, type = 'invalid_request_error', code?: string) => { done(); return apiError(status, message, type, code); };

  try {
    let raw: unknown;
    try { raw = await req.json(); } catch { return fail(400, 'Body must be valid JSON', 'invalid_request_error', 'invalid_json'); }
    const n = normalizeChatRequest(raw);
    if (!n.ok) return fail(n.status, n.message, 'invalid_request_error', n.code);
    const id = n.body.model as string;

    // ── A model on one of the owner's own devices ("<model>@<deviceId>") ──
    const dm = parseDeviceModel(id);
    if (dm) {
      const dev = getOwnedDevice(dm.deviceId, a.key.userId);
      if (!dev || !keyMayUseModel(a.key, id) || sharedModel(dm.deviceId) !== dm.model) {
        return fail(404, `The model "${id}" is not available: the device is offline, stopped sharing, or loaded another model`, 'invalid_request_error', 'model_not_found');
      }
      let item;
      try { item = createRelay(dm.deviceId, a.key.userId, { ...n.body, model: dm.model, stream: true }); }
      catch (e) { const err = e as Error & { status?: number }; return fail(err.status ?? 503, err.message, 'server_error', 'device_unavailable'); }
      req.signal.addEventListener('abort', () => cancelRelay(item));
      if (n.stream) {
        let tail = '';
        return new Response(relayStream(item, () => { const [p, c] = usageFrom(tail); recordUsage(a.key.id, p, c); done(); }, (t) => { tail = (tail + t).slice(-4000); }), { headers: SSE_HEADERS });
      }
      const r = await relayCollectText(item); done();
      if (!r.ok) return apiError(r.status, r.message, 'server_error', 'device_error');
      const json = aggregateSSE(r.text, item.id, id);
      const u = (json.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
      recordUsage(a.key.id, u.prompt_tokens, u.completion_tokens);
      return new Response(JSON.stringify(json), { headers: JSON_HEADERS });
    }

    // ── A model on this server ──
    const model = resolveGatewayModel(id, a.key.userId);
    const { enabled, autoLoad } = readGatewaySettings();
    if (!model || !enabled.includes(id) || !keyMayUseModel(a.key, id)) return fail(404, `The model "${id}" does not exist or is not available to this key`, 'invalid_request_error', 'model_not_found');
    if (stateOf(id).state === 'stopped' && !autoLoad) return fail(503, `The model "${id}" is switched off. Turn it on in Nexus, or enable "Wake models on request".`, 'server_error', 'model_off');

    let backend;
    try { backend = await acquire(id, model.path); }
    catch (e) { const err = e as Error & { status?: number }; return fail(err.status ?? 503, err.message, 'server_error', 'model_unavailable'); }
    const finish = () => { backend.release(); done(); };

    const ctl = new AbortController();
    req.signal.addEventListener('abort', () => ctl.abort());
    let upstream: Response;
    try {
      upstream = await fetch(`http://127.0.0.1:${backend.port}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(n.body), signal: ctl.signal });
    } catch (e) { finish(); return apiError(502, `The model server did not answer: ${(e as Error).message}`, 'server_error', 'upstream_error'); }

    // Errors (bad template, context too long, invalid tools…) keep their status, also for stream requests.
    if (!upstream.ok || !n.stream || !upstream.body) {
      const text = await upstream.text(); finish();
      if (upstream.ok) {
        try { const j = JSON.parse(text); recordUsage(a.key.id, j.usage?.prompt_tokens, j.usage?.completion_tokens); } catch { recordUsage(a.key.id); }
        return new Response(text, { status: 200, headers: JSON_HEADERS });
      }
      let msg = text.slice(0, 500); let type = 'invalid_request_error';
      try { const j = JSON.parse(text); msg = j.error?.message ?? msg; if (j.error?.type === 'exceed_context_size_error') type = 'context_length_exceeded'; } catch { /* plain text */ }
      return apiError(upstream.status >= 500 ? 502 : upstream.status, msg, type, type === 'context_length_exceeded' ? 'context_length_exceeded' : 'upstream_error');
    }

    let tail = ''; let finalized = false;
    const finalize = () => { if (finalized) return; finalized = true; const [p, c] = usageFrom(tail); recordUsage(a.key.id, p, c); finish(); };
    const reader = upstream.body.getReader(); const dec = new TextDecoder();
    const out = new ReadableStream({
      async pull(c) {
        try {
          const { done: d, value } = await reader.read();
          if (d) { c.close(); finalize(); return; }
          tail = (tail + dec.decode(value, { stream: true })).slice(-4000);
          c.enqueue(value);
        } catch (e) { c.error(e); finalize(); }
      },
      cancel() { ctl.abort(); finalize(); },
    });
    return new Response(out, { headers: SSE_HEADERS });
  } catch (e) {
    done();
    return apiError(500, (e as Error).message, 'server_error');
  }
}
