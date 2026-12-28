/**
 * Tiny in-memory failure limiter for login attempts (resets on restart).
 * Keyed by client IP and by the identifier being guessed, so one attacker can neither
 * hammer many passwords against one account nor one password against many accounts.
 */
const WINDOW_MS = 10 * 60 * 1000;
// Per-IP is strict. Per-account is looser so a stranger can't easily lock the real owner out,
// while still capping distributed guessing at ~20 tries / 10 min per account.
const MAX_FAILURES_IP = 8;
const MAX_FAILURES_ID = 20;

const g = globalThis as Record<string, unknown>;
if (!g.__nexus_login_failures) g.__nexus_login_failures = new Map<string, number[]>();
const failures = g.__nexus_login_failures as Map<string, number[]>;

function recent(key: string): number[] {
  const now = Date.now();
  const list = (failures.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (list.length) failures.set(key, list); else failures.delete(key);
  return list;
}

export function loginKeys(ip: string, identifier: string): string[] {
  return [`ip:${ip}`, `id:${identifier.toLowerCase().slice(0, 200)}`];
}

/** Seconds until the caller may retry, or 0 if allowed. */
export function retryAfterSeconds(keys: string[]): number {
  let wait = 0;
  for (const k of keys) {
    const list = recent(k);
    const max = k.startsWith('ip:') ? MAX_FAILURES_IP : MAX_FAILURES_ID;
    if (list.length >= max) {
      wait = Math.max(wait, Math.ceil((list[0] + WINDOW_MS - Date.now()) / 1000));
    }
  }
  return wait;
}

export function recordFailure(keys: string[]): void {
  const now = Date.now();
  for (const k of keys) failures.set(k, [...recent(k), now]);
  if (failures.size > 5000) failures.clear(); // crude memory bound
}

export function clearFailures(keys: string[]): void {
  for (const k of keys) failures.delete(k);
}

export function clientIp(headers: Headers): string {
  return (
    headers.get('cf-connecting-ip') ||
    headers.get('x-forwarded-for')?.split(',')[0].trim() ||
    headers.get('x-real-ip') ||
    'unknown'
  );
}
