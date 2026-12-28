import type { NextRequest } from 'next/server';

// No fallback secret: a hardcoded default would let anyone who reads the source forge admin tokens.
// Generate one with:  openssl rand -hex 32   and set AUTH_SECRET in .env.local / .env.
const MIN_SECRET_LENGTH = 32;
let warned = false;

function getAuthSecret(): string {
  const secret = (process.env.AUTH_SECRET || '').trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    if (!warned) {
      warned = true;
      console.error(
        `[auth] AUTH_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} chars — refusing to sign or verify tokens. ` +
        'Generate one with: openssl rand -hex 32'
      );
    }
    throw new Error('AUTH_SECRET is not configured');
  }
  return secret;
}
const COOKIE_NAME = 'nexus_auth';
const TOKEN_MAX_AGE = 7 * 24 * 60 * 60; // 7 days in seconds

export { COOKIE_NAME, TOKEN_MAX_AGE };

export interface TokenUser {
  userId: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
  type?: 'user' | 'device';
  deviceId?: string;
}

// Use Web Crypto API (works in both Edge Runtime and Node.js)
const encoder = new TextEncoder();

async function hmacSign(data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(getAuthSecret()),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return btoa(String.fromCharCode(...Array.from(new Uint8Array(sig))))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function hmacVerify(data: string, signature: string): Promise<boolean> {
  const expected = await hmacSign(data);
  if (signature.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= signature.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export async function createToken(user: { id: string; email: string; name: string; role: 'admin' | 'user' }): Promise<string> {
  const payload = {
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    type: 'user',
    exp: Math.floor(Date.now() / 1000) + TOKEN_MAX_AGE,
  };
  const data = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const sig = await hmacSign(data);
  return `${data}.${sig}`;
}

export async function createDeviceToken(userId: string, deviceId: string): Promise<string> {
  const payload = {
    sub: userId,
    deviceId,
    type: 'device',
    exp: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60, // 90 days
  };
  const data = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const sig = await hmacSign(data);
  return `${data}.${sig}`;
}

export async function verifyToken(token: string): Promise<TokenUser | null> {
  try {
    const [data, sig] = token.split('.');
    if (!data || !sig) return null;

    const valid = await hmacVerify(data, sig);
    if (!valid) return null;

    const payload = JSON.parse(atob(data.replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) return null;

    if (!payload.sub) return null;

    return {
      userId: payload.sub,
      email: payload.email || '',
      name: payload.name || '',
      role: payload.role || 'user',
      type: payload.type || 'user',
      deviceId: payload.deviceId,
    };
  } catch {
    return null;
  }
}

export async function createPairingToken(user: { id: string; email: string; name: string; role: 'admin' | 'user' }): Promise<string> {
  const payload = {
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    type: 'user',
    exp: Math.floor(Date.now() / 1000) + 5 * 60, // 5 minutes
  };
  const data = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const sig = await hmacSign(data);
  return `${data}.${sig}`;
}

export async function getUserFromRequest(req: NextRequest): Promise<TokenUser | null> {
  // Check cookie first
  let token = req.cookies.get(COOKIE_NAME)?.value;

  // Fallback to Authorization Bearer header
  if (!token) {
    const authHeader = req.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    }
  }

  if (!token) return null;
  const user = await verifyToken(token);
  // Revoked devices: their (stateless) tokens stay cryptographically valid, so check the deny-list.
  // The hook is installed by src/instrumentation.ts at server start (this file also runs on the edge).
  if (user?.type === 'device' && user.deviceId) {
    const isRevoked = (globalThis as Record<string, unknown>).__nexus_is_device_revoked as ((id: string) => boolean) | undefined;
    if (isRevoked?.(user.deviceId)) return null;
  }
  return user;
}
