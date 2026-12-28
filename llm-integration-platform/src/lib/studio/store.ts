/**
 * Studio projects on disk: research/forge/projects/<id>/
 *   project.json        title, description, current version, deployed version, roles
 *   versions/vN.json    one design per version, with the note that explains it
 *   chat.jsonl          the conversation with the designer
 *   tests.json          example inputs with the answers they must give
 */
import fs from 'fs';
import path from 'path';
import { FORGE_DIR } from '../forge';
import type { Spec } from './spec';

export const PROJECTS = path.join(FORGE_DIR, 'projects');
export const SAFE_PROJECT = /^p_[a-z0-9]{4,14}$/;

export interface Project {
  id: string; title: string; description: string; createdAt: number; updatedAt: number; owner: string;
  current: number; deployed: { version: number; app: string; at: number } | null;
  finalized: { version: number; app: string; build: string; at: number; ok: boolean | null } | null;
}
export interface Version { n: number; spec: Spec; note: string; by: 'designer' | 'user' | 'restore'; parent: number | null; at: number; model?: string }
export interface TestCase { id: string; input: string; expected: Record<string, unknown>; source: 'designer' | 'user' | 'wrong' }
export interface ChatMsg { role: 'user' | 'designer'; text: string; at: number; version?: number; changes?: { kind: string; what: string }[]; model?: string }

const dir = (id: string) => path.join(PROJECTS, id);
const readJson = <T>(p: string, fallback: T): T => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) as T; } catch { return fallback; } };
const writeJson = (p: string, v: unknown) => { fs.mkdirSync(path.dirname(p), { recursive: true }); const t = p + '.tmp'; fs.writeFileSync(t, JSON.stringify(v, null, 1)); fs.renameSync(t, p); };

export function newProjectId(): string { return 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }

export function getProject(id: string): Project | null {
  if (!SAFE_PROJECT.test(id)) return null;
  return readJson<Project | null>(path.join(dir(id), 'project.json'), null);
}
export function saveProject(p: Project) { p.updatedAt = Date.now(); writeJson(path.join(dir(p.id), 'project.json'), p); }

export function listProjects(): Project[] {
  if (!fs.existsSync(PROJECTS)) return [];
  return fs.readdirSync(PROJECTS).filter(d => SAFE_PROJECT.test(d)).map(getProject).filter(Boolean).sort((a, b) => b!.updatedAt - a!.updatedAt) as Project[];
}

export function getVersion(id: string, n: number): Version | null { return readJson<Version | null>(path.join(dir(id), 'versions', `v${n}.json`), null); }
export function listVersions(id: string): Version[] {
  const d = path.join(dir(id), 'versions');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).map(f => /^v(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(n => getVersion(id, Number(n))!).filter(Boolean).sort((a, b) => a.n - b.n);
}
export function addVersion(p: Project, spec: Spec, note: string, by: Version['by'], model?: string): Version {
  const n = listVersions(p.id).length + 1;
  const v: Version = { n, spec, note, by, parent: p.current || null, at: Date.now(), ...(model ? { model } : {}) };
  writeJson(path.join(dir(p.id), 'versions', `v${n}.json`), v);
  p.current = n; p.title = spec.title; saveProject(p);
  return v;
}

export function getTests(id: string): TestCase[] { return readJson<TestCase[]>(path.join(dir(id), 'tests.json'), []); }
export function saveTests(id: string, t: TestCase[]) { writeJson(path.join(dir(id), 'tests.json'), t); }

export function getChat(id: string): ChatMsg[] {
  try { return fs.readFileSync(path.join(dir(id), 'chat.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}
export function appendChat(id: string, m: ChatMsg) {
  fs.mkdirSync(dir(id), { recursive: true }); fs.appendFileSync(path.join(dir(id), 'chat.jsonl'), JSON.stringify(m) + '\n');
}

/** Test results are stored per version so Restore shows each version's own pass rate. */
export interface TestRun { version: number; at: number; model: string; results: { id: string; ok: boolean; got: unknown; mismatches: string[] }[]; passed: number; total: number }
export function getRuns(id: string): Record<string, TestRun> { return readJson<Record<string, TestRun>>(path.join(dir(id), 'runs.json'), {}); }
export function saveRun(id: string, run: TestRun) { const r = getRuns(id); r[String(run.version)] = run; writeJson(path.join(dir(id), 'runs.json'), r); }

export interface CompareResult { version: number; agree: number; total: number; differs: { input: string; large: unknown; small: unknown }[]; smallPass: number }
export function getCompare(id: string): CompareResult | null { return readJson<CompareResult | null>(path.join(dir(id), 'compare.json'), null); }
export function saveCompare(id: string, c: CompareResult) { writeJson(path.join(dir(id), 'compare.json'), c); }
