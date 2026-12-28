import { NextRequest, NextResponse } from 'next/server';
import { authenticateKey, apiError, corsPreflight } from '@/lib/gateway-auth';
import { CORS_HEADERS } from '@/lib/gateway-normalize';
import { listVisibleModels } from '@/lib/gateway-catalog';

export const dynamic = 'force-dynamic';
export function OPTIONS() { return corsPreflight(); }

/** GET /v1/models/{id} (ids may contain "/" or "@"). */
export async function GET(req: NextRequest, { params }: { params: { id: string[] } }) {
  const a = authenticateKey(req, 'chat');
  if ('error' in a) return a.error;
  const id = params.id.map(decodeURIComponent).join('/');
  const m = listVisibleModels(a.key).find((x) => x.id === id);
  return m ? NextResponse.json(m, { headers: CORS_HEADERS }) : apiError(404, `The model "${id}" does not exist or is not available to this key`, 'invalid_request_error', 'model_not_found');
}
