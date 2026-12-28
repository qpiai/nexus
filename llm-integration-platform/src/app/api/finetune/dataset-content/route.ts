import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getUserFromRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

const MAX_BYTES = 25 * 1024 * 1024;

/** Read one of the caller's own saved datasets so it can be opened in the Dataset Studio. */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const requested = req.nextUrl.searchParams.get('path') || '';
  const dir = path.resolve(process.cwd(), 'output', user.userId, 'datasets');
  const full = path.resolve(requested);
  if (!full.startsWith(dir + path.sep) || !/\.jsonl?$/.test(full)) {
    return NextResponse.json({ error: 'That is not one of your datasets.' }, { status: 400 });
  }
  let stat: fs.Stats;
  try { stat = fs.statSync(full); } catch { return NextResponse.json({ error: 'Dataset not found.' }, { status: 404 }); }
  if (stat.size > MAX_BYTES) return NextResponse.json({ error: 'This dataset is too large to open here (over 25 MB).' }, { status: 413 });

  try {
    const text = fs.readFileSync(full, 'utf8');
    const rows: unknown[] = full.endsWith('.jsonl')
      ? text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
      : JSON.parse(text);
    if (!Array.isArray(rows)) throw new Error('not an array');
    const first = rows[0] as Record<string, unknown> | undefined;
    const format = first && (first.conversations || first.messages) ? 'sharegpt' : 'alpaca';
    // Chat-style rows saved with "messages"/"role"/"content" are shown in the studio's own shape.
    const samples = format === 'sharegpt'
      ? rows.map((r) => {
          const row = r as Record<string, unknown>;
          const turns = (row.conversations ?? row.messages) as Array<Record<string, unknown>>;
          return { conversations: turns.map((t) => ({ from: (t.from ?? (t.role === 'assistant' ? 'gpt' : 'human')) as string, value: String(t.value ?? t.content ?? '') })) };
        })
      : rows;
    return NextResponse.json({ name: path.basename(full).replace(/\.jsonl?$/, ''), format, samples });
  } catch {
    return NextResponse.json({ error: 'This file could not be read as a dataset.' }, { status: 422 });
  }
}
