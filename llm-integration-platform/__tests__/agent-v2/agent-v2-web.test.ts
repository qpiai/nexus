/**
 * @jest-environment node
 */
import { checkPublicUrl, webSearch, readWebSource } from '@/lib/agent-v2/web';

describe('checkPublicUrl (SSRF guard)', () => {
  it.each([
    ['http://localhost:7777/api', 'private'],
    ['http://127.0.0.1:8000/v1', 'private'],
    ['http://10.1.2.3/x', 'private'],
    ['http://192.168.1.5', 'private'],
    ['http://172.20.0.1', 'private'],
    ['http://169.254.169.254/latest/meta-data', 'private'],
    ['http://printer.local', 'private'],
    ['file:///etc/passwd', 'only http'],
  ])('blocks %s', (url, why) => {
    expect(checkPublicUrl(url)).toContain(why);
  });
  it('allows public https pages', () => {
    expect(checkPublicUrl('https://huggingface.co/Qwen/Qwen3.5-0.8B')).toBeNull();
  });
  it('rejects non-URLs', () => {
    expect(checkPublicUrl('not a url')).toBe('not a valid URL');
  });
});

describe('web tools', () => {
  const saved = { t: process.env.TAVILY_API_KEY, t2: process.env.TAVAILY_API_KEY };
  afterEach(() => {
    if (saved.t === undefined) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved.t;
    if (saved.t2 === undefined) delete process.env.TAVAILY_API_KEY; else process.env.TAVAILY_API_KEY = saved.t2;
  });

  it('reports a clear error when no key is configured, without calling out', async () => {
    delete process.env.TAVILY_API_KEY; delete process.env.TAVAILY_API_KEY;
    let called = false;
    const fake = (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch;
    const r = await webSearch('qwen', 3, fake);
    expect(r).toMatchObject({ ok: false });
    expect(called).toBe(false);
  });

  it('maps Tavily search results and keeps the key server-side', async () => {
    process.env.TAVILY_API_KEY = 'tvly-test';
    let body: Record<string, unknown> = {};
    const fake = (async (_u: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ results: [{ title: 'T', url: 'https://a.test', content: 'x'.repeat(900) }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await webSearch('qwen 0.8b', 3, fake);
    expect(body.api_key).toBe('tvly-test');
    expect(r.ok).toBe(true);
    if (r.ok) {
      const d = r.data as { results: { snippet: string }[] };
      expect(d.results[0].snippet.length).toBe(500);
    }
  });

  it('refuses to read a private URL without a network call', async () => {
    process.env.TAVILY_API_KEY = 'tvly-test';
    let called = false;
    const fake = (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch;
    const r = await readWebSource('http://127.0.0.1:8000', fake);
    expect(r.ok).toBe(false);
    expect(called).toBe(false);
  });

  it('surfaces Tavily HTTP errors instead of an empty result', async () => {
    process.env.TAVILY_API_KEY = 'tvly-test';
    const fake = (async () => new Response('{"detail":"bad key"}', { status: 401 })) as unknown as typeof fetch;
    const r = await webSearch('x', 2, fake);
    expect(r).toMatchObject({ ok: false });
  });
});
