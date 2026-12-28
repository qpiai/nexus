/**
 * Model Scoring Engine — deterministic hardware-aware model ranking.
 *
 * Ported from llmfit (Rust) reference implementation.
 * Scores every model in the catalog against a device's hardware,
 * selecting the best quantization that fits and computing multi-dimensional scores.
 */

import { DeviceInput } from './types';
import {
  SUPPORTED_MODELS,
  SupportedModel,
  RAM_SAFETY_FACTOR,
  VRAM_SAFETY_FACTOR,
  METHOD_BITS,
  lookupGPUBandwidth,
  lookupGPUVRAM,
} from './constants';
import { runtimeFor, runtimeRejection, type RuntimeProfile } from './runtime-profiles';

// ── Types ────────────────────────────────────────────────────────────

export type FitLevel = 'perfect' | 'good' | 'marginal' | 'too_tight';
export type RunMode = 'gpu' | 'moe_offload' | 'cpu_offload' | 'cpu_only';
export type UseCase = 'general' | 'coding' | 'reasoning' | 'chat' | 'multimodal' | 'embedding';

/** Preferences derived from the user's (optional) task profile. All fields optional. */
export interface TaskPrefs {
  useCase?: UseCase;
  /** Agents / tool calling: prefer models with tool-call support. */
  wantsTools?: boolean;
  /** Reasoning: prefer thinking models. */
  wantsThinking?: boolean;
  /** Vision: only models that accept images. */
  wantsVision?: boolean;
  /** Coding: prefer code-strong models. */
  wantsCoding?: boolean;
  priority?: 'quality' | 'balanced' | 'speed' | 'efficiency';
  /** Minimum context window the user needs (tokens). Also used for the KV-cache estimate. */
  minContext?: number;
}

export interface ScoreComponents {
  quality: number;
  speed: number;
  fit: number;
  context: number;
}

export interface ModelFit {
  modelName: string;
  repoId: string;
  paramB: number;
  family: string;
  quantization: string;
  bitsPerWeight: number;
  method: string;
  estimatedMemoryGB: number;
  availableMemoryGB: number;
  memoryUtilization: number;
  fitLevel: FitLevel;
  estimatedTPS: number;
  runMode: RunMode;
  scores: ScoreComponents;
  compositeScore: number;
  isMoE: boolean;
  activeParamsB?: number;
  /** Context size the memory estimate assumes. */
  contextTokens?: number;
  /** Plain-language reasons for the score (task matches, recency, run mode). */
  reasons?: string[];
}

export interface HardwareProfile {
  totalRAMGB: number;
  usableRAMGB: number;
  gpuName: string | null;
  gpuVRAMGB: number | null;
  gpuBandwidthGBs: number | null;
  isAppleSilicon: boolean;
  isUnifiedMemory: boolean;
  cpuCores: number | null;
  deviceType: string;
}

// ── Constants (ported from llmfit models.rs) ─────────────────────────

const GGUF_QUANT_HIERARCHY = ['Q8_0', 'Q6_K', 'Q5_K_M', 'Q4_K_M', 'Q3_K_M', 'Q2_K'] as const;
const MLX_QUANT_HIERARCHY = ['mlx-8bit', 'mlx-4bit'] as const;
const AWQ_QUANT_HIERARCHY = ['AWQ-8bit', 'AWQ-4bit'] as const;
const GPTQ_QUANT_HIERARCHY = ['GPTQ-8bit', 'GPTQ-4bit'] as const;

/** Bytes per parameter — used for memory estimation */
const QUANT_BPP: Record<string, number> = {
  'FP16': 2.0,
  'Q8_0': 1.05,
  'Q6_K': 0.80,
  'Q5_K_M': 0.68,
  'Q4_K_M': 0.58,
  'Q3_K_M': 0.48,
  'Q2_K': 0.37,
  'mlx-8bit': 1.0,
  'mlx-4bit': 0.55,
  'AWQ-4bit': 0.5,
  'AWQ-8bit': 1.0,
  'GPTQ-4bit': 0.5,
  'GPTQ-8bit': 1.0,
  'BitNet-1bit': 0.13,
};

