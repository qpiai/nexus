/**
 * Observed performance — what actually happened when a model ran (or was refused) on a device.
 * Phase 3 of docs/model-scout-plan.md: measurements replace estimates over time.
 *
 * Stored in data/observed-perf.json (newest MAX_OBSERVATIONS kept, mode 600). Keys:
 *   artifactKey  "<repo>::<file>" for Hugging Face builds, "file::<name>" for other server files
 *   deviceClass  coarse hardware bucket so similar devices can learn from each other
 */
import fs from 'fs';
import path from 'path';
import type { DeviceProfile } from '../device-profile';
import { primaryGpu } from '../device-profile';

export type Outcome = 'ok' | 'refused' | 'load_failed' | 'error';

export interface Observation {
  at: number;
  userId: string;
  deviceId: string;
  deviceClass: string;
  artifactKey: string;
  modelName?: string;
  quant?: string;
  outcome: Outcome;
  reason?: string;
  tps?: number;
  ttftMs?: number;
  p50LatencyMs?: number;
  peakTemp?: number;
  throttleRatio?: number;
  passRate?: number;
  ctx?: number;
  placement?: string;
  runtimeBuild?: string;
  jobId?: string;
}

export interface ObservedSummary {
  runs: number;
  okRuns: number;
  failures: number;
  lastOutcome: Outcome;
  lastReason?: string;
  lastAt: number;
  tpsMedian?: number;
  tpsLow?: number;
  ttftMedian?: number;
  peakTemp?: number;
  throttleRatioMin?: number;
  passRate?: number;
}

const MAX_OBSERVATIONS = 5000;

export function storePath(): string {
  return (process.env.OBSERVED_PERF_PATH || '').trim() || path.join(process.cwd(), 'data', 'observed-perf.json');
}

let cache: { path: string; mtimeMs: number; list: Observation[] } | null = null;

function load(): Observation[] {
  const p = storePath();
  let st: fs.Stats;
  try { st = fs.statSync(p); } catch { cache = { path: p, mtimeMs: 0, list: [] }; return cache.list; }
  if (cache && cache.path === p && cache.mtimeMs === st.mtimeMs) return cache.list;
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const list = Array.isArray(raw?.observations) ? (raw.observations as Observation[]) : [];
    cache = { path: p, mtimeMs: st.mtimeMs, list };
  } catch {
    cache = { path: p, mtimeMs: st.mtimeMs, list: [] };
  }
  return cache.list;
}

function save(list: Observation[]) {
  const p = storePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, observations: list }), { mode: 0o600 });
  fs.renameSync(tmp, p);
  cache = { path: p, mtimeMs: fs.statSync(p).mtimeMs, list };
}

const bucket = (v: number, edges: number[]) => edges.find(e => v <= e) ?? edges[edges.length - 1];

/** Coarse hardware class: OS · accelerator+memory · RAM · runtime build. */
export function deviceClass(p: DeviceProfile): string {
  const gpu = primaryGpu(p);
  const accel = p.unifiedMemory ? `unified${bucket(p.ramTotalGB, [8, 16, 24, 32, 64, 128, 512])}`
    : gpu?.vramGB ? `${gpu.vendor ?? 'gpu'}${bucket(gpu.vramGB, [4, 6, 8, 12, 16, 24, 48, 80, 1024])}`
    : 'cpu';
  return [p.os, accel, `ram${bucket(p.ramTotalGB, [4, 8, 12, 16, 24, 32, 48, 64, 128, 256, 8192])}`, p.runtime?.build ?? 'legacy'].join('|');
}

export function artifactKeyFor(repo: string | undefined, file: string | undefined, fallbackName: string): string {
  return repo && file ? `${repo}::${file}` : `file::${fallbackName}`;
}

/** Classify a failed job's error into an outcome. */
export function classifyFailure(error: string | undefined): Outcome {
  const e = error ?? '';
  if (/cannot load "|can be used safely|needs about .* GB|Not enough disk|not a valid GGUF/i.test(e)) return 'refused';
  if (/failed to load|did not become ready|llama-server (exited|binary)|Model failed to load|exited with code/i.test(e)) return 'load_failed';
  return 'error';
}

export function recordObservation(o: Observation): void {
  const list = [...load(), { ...o, reason: o.reason?.slice(0, 300) }];
  save(list.length > MAX_OBSERVATIONS ? list.slice(list.length - MAX_OBSERVATIONS) : list);
}

function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
}

function summarize(obs: Observation[]): ObservedSummary | undefined {
  if (!obs.length) return undefined;
  const sorted = [...obs].sort((a, b) => a.at - b.at);
  const last = sorted[sorted.length - 1];
  const ok = sorted.filter(o => o.outcome === 'ok');
  const tps = ok.map(o => o.tps).filter((x): x is number => typeof x === 'number' && x > 0);
  const pass = ok.map(o => o.passRate).filter((x): x is number => typeof x === 'number');
  return {
    runs: sorted.length,
    okRuns: ok.length,
    failures: sorted.length - ok.length,
    lastOutcome: last.outcome,
    lastReason: last.reason,
    lastAt: last.at,
    tpsMedian: median(tps),
    tpsLow: tps.length ? Math.min(...tps) : undefined,
    ttftMedian: median(ok.map(o => o.ttftMs).filter((x): x is number => typeof x === 'number')),
    peakTemp: Math.max(0, ...sorted.map(o => o.peakTemp ?? 0)) || undefined,
    throttleRatioMin: ok.some(o => o.throttleRatio !== undefined) ? Math.min(...ok.map(o => o.throttleRatio ?? 1)) : undefined,
    passRate: pass.length ? pass.reduce((s, x) => s + x, 0) / pass.length : undefined,
  };
}

/** What we know about an artifact on this exact device and on similar devices. */
export function lookupObserved(artifactKey: string, deviceId?: string, cls?: string): { device?: ObservedSummary; similar?: ObservedSummary } {
  const all = load().filter(o => o.artifactKey === artifactKey);
  return {
    device: deviceId ? summarize(all.filter(o => o.deviceId === deviceId)) : undefined,
    similar: cls ? summarize(all.filter(o => o.deviceClass === cls && o.deviceId !== deviceId)) : undefined,
  };
}

/** All observations for a user (for the UI). */
export function listObservations(userId: string, limit = 200): Observation[] {
  return load().filter(o => o.userId === userId).slice(-limit).reverse();
}
