/**
 * Remote prompt / eval jobs dispatched from the server to registered devices.
 *
 * Flow:  UI/API  --POST /api/mobile/jobs-->  job store  --SSE 'job' event-->  device
 *        device  --POST /api/mobile/ws {type:'job_progress'|'job_result'}-->  job store
 *
 * State is in-memory (globalThis) like the device registry, so it resets on restart.
 */
import { randomUUID } from 'crypto';

export type JobKind = 'prompt' | 'eval' | 'validate';
export type JobStatus = 'queued' | 'dispatched' | 'running' | 'done' | 'failed' | 'cancelled';

export interface JobPromptItem {
  id: string;
  prompt: string;
  system?: string;
  /** A picture for the question (base64 JPEG/PNG, optionally a data: URL); needs a vision-capable model on the device. */
  image?: string;
  /** Eval check: pass if the output contains this substring (case-insensitive). */
  expectContains?: string;
  /** Eval check: pass if the output matches this regex (JS syntax, no flags). */
  expectRegex?: string;
}

export interface JobItemResult {
  id: string;
  output: string;
  error?: string;
  passed?: boolean;
  tokensPerSec: number;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  timeToFirstTokenMs?: number;
  /** Time spent reading the prompt and generating, measured inside the device's llama.cpp loop (ms). */
  promptMs?: number;
  generationMs?: number;
  /** The engine settings the device actually used (threads, context, batch, flash attention, KV type). */
  engine?: string;
  /** Which backend ran this item (jni, server, ollama) and the engine process's resident memory in MB where visible. */
  backend?: string; engineRssMb?: number;
  cpuUsage: number;
  memoryUsage: number;
  /** Device temperature (°C) at the end of this item; 0 = unavailable. */
  temperature: number;
  gpuTemp?: number;
  powerDraw?: number;
  finishedAt: number;
}

/** Engine settings for ablation runs on the device; applied by reloading the model. */
export interface JobEngine {
  threads?: number; ctx?: number; batch?: number; ubatch?: number;
  /** -1 automatic, 0 off, 1 on */ flash?: number;
  kv?: 'f16' | 'q8_0' | 'q4_0'; mmap?: boolean;
  /** Backend ablation: jni (default, llama.cpp inside the app), server (llama-server child process) or ollama (Termux). */ backend?: 'jni' | 'server' | 'server-base' | 'server-fast' | 'ollama';
}

export interface JobParams {
  maxTokens: number;
  temperature: number;
}

/** Where the device can fetch the model if it doesn't have it (server-relative URL + integrity). */
export interface ModelSource {
  url: string;
  sha256: string;
  size: number;
}

/** What the device's safety planner decided before loading (reported by the client). */
export interface ReportedLoadPlan {
  ctx?: number;
  placement?: string;
  totalGB?: number;
  ramBudgetGB?: number;
  vramBudgetGB?: number;
  headroomPct?: number;
}

export interface DeviceJob {
  id: string;
  /** Validation jobs: the model's identity, for the observed-performance store. */
  artifact?: { repo?: string; file?: string; quant?: string; modelName?: string; key: string };
  modelSource?: ModelSource;
  /** Where the device can fetch the model's vision add-on (needed when items carry pictures). */
  projectorSource?: ModelSource;
  engine?: JobEngine;
  loadPlan?: ReportedLoadPlan;
  userId: string;
  deviceId: string;
  kind: JobKind;
  /** Optional model filename on the device; device loads it if not already active. */
  model?: string;
  items: JobPromptItem[];
  params: JobParams;
  status: JobStatus;
  createdAt: number;
  dispatchedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  /** Last thing the device said it was doing (download %, loading, ...) — also counts as a sign of life. */
  progress?: { phase: string; pct?: number; note?: string; at: number };
  error?: string;
  results: JobItemResult[];
  summary?: JobSummary;
}

export interface JobSummary {
  completed: number;
  total: number;
  passed?: number;
  failed?: number;
  avgTokensPerSec: number;
  minTokensPerSec: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  maxTemperature: number;
  avgCpuUsage: number;
  /** tps of the last third of items / tps of the first third (<1 suggests throttling). */
  throttleRatio?: number;
}

type SSESendFn = (event: string, data: unknown) => void;

