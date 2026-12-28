/**
 * Server-issued API keys for the OpenAI-compatible gateway (/v1/*).
 *
 * - The secret (`nxk_...`) is shown once at creation; only its SHA-256 is stored (data/api-keys.json, mode 600).
 * - A key is owned by a user, has scopes (`chat` = models, `agents` = agent runs), an optional model
 *   allow-list, a requests-per-minute limit and a concurrency limit.
 * - Revocation takes effect immediately (the file is the source of truth; checked on every request).
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export type KeyScope = 'chat' | 'agents';

export interface ApiKeyRecord {
  id: string;
  name: string;
  /** First characters of the secret, to recognise a key in lists. */
  prefix: string;
  hash: string;
  userId: string;
  scopes: KeyScope[];
  /** Model ids this key may call; empty = all models the owner may use. */
  models: string[];
  rpm: number;
  maxConcurrent: number;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
}

export type PublicKey = Omit<ApiKeyRecord, 'hash'>;

const g = globalThis as Record<string, unknown>;
const file = () => (process.env.API_KEYS_PATH || '').trim() || path.join(process.cwd(), 'data', 'api-keys.json');

function load(): ApiKeyRecord[] {
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return Array.isArray(j.keys) ? j.keys : [];
  } catch { return []; }
}

function save(keys: ApiKeyRecord[]) {
  const f = file();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ keys }, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const clean = (r: ApiKeyRecord): PublicKey => { const { hash: _h, ...rest } = r; void _h; return rest; };

export function createApiKey(input: { name: string; userId: string; scopes?: KeyScope[]; models?: string[]; rpm?: number; maxConcurrent?: number }): { secret: string; key: PublicKey } {
  const secret = `nxk_${crypto.randomBytes(24).toString('base64url')}`;
  const rec: ApiKeyRecord = {
    id: crypto.randomBytes(6).toString('hex'),
    name: String(input.name || 'key').slice(0, 60),
    prefix: secret.slice(0, 10),
    hash: sha(secret),
    userId: input.userId,
    scopes: (input.scopes?.length ? input.scopes : ['chat']).filter((s): s is KeyScope => s === 'chat' || s === 'agents'),
    models: (input.models ?? []).map((m) => String(m).slice(0, 200)).slice(0, 50),
    rpm: Math.max(1, Math.min(6000, Math.floor(input.rpm ?? 60))),
    maxConcurrent: Math.max(1, Math.min(32, Math.floor(input.maxConcurrent ?? 2))),
    createdAt: Date.now(), requests: 0, promptTokens: 0, completionTokens: 0,
  };
  const keys = load(); keys.push(rec); save(keys);
  return { secret, key: clean(rec) };
}

export function listApiKeys(userId?: string): PublicKey[] {
  return load().filter((k) => !userId || k.userId === userId).map(clean);
}

export function revokeApiKey(id: string, userId?: string): boolean {
  const keys = load(); const k = keys.find((x) => x.id === id && (!userId || x.userId === userId));
  if (!k || k.revokedAt) return false;
  k.revokedAt = Date.now(); save(keys); return true;
}

/** The active key for a presented secret, or null. */
export function verifyApiKey(secret: string | null | undefined): ApiKeyRecord | null {
  if (!secret || !secret.startsWith('nxk_') || secret.length > 100) return null;
  const h = sha(secret);
  const k = load().find((x) => x.hash === h);
  return k && !k.revokedAt ? k : null;
}

export function recordUsage(id: string, promptTokens = 0, completionTokens = 0) {
  const keys = load(); const k = keys.find((x) => x.id === id); if (!k) return;
  k.requests += 1; k.promptTokens += promptTokens; k.completionTokens += completionTokens; k.lastUsedAt = Date.now();
  save(keys);
}

// ── Limits (in memory; per key) ──
if (!g.__nexus_key_hits) g.__nexus_key_hits = new Map<string, number[]>();
if (!g.__nexus_key_inflight) g.__nexus_key_inflight = new Map<string, number>();
const hits = g.__nexus_key_hits as Map<string, number[]>;
const inflight = g.__nexus_key_inflight as Map<string, number>;

/** Counts a request against the key's per-minute limit. Returns seconds to wait, or 0 if allowed. */
export function checkRate(k: Pick<ApiKeyRecord, 'id' | 'rpm'>, now = Date.now()): number {
  const list = (hits.get(k.id) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= k.rpm) { hits.set(k.id, list); return Math.max(1, Math.ceil((list[0] + 60_000 - now) / 1000)); }
  list.push(now); hits.set(k.id, list); return 0;
}

/** Reserve a concurrency slot; returns a release function or null if the key is at its limit. */
export function acquireSlot(k: Pick<ApiKeyRecord, 'id' | 'maxConcurrent'>): (() => void) | null {
  const n = inflight.get(k.id) ?? 0;
  if (n >= k.maxConcurrent) return null;
  inflight.set(k.id, n + 1);
  let done = false;
  return () => { if (done) return; done = true; inflight.set(k.id, Math.max(0, (inflight.get(k.id) ?? 1) - 1)); };
}

export function keyMayUseModel(k: Pick<ApiKeyRecord, 'models'>, model: string): boolean {
  return k.models.length === 0 || k.models.includes(model);
}
