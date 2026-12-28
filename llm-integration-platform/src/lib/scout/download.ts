/**
 * Server-side download of a ready-made GGUF from Hugging Face — "pull, don't rebuild".
 *
 * Safety:
 *  - repo + file are re-inspected on the server (client-sent sizes/hashes are never trusted)
 *  - the trust gate runs again (no community publishers, no blocked variants, no gated without token)
 *  - URLs are pinned to the inspected commit; redirects may only land on Hugging Face hosts
 *  - every file is SHA-256 verified against the hash Hugging Face publishes before it is moved
 *    into place; a mismatch deletes the file
 *  - size cap and free-disk check (1.25×) before starting; one download per user at a time
 * Files land in output/ (where chat and deploy already look); projectors and provenance records
 * go to output/_projectors and output/_downloads, which the model listings ignore.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { BUDGETS, MARGINS, isValidRepoId } from './config';
import { getRepoInfo, resolveUrl, type HfFile } from './hf';
import { artifactsFromRepo } from './artifacts';
import { trustGate } from './gates';
import { baseModelName, projectorName } from '../projectors';

export type DownloadStatus = 'queued' | 'downloading' | 'verifying' | 'done' | 'failed' | 'cancelled';

export interface DownloadJob {
  id: string;
  userId: string;
  repo: string;
  sha: string;
  quant: string;
  files: { path: string; size: number; sha256: string; dest: string }[];
  status: DownloadStatus;
  bytesDone: number;
  bytesTotal: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  /** Name chat/deploy will show (the first GGUF file). */
  modelFile?: string;
}

const g = globalThis as Record<string, unknown>;
if (!g.__nexus_downloads) g.__nexus_downloads = new Map<string, DownloadJob>();
if (!g.__nexus_download_aborts) g.__nexus_download_aborts = new Map<string, AbortController>();
const jobs = g.__nexus_downloads as Map<string, DownloadJob>;
const aborts = g.__nexus_download_aborts as Map<string, AbortController>;

export function outputDir(): string {
  return path.resolve(process.cwd(), 'output');
}

const ALLOWED_HOSTS = [/(^|\.)huggingface\.co$/i, /(^|\.)hf\.co$/i];

/** A safe local filename (no directories, no traversal). */
export function safeFileName(p: string): string {
  const base = p.split('/').pop() ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.gguf$/.test(base) || base.includes('..')) throw new Error(`unsafe file name: ${base}`);
  return base;
}

export function getDownload(id: string): DownloadJob | undefined {
  return jobs.get(id);
}

export function listDownloads(userId: string): DownloadJob[] {
  return Array.from(jobs.values()).filter(j => j.userId === userId).sort((a, b) => b.startedAt - a.startedAt);
}

export function cancelDownload(id: string): void {
  const j = jobs.get(id);
  if (!j || j.status === 'done' || j.status === 'failed') return;
  aborts.get(id)?.abort();
  j.status = 'cancelled';
  j.finishedAt = Date.now();
}

function freeDiskGB(dir: string): number | null {
  try {
    const st = fs.statfsSync(dir);
    return (Number(st.bavail) * Number(st.bsize)) / 1e9;
  } catch {
    return null;
  }
}

function verifiedCopyExists(dest: string, sha256: string): boolean {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(outputDir(), '_downloads', `${path.basename(dest)}.json`), 'utf8'));
    return fs.existsSync(dest) && meta.sha256 === sha256 && fs.statSync(dest).size === meta.size;
  } catch {
    return false;
  }
}

/**
 * Validate everything server-side and start the download. Returns the job (status 'downloading',
 * or 'done' immediately if a verified copy already exists). Throws with a user-facing message.
 */
