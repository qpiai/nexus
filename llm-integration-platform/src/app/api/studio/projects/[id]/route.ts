import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { reviseDesign, preview, runTests, compareAnswer } from '@/lib/studio/designer';
import { cancelBuild, busyJob, jobStatus, startFinalize, writeSpec, runApp, listApps, buildRoles, BUNDLES } from '@/lib/forge';
import fs from 'fs';
import path from 'path';
import { lintSpec, validateSpec, diffSpecs, normalizeSpec, type Spec } from '@/lib/studio/spec';
import {
  getProject, getVersion, getCompare, saveCompare, listVersions, addVersion, getTests, saveTests, getChat, appendChat, getRuns, saveRun, saveProject,
  type TestCase,
} from '@/lib/studio/store';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** A finalize job that finished (or died with the server) updates the project the next time it is read. */
function settle(id: string) {
  const p = getProject(id)!; const f = p.finalized;
  if (!f || f.ok !== null) return;
  const st = jobStatus(f.build);
  if (st?.done) { f.ok = !!st.ok; saveProject(p); return; }
  if (!st) { // the server restarted while building: finished if a bundle newer than the build exists
    const m = path.join(BUNDLES, f.app, 'app.json');
    f.ok = fs.existsSync(m) && fs.statSync(m).mtimeMs > f.at; saveProject(p);
  }
}

function view(id: string) {
  settle(id);
  const p = getProject(id)!;
  const versions = listVersions(id);
  const cur = versions.find(v => v.n === p.current)!;
  const runs = getRuns(id);
  return {
    project: p, spec: cur.spec, warnings: lintSpec(cur.spec), tests: getTests(id), run: runs[String(p.current)] || null,
    versions: versions.map(v => ({ n: v.n, note: v.note, by: v.by, at: v.at, model: v.model, tests: runs[String(v.n)] ? { passed: runs[String(v.n)].passed, total: runs[String(v.n)].total } : null,
      changes: v.parent ? diffSpecs(versions.find(x => x.n === v.parent)?.spec || null, v.spec) : [] })),
    chat: getChat(id), compare: getCompare(id), budget: buildRoles(),
  };
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await getUserFromRequest(req);
  if (!user) return bad('Unauthorized', 401);
  const { id } = await ctx.params;
  if (!getProject(id)) return bad('Not found', 404);
  return NextResponse.json(view(id));
}

