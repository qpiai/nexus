/**
 * Deterministic verifier for a model recommendation. The LLM proposes; this
 * module decides whether the proposal is something the platform can actually
 * deploy for this device. It uses the same memory rules as the scorer
 * (src/lib/model-scoring.ts) and never calls a model.
 */

import { SUPPORTED_MODELS, METHOD_BITS, RAM_SAFETY_FACTOR } from '../constants';
import { DeviceInput } from '../types';
import { estimateMemoryGB, scoreAllModels, ModelFit } from '../model-scoring';

export interface Proposal {
  model: string;
  method: string;
  bits: number;
}

export type ViolationCode =
  | 'unparseable'
  | 'unknown_model'
  | 'method_not_supported'
  | 'invalid_bits'
  | 'no_memory_model'
  | 'does_not_fit';

export interface Violation {
  code: ViolationCode;
  message: string;
}

export interface Verdict {
  valid: boolean;
  violations: Violation[];
  usableRAMGB: number;
  estimatedMemoryGB?: number;
  quantKey?: string;
}

const GGUF_KEYS: Record<number, string> = {
  2: 'Q2_K', 3: 'Q3_K_M', 4: 'Q4_K_M', 5: 'Q5_K_M', 6: 'Q6_K', 8: 'Q8_0', 16: 'FP16',
};

/** Map a (method, bits) pair to the scorer's memory-table key, or null if the scorer has none. */
export function quantKeyFor(method: string, bits: number): string | null {
  switch (method) {
    case 'GGUF': return GGUF_KEYS[bits] ?? null;
    case 'MLX': return bits === 4 || bits === 8 ? `mlx-${bits}bit` : null;
    case 'AWQ': return bits === 4 || bits === 8 ? `AWQ-${bits}bit` : null;
    case 'GPTQ': return bits === 4 || bits === 8 ? `GPTQ-${bits}bit` : null;
    case 'FP16': return bits === 16 ? 'FP16' : null;
    case 'BitNet': return bits === 1 ? 'BitNet-1bit' : null;
    default: return null;
  }
}

function allowedBits(method: string): number[] | undefined {
  // The catalog spells it "BitNet"; METHOD_BITS spells it "BITNET". Match case-insensitively.
  const key = Object.keys(METHOD_BITS).find(k => k.toUpperCase() === method.toUpperCase());
  return key ? METHOD_BITS[key] : undefined;
}

/** Same two-step rule as selectBestQuantization: full context first, then half context (>= 1024). */
function fitsInBudget(paramB: number, quantKey: string, ctx: number, usable: number): { fits: boolean; memGB: number } {
  const full = estimateMemoryGB(paramB, quantKey, ctx);
  if (full <= usable) return { fits: true, memGB: full };
  const halfCtx = Math.floor(ctx / 2);
  if (halfCtx >= 1024) {
    const half = estimateMemoryGB(paramB, quantKey, halfCtx);
    if (half <= usable) return { fits: true, memGB: half };
  }
  return { fits: false, memGB: full };
}

export function usableRAM(device: Pick<DeviceInput, 'ramGB'>): number {
  return device.ramGB * RAM_SAFETY_FACTOR;
}

export function verifyProposal(device: DeviceInput, p: Proposal): Verdict {
  const usable = usableRAM(device);
  const violations: Violation[] = [];

  const model = SUPPORTED_MODELS.find(m => m.name === p.model && (m.modelType === 'LLM' || m.modelType === 'VLM'));
  if (!model) {
    const near = suggestModels(p.model, 4);
    violations.push({ code: 'unknown_model', message: `"${p.model}" is not in the model catalog. Use an exact catalog name.` +
      (near.length ? ` Closest catalog names: ${near.map(n => `"${n}"`).join(', ')}.` : '') });
    return { valid: false, violations, usableRAMGB: usable };
  }
  if (!model.methods.some(m => m.toUpperCase() === p.method.toUpperCase())) {
    violations.push({ code: 'method_not_supported', message: `${model.name} is not available in ${p.method}. Supported: ${model.methods.join(', ')}.` });
  }
  const bitsList = allowedBits(p.method);
  if (!bitsList || !bitsList.includes(p.bits)) {
    violations.push({ code: 'invalid_bits', message: `${p.method} does not support ${p.bits}-bit. Valid: ${bitsList ? bitsList.join(', ') : 'none'}.` });
  }
  if (violations.length) return { valid: false, violations, usableRAMGB: usable };

  const quantKey = quantKeyFor(p.method, p.bits);
  if (!quantKey) {
    violations.push({ code: 'no_memory_model', message: `No memory estimate exists for ${p.method} ${p.bits}-bit, so the fit cannot be verified. Pick a supported width.` });
    return { valid: false, violations, usableRAMGB: usable };
  }
  const ctx = Math.min(model.contextLength ?? 4096, 8192);
  const fit = fitsInBudget(model.paramB ?? 1, quantKey, ctx, usable);
  if (!fit.fits) {
    violations.push({ code: 'does_not_fit', message: `${model.name} at ${p.bits}-bit ${p.method} needs about ${fit.memGB.toFixed(2)} GB, but only ${usable.toFixed(2)} GB is usable on this device.` });
  }
  return { valid: violations.length === 0, violations, usableRAMGB: usable, estimatedMemoryGB: fit.memGB, quantKey };
}

/** The scorer's feasible picks, expressed as proposals that verifyProposal accepts. */
export function feasibleAlternatives(device: DeviceInput, n = 3): Proposal[] {
  // Keep only configurations the verifier accepts. The scorer can emit a config the platform's
  // bit table forbids (e.g. GGUF 6-bit / Q6_K); such a config is never offered as an alternative.
  const fits: ModelFit[] = scoreAllModels(device, 'general');
  const out: Proposal[] = [];
  for (const f of fits) {
    if (f.fitLevel === 'too_tight') continue;
    const p: Proposal = { model: f.modelName, method: f.method, bits: f.bitsPerWeight };
    if (verifyProposal(device, p).valid) out.push(p);
    if (out.length >= n) break;
  }
  return out;
}

function norm(x: string): string {
  return x.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, '');
}

/** Catalog names closest to a free-text name. Used in error messages and by the search tool. */
export function suggestModels(query: string, n = 5): string[] {
  const q = norm(query);
  const toks = query.toLowerCase().split(/[^a-z0-9.]+/).filter(t => t.length >= 2);
  const scored = SUPPORTED_MODELS.map(m => {
    const names = [m.name, m.repoId.split('/').pop() ?? ''];
    let best = 0;
    for (const cand of names) {
      const c = norm(cand);
      if (!c || !q) continue;
      if (c === q) best = Math.max(best, 100);
      else if (c.includes(q) || q.includes(c)) best = Math.max(best, 60);
      const hits = toks.filter(t => cand.toLowerCase().includes(t)).length;
      best = Math.max(best, hits * 10);
    }
    return { name: m.name, best };
  });
  return scored.filter(x => x.best > 0).sort((a, b) => b.best - a.best).slice(0, n).map(x => x.name);
}

export function formatProposal(p: Proposal): string {
  return `${p.bits}-bit ${p.method} ${p.model}`;
}
