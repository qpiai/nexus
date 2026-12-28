/**
 * Managed llama-server processes for the API gateway. One process per model, started on first use on a
 * loopback port, reused for later requests, stopped after an idle period, and capped in number and memory
 * so API traffic can never push the host into swap.
 */
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { NEXUS_LLAMA_CPP_BUILD } from './runtime-profiles';
import { projectorFor } from './projectors';

interface Entry {
  id: string; file: string; port: number; proc: ChildProcess; lastUsed: number; active: number; stderr: string[];
  /** Vision projector the server was started with (null = text only). */
  mmproj: string | null;
}

const g = globalThis as Record<string, unknown>;
if (!g.__nexus_llama_pool) g.__nexus_llama_pool = { entries: new Map<string, Entry>(), starting: new Map<string, Promise<Entry>>(), reaper: null as NodeJS.Timeout | null };
const pool = g.__nexus_llama_pool as { entries: Map<string, Entry>; starting: Map<string, Promise<Entry>>; reaper: NodeJS.Timeout | null };

export const POOL = {
  maxModels: Number(process.env.GATEWAY_MAX_MODELS) || 2,
  idleMs: Number(process.env.GATEWAY_IDLE_MINUTES || 10) * 60_000,
  /** Context per request slot. Agent clients such as OpenClaw send large system prompts and tool lists. */
  ctx: Number(process.env.GATEWAY_CTX) || 16384,
  parallel: Number(process.env.GATEWAY_PARALLEL) || 2,
  threads: Number(process.env.GATEWAY_THREADS) || 8,
  startupMs: 180_000,
  /** Share of currently available RAM one model may claim (weights x1.3 + context). */
  memShare: 0.5,
};

export function llamaServerBinary(): string {
  const b = NEXUS_LLAMA_CPP_BUILD;
  return path.join(process.cwd(), 'runtime', 'llama-cpp', b, `llama-${b}`, 'llama-server');
}

export function availableRamBytes(): number {
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) * 1024;
  } catch { /* not linux */ }
  return os.freemem();
}

