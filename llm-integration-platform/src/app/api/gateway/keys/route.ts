import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { createApiKey, listApiKeys, revokeApiKey, type KeyScope } from '@/lib/api-keys';

export const dynamic = 'force-dynamic';

/** Signed-in people (not device tokens) manage their own keys; admins see and revoke all. */
async function who(req: NextRequest) {
  const u = await getUserFromRequest(req);
  if (!u || u.type === 'device') return null;
  return u;
}

export async function GET(req: NextRequest) {
  const u = await who(req);
  if (!u) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  return NextResponse.json({ keys: listApiKeys(u.role === 'admin' ? undefined : u.userId) });
}

export async function POST(req: NextRequest) {
  const u = await who(req);
  if (!u) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const b = await req.json().catch(() => ({}));
  const scopes = (Array.isArray(b.scopes) ? b.scopes : ['chat']).filter((s: unknown): s is KeyScope => s === 'chat' || s === 'agents');
  if (!scopes.length) return NextResponse.json({ error: 'Pick at least one scope (chat or agents)' }, { status: 400 });
  const { secret, key } = createApiKey({ name: String(b.name || 'My key'), userId: u.userId, scopes, models: Array.isArray(b.models) ? b.models : [], rpm: Number(b.rpm) || undefined, maxConcurrent: Number(b.maxConcurrent) || undefined });
  // The secret is returned once and cannot be read again.
  return NextResponse.json({ secret, key }, { status: 201 });
}

export async function DELETE(req: NextRequest) {
  const u = await who(req);
  if (!u) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const id = new URL(req.url).searchParams.get('id') ?? '';
  return revokeApiKey(id, u.role === 'admin' ? undefined : u.userId) ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'Key not found' }, { status: 404 });
}
