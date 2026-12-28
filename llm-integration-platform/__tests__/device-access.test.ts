/** @jest-environment node */
import { NextRequest } from 'next/server';
import { deviceMayAccess } from '@/lib/device-access';

describe('device token allow-list', () => {
  it('allows what the apps use', () => {
    for (const p of ['/api/mobile/register', '/api/mobile/ws', '/api/mobile/models', '/api/mobile/vision/infer', '/api/chat', '/api/chat/models', '/api/quantization/download', '/api/auth/me', '/api/telemetry/report']) {
      expect(deviceMayAccess(p)).toBe(true);
    }
  });
  it('blocks everything else a stolen device token could otherwise do as the owner', () => {
    for (const p of ['/api/admin/users', '/api/admin/stats', '/api/llm/providers', '/api/scout/recommend', '/api/scout/download', '/api/agents/run', '/api/agent/v2',
      '/api/finetune/run', '/api/quantization/run', '/api/auth/change-password', '/api/deploy/start', '/api/vision/train', '/', '/admin']) {
      expect(deviceMayAccess(p)).toBe(false);
    }
  });
  it('blocks owner-only device routes and prefix tricks', () => {
    for (const p of ['/api/mobile/jobs', '/api/mobile/upload', '/api/mobile/qr', '/api/mobile/revoke', '/api/mobile/jobs/x']) expect(deviceMayAccess(p)).toBe(false);
    for (const p of ['/api/mobilex', '/api/chatty', '/api/mobile-admin', '/api/quantization/run', '/api/quantization/downloadx']) expect(deviceMayAccess(p)).toBe(false);
  });
});

describe('middleware with real tokens', () => {
  beforeAll(() => { process.env.AUTH_SECRET = 'm'.repeat(64); });
  const call = async (path: string, token?: string) => {
    jest.resetModules();
    const { middleware } = await import('@/middleware');
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    return middleware(new NextRequest(`http://localhost${path}`, { headers }));
  };
  it('device token: device API yes, owner features 403; user token: everything passes; none: 401', async () => {
    const { createDeviceToken, createToken } = await import('@/lib/auth');
    const dev = await createDeviceToken('alice', 'devX');
    const usr = await createToken({ id: 'alice', email: 'a@b.c', name: 'a', role: 'admin' });
    expect((await call('/api/mobile/ws', dev)).status).toBe(200);
    expect((await call('/api/admin/users', dev)).status).toBe(403);
    expect((await call('/api/llm/providers', dev)).status).toBe(403);
    expect((await call('/api/mobile/jobs', dev)).status).toBe(403);
    expect((await call('/api/admin/users', usr)).status).toBe(200);
    expect((await call('/api/mobile/jobs', usr)).status).toBe(200);
    expect((await call('/api/admin/users')).status).toBe(401);
  });
});
