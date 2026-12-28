import fs from 'fs';
import path from 'path';
import { spawn, spawnSync, ChildProcess } from 'child_process';

/** The Forge builds small task-specific apps on the server; its Python code lives in research/forge. */
export const FORGE_DIR = path.resolve(process.cwd(), '..', '..', 'research', 'forge');
export const BUNDLES = path.resolve(process.cwd(), 'output', 'forge');

export interface ForgeApp {
  id: string; title: string; description: string; kind: string; clients: string[];
  model: { file: string; quant: string; size_mb: number; student: string; sha256: string };
  eval?: { runs?: Record<string, { exact: number; exact_clean: number; latency_p50_ms: number; decode_tok_s: number | null }> } | null;
  built: string;
}

export function listApps(): ForgeApp[] {
  if (!fs.existsSync(BUNDLES)) return [];
  const out: ForgeApp[] = [];
  for (const d of fs.readdirSync(BUNDLES)) {
    const p = path.join(BUNDLES, d, 'app.json');
    try { out.push(JSON.parse(fs.readFileSync(p, 'utf8'))); } catch { /* not a finished bundle */ }
  }
  return out;
}

export interface BuildableSpec { id: string; title: string; description: string; kind: string }
export function listSpecs(): BuildableSpec[] {
  const dir = path.join(FORGE_DIR, 'apps');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
    try { const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); return { id: s.id, title: s.title, description: s.description, kind: s.kind }; } catch { return null; }
  }).filter(Boolean) as BuildableSpec[];
}

export const SAFE_ID = /^[a-z][a-z0-9_]{1,40}$/;
export const STUDENTS: Record<string, string> = {
  'smollm2-135m': 'HuggingFaceTB/SmolLM2-135M-Instruct',
  'qwen2.5-0.5b': 'Qwen/Qwen2.5-0.5B-Instruct',
};

export const DRAFTS = path.join(FORGE_DIR, 'drafts');

type Kind = 'draft' | 'build';
interface Job { id: string; kind: Kind; app: string; student: string; startedAt: number; log: string; done?: boolean; ok?: boolean; pid?: number; cancelled?: boolean }
const G = globalThis as unknown as { __studioJobs?: Map<string, Job>; __studioServers?: Map<string, Served> };
const jobs: Map<string, Job> = (G.__studioJobs ||= new Map());

/** The teacher and the student training share one GPU, so only one job runs at a time. */
export function busyJob(): Job | null {
  for (const j of Array.from(jobs.values())) if (!j.done) { if (j.pid && !alive(j.pid)) { j.done = true; continue; } return j; }
  // after a restart: any saved job whose process is still alive
  try {
    for (const f of fs.readdirSync(path.join(BUNDLES, '_jobs')).filter(f => f.endsWith('.json'))) {
      const j = restoreJob(f.slice(0, -5)); if (j && !j.done) return j;
    }
  } catch { /* no jobs yet */ }
  return null;
}

function launch(kind: Kind, id: string, app: string, student: string, cmd: string, args: string[], env: Record<string, string> = {}): Job {
  fs.mkdirSync(path.join(BUNDLES, '_jobs'), { recursive: true });
  const log = path.join(BUNDLES, '_jobs', id + '.log');
  const out = fs.openSync(log, 'a');
  const p = spawn('bash', [path.join(FORGE_DIR, cmd), ...args], { detached: true, stdio: ['ignore', out, out], env: { ...process.env, ...env } });
  const job: Job = { id, kind, app, student, startedAt: Date.now(), log, pid: p.pid };
  const persist = () => { try { fs.writeFileSync(log.replace(/\.log$/, '.json'), JSON.stringify(job)); } catch { /* disk full or read-only: the in-memory copy still works */ } };
  p.on('exit', code => { job.done = true; job.ok = code === 0 && !job.cancelled; persist(); });
  p.unref();
  jobs.set(id, job); persist();
  return job;
}

export function startBuild(app: string, student: string): Job {
  return launch('build', `${app}-${Date.now().toString(36)}`, app, student, 'pipeline.sh', [app, STUDENTS[student]]);
}

