import { NextResponse } from 'next/server';
import { readReleases } from '@/lib/releases';

export const dynamic = 'force-dynamic';

/** Client apps built on this server (served at /releases/<file>). */
export async function GET() {
  return NextResponse.json({ entries: readReleases().map(e => ({ ...e, url: `/releases/${e.file}` })) });
}
