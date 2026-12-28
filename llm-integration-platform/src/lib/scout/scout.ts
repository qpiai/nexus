/**
 * Model Scout: live discovery → deterministic gates → evidence-weighted ranking.
 *
 * Seeds come from (a) the offline catalog pre-ranked for this device/task, (b) new releases from
 * watch-list orgs, (c) repos an agent asks about. For every seed we look for ready-made builds
 * (vendor/QAT/trusted quantizers) on Hugging Face. Each build passes trust, runtime, memory and
 * disk gates in code before it can be ranked. A catalog model with no acceptable ready-made build
 * falls back to "quantize locally". If Hugging Face is unreachable, the offline scorer is used.
 */
import type { DeviceInput, TaskProfile } from '../types';
import {
  buildHardwareProfile, scoreAllModels, baseQualityScore, recencyBump, qualityParamB, scoreSpeed, scoreFit,
  scoreContext, weightsFor, CPU_BANDWIDTH_GBS, type TaskPrefs, type UseCase,
} from '../model-scoring';
import { SUPPORTED_MODELS, type SupportedModel } from '../constants';
import { taskToPrefs } from '../task-profile';
import { runtimeFor, ggufArchFromHf, needsCurrentClient, NEXUS_LLAMA_CPP_BUILD, type RuntimeProfile } from '../runtime-profiles';
import { liveBudget, profileToDeviceInput, type DeviceProfile } from '../device-profile';
import { lookupObserved, deviceClass, artifactKeyFor } from './observed';
import { BUDGETS, MARGINS, WATCHLIST_ORGS, TRUSTED_QUANTIZERS, isBlockedName, trustTier } from './config';
import { searchModels, listQuantizations, getRepoInfo, getAttentionConfig, repoUrl, type HfRepoInfo, type HfModelSummary, type HfAttentionConfig } from './hf';
import { artifactsFromRepo, type Artifact } from './artifacts';
import { trustGate, runtimeGate, memoryGate, diskGate, ramBudgetGB, type DeviceBudget, type MemoryPlan } from './gates';

export interface BaseModel {
  repo: string;
  name: string;
  paramB: number;
  activeParamB?: number;
  family: string;
  releasedAt?: string;
  contextLength?: number;
  capabilities: string[];
  isVision: boolean;
  ggufArch?: string;
  source: 'catalog' | 'discovered' | 'agent';
  catalog?: SupportedModel;
}

export interface ScoutFile { path: string; size: number; sha256?: string }

export interface ScoutOption {
  rank: number;
  acquisition: 'download' | 'quantize' | 'external';
  modelName: string;
  baseRepo: string;
  repo?: string;
  file?: string;
  files?: ScoutFile[];
  projector?: ScoutFile;
  sha?: string;
  format: string;
  quant: string;
  bitClass: number;
  quantAware: boolean;
  sizeGB: number;
  memGB: number;
  ctx: number;
  placement: string;
  budgetGB: number;
  marginPct: number;
  tps: number;
  score: number;
  quality: number;
  tier: string;
  license?: string;
  reasons: string[];
  warnings: string[];
  sources: string[];
  /** Real measurements from validation runs (this device first, then similar devices). */
  measured?: { source: 'this device' | 'similar devices'; runs: number; tokensPerSec?: number; passRate?: number; peakTemp?: number; throttleRatio?: number };
  /** Machine-readable line the existing UI understands. */
  line: string;
}

export interface ScoutResult {
  options: ScoutOption[];
  rejected: { candidate: string; reason: string }[];
  live: boolean;
  notes: string[];
  device: { usableRAMGB: number; vramGB: number | null; runtime: string; placementNote: string };
  task?: TaskProfile;
  elapsedMs: number;
}