const g = globalThis as Record<string, unknown>;
if (!g.__nexus_jobs) g.__nexus_jobs = new Map<string, DeviceJob>();
if (!g.__nexus_pending_jobs) g.__nexus_pending_jobs = new Map<string, string[]>();
const jobs = g.__nexus_jobs as Map<string, DeviceJob>;
const pendingJobs = g.__nexus_pending_jobs as Map<string, string[]>;

export const LIMITS = {
  maxItems: 100,
  maxPromptChars: 8000,
  maxTokens: 4096,
  maxJobsKept: 200,
  /** One picture, as base64 text (about 150 KB of image), and the most pictures in a job. */
  maxImageChars: 200_000,
  maxImages: 60,
  /** All pictures of one job together. A 2 MB job was re-sent to the phone every 15 s and the app stopped; 124 KB ran at once. */
  maxJobImageChars: 700_000,
  /** A job still 'dispatched'/'running' after this long is failed on read. */
  staleMs: 30 * 60 * 1000,
};

/** What a device is allowed to see (never includes other users' data). */
export function jobToDevicePayload(job: DeviceJob) {
  return {
    id: job.id,
    kind: job.kind,
    model: job.model,
    ...(job.modelSource ? { modelSource: job.modelSource } : {}),
    ...(job.projectorSource ? { projectorSource: job.projectorSource } : {}),
    ...(job.engine ? { engine: job.engine } : {}),
    items: job.items,
    params: job.params,
  };
}

function trim() {
  if (jobs.size <= LIMITS.maxJobsKept) return;
  const sorted = Array.from(jobs.values()).sort((a, b) => a.createdAt - b.createdAt);
  for (const j of sorted.slice(0, jobs.size - LIMITS.maxJobsKept)) jobs.delete(j.id);
}

export function createJob(input: {
  userId: string;
  deviceId: string;
  kind: JobKind;
  model?: string;
  artifact?: DeviceJob['artifact'];
  modelSource?: ModelSource;
  projectorSource?: ModelSource;
  engine?: JobEngine;
  items: JobPromptItem[];
  params: JobParams;
}): DeviceJob {
  const job: DeviceJob = {
    id: randomUUID(),
    ...input,
    status: 'queued',
    createdAt: Date.now(),
    results: [],
  };
  jobs.set(job.id, job);
  trim();
  return job;
}

export function getJob(id: string): DeviceJob | undefined {
  const job = jobs.get(id);
  if (job) failIfStale(job);
  return job;
}

export function listJobs(userId: string, deviceId?: string): DeviceJob[] {
  return Array.from(jobs.values())
    .filter((j) => j.userId === userId && (!deviceId || j.deviceId === deviceId))
    .map((j) => { failIfStale(j); return j; })
    .sort((a, b) => b.createdAt - a.createdAt);
}

function failIfStale(job: DeviceJob) {
  if ((job.status === 'dispatched' || job.status === 'running') &&
      Date.now() - Math.max(job.progress?.at ?? 0, job.startedAt ?? 0, job.dispatchedAt ?? job.createdAt) > LIMITS.staleMs) {
    job.status = 'failed';
    job.error = 'Timed out waiting for device';
    job.finishedAt = Date.now();
  }
}

/** Push to the device over SSE if connected, otherwise queue until it reconnects. */
export function dispatchJob(job: DeviceJob): boolean {
  const deviceSSE = g.__nexus_device_sse as Map<string, SSESendFn> | undefined;
  const send = deviceSSE?.get(job.deviceId);
  if (send) {
    send('job', jobToDevicePayload(job));
    job.status = 'dispatched';
    job.dispatchedAt = Date.now();
    return true;
  }
  const q = pendingJobs.get(job.deviceId) ?? [];
  q.push(job.id);
  pendingJobs.set(job.deviceId, q);
  return false;
}

/**
 * Jobs the device has not acknowledged (no progress, not started) a while after dispatch: the SSE push
 * may have been lost (proxy buffering, a half-open connection). Sent again in answers to the device's
 * regular metrics posts; the device ignores duplicates by id.
 */
export function unackedJobPayloads(deviceId: string, olderThanMs = 15_000) {
  const resendEveryMs = 60_000;
  const now = Date.now();
  const out: ReturnType<typeof jobToDevicePayload>[] = [];
  for (const j of Array.from(jobs.values())) {
    if (j.deviceId !== deviceId) continue;
    failIfStale(j);
    const waiting = j.status === 'queued' || (j.status === 'dispatched' && !j.startedAt && !j.progress);
    const last = (j as DeviceJob & { lastResentAt?: number }).lastResentAt ?? 0;
    if (waiting && now - (j.dispatchedAt ?? j.createdAt) > olderThanMs && now - last > resendEveryMs) {
      (j as DeviceJob & { lastResentAt?: number }).lastResentAt = now;
      out.push(jobToDevicePayload(j));
    }
  }
  return out;
}

