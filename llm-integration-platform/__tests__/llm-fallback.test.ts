/** @jest-environment node */
const mockGenerateText = jest.fn();
const mockStreamText = jest.fn();
const mockCompat = jest.fn();

jest.mock('ai', () => ({
  generateText: (...a: unknown[]) => mockGenerateText(...a),
  streamText: (...a: unknown[]) => mockStreamText(...a),
  jsonSchema: (s: unknown) => s,
  Output: { object: (o: unknown) => ({ kind: 'object', ...(o as object) }) },
  createGateway: () => (m: string) => ({ id: `gateway:${m}` }),
}));
// Return a model tagged with its id so mocks can tell providers apart.
jest.mock('@ai-sdk/google', () => ({ createGoogle: () => (m: string) => ({ id: `google:${m}` }) }));
jest.mock('@ai-sdk/openai', () => ({ createOpenAI: () => (m: string) => ({ id: `openai:${m}` }) }));
jest.mock('@ai-sdk/anthropic', () => ({ createAnthropic: () => (m: string) => ({ id: `anthropic:${m}` }) }));
jest.mock('@ai-sdk/openai-compatible', () => ({
  createOpenAICompatible: (cfg: { name: string; baseURL: string }) => (mockCompat(cfg), { chatModel: (m: string) => ({ id: `${cfg.name}:${m}` }) }),
}));
// Never read a real data/llm-providers.json from the test runner.
process.env.LLM_CONFIG_PATH = '/nonexistent/nexus-test-llm-providers.json';

import { callLLMJSON, SchemaType, callLLM, callLLMStream, callLLMWithToolsStream, getLLMStatus, resetLLMHealth, resolveChain } from '@/lib/engines/llm';

const KEYS = ['LLM_CHAIN', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_MODEL', 'GROQ_API_KEY', 'GROQ_MODEL', 'OPENROUTER_API_KEY',
  'OPENROUTER_MODEL', 'LLM_PROVIDER', 'LLM_MODEL', 'LLM_API_KEY', 'LLM_API_BASE', 'LLM_TIMEOUT_MS', 'LLM_CLOUD_TIMEOUT_MS'];
const saved: Record<string, string | undefined> = {};

function apiError(status: number, msg = 'boom') {
  return Object.assign(new Error(msg), { statusCode: status });
}
const ok = (text: string) => ({ text });

beforeEach(() => {
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  resetLLMHealth();
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  jest.restoreAllMocks();
});

function fullChain() {
  process.env.LLM_CHAIN = 'google,groq,openrouter,custom';
  process.env.GOOGLE_API_KEY = 'g';
  process.env.GROQ_API_KEY = 'q';
  process.env.GROQ_MODEL = 'm1,m2';
  process.env.OPENROUTER_API_KEY = 'o';
  process.env.LLM_PROVIDER = 'openai-compatible';
  process.env.LLM_API_BASE = 'http://127.0.0.1:8000/v1';
  process.env.LLM_MODEL = 'local';
}

describe('resolveChain', () => {
  it('skips providers without keys and keeps the configured order', () => {
    process.env.LLM_CHAIN = 'google,groq,openrouter';
    process.env.GROQ_API_KEY = 'q';
    process.env.OPENROUTER_API_KEY = 'o';
    // Groq's preset lists two verified models, each its own fallback step.
    expect(resolveChain().map((e) => e.id)).toEqual(['groq:qwen/qwen3.8-27b', 'groq:openai/gpt-oss-120b', 'openrouter:google/gemini-3.5-flash-lite']);
  });

  it('expands comma-separated models into separate steps and uses the pinned defaults', () => {
    fullChain();
    expect(resolveChain().map((e) => e.id)).toEqual([
      'google:gemini-3.5-flash-lite', 'groq:m1', 'groq:m2', 'openrouter:google/gemini-3.5-flash-lite', 'custom:local',
    ]);
  });

  it('without LLM_CHAIN behaves like the original single-provider config', () => {
    process.env.LLM_PROVIDER = 'openai-compatible';
    process.env.LLM_API_BASE = 'http://x/v1';
    process.env.LLM_MODEL = 'foo';
    process.env.GROQ_API_KEY = 'ignored-without-chain';
    expect(resolveChain().map((e) => e.id)).toEqual(['custom:foo']);
  });

  it('throws a helpful error when nothing is configured', () => {
    expect(() => resolveChain()).toThrow(/No LLM provider is configured/);
  });

  it('never exposes API keys in status', () => {
    fullChain();
    expect(JSON.stringify(getLLMStatus())).not.toMatch(/"(g|q|o)"/);
  });
});

