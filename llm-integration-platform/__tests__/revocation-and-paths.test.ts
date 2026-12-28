/** @jest-environment node */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { resolveInside } from '@/lib/safe-path';
import { createDeviceToken, createToken, getUserFromRequest } from '@/lib/auth';

describe('resolveInside', () => {
  const base = '/srv/nexus/output';
  it('accepts plain and nested names', () => {
    expect(resolveInside(base, 'model.gguf')).toBe('/srv/nexus/output/model.gguf');
    expect(resolveInside(base, 'dir/model.gguf')).toBe('/srv/nexus/output/dir/model.gguf');
  });
  it('rejects traversal, absolute paths, NUL bytes, drive letters and non-strings', () => {
    for (const bad of ['../x', '..', 'a/../../x', '/etc/passwd', 'a\0b', 'C:\\Windows\\x', '', '.', undefined, null, 5, {}]) {
      expect(resolveInside(base, bad)).toBeNull();
    }
    expect(resolveInside(base, 'a/../b')).toBe('/srv/nexus/output/b'); // stays inside → fine
  });
  it('does not confuse a sibling folder that shares the prefix', () => {
    expect(resolveInside('/srv/out', '../out2/x')).toBeNull();
  });
});

describe('device revocation (H2)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-rev-'));
    process.env.REVOKED_DEVICES_PATH = path.join(dir, 'revoked.json');
    process.env.AUTH_SECRET = 'r'.repeat(64);
    jest.resetModules();
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); delete process.env.REVOKED_DEVICES_PATH; delete (globalThis as Record<string, unknown>).__nexus_is_device_revoked; });

  const req = (token: string) => new NextRequest('http://localhost/api/x', { headers: { Authorization: `Bearer ${token}` } });

  it('a device token works until its device is revoked, then is rejected everywhere', async () => {
    const rev = await import('@/lib/revocation');
    const auth = await import('@/lib/auth');
    const token = await auth.createDeviceToken('alice', 'dev1');
    expect((await auth.getUserFromRequest(req(token)))?.deviceId).toBe('dev1');
    rev.revokeDevice('dev1');
    expect(await auth.getUserFromRequest(req(token))).toBeNull();
    // other devices and ordinary user tokens are unaffected
    expect(await auth.getUserFromRequest(req(await auth.createDeviceToken('alice', 'dev2')))).not.toBeNull();
    expect(await auth.getUserFromRequest(req(await auth.createToken({ id: 'alice', email: 'a@b.c', name: 'a', role: 'user' })))).not.toBeNull();
  });

  it('survives a restart and an unreadable file (never silently un-revokes)', async () => {
    let rev = await import('@/lib/revocation');
    rev.revokeDevice('dev9');
    jest.resetModules();
    rev = await import('@/lib/revocation');
    expect(rev.isDeviceRevoked('dev9')).toBe(true);
    fs.writeFileSync(process.env.REVOKED_DEVICES_PATH!, 'garbage');
    fs.utimesSync(process.env.REVOKED_DEVICES_PATH!, new Date(), new Date(Date.now() + 5000));
    expect(rev.isDeviceRevoked('dev9')).toBe(true);        // last good copy kept
  });

  it('is file-permission protected', async () => {
    const rev = await import('@/lib/revocation');
    rev.revokeDevice('x');
    expect((fs.statSync(process.env.REVOKED_DEVICES_PATH!).mode & 0o777).toString(8)).toBe('600');
  });
});
