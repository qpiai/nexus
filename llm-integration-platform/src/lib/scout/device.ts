import type { DeviceInput } from '../types';

const DEVICE_TYPES = new Set(['mobile', 'laptop', 'desktop', 'edge', 'server']);

/** Validate a device from untrusted input. */
export function parseDevice(raw: unknown): DeviceInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const ramGB = Number(d.ramGB);
  const storageGB = Number(d.storageGB ?? 0);
  if (!Number.isFinite(ramGB) || ramGB <= 0 || ramGB > 4096) return null;
  if (!Number.isFinite(storageGB) || storageGB < 0 || storageGB > 1e6) return null;
  if (typeof d.deviceType !== 'string' || !DEVICE_TYPES.has(d.deviceType)) return null;
  const vram = d.gpuVRAMGB === undefined ? undefined : Number(d.gpuVRAMGB);
  return {
    deviceName: typeof d.deviceName === 'string' ? d.deviceName.slice(0, 100) : 'device',
    ramGB,
    storageGB,
    gpuInfo: typeof d.gpuInfo === 'string' ? d.gpuInfo.slice(0, 100) : '',
    deviceType: d.deviceType as DeviceInput['deviceType'],
    ...(vram !== undefined && Number.isFinite(vram) && vram > 0 && vram <= 1024 ? { gpuVRAMGB: vram } : {}),
  };
}
