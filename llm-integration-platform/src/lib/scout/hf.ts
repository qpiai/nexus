/**
 * Minimal Hugging Face Hub client for the Model Scout.
 * Read-only, cached (BUDGETS.cacheTtlMs), timeout-bounded, concurrency-limited.
 * Only ever talks to huggingface.co. HF_TOKEN (optional) enables gated repos.
 */
import { BUDGETS, isValidRepoId } from './config';

const HF = 'https://huggingface.co';

export interface HfModelSummary {
  id: string;
  downloads: number;
  likes: number;
  createdAt?: string;
  pipelineTag?: string;
  tags: string[];
}

export interface HfFile {
  path: string;
  size: number;
  /** SHA-256 of the file content (LFS oid) when the file is stored in LFS/Xet. */
  sha256?: string;
}

export interface HfRepoInfo {
  id: string;
  /** Commit the information (and later downloads) are pinned to. */
  sha: string;
  gated: boolean;
  license?: string;
  baseModels: string[];
  tags: string[];
  pipelineTag?: string;
  createdAt?: string;
  lastModified?: string;
  downloads: number;
  likes: number;
  modelType?: string;
  /** Total parameters from safetensors metadata (base repos). */
  paramsTotal?: number;
  /** GGUF header facts, when the repo has GGUF files. */
  gguf?: { architecture?: string; totalParams?: number; contextLength?: number; chatTemplate?: string };
  files: HfFile[];
}

/** Attention layout from config.json — drives the KV-cache estimate. */
export interface HfAttentionConfig {
  numLayers: number;
  numKvHeads: number;
  headDim: number;
  /** Count of layers per attention type. Layers without a KV cache (linear, conv, mamba) are omitted. */
  fullAttentionLayers: number;
  slidingAttentionLayers: number;
  slidingWindow?: number;
  maxContext?: number;
}

// ── cache + concurrency ──
type CacheEntry = { at: number; value: unknown };
const g = globalThis as Record<string, unknown>;
if (!g.__nexus_hf_cache) g.__nexus_hf_cache = new Map<string, CacheEntry>();
const cache = g.__nexus_hf_cache as Map<string, CacheEntry>;

let active = 0;
const waiters: Array<() => void> = [];
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= BUDGETS.concurrency) await new Promise<void>(r => waiters.push(r));
  active++;
  try { return await fn(); } finally { active--; waiters.shift()?.(); }
}

export class HfError extends Error {
  constructor(message: string, public status?: number) { super(message); }
}

export function clearHfCache() { cache.clear(); }

let fetchImpl: typeof fetch = (...a) => fetch(...a);
/** Tests inject a fake fetch. */
export function setHfFetch(f: typeof fetch) { fetchImpl = f; }

async function hfFetch(path: string, kind: 'json' | 'text'): Promise<unknown> {
  const key = `${kind}:${path}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < BUDGETS.cacheTtlMs) return hit.value;
  return withSlot(async () => {
    const headers: Record<string, string> = { 'User-Agent': 'nexus-model-scout/1.0' };
    const token = (process.env.HF_TOKEN || '').trim();
    if (token) headers.Authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await fetchImpl(`${HF}${path}`, { headers, signal: AbortSignal.timeout(BUDGETS.requestTimeoutMs) });
    } catch (e) {
      throw new HfError(`Hugging Face unreachable: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!res.ok) throw new HfError(`Hugging Face ${res.status} for ${path.split('?')[0]}`, res.status);
    const value = kind === 'json' ? await res.json() : await res.text();
    cache.set(key, { at: Date.now(), value });
    return value;
  });
}

function q(params: Record<string, string | number | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.append(k, String(v));
  return u.toString();
}

function toSummary(m: Record<string, unknown>): HfModelSummary {
  return {
    id: String(m.id ?? m.modelId ?? ''),
    downloads: Number(m.downloads ?? 0),
    likes: Number(m.likes ?? 0),
    createdAt: typeof m.createdAt === 'string' ? m.createdAt : undefined,
    pipelineTag: typeof m.pipeline_tag === 'string' ? m.pipeline_tag : undefined,
    tags: Array.isArray(m.tags) ? (m.tags as unknown[]).map(String) : [],
  };
}

export async function searchModels(opts: { search?: string; author?: string; filter?: string; sort?: 'downloads' | 'createdAt' | 'likes' | 'trendingScore'; limit?: number }): Promise<HfModelSummary[]> {
  if (opts.author && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(opts.author)) throw new HfError('invalid author');
  const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
  const data = await hfFetch(`/api/models?${q({ search: opts.search?.slice(0, 100), author: opts.author, filter: opts.filter, sort: opts.sort ?? 'downloads', direction: -1, limit })}`, 'json');
  return (Array.isArray(data) ? data : []).map(m => toSummary(m as Record<string, unknown>)).filter(m => isValidRepoId(m.id));
}

/** Every repo that declares itself a quantization of `baseRepo` (Hugging Face model tree). */
export async function listQuantizations(baseRepo: string, limit = 30): Promise<HfModelSummary[]> {
  if (!isValidRepoId(baseRepo)) throw new HfError('invalid repo id');
  return searchModels({ filter: `base_model:quantized:${baseRepo}`, sort: 'downloads', limit });
}