/** Bytes per parameter — used for bandwidth-based tok/s estimation */
const QUANT_BYTES_PER_PARAM: Record<string, number> = {
  'FP16': 2.0,
  'Q8_0': 1.0,
  'Q6_K': 0.75,
  'Q5_K_M': 0.625,
  'Q4_K_M': 0.5,
  'Q3_K_M': 0.375,
  'Q2_K': 0.25,
  'mlx-4bit': 0.5,
  'mlx-8bit': 1.0,
  'AWQ-4bit': 0.5,
  'AWQ-8bit': 1.0,
  'GPTQ-4bit': 0.5,
  'GPTQ-8bit': 1.0,
  'BitNet-1bit': 0.125,
};

/** Speed multiplier relative to Q5_K_M = 1.0 baseline */
const QUANT_SPEED_MULT: Record<string, number> = {
  'FP16': 0.6,
  'Q8_0': 0.8,
  'Q6_K': 0.95,
  'Q5_K_M': 1.0,
  'Q4_K_M': 1.15,
  'Q3_K_M': 1.25,
  'Q2_K': 1.35,
  'mlx-4bit': 1.15,
  'mlx-8bit': 0.85,
  'AWQ-4bit': 1.2,
  'AWQ-8bit': 0.85,
  'GPTQ-4bit': 1.2,
  'GPTQ-8bit': 0.85,
  'BitNet-1bit': 1.5,
};

/** Quality penalty for quantization */
const QUANT_QUALITY_PENALTY: Record<string, number> = {
  'FP16': 0,
  'Q8_0': 0,
  'Q6_K': -1,
  'Q5_K_M': -2,
  'Q4_K_M': -5,
  'Q3_K_M': -15,  // below 4 bits quality drops steeply (non-QAT)
  'Q2_K': -30,
  'mlx-8bit': 0,
  'mlx-4bit': -4,
  'AWQ-4bit': -3,
  'AWQ-8bit': 0,
  'GPTQ-4bit': -3,
  'GPTQ-8bit': 0,
  'BitNet-1bit': -15,
};

/** Use-case scoring weights: [quality, speed, fit, context] */
const USE_CASE_WEIGHTS: Record<UseCase, [number, number, number, number]> = {
  general:    [0.45, 0.30, 0.15, 0.10],
  coding:     [0.50, 0.20, 0.15, 0.15],
  reasoning:  [0.55, 0.15, 0.15, 0.15],
  chat:       [0.40, 0.35, 0.15, 0.10],
  multimodal: [0.50, 0.20, 0.15, 0.15],
  embedding:  [0.30, 0.40, 0.20, 0.10],
};

/** Family reputation bumps */
const FAMILY_QUALITY_BUMP: Record<string, number> = {
  qwen: 2, ornith: 2, gemma: 1, lfm: 1, granite: 1, 'gpt-oss': 1, nemotron: 1, llama: 0, mistral: 0, deepseek: 0, smollm: 0, phi: 0, minicpm: 0,
};

/** Quantization key → display bits */
const QUANT_BITS: Record<string, number> = {
  'FP16': 16, 'Q8_0': 8, 'Q6_K': 6, 'Q5_K_M': 5, 'Q4_K_M': 4, 'Q3_K_M': 3, 'Q2_K': 2,
  'mlx-8bit': 8, 'mlx-4bit': 4,
  'AWQ-4bit': 4, 'AWQ-8bit': 8,
  'GPTQ-4bit': 4, 'GPTQ-8bit': 8,
  'BitNet-1bit': 1,
};

// ── Helper functions ─────────────────────────────────────────────────

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/** Capability prior from size: smooth log curve (0.35B≈36, 1.5B≈48, 4B≈63, 9B≈77, 27B≈97→95). */
export function baseQualityScore(paramB: number): number {
  return clamp(30 + 14 * Math.log2(1 + Math.max(0, paramB)), 0, 95);
}

/**
 * Methods a device can actually run with Nexus clients. Desktop/laptop/mobile/edge run llama.cpp
 * (GGUF), Apple devices also run MLX. AWQ/GPTQ/FP16 safetensors need a CUDA Python server runtime.
 */
export function deployableMethods(hw: HardwareProfile): Set<string> {
  return new Set(runtimeFor(hw).formats);
}

/** Typical sustained memory bandwidth (GB/s) available to CPU inference, by device class. */
export const CPU_BANDWIDTH_GBS: Record<string, number> = {
  edge: 17, mobile: 50, laptop: 70, desktop: 80, server: 200,
};

/**
 * Parameter count used for the quality prior. Dense: total. MoE: geometric mean of total and
 * active parameters (a common approximation of an MoE's dense-equivalent capability).
 */
