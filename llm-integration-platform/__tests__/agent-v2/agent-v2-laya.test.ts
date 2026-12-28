/**
 * @jest-environment node
 */
import { layaClassify, TOOLS, invoke } from '@/lib/agent-v2/registry';

describe('classify_with_laya tool', () => {
  const saved = { base: process.env.LAYA_BASE_URL, key: process.env.LAYA_API_KEY };
  afterEach(() => {
    process.env.LAYA_BASE_URL = saved.base; process.env.LAYA_API_KEY = saved.key;
    if (saved.base === undefined) delete process.env.LAYA_BASE_URL;
    if (saved.key === undefined) delete process.env.LAYA_API_KEY;
  });

  it('is registered as a local, read-only tool', () => {
    const t = TOOLS.find(x => x.name === 'classify_with_laya');
    expect(t?.risk).toBe('local');
  });

  it('reports a clear error when Laya is not configured', async () => {
    delete process.env.LAYA_BASE_URL; delete process.env.LAYA_API_KEY;
    const r = await layaClassify('x', [{ id: 'a', type: 'noul', instructions: 'q' }]);
    expect(r).toMatchObject({ ok: false });
  });

  it('sends the state and typed questions with the bearer key', async () => {
    process.env.LAYA_BASE_URL = 'http://laya.test/';
    process.env.LAYA_API_KEY = 'k1';
    let seen: { url: string; headers: Record<string, string>; body: unknown } | null = null;
    const fake = (async (url: string, init?: RequestInit) => {
      seen = { url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) };
      return new Response('{"answers":{}}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    const r = await layaClassify('Charged twice', [{ id: 'billing', type: 'noul', instructions: 'Is this billing?' }], fake);
    expect(r.ok).toBe(true);
    expect(seen!.url).toBe('http://laya.test/v1/systemone');
    expect(seen!.headers.Authorization).toBe('Bearer k1');
    expect(seen!.body).toEqual({ state: { document: 'Charged twice' }, questions: { billing: { type: 'noul', instructions: 'Is this billing?' } } });
  });

  it('maps a server rejection to an error envelope', async () => {
    process.env.LAYA_BASE_URL = 'http://laya.test'; process.env.LAYA_API_KEY = 'k1';
    const fake = (async () => new Response('{"detail":"bad"}', { status: 422, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
    const r = await layaClassify('x', [{ id: 'a', type: 'score', instructions: 'u', criteria: ['low', 'high'] }], fake);
    expect(r).toMatchObject({ ok: false });
  });

  it('rejects malformed arguments through the registry before any call', async () => {
    const r = await invoke('classify_with_laya', { text: 'x' }, { baseUrl: 'http://t' });
    expect(r.ok).toBe(false);
  });
});
