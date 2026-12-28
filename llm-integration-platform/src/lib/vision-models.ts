/**
 * Small vision-language models a phone can run. Each entry is a model file plus its vision projector, both from a
 * trusted publisher. The phone asks for this list when the model in use cannot see pictures, so the user can switch
 * to one of these instead of only reading the text inside a picture.
 */
export interface VisionModelEntry {
  id: string;
  label: string;
  repo: string;
  file: string;
  /** Approximate download size of model plus projector, in MB. */
  sizeMB: number;
  /** Approximate free memory needed to run it, in MB. */
  ramMB: number;
  note: string;
}

export const VISION_MODELS: VisionModelEntry[] = [
  { id: 'smolvlm-256m', label: 'SmolVLM 256M', repo: 'ggml-org/SmolVLM-256M-Instruct-GGUF', file: 'SmolVLM-256M-Instruct-Q8_0.gguf', sizeMB: 365, ramMB: 700, note: 'Smallest and fastest. Good for colours, objects and short text in a picture.' },
  { id: 'smolvlm-500m', label: 'SmolVLM 500M', repo: 'ggml-org/SmolVLM-500M-Instruct-GGUF', file: 'SmolVLM-500M-Instruct-Q8_0.gguf', sizeMB: 560, ramMB: 1100, note: 'Better answers than 256M; still fits any recent phone.' },
  { id: 'qwen35-2b', label: 'Qwen3.5 2B', repo: 'unsloth/Qwen3.5-2B-GGUF', file: 'Qwen3.5-2B-IQ4_XS.gguf', sizeMB: 1840, ramMB: 2100, note: 'Strong all-round: colours, counting and printed words. Measured on a 7 GB phone: about 18 s to read a picture, 15 words per second.' },
  { id: 'qwen25vl-3b', label: 'Qwen2.5-VL 3B', repo: 'ggml-org/Qwen2.5-VL-3B-Instruct-GGUF', file: 'Qwen2.5-VL-3B-Instruct-Q4_K_M.gguf', sizeMB: 2400, ramMB: 3200, note: 'Best answers, reads documents well. Needs a phone with 8 GB or more.' },
];

export function visionModelById(id: string): VisionModelEntry | undefined {
  return VISION_MODELS.find(m => m.id === id);
}

/** Entries that fit the device's free memory, smallest first; if none fit, the smallest one. */
export function fitVisionModels(freeRamMB: number | null): VisionModelEntry[] {
  const sorted = [...VISION_MODELS].sort((a, b) => a.ramMB - b.ramMB);
  if (freeRamMB == null) return sorted;
  const fit = sorted.filter(m => m.ramMB <= freeRamMB);
  return fit.length ? fit : sorted.slice(0, 1);
}