export async function getRepoInfo(repoId: string): Promise<HfRepoInfo> {
  if (!isValidRepoId(repoId)) throw new HfError('invalid repo id');
  const fields = ['sha', 'gated', 'cardData', 'lastModified', 'createdAt', 'config', 'tags', 'pipeline_tag', 'downloads', 'likes', 'safetensors'];
  const info = await hfFetch(`/api/models/${repoId}?${fields.map(f => `expand[]=${f}`).join('&')}`, 'json') as Record<string, unknown>;
  const sha = String(info.sha ?? '');
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new HfError(`no commit sha for ${repoId}`);
  const card = (info.cardData ?? {}) as Record<string, unknown>;
  const base = card.base_model;
  const baseModels = (Array.isArray(base) ? base : base ? [base] : []).map(String).filter(isValidRepoId);
  const tags = Array.isArray(info.tags) ? (info.tags as unknown[]).map(String) : [];
  const config = (info.config ?? {}) as Record<string, unknown>;

  // File list pinned to the same commit
  const tree = await hfFetch(`/api/models/${repoId}/tree/${sha}?recursive=true`, 'json');
  const files: HfFile[] = (Array.isArray(tree) ? tree : [])
    .filter((f: Record<string, unknown>) => f.type === 'file')
    .map((f: Record<string, unknown>) => {
      const lfs = (f.lfs ?? {}) as Record<string, unknown>;
      const oid = typeof lfs.oid === 'string' && /^[0-9a-f]{64}$/.test(lfs.oid) ? lfs.oid : undefined;
      return { path: String(f.path), size: Number(lfs.size ?? f.size ?? 0), sha256: oid };
    });

  let gguf: HfRepoInfo['gguf'];
  if (files.some(f => f.path.endsWith('.gguf'))) {
    try {
      const gi = await hfFetch(`/api/models/${repoId}?expand[]=gguf&expand[]=sha`, 'json') as Record<string, unknown>;
      const gm = (gi.gguf ?? {}) as Record<string, unknown>;
      gguf = {
        architecture: typeof gm.architecture === 'string' ? gm.architecture : undefined,
        totalParams: typeof gm.total === 'number' ? gm.total : undefined,
        contextLength: typeof gm.context_length === 'number' ? gm.context_length : undefined,
        chatTemplate: typeof gm.chat_template === 'string' ? gm.chat_template.slice(0, 20000) : undefined,
      };
    } catch { /* metadata is a bonus; gates fail closed without it */ }
  }

  return {
    id: repoId,
    sha,
    gated: Boolean(info.gated),
    license: typeof card.license === 'string' ? card.license : undefined,
    baseModels,
    tags,
    pipelineTag: typeof info.pipeline_tag === 'string' ? info.pipeline_tag : undefined,
    createdAt: typeof info.createdAt === 'string' ? info.createdAt : undefined,
    lastModified: typeof info.lastModified === 'string' ? info.lastModified : undefined,
    downloads: Number(info.downloads ?? 0),
    likes: Number(info.likes ?? 0),
    modelType: typeof config.model_type === 'string' ? config.model_type : undefined,
    paramsTotal: typeof (info.safetensors as Record<string, unknown> | undefined)?.total === 'number'
      ? (info.safetensors as Record<string, number>).total : undefined,
    gguf,
    files,
  };
}

/** Attention layout from the (base) model's config.json, for KV-cache sizing. */
export async function getAttentionConfig(repoId: string): Promise<HfAttentionConfig | null> {
  if (!isValidRepoId(repoId)) return null;
  let raw: string;
  try {
    raw = await hfFetch(`/${repoId}/raw/main/config.json`, 'text') as string;
  } catch {
    return null;
  }
  let c: Record<string, unknown>;
  try { c = JSON.parse(raw); } catch { return null; }
  const t = (c.text_config && typeof c.text_config === 'object' ? c.text_config : c) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const numLayers = num(t.num_hidden_layers);
  const heads = num(t.num_attention_heads);
  const numKvHeads = num(t.num_key_value_heads) ?? heads;
  const headDim = num(t.head_dim) ?? (num(t.hidden_size) && heads ? (num(t.hidden_size)! / heads) : undefined);
  if (!numLayers || !numKvHeads || !headDim) return null;

  let full = numLayers;
  let sliding = 0;
  const types = Array.isArray(t.layer_types) ? (t.layer_types as unknown[]).map(String) : null;
  if (types && types.length) {
    full = types.filter(x => x === 'full_attention' || x === 'attention' || x === 'global_attention').length;
    sliding = types.filter(x => x === 'sliding_attention' || x === 'local_attention').length;
  } else if (num(t.full_attention_interval)) {
    full = Math.ceil(numLayers / num(t.full_attention_interval)!);
  }
  return {
    numLayers,
    numKvHeads,
    headDim,
    fullAttentionLayers: full,
    slidingAttentionLayers: sliding,
    slidingWindow: num(t.sliding_window),
    maxContext: num(t.max_position_embeddings),
  };
}

/** Model card text (README), stripped of front-matter and HTML, capped. */
export async function getModelCard(repoId: string, maxChars = 6000): Promise<string> {
  if (!isValidRepoId(repoId)) throw new HfError('invalid repo id');
  const raw = await hfFetch(`/${repoId}/raw/main/README.md`, 'text') as string;
  return raw
    .replace(/^---[\s\S]*?\n---\n/, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars);
}

export function repoUrl(repoId: string, path?: string): string {
  return path ? `${HF}/${repoId}/blob/main/${path}` : `${HF}/${repoId}`;
}

/** Download URL pinned to a commit, so the file can't change between check and download. */
export function resolveUrl(repoId: string, sha: string, path: string): string {
  return `${HF}/${repoId}/resolve/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;
}
