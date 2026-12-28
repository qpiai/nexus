import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getUserFromRequest } from '@/lib/auth';
import { BUNDLES, SAFE_ID } from '@/lib/forge';

export const dynamic = 'force-dynamic';
const TYPES: Record<string, string> = { '.json': 'application/json', '.html': 'text/html; charset=utf-8', '.gguf': 'application/octet-stream' };

/** A file from a finished app: app.json, schema.json, index.html (the web client) or the model. */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string; file: string }> }) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id, file } = await ctx.params;
  if (!SAFE_ID.test(id) || !/^[A-Za-z0-9_.-]+$/.test(file) || file.includes('..')) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  const ext = path.extname(file);
  if (!TYPES[ext]) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const p = path.join(BUNDLES, id, file);
  if (!fs.existsSync(p)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const size = fs.statSync(p).size;
  const stream = fs.createReadStream(p);
  const body = new ReadableStream({
    start(c) { stream.on('data', d => c.enqueue(new Uint8Array(d as Buffer))); stream.on('end', () => c.close()); stream.on('error', e => c.error(e)); },
    cancel() { stream.destroy(); },
  });
  return new NextResponse(body, { headers: { 'Content-Type': TYPES[ext], 'Content-Length': String(size), ...(ext === '.html' ? { 'Content-Security-Policy': "sandbox allow-scripts allow-same-origin" } : {}) } });
}
