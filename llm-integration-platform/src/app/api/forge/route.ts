import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { busyJob, listApps, listSpecs, startBuild, jobStatus, SAFE_ID, STUDENTS } from '@/lib/forge';

export const dynamic = 'force-dynamic';

/** GET — finished apps and the app specs that can be built; GET ?job=<id> — progress of a build. */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const job = new URL(req.url).searchParams.get('job');
  if (job) { const s = jobStatus(job); return s ? NextResponse.json(s) : NextResponse.json({ error: 'Not found' }, { status: 404 }); }
  return NextResponse.json({ apps: listApps(), specs: listSpecs(), students: Object.keys(STUDENTS) });
}

/** POST { app, student } — start building an app (admin only: it uses the server GPU for several minutes). */
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (user.role !== 'admin') return NextResponse.json({ error: 'Admins only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const { app, student = 'smollm2-135m' } = body as { app?: string; student?: string };
  if (!app || !SAFE_ID.test(app) || !listSpecs().some(s => s.id === app)) return NextResponse.json({ error: 'Unknown app' }, { status: 400 });
  if (!STUDENTS[student]) return NextResponse.json({ error: 'Unknown student model' }, { status: 400 });
  if (busyJob()) return NextResponse.json({ error: 'Another job is running' }, { status: 409 });
  return NextResponse.json({ job: startBuild(app, student).id });
}