export interface ScoutOptions {
  /** Extra repos to evaluate (from an agent's own search). */
  extraRepos?: string[];
  /** Show community publishers too (still gated; marked as needing approval). */
  allowCommunity?: boolean;
  /** Skip watch-list discovery (faster). */
  noDiscovery?: boolean;
  maxOptions?: number;
  deadlineMs?: number;
  /** Measured profile of a registered device — overrides typed-in specs. */
  deviceProfile?: DeviceProfile;
  /** Registered device id (for its own observed results). */
  deviceId?: string;
}

const QUANT_LOOKING = /(gguf|fp8|nvfp4|mxfp4|awq|gptq|mlx|int4|int8|w4a16|exl2|onnx|-base$|^sae-|asr|tts|embed|guard|reward|aligner|audio|ocr|speech|vision-encoder|draft|eagle|mtp)/i;
const TEXT_PIPELINES = new Set(['text-generation', 'image-text-to-text', 'any-to-any', 'conversational']);
const QUANTIZER_ORDER: readonly string[] = TRUSTED_QUANTIZERS;

function budgetFor(device: DeviceInput, profile?: DeviceProfile): { budget: DeviceBudget; runtime: RuntimeProfile; hw: ReturnType<typeof buildHardwareProfile> } {
  const hw = buildHardwareProfile(device);
  const runtime = runtimeFor(hw, profile ? { registered: true, runtime: profile.runtime } : undefined);
  const live = profile ? liveBudget(profile) : {};
  return {
    hw,
    runtime,
    budget: {
      deviceType: device.deviceType,
      ramTotalGB: device.ramGB,
      ramFreeGB: live.ramFreeGB,
      vramGB: hw.isUnifiedMemory ? null : hw.gpuVRAMGB,
      vramFreeGB: live.vramFreeGB,
      unifiedMemory: hw.isUnifiedMemory || Boolean(profile?.unifiedMemory),
      storageTotalGB: device.storageGB || undefined,
      diskFreeGB: live.diskFreeGB,
    },
  };
}

function baseFromCatalog(m: SupportedModel): BaseModel {
  return {
    repo: m.repoId, name: m.name, paramB: m.paramB ?? 1, activeParamB: m.activeParamB, family: m.family,
    releasedAt: m.releasedAt, contextLength: m.contextLength, capabilities: m.capabilities ?? [],
    isVision: Boolean(m.isVLM || m.capabilities?.includes('vision')), ggufArch: m.ggufArch, source: 'catalog', catalog: m,
  };
}

function baseFromRepo(info: HfRepoInfo, source: BaseModel['source']): BaseModel | null {
  const paramB = (info.paramsTotal ?? info.gguf?.totalParams ?? 0) / 1e9;
  if (!paramB) return null;
  const moe = /moe/i.test(info.modelType ?? '') ? /-a(\d+(?:\.\d+)?)b/i.exec(info.id) : null;
  return {
    repo: info.id, name: info.id.split('/')[1], paramB, activeParamB: moe ? Number(moe[1]) : undefined,
    family: info.id.split('/')[0].toLowerCase(), releasedAt: info.createdAt?.slice(0, 10),
    contextLength: info.gguf?.contextLength, capabilities: [],
    isVision: info.pipelineTag === 'image-text-to-text' || info.pipelineTag === 'any-to-any',
    ggufArch: ggufArchFromHf(info.modelType), source,
  };
}

