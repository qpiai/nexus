import type { DeviceProfile } from './device-profile';
import './device-store';

export interface RegisteredDeviceView {
  id: string;
  userId: string;
  name: string;
  platform?: string;
  status?: string;
  lastSeen?: number;
  profile?: DeviceProfile;
}

/** A registered device that belongs to `userId` (no admin override: profiles drive what runs on it). */
export function getOwnedDevice(deviceId: unknown, userId: string): RegisteredDeviceView | null {
  if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) return null;
  const reg = (globalThis as Record<string, unknown>).__nexus_devices as Map<string, RegisteredDeviceView> | undefined;
  const d = reg?.get(deviceId);
  return d && d.userId === userId ? d : null;
}
