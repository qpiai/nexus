import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { listGatewayModels, resolveGatewayModel } from '@/lib/model-gateway';
import { readGatewaySettings, setModelEnabled } from '@/lib/gateway-settings';
import { sharedDevices, modelIdFor } from '@/lib/device-relay';
import { getOwnedDevice } from '@/lib/device-registry';
import { load, unload, stateOf, availableRamBytes, POOL } from '@/lib/llama-pool';

export const dynamic = 'force-dynamic';

async function admin(req: NextRequest) {
  const u = await getUserFromRequest(req);
  if (!u || u.type === 'device') return { err: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  if (u.role !== 'admin') return { err: NextResponse.json({ error: 'Only admins can switch models' }, { status: 403 }) };
  return { u };
}

/** Every model the server could serve, with its API state: exposed on/off, and running / loading / stopped. */
export async function GET(req: NextRequest) {
  const a = await admin(req); if (a.err) return a.err;
  const { enabled, autoLoad } = readGatewaySettings();
  const avail = availableRamBytes();
  const models = listGatewayModels(a.u!.userId).map((m) => ({
    id: m.id, sizeMB: Math.round(m.sizeBytes / 1048576), exposed: enabled.includes(m.id), ...stateOf(m.id),
    fitsNow: m.sizeBytes * 1.3 + 0.3e9 <= avail * POOL.memShare,
  }));
  const devices = sharedDevices().flatMap((d) => { const dev = getOwnedDevice(d.deviceId, a.u!.userId); return dev ? [{ id: modelIdFor(d.model, d.deviceId), name: dev.name, model: d.model, platform: dev.platform ?? '' }] : []; });
  return NextResponse.json({ models, devices, autoLoad, freeRamGB: Math.round(avail / 1e8) / 10, limits: { maxModels: POOL.maxModels, idleMinutes: POOL.idleMs / 60000, ctx: POOL.ctx } });
}

/** POST { model, action: expose | hide | load | unload } or { autoLoad: boolean }. */
export async function POST(req: NextRequest) {
  const a = await admin(req); if (a.err) return a.err;
  const b = await req.json().catch(() => ({}));
  if (typeof b.autoLoad === 'boolean') {
    const { enabled } = readGatewaySettings();
    (await import('@/lib/gateway-settings')).writeGatewaySettings({ enabled, autoLoad: b.autoLoad });
    return NextResponse.json({ ok: true });
  }
  const m = resolveGatewayModel(String(b.model ?? ''), a.u!.userId);
  if (!m) return NextResponse.json({ error: 'Model not found' }, { status: 404 });
  try {
    if (b.action === 'expose') setModelEnabled(m.id, true);
    else if (b.action === 'hide') { setModelEnabled(m.id, false); try { unload(m.id); } catch { /* busy: stays loaded until idle */ } }
    else if (b.action === 'load') { setModelEnabled(m.id, true); await load(m.id, m.path); }
    else if (b.action === 'unload') unload(m.id, b.force === true);
    else return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (e) {
    const err = e as Error & { status?: number };
    return NextResponse.json({ error: err.message }, { status: err.status ?? 500 });
  }
  return NextResponse.json({ ok: true, ...stateOf(m.id) });
}
