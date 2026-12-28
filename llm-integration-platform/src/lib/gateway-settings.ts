/** Which models the API gateway exposes. Secure by default: nothing is exposed until an admin turns it on. */
import fs from 'fs';
import path from 'path';

const file = () => (process.env.GATEWAY_SETTINGS_PATH || '').trim() || path.join(process.cwd(), 'data', 'gateway.json');

export interface GatewaySettings { enabled: string[]; autoLoad: boolean }

export function readGatewaySettings(): GatewaySettings {
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return { enabled: Array.isArray(j.enabled) ? j.enabled.filter((x: unknown) => typeof x === 'string').slice(0, 500) : [], autoLoad: j.autoLoad !== false };
  } catch { return { enabled: [], autoLoad: true }; }
}

export function writeGatewaySettings(s: GatewaySettings) {
  const f = file(); fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`; fs.writeFileSync(tmp, JSON.stringify(s, null, 1)); fs.renameSync(tmp, f);
}

export function setModelEnabled(id: string, on: boolean): GatewaySettings {
  const s = readGatewaySettings();
  const set = new Set(s.enabled); if (on) set.add(id); else set.delete(id);
  const next = { ...s, enabled: Array.from(set) }; writeGatewaySettings(next); return next;
}
