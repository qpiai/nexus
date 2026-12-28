/**
 * Measured device profile reported by Nexus clients (Phase 2). Untrusted input: every field is
 * validated and bounded. Free-memory/disk values are only trusted while fresh.
 */
import type { DeviceInput } from './types';
import type { ReportedRuntime } from './runtime-profiles';

export interface DeviceGpu {
  name: string;
  vendor?: string;
  vramGB?: number;
  vramFreeGB?: number;
}

export interface DeviceProfile {
  os: 'windows' | 'linux' | 'macos' | 'android' | 'ios' | 'other';
  arch?: string;
  formFactor: 'desktop' | 'laptop' | 'mobile' | 'edge';
  cpuModel?: string;
  cpuCores?: number;
  ramTotalGB: number;
  ramFreeGB?: number;
  diskTotalGB?: number;
  diskFreeGB?: number;
  gpus: DeviceGpu[];
  unifiedMemory: boolean;
  runtime?: ReportedRuntime;
  appVersion?: string;
  /** When the free values were measured (ms since epoch, server clock). */
  measuredAt: number;
}

/** Free RAM/VRAM/disk older than this are ignored (the totals still apply). */
export const LIVE_VALUES_MAX_AGE_MS = 10 * 60 * 1000;

const OS = new Set(['windows', 'linux', 'macos', 'android', 'ios', 'other']);
const FORM = new Set(['desktop', 'laptop', 'mobile', 'edge']);
const num = (v: unknown, min: number, max: number): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 100) / 100 : undefined;
};
const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : undefined;

export function sanitizeRuntime(raw: unknown): ReportedRuntime | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const archs = Array.isArray(r.archs)
    ? Array.from(new Set(r.archs.filter((a): a is string => typeof a === 'string' && /^[a-z0-9_.-]{1,40}$/.test(a)))).slice(0, 400)
    : undefined;
  const backends = Array.isArray(r.backends)
    ? r.backends.filter((b): b is string => typeof b === 'string' && /^[a-z0-9_-]{1,20}$/.test(b)).slice(0, 10)
    : undefined;
  const build = typeof r.build === 'string' && /^b\d{1,7}$/.test(r.build) ? r.build : undefined;
  if (!archs?.length && !build) return undefined;
  return { engine: str(r.engine, 30), build, archs, backends, ...(typeof r.cpuFast === 'boolean' ? { cpuFast: r.cpuFast } : {}) };
}

export function sanitizeProfile(raw: unknown, now = Date.now()): DeviceProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const ramTotalGB = num(r.ramTotalGB, 0.1, 8192);
  if (!ramTotalGB) return null;
  const gpus: DeviceGpu[] = (Array.isArray(r.gpus) ? r.gpus : []).slice(0, 8).flatMap((g): DeviceGpu[] => {
    if (!g || typeof g !== 'object') return [];
    const o = g as Record<string, unknown>;
    const name = str(o.name, 100);
    if (!name) return [];
    return [{ name, vendor: str(o.vendor, 30), vramGB: num(o.vramGB, 0.1, 1024), vramFreeGB: num(o.vramFreeGB, 0, 1024) }];
  });
  const os = typeof r.os === 'string' && OS.has(r.os) ? r.os as DeviceProfile['os'] : 'other';
  const formFactor = typeof r.formFactor === 'string' && FORM.has(r.formFactor)
    ? r.formFactor as DeviceProfile['formFactor']
    : os === 'android' || os === 'ios' ? 'mobile' : 'desktop';
  const ramFreeGB = num(r.ramFreeGB, 0, 8192);
  return {
    os,
    arch: str(r.arch, 20),
    formFactor,
    cpuModel: str(r.cpuModel, 100),
    cpuCores: num(r.cpuCores, 1, 1024),
    ramTotalGB,
    ramFreeGB: ramFreeGB !== undefined ? Math.min(ramFreeGB, ramTotalGB) : undefined,
    diskTotalGB: num(r.diskTotalGB, 0, 1e6),
    diskFreeGB: num(r.diskFreeGB, 0, 1e6),
    gpus,
    unifiedMemory: r.unifiedMemory === true || os === 'macos' || os === 'ios',
    runtime: sanitizeRuntime(r.runtime),
    appVersion: str(r.appVersion, 30),
    measuredAt: now,
  };
}

/** Apply live free values from a metrics update. */
export function applyLiveValues(p: DeviceProfile, live: Record<string, unknown>, now = Date.now()): DeviceProfile {
  const ramFreeGB = num(live.ramFreeGB, 0, 8192);
  const diskFreeGB = num(live.diskFreeGB, 0, 1e6);
  const vramFreeGB = num(live.vramFreeGB, 0, 1024);
  return {
    ...p,
    ramFreeGB: ramFreeGB !== undefined ? Math.min(ramFreeGB, p.ramTotalGB) : p.ramFreeGB,
    diskFreeGB: diskFreeGB ?? p.diskFreeGB,
    gpus: vramFreeGB !== undefined && p.gpus[0] ? [{ ...p.gpus[0], vramFreeGB }, ...p.gpus.slice(1)] : p.gpus,
    measuredAt: ramFreeGB !== undefined || diskFreeGB !== undefined || vramFreeGB !== undefined ? now : p.measuredAt,
  };
}

/** The GPU the runtime would use: the one with the most memory. */
export function primaryGpu(p: DeviceProfile): DeviceGpu | undefined {
  return [...p.gpus].sort((a, b) => (b.vramGB ?? 0) - (a.vramGB ?? 0))[0];
}

/** Device as the scorer/scout understand it. */
export function profileToDeviceInput(name: string, p: DeviceProfile): DeviceInput {
  const gpu = primaryGpu(p);
  const appleName = p.os === 'macos' || p.os === 'ios' ? (p.cpuModel ?? 'Apple Silicon') : '';
  return {
    deviceName: name,
    ramGB: p.ramTotalGB,
    storageGB: p.diskTotalGB ?? 0,
    gpuInfo: gpu ? `${gpu.name}${gpu.vramGB ? ` ${gpu.vramGB}GB` : ''}` : appleName,
    deviceType: p.formFactor,
    ...(gpu?.vramGB && !p.unifiedMemory ? { gpuVRAMGB: gpu.vramGB } : {}),
    cpuCores: p.cpuCores,
  };
}

/** Measured values for the safety gates (free values only if fresh). */
export function liveBudget(p: DeviceProfile, now = Date.now()): { ramFreeGB?: number; diskFreeGB?: number; vramFreeGB?: number } {
  if (now - p.measuredAt > LIVE_VALUES_MAX_AGE_MS) return {};
  return { ramFreeGB: p.ramFreeGB, diskFreeGB: p.diskFreeGB, vramFreeGB: primaryGpu(p)?.vramFreeGB };
}
