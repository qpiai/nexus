/**
 * Which way of running llama.cpp a phone should use, from what the phone reports about itself.
 * Basis: research/lab/results/ablation_backends_v2.json (Xiaomi 24069PC21I, SmolLM2-135M, Qwen3.5-2B, LFM2.5-1.2B) and docs/research-log-2026-11-19.md.
 *  - On the phone, the CPU kernels mattered more than how llama.cpp is packaged: the fast build (dot product, fp16, int8 matrix multiply)
 *    read the prompt about 45% faster and wrote about 25% faster than the baseline build at the same file and settings.
 *  - In-app (JNI), llama-server as a child process and Ollama landed close together once the kernels were equal, and only the in-app engine
 *    also runs pictures, the agent and chat history, so it is the default. The other two stay selectable in Settings.
 */
import type { ReportedRuntime } from './runtime-profiles';

export interface EngineAdvice {
  backend: 'jni';
  cpuKernels: 'fast' | 'base';
  reason: string;
}

export function adviseEngine(profile: { os?: string; arch?: string; runtime?: ReportedRuntime } | undefined): EngineAdvice | undefined {
  if (!profile || profile.os !== 'android') return undefined;
  if (profile.runtime?.cpuFast) {
    return { backend: 'jni', cpuKernels: 'fast', reason: 'This phone has dot-product and int8 matrix-multiply instructions: the fast CPU build reads prompts about 45% faster and writes about 25% faster in our phone tests.' };
  }
  return { backend: 'jni', cpuKernels: 'base', reason: 'The phone did not report the newer CPU instructions, so the baseline build is used (it runs on every phone).' };
}