export function qualityParamB(paramB: number, activeParamB?: number): number {
  if (!activeParamB || activeParamB >= paramB) return paramB;
  return Math.sqrt(paramB * activeParamB);
}

/** Newer releases tend to be stronger per parameter. Small, bounded bump. */
export function recencyBump(releasedAt?: string, now = Date.now()): number {
  if (!releasedAt) return 0;
  const t = Date.parse(releasedAt);
  if (!Number.isFinite(t)) return 0;
  const months = (now - t) / (30 * 24 * 3600 * 1000);
  if (months <= 6) return 4;
  if (months <= 12) return 2;
  if (months >= 24) return -3;
  return -1; // 12-24 months
}

function detectAppleSilicon(device: DeviceInput): boolean {
  const name = (device.deviceName + ' ' + (device.gpuInfo || '')).toLowerCase();
  return /\b(m[1-9]\b|m\d+ (pro|max|ultra)|apple silicon|mac|macbook|imac|mac mini|mac pro|mac studio|iphone|ipad)\b/i.test(name);
}

function extractGPUVRAM(gpuInfo: string): number | null {
  if (!gpuInfo) return null;
  const match = gpuInfo.match(/(\d+)\s*GB/i);
  return match ? parseInt(match[1], 10) : null;
}

// ── Core functions ───────────────────────────────────────────────────

export function buildHardwareProfile(device: DeviceInput): HardwareProfile {
  const isApple = detectAppleSilicon(device);
  const bandwidth = lookupGPUBandwidth(device.gpuInfo || '');
  const gpuVRAM = device.gpuVRAMGB ?? extractGPUVRAM(device.gpuInfo || '') ?? lookupGPUVRAM(device.gpuInfo || '', device.deviceType);

  return {
    totalRAMGB: device.ramGB,
    usableRAMGB: device.ramGB * RAM_SAFETY_FACTOR,
    gpuName: device.gpuInfo || null,
    gpuVRAMGB: isApple ? device.ramGB : gpuVRAM,
    gpuBandwidthGBs: bandwidth,
    isAppleSilicon: isApple,
    isUnifiedMemory: isApple,
    cpuCores: device.cpuCores ?? null,
    deviceType: device.deviceType,
  };
}

export function estimateMemoryGB(paramB: number, quantKey: string, contextTokens?: number): number {
  const bpp = QUANT_BPP[quantKey] ?? 0.58;
  const modelMem = paramB * bpp;
  const ctx = contextTokens ?? 4096;
  const kvCache = 0.000008 * paramB * ctx;
  const overhead = 0.5;
  return modelMem + kvCache + overhead;
}

export function estimateTPS(
  paramB: number,
  quantKey: string,
  hw: HardwareProfile,
  runMode: RunMode,
): number {
  // Bandwidth-based estimation (preferred)
  if (runMode !== 'cpu_only' && hw.gpuBandwidthGBs) {
    const bytesPerParam = QUANT_BYTES_PER_PARAM[quantKey] ?? 0.5;
    const modelGB = paramB * bytesPerParam;
    const efficiency = 0.55;
    const rawTPS = (hw.gpuBandwidthGBs / modelGB) * efficiency;
    const modeFactor =
      runMode === 'gpu' ? 1.0 :
      runMode === 'moe_offload' ? 0.8 :
      runMode === 'cpu_offload' ? 0.5 : 1.0;
    return Math.max(rawTPS * modeFactor, 0.1);
  }

  // CPU-only: token generation is memory-bandwidth bound — bytes read per token ≈ model size.
  if (runMode === 'cpu_only' && !hw.isAppleSilicon) {
    const bw = CPU_BANDWIDTH_GBS[hw.deviceType] ?? 50;
    const bytesPerParam = QUANT_BYTES_PER_PARAM[quantKey] ?? 0.5;
    const modelGB = Math.max(paramB * bytesPerParam, 0.05);
    return Math.max((bw / modelGB) * 0.5, 0.1);
  }

  // Fallback: fixed-constant approach
  const hasGPU = !!hw.gpuName && hw.gpuName.toLowerCase() !== 'none';
  let k: number;
  if (hw.isAppleSilicon) {
    k = 160;
  } else if (hasGPU) {
    k = 220;
  } else {
    k = 70;
  }

  let base = k / Math.max(paramB, 0.1);
  base *= QUANT_SPEED_MULT[quantKey] ?? 1.0;

  if (hw.cpuCores && hw.cpuCores >= 8) {
    base *= 1.1;
  }

  if (runMode === 'cpu_only') {
    base *= 0.3;
  } else if (runMode === 'cpu_offload') {
    base *= 0.5;
  }

  return Math.max(base, 0.1);
}

