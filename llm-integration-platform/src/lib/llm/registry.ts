/**
 * LLM provider registry — the single place that knows which providers exist, in what order, with
 * which models and keys.
 *
 * Sources, merged (later wins per field):
 *   1. presets (src/lib/llm/presets.ts) — defaults for well-known providers
 *   2. environment — LLM_CHAIN plus, per provider name N:
 *        LLM_<N>_TYPE, LLM_<N>_BASE_URL, LLM_<N>_API_KEY, LLM_<N>_MODEL (comma list)
 *      or the preset's conventional vars (GROQ_API_KEY, GROQ_MODEL, …). "custom" keeps the original
 *      LLM_PROVIDER / LLM_MODEL / LLM_API_KEY / LLM_API_BASE settings.
 *   3. data/llm-providers.json — written by the Admin → AI providers page; hot-reloaded (no restart).
 *      API keys stored there are encrypted with AES-256-GCM (key derived from AUTH_SECRET).
 *
 * Any OpenAI-compatible service works with type "openai-compatible" + base URL, so new providers
 * need configuration, not code.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createGateway, type LanguageModel } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { PRESETS, PROVIDER_TYPES, type ProviderType } from './presets';

export interface Endpoint {
  /** Unique id, e.g. "groq:qwen/qwen3.8-27b" */
  id: string;
  /** Provider name in the chain (groq, openrouter, custom, my-vllm …) */
  provider: string;
  kind: ProviderType;
  model: string;
  apiKey: string;
  baseURL?: string;
  headers?: Record<string, string>;
}

export interface ProviderView {
  name: string;
  label: string;
  type: ProviderType;
  baseURL?: string;
  models: string[];
  enabled: boolean;
  hasKey: boolean;
  /** Last 4 characters of the key, for recognition. Never the key itself. */
  keyHint?: string;
  /** Where the key comes from: an env var name, "admin" (stored encrypted), or "none". */
  keySource: string;
  source: 'preset' | 'env' | 'admin' | 'env+admin';
  inChain: boolean;
  usable: boolean;
  problem?: string;
}

interface StoredProvider {
  type?: ProviderType;
  baseURL?: string;
  models?: string[];
  apiKeyEnc?: string;
  enabled?: boolean;
}
interface StoredConfig {
  version: 1;
  chain?: string[];
  providers: Record<string, StoredProvider>;
  updatedAt?: string;
  updatedBy?: string;
}

interface ResolvedProvider {
  name: string;
  label: string;
  type: ProviderType;
  baseURL?: string;
  models: string[];
  enabled: boolean;
  apiKey: string;
  keySource: string;
  keyOptional: boolean;
  headers?: Record<string, string>;
  source: ProviderView['source'];
  problem?: string;
}

export const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const env = (k: string) => (process.env[k] || '').trim();
const envName = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
const list = (v: string) => v.split(',').map(s => s.trim()).filter(Boolean);

// ── stored config (admin page) ───────────────────────────────────────
export function configPath(): string {
  return env('LLM_CONFIG_PATH') || path.join(process.cwd(), 'data', 'llm-providers.json');
}

let cached: { mtimeMs: number; path: string; cfg: StoredConfig } | null = null;

export function loadStoredConfig(): StoredConfig {
  const p = configPath();
  let st: fs.Stats;
  try { st = fs.statSync(p); } catch { cached = null; return { version: 1, providers: {} }; }
  if (cached && cached.path === p && cached.mtimeMs === st.mtimeMs) return cached.cfg;
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as StoredConfig;
    const cfg: StoredConfig = { version: 1, providers: raw.providers && typeof raw.providers === 'object' ? raw.providers : {}, chain: Array.isArray(raw.chain) ? raw.chain : undefined, updatedAt: raw.updatedAt, updatedBy: raw.updatedBy };
    cached = { mtimeMs: st.mtimeMs, path: p, cfg };
    return cfg;
  } catch (e) {
    console.error(`[llm] ignoring unreadable ${p}: ${e instanceof Error ? e.message : String(e)}`);
    return { version: 1, providers: {} };
  }
}

function writeStoredConfig(cfg: StoredConfig) {
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
  fs.chmodSync(p, 0o600);
  cached = null;
}

// ── key encryption ───────────────────────────────────────────────────
function keyMaterial(): Buffer {
  const secret = env('AUTH_SECRET');
  if (secret.length < 32) throw new Error('AUTH_SECRET must be set (≥32 chars) to store API keys');
  return crypto.createHash('sha256').update(`nexus-llm-keys:${secret}`).digest();
}