export async function startDownload(opts: { userId: string; repo: string; file: string; withProjector?: boolean; fetchImpl?: typeof fetch }): Promise<DownloadJob> {
  const { userId, repo, file } = opts;
  if (!isValidRepoId(repo)) throw new Error('invalid repository id');
  if (typeof file !== 'string' || file.includes('..') || !file.toLowerCase().endsWith('.gguf')) throw new Error('only .gguf files can be downloaded');
  for (const j of Array.from(jobs.values())) {
    if (j.userId === userId && (j.status === 'downloading' || j.status === 'verifying' || j.status === 'queued')) {
      throw new Error('a download is already running for your account — wait for it or cancel it');
    }
  }

  const info = await getRepoInfo(repo);
  const artifact = artifactsFromRepo(info).find(a => a.format === 'GGUF' && a.files.some(f => f.path === file));
  if (!artifact) throw new Error(`"${file}" is not a recognised model file in ${repo}`);
  const trust = trustGate(info, artifact);
  if (!trust.ok) throw new Error(`blocked: ${trust.reason}`);

  const parts: HfFile[] = [...artifact.files];
  const wantProjector = opts.withProjector && artifact.projector;
  if (wantProjector) parts.push(artifact.projector!);
  const totalBytes = parts.reduce((s, f) => s + f.size, 0);
  if (totalBytes / 1e9 > BUDGETS.maxDownloadGB) throw new Error(`too large (${(totalBytes / 1e9).toFixed(1)} GB > ${BUDGETS.maxDownloadGB} GB limit)`);

  const out = outputDir();
  fs.mkdirSync(path.join(out, '_downloads'), { recursive: true });
  fs.mkdirSync(path.join(out, '_projectors'), { recursive: true });
  const free = freeDiskGB(out);
  if (free !== null && (totalBytes / 1e9) * MARGINS.diskMultiple > free) {
    throw new Error(`not enough disk on the server: needs ${((totalBytes / 1e9) * MARGINS.diskMultiple).toFixed(1)} GB, ${free.toFixed(1)} GB free`);
  }

  const files = parts.map(f => {
    const name = safeFileName(f.path);
    const isProjector = wantProjector && f === artifact.projector;
    const dest = isProjector ? path.join(out, '_projectors', `${safeFileName(artifact.files[0].path).replace(/\.gguf$/, '')}.mmproj.gguf`) : path.join(out, name);
    if (!f.sha256) throw new Error(`no published SHA-256 for ${f.path}`);
    if (fs.existsSync(dest) && !verifiedCopyExists(dest, f.sha256)) {
      throw new Error(`a different file named ${path.basename(dest)} already exists in output/ — remove it first`);
    }
    return { path: f.path, size: f.size, sha256: f.sha256, dest };
  });

  const job: DownloadJob = {
    id: crypto.randomUUID(),
    userId,
    repo,
    sha: info.sha,
    quant: artifact.quant,
    files,
    status: 'downloading',
    bytesDone: 0,
    bytesTotal: totalBytes,
    startedAt: Date.now(),
    modelFile: path.basename(files[0].dest),
  };
  jobs.set(job.id, job);
  const ctrl = new AbortController();
  aborts.set(job.id, ctrl);
  void run(job, ctrl, opts.fetchImpl ?? fetch);
  return job;
}

async function run(job: DownloadJob, ctrl: AbortController, fetchImpl: typeof fetch): Promise<void> {
  try {
    for (const f of job.files) {
      if (verifiedCopyExists(f.dest, f.sha256)) { job.bytesDone += f.size; continue; }
      const tmp = `${f.dest}.part`;
      const headers: Record<string, string> = { 'User-Agent': 'nexus-model-scout/1.0' };
      const token = (process.env.HF_TOKEN || '').trim();
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetchImpl(resolveUrl(job.repo, job.sha, f.path), { headers, signal: ctrl.signal, redirect: 'follow' });
      const finalHost = (() => { try { return new URL(res.url || resolveUrl(job.repo, job.sha, f.path)).hostname; } catch { return ''; } })();
      if (!ALLOWED_HOSTS.some(re => re.test(finalHost))) throw new Error(`download redirected to an unexpected host (${finalHost})`);
      if (!res.ok || !res.body) throw new Error(`Hugging Face returned ${res.status} for ${f.path}`);

      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(tmp);
      let written = 0;
      try {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          written += value.byteLength;
          if (written > f.size * 1.01 + 1024) throw new Error(`${f.path} is larger than published — aborting`);
          hash.update(value);
          job.bytesDone += value.byteLength;
          if (!out.write(value)) await new Promise<void>(r => out.once('drain', () => r()));
        }
      } finally {
        await new Promise<void>(r => out.end(() => r()));
      }

      job.status = 'verifying';
      const digest = hash.digest('hex');
      if (digest !== f.sha256 || written !== f.size) {
        fs.rmSync(tmp, { force: true });
        throw new Error(`verification failed for ${f.path} (SHA-256 or size mismatch) — file deleted`);
      }
      fs.renameSync(tmp, f.dest);
      fs.writeFileSync(
        path.join(outputDir(), '_downloads', `${path.basename(f.dest)}.json`),
        JSON.stringify({ repo: job.repo, revision: job.sha, path: f.path, sha256: digest, size: written, quant: job.quant, downloadedAt: new Date().toISOString() }, null, 2),
      );
      job.status = 'downloading';
    }
    job.status = 'done';
  } catch (e) {
    for (const f of job.files) fs.rmSync(`${f.dest}.part`, { force: true });
    if (ctrl.signal.aborted) job.status = 'cancelled';
    else { job.status = 'failed'; job.error = e instanceof Error ? e.message : String(e); }
  } finally {
    job.finishedAt = Date.now();
    aborts.delete(job.id);
  }
}