export function selectBestQuantization(
  model: SupportedModel,
  hw: HardwareProfile,
): { quantKey: string; bitsPerWeight: number; method: string; memGB: number } | null {
  const paramB = model.paramB ?? 1;
  const methods = model.methods;
  const ctx = model.contextLength ?? 4096;
  // Cap context for estimation to avoid oversized KV cache estimates
  const estCtx = Math.min(ctx, 8192);

  type QuantEntry = { quantKey: string; method: string };
  const candidates: QuantEntry[] = [];

  // Build ordered candidate list based on platform preference
  if (hw.isAppleSilicon && methods.includes('MLX')) {
    for (const q of MLX_QUANT_HIERARCHY) candidates.push({ quantKey: q, method: 'MLX' });
  }
  if (methods.includes('GGUF')) {
    for (const q of GGUF_QUANT_HIERARCHY) candidates.push({ quantKey: q, method: 'GGUF' });
  }
  if (methods.includes('AWQ')) {
    for (const q of AWQ_QUANT_HIERARCHY) candidates.push({ quantKey: q, method: 'AWQ' });
  }
  if (methods.includes('GPTQ')) {
    for (const q of GPTQ_QUANT_HIERARCHY) candidates.push({ quantKey: q, method: 'GPTQ' });
  }
  if (methods.includes('FP16')) {
    candidates.push({ quantKey: 'FP16', method: 'FP16' });
  }
  if (methods.includes('BitNet')) {
    candidates.push({ quantKey: 'BitNet-1bit', method: 'BitNet' });
  }

  // Sort by quality: FP16 first, then 8-bit, then 4-bit, etc.
  // Within same bits, prefer MLX on Apple Silicon
  candidates.sort((a, b) => {
    const bitsA = QUANT_BITS[a.quantKey] ?? 4;
    const bitsB = QUANT_BITS[b.quantKey] ?? 4;
    if (bitsA !== bitsB) return bitsB - bitsA; // higher bits = better quality
    // If same bits, prefer MLX on Apple Silicon
    if (hw.isAppleSilicon) {
      if (a.method === 'MLX' && b.method !== 'MLX') return -1;
      if (b.method === 'MLX' && a.method !== 'MLX') return 1;
    }
    return 0;
  });

  // Pick the best quality that fits
  for (const { quantKey, method } of candidates) {
    const memGB = estimateMemoryGB(paramB, quantKey, estCtx);
    if (memGB <= hw.usableRAMGB) {
      return {
        quantKey,
        bitsPerWeight: QUANT_BITS[quantKey] ?? 4,
        method,
        memGB,
      };
    }
  }

  // Try with halved context
  const halfCtx = Math.floor(estCtx / 2);
  if (halfCtx >= 1024) {
    for (const { quantKey, method } of candidates) {
      const memGB = estimateMemoryGB(paramB, quantKey, halfCtx);
      if (memGB <= hw.usableRAMGB) {
        return {
          quantKey,
          bitsPerWeight: QUANT_BITS[quantKey] ?? 4,
          method,
          memGB,
        };
      }
    }
  }

  return null;
}

function determineRunMode(hw: HardwareProfile, memGB: number): RunMode {
  const hasGPU = !!hw.gpuName && hw.gpuName.toLowerCase() !== 'none';
  if (hw.isAppleSilicon) {
    // Unified memory: all GPU
    return 'gpu';
  }
  if (hasGPU && hw.gpuVRAMGB) {
    if (memGB <= hw.gpuVRAMGB * VRAM_SAFETY_FACTOR) return 'gpu';
    if (memGB <= hw.gpuVRAMGB * 1.5) return 'cpu_offload';
  }
  // GPU present but its memory is unknown: don't assume the model fits on it.
  if (hasGPU) return 'cpu_offload';
  return 'cpu_only';
}

export function scoreFitLevel(memRequired: number, memAvailable: number, runMode: RunMode): FitLevel {
  if (memRequired > memAvailable) return 'too_tight';
  if (runMode === 'cpu_only') return 'marginal';
  if (runMode === 'gpu' && memAvailable >= memRequired * 1.2) return 'perfect';
  if (memAvailable >= memRequired * 1.2) return 'good';
  return 'marginal';
}

