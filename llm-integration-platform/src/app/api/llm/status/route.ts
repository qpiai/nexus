import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { getLLMStatus, probeEndpoint, resolveChain } from '@/lib/engines/llm';

export const dynamic = 'force-dynamic';

/**
 * GET /api/llm/status            → the provider fallback chain and each provider's health (any signed-in user).
 * GET /api/llm/status?probe=1    → additionally sends a tiny test prompt to every provider (admin only;
 *                                   uses a few tokens of each provider's quota).
 * API keys are never returned.
 */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let chain;
  try {
    chain = getLLMStatus();
  } catch (e) {
    return NextResponse.json({ configured: false, error: e instanceof Error ? e.message : String(e) }, { status: 200 });
  }

  const probe = new URL(req.url).searchParams.get('probe');
  if (!probe) return NextResponse.json({ configured: true, chain });

  if (user.role !== 'admin') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const endpoints = resolveChain();
  const results = await Promise.all(
    endpoints.map(async (ep) => ({ id: ep.id, ...(await probeEndpoint(ep)) })),
  );
  return NextResponse.json({ configured: true, chain: getLLMStatus(), probe: results });
}
