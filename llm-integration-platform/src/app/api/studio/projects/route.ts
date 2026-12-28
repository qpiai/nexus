import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { listApps, listSpecs } from '@/lib/forge';
import fs from 'fs';
import path from 'path';
import { FORGE_DIR, SAFE_ID } from '@/lib/forge';
import { createDesign, designerLabel } from '@/lib/studio/designer';
import { normalizeSpec, validateSpec } from '@/lib/studio/spec';
import { addVersion, appendChat, listProjects, listVersions, newProjectId, saveProject, saveTests, getRuns, type Project } from '@/lib/studio/store';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** GET — every project, newest first, with its pass rate and state. */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return bad('Unauthorized', 401);
  const projects = listProjects().map(p => {
    const run = getRuns(p.id)[String(p.current)];
    return { ...p, tests: run ? { passed: run.passed, total: run.total } : null };
  });
  return NextResponse.json({ projects, designer: designerLabel(), admin: user.role === 'admin', apps: listApps().map(a => ({ id: a.id, title: a.title })) });
}

/** POST { description } — the designer writes version 1 and its tests (admin only). */
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return bad('Unauthorized', 401);
  if (user.role !== 'admin') return bad('Only admins can create apps', 403);
  const b = (await req.json().catch(() => ({}))) as { description?: string; importApp?: string };
  if (b.importApp) return importApp(String(b.importApp), user.userId);
  const description = String(b.description || '').trim();
  if (description.length < 15 || description.length > 3000) return bad('Describe the job in 15 to 3000 characters');
  const taken = new Set<string>([...listApps().map(a => a.id), ...listSpecs().map(s => s.id), ...listProjects().flatMap(p => listVersions(p.id).map(v => v.spec.id))]);
  let d;
  try { d = await createDesign(description, taken); } catch (e) { return bad(`The designer model is not reachable: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown error'}`, 502); }
  if ('error' in d) return bad(`The designer could not make a usable design: ${d.error} Try describing the inputs and answers in more detail.`, 422);
  const now = Date.now();
  const p: Project = { id: newProjectId(), title: d.spec!.title, description, createdAt: now, updatedAt: now, owner: user.userId, current: 0, deployed: null, finalized: null };
  saveProject(p);
  const v = addVersion(p, { ...d.spec!, origin: 'studio' }, d.reply, 'designer', d.model);
  saveTests(p.id, d.tests.map((t, i) => ({ id: `t${i + 1}`, source: 'designer' as const, ...t })));
  appendChat(p.id, { role: 'user', text: description, at: now });
  appendChat(p.id, { role: 'designer', text: d.reply, at: now + 1, version: v.n, model: d.model });
  return NextResponse.json({ id: p.id, version: v.n, warnings: d.warnings });
}

/** Bring an app that was built before Studio v2 (a hand-written or earlier Studio spec with a finished bundle) into a project. */
function importApp(app: string, owner: string) {
  if (!SAFE_ID.test(app)) return bad('Unknown app');
  const existing = listProjects().find(p => p.finalized?.app === app || listVersions(p.id)[0]?.spec.id === app);
  if (existing) return NextResponse.json({ id: existing.id, version: existing.current, imported: false });
  const specPath = path.join(FORGE_DIR, 'apps', app + '.json');
  if (!fs.existsSync(specPath)) return bad('No design file for this app');
  const spec = normalizeSpec(JSON.parse(fs.readFileSync(specPath, 'utf8')));
  const err = validateSpec(spec); if (err) return bad(err);
  const now = Date.now();
  const p: Project = { id: newProjectId(), title: spec.title, description: spec.description, createdAt: now, updatedAt: now, owner, current: 0, deployed: null, finalized: null };
  saveProject(p);
  addVersion(p, { ...spec, origin: 'studio' }, 'Imported from the existing app.', 'designer');
  // tests: 20 of the app's held-out synthetic items the teacher agreed with, spread evenly
  const tf = path.join(FORGE_DIR, 'work', app, 'test.jsonl');
  if (fs.existsSync(tf)) {
    const rows = fs.readFileSync(tf, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter((r: { teacher_ok?: number }) => r.teacher_ok);
    const step = Math.max(1, Math.floor(rows.length / 20));
    saveTests(p.id, rows.filter((_: unknown, i: number) => i % step === 0).slice(0, 20).map((r: { text: string; gold: Record<string, unknown> }, i: number) => ({ id: `t${i + 1}`, input: r.text, expected: r.gold, source: 'designer' as const })));
  }
  const bundle = path.join(FORGE_DIR, '..', '..', 'nexus', 'llm-integration-platform', 'output', 'forge', app, 'app.json');
  if (fs.existsSync(bundle)) { p.finalized = { version: 1, app, build: 'imported', at: now, ok: true }; p.deployed = { version: 1, app, at: now }; saveProject(p); }
  fs.writeFileSync(specPath, JSON.stringify({ ...spec, origin: 'studio' }, null, 1));
  appendChat(p.id, { role: 'designer', text: 'Imported this app so you can test and change it here.', at: now, version: 1 });
  return NextResponse.json({ id: p.id, version: 1, imported: true });
}