export function scoreQuality(paramB: number, family: string, quantKey: string, useCase: UseCase): number {
  const base = baseQualityScore(paramB);
  const bump = FAMILY_QUALITY_BUMP[family] ?? 0;
  const penalty = QUANT_QUALITY_PENALTY[quantKey] ?? 0;
  const isCodingModel = family === 'qwen' || family === 'deepseek';
  const taskBump =
    (useCase === 'coding' && isCodingModel) ? 6 :
    (useCase === 'reasoning' && paramB >= 7) ? 5 : 0;
  return clamp(base + bump + penalty + taskBump, 0, 100);
}

export function scoreSpeed(estimatedTPS: number, useCase: UseCase): number {
  const targets: Record<UseCase, number> = {
    // Interactive targets: ~15-25 tok/s already reads comfortably; reasoning tolerates slower.
    general: 20, coding: 30, chat: 25, reasoning: 15, multimodal: 20, embedding: 200,
  };
  // Diminishing returns: beyond reading speed, extra tok/s matters less than quality.
  return clamp(Math.sqrt(Math.max(estimatedTPS, 0) / targets[useCase]) * 100, 0, 100);
}

/** Rewards headroom: the device keeps working when other apps need memory. */
export function scoreFit(memRequired: number, memAvailable: number): number {
  if (memAvailable <= 0 || memRequired > memAvailable) return 0;
  const ratio = memRequired / memAvailable;
  if (ratio <= 0.6) return 100;
  if (ratio <= 0.8) return 100 - ((ratio - 0.6) / 0.2) * 30; // 100 → 70
  if (ratio <= 0.9) return 50;
  return 30;
}

export function scoreContext(contextLength: number, useCase: UseCase): number {
  const targets: Record<UseCase, number> = {
    general: 4096, chat: 4096, coding: 8192, reasoning: 8192, multimodal: 4096, embedding: 512,
  };
  const target = targets[useCase];
  if (contextLength >= target) return 100;
  if (contextLength >= target / 2) return 70;
  return 30;
}

export function computeCompositeScore(scores: ScoreComponents, useCase: UseCase): number {
  const w = USE_CASE_WEIGHTS[useCase];
  const raw = scores.quality * w[0] + scores.speed * w[1] + scores.fit * w[2] + scores.context * w[3];
  return Math.round(raw * 10) / 10;
}

// ── Main entry point ─────────────────────────────────────────────────

/** Composite weights [quality, speed, fit, context] for a use case, overridden by an explicit priority. */
export function weightsFor(uc: UseCase, priority?: TaskPrefs['priority']): [number, number, number, number] {
  return priority ? PRIORITY_WEIGHTS[priority] : USE_CASE_WEIGHTS[uc];
}

const PRIORITY_WEIGHTS: Record<NonNullable<TaskPrefs['priority']>, [number, number, number, number]> = {
  quality:    [0.60, 0.15, 0.15, 0.10],
  balanced:   [0.45, 0.30, 0.15, 0.10],
  speed:      [0.30, 0.50, 0.10, 0.10],
  efficiency: [0.30, 0.35, 0.25, 0.10],
};

/** Every quantization of a model that the platform supports and that fits the usable RAM budget. */
export function fittingQuantizations(
  model: SupportedModel,
  hw: HardwareProfile,
  contextTokens: number,
  runtimeOverride?: RuntimeProfile,
): { quantKey: string; bitsPerWeight: number; method: string; memGB: number; ctx: number }[] {
  const runtime = runtimeOverride ?? runtimeFor(hw);
  // Hard gate: only formats the target runtime runs, and only if it supports this architecture.
  const methods = model.methods.filter(m => runtimeRejection(runtime, m, model.ggufArch) === null);
  const out: { quantKey: string; bitsPerWeight: number; method: string; memGB: number; ctx: number }[] = [];
  const add = (quantKey: string, method: string) => {
    const bits = QUANT_BITS[quantKey] ?? 4;
    // 2-bit (non-BitNet) builds lose too much quality to recommend automatically.
    if (bits < 3 && method !== 'BitNet') return;
    // Only widths the platform can actually produce (e.g. GGUF has no 6-bit option here).
    const key = Object.keys(METHOD_BITS).find(k => k.toUpperCase() === method.toUpperCase());
    if (!key || !METHOD_BITS[key].includes(bits)) return;
    const paramB = model.paramB ?? 1;
    for (const ctx of [contextTokens, Math.floor(contextTokens / 2)]) {
      if (ctx < 1024) continue;
      const memGB = estimateMemoryGB(paramB, quantKey, ctx);
      if (memGB <= hw.usableRAMGB) { out.push({ quantKey, bitsPerWeight: bits, method, memGB, ctx }); return; }
    }
  };
  if (hw.isAppleSilicon && methods.includes('MLX')) for (const q of MLX_QUANT_HIERARCHY) add(q, 'MLX');
  if (methods.includes('GGUF')) for (const q of GGUF_QUANT_HIERARCHY) add(q, 'GGUF');
  if (methods.includes('AWQ')) for (const q of AWQ_QUANT_HIERARCHY) add(q, 'AWQ');
  if (methods.includes('GPTQ')) for (const q of GPTQ_QUANT_HIERARCHY) add(q, 'GPTQ');
  if (methods.includes('FP16')) add('FP16', 'FP16');
  if (methods.includes('BitNet')) add('BitNet-1bit', 'BitNet');
  return out;
}

