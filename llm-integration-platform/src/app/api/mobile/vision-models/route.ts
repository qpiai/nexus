import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getUserFromRequest } from '@/lib/auth';
import { projectorFor } from '@/lib/projectors';
import { VISION_MODELS, fitVisionModels, visionModelById } from '@/lib/vision-models';
import { startDownload, getDownload } from '@/lib/scout/download';

export const dynamic = 'force-dynamic';

function onServer(file: string): boolean {
  const out = path.resolve(process.cwd(), 'output');
  return fs.existsSync(path.join(out, file)) && !!projectorFor(file, out);
}

/**
 * GET                — the vision models a phone can switch to (?freeRamMB= keeps only those that fit).
 * GET ?job=<id>      — progress of the server-side fetch started by POST.
 * POST { id }        — make sure the server has the model and its projector; the phone then downloads both.
 */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const q = new URL(req.url).searchParams;
  const jobId = q.get('job');
  if (jobId) {
    const job = getDownload(jobId);
    if (!job || job.userId !== user.userId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ job });
  }
  const free = q.get('freeRamMB') ? Number(q.get('freeRamMB')) : null;
  const fits = new Set(fitVisionModels(Number.isFinite(free as number) ? free : null).map(m => m.id));
  return NextResponse.json({
    models: VISION_MODELS.filter(m => fits.has(m.id)).map(m => ({ ...m, ready: onServer(m.file) })),
  });
}

export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const m = visionModelById(String(body.id ?? ''));
  if (!m) return NextResponse.json({ error: 'Unknown vision model' }, { status: 404 });
  if (onServer(m.file)) return NextResponse.json({ ready: true, file: m.file });
  try {
    const job = await startDownload({ userId: user.userId, repo: m.repo, file: m.file, withProjector: true });
    return NextResponse.json({ ready: false, file: m.file, job });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
