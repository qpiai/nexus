import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getUserFromRequest } from '@/lib/auth';
import { resolveInside } from '@/lib/safe-path';
import { startProjectorDownload, getDownload } from '@/lib/scout/download';

export const dynamic = 'force-dynamic';

/**
 * POST { model } — download the vision projector for a GGUF model already on the server, so it can see images.
 * GET ?id=…     — progress of that download.
 */
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const model = String(body.model ?? '');
  if (!model.toLowerCase().endsWith('.gguf')) return NextResponse.json({ error: 'Only GGUF models need a vision add-on' }, { status: 400 });
  const root = path.resolve(process.cwd(), 'output');
  let file = resolveInside(path.join(root, user.userId), model);
  if (!file || !fs.existsSync(file)) file = resolveInside(root, model);
  if (!file || !fs.existsSync(file)) return NextResponse.json({ error: 'Model not found' }, { status: 404 });
  try {
    const job = await startProjectorDownload({ userId: user.userId, modelFile: file });
    return NextResponse.json({ job });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const job = getDownload(new URL(req.url).searchParams.get('id') ?? '');
  if (!job || job.userId !== user.userId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json({ job });
}
