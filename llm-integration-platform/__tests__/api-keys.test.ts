import fs from 'fs'; import os from 'os'; import path from 'path';
import { createApiKey, verifyApiKey, revokeApiKey, listApiKeys, checkRate, acquireSlot, keyMayUseModel, recordUsage } from '@/lib/api-keys';

beforeEach(() => { process.env.API_KEYS_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'keys-')), 'k.json'); });

describe('api keys', () => {
  it('stores only a hash, verifies the secret, and revocation is immediate', () => {
    const { secret, key } = createApiKey({ name: 'ci', userId: 'u1' });
    expect(secret).toMatch(/^nxk_/);
    expect(fs.readFileSync(process.env.API_KEYS_PATH!, 'utf8')).not.toContain(secret);
    expect(fs.statSync(process.env.API_KEYS_PATH!).mode & 0o077).toBe(0);
    expect(verifyApiKey(secret)?.id).toBe(key.id);
    expect(verifyApiKey(secret + 'x')).toBeNull();
    expect(verifyApiKey('nope')).toBeNull();
    expect(revokeApiKey(key.id)).toBe(true);
    expect(verifyApiKey(secret)).toBeNull();
    expect(revokeApiKey(key.id)).toBe(false);
  });
  it('lists without hashes, scoped to the owner, and counts usage', () => {
    const a = createApiKey({ name: 'a', userId: 'u1' }); createApiKey({ name: 'b', userId: 'u2' });
    expect(listApiKeys('u1')).toHaveLength(1);
    expect(JSON.stringify(listApiKeys())).not.toContain('hash');
    recordUsage(a.key.id, 10, 5);
    expect(listApiKeys('u1')[0]).toMatchObject({ requests: 1, promptTokens: 10, completionTokens: 5 });
  });
  it('rate limit and concurrency', () => {
    const k = { id: 'r1', rpm: 2, maxConcurrent: 1 };
    expect(checkRate(k, 1000)).toBe(0); expect(checkRate(k, 1001)).toBe(0);
    expect(checkRate(k, 1002)).toBeGreaterThan(0);
    expect(checkRate(k, 62_000)).toBe(0);
    const rel = acquireSlot(k)!; expect(rel).toBeTruthy(); expect(acquireSlot(k)).toBeNull();
    rel(); rel(); expect(acquireSlot(k)).toBeTruthy();
  });
  it('model allow-list', () => {
    expect(keyMayUseModel({ models: [] }, 'x')).toBe(true);
    expect(keyMayUseModel({ models: ['a'] }, 'b')).toBe(false);
  });
});