/** New text models from watch-list orgs, newer than BUDGETS.discoveryMaxAgeMonths, that could fit. */
async function discoverBases(budget: DeviceBudget, known: Set<string>, rejected: ScoutResult['rejected']): Promise<BaseModel[]> {
  const cutoff = Date.now() - BUDGETS.discoveryMaxAgeMonths * 30 * 24 * 3600 * 1000;
  const lists = await Promise.allSettled(WATCHLIST_ORGS.map(org => searchModels({ author: org, sort: 'createdAt', limit: 15 })));
  const fresh: HfModelSummary[] = [];
  for (const l of lists) if (l.status === 'fulfilled') fresh.push(...l.value);
  const candidates = fresh
    .filter(m => !known.has(m.id) && !QUANT_LOOKING.test(m.id.split('/')[1]) && !isBlockedName(m.id))
    .filter(m => !m.pipelineTag || TEXT_PIPELINES.has(m.pipelineTag))
    .filter(m => m.createdAt && Date.parse(m.createdAt) >= cutoff)
    .sort((a, b) => b.downloads - a.downloads)
    .slice(0, BUDGETS.discoveredSeeds * 2);
  const ram = ramBudgetGB(budget);
  const out: BaseModel[] = [];
  const infos = await Promise.allSettled(candidates.map(c => getRepoInfo(c.id)));
  for (const r of infos) {
    if (r.status !== 'fulfilled') continue;
    const b = baseFromRepo(r.value, 'discovered');
    if (!b) continue;
    if (b.paramB * 0.5 > ram) { rejected.push({ candidate: b.repo, reason: `too large for this device (${b.paramB.toFixed(1)}B params)` }); continue; }
    out.push(b);
    if (out.length >= BUDGETS.discoveredSeeds) break;
  }
  return out;
}

/** Ready-made builds for a base model: model-tree quantizations + same-org vendor builds. */
async function artifactRepos(base: BaseModel, runtime: RuntimeProfile, allowCommunity: boolean): Promise<string[]> {
  const [quants, vendor] = await Promise.allSettled([
    listQuantizations(base.repo, 30),
    searchModels({ author: base.repo.split('/')[0], search: base.repo.split('/')[1], limit: 20 }),
  ]);
  if (quants.status === 'rejected' && vendor.status === 'rejected') throw quants.reason; // HF unreachable — don't pretend we looked
  const pool = new Map<string, HfModelSummary>();
  if (quants.status === 'fulfilled') for (const m of quants.value) pool.set(m.id, m);
  if (vendor.status === 'fulfilled') {
    for (const m of vendor.value) if (m.id.toLowerCase().startsWith(base.repo.toLowerCase() + '-')) pool.set(m.id, m);
  }
  const wantsFormat = (m: HfModelSummary) => {
    const id = m.id.toLowerCase();
    const tags = new Set(m.tags.map(t => t.toLowerCase()));
    if (tags.has('gguf') || id.includes('gguf')) return runtime.formats.has('GGUF');
    if (tags.has('mlx') || id.includes('-mlx')) return runtime.formats.has('MLX');
    if (/fp8|nvfp4|mxfp4/.test(id)) return runtime.formats.has('FP8');
    if (/awq|gptq/.test(id)) return runtime.formats.has('AWQ');
    return false;
  };
  const rankOf = (m: HfModelSummary) => {
    const id = m.id.toLowerCase();
    const tier = trustTier(m.id);
    if (/qat|qad/.test(id)) return 0;
    if (tier === 'official') return 1;
    if (tier === 'quantizer') return 2 + QUANTIZER_ORDER.indexOf(m.id.split('/')[0]) / 10;
    return 9;
  };
  return Array.from(pool.values())
    .filter(m => !isBlockedName(m.id) && wantsFormat(m) && (allowCommunity || trustTier(m.id) !== 'community'))
    .sort((a, b) => rankOf(a) - rankOf(b) || b.downloads - a.downloads)
    .slice(0, BUDGETS.reposPerBase)
    .map(m => m.id);
}

function quantPenalty(a: Artifact): number {
  if (a.bitClass >= 8) return 0;
  if (a.bitClass === 6) return -1;
  if (a.bitClass === 5) return -2;
  if (a.bitClass === 4) return a.quantAware ? -1 : a.calibrated ? -4 : -5;
  if (a.bitClass === 3) return a.quantAware ? -6 : a.calibrated ? -12 : -15;
  return -40;
}

