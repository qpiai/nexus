/**
 * "Validate on my device" (Phase 3): get the model onto the server (verified download if needed),
 * then send the device a validation job — it fetches the file (SHA-256 checked), runs its own
 * safety plan, loads it and answers a task-matched check suite (+ optional heat soak). Results are
 * recorded in the observed-performance store when the job finishes (see /api/mobile/ws).
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createJob, dispatchJob, getJob, type JobPromptItem } from '../device-jobs';
import { startDownload, getDownload, outputDir, safeFileName } from './download';
import { artifactKeyFor } from './observed';
import type { TaskType } from '../types';

export interface Validation {
  id: string;
  userId: string;
  deviceId: string;
  modelFile: string;
  modelName?: string;
  repo?: string;
  file?: string;
  status: 'server_download' | 'dispatched' | 'failed';
  downloadJobId?: string;
  jobId?: string;
  error?: string;
  createdAt: number;
}

const g = globalThis as Record<string, unknown>;
if (!g.__nexus_validations) g.__nexus_validations = new Map<string, Validation>();
const validations = g.__nexus_validations as Map<string, Validation>;

/** Task-matched checks. Content is judged on the final answer (reasoning text is separate). */
export function buildSuite(types: TaskType[] = [], soak = 0): JobPromptItem[] {
  const t = new Set(types);
  const items: JobPromptItem[] = [
    { id: 'fact', prompt: 'What is the capital of Japan? Answer with one word.', expectContains: 'tokyo' },
    { id: 'math', prompt: 'What is 12 multiplied by 7? Answer with just the number.', expectRegex: '\\b84\\b' },
    { id: 'instruct', prompt: 'Reply with exactly the word READY in capital letters and nothing else.', expectRegex: 'READY' },
    { id: 'json', prompt: 'Return a JSON object with the keys "city" and "country" describing Paris. Output only the JSON.', expectRegex: '"city"\\s*:\\s*"[Pp]aris"' },
  ];
  if (t.has('agents')) {
    items.push({ id: 'tool', prompt: 'You can call one tool: get_weather(city). The user asks: "What is the weather in Berlin?" Respond with only a JSON object of the form {"tool": "<name>", "arguments": {...}}.', expectRegex: 'get_weather[\\s\\S]*Berlin' });
  }
  if (t.has('coding') || t.has('agents')) {
    items.push({ id: 'code', prompt: 'Write a Python function named add that returns the sum of its two arguments. Output only the code.', expectRegex: 'def add\\(' });
  }
  if (t.has('reasoning')) {
    items.push({ id: 'reason', prompt: 'A train travels 60 km in 1.5 hours. What is its average speed in km/h? Answer with just the number.', expectRegex: '\\b40\\b' });
  }
  const rounds = Math.max(0, Math.min(30, Math.floor(soak)));
  for (let i = 1; i <= rounds; i++) {
    items.push({ id: `soak#${i}`, prompt: 'Write a detailed 150-word explanation of how photosynthesis works.' });
  }
  return items;
}

/** Hash + size of a model in output/, from its download record or computed once and cached. */
export async function serverModelSource(modelFile: string): Promise<{ sha256: string; size: number; repo?: string; path?: string; quant?: string }> {
  const name = safeFileName(modelFile);
  const full = path.join(outputDir(), name);
  if (!fs.existsSync(full)) throw new Error(`${name} is not on the server`);
  const size = fs.statSync(full).size;
  const metaPath = path.join(outputDir(), '_downloads', `${name}.json`);
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta.size === size && /^[0-9a-f]{64}$/.test(meta.sha256)) return { sha256: meta.sha256, size, repo: meta.repo, path: meta.path, quant: meta.quant };
  } catch { /* compute below */ }
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(full).on('data', d => hash.update(d)).on('end', () => resolve()).on('error', reject);
  });
  const sha256 = hash.digest('hex');
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.writeFileSync(metaPath, JSON.stringify({ source: 'local', sha256, size, hashedAt: new Date().toISOString() }, null, 2));
  return { sha256, size };
}