describe('callLLM fallback', () => {
  it('uses the first provider when it works', async () => {
    fullChain();
    mockGenerateText.mockResolvedValue(ok('hello'));
    expect(await callLLM('s', 'u')).toBe('hello');
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    expect(mockGenerateText.mock.calls[0][0].model.id).toBe('google:gemini-3.5-flash-lite');
  });

  it('falls through 429 → 500 → timeout to a later provider', async () => {
    fullChain();
    mockGenerateText
      .mockRejectedValueOnce(apiError(429, 'rate limited'))
      .mockRejectedValueOnce(apiError(500, 'server error'))
      .mockResolvedValueOnce(ok('from m2'));
    expect(await callLLM('s', 'u')).toBe('from m2');
    expect(mockGenerateText.mock.calls.map((c) => c[0].model.id)).toEqual([
      'google:gemini-3.5-flash-lite', 'groq:m1', 'groq:m2',
    ]);
  });

  it('treats an empty reply as a failure and moves on', async () => {
    fullChain();
    mockGenerateText.mockResolvedValueOnce(ok('   ')).mockResolvedValueOnce(ok('real answer'));
    expect(await callLLM('s', 'u')).toBe('real answer');
  });

  it('puts a failed provider in cooldown so the next call skips it', async () => {
    fullChain();
    mockGenerateText.mockRejectedValueOnce(apiError(401, 'bad key')).mockResolvedValue(ok('ok'));
    await callLLM('s', 'u');           // google fails (401 → 5 min cooldown), groq:m1 answers
    mockGenerateText.mockClear();
    await callLLM('s', 'u');
    expect(mockGenerateText.mock.calls[0][0].model.id).toBe('groq:m1');
    const g = getLLMStatus().find((e) => e.provider === 'google')!;
    expect(g.state).toBe('cooling-down');
    expect(g.lastError).toMatch(/bad key/);
  });

  it('does not penalise a provider for a 400 (bad request)', async () => {
    fullChain();
    mockGenerateText.mockRejectedValueOnce(apiError(400, 'bad request')).mockResolvedValue(ok('ok'));
    await callLLM('s', 'u');
    expect(getLLMStatus().find((e) => e.provider === 'google')!.state).toBe('ready');
  });

  it('still tries cooling-down providers as a last resort, and reports all failures', async () => {
    process.env.LLM_CHAIN = 'groq';
    process.env.GROQ_API_KEY = 'q';
    process.env.GROQ_MODEL = 'qwen/qwen3.8-27b';
    mockGenerateText.mockRejectedValue(apiError(503, 'down'));
    await expect(callLLM('s', 'u')).rejects.toThrow(/All LLM providers failed.*groq:qwen\/qwen3\.8-27b: down/);
    mockGenerateText.mockResolvedValueOnce(ok('recovered'));
    expect(await callLLM('s', 'u')).toBe('recovered'); // single provider in cooldown is still attempted
  });

  it('disables SDK-level retries on all but the last provider so failover is immediate', async () => {
    fullChain();
    mockGenerateText.mockRejectedValue(apiError(500));
    await expect(callLLM('s', 'u')).rejects.toThrow();
    const retries = mockGenerateText.mock.calls.map((c) => c[0].maxRetries);
    expect(retries.slice(0, -1).every((r: number) => r === 0)).toBe(true);
    expect(retries[retries.length - 1]).toBe(1);
  });
});

describe('streaming fallback', () => {
  function stream(chunks: string[], failAfter?: Error) {
    return {
      textStream: (async function* () {
        for (const c of chunks) yield c;
        if (failAfter) throw failAfter;
      })(),
      text: Promise.resolve(chunks.join('')),
      toolCalls: Promise.resolve([]),
    };
  }

  it('fails over when a provider errors before the first token', async () => {
    fullChain();
    mockStreamText
      .mockReturnValueOnce(stream([], apiError(500)))
      .mockReturnValueOnce(stream(['he', 'llo']));
    let out = '';
    for await (const c of callLLMStream('s', 'u')) out += c;
    expect(out).toBe('hello');
    expect(mockStreamText.mock.calls[1][0].model.id).toBe('groq:m1');
  });

  it('does NOT switch providers once text has been streamed', async () => {
    fullChain();
    mockStreamText.mockReturnValueOnce(stream(['partial'], apiError(500, 'cut off')));
    const got: string[] = [];
    await expect((async () => { for await (const c of callLLMStream('s', 'u')) got.push(c); })()).rejects.toThrow(/cut off/);
    expect(got).toEqual(['partial']);
    expect(mockStreamText).toHaveBeenCalledTimes(1);
  });

  it('tool stream: fails over before output, and a user abort is not a provider failure', async () => {
    fullChain();
    mockStreamText.mockReturnValueOnce(stream([], apiError(429))).mockReturnValueOnce(stream(['ok']));
    const seen: string[] = [];
    const r = await callLLMWithToolsStream('s', [], {}, { onText: (d) => seen.push(d) });
    expect(r.text).toBe('ok');
    expect(seen).toEqual(['ok']);

    const ctrl = new AbortController();
    ctrl.abort();
    mockStreamText.mockClear();
    mockStreamText.mockReturnValueOnce(stream([], Object.assign(new Error('aborted'), { name: 'AbortError' })));
    await expect(callLLMWithToolsStream('s', [], {}, { signal: ctrl.signal })).rejects.toThrow(/aborted/);
    expect(mockStreamText).toHaveBeenCalledTimes(1); // no failover on user abort
  });
});