function estimateTps(a: Artifact, base: BaseModel, plan: MemoryPlan, hw: ReturnType<typeof buildHardwareProfile>, deviceType: string): number {
  const activeRatio = base.activeParamB && base.paramB ? Math.min(1, base.activeParamB / base.paramB) : 1;
  const gbPerToken = Math.max(plan.weightsGB * activeRatio, 0.05);
  const gpuBw = hw.gpuBandwidthGBs ?? (hw.isAppleSilicon ? 100 : 300);
  const cpuBw = CPU_BANDWIDTH_GBS[deviceType] ?? 50;
  switch (plan.placement) {
    case 'gpu': case 'unified': return (gpuBw / gbPerToken) * 0.55;
    case 'partial_gpu': return Math.max((cpuBw / gbPerToken) * 0.5, (gpuBw / gbPerToken) * 0.55 * 0.35);
    default: return (cpuBw / gbPerToken) * 0.5;
  }
}

interface Evaluated { option: Omit<ScoutOption, 'rank' | 'line'>; ok: true }

function evaluate(
  base: BaseModel, info: HfRepoInfo, a: Artifact, att: HfAttentionConfig | null,
  ctx: { budget: DeviceBudget; runtime: RuntimeProfile; hw: ReturnType<typeof buildHardwareProfile>; prefs: TaskPrefs; uc: UseCase; allowCommunity: boolean; reportedRuntime?: boolean; deviceId?: string; cls?: string },
): Evaluated | { ok: false; reason: string } {
  const { budget, runtime, hw, prefs, uc } = ctx;
  if (a.bitClass < 3) return { ok: false, reason: `${a.quant} is below 3 bits (too much quality loss)` };

  const trust = trustGate(info, a, { allowCommunity: ctx.allowCommunity });
  if (!trust.ok) return { ok: false, reason: trust.reason! };

  const arch = info.gguf?.architecture ?? base.ggufArch ?? ggufArchFromHf(info.modelType);
  const rt = runtimeGate(runtime, a, arch);
  if (!rt.ok) return { ok: false, reason: rt.reason! };

  const template = info.gguf?.chatTemplate ?? '';
  const hasTools = /tool/i.test(template) || base.capabilities.includes('tools');
  const hasThinking = /think|reasoning/i.test(template) || base.capabilities.includes('thinking');
  const canSee = base.isVision && (a.format !== 'GGUF' || Boolean(a.projector));
  if (prefs.wantsVision && !canSee) return { ok: false, reason: 'no vision projector in this build' };

  const maxCtx = info.gguf?.contextLength ?? base.contextLength ?? att?.maxContext ?? 4096;
  const minCtx = prefs.minContext ?? 0;
  if (minCtx && maxCtx < minCtx) return { ok: false, reason: `context window ${maxCtx} is below the ${minCtx} you need` };
  const targetCtx = Math.min(maxCtx, Math.max(minCtx, MARGINS.defaultContext));
  const projectorBytes = prefs.wantsVision && a.projector ? a.projector.size : 0;
  const plan = memoryGate(budget, a.sizeBytes, att, base.paramB, targetCtx, Math.min(minCtx || MARGINS.minContext, maxCtx), projectorBytes);
  if (!plan.fits) return { ok: false, reason: plan.reason! };

  const disk = diskGate(budget, a.sizeBytes + projectorBytes);
  if (!disk.ok) return { ok: false, reason: disk.reason! };

  // Phase 3: what actually happened when this build ran here (or on similar hardware).
  const obs = lookupObserved(artifactKeyFor(a.repo, a.files[0]?.path, a.repo), ctx.deviceId, ctx.cls);
  if (obs.device && obs.device.lastOutcome !== 'ok' && (obs.device.lastOutcome === 'refused' || obs.device.lastOutcome === 'load_failed')) {
    return { ok: false, reason: `failed on this device before: ${obs.device.lastReason ?? obs.device.lastOutcome}` };
  }
  const measuredFrom = obs.device?.okRuns ? { s: obs.device, source: 'this device' as const } : obs.similar?.okRuns ? { s: obs.similar, source: 'similar devices' as const } : null;
  const obsWarnings: string[] = [];
  if (obs.similar && obs.similar.failures >= 2 && obs.similar.okRuns === 0) obsWarnings.push(`failed on ${obs.similar.failures} similar devices (${obs.similar.lastReason ?? obs.similar.lastOutcome})`);

  const reasons: string[] = [];
  const qParams = qualityParamB(base.paramB, base.activeParamB);
  let quality = baseQualityScore(qParams) + recencyBump(base.releasedAt) + quantPenalty(a);
  if (a.quantAware) reasons.push(`${a.quant.startsWith('QAD') ? 'quantization-aware distilled' : 'quantization-aware trained (QAT)'} — minimal quality loss at ${a.bitClass}-bit`);
  else if (a.calibrated) reasons.push('calibrated (imatrix/dynamic) quantization');
  if (a.tier === 'official') { quality += 1; reasons.push(`official build from ${a.publisher}`); }
  else if (a.tier === 'quantizer') reasons.push(`trusted quantizer (${a.publisher})`);
  if (prefs.wantsTools) {
    if (hasTools) { quality += 8; reasons.push('chat template supports tool calling'); } else quality -= 10;
  }
  if (prefs.wantsThinking && hasThinking) { quality += 5; reasons.push('has a thinking/reasoning mode'); }
  if (prefs.wantsCoding && base.capabilities.includes('coding')) { quality += 6; reasons.push('code-strong'); }
  if (prefs.wantsVision) reasons.push('accepts images');
  quality += Math.max(0, Math.min(3, Math.log10(info.downloads + 1) - 3)); // community validation, small
  quality = Math.max(0, Math.min(100, quality));

  let tps = estimateTps(a, base, plan, hw, budget.deviceType);
  if (measuredFrom) {
    const m = measuredFrom.s;
    if (m.tpsMedian) { tps = m.tpsMedian; reasons.push(`measured ${Math.round(m.tpsMedian)} tok/s on ${measuredFrom.source} (${m.okRuns} run${m.okRuns === 1 ? '' : 's'})`); }
    if (m.passRate !== undefined) {
      if (m.passRate < 0.6) { quality -= 8; obsWarnings.push(`answered only ${Math.round(m.passRate * 100)}% of validation checks correctly on ${measuredFrom.source}`); }
      else if (m.passRate >= 0.9) { quality += 2; reasons.push(`passed ${Math.round(m.passRate * 100)}% of validation checks on ${measuredFrom.source}`); }
    }
    if ((m.peakTemp ?? 0) >= 85) obsWarnings.push(`ran hot (${m.peakTemp}°C peak) on ${measuredFrom.source}`);
    if (m.throttleRatioMin !== undefined && m.throttleRatioMin < 0.8) {
      obsWarnings.push(`slowed to ${Math.round(m.throttleRatioMin * 100)}% under sustained load (thermal throttling) on ${measuredFrom.source}`);
      if (prefs.priority === 'efficiency') quality -= 5;
    }
    quality = Math.max(0, Math.min(100, quality));
  }
  const placementText = plan.placement === 'gpu' ? 'fits fully on the GPU'
    : plan.placement === 'unified' ? 'fits in unified memory'
    : plan.placement === 'partial_gpu' ? 'partly on GPU, rest in RAM' : 'runs on CPU';
  reasons.push(`${placementText} with ${Math.round(plan.marginPct * 100)}% headroom at ${plan.ctx.toLocaleString()} tokens of context`);

  const w = weightsFor(uc, prefs.priority);
  const fit = scoreFit(plan.memGB, plan.budgetGB);
  const composite = quality * w[0] + scoreSpeed(tps, uc) * w[1] + fit * w[2] + scoreContext(maxCtx, uc) * w[3]
    + (a.downloadable ? 2 : 0); // pull, don't rebuild

  const main = a.files[0];
  return {
    ok: true,
    option: {
      acquisition: a.downloadable ? 'download' : 'external',
      modelName: base.name,
      baseRepo: base.repo,
      repo: a.repo,
      file: a.format === 'GGUF' ? main.path : undefined,
      files: a.files.map(f => ({ path: f.path, size: f.size, sha256: f.sha256 })),
      projector: projectorBytes && a.projector ? { path: a.projector.path, size: a.projector.size, sha256: a.projector.sha256 } : undefined,
      sha: a.sha,
      format: a.format,
      quant: a.quant,
      bitClass: a.bitClass,
      quantAware: a.quantAware,
      sizeGB: Math.round(((a.sizeBytes + projectorBytes) / 1e9) * 100) / 100,
      memGB: Math.round(plan.memGB * 100) / 100,
      ctx: plan.ctx,
      placement: plan.placement,
      budgetGB: Math.round(plan.budgetGB * 100) / 100,
      marginPct: Math.round(plan.marginPct * 1000) / 1000,
      tps: Math.round(tps * 10) / 10,
      score: Math.round(composite * 10) / 10,
      quality: Math.round(quality),
      tier: a.tier,
      license: info.license,
      reasons,
      warnings: [
        ...trust.warnings, ...disk.warnings,
        ...(a.tier === 'community' ? ['community publisher — approve before use'] : []),
        ...(!ctx.reportedRuntime && needsCurrentClient(arch) ? [`needs the current Nexus app (llama.cpp ${NEXUS_LLAMA_CPP_BUILD}); older installs can't load "${arch}" — update the app first`] : []),
        ...obsWarnings,
      ],
      ...(measuredFrom ? { measured: { source: measuredFrom.source, runs: measuredFrom.s.okRuns, tokensPerSec: measuredFrom.s.tpsMedian, passRate: measuredFrom.s.passRate, peakTemp: measuredFrom.s.peakTemp, throttleRatio: measuredFrom.s.throttleRatioMin } } : {}),
      sources: [repoUrl(a.repo, a.format === 'GGUF' ? main.path : undefined), repoUrl(base.repo)],
    },
  };
}