/** Roles for a build, from the keys configured in .env. The writer produces the volume; the checker (a different model) labels the held-out sets and the pilot. */
export function buildRoles(): { writer: string; checker: string } {
  const e = (k: string) => (process.env[k] || '').trim();
  const together: string[] = [], backup: string[] = [];
  if (e('GROQ_API_KEY')) { together.push('groq:openai/gpt-oss-120b'); backup.push('groq:openai/gpt-oss-20b'); }
  if (e('GEMINI_API_KEY') || e('GOOGLE_API_KEY')) together.push('gemini:gemini-3.5-flash-lite');
  // '+' = used together (their rate limits add up), ',' = fallback when those fail
  const checker = [together.join('+'), ...backup].filter(Boolean).join(',');
  return { writer: e('FORGE_WRITER') || 'local:Qwen/Qwen2.5-7B-Instruct', checker: e('FORGE_CHECKER') || checker };
}

/** Finalize: pilot, data, small model (and the larger one only if needed), bundle. Model size is chosen automatically. */
export function startFinalize(app: string): Job {
  const r = buildRoles();
  return launch('build', `${app}-${Date.now().toString(36)}`, app, 'auto', 'pipeline_auto.sh', [app], { FORGE_WRITER: r.writer, FORGE_CHECKER: r.checker });
}

/** Ask the teacher to draft a spec from a plain-language description. */
export function startDraft(description: string): Job {
  const id = 'draft-' + Date.now().toString(36);
  fs.mkdirSync(DRAFTS, { recursive: true });
  fs.writeFileSync(path.join(DRAFTS, id + '.txt'), description);
  return launch('draft', id, id, '', 'draft.sh', [path.join(DRAFTS, id + '.txt'), path.join(DRAFTS, id + '.json')]);
}

export const SAFE_DRAFT = /^draft-[a-z0-9]{4,12}$/;
export function readDraft(id: string): { description: string; spec: unknown } | null {
  try {
    return { description: fs.readFileSync(path.join(DRAFTS, id + '.txt'), 'utf8'), spec: JSON.parse(fs.readFileSync(path.join(DRAFTS, id + '.json'), 'utf8')) };
  } catch { return null; }
}

export function listDrafts(): { id: string; description: string; title: string; at: number }[] {
  if (!fs.existsSync(DRAFTS)) return [];
  return fs.readdirSync(DRAFTS).filter(f => f.endsWith('.json')).map(f => {
    const id = f.slice(0, -5); const d = readDraft(id);
    const spec = d?.spec as { title?: string } | undefined;
    return d && spec ? { id, description: d.description, title: spec.title || id, at: fs.statSync(path.join(DRAFTS, f)).mtimeMs } : null;
  }).filter(Boolean).sort((a, b) => b!.at - a!.at).slice(0, 12) as { id: string; description: string; title: string; at: number }[];
}

/** Save an edited spec; returns an error message, or null when it is valid. */
export function saveDraft(id: string, spec: Record<string, unknown>): string | null {
  if (typeof spec.id !== 'string' || !SAFE_ID.test(spec.id)) return 'The app id must be lowercase letters, digits and underscores, starting with a letter.';
  const file = path.join(DRAFTS, id + '.json');
  fs.writeFileSync(file, JSON.stringify({ ...spec, origin: 'studio' }, null, 1));
  const r = spawnSync('bash', [path.join(FORGE_DIR, 'check.sh'), file], { encoding: 'utf8', timeout: 30000 });
  const msg = (r.stdout || '').trim().split('\n').pop() || 'Check failed';
  return r.status === 0 ? null : msg;
}

/** Copy a draft into the buildable specs. Hand-written specs are never overwritten. */
export function promoteDraft(id: string): { app: string } | { error: string } {
  const d = readDraft(id);
  if (!d) return { error: 'Draft not found' };
  const spec = d.spec as { id: string; origin?: string };
  const target = path.join(FORGE_DIR, 'apps', spec.id + '.json');
  if (fs.existsSync(target)) {
    let origin = ''; try { origin = JSON.parse(fs.readFileSync(target, 'utf8')).origin; } catch { /* unreadable */ }
    if (origin !== 'studio') return { error: `"${spec.id}" is a built-in app. Pick a different app id.` };
  }
  fs.writeFileSync(target, JSON.stringify({ ...spec, origin: 'studio' }, null, 1));
  return { app: spec.id };
}

/** Copy a Studio design into the buildable specs. Hand-written (built-in) apps are never overwritten. */
export function writeSpec(spec: { id: string; origin?: string }): string | null {
  const target = path.join(FORGE_DIR, 'apps', spec.id + '.json');
  if (fs.existsSync(target)) {
    let origin = ''; try { origin = JSON.parse(fs.readFileSync(target, 'utf8')).origin; } catch { /* unreadable */ }
    if (origin !== 'studio') return `"${spec.id}" is a built-in app and cannot be replaced.`;
  }
  fs.writeFileSync(target, JSON.stringify({ ...spec, origin: 'studio' }, null, 1));
  return null;
}