function dispatchValidation(v: Validation, src: { sha256: string; size: number; repo?: string; path?: string; quant?: string }, types: TaskType[], soak: number) {
  const job = createJob({
    userId: v.userId,
    deviceId: v.deviceId,
    kind: 'validate',
    model: v.modelFile,
    modelSource: { url: `/api/quantization/download?file=${encodeURIComponent(v.modelFile)}`, sha256: src.sha256, size: src.size },
    artifact: {
      repo: src.repo ?? v.repo, file: src.path ?? v.file, quant: src.quant, modelName: v.modelName ?? v.modelFile,
      key: artifactKeyFor(src.repo ?? v.repo, src.path ?? v.file, v.modelFile),
    },
    items: buildSuite(types, soak),
    // Thinking models need room to reason before answering.
    params: { maxTokens: 512, temperature: 0 },
  });
  dispatchJob(job);
  v.jobId = job.id;
  v.status = 'dispatched';
}

export async function startValidation(opts: {
  userId: string; deviceId: string; repo?: string; file?: string; modelFile?: string; modelName?: string; types?: TaskType[]; soak?: number;
}): Promise<Validation> {
  const modelFile = safeFileName(opts.file ?? opts.modelFile ?? '');
  const v: Validation = {
    id: crypto.randomUUID(), userId: opts.userId, deviceId: opts.deviceId, modelFile, modelName: opts.modelName,
    repo: opts.repo, file: opts.file, status: 'dispatched', createdAt: Date.now(),
  };
  validations.set(v.id, v);
  const types = opts.types ?? [];
  const soak = opts.soak ?? 0;

  if (fs.existsSync(path.join(outputDir(), modelFile))) {
    dispatchValidation(v, await serverModelSource(modelFile), types, soak);
    return v;
  }
  if (!opts.repo || !opts.file) throw new Error(`${modelFile} is not on the server; give the Hugging Face repo and file to fetch it`);

  // Fetch it to the server first (verified), then dispatch automatically.
  const dl = await startDownload({ userId: opts.userId, repo: opts.repo, file: opts.file });
  v.status = 'server_download';
  v.downloadJobId = dl.id;
  const wait = setInterval(async () => {
    const d = getDownload(dl.id);
    if (!d || d.status === 'downloading' || d.status === 'verifying' || d.status === 'queued') return;
    clearInterval(wait);
    if (d.status !== 'done') { v.status = 'failed'; v.error = d.error ?? `server download ${d.status}`; return; }
    try { dispatchValidation(v, await serverModelSource(modelFile), types, soak); }
    catch (e) { v.status = 'failed'; v.error = e instanceof Error ? e.message : String(e); }
  }, 1500);
  return v;
}

/** Status for the UI: server download progress, then the device job's live results. */
export function validationStatus(id: string, userId: string) {
  const v = validations.get(id);
  if (!v || v.userId !== userId) return null;
  const d = v.downloadJobId ? getDownload(v.downloadJobId) : undefined;
  const job = v.jobId ? getJob(v.jobId) : undefined;
  return {
    id: v.id,
    stage: v.status === 'failed' ? 'failed'
      : v.status === 'server_download' ? 'server_download'
      : !job ? 'dispatched' : job.status === 'queued' ? 'waiting_for_device' : job.status === 'dispatched' ? 'device_preparing' : job.status,
    modelFile: v.modelFile,
    error: v.error ?? job?.error,
    serverDownload: d ? { status: d.status, bytesDone: d.bytesDone, bytesTotal: d.bytesTotal } : undefined,
    job: job ? { id: job.id, status: job.status, total: job.items.length, completed: job.results.length, progress: job.progress, summary: job.summary, loadPlan: job.loadPlan,
      results: job.results.map(r => ({ id: r.id, passed: r.passed, tokensPerSec: r.tokensPerSec, error: r.error, output: r.output.slice(0, 200) })) } : undefined,
  };
}
