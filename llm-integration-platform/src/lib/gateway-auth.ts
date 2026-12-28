import { NextRequest, NextResponse } from 'next/server';
import { verifyApiKey, checkRate, acquireSlot, type ApiKeyRecord, type KeyScope } from './api-keys';
import { CORS_HEADERS } from './gateway-normalize';

/** OpenAI-style error body so SDKs show a readable message. */
export function apiError(status: number, message: string, type = 'invalid_request_error', code?: string, headers?: Record<string, string>) {
  return NextResponse.json({ error: { message, type, code: code ?? null } }, { status, headers: { ...CORS_HEADERS, ...(headers ?? {}) } });
}

/** The key from "Authorization: Bearer nxk_…" or, for clients that use it, "X-Api-Key: nxk_…". */
export function bearer(req: NextRequest): string | null {
  const h = req.headers.get('authorization');
  if (h && /^Bearer /i.test(h)) return h.slice(7).trim();
  return req.headers.get('x-api-key')?.trim() || null;
}

export function corsPreflight() { return new NextResponse(null, { status: 204, headers: CORS_HEADERS }); }

export type GatewayAuth = { key: ApiKeyRecord; release: () => void } | { error: NextResponse };

/** Checks the API key, its scope and its rate/concurrency limits. The caller must call release() when done. */
export function authenticateKey(req: NextRequest, scope: KeyScope, opts: { slot?: boolean } = {}): GatewayAuth {
  const key = verifyApiKey(bearer(req));
  if (!key) return { error: apiError(401, 'Invalid or missing API key. Send "Authorization: Bearer nxk_..."', 'authentication_error', 'invalid_api_key') };
  if (!key.scopes.includes(scope)) return { error: apiError(403, `This key is not allowed to use "${scope}"`, 'permission_error', 'insufficient_scope') };
  const wait = checkRate(key);
  if (wait) return { error: apiError(429, `Rate limit of ${key.rpm} requests/minute reached. Retry in ${wait}s.`, 'rate_limit_error', 'rate_limit_exceeded', { 'Retry-After': String(wait) }) };
  let release = () => {};
  if (opts.slot) {
    const r = acquireSlot(key);
    if (!r) return { error: apiError(429, `This key allows ${key.maxConcurrent} concurrent request(s).`, 'rate_limit_error', 'too_many_concurrent') };
    release = r;
  }
  return { key, release };
}
