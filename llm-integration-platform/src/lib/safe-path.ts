import path from 'path';

/**
 * Resolve `rel` inside `base`, or null if it would escape (absolute paths, "..", NUL bytes, drive
 * letters). Used wherever a client-supplied file name is joined onto a server directory.
 */
export function resolveInside(base: string, rel: unknown): string | null {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return null;
  const root = path.resolve(base);
  const full = path.resolve(root, rel);
  return full === root || !full.startsWith(root + path.sep) ? null : full;
}