/** Throws a user-presentable error if loading this file now would be unsafe. */
export function assertFits(sizeBytes: number, avail = availableRamBytes()) {
  const need = sizeBytes * 1.3 + 0.3e9;
  if (need > avail * POOL.memShare) {
    throw Object.assign(new Error(`Not enough free memory to load this model (needs about ${(need / 1e9).toFixed(1)} GB, ${(avail * POOL.memShare / 1e9).toFixed(1)} GB allowed right now)`), { status: 503 });
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

function stop(e: Entry) {
  pool.entries.delete(e.id);
  try { e.proc.kill('SIGTERM'); } catch { /* gone */ }
  setTimeout(() => { try { e.proc.kill('SIGKILL'); } catch { /* gone */ } }, 5000).unref();
}

// Child model servers must not outlive the Nexus server (a restart would leave them holding RAM and ports).
if (!(globalThis as Record<string, unknown>).__nexus_pool_exit_hooked) {
  (globalThis as Record<string, unknown>).__nexus_pool_exit_hooked = true;
  const killAll = () => { for (const e of Array.from(pool.entries.values())) { try { e.proc.kill('SIGKILL'); } catch { /* gone */ } } };
  process.on('exit', killAll);
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => { killAll(); process.exit(0); });
}

function startReaper() {
  if (pool.reaper) return;
  pool.reaper = setInterval(() => {
    const now = Date.now();
    for (const e of Array.from(pool.entries.values())) if (e.active === 0 && now - e.lastUsed > POOL.idleMs) stop(e);
  }, 30_000);
  pool.reaper.unref();
}

async function waitHealthy(e: Entry): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < POOL.startupMs) {
    if (e.proc.exitCode !== null) throw new Error(`llama-server exited (${e.proc.exitCode}): ${e.stderr.slice(-3).join(' ').slice(-300)}`);
    try {
      const r = await fetch(`http://127.0.0.1:${e.port}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return;
    } catch { /* still loading */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('llama-server did not become ready in time');
}

async function start(id: string, file: string): Promise<Entry> {
  const size = fs.statSync(file).size;
  // Make room: stop the least recently used idle model when at the cap.
  while (pool.entries.size >= POOL.maxModels) {
    const idle = Array.from(pool.entries.values()).filter((x) => x.active === 0).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!idle) throw Object.assign(new Error('All model slots are busy; try again shortly'), { status: 503 });
    stop(idle);
  }
  const mmproj = projectorFor(file);
  assertFits(size + (mmproj ? fs.statSync(mmproj).size : 0));
  const port = await freePort();
  const bin = llamaServerBinary();
  const args = ['-m', file, '--host', '127.0.0.1', '--port', String(port), '-c', String(POOL.ctx * POOL.parallel), '-np', String(POOL.parallel), '-t', String(POOL.threads), '--jinja', '--alias', id];
  // A downloaded vision projector makes the same server accept images (OpenAI image_url content parts).
  if (mmproj) args.push('--mmproj', mmproj);
  const proc = spawn(bin, args, { env: { ...process.env, LD_LIBRARY_PATH: path.dirname(bin) }, stdio: ['ignore', 'ignore', 'pipe'] });
  const e: Entry = { id, file, port, proc, lastUsed: Date.now(), active: 0, stderr: [], mmproj };
  proc.stderr!.on('data', (c) => { e.stderr.push(String(c)); if (e.stderr.length > 50) e.stderr.shift(); });
  proc.on('exit', () => { if (pool.entries.get(id) === e) pool.entries.delete(id); });
  try { await waitHealthy(e); } catch (err) { stop(e); throw err; }
  pool.entries.set(id, e);
  startReaper();
  return e;
}

/** A running server for the model (starting it if needed). Call release() when the request ends. */
export async function acquire(id: string, file: string): Promise<{ port: number; release: () => void }> {
  let e = pool.entries.get(id);
  // A projector was added (or removed) since this server started: restart it when idle so vision works.
  if (e && e.proc.exitCode === null && e.active === 0 && e.mmproj !== projectorFor(file)) { stop(e); e = undefined; }
  if (!e || e.proc.exitCode !== null) {
    let p = pool.starting.get(id);
    if (!p) { p = start(id, file).finally(() => pool.starting.delete(id)); pool.starting.set(id, p); }
    e = await p;
  }
  e.active += 1; e.lastUsed = Date.now();
  const entry = e; let done = false;
  return { port: entry.port, release: () => { if (done) return; done = true; entry.active = Math.max(0, entry.active - 1); entry.lastUsed = Date.now(); } };
}

export function poolStatus() {
  return Array.from(pool.entries.values()).map((e) => ({ model: e.id, port: e.port, active: e.active, vision: !!e.mmproj, idleSeconds: Math.round((Date.now() - e.lastUsed) / 1000) }));
}

export function stopAll() { for (const e of Array.from(pool.entries.values())) stop(e); }

export type ModelState = 'running' | 'loading' | 'stopped';

export function stateOf(id: string): { state: ModelState; active: number; idleSeconds?: number } {
  const e = pool.entries.get(id);
  if (e && e.proc.exitCode === null) return { state: 'running', active: e.active, idleSeconds: Math.round((Date.now() - e.lastUsed) / 1000) };
  if (pool.starting.has(id)) return { state: 'loading', active: 0 };
  return { state: 'stopped', active: 0 };
}

/** Starts the model now (the Power button). Resolves when it is ready to answer. */
export async function load(id: string, file: string): Promise<void> {
  const { release } = await acquire(id, file);
  release();
}

/** Stops the model now. Refuses while a request is running unless forced. */
export function unload(id: string, force = false): boolean {
  const e = pool.entries.get(id);
  if (!e) return false;
  if (e.active > 0 && !force) throw Object.assign(new Error('The model is answering a request right now'), { status: 409 });
  stop(e);
  return true;
}
