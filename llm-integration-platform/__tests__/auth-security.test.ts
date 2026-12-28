/** @jest-environment node */
import { createToken, verifyToken } from '@/lib/auth';
import { clearFailures, loginKeys, recordFailure, retryAfterSeconds } from '@/lib/rate-limit';
import { isSignupAllowed, hashPassword, verifyPassword, type User } from '@/lib/users';
import crypto from 'crypto';

const OLD_HARDCODED = 'a3f8c1d4e7b2094f56a1c8d3e9b7024f61d8a3c5e2f7094b16a8c3d5e9f2047b';

function forge(secret: string, role = 'admin') {
  const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
  const data = b64(JSON.stringify({ sub: 'x', role, type: 'user', exp: Math.floor(Date.now() / 1000) + 600 }));
  const sig = b64(crypto.createHmac('sha256', secret).update(data).digest());
  return `${data}.${sig}`;
}

describe('AUTH_SECRET handling', () => {
  const saved = process.env.AUTH_SECRET;
  afterEach(() => { process.env.AUTH_SECRET = saved; });

  it('refuses to sign or verify when AUTH_SECRET is missing', async () => {
    delete process.env.AUTH_SECRET;
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(createToken({ id: '1', email: 'a@b.c', name: 'a', role: 'admin' })).rejects.toThrow(/AUTH_SECRET/);
    expect(await verifyToken(forge(OLD_HARDCODED))).toBeNull();
    err.mockRestore();
  });

  it('refuses a short secret', async () => {
    process.env.AUTH_SECRET = 'short';
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(createToken({ id: '1', email: 'a@b.c', name: 'a', role: 'user' })).rejects.toThrow();
    err.mockRestore();
  });

  it('round-trips a token with a proper secret', async () => {
    process.env.AUTH_SECRET = crypto.randomBytes(32).toString('hex');
    const t = await createToken({ id: 'u1', email: 'a@b.c', name: 'a', role: 'user' });
    const u = await verifyToken(t);
    expect(u?.userId).toBe('u1');
    expect(u?.role).toBe('user');
  });

  it('rejects an admin token forged with the old hardcoded secret', async () => {
    process.env.AUTH_SECRET = crypto.randomBytes(32).toString('hex');
    expect(await verifyToken(forge(OLD_HARDCODED))).toBeNull();
  });

  it('rejects tampered payloads and truncated signatures', async () => {
    process.env.AUTH_SECRET = crypto.randomBytes(32).toString('hex');
    const t = await createToken({ id: 'u1', email: 'a@b.c', name: 'a', role: 'user' });
    const [data, sig] = t.split('.');
    const evil = Buffer.from(JSON.stringify({ sub: 'u1', role: 'admin', exp: 9999999999 })).toString('base64url');
    expect(await verifyToken(`${evil}.${sig}`)).toBeNull();
    expect(await verifyToken(`${data}.${sig.slice(0, -2)}`)).toBeNull();
  });
});

describe('signup gate', () => {
  const saved = process.env.ALLOW_SIGNUP;
  afterEach(() => { if (saved === undefined) delete process.env.ALLOW_SIGNUP; else process.env.ALLOW_SIGNUP = saved; });

  it('is off by default and only on for ALLOW_SIGNUP=true', () => {
    delete process.env.ALLOW_SIGNUP;
    expect(isSignupAllowed()).toBe(false);
    process.env.ALLOW_SIGNUP = 'yes';
    expect(isSignupAllowed()).toBe(false);
    process.env.ALLOW_SIGNUP = 'true';
    expect(isSignupAllowed()).toBe(true);
  });
});

describe('password verification', () => {
  it('accepts the right password and rejects wrong / malformed hashes', () => {
    const user = { passwordHash: hashPassword('correct horse') } as User;
    expect(verifyPassword(user, 'correct horse')).toBe(true);
    expect(verifyPassword(user, 'wrong')).toBe(false);
    expect(verifyPassword({ passwordHash: 'abc:zz' } as User, 'x')).toBe(false);
    expect(verifyPassword({} as User, 'x')).toBe(false);
  });
});

describe('login rate limiting', () => {
  it('blocks after repeated failures and clears on success', () => {
    const keys = loginKeys('1.2.3.4', 'Admin');
    expect(retryAfterSeconds(keys)).toBe(0);
    for (let i = 0; i < 8; i++) recordFailure(keys);
    expect(retryAfterSeconds(keys)).toBeGreaterThan(0);
    // a different IP guessing the same account is not blocked after only 8 failures...
    expect(retryAfterSeconds(loginKeys('9.9.9.9', 'admin'))).toBe(0);
    // ...but is once the account itself has seen 20 failures
    for (let i = 0; i < 12; i++) recordFailure(['id:admin']);
    expect(retryAfterSeconds(loginKeys('9.9.9.9', 'admin'))).toBeGreaterThan(0);
    clearFailures([...keys, 'id:admin']);
    expect(retryAfterSeconds(keys)).toBe(0);
  });
});
