import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { scoutRecommend } from '@/lib/scout/scout';
import { normalizeTaskProfile } from '@/lib/task-profile';
import { isValidRepoId } from '@/lib/scout/config';
import { parseDevice } from '@/lib/scout/device';
import { getOwnedDevice } from '@/lib/device-registry';

export const dynamic = 'force-dynamic';
export const maxDuration = 90;

/** POST { device, task?, extraRepos?: string[] } → ranked, safety-gated options. */
export async function POST(req: NextRequest) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
  // A registered device (measured profile) or typed-in specs.
  const deviceId = body.deviceId ?? (body.device as Record<string, unknown> | undefined)?.deviceId;
  const registered = deviceId !== undefined ? getOwnedDevice(deviceId, user.userId) : null;
  if (deviceId !== undefined && !registered) return NextResponse.json({ error: 'Device not found' }, { status: 404 });
  if (registered && !registered.profile) {
    return NextResponse.json({ error: 'This device has not reported its hardware yet — update the Nexus app on it and reconnect' }, { status: 409 });
  }
  const device = registered
    ? { deviceName: registered.name, ramGB: registered.profile!.ramTotalGB, storageGB: 0, gpuInfo: '', deviceType: registered.profile!.formFactor }
    : parseDevice(body.device);
  if (!device) return NextResponse.json({ error: 'Invalid device: need ramGB (>0), deviceType, optional storageGB/gpuInfo/gpuVRAMGB' }, { status: 400 });
  const extraRepos = Array.isArray(body.extraRepos)
    ? (body.extraRepos as unknown[]).filter((r): r is string => typeof r === 'string' && isValidRepoId(r)).slice(0, 5)
    : [];
  const result = await scoutRecommend(device, normalizeTaskProfile(body.task), { extraRepos, deviceProfile: registered?.profile, deviceId: registered?.id });
  return NextResponse.json(result);
}