/**
 * Rank every catalog model for a device. For each model, EVERY supported quantization that fits is
 * scored and the best one is kept — so a 9B at Q4 that runs fully on the GPU is compared fairly
 * against a 1.5B at FP16 (the old rule only ever tried the highest precision that fit).
 */
export function scoreAllModels(device: DeviceInput, useCase?: UseCase, prefs: TaskPrefs = {}, runtime?: RuntimeProfile): ModelFit[] {
  const hw = buildHardwareProfile(device);
  const uc = prefs.useCase ?? useCase ?? 'general';
  const minCtx = prefs.minContext ?? 0;
  const results: ModelFit[] = [];

  for (const model of SUPPORTED_MODELS) {
    if (model.modelType !== 'LLM' && model.modelType !== 'VLM') continue;
    const caps = model.capabilities ?? [];
    const canSeeImages = model.isVLM || caps.includes('vision');
    if (prefs.wantsVision && !canSeeImages) continue;
    const ctxMax = model.contextLength ?? 4096;
    if (minCtx && ctxMax < minCtx) continue;

    const paramB = model.paramB ?? 1;
    const speedParamB = model.activeParamB ?? paramB; // MoE: tokens only touch the active experts
    const estCtx = Math.max(Math.min(ctxMax, 8192), Math.min(minCtx, ctxMax));

    let best: ModelFit | null = null;
    for (const q of fittingQuantizations(model, hw, estCtx, runtime)) {
      if (minCtx && q.ctx < minCtx) continue; // halved context would break the user's requirement
      const runMode = determineRunMode(hw, q.memGB);
      const tps = estimateTPS(speedParamB, q.quantKey, hw, runMode);
      const fitLevel = scoreFitLevel(q.memGB, hw.usableRAMGB, runMode);

      const reasons: string[] = [];
      let quality = scoreQuality(qualityParamB(paramB, model.activeParamB), model.family, q.quantKey, uc) + recencyBump(model.releasedAt);
      if (prefs.wantsTools) {
        if (caps.includes('tools')) { quality += 8; reasons.push('supports tool calling'); } else quality -= 10;
      }
      if (prefs.wantsThinking && caps.includes('thinking')) { quality += 5; reasons.push('thinking/reasoning mode'); }
      if (prefs.wantsCoding && caps.includes('coding')) { quality += 6; reasons.push('code-strong'); }
      if (prefs.wantsVision) reasons.push('accepts images');
      quality = clamp(quality, 0, 100);
      if (runMode === 'gpu') reasons.push('fits fully on the GPU');

      const scores: ScoreComponents = {
        quality,
        speed: scoreSpeed(tps, uc),
        fit: scoreFit(q.memGB, hw.usableRAMGB),
        context: scoreContext(ctxMax, uc),
      };
      const w = prefs.priority ? PRIORITY_WEIGHTS[prefs.priority] : USE_CASE_WEIGHTS[uc];
      const composite = Math.round((scores.quality * w[0] + scores.speed * w[1] + scores.fit * w[2] + scores.context * w[3]) * 10) / 10;

      const fit: ModelFit = {
        modelName: model.name,
        repoId: model.repoId,
        paramB,
        family: model.family,
        quantization: q.quantKey,
        bitsPerWeight: q.bitsPerWeight,
        method: q.method,
        estimatedMemoryGB: Math.round(q.memGB * 100) / 100,
        availableMemoryGB: Math.round(hw.usableRAMGB * 100) / 100,
        memoryUtilization: Math.round((q.memGB / hw.usableRAMGB) * 1000) / 1000,
        fitLevel,
        estimatedTPS: Math.round(tps * 10) / 10,
        runMode,
        scores,
        compositeScore: composite,
        isMoE: model.isMoE ?? false,
        activeParamsB: model.activeParamB ?? (model.activeExperts ? paramB * (model.activeExperts / (model.numExperts ?? 1)) : undefined),
        contextTokens: q.ctx,
        reasons,
      };
      // Below 4 bits quality falls off a cliff: such builds only win if nothing >= 4-bit fits.
      const better = !best
        || (fit.bitsPerWeight >= 4 && best.bitsPerWeight < 4)
        || ((fit.bitsPerWeight >= 4) === (best.bitsPerWeight >= 4) && fit.compositeScore > best.compositeScore);
      if (better) best = fit;
    }
    if (best) results.push(best);
  }

  const fitOrder: Record<FitLevel, number> = { perfect: 0, good: 1, marginal: 2, too_tight: 3 };
  results.sort((a, b) => {
    if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
    return fitOrder[a.fitLevel] - fitOrder[b.fitLevel];
  });
  return results;
}

