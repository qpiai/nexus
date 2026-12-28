/**
 * Device-token revocation (requirement H2). Tokens are stateless HMACs, so revoking a device means
 * remembering its id: every token carrying a revoked deviceId is rejected by getUserFromRequest.
 * Persisted in data/revoked-devices.json (mode 600) so a restart never un-revokes a device.
 *
 * auth.ts runs in the edge middleware too and cannot import fs, so it reaches this module through
 * a hook on globalThis that src/instrumentation.ts installs at server start.
 */
import fs from 'fs';
import path from 'path';

const g = globalThis as Record<string, unknown>;

function file(): string {
  return (process.env.REVOKED_DEVICES_PATH || '').trim() || path.join(process.cwd(), 'data', 'revoked-devices.json');
}

let cache: { path: string; mtimeMs: number; ids: Set<string> } | null = null;

function load(): Set<string> {
  const p = file();
  let st: fs.Stats;
  try { st = fs.statSync(p); } catch { cache = { path: p, mtimeMs: 0, ids: new Set() }; return cache.ids; }
  if (cache && cache.path === p && cache.mtimeMs === st.mtimeMs) return cache.ids;
  let ids = new Set<string>();
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    ids = new Set((Array.isArray(raw?.revoked) ? raw.revoked : []).filter((x: unknown): x is string => typeof x === 'string').slice(0, 100_000));
  } catch {
    // An unreadable deny-list must not silently un-revoke everything: keep the last good copy if we have one.
    if (cache && cache.path === p) return cache.ids;
  }
  cache = { path: p, mtimeMs: st.mtimeMs, ids };
  return ids;
}

export function isDeviceRevoked(deviceId: string): boolean {
  return load().has(deviceId);
}

export function revokeDevice(deviceId: string): void {
  const ids = new Set(load());
  ids.add(deviceId);
  const p = file();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, revoked: Array.from(ids) }), { mode: 0o600 });
  fs.renameSync(tmp, p);
  cache = { path: p, mtimeMs: fs.statSync(p).mtimeMs, ids };
}

// Hook read by auth.ts (edge-safe).
g.__nexus_is_device_revoked = isDeviceRevoked;
