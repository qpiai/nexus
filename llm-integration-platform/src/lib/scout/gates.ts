/**
 * Deterministic gates. The LLM never decides whether something is safe to run — these do.
 * Every gate returns a verdict with a human-readable reason.
 */
import { MARGINS, PERMISSIVE_LICENSES, isBlockedName } from './config';
import type { Artifact } from './artifacts';
import type { HfAttentionConfig, HfRepoInfo } from './hf';
import { runtimeRejection, type RuntimeProfile } from '../runtime-profiles';

export interface GateVerdict { ok: boolean; reason?: string; warnings: string[] }

// ── 1. trust & security ──────────────────────────────────────────────
export function trustGate(info: HfRepoInfo, a: Artifact, opts: { allowCommunity?: boolean } = {}): GateVerdict {
  const warnings: string[] = [];
  const names = [a.repo, ...a.files.map(f => f.path)].join(' ');
  if (isBlockedName(names)) return { ok: false, reason: 'safety-modified variant (uncensored/abliterated or similar)', warnings };
  if (a.tier === 'community' && !opts.allowCommunity) {
    return { ok: false, reason: `publisher "${a.publisher}" is not on the trusted list (needs explicit approval)`, warnings };
  }
  if (info.gated && !(process.env.HF_TOKEN || '').trim()) return { ok: false, reason: 'gated repo and no HF_TOKEN configured', warnings };
  const files = a.projector ? [...a.files, a.projector] : a.files;
  if (files.some(f => !/\.(gguf|safetensors)$/i.test(f.path))) return { ok: false, reason: 'contains non-safetensors/GGUF weight files', warnings };
  if (a.downloadable && files.some(f => !f.sha256)) return { ok: false, reason: 'file has no published SHA-256, download could not be verified', warnings };
  const lic = (info.license ?? '').toLowerCase();
  if (!lic) warnings.push('no license declared');
  else if (/(^|-)nc(-|$)|non-?commercial/.test(lic)) warnings.push(`non-commercial license (${info.license})`);
  else if (!PERMISSIVE_LICENSES.has(lic)) warnings.push(`custom license (${info.license}) — review before commercial use`);
  return { ok: true, warnings };
}

// ── 2. runtime compatibility ─────────────────────────────────────────
export function runtimeGate(runtime: RuntimeProfile, a: Artifact, arch: string | undefined): GateVerdict {
  const reason = runtimeRejection(runtime, a.format, arch);
  return reason ? { ok: false, reason, warnings: [] } : { ok: true, warnings: [] };
}

// ── 3. memory with margin ────────────────────────────────────────────
export interface DeviceBudget {
  deviceType: string;
  ramTotalGB: number;
  /** Measured free RAM (Phase 2 clients report it). */
  ramFreeGB?: number;
  vramGB: number | null;
  /** Measured free VRAM (other apps may hold some). */
  vramFreeGB?: number;
  unifiedMemory: boolean;
  /** Total storage the user entered, or measured free disk. */
  storageTotalGB?: number;
  diskFreeGB?: number;
}

export type RunPlacement = 'gpu' | 'partial_gpu' | 'cpu' | 'unified';

export interface MemoryPlan {
  fits: boolean;
  ctx: number;
  memGB: number;
  weightsGB: number;
  kvGB: number;
  placement: RunPlacement;
  budgetGB: number;
  /** 0.25 = 25% of the budget left over. */
  marginPct: number;
  reason?: string;
}

/** KV-cache size in GB for `ctx` tokens (f16 cache). Linear/conv/SSM layers keep no per-token cache. */
export function kvCacheGB(att: HfAttentionConfig | null, ctx: number, fallbackParamB: number): number {
  if (!att) return 0.000008 * fallbackParamB * ctx; // conservative heuristic when config is unavailable
  const perLayerPerToken = 2 * att.numKvHeads * att.headDim * 2; // K+V, f16
  const fullBytes = perLayerPerToken * att.fullAttentionLayers * ctx;
  const slideTokens = att.slidingWindow ? Math.min(ctx, att.slidingWindow) : ctx;
  const slideBytes = perLayerPerToken * att.slidingAttentionLayers * slideTokens;
  return (fullBytes + slideBytes) / 1e9;
}

