import { NextRequest } from 'next/server';
import { apiError, corsPreflight } from '@/lib/gateway-auth';

export const dynamic = 'force-dynamic';
export function OPTIONS() { return corsPreflight(); }

const SOON: Record<string, string> = {
  embeddings: 'Embeddings are not available yet on this Nexus server.',
  responses: 'The Responses API is not available; use /v1/chat/completions (for OpenClaw set api: "openai-completions").',
  'audio': 'Audio endpoints are not available on Nexus.',
  'images': 'Image generation is not available on Nexus.',
};

/** Any other /v1 path: a clear OpenAI-style error instead of an HTML page. */
function notFound(req: NextRequest, { params }: { params: { path: string[] } }) {
  const p = params.path.join('/');
  const hint = SOON[params.path[0]];
  return apiError(hint ? 501 : 404, hint ?? `Unknown endpoint /v1/${p}. Supported: GET /v1/models, POST /v1/chat/completions, POST /v1/completions.`, 'invalid_request_error', hint ? 'not_supported' : 'unknown_url');
}
export const GET = notFound; export const POST = notFound; export const PUT = notFound; export const DELETE = notFound;
