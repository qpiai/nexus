import LATEST from './llama-cpp-latest.json';

/**
 * What each Nexus client runtime can actually load. Used as a hard gate: a model whose
 * architecture the target runtime does not support is never recommended (it would fail to load
 * on the device).
 *
 * The llama.cpp architecture list was extracted from the binaries bundled in nexus-desktop-v2
 * (llama.cpp build 8533, Linux + Windows). Short names that the linker stores inside longer ones
 * (e.g. "bert" inside "nomic-bert") do not show up in a string scan, so long-established
 * architectures are added from BASELINE. Anything not listed fails closed.
 *
 * When the bundled llama.cpp is upgraded, re-run the scan and update NEXUS_LLAMA_CPP_ARCHS
 * (see docs/model-scout-plan.md, phase 2: devices will report this list themselves).
 */

/** Build bundled in older Nexus clients (they don't report their runtime). */
export const LEGACY_LLAMA_CPP_BUILD = 'b8533';

const SCANNED = [
  'llama', 'llama4', 'deci', 'falcon', 'falcon-h1', 'grok', 'gpt2', 'gptj', 'gptneox', 'mpt', 'baichuan', 'starcoder',
  'refact', 'modern-bert', 'nomic-bert', 'jina-bert-v2', 'bloom', 'stablelm', 'qwen2moe', 'qwen2vl', 'qwen3', 'qwen3moe',
  'qwen3next', 'qwen35', 'qwen35moe', 'qwen3vl', 'qwen3vlmoe', 'phi2', 'phi3', 'phimoe', 'plamo', 'plamo2', 'codeshell',
  'orion', 'internlm2', 'minicpm', 'minicpm3', 'gemma', 'gemma2', 'gemma3', 'gemma3n', 'gemma-embedding', 'starcoder2',
  'mamba', 'mamba2', 'jamba', 'xverse', 'command-r', 'cohere2', 'dbrx', 'olmo', 'olmo2', 'olmoe', 'openelm', 'arctic',
  'deepseek', 'deepseek2', 'deepseek3', 'chatglm', 'glm4', 'glm4moe', 'bitnet', 't5', 't5encoder', 'jais', 'nemotron',
  'nemotron_h', 'nemotron_h_moe', 'exaone', 'exaone4', 'rwkv6', 'granite', 'granitemoe', 'granitehybrid', 'chameleon',
  'plm', 'bailingmoe', 'bailingmoe2', 'dots1', 'arcee', 'ernie4_5', 'ernie4_5-moe', 'hunyuan-moe', 'hunyuan-dense',
  'smollm3', 'lfm2', 'lfm2moe', 'gpt-oss', 'seed_oss', 'apertus', 'mistral3', 'kimi-linear', 'afmoe', 'grovemoe',
  'minimax-m2', 'cogvlm', 'pangu-embedded',
];
/** Supported by llama.cpp for years; missed by the string scan because of linker suffix merging. */
const BASELINE = ['qwen', 'qwen2', 'bert'];

export const LEGACY_LLAMA_CPP_ARCHS: ReadonlySet<string> = new Set([...SCANNED, ...BASELINE]);

/**
 * Build bundled in the current Nexus clients (generated from nexus-desktop-v2/bin/<platform>/runtime.json
 * by scripts/update-llama-cpp.mjs; intersection across platforms).
 */
export const NEXUS_LLAMA_CPP_BUILD: string = LATEST.build;
export const NEXUS_LLAMA_CPP_ARCHS: ReadonlySet<string> = new Set([...LATEST.archs, ...BASELINE]);

/** Architectures only the current client build can load — older installs need an app update. */
export function needsCurrentClient(arch: string | undefined): boolean {
  return Boolean(arch) && NEXUS_LLAMA_CPP_ARCHS.has(arch!) && !LEGACY_LLAMA_CPP_ARCHS.has(arch!);
}

export interface RuntimeProfile {
  id: string;
  label: string;
  /** Formats this runtime loads. */
  formats: ReadonlySet<string>;
  /** Architectures it loads, or 'any' when not restricted (server runtimes). */
  archs: ReadonlySet<string> | 'any';
}