/**
 * POST { action }:
 *   chat     { message }                 ask for a change; the designer may make a new version and add tests
 *   preview  { text, version? }          answer as the app (large model) for one input
 *   tests    { op: add|edit|delete|run, ... }
 *   save     { spec }                    save an edit made by hand as a new version
 *   restore  { version }                 make an earlier version current (as a new version; nothing is lost)
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await getUserFromRequest(req);
  if (!user) return bad('Unauthorized', 401);
  const { id } = await ctx.params;
  const p = getProject(id);
  if (!p) return bad('Not found', 404);
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = String(b.action || '');
  const versionOf = (n?: number) => getVersion(id, n ?? p.current)!;
  if (action !== 'preview' && user.role !== 'admin') return bad('Only admins can change an app', 403);

  try {
    if (action === 'preview') {
      const text = String(b.text || '').trim();
      if (!text || text.length > 2000) return bad('Enter some text (up to 2000 characters)');
      const r = await preview(versionOf(typeof b.version === 'number' ? b.version : undefined).spec, text);
      return NextResponse.json(r);
    }

    if (action === 'chat') {
      const message = String(b.message || '').trim();
      if (!message || message.length > 2000) return bad('Write what you want changed (up to 2000 characters)');
      const cur = versionOf(); const tests = getTests(id); const run = getRuns(id)[String(p.current)];
      const failing = run ? run.results.filter(r => !r.ok).slice(0, 6).map(r => ({ input: tests.find(t => t.id === r.id)?.input || '', expected: tests.find(t => t.id === r.id)?.expected, got: r.got })) : [];
      appendChat(id, { role: 'user', text: message, at: Date.now() });
      const d = await reviseDesign(cur.spec, tests, getChat(id).slice(0, -1), message, failing);
      if ('error' in d) { const t = `I could not make that change: ${d.error}`; appendChat(id, { role: 'designer', text: t, at: Date.now() }); return NextResponse.json({ ...view(id), reply: t }); }
      let version: number | undefined;
      if (d.spec) { const v = addVersion(p, { ...d.spec, origin: 'studio' }, d.reply, 'designer', d.model); version = v.n; }
      if (d.tests.length) { const all = getTests(id); const base = all.length; saveTests(id, [...all, ...d.tests.map((t, i) => ({ id: `t${base + i + 1}`, source: 'designer' as const, ...t }))]); }
      appendChat(id, { role: 'designer', text: d.reply, at: Date.now(), version, changes: d.changes, model: d.model });
      return NextResponse.json({ ...view(id), reply: d.reply });
    }

    if (action === 'save') {
      const spec = normalizeSpec(b.spec as Spec); const err = validateSpec(spec);
      if (err) return bad(err);
      const cur = versionOf();
      if (spec.id !== cur.spec.id) return bad('The app id cannot change after it is created.');
      const v = addVersion(p, { ...spec, origin: 'studio' }, 'Edited by hand.', 'user');
      appendChat(id, { role: 'designer', text: 'Saved your edit.', at: Date.now(), version: v.n, changes: diffSpecs(cur.spec, spec) });
      return NextResponse.json(view(id));
    }

    if (action === 'restore') {
      const n = Number(b.version); const old = getVersion(id, n);
      if (!old) return bad('Version not found');
      const v = addVersion(p, old.spec, `Restored version ${n}.`, 'restore');
      appendChat(id, { role: 'designer', text: `Went back to version ${n} (saved as version ${v.n}).`, at: Date.now(), version: v.n });
      return NextResponse.json(view(id));
    }

    if (action === 'finalize') {
      const busy = busyJob(); if (busy) return bad(`Another job is running (${busy.kind} ${busy.app}). Wait for it to finish.`, 409);
      const run = getRuns(id)[String(p.current)];
      if (!run || run.passed / Math.max(1, run.total) < 0.8) return bad('Run the tests first; at least 80% must pass.');
      const v = versionOf(); const err = validateSpec(v.spec); if (err) return bad(err);
      const w = writeSpec(v.spec); if (w) return bad(w);
      const job = startFinalize(v.spec.id);
      p.finalized = { version: v.n, app: v.spec.id, build: job.id, at: Date.now(), ok: null }; saveProject(p);
      appendChat(id, { role: 'designer', text: `Started making version ${v.n} run on devices.`, at: Date.now(), version: v.n });
      return NextResponse.json({ job: job.id, ...view(id) });
    }

    if (action === 'cancel') {
      const f = p.finalized; if (!f || f.ok !== null) return bad('Nothing is being built.');
      cancelBuild(f.build); p.finalized = null; saveProject(p);
      appendChat(id, { role: 'designer', text: 'Stopped the build. The deployed version, if any, is unchanged.', at: Date.now() });
      return NextResponse.json(view(id));
    }

    if (action === 'compare') {
      const f = p.finalized; if (!f?.ok) return bad('Finalize first.');
      const v = getVersion(id, f.version)!; const tests = getTests(id);
      if (!listApps().some(a => a.id === f.app)) return bad('The small model is not available.');
      let large = getRuns(id)[String(f.version)];
      if (!large || large.total !== tests.length) { const r = await runTests(v.spec, tests); large = { version: f.version, at: Date.now(), model: r.model, results: r.results, passed: r.passed, total: r.total }; saveRun(id, large); }
      const differs: { input: string; large: unknown; small: unknown }[] = []; let agree = 0, smallPass = 0;
      for (const t of tests) {
        const lr = large.results.find(r => r.id === t.id);
        let small: Record<string, unknown> | null = null;
        try { small = (await runApp(f.app, t.input)).output as Record<string, unknown> | null; } catch { /* leave null */ }
        if (small && compareAnswer(v.spec, t.expected, small).length === 0) smallPass++;
        const same = !!small && !!lr && typeof lr.got === 'object' && lr.got !== null && compareAnswer(v.spec, lr.got as Record<string, unknown>, small).length === 0;
        if (same) agree++; else differs.push({ input: t.input, large: lr?.got ?? null, small });
      }
      saveCompare(id, { version: f.version, agree, total: tests.length, differs, smallPass });
      return NextResponse.json(view(id));
    }

    if (action === 'deploy') {
      const f = p.finalized; if (!f?.ok) return bad('Finalize first.');
      p.deployed = { version: f.version, app: f.app, at: Date.now() }; saveProject(p);
      appendChat(id, { role: 'designer', text: `Deployed version ${f.version}. The web app and the downloads now use it.`, at: Date.now(), version: f.version });
      return NextResponse.json(view(id));
    }

    if (action === 'tests') {
      const op = String(b.op || ''); let tests = getTests(id);
      if (op === 'add') {
        const input = String(b.input || '').trim(); const expected = b.expected as Record<string, unknown>;
        if (!input || !expected || typeof expected !== 'object') return bad('A test needs an input and the expected answer');
        const nextId = 't' + (Math.max(0, ...tests.map(t => Number(t.id.slice(1)) || 0)) + 1);
        tests = [...tests, { id: nextId, input, expected, source: b.source === 'wrong' ? 'wrong' : 'user' } as TestCase];
      } else if (op === 'edit') {
        tests = tests.map(t => t.id === b.testId ? { ...t, input: String(b.input ?? t.input), expected: (b.expected as Record<string, unknown>) ?? t.expected } : t);
      } else if (op === 'delete') {
        tests = tests.filter(t => t.id !== b.testId);
      } else if (op === 'run') {
        if (!tests.length) return bad('There are no tests yet');
        const cur = versionOf(); const r = await runTests(cur.spec, tests);
        saveRun(id, { version: p.current, at: Date.now(), model: r.model, results: r.results, passed: r.passed, total: r.total });
        saveProject({ ...p });
        return NextResponse.json(view(id));
      } else return bad('Unknown test operation');
      saveTests(id, tests);
      return NextResponse.json(view(id));
    }
  } catch (e) {
    return bad(e instanceof Error ? e.message.slice(0, 300) : 'Something went wrong', 502);
  }
  return bad('Unknown action');
}