export function formatScoredModelsForPrompt(fits: ModelFit[], topN?: number): string {
  const top = fits.slice(0, topN ?? 15);
  if (top.length === 0) return 'No models fit this device at any quantization level.';

  const hw = top[0];
  const lines: string[] = [];
  lines.push(`Hardware: ${hw.availableMemoryGB}GB usable RAM (${Math.round(RAM_SAFETY_FACTOR * 100)}% of total)`);
  lines.push('');
  lines.push('Pre-computed model rankings (deterministic, based on actual hardware):');
  lines.push('');
  lines.push(' #  Model                    Method     Mem     ~TPS  Score  Fit');
  lines.push(' ─  ────────────────────────  ─────────  ──────  ────  ─────  ────────');

  for (let i = 0; i < top.length; i++) {
    const m = top[i];
    const num = String(i + 1).padStart(2);
    const name = m.modelName.padEnd(24).slice(0, 24);
    const method = `${m.bitsPerWeight}-bit ${m.method}`.padEnd(9).slice(0, 9);
    const mem = `${m.estimatedMemoryGB.toFixed(1)}GB`.padStart(6);
    const tps = `~${Math.round(m.estimatedTPS)}`.padStart(4);
    const score = m.compositeScore.toFixed(1).padStart(5);
    const fit = m.fitLevel.charAt(0).toUpperCase() + m.fitLevel.slice(1);
    lines.push(`${num}  ${name}  ${method}  ${mem}  ${tps}  ${score}  ${fit}`);
  }

  lines.push('');
  lines.push(`Memory formula: (params × bytes_per_param) + KV cache + 0.5GB overhead`);
  lines.push(`Safety margin: only ${Math.round(RAM_SAFETY_FACTOR * 100)}% of device RAM is usable for the model`);

  return lines.join('\n');
}

export function getHardwareRequirements(
  modelName: string,
  method: string,
  bits: number,
): { minRAMGB: number; recommendedRAMGB: number; minVRAMGB?: number } | null {
  const model = SUPPORTED_MODELS.find(m => m.name === modelName);
  if (!model) return null;

  const quantKey =
    method === 'GGUF' ? (bits === 8 ? 'Q8_0' : bits === 4 ? 'Q4_K_M' : bits === 3 ? 'Q3_K_M' : bits === 2 ? 'Q2_K' : bits === 5 ? 'Q5_K_M' : 'Q4_K_M') :
    method === 'AWQ' ? `AWQ-${bits}bit` :
    method === 'GPTQ' ? `GPTQ-${bits}bit` :
    method === 'MLX' ? `mlx-${bits}bit` :
    method === 'FP16' ? 'FP16' :
    'Q4_K_M';

  const paramB = model.paramB ?? 1;
  const memGB = estimateMemoryGB(paramB, quantKey);

  return {
    minRAMGB: Math.round(memGB / RAM_SAFETY_FACTOR * 10) / 10,
    recommendedRAMGB: Math.round((memGB * 1.3 / RAM_SAFETY_FACTOR) * 10) / 10,
    minVRAMGB: Math.round(memGB * 10) / 10,
  };
}
