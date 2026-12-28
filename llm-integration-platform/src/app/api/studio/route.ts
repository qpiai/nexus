import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import {
  cancelBuild, listApps, listDrafts, readDraft, saveDraft, promoteDraft, startDraft, startBuild, runApp, jobStatus, busyJob,
  SAFE_ID, SAFE_DRAFT, STUDENTS,
} from '@/lib/forge';

export const dynamic = 'force-dynamic';
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** GET — apps, recent drafts and whether a job is running. ?job=<id> gives job progress, ?draft=<id> one draft. */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return bad('Unauthorized', 401);
  const q = new URL(req.url).searchParams;
  if (q.get('job')) { const s = jobStatus(q.get('job')!); return s ? NextResponse.json(s) : bad('Not found', 404); }
  if (q.get('draft')) {
    const id = q.get('draft')!; const d = SAFE_DRAFT.test(id) ? readDraft(id) : null;
    return d ? NextResponse.json({ id, ...d }) : bad('Not found', 404);
  }
  const busy = busyJob();
  return NextResponse.json({ apps: listApps(), drafts: listDrafts(), students: Object.keys(STUDENTS), busy: busy ? { id: busy.id, kind: busy.kind, app: busy.app } : null, admin: user.role === 'admin' });
}

/**
 * POST { action }:
 *   draft  { description }          the teacher drafts a spec (admin)
 *   save   { draft, spec }          save an edited spec and check it (admin)
 *   build  { draft, student }       turn a saved draft into an app (admin)
 *   rebuild{ app, student }         build an existing Studio app again (admin)
 *   try    { app, text }            run a finished app on one input
 */
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return bad('Unauthorized', 401);
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = b.action;

  if (action === 'try') {
    const app = String(b.app || ''), text = String(b.text || '').trim();
    if (!SAFE_ID.test(app) || !listApps().some(a => a.id === app)) return bad('Unknown app');
    if (!text || text.length > 2000) return bad('Enter some text (up to 2000 characters)');
    try { return NextResponse.json(await runApp(app, text)); } catch (e) { return bad((e as Error).message, 502); }
  }

  if (user.role !== 'admin') return bad('Admins only: building uses the server GPU', 403);
  if (action === 'cancel') return NextResponse.json({ ok: cancelBuild(String(b.job || '')) });
  const busy = busyJob();
  if (action !== 'save' && busy) return bad(`Another job is running (${busy.kind} ${busy.app}). Wait for it to finish.`, 409);

  if (action === 'draft') {
    const description = String(b.description || '').trim();
    if (description.length < 20 || description.length > 3000) return bad('Describe the job in 20 to 3000 characters');
    return NextResponse.json({ job: startDraft(description).id });
  }
  if (action === 'save') {
    const id = String(b.draft || '');
    if (!SAFE_DRAFT.test(id) || !readDraft(id)) return bad('Draft not found');
    if (!b.spec || typeof b.spec !== 'object') return bad('Missing spec');
    const err = saveDraft(id, b.spec as Record<string, unknown>);
    return err ? bad(err) : NextResponse.json({ ok: true });
  }
  const student = String(b.student || 'smollm2-135m');
  if (!STUDENTS[student]) return bad('Unknown student model');
  if (action === 'build') {
    const id = String(b.draft || '');
    if (!SAFE_DRAFT.test(id)) return bad('Draft not found');
    const r = promoteDraft(id);
    if ('error' in r) return bad(r.error);
    return NextResponse.json({ job: startBuild(r.app, student).id, app: r.app });
  }
  if (action === 'rebuild') {
    const app = String(b.app || '');
    if (!SAFE_ID.test(app)) return bad('Unknown app');
    return NextResponse.json({ job: startBuild(app, student).id, app });
  }
  return bad('Unknown action');
}