export function encryptKey(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyMaterial(), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

export function decryptKey(enc: string): string {
  const [v, iv, tag, ct] = enc.split(':');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('unrecognised key format');
  const d = crypto.createDecipheriv('aes-256-gcm', keyMaterial(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

// ── resolution ───────────────────────────────────────────────────────
function chainNames(stored: StoredConfig): { names: string[]; source: 'admin' | 'env' | 'default' } {
  if (stored.chain && stored.chain.length) return { names: stored.chain.filter(n => PROVIDER_NAME_RE.test(n)), source: 'admin' };
  if (env('LLM_CHAIN')) return { names: list(env('LLM_CHAIN').toLowerCase()), source: 'env' };
  return { names: ['custom'], source: 'default' };
}

function resolveProvider(name: string, stored: StoredConfig): ResolvedProvider {
  const preset = PRESETS[name];
  const s = stored.providers[name];
  const N = envName(name);
  let problem: string | undefined;

  // custom = the original single-provider settings
  if (name === 'custom') {
    const t = (env('LLM_PROVIDER') || 'google').toLowerCase() as ProviderType;
    const type = (s?.type ?? (PROVIDER_TYPES.includes(t) ? t : 'openai-compatible')) as ProviderType;
    const baseURL = s?.baseURL ?? (env('LLM_API_BASE') || undefined);
    let apiKey = env('LLM_API_KEY');
    let keySource = apiKey ? 'LLM_API_KEY' : 'none';
    if (s?.apiKeyEnc) { try { apiKey = decryptKey(s.apiKeyEnc); keySource = 'admin'; } catch { problem = 'stored key cannot be decrypted (AUTH_SECRET changed?) — re-enter it'; } }
    const models = s?.models?.length ? s.models : env('LLM_MODEL') ? [env('LLM_MODEL')] : type === 'google' ? ['gemini-3.5-flash-lite'] : [];
    return {
      name, label: 'Custom (LLM_* settings)', type, baseURL, models, enabled: s?.enabled ?? true, apiKey, keySource,
      keyOptional: type === 'openai-compatible' && Boolean(baseURL), source: s ? (env('LLM_PROVIDER') ? 'env+admin' : 'admin') : 'env', problem,
    };
  }

  const envType = env(`LLM_${N}_TYPE`).toLowerCase() as ProviderType;
  const type = (s?.type ?? (PROVIDER_TYPES.includes(envType) ? envType : preset?.type ?? 'openai-compatible')) as ProviderType;
  const legacyBase = name === 'groq' ? env('GROQ_API_BASE') : name === 'openrouter' ? env('OPENROUTER_API_BASE') : '';
  const baseURL = s?.baseURL ?? (env(`LLM_${N}_BASE_URL`) || legacyBase || preset?.baseURL || undefined);

  let apiKey = env(`LLM_${N}_API_KEY`);
  let keySource = apiKey ? `LLM_${N}_API_KEY` : 'none';
  if (!apiKey && preset) {
    for (const k of preset.keyEnv) if (env(k)) { apiKey = env(k); keySource = k; break; }
  }
  if (s?.apiKeyEnc) {
    try { apiKey = decryptKey(s.apiKeyEnc); keySource = 'admin'; } catch { problem = 'stored key cannot be decrypted (AUTH_SECRET changed?) — re-enter it'; }
  }
  const envModels = list(env(`LLM_${N}_MODEL`)).length ? list(env(`LLM_${N}_MODEL`)) : preset?.modelEnv ? list(env(preset.modelEnv)) : [];
  const models = s?.models?.length ? s.models : envModels.length ? envModels : preset?.defaultModels ?? [];
  const fromEnv = Boolean(env(`LLM_${N}_TYPE`) || env(`LLM_${N}_BASE_URL`) || env(`LLM_${N}_API_KEY`) || env(`LLM_${N}_MODEL`) || (keySource !== 'none' && keySource !== 'admin'));
  return {
    name, label: preset?.label ?? name, type, baseURL, models, enabled: s?.enabled ?? true, apiKey, keySource,
    keyOptional: Boolean(preset?.keyOptional), headers: preset?.headers,
    source: s ? (fromEnv ? 'env+admin' : 'admin') : fromEnv ? 'env' : 'preset', problem,
  };
}

function usabilityProblem(p: ResolvedProvider): string | undefined {
  if (p.problem) return p.problem;
  if (!p.enabled) return 'disabled';
  if (!p.apiKey && !p.keyOptional) return 'no API key';
  if (!p.models.length) return 'no model configured';
  if (p.type === 'openai-compatible' && !p.baseURL) return 'no base URL';
  return undefined;
}

/** The ordered list of usable endpoints (one per provider × model). Throws if none. */
export function resolveChain(): Endpoint[] {
  const stored = loadStoredConfig();
  const { names } = chainNames(stored);
  const seen = new Set<string>();
  const out: Endpoint[] = [];
  for (const name of names) {
    const p = resolveProvider(name, stored);
    if (usabilityProblem(p)) continue;
    for (const model of p.models) {
      const id = `${name}:${model}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, provider: name, kind: p.type, model, apiKey: p.apiKey || 'not-needed', baseURL: p.baseURL, headers: p.headers });
    }
  }
  if (!out.length) {
    throw new Error('No LLM provider is configured. Add an API key in .env.local (e.g. GROQ_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_API_KEY, OPENROUTER_API_KEY) or on Admin → AI providers.');
  }
  return out;
}

/** Build the AI SDK model for an endpoint. */
export function buildModel(ep: Endpoint): LanguageModel {
  switch (ep.kind) {
    case 'openai':
      return createOpenAI({ apiKey: ep.apiKey, baseURL: ep.baseURL, headers: ep.headers })(ep.model);
    case 'anthropic':
      return createAnthropic({ apiKey: ep.apiKey, baseURL: ep.baseURL, headers: ep.headers })(ep.model);
    case 'google':
      return createGoogle({ apiKey: ep.apiKey, baseURL: ep.baseURL, headers: ep.headers })(ep.model);
    case 'gateway':
      return createGateway({ apiKey: ep.apiKey, baseURL: ep.baseURL, headers: ep.headers })(ep.model);
    case 'openai-compatible':
      return createOpenAICompatible({ name: ep.provider, baseURL: ep.baseURL!, apiKey: ep.apiKey, headers: ep.headers }).chatModel(ep.model);
  }
}

// ── admin view + changes ─────────────────────────────────────────────
export function getAdminState() {
  const stored = loadStoredConfig();
  const chain = chainNames(stored);
  const names = new Set<string>([...chain.names, ...Object.keys(stored.providers), ...Object.keys(PRESETS), 'custom']);
  const providers: ProviderView[] = Array.from(names).filter(n => PROVIDER_NAME_RE.test(n)).map(name => {
    const p = resolveProvider(name, stored);
    const problem = usabilityProblem(p);
    return {
      name, label: p.label, type: p.type, baseURL: p.baseURL, models: p.models, enabled: p.enabled,
      hasKey: Boolean(p.apiKey), keyHint: p.apiKey && p.keySource !== 'none' ? `…${p.apiKey.slice(-4)}` : undefined,
      keySource: p.keySource, source: p.source, inChain: chain.names.includes(name), usable: !problem, problem,
    };
  });
  return {
    chain: chain.names,
    chainSource: chain.source,
    providers,
    presets: Object.entries(PRESETS).map(([name, p]) => ({ name, label: p.label, type: p.type, baseURL: p.baseURL, keyEnv: p.keyEnv, defaultModels: p.defaultModels, docs: p.docs })),
    types: PROVIDER_TYPES,
    configPath: configPath(),
    updatedAt: stored.updatedAt,
    updatedBy: stored.updatedBy,
  };
}

export interface ProviderPatch {
  type?: ProviderType;
  baseURL?: string | null;
  models?: string[] | null;
  enabled?: boolean;
  /** New key; null clears the stored key (env key, if any, applies again). */
  apiKey?: string | null;
  remove?: boolean;
}

export interface ConfigPatch {
  /** New order; null resets to LLM_CHAIN from the environment. */
  chain?: string[] | null;
  providers?: Record<string, ProviderPatch>;
}

/** Validate and apply an admin change. Throws with a user-facing message on invalid input. */
export function applyConfigPatch(patch: ConfigPatch, updatedBy: string) {
  const stored = loadStoredConfig();
  const next: StoredConfig = { version: 1, chain: stored.chain ? [...stored.chain] : undefined, providers: { ...stored.providers } };

  for (const [name, p] of Object.entries(patch.providers ?? {})) {
    if (!PROVIDER_NAME_RE.test(name)) throw new Error(`invalid provider name "${name}" (lowercase letters, digits, - and _; max 32)`);
    if (p.remove) { delete next.providers[name]; continue; }
    const cur: StoredProvider = { ...(next.providers[name] ?? {}) };
    if (p.type !== undefined) {
      if (!PROVIDER_TYPES.includes(p.type)) throw new Error(`invalid type "${p.type}"`);
      cur.type = p.type;
    }
    if (p.baseURL !== undefined) {
      if (p.baseURL === null || p.baseURL === '') delete cur.baseURL;
      else {
        let u: URL;
        try { u = new URL(p.baseURL); } catch { throw new Error(`invalid base URL for ${name}`); }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`base URL for ${name} must be http(s)`);
        if (u.username || u.password) throw new Error(`base URL for ${name} must not contain credentials`);
        cur.baseURL = u.toString().replace(/\/$/, '');
      }
    }
    if (p.models !== undefined) {
      if (p.models === null) delete cur.models;
      else {
        if (!Array.isArray(p.models) || p.models.length > 10) throw new Error(`models for ${name}: up to 10`);
        const ms = p.models.map(m => String(m).trim()).filter(Boolean);
        if (ms.some(m => m.length > 200 || /\s/.test(m))) throw new Error(`invalid model id for ${name}`);
        cur.models = Array.from(new Set(ms));
      }
    }
    if (p.enabled !== undefined) cur.enabled = Boolean(p.enabled);
    if (p.apiKey !== undefined) {
      if (p.apiKey === null || p.apiKey === '') delete cur.apiKeyEnc;
      else {
        const k = String(p.apiKey).trim();
        if (k.length > 500 || /\s/.test(k)) throw new Error(`invalid API key for ${name}`);
        cur.apiKeyEnc = encryptKey(k);
      }
    }
    next.providers[name] = cur;
  }

  if (patch.chain !== undefined) {
    if (patch.chain === null) delete next.chain;
    else {
      if (!Array.isArray(patch.chain) || patch.chain.length > 20) throw new Error('chain: up to 20 providers');
      const names = patch.chain.map(n => String(n).trim().toLowerCase());
      for (const n of names) {
        if (!PROVIDER_NAME_RE.test(n)) throw new Error(`invalid provider name "${n}" in chain`);
        if (!PRESETS[n] && n !== 'custom' && !next.providers[n] && !env(`LLM_${envName(n)}_TYPE`) && !env(`LLM_${envName(n)}_BASE_URL`)) {
          throw new Error(`unknown provider "${n}" — add it first`);
        }
      }
      next.chain = Array.from(new Set(names));
    }
  }

  next.updatedAt = new Date().toISOString();
  next.updatedBy = updatedBy;
  writeStoredConfig(next);
  return getAdminState();
}

/** Endpoints of one provider (ignores the chain; used by "Test" in the admin page). */
export function endpointsForProvider(name: string): { endpoints: Endpoint[]; problem?: string } {
  const p = resolveProvider(name, loadStoredConfig());
  const problem = usabilityProblem(p);
  if (problem && problem !== 'disabled') return { endpoints: [], problem };
  return { endpoints: p.models.map(model => ({ id: `${name}:${model}`, provider: name, kind: p.type, model, apiKey: p.apiKey || 'not-needed', baseURL: p.baseURL, headers: p.headers })) };
}

/** Ask the provider which models it offers, so names never have to be hardcoded. */
export async function listRemoteModels(name: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const p = resolveProvider(name, loadStoredConfig());
  if (!p.apiKey && !p.keyOptional) throw new Error('no API key');
  const signal = AbortSignal.timeout(15000);
  const getJson = async (url: string, headers: Record<string, string>) => {
    const res = await fetchImpl(url, { headers, signal });
    if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  let ids: string[] = [];
  switch (p.type) {
    case 'openai':
    case 'openai-compatible': {
      const base = (p.baseURL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
      const d = await getJson(`${base}/models`, { ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}), ...(p.headers ?? {}) });
      ids = ((d.data as { id?: string }[]) ?? []).map(m => String(m.id ?? ''));
      break;
    }
    case 'anthropic': {
      const d = await getJson(`${(p.baseURL ?? 'https://api.anthropic.com/v1').replace(/\/$/, '')}/models?limit=100`, { 'x-api-key': p.apiKey, 'anthropic-version': '2023-06-01' });
      ids = ((d.data as { id?: string }[]) ?? []).map(m => String(m.id ?? ''));
      break;
    }
    case 'google': {
      const base = (p.baseURL ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
      const d = await getJson(`${base}/models?pageSize=200`, { 'x-goog-api-key': p.apiKey });
      ids = ((d.models as { name?: string; supportedGenerationMethods?: string[] }[]) ?? [])
        .filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
        .map(m => String(m.name ?? '').replace(/^models\//, ''));
      break;
    }
    case 'gateway': {
      const gw = createGateway({ apiKey: p.apiKey, baseURL: p.baseURL });
      const meta = await gw.getAvailableModels();
      ids = meta.models.map(m => m.id);
      break;
    }
  }
  return Array.from(new Set(ids.filter(Boolean))).sort().slice(0, 1000);
}
