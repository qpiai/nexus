import { NextRequest, NextResponse } from 'next/server';
import { authenticateKey, corsPreflight } from '@/lib/gateway-auth';
import { CORS_HEADERS } from '@/lib/gateway-normalize';
import { listVisibleModels } from '@/lib/gateway-catalog';

export const dynamic = 'force-dynamic';
export function OPTIONS() { return corsPreflight(); }

/** OpenAI-compatible model list: what this key may call right now. */
export async function GET(req: NextRequest) {
  const a = authenticateKey(req, 'chat');
  if ('error' in a) return a.error;
  return NextResponse.json({ object: 'list', data: listVisibleModels(a.key) }, { headers: CORS_HEADERS });
}