describe('provider quirks', () => {
  it('a bad-key error reported as HTTP 400 still puts the provider in cooldown (by message)', async () => {
    fullChain();
    mockGenerateText.mockRejectedValueOnce(apiError(400, 'API key not valid. Please pass a valid API key.')).mockResolvedValue(ok('ok'));
    await callLLM('s', 'u');
    expect(getLLMStatus().find((e) => e.provider === 'google')!.state).toBe('cooling-down');
  });

  it('OpenAI-compatible endpoints go through @ai-sdk/openai-compatible with their own name and base URL', async () => {
    process.env.LLM_CHAIN = 'groq';
    process.env.GROQ_API_KEY = 'q';
    mockGenerateText.mockResolvedValue(ok('x'));
    await callLLM('s', 'u');
    expect(mockCompat).toHaveBeenCalledWith(expect.objectContaining({ name: 'groq', baseURL: 'https://api.groq.com/openai/v1' }));
    expect(mockGenerateText.mock.calls[0][0].instructions).toBe('s');
  });

  it('JSON calls use structured output; compatible endpoints also get the schema in the instructions', async () => {
    fullChain();
    mockGenerateText
      .mockRejectedValueOnce(apiError(500))            // google
      .mockResolvedValueOnce({ output: { a: 1 } });    // groq:m1
    const schema = { type: SchemaType.OBJECT, properties: { a: { type: SchemaType.NUMBER } } } as never;
    expect(await callLLMJSON('s', 'u', schema)).toEqual({ a: 1 });
    const [googleCall, groqCall] = mockGenerateText.mock.calls.map(c => c[0]);
    expect(googleCall.output.kind).toBe('object');
    expect(googleCall.instructions).toBe('s');
    expect(groqCall.instructions).toMatch(/^s\n\nRespond with only a JSON value that matches this JSON Schema:\n\{"type":"object"/);
  });
});

describe('rate limit handling', () => {
  beforeEach(() => { process.env.GROQ_MODEL = 'only-one'; });
  it('waits for the provider-advised delay and retries the chain when everything is rate limited', async () => {
    process.env.LLM_CHAIN = 'groq';
    process.env.GROQ_API_KEY = 'q';
    mockGenerateText
      .mockRejectedValueOnce(apiError(429, 'Rate limit reached ... Please try again in 0.05s. Need more tokens?'))
      .mockResolvedValueOnce(ok('after waiting'));
    const t0 = Date.now();
    expect(await callLLM('s', 'u')).toBe('after waiting');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    expect(mockGenerateText).toHaveBeenCalledTimes(2);
  });

  it('fails fast when the advised wait is long', async () => {
    process.env.LLM_CHAIN = 'groq';
    process.env.GROQ_API_KEY = 'q';
    mockGenerateText.mockRejectedValue(apiError(429, 'Rate limit reached. Please try again in 2m30s.'));
    await expect(callLLM('s', 'u')).rejects.toThrow(/All LLM providers failed/);
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
  });

  it('sets the cooldown from the retry hint instead of a flat minute', async () => {
    fullChain();
    mockGenerateText.mockRejectedValueOnce(apiError(429, 'Rate limit. Please try again in 3.2s')).mockResolvedValue(ok('ok'));
    await callLLM('s', 'u');
    const g = getLLMStatus().find((e) => e.provider === 'google')!;
    expect(g.state).toBe('cooling-down');
    expect(g.cooldownSeconds).toBeLessThanOrEqual(5);
  });

  it('streams also retry after a short rate-limit wait', async () => {
    process.env.LLM_CHAIN = 'groq';
    process.env.GROQ_API_KEY = 'q';
    const failing = { textStream: (async function* () { throw apiError(429, 'Rate limit. try again in 0.05s'); })() };
    const good = { textStream: (async function* () { yield 'hi'; })() };
    mockStreamText.mockReturnValueOnce(failing).mockReturnValueOnce(good);
    let out = '';
    for await (const c of callLLMStream('s', 'u')) out += c;
    expect(out).toBe('hi');
  });
});
