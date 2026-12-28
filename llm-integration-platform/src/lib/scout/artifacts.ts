/**
 * Turn a Hugging Face repo's file list into deployable artifacts: one artifact per quantization
 * (split GGUF parts grouped), vision projectors attached, auxiliary files ignored.
 */
import type { HfFile, HfRepoInfo } from './hf';
import { trustTier, type TrustTier } from './config';

export type ArtifactFormat = 'GGUF' | 'MLX' | 'FP8' | 'NVFP4' | 'MXFP4' | 'AWQ' | 'GPTQ';

export interface Artifact {
  /** Stable id: repo::file (GGUF) or repo (directory formats). */
  id: string;
  repo: string;
  sha: string;
  format: ArtifactFormat;
  /** e.g. Q4_K_M, Q4_0, UD-Q4_K_XL, IQ3_XXS, BF16, FP8, NVFP4, MLX-4bit */
  quant: string;
  /** Nominal bit class used for quality: 3, 4, 5, 6, 8, 16 */
  bitClass: number;
  /** Trained for low precision (QAT) or distilled for it (QAD). */
  quantAware: boolean;
  /** Importance-matrix / dynamic quant (better than plain K-quants at the same size). */
  calibrated: boolean;
  /** Files that make up the model (GGUF parts or safetensors shards). */
  files: HfFile[];
  /** Vision projector (GGUF mmproj), downloaded only when vision is needed. */
  projector?: HfFile;
  sizeBytes: number;
  publisher: string;
  tier: TrustTier;
  /** Directly downloadable by the server today (Phase 1: GGUF only). */
  downloadable: boolean;
}

const GGUF_QUANT_RE = /(?:^|[-_.])((?:UD-)?(?:IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[2-8]_K_(?:XL|S|M|L)|Q[2-8]_K|Q[4-8]_[01]|TQ[12]_0|BF16|F16|F32|MXFP4|NVFP4))(?=[-_.]|$)/i;
const SPLIT_RE = /-(\d{5})-of-(\d{5})\.gguf$/i;

/** Nominal bit class of a GGUF quant label. */
export function ggufBitClass(quant: string): number {
  const q = quant.toUpperCase().replace(/^UD-/, '');
  if (q === 'F32') return 32;
  if (q === 'BF16' || q === 'F16') return 16;
  if (q.startsWith('Q8')) return 8;
  if (q.startsWith('Q6')) return 6;
  if (q.startsWith('Q5')) return 5;
  if (q.startsWith('Q4') || q.startsWith('IQ4') || q === 'MXFP4' || q === 'NVFP4') return 4;
  if (q.startsWith('Q3') || q.startsWith('IQ3')) return 3;
  if (q.startsWith('Q2') || q.startsWith('IQ2') || q.startsWith('TQ2')) return 2;
  return 1;
}

function isAuxiliary(path: string): boolean {
  const name = path.split('/').pop()!.toLowerCase();
  return name.startsWith('mtp-') || name.includes('imatrix') || name.includes('draft') || name.startsWith('mmproj');
}

function ggufArtifacts(info: HfRepoInfo): Artifact[] {
  const ggufs = info.files.filter(f => f.path.toLowerCase().endsWith('.gguf'));
  const projectors = ggufs.filter(f => f.path.split('/').pop()!.toLowerCase().startsWith('mmproj'));
  // Prefer an F16/BF16 projector; any projector works with any quant of the same model.
  const projector = projectors.find(p => /f16|bf16/i.test(p.path)) ?? projectors[0];
  const repoQat = /qat/i.test(info.id);

  const groups = new Map<string, HfFile[]>();
  for (const f of ggufs) {
    if (isAuxiliary(f.path)) continue;
    const key = f.path.replace(SPLIT_RE, '.gguf');
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }

  const out: Artifact[] = [];
  for (const [key, parts] of Array.from(groups.entries())) {
    parts.sort((a, b) => a.path.localeCompare(b.path));
    const name = key.split('/').pop()!;
    const m = GGUF_QUANT_RE.exec(name) ?? GGUF_QUANT_RE.exec(key);
    if (!m) continue; // unknown quant label → can't judge quality, skip
    let quant = m[1].toUpperCase().replace(/^UD-/, 'UD-');
    const qad = /(^|[-_.])qad([-_.]|$)/i.test(name);
    const qat = repoQat || /(^|[-_.])qat([-_.]|$)/i.test(name);
    if (qad) quant = `QAD-${quant}`;
    else if (qat) quant = `QAT-${quant}`;
    // Split sets must be complete
    const split = SPLIT_RE.exec(parts[0].path);
    if (split && parts.length !== Number(split[2])) continue;
    out.push({
      id: `${info.id}::${parts[0].path}`,
      repo: info.id,
      sha: info.sha,
      format: 'GGUF',
      quant,
      bitClass: ggufBitClass(m[1]),
      quantAware: qat || qad,
      calibrated: /^UD-|^IQ/i.test(m[1]) || ['bartowski', 'unsloth'].includes(info.id.split('/')[0]),
      files: parts,
      projector,
      sizeBytes: parts.reduce((s, p) => s + p.size, 0),
      publisher: info.id.split('/')[0],
      tier: trustTier(info.id),
      downloadable: true,
    });
  }
  return out;
}

function directoryArtifact(info: HfRepoInfo): Artifact | null {
  const shards = info.files.filter(f => f.path.endsWith('.safetensors'));
  if (!shards.length) return null;
  const id = info.id.toLowerCase();
  const tags = info.tags.map(t => t.toLowerCase());
  let format: ArtifactFormat | null = null;
  let quant = '';
  let bitClass = 16;
  if (tags.includes('mlx') || id.includes('-mlx')) {
    format = 'MLX';
    const b = /(\d)\s*-?bit/.exec(id);
    bitClass = b ? Number(b[1]) : (id.includes('bf16') ? 16 : 4);
    quant = `MLX-${bitClass === 16 ? 'bf16' : `${bitClass}bit`}`;
  } else if (id.includes('nvfp4')) { format = 'NVFP4'; quant = 'NVFP4'; bitClass = 4; }
  else if (id.includes('mxfp4')) { format = 'MXFP4'; quant = 'MXFP4'; bitClass = 4; }
  else if (id.includes('fp8')) { format = 'FP8'; quant = 'FP8'; bitClass = 8; }
  else if (id.includes('awq')) { format = 'AWQ'; quant = 'AWQ-4bit'; bitClass = 4; }
  else if (id.includes('gptq')) { format = 'GPTQ'; quant = /int8|8bit/.test(id) ? 'GPTQ-8bit' : 'GPTQ-4bit'; bitClass = /int8|8bit/.test(id) ? 8 : 4; }
  if (!format) return null; // plain BF16 safetensors = the quantize-it-yourself source, not an artifact
  return {
    id: info.id,
    repo: info.id,
    sha: info.sha,
    format,
    quant,
    bitClass,
    quantAware: /qat|qad/.test(id),
    calibrated: false,
    files: shards,
    sizeBytes: shards.reduce((s, p) => s + p.size, 0),
    publisher: info.id.split('/')[0],
    tier: trustTier(info.id),
    downloadable: false,
  };
}

export function artifactsFromRepo(info: HfRepoInfo): Artifact[] {
  const gguf = ggufArtifacts(info);
  if (gguf.length) return gguf;
  const dir = directoryArtifact(info);
  return dir ? [dir] : [];
}

export function artifactLabel(a: Artifact): string {
  const main = a.files[0]?.path.split('/').pop() ?? a.repo;
  return a.format === 'GGUF' ? `${a.repo}/${main}` : a.repo;
}
