/** @jest-environment node */
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('device registry persistence', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-dev-'));
    process.env.DEVICES_PATH = path.join(dir, 'devices.json');
    delete (globalThis as Record<string, unknown>).__nexus_devices;
    jest.resetModules();
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); delete process.env.DEVICES_PATH; });

  it('saves devices (mode 600) and restores them as offline after a "restart"', async () => {
    const store = await import('@/lib/device-store');
    const reg = (globalThis as Record<string, unknown>).__nexus_devices as Map<string, Record<string, unknown>>;
    expect(reg.size).toBe(0);
    reg.set('d1', { id: 'd1', userId: 'u1', name: 'Windows laptop', status: 'online', profile: { ramTotalGB: 16 }, inferenceHistory: [{ tokensPerSec: 30 }] });
    store.saveDevicesNow();
    expect((fs.statSync(process.env.DEVICES_PATH!).mode & 0o777).toString(8)).toBe('600');

    // simulate a restart
    delete (globalThis as Record<string, unknown>).__nexus_devices;
    jest.resetModules();
    await import('@/lib/device-store');
    const after = (globalThis as Record<string, unknown>).__nexus_devices as Map<string, Record<string, unknown>>;
    expect(after.get('d1')).toMatchObject({ id: 'd1', userId: 'u1', name: 'Windows laptop', status: 'offline', profile: { ramTotalGB: 16 } });
  });

  it('ignores a corrupt or malicious file', async () => {
    fs.writeFileSync(process.env.DEVICES_PATH!, '{"devices":[{"id":5},{"userId":"x"},null,"str",{"id":"ok","userId":"u"}]}');
    await import('@/lib/device-store');
    const reg = (globalThis as Record<string, unknown>).__nexus_devices as Map<string, unknown>;
    expect(Array.from(reg.keys())).toEqual(['ok']);
    fs.writeFileSync(process.env.DEVICES_PATH!, 'not json');
    delete (globalThis as Record<string, unknown>).__nexus_devices;
    jest.resetModules();
    await import('@/lib/device-store');
    expect(((globalThis as Record<string, unknown>).__nexus_devices as Map<string, unknown>).size).toBe(0);
  });
});