/** Repos to look in for a model's vision projector: where it came from, then the trusted GGUF publishers. */
export function projectorRepoCandidates(modelFile: string): string[] {
  const out: string[] = [];
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(outputDir(), '_downloads', `${path.basename(modelFile)}.json`), 'utf8'));
    if (typeof rec.repo === 'string') out.push(rec.repo);
  } catch { /* not downloaded through the scout */ }
  const base = baseModelName(modelFile);
  for (const r of [`unsloth/${base}-GGUF`, `ggml-org/${base}-GGUF`, `lmstudio-community/${base}-GGUF`]) if (!out.includes(r)) out.push(r);
  return out.filter(isValidRepoId);
}

/**
 * Download only the vision projector for a model that is already on the server ("Add vision").
 * Same safety rules as model downloads: trusted publishers, pinned commit, SHA-256 verified.
 */
export async function startProjectorDownload(opts: { userId: string; modelFile: string; fetchImpl?: typeof fetch }): Promise<DownloadJob> {
  for (const j of Array.from(jobs.values())) {
    if (j.userId === opts.userId && (j.status === 'downloading' || j.status === 'verifying' || j.status === 'queued')) {
      throw new Error('a download is already running for your account — wait for it or cancel it');
    }
  }
  const out = outputDir();
  fs.mkdirSync(path.join(out, '_projectors'), { recursive: true });
  fs.mkdirSync(path.join(out, '_downloads'), { recursive: true });
  const dest = path.join(out, '_projectors', projectorName(opts.modelFile));
  if (fs.existsSync(dest)) throw new Error('this model can already see images');

  for (const repo of projectorRepoCandidates(opts.modelFile)) {
    let info;
    try { info = await getRepoInfo(repo); } catch { continue; }
    const art = artifactsFromRepo(info).find(a => a.format === 'GGUF' && a.projector);
    if (!art?.projector) continue;
    if (!trustGate(info, art).ok) continue;
    const proj = art.projector;
    if (!proj.sha256) continue;
    if (proj.size / 1e9 > BUDGETS.maxDownloadGB) continue;
    const free = freeDiskGB(out);
    if (free !== null && (proj.size / 1e9) * MARGINS.diskMultiple > free) throw new Error('not enough disk on the server for the vision add-on');
    const job: DownloadJob = {
      id: crypto.randomUUID(), userId: opts.userId, repo, sha: info.sha, quant: 'vision',
      files: [{ path: proj.path, size: proj.size, sha256: proj.sha256, dest }],
      status: 'downloading', bytesDone: 0, bytesTotal: proj.size, startedAt: Date.now(),
      modelFile: path.basename(dest),
    };
    jobs.set(job.id, job);
    const ctrl = new AbortController();
    aborts.set(job.id, ctrl);
    void run(job, ctrl, opts.fetchImpl ?? fetch);
    return job;
  }
  throw new Error('no vision add-on was found for this model from a trusted publisher');
}