function alive(pid?: number): boolean { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } }

/** A job saved to disk before the server restarted: still running if its process is, otherwise finished (ok when the log reached "STAGE done"). */
function restoreJob(id: string): Job | null {
  if (!/^[A-Za-z0-9_.-]{4,80}$/.test(id)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(BUNDLES, '_jobs', id + '.json'), 'utf8')) as Job;
    if (!j.done && !alive(j.pid)) { j.done = true; let log = ''; try { log = fs.readFileSync(j.log, 'utf8'); } catch { /* no log */ } j.ok = /^STAGE done/m.test(log); }
    jobs.set(id, j); return j;
  } catch { return null; }
}

/** Stop a running build (its whole process group). The previous bundle of the app stays in place. */
export function cancelBuild(id: string): boolean {
  const job = jobs.get(id) || restoreJob(id);
  if (!job || job.done || !job.pid) return false;
  job.cancelled = true;
  try { process.kill(-job.pid, 'SIGTERM'); } catch { try { process.kill(job.pid, 'SIGTERM'); } catch { return false; } }
  return true;
}

export function jobStatus(id: string) {
  const job = jobs.get(id) || restoreJob(id);
  if (!job) return null;
  let tail = '';
  try { tail = fs.readFileSync(job.log, 'utf8').split('\n').filter(l => /^(STAGE|\[|TEST|PILOT|DATA GATE|NOT ENOUGH|small model|Traceback|.*Error|.*rejected|could not)/.test(l)).slice(-12).join('\n'); } catch { /* no log yet */ }
  const stage = (tail.match(/^STAGE (\w+)/gm) || []).pop()?.slice(6) || 'starting';
  return { id, kind: job.kind, app: job.app, student: job.student, done: !!job.done, ok: job.ok ?? null, cancelled: !!job.cancelled, stage, tail, startedAt: job.startedAt };
}

/* ---- Try an app: a local llama-server per app, stopped after 15 idle minutes ---- */
interface Served { port: number; proc: ChildProcess; last: number; timer: NodeJS.Timeout }
const served: Map<string, Served> = (G.__studioServers ||= new Map());
const LLAMA = path.resolve(process.cwd(), 'runtime', 'llama-cpp', 'b11972', 'llama-b11972');

export async function ensureServer(app: string): Promise<Served> {
  const have = served.get(app);
  if (have && have.proc.exitCode === null) { have.last = Date.now(); return have; }
  const dir = path.join(BUNDLES, app);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'app.json'), 'utf8')) as ForgeApp;
  const used = new Set(Array.from(served.values()).map(s => s.port));
  let port = 8100; while (used.has(port)) port++;
  const proc = spawn(path.join(LLAMA, 'llama-server'), ['-m', path.join(dir, meta.model.file), '--port', String(port), '--host', '127.0.0.1', '-c', '4096', '-t', '4', '--no-webui', '--log-disable'],
    { env: { ...process.env, LD_LIBRARY_PATH: LLAMA }, stdio: 'ignore' });
  const s: Served = { port, proc, last: Date.now(), timer: setInterval(() => {
    if (Date.now() - s.last > 15 * 60_000 || proc.exitCode !== null) { clearInterval(s.timer); proc.kill(); served.delete(app); }
  }, 30_000) };
  proc.on('exit', () => { clearInterval(s.timer); if (served.get(app) === s) served.delete(app); });
  served.set(app, s);
  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) break;
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return s; } catch { /* still loading */ }
    await new Promise(r => setTimeout(r, 500));
  }
  proc.kill(); served.delete(app);
  throw new Error('The model server did not start');
}

export async function runApp(app: string, text: string) {
  const dir = path.join(BUNDLES, app);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'app.json'), 'utf8')) as { system: string };
  const schema = JSON.parse(fs.readFileSync(path.join(dir, 'schema.json'), 'utf8'));
  const s = await ensureServer(app);
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${s.port}/completion`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: `${meta.system}\n\nInput: ${text}\nOutput:\n`, n_predict: 200, temperature: 0, json_schema: schema }),
  });
  if (!r.ok) throw new Error('Model server error ' + r.status);
  const raw = ((await r.json()) as { content: string }).content;
  let output: unknown = null; try { output = JSON.parse(raw); } catch { /* leave null */ }
  return { raw, output, ms: Date.now() - t0 };
}