function lineFor(o: Omit<ScoutOption, 'rank' | 'line'>): string {
  if (o.acquisition === 'download') return `RECOMMENDATION: DOWNLOAD ${o.modelName} ${o.quant} GGUF from ${o.repo}/${o.file} (${o.sizeGB} GB)${o.projector ? ' with vision' : ''}`;
  if (o.acquisition === 'external') return `RECOMMENDATION: USE ${o.repo} (${o.format} ${o.quant})`;
  return `RECOMMENDATION: ${o.bitClass}-bit ${o.format} ${o.modelName}`;
}

/** Offline/fallback options from the deterministic catalog scorer ("quantize locally"). */
function quantizeOptions(device: DeviceInput, prefs: TaskPrefs, budget: DeviceBudget, n: number, runtime: RuntimeProfile): Omit<ScoutOption, 'rank' | 'line'>[] {
  const uc = prefs.useCase ?? 'general';
  return scoreAllModels(device, uc, prefs, runtime).filter(f => f.fitLevel !== 'too_tight').slice(0, n).map(f => ({
    acquisition: 'quantize' as const,
    modelName: f.modelName,
    baseRepo: f.repoId,
    format: f.method,
    quant: f.quantization,
    bitClass: f.bitsPerWeight,
    quantAware: false,
    sizeGB: Math.round((f.estimatedMemoryGB - 0.5) * 100) / 100,
    memGB: f.estimatedMemoryGB,
    ctx: f.contextTokens ?? MARGINS.defaultContext,
    placement: f.runMode === 'gpu' ? (budget.unifiedMemory ? 'unified' : 'gpu') : f.runMode === 'cpu_only' ? 'cpu' : 'partial_gpu',
    budgetGB: f.availableMemoryGB,
    marginPct: Math.round((1 - f.memoryUtilization) * 1000) / 1000,
    tps: f.estimatedTPS,
    score: f.compositeScore,
    quality: Math.round(f.scores.quality),
    tier: 'self',
    reasons: [...(f.reasons ?? []), 'no trusted ready-made build checked — Nexus quantizes it locally'],
    warnings: [],
    sources: [repoUrl(f.repoId)],
  }));
}

