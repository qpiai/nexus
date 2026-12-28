import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/llm/admin-auth';
import { endpointsForProvider, PROVIDER_NAME_RE } from '@/lib/llm/registry';
import { probeEndpoint } from '@/lib/engines/llm';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** POST { name } — send a tiny prompt to each model of one provider (uses a few tokens). */
export async function POST(req: NextRequest) {
  if (!(await requireAdmin(req))) return NextResponse.json({ error: 'Admin only' }, { status: 403 });
  let name = '';
  try { name = String((await req.json()).name ?? ''); } catch { /* fallthrough */ }
  if (!PROVIDER_NAME_RE.test(name)) return NextResponse.json({ error: 'Invalid provider name' }, { status: 400 });
  const { endpoints, problem } = endpointsForProvider(name);
  if (problem) return NextResponse.json({ name, results: [], problem });
  const results = await Promise.all(endpoints.map(async ep => ({ model: ep.model, ...(await probeEndpoint(ep)) })));
  return NextResponse.json({ name, results });
}
