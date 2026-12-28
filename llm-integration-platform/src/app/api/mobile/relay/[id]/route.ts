import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { getOwnedDevice } from '@/lib/device-registry';
import { pushChunks } from '@/lib/device-relay';

export const dynamic = 'force-dynamic';

/** A device posts the text it produced: { chunks: string[], done?: boolean, error?: string, status?: number }. */
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const deviceId = user.deviceId ?? new URL(req.url).searchParams.get('deviceId');
  const dev = getOwnedDevice(deviceId, user.userId);
  if (!dev) return NextResponse.json({ error: 'Device not found' }, { status: 404 });
  const b = await req.json().catch(() => ({}));
  return NextResponse.json(pushChunks(params.id, dev.id, b));
}