export async function scoutRecommend(inputDevice: DeviceInput, task?: TaskProfile, opts: ScoutOptions = {}): Promise<ScoutResult> {
  const t0 = Date.now();
  // A registered device's measured profile wins over what was typed into the form.
  const device = opts.deviceProfile ? profileToDeviceInput(inputDevice.deviceName, opts.deviceProfile) : inputDevice;
  const deadline = t0 + (opts.deadlineMs ?? 45000);
  const prefs = taskToPrefs(task);
  const uc: UseCase = prefs.useCase ?? 'general';
  const { budget, runtime, hw } = budgetFor(device, opts.deviceProfile);
  const reportedRuntime = Boolean(opts.deviceProfile);
  const rejected: ScoutResult['rejected'] = [];
  const notes: string[] = [];
  const allowCommunity = Boolean(opts.allowCommunity);
  const maxOptions = opts.maxOptions ?? BUDGETS.options;

  // Seeds: catalog models already pre-ranked for this device and task …
  const catalogTop = scoreAllModels(device, uc, prefs, runtime).slice(0, BUDGETS.catalogSeeds);
  const bases: BaseModel[] = catalogTop
    .map(f => SUPPORTED_MODELS.find(m => m.name === f.modelName))
    .filter((m): m is SupportedModel => Boolean(m))
    .map(baseFromCatalog);
  const known = new Set([...SUPPORTED_MODELS.map(m => m.repoId), ...bases.map(b => b.repo)]);

  let live = true;
  try {
    // … plus new releases from watch-list orgs, plus anything an agent asked about.
    if (!opts.noDiscovery) bases.push(...await discoverBases(budget, known, rejected));
    for (const repo of (opts.extraRepos ?? []).slice(0, 5)) {
      if (known.has(repo)) continue;
      try {
        const info = await getRepoInfo(repo);
        const b = baseFromRepo(info, 'agent');
        if (b) bases.push(b); else rejected.push({ candidate: repo, reason: 'parameter count unknown' });
      } catch (e) { rejected.push({ candidate: repo, reason: e instanceof Error ? e.message : String(e) }); }
    }
  } catch (e) {
    notes.push(`Discovery skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  const evaluated: Omit<ScoutOption, 'rank' | 'line'>[] = [];
  const coveredBases = new Set<string>();
  let lookupFailures = 0;

  await Promise.all(bases.map(async base => {
    if (Date.now() > deadline) { rejected.push({ candidate: base.repo, reason: 'time budget reached' }); return; }
    try {
      const [repos, att] = await Promise.all([artifactRepos(base, runtime, allowCommunity), getAttentionConfig(base.repo)]);
      let best: Omit<ScoutOption, 'rank' | 'line'> | null = null;
      for (const repo of repos) {
        if (Date.now() > deadline) break;
        let info: HfRepoInfo;
        try { info = await getRepoInfo(repo); } catch (e) { rejected.push({ candidate: repo, reason: e instanceof Error ? e.message : String(e) }); continue; }
        for (const a of artifactsFromRepo(info)) {
          const r = evaluate(base, info, a, att, { budget, runtime, hw, prefs, uc, allowCommunity, reportedRuntime, deviceId: opts.deviceId, cls: opts.deviceProfile ? deviceClass(opts.deviceProfile) : undefined });
          if (!r.ok) { rejected.push({ candidate: `${a.repo} ${a.quant}`, reason: r.reason }); continue; }
          const o = r.option;
          const better = !best
            || (o.bitClass >= 4 && best.bitClass < 4)
            || ((o.bitClass >= 4) === (best.bitClass >= 4) && o.score > best.score);
          if (better) best = o;
        }
      }
      if (best) { evaluated.push(best); coveredBases.add(base.repo); }
    } catch (e) {
      lookupFailures++;
      rejected.push({ candidate: base.repo, reason: `lookup failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }));

  if (bases.length && lookupFailures === bases.length) {
    live = false;
    notes.push('Hugging Face could not be reached — showing offline catalog recommendations (quantize locally).');
  }

  // Catalog models with no acceptable ready-made build: quantize locally (still memory/runtime-gated by the scorer).
  // The catalog scorer plans against total RAM; also hold its options to what is free right now
  // (measured profiles), counting GPU memory only for options that run on the GPU.
  const ramNow = ramBudgetGB(budget);
  const vramNow = !budget.unifiedMemory && budget.vramGB
    ? Math.min(budget.vramGB * MARGINS.vramOfTotal, budget.vramFreeGB !== undefined ? budget.vramFreeGB * MARGINS.vramOfTotal : Infinity)
    : 0;
  const fallback = quantizeOptions(device, prefs, budget, BUDGETS.catalogSeeds, runtime)
    .filter(o => !coveredBases.has(o.baseRepo))
    .filter(o => {
      const cap = o.placement === 'gpu' ? Math.max(vramNow, ramNow) : ramNow + (o.placement === 'partial_gpu' ? vramNow : 0);
      if (o.memGB <= cap) return true;
      rejected.push({ candidate: `${o.modelName} (quantize)`, reason: `needs ~${o.memGB} GB; only ${cap.toFixed(1)} GB is safely free right now` });
      return false;
    })
    .map(o => ({ ...o, budgetGB: Math.round(Math.max(ramNow, o.placement === 'gpu' ? vramNow : 0) * 100) / 100 }));
  const all = [...evaluated, ...fallback]
    .sort((x, y) => y.score - x.score)
    .slice(0, maxOptions)
    .map((o, i) => ({ ...o, rank: i + 1, line: lineFor(o) }));

  if (!all.length) notes.push('No model passes the safety checks for this device. Free memory, add storage, or pick a larger device.');

  return {
    options: all,
    rejected: rejected.slice(0, 40),
    live,
    notes,
    device: {
      usableRAMGB: Math.round(ramBudgetGB(budget) * 100) / 100,
      vramGB: budget.vramGB,
      runtime: runtime.label,
      placementNote: (budget.unifiedMemory ? 'unified memory' : budget.vramGB ? `${budget.vramGB} GB GPU` : 'CPU only')
        + (opts.deviceProfile ? ' (measured on the device)' : ''),
    },
    task,
    elapsedMs: Date.now() - t0,
  };
}

