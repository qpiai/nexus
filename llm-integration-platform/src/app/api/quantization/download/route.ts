import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { getUserFromRequest } from '@/lib/auth';
import { Readable } from 'stream';
import { projectorFor } from '@/lib/projectors';
import { parseRange } from '@/lib/http-range';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const file = req.nextUrl.searchParams.get('file');

  if (!file) {
    return NextResponse.json({ error: 'Missing file parameter' }, { status: 400 });
  }

  const user = await getUserFromRequest(req);
  const userId = user?.userId;

  // Security: only allow basename (no path traversal)
  const safeName = path.basename(file);
  const rootOutputDir = path.resolve(process.cwd(), 'output');

  // Check user-specific dir first, then fall back to root output dir.
  // This endpoint requires login (device tokens allowed); users
  // and device-token holders can download shared models.
  let outputDir = rootOutputDir;
  let filePath = '';

  if (userId) {
    const userOutputDir = path.resolve(process.cwd(), 'output', userId);
    filePath = path.join(userOutputDir, safeName);
    if (fs.existsSync(filePath)) {
      outputDir = userOutputDir;
    } else {
      filePath = path.join(rootOutputDir, safeName);
    }
  } else {
    filePath = path.join(rootOutputDir, safeName);
  }

  if (!fs.existsSync(filePath)) {
    return NextResponse.json({
      error: 'Model file not found',
      file: safeName,
      authenticated: !!user,
      hint: !user ? 'Login may be required to access this model' : `Model not found in user output directory`,
    }, { status: 404 });
  }

  const stat = fs.statSync(filePath);

  // If it's a directory (AWQ output), create a tar.gz stream
  if (stat.isDirectory()) {
    const tarStream = new ReadableStream({
      start(controller) {
        const tar = spawn('tar', ['czf', '-', '-C', outputDir, safeName]);

        tar.stdout.on('data', (chunk: Buffer) => {
          controller.enqueue(new Uint8Array(chunk));
        });

        tar.stderr.on('data', () => {
          // ignore tar warnings
        });

        tar.on('close', (code) => {
          if (code !== 0) {
            controller.error(new Error(`tar exited with code ${code}`));
          } else {
            controller.close();
          }
        });

        tar.on('error', (err) => {
          controller.error(err);
        });
      },
    });

    return new Response(tarStream, {
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${safeName}.tar.gz"`,
      },
    });
  }

  // Regular file (GGUF output). ?projector=1 serves the model's vision add-on instead.
  if (req.nextUrl.searchParams.get('projector') === '1') {
    const proj = projectorFor(filePath);
    if (!proj) return NextResponse.json({ error: 'This model has no vision add-on on the server' }, { status: 404 });
    filePath = proj;
  }
  const st = fs.statSync(filePath);
  // ETag changes when the file changes, so a phone resuming a download never stitches two different files.
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const base = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${path.basename(filePath)}"`,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Cache-Control': 'no-cache',
  };
  // Resumable downloads: phones continue where they stopped after the screen locks or the app is closed.
  const ifRange = req.headers.get('if-range');
  const range = (!ifRange || ifRange === etag) ? parseRange(req.headers.get('range'), st.size) : null;
  if (req.headers.get('range') && !range && (!ifRange || ifRange === etag)) {
    return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${st.size}` } });
  }
  const startByte = range?.start ?? 0;
  const endByte = range?.end ?? st.size - 1;
  const nodeStream = fs.createReadStream(filePath, { start: startByte, end: endByte, highWaterMark: 1 << 20 });
  req.signal.addEventListener('abort', () => nodeStream.destroy(), { once: true });
  const body = Readable.toWeb(nodeStream) as unknown as ReadableStream;
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      ...base,
      'Content-Length': String(endByte - startByte + 1),
      ...(range ? { 'Content-Range': `bytes ${startByte}-${endByte}/${st.size}` } : {}),
    },
  });
}
