/**
 * Model Scout policy — one place for trust, safety margins and budgets.
 * Change behaviour here, not in prompts. See docs/model-scout-plan.md.
 */

/** Publishers whose own repos are trusted (official model makers). */
export const OFFICIAL_PUBLISHERS = [
  'Qwen', 'google', 'LiquidAI', 'ornith-ai', 'ibm-granite', 'nvidia', 'microsoft', 'meta-llama', 'mistralai',
  'HuggingFaceTB', 'openbmb', 'deepseek-ai', 'openai', 'allenai', 'tencent', 'baidu',
] as const;

/** Well-known quantizers whose builds are trusted for automatic recommendation. */
export const TRUSTED_QUANTIZERS = ['unsloth', 'bartowski', 'lmstudio-community', 'ggml-org', 'mlx-community'] as const;

/** Orgs the scout scans for new releases (in addition to catalog models). */
export const WATCHLIST_ORGS = ['Qwen', 'ornith-ai', 'LiquidAI', 'google', 'ibm-granite', 'nvidia', 'HuggingFaceTB', 'openbmb', 'microsoft', 'mistralai'] as const;

/**
 * Repos matching these are never recommended automatically (safety-modified or unvetted variants).
 * Matched against the full repo id and file name.
 */
export const BLOCKED_NAME_PATTERNS: RegExp[] = [
  /uncensor/i, /abliterat/i, /heretic/i, /jailbr(ea|o)k/i, /\bnsfw\b/i, /\blewd\b/i, /decensor/i, /unfiltered/i, /\brp[-_]?model/i,
];

/** Licenses that are fine for automatic recommendation. Others still pass but carry a warning. */
export const PERMISSIVE_LICENSES = new Set([
  'apache-2.0', 'mit', 'bsd-2-clause', 'bsd-3-clause', 'llama3', 'llama3.1', 'llama3.2', 'llama3.3', 'llama4', 'gemma', 'openrail', 'creativeml-openrail-m',
]);

export const MARGINS = {
  /** Model + KV + overhead must fit in this fraction of total RAM … */
  ramOfTotal: 0.70,
  /** … and, when free RAM is measured, in this fraction of free RAM. */
  ramOfFree: 0.85,
  /** "Fully on GPU" only if it needs at most this fraction of VRAM. */
  vramOfTotal: 0.90,
  /** Free disk must be at least this multiple of the download size. */
  diskMultiple: 1.25,
  /** Never plan a context smaller than this. */
  minContext: 2048,
  /** Default context the memory check plans for when the task doesn't say. */
  defaultContext: 8192,
  /** Fixed runtime overhead (GB) + fraction of weights for compute buffers. */
  overheadGB: 0.5,
  overheadFraction: 0.05,
} as const;

export const BUDGETS = {
  /** Catalog models (pre-ranked by the offline scorer) to look up live. */
  catalogSeeds: 8,
  /** Newly discovered base models from the watch-list orgs to consider. */
  discoveredSeeds: 6,
  /** Quantized repos inspected per base model. */
  reposPerBase: 3,
  /** Discovered models must be newer than this many months. */
  discoveryMaxAgeMonths: 9,
  /** HF responses are cached this long. */
  cacheTtlMs: 24 * 3600 * 1000,
  /** Parallel HF requests. */
  concurrency: 6,
  /** Per-request timeout. */
  requestTimeoutMs: 15000,
  /** Options returned to agents/UI. */
  options: 8,
  /** Largest single download the server will start (GB). */
  maxDownloadGB: 120,
} as const;

export type TrustTier = 'official' | 'quantizer' | 'community';

export function trustTier(repoId: string): TrustTier {
  const org = repoId.split('/')[0];
  if ((OFFICIAL_PUBLISHERS as readonly string[]).includes(org)) return 'official';
  if ((TRUSTED_QUANTIZERS as readonly string[]).includes(org)) return 'quantizer';
  return 'community';
}

export function isBlockedName(text: string): boolean {
  return BLOCKED_NAME_PATTERNS.some(re => re.test(text));
}

/** Strict repo id check (owner/name). */
export function isValidRepoId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(id) && !id.includes('..');
}