/** Compact numbered table for agent prompts. */
export function formatOptionsForPrompt(r: ScoutResult): string {
  if (!r.options.length) return 'No option passed the safety checks.';
  const lines = [
    `Device budget: ${r.device.usableRAMGB} GB usable RAM (safety margin applied), ${r.device.placementNote}; runtime: ${r.device.runtime}.`,
    'Options (all already passed trust, runtime-compatibility, memory-with-margin and disk checks):',
  ];
  const footer = r.options.length > 3 ? `When answering a person, present #1 as the best pick and at most two alternatives (say in plain words why each is worth a look); the other ${r.options.length - 3} stay available under "Show more options".` : '';
  for (const o of r.options) {
    const how = o.acquisition === 'download' ? `ready-made ${o.quant} from ${o.repo}` : o.acquisition === 'external' ? `${o.format} build ${o.repo}` : `quantize locally to ${o.bitClass}-bit ${o.format}`;
    lines.push(`#${o.rank} ${o.modelName} — ${how}${o.projector ? ' + vision add-on (download with with_projector=true)' : ''}; ~${o.memGB} GB of ${o.budgetGB} GB (${Math.round(o.marginPct * 100)}% headroom), ${o.placement}, ~${Math.round(o.tps)} tok/s, ctx ${o.ctx}; score ${o.score}. Why: ${o.reasons.join('; ')}${o.warnings.length ? `. Warnings: ${o.warnings.join('; ')}` : ''}`);
  }
  if (footer) lines.push(footer);
  return lines.join('\n');
}