export const RUNTIMES = {
  nexusLlamaCpp: {
    id: 'nexus-llama.cpp',
    label: `Nexus client llama.cpp ${NEXUS_LLAMA_CPP_BUILD}`,
    formats: new Set(['GGUF']),
    archs: NEXUS_LLAMA_CPP_ARCHS,
  } as RuntimeProfile,
  legacyLlamaCpp: {
    id: 'nexus-llama.cpp-legacy',
    label: `Nexus client llama.cpp ${LEGACY_LLAMA_CPP_BUILD} (older app version)`,
    formats: new Set(['GGUF']),
    archs: LEGACY_LLAMA_CPP_ARCHS,
  } as RuntimeProfile,
  appleClient: {
    id: 'nexus-apple',
    label: `Nexus Apple client (MLX + llama.cpp ${NEXUS_LLAMA_CPP_BUILD})`,
    formats: new Set(['GGUF', 'MLX']),
    archs: NEXUS_LLAMA_CPP_ARCHS,
  } as RuntimeProfile,
  server: {
    id: 'server',
    label: 'Nexus server (Python venvs)',
    formats: new Set(['GGUF', 'MLX', 'AWQ', 'GPTQ', 'FP16', 'BitNet', 'FP8', 'NVFP4']),
    archs: 'any',
  } as RuntimeProfile,
};

/** What a registered device reported about its runtime (Phase 2 clients send runtime.json). */
export interface ReportedRuntime {
  engine?: string;
  build?: string;
  archs?: string[];
  backends?: string[];
  /** Android: the phone reports dot-product, fp16 and int8 matrix-multiply instructions, so the fast CPU kernels can run. */
  cpuFast?: boolean;
}

/**
 * Runtime profile for a target. A device that reported its runtime is judged by exactly what it
 * reported; a registered device that reported nothing is an older app → legacy build; a target
 * typed into the form is assumed to run the current app.
 */
export function runtimeFor(
  target: { deviceType: string; isAppleSilicon: boolean },
  device?: { registered: boolean; runtime?: ReportedRuntime },
): RuntimeProfile {
  if (target.deviceType === 'server') return RUNTIMES.server;
  const rt = device?.runtime;
  if (rt && Array.isArray(rt.archs) && rt.archs.length) {
    const archs = rt.archs.filter(a => typeof a === 'string' && /^[a-z0-9_.-]{1,40}$/.test(a)).slice(0, 400);
    return {
      id: `reported-${rt.build ?? 'unknown'}`,
      label: `this device's llama.cpp ${rt.build ?? '(unknown build)'}`,
      formats: new Set(target.isAppleSilicon ? ['GGUF', 'MLX'] : ['GGUF']),
      archs: new Set([...archs, ...BASELINE]),
    };
  }
  // Build reported without an architecture list (e.g. Android): use what we know about that build.
  if (rt?.build === NEXUS_LLAMA_CPP_BUILD) {
    return { ...RUNTIMES.nexusLlamaCpp, formats: new Set(target.isAppleSilicon ? ['GGUF', 'MLX'] : ['GGUF']) };
  }
  if (device?.registered) return RUNTIMES.legacyLlamaCpp; // older app, or a build we don't know: be strict
  return target.isAppleSilicon ? RUNTIMES.appleClient : RUNTIMES.nexusLlamaCpp;
}

/** Hugging Face config `model_type` → GGUF `general.architecture` for the common cases. */
const HF_TO_GGUF: Record<string, string> = {
  qwen3_5: 'qwen35', qwen3_5_moe: 'qwen35moe', qwen3_moe: 'qwen3moe', qwen2_moe: 'qwen2moe', qwen2_vl: 'qwen2vl',
  lfm2_moe: 'lfm2moe', gpt_oss: 'gpt-oss', gemma3_text: 'gemma3', gemma4_unified: 'gemma4', mistral: 'llama',
  granitemoehybrid: 'granitehybrid', ernie4_5_moe: 'ernie4_5-moe', nemotron_h: 'nemotron_h',
};
export function ggufArchFromHf(modelType: string | undefined): string | undefined {
  if (!modelType) return undefined;
  return HF_TO_GGUF[modelType] ?? modelType;
}

/** null if the runtime can load it, otherwise the reason it cannot. */
export function runtimeRejection(profile: RuntimeProfile, format: string, arch: string | undefined): string | null {
  if (!profile.formats.has(format)) {
    return `${profile.label} cannot run ${format} files`;
  }
  if (profile.archs === 'any') return null;
  if (!arch) return `architecture unknown, so ${profile.label} support cannot be confirmed`;
  if (!profile.archs.has(arch)) return `${profile.label} does not support the "${arch}" architecture yet (needs a newer llama.cpp)`;
  return null;
}
