import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/llm/admin-auth';
import { listRemoteModels, PROVIDER_NAME_RE } from '@/lib/llm/registry';

export const dynamic = 'force-dynamic';

/** GET ?name= — models the provider currently offers (live from its API). */
export async function GET(req: NextRequest) {
  if (!(await requireAdmin(req))) return NextResponse.json({ error: 'Admin only' }, { status: 403 });
  const name = new URL(req.url).searchParams.get('name') ?? '';
  if (!PROVIDER_NAME_RE.test(name)) return NextResponse.json({ error: 'Invalid provider name' }, { status: 400 });
  try {
    return NextResponse.json({ name, models: await listRemoteModels(name) });
  } catch (e) {
    return NextResponse.json({ name, models: [], error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
