import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { startDownload, getDownload, listDownloads, cancelDownload } from '@/lib/scout/download';

export const dynamic = 'force-dynamic';

/**
 * POST { repo, file, withProjector? } — start downloading a ready-made GGUF (user approval = this call).
 * GET ?id=…  — one job;  GET — your recent jobs.  DELETE ?id=… — cancel.
 */
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (user.type === 'device') return NextResponse.json({ error: 'Device tokens cannot start downloads' }, { status: 403 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
  try {
    const job = await startDownload({
      userId: user.userId,
      repo: String(body.repo ?? ''),
      file: String(body.file ?? ''),
      withProjector: body.withProjector === true,
    });
    return NextResponse.json({ job });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const id = new URL(req.url).searchParams.get('id');
  if (id) {
    const job = getDownload(id);
    if (!job || job.userId !== user.userId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ job });
  }
  return NextResponse.json({ jobs: listDownloads(user.userId).slice(0, 20) });
}

export async function DELETE(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const id = new URL(req.url).searchParams.get('id');
  const job = id ? getDownload(id) : undefined;
  if (!job || job.userId !== user.userId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  cancelDownload(job.id);
  return NextResponse.json({ job });
}
