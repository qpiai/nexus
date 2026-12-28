import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { getOwnedDevice } from '@/lib/device-registry';
import { deviceNext } from '@/lib/device-relay';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Long-poll for a device that shares its model: 200 { id, body } when a request arrives, 204 after the wait. */
export async function GET(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const q = new URL(req.url).searchParams;
  const dev = getOwnedDevice(q.get('deviceId'), user.userId);
  if (!dev || (user.deviceId && user.deviceId !== dev.id)) return NextResponse.json({ error: 'Device not found' }, { status: 404 });
  const model = (q.get('model') ?? '').replace(/\.gguf$/i, '').slice(0, 200);
  if (!model) return NextResponse.json({ error: 'model is required' }, { status: 400 });
  const wait = Math.max(1, Math.min(30, Number(q.get('wait')) || 25)) * 1000;
  const it = await deviceNext(dev.id, model, wait);
  return it ? NextResponse.json({ id: it.id, body: it.body }) : new NextResponse(null, { status: 204 });
}
