/**
 * Vision for GGUF models. llama.cpp sees images through a second file, the multimodal projector ("mmproj"),
 * loaded next to the language model (`llama-server -m model.gguf --mmproj model.mmproj.gguf`).
 * Nexus keeps projectors in output/_projectors/<model-file-without-.gguf>.mmproj.gguf, the same name the
 * model scout uses when it downloads a model "with vision".
 */
import fs from 'fs';
import path from 'path';

export function projectorsDir(root = path.resolve(process.cwd(), 'output')): string {
  return path.join(root, '_projectors');
}

/** The projector file name that belongs to a model file. */
export function projectorName(modelFile: string): string {
  return `${path.basename(modelFile).replace(/\.gguf$/i, '')}.mmproj.gguf`;
}

/** Path of the model's projector if it has been downloaded, else null. */
export function projectorFor(modelFile: string, root?: string): string | null {
  const p = path.join(projectorsDir(root), projectorName(modelFile));
  return fs.existsSync(p) ? p : null;
}

/** Families whose GGUF releases ship a vision projector (so "Add vision" can work). */
const MULTIMODAL_FAMILIES = /qwen3\.5|qwen3[._-]?vl|qwen2\.5[._-]?vl|qwen2[._-]?vl|gemma[-_]?3(?!n)|gemma[-_]?4|smolvlm|llava|minicpm[-_]?v|pixtral|lfm2[._-]?vl|internvl|mistral[-_]small[-_]3\.[12]|granite[-_]vision|kimi[-_]vl|glm[-_]?4\.\dv/i;

export function familyHasVision(modelFile: string): boolean {
  return MULTIMODAL_FAMILIES.test(path.basename(modelFile));
}

/** Strip the quant label to get the base model name: "Qwen3.5-0.8B-q8_0" -> "Qwen3.5-0.8B". */
export function baseModelName(modelFile: string): string {
  return path.basename(modelFile)
    .replace(/\.gguf$/i, '')
    .replace(/[-_.](?:UD[-_])?(?:IQ\d_\w+|Q\d_K(?:_[A-Z]+)?|Q\d_\d|TQ\d_0|BF16|F16|F32|MXFP4|NVFP4)$/i, '')
    .replace(/[-_.](?:QAD|QAT)$/i, '');
}

export interface VisionInfo {
  /** Images work now (the projector is on disk). */
  vision: boolean;
  /** No projector yet, but this model family has one that can be downloaded. */
  canAddVision: boolean;
}

export function visionInfo(modelFile: string, root?: string): VisionInfo {
  const vision = !!projectorFor(modelFile, root);
  return { vision, canAddVision: !vision && familyHasVision(modelFile) };
}
