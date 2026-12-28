/**
 * Client apps built locally (nexus-desktop-v2/scripts/publish-to-server.sh) and served by this
 * server at /releases/<file>. Only files listed in releases/manifest.json are served.
 */
import fs from 'fs';
import path from 'path';

export interface ReleaseEntry {
  file: string;
  platform: string;
  version: string;
  llamaCpp?: string;
  size: number;
  sha256: string;
  builtAt: string;
  /** Signed with a different key than older installs: only phones already on this version or newer are offered it in-app (others use the Downloads page). */
  updatableFrom?: string;
}

export function releasesDir(): string {
  return path.join(process.cwd(), 'releases');
}

export function readReleases(): ReleaseEntry[] {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(releasesDir(), 'manifest.json'), 'utf8'));
    return (Array.isArray(m.entries) ? m.entries : []).filter((e: ReleaseEntry) =>
      typeof e.file === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(e.file) && fs.existsSync(path.join(releasesDir(), e.file)));
  } catch {
    return [];
  }
}

export function findRelease(file: string): ReleaseEntry | undefined {
  return readReleases().find(e => e.file === file);
}

/** Numeric semver-ish compare of "2.2.10" vs "2.2.9" (pre-release suffixes like "-e2e" are ignored). -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const x = parts(a); const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export interface UpdateOffer {
  version: string;
  platform: string;
  file: string;
  /** Server-relative download path (no host, so it works through any tunnel/proxy). */
  url: string;
  size: number;
  sha256: string;
  llamaCpp?: string;
}

const PLATFORM_ALIASES: Record<string, string> = { win32: 'windows', windows: 'windows', linux: 'linux', android: 'android', ios: 'ios', macos: 'macos', darwin: 'macos' };

/** The newest published build for a platform if it is newer than `current`, else null. */
export function updateFor(platform: string | undefined, current: string | undefined, entries: ReleaseEntry[] = readReleases()): UpdateOffer | null {
  const plat = PLATFORM_ALIASES[String(platform ?? '').toLowerCase()];
  if (!plat || !current) return null;
  // Android used an internal "7.x" numbering before it was aligned with the other apps (2.3.0 and up).
  // Treat any 7.x install as older than every current build so those phones are still offered the update.
  if (plat === 'android' && /^7(\.|$)/.test(current)) current = '0.0.0';
  const best = entries.filter((e) => e.platform === plat && (!e.updatableFrom || compareVersions(current as string, e.updatableFrom) >= 0)).sort((a, b) => compareVersions(b.version, a.version))[0];
  if (!best || compareVersions(best.version, current) <= 0) return null;
  return { version: best.version, platform: plat, file: best.file, url: `/releases/${best.file}`, size: best.size, sha256: best.sha256, llamaCpp: best.llamaCpp };
}
