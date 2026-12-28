import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { findRelease, releasesDir } from '@/lib/releases';

export const dynamic = 'force-dynamic';

function headers(name: string, size: number, sha256: string) {
  return {
    'Content-Type': name.endsWith('.apk') ? 'application/vnd.android.package-archive' : 'application/octet-stream',
    'Content-Length': String(size),
    'Content-Disposition': `attachment; filename="${name}"`,
    'X-Content-SHA256': sha256,
    'Cache-Control': 'no-cache',
  };
}

/** Download a locally built client app (only manifest-listed files). */
export async function GET(_req: NextRequest, { params }: { params: { file: string } }) {
  const entry = findRelease(params.file);
  if (!entry) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const full = path.join(releasesDir(), entry.file);
  const size = fs.statSync(full).size;
  const body = Readable.toWeb(fs.createReadStream(full)) as unknown as ReadableStream;
  return new Response(body, { headers: headers(entry.file, size, entry.sha256) });
}

export async function HEAD(_req: NextRequest, { params }: { params: { file: string } }) {
  const entry = findRelease(params.file);
  if (!entry) return new Response(null, { status: 404 });
  return new Response(null, { headers: headers(entry.file, fs.statSync(path.join(releasesDir(), entry.file)).size, entry.sha256) });
}
