import { NextRequest } from 'next/server';
import { authenticateKey, apiError, corsPreflight } from '@/lib/gateway-auth';
import { keyMayUseModel, recordUsage } from '@/lib/api-keys';
import { resolveGatewayModel } from '@/lib/model-gateway';
import { readGatewaySettings } from '@/lib/gateway-settings';
import { acquire, stateOf } from '@/lib/llama-pool';
import { CORS_HEADERS, GATEWAY_LIMITS } from '@/lib/gateway-normalize';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;
export function OPTIONS() { return corsPreflight(); }

const PASS = ['prompt', 'suffix', 'temperature', 'top_p', 'top_k', 'min_p', 'stop', 'seed', 'presence_penalty', 'frequency_penalty', 'logprobs', 'echo'];

/** Legacy text completions (used by code-completion tools). Server models only. */
export async function POST(req: NextRequest) {
  const auth = authenticateKey(req, 'chat', { slot: true });
  if ('error' in auth) return auth.error;
  let released = false; const done = () => { if (!released) { released = true; auth.release(); } };
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { done(); return apiError(400, 'Body must be valid JSON'); }
  const id = String(b.model ?? '');
  if (typeof b.prompt !== 'string' && !Array.isArray(b.prompt)) { done(); return apiError(400, '"prompt" is required'); }
  const model = resolveGatewayModel(id, auth.key.userId); const { enabled, autoLoad } = readGatewaySettings();
  if (!model || !enabled.includes(id) || !keyMayUseModel(auth.key, id)) { done(); return apiError(404, `The model "${id}" does not exist or is not available to this key`, 'invalid_request_error', 'model_not_found'); }
  if (stateOf(id).state === 'stopped' && !autoLoad) { done(); return apiError(503, `The model "${id}" is switched off`, 'server_error', 'model_off'); }
  const up: Record<string, unknown> = { model: id };
  for (const k of PASS) if (b[k] !== undefined) up[k] = b[k];
  up.max_tokens = Math.max(1, Math.min(GATEWAY_LIMITS.maxTokens, Math.floor(Number(b.max_tokens) || 256)));
  const stream = b.stream === true; if (stream) { up.stream = true; up.stream_options = { include_usage: true }; }
  let backend;
  try { backend = await acquire(id, model.path); } catch (e) { done(); return apiError(503, (e as Error).message, 'server_error', 'model_unavailable'); }
  const ctl = new AbortController(); req.signal.addEventListener('abort', () => ctl.abort());
  try {
    const r = await fetch(`http://127.0.0.1:${backend.port}/v1/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(up), signal: ctl.signal });
    if (!stream || !r.ok || !r.body) { const t = await r.text(); backend.release(); done(); recordUsage(auth.key.id); return new Response(t, { status: r.status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }); }
    const reader = r.body.getReader(); let fin = false;
    const end = () => { if (fin) return; fin = true; backend.release(); done(); recordUsage(auth.key.id); };
    return new Response(new ReadableStream({
      async pull(c) { try { const { done: d, value } = await reader.read(); if (d) { c.close(); end(); } else c.enqueue(value); } catch (e) { c.error(e); end(); } },
      cancel() { ctl.abort(); end(); },
    }), { headers: { ...CORS_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' } });
  } catch (e) { backend.release(); done(); return apiError(502, (e as Error).message, 'server_error', 'upstream_error'); }
}