export function ramBudgetGB(b: DeviceBudget): number {
  const ofTotal = b.ramTotalGB * MARGINS.ramOfTotal;
  return b.ramFreeGB !== undefined ? Math.min(ofTotal, b.ramFreeGB * MARGINS.ramOfFree) : ofTotal;
}

/**
 * Find the largest context (from `targetCtx` down to the minimum) at which the model fits with margin.
 * Prefers full-GPU placement when VRAM is known and big enough.
 */
export function memoryGate(
  b: DeviceBudget,
  weightsBytes: number,
  att: HfAttentionConfig | null,
  paramB: number,
  targetCtx: number,
  minCtx: number,
  projectorBytes = 0,
): MemoryPlan {
  const weightsGB = (weightsBytes + projectorBytes) / 1e9;
  const overheadGB = MARGINS.overheadGB + weightsGB * MARGINS.overheadFraction;
  const ram = ramBudgetGB(b);
  const vram = !b.unifiedMemory && b.vramGB
    ? Math.min(b.vramGB * MARGINS.vramOfTotal, b.vramFreeGB !== undefined ? b.vramFreeGB * MARGINS.vramOfTotal : Infinity)
    : null;
  const floor = Math.max(MARGINS.minContext, minCtx);

  // Contexts to try, largest first: target, target/2, … and always the floor itself.
  const tries: number[] = [Math.max(targetCtx, floor)];
  while (Math.floor(tries[tries.length - 1] / 2) >= floor) tries.push(Math.floor(tries[tries.length - 1] / 2));
  if (tries[tries.length - 1] !== floor) tries.push(floor);

  for (const ctx of tries) {
    const kvGB = kvCacheGB(att, ctx, paramB);
    const memGB = weightsGB + kvGB + overheadGB;
    let placement: RunPlacement | null = null;
    let budget = ram;
    if (b.unifiedMemory) { if (memGB <= ram) placement = 'unified'; }
    else if (vram !== null && memGB <= vram) { placement = 'gpu'; budget = vram; }
    else if (memGB <= ram) placement = (b.vramGB ?? 0) > 0 ? 'partial_gpu' : 'cpu';
    if (placement) return { fits: true, ctx, memGB, weightsGB, kvGB, placement, budgetGB: budget, marginPct: 1 - memGB / budget };
  }
  const kvGB = kvCacheGB(att, floor, paramB);
  const memGB = weightsGB + kvGB + overheadGB;
  return {
    fits: false, ctx: floor, memGB, weightsGB, kvGB, placement: 'cpu', budgetGB: ram, marginPct: 1 - memGB / ram,
    reason: `needs ~${memGB.toFixed(1)} GB even at ${floor} tokens of context; safe budget is ${ram.toFixed(1)} GB (${Math.round(MARGINS.ramOfTotal * 100)}% of RAM)`,
  };
}

// ── 4. disk ──────────────────────────────────────────────────────────
export function diskGate(b: DeviceBudget, sizeBytes: number): GateVerdict {
  const needGB = (sizeBytes / 1e9) * MARGINS.diskMultiple;
  if (b.diskFreeGB !== undefined) {
    return needGB <= b.diskFreeGB
      ? { ok: true, warnings: [] }
      : { ok: false, reason: `needs ${needGB.toFixed(1)} GB free disk, device has ${b.diskFreeGB.toFixed(1)} GB`, warnings: [] };
  }
  if (b.storageTotalGB) {
    if (needGB > b.storageTotalGB) return { ok: false, reason: `larger than the device's ${b.storageTotalGB} GB storage`, warnings: [] };
    if (needGB > b.storageTotalGB * 0.5) return { ok: true, warnings: [`uses over half of the device's ${b.storageTotalGB} GB storage — check free space`] };
  }
  return { ok: true, warnings: [] };
}
