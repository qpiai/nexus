/** @jest-environment node */
import { sanitizeProfile, applyLiveValues, liveBudget, profileToDeviceInput, LIVE_VALUES_MAX_AGE_MS } from '@/lib/device-profile';
import { getOwnedDevice } from '@/lib/device-registry';
import { scoutRecommend } from '@/lib/scout/scout';
import { setHfFetch, clearHfCache } from '@/lib/scout/hf';
import type { DeviceInput } from '@/lib/types';

const windowsLaptop = {
  os: 'windows', arch: 'x64', formFactor: 'laptop', cpuModel: 'Intel Core i7-13700H', cpuCores: 20,
  ramTotalGB: 15.7, ramFreeGB: 9.8, diskTotalGB: 512, diskFreeGB: 180,
  gpus: [{ name: 'NVIDIA GeForce RTX 4060 Laptop GPU', vendor: 'nvidia', vramGB: 8, vramFreeGB: 7.4 }],
  runtime: { engine: 'llama.cpp', build: 'b11972', archs: ['llama', 'qwen35', 'lfm3', 'gemma4'], backends: ['vulkan', 'cpu'] },
  appVersion: '2.1.0',
};

describe('device profile validation', () => {
  it('accepts a real client report', () => {
    const p = sanitizeProfile(windowsLaptop)!;
    expect(p).toMatchObject({ os: 'windows', formFactor: 'laptop', ramTotalGB: 15.7, unifiedMemory: false });
    expect(p.runtime).toMatchObject({ build: 'b11972', archs: ['llama', 'qwen35', 'lfm3', 'gemma4'] });
  });

  it('rejects or clamps hostile values', () => {
    expect(sanitizeProfile(null)).toBeNull();
    expect(sanitizeProfile({ ramTotalGB: -5 })).toBeNull();
    expect(sanitizeProfile({ ramTotalGB: 1e9 })).toBeNull();
    const p = sanitizeProfile({
      ...windowsLaptop, ramFreeGB: 999, os: 'evil', cpuModel: 'x'.repeat(5000) + '\u0000',
      gpus: Array.from({ length: 50 }, () => ({ name: 'g', vramGB: 'NaN' })),
      runtime: { build: 'master; rm -rf /', archs: ['ok', 'BAD ARCH!!', 'x'.repeat(90)] },
    })!;
    expect(p.ramFreeGB).toBe(15.7);            // can't be more than total
    expect(p.os).toBe('other');
    expect(p.cpuModel!.length).toBe(100);
    expect(p.gpus.length).toBe(8);
    expect(p.gpus[0].vramGB).toBeUndefined();
    expect(p.runtime).toEqual({ engine: undefined, build: undefined, archs: ['ok'], backends: undefined });
  });

  it('Apple and mobile defaults', () => {
    expect(sanitizeProfile({ os: 'macos', ramTotalGB: 18 })!.unifiedMemory).toBe(true);
    expect(sanitizeProfile({ os: 'android', ramTotalGB: 8 })!.formFactor).toBe('mobile');
  });

  it('live values update free RAM/disk/VRAM; stale values are ignored', () => {
    const t0 = 1_000_000;
    const p = sanitizeProfile(windowsLaptop, t0)!;
    const upd = applyLiveValues(p, { ramFreeGB: 3.2, diskFreeGB: 10, vramFreeGB: 2 }, t0 + 1000);
    expect(liveBudget(upd, t0 + 2000)).toEqual({ ramFreeGB: 3.2, diskFreeGB: 10, vramFreeGB: 2 });
    expect(liveBudget(upd, t0 + 1000 + LIVE_VALUES_MAX_AGE_MS + 1)).toEqual({});
  });

  it('becomes a scorer device with the GPU memory', () => {
    const d = profileToDeviceInput('Pavan laptop', sanitizeProfile(windowsLaptop)!);
    expect(d).toMatchObject({ deviceName: 'Pavan laptop', ramGB: 15.7, deviceType: 'laptop', gpuVRAMGB: 8 });
    expect(d.gpuInfo).toMatch(/RTX 4060 Laptop GPU 8GB/);
  });
});

describe('device ownership', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).__nexus_devices = new Map([
      ['dev1', { id: 'dev1', userId: 'alice', name: 'A', profile: sanitizeProfile(windowsLaptop) }],
    ]);
  });
  it('only the owner can use a device profile', () => {
    expect(getOwnedDevice('dev1', 'alice')?.name).toBe('A');
    expect(getOwnedDevice('dev1', 'bob')).toBeNull();
    expect(getOwnedDevice('../dev1', 'alice')).toBeNull();
    expect(getOwnedDevice({ toString: () => 'dev1' }, 'alice')).toBeNull();
  });
});

describe('scout with a measured profile (offline catalog path)', () => {
  beforeEach(() => { clearHfCache(); setHfFetch((async () => { throw new Error('offline'); }) as unknown as typeof fetch); });
  const typed: DeviceInput = { deviceName: 'typed', ramGB: 64, storageGB: 2000, gpuInfo: 'NVIDIA RTX 4090 24GB', deviceType: 'desktop' };

  it('measured hardware overrides what was typed in the form', async () => {
    const r = await scoutRecommend(typed, undefined, { noDiscovery: true, deviceProfile: sanitizeProfile(windowsLaptop)! });
    expect(r.device.placementNote).toMatch(/8 GB GPU \(measured on the device\)/);
    expect(r.device.usableRAMGB).toBeLessThanOrEqual(15.7 * 0.7);
    for (const o of r.options) expect(o.memGB).toBeLessThanOrEqual(15.7 * 0.7 + 1e-9);
  });

  it('little free RAM right now shrinks what is offered (busy machine)', async () => {
    const busy = sanitizeProfile({ ...windowsLaptop, ramFreeGB: 3, gpus: [] })!;
    const r = await scoutRecommend(typed, undefined, { noDiscovery: true, deviceProfile: busy });
    expect(r.device.usableRAMGB).toBeCloseTo(3 * 0.85, 1);
    // every offered option fits what is free right now — not just 70% of the total
    expect(r.options.length).toBeGreaterThan(0);
    for (const o of r.options) expect(o.memGB).toBeLessThanOrEqual(3 * 0.85 + 1e-9);
    expect(r.rejected.some(x => /safely free right now/.test(x.reason))).toBe(true);
  });
});
