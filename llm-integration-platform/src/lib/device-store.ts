/**
 * Persists the device registry (globalThis.__nexus_devices) so a server restart doesn't make every
 * connected device vanish. Import this module for its side effect before touching the registry:
 * it restores data/devices.json once per process. Restored devices start "offline" until they
 * reconnect. Writes are debounced and atomic (mode 600).
 */
import fs from 'fs';
import path from 'path';

const g = globalThis as Record<string, unknown>;
const SAVE_DELAY_MS = 15_000;
const MAX_DEVICES = 500;

function file(): string {
  return (process.env.DEVICES_PATH || '').trim() || path.join(process.cwd(), 'data', 'devices.json');
}

function restore(): Map<string, unknown> {
  const map = new Map<string, unknown>();
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    for (const d of (Array.isArray(raw?.devices) ? raw.devices : []).slice(0, MAX_DEVICES)) {
      if (d && typeof d.id === 'string' && typeof d.userId === 'string') map.set(d.id, { ...d, status: 'offline' });
    }
  } catch { /* first run or unreadable: start empty */ }
  return map;
}

if (!g.__nexus_devices) g.__nexus_devices = restore();

let timer: ReturnType<typeof setTimeout> | null = null;

export function saveDevicesNow(): void {
  timer = null;
  try {
    const devices = Array.from((g.__nexus_devices as Map<string, unknown>).values()).slice(0, MAX_DEVICES);
    const p = file();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), devices }), { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch (e) {
    console.error('[devices] could not save registry:', e instanceof Error ? e.message : e);
  }
}

/** Call after any change to a device record. */
export function markDevicesDirty(): void {
  if (!timer) {
    timer = setTimeout(saveDevicesNow, SAVE_DELAY_MS);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
  }
}