/** Called when a device (re)connects its SSE channel. */
export function drainPendingJobs(deviceId: string, send: SSESendFn) {
  const ids = pendingJobs.get(deviceId);
  if (!ids?.length) return;
  pendingJobs.delete(deviceId);
  for (const id of ids) {
    const job = jobs.get(id);
    if (!job || job.status !== 'queued') continue;
    send('job', jobToDevicePayload(job));
    job.status = 'dispatched';
    job.dispatchedAt = Date.now();
  }
}

export function cancelJob(job: DeviceJob): void {
  if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return;
  const wasQueued = job.status === 'queued';
  job.status = 'cancelled';
  job.finishedAt = Date.now();
  const q = pendingJobs.get(job.deviceId);
  if (q) pendingJobs.set(job.deviceId, q.filter((id) => id !== job.id));
  if (!wasQueued) {
    const deviceSSE = g.__nexus_device_sse as Map<string, SSESendFn> | undefined;
    deviceSSE?.get(job.deviceId)?.('job_cancel', { id: job.id });
  }
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clip(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

/** Validate + normalise a result item reported by a device. */
export function sanitizeResult(raw: Record<string, unknown>): JobItemResult {
  return {
    id: clip(raw.id, 100),
    output: clip(raw.output, 20000),
    error: raw.error ? clip(raw.error, 500) : undefined,
    passed: typeof raw.passed === 'boolean' ? raw.passed : undefined,
    tokensPerSec: num(raw.tokensPerSec),
    promptTokens: num(raw.promptTokens),
    completionTokens: num(raw.completionTokens),
    latencyMs: num(raw.latencyMs),
    timeToFirstTokenMs: raw.timeToFirstTokenMs === undefined ? undefined : num(raw.timeToFirstTokenMs),
    promptMs: raw.promptMs === undefined ? undefined : num(raw.promptMs),
    generationMs: raw.generationMs === undefined ? undefined : num(raw.generationMs),
    engine: typeof raw.engine === 'string' ? clip(raw.engine, 200) : undefined,
    backend: typeof raw.backend === 'string' ? clip(raw.backend, 20) : undefined,
    engineRssMb: raw.engineRssMb === undefined ? undefined : num(raw.engineRssMb),
    cpuUsage: num(raw.cpuUsage),
    memoryUsage: num(raw.memoryUsage),
    temperature: num(raw.temperature),
    gpuTemp: raw.gpuTemp === undefined ? undefined : num(raw.gpuTemp),
    powerDraw: raw.powerDraw === undefined ? undefined : num(raw.powerDraw),
    finishedAt: Date.now(),
  };
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

export function summarize(job: DeviceJob): JobSummary {
  const ok = job.results.filter((r) => !r.error);
  const tps = ok.map((r) => r.tokensPerSec).filter((x) => x > 0);
  const lat = ok.map((r) => r.latencyMs).sort((a, b) => a - b);
  const checked = job.results.filter((r) => r.passed !== undefined);
  let throttleRatio: number | undefined;
  if (tps.length >= 6) {
    const third = Math.floor(tps.length / 3);
    const avg = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
    const first = avg(tps.slice(0, third));
    const last = avg(tps.slice(-third));
    if (first > 0) throttleRatio = Number((last / first).toFixed(3));
  }
  return {
    completed: job.results.length,
    total: job.items.length,
    passed: checked.length ? checked.filter((r) => r.passed).length : undefined,
    failed: checked.length ? checked.filter((r) => !r.passed).length : undefined,
    avgTokensPerSec: tps.length ? Number((tps.reduce((s, x) => s + x, 0) / tps.length).toFixed(2)) : 0,
    minTokensPerSec: tps.length ? Math.min(...tps) : 0,
    p50LatencyMs: percentile(lat, 50),
    p95LatencyMs: percentile(lat, 95),
    maxTemperature: Math.max(0, ...job.results.map((r) => Math.max(r.temperature, r.gpuTemp ?? 0))),
    avgCpuUsage: job.results.length
      ? Number((job.results.reduce((s, r) => s + r.cpuUsage, 0) / job.results.length).toFixed(1))
      : 0,
    throttleRatio,
  };
}
