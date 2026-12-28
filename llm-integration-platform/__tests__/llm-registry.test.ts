/** @jest-environment node */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveChain, getAdminState, applyConfigPatch, encryptKey, decryptKey, buildModel, listRemoteModels, loadStoredConfig } from '@/lib/llm/registry';

const KEYS = Object.keys(process.env).filter(k => /^(LLM_|GROQ_|OPENROUTER_|GOOGLE_|GEMINI_|OPENAI_|ANTHROPIC_|AI_GATEWAY_|DEEPSEEK_|TOGETHER_)/.test(k));
const saved: Record<string, string | undefined> = {};
let dir: string;

beforeEach(() => {
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-llm-'));
  process.env.LLM_CONFIG_PATH = path.join(dir, 'llm-providers.json');
  process.env.AUTH_SECRET = 'x'.repeat(64);
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (/^(LLM_|GROQ_|OPENROUTER_|GOOGLE_|OPENAI_|ANTHROPIC_|AI_GATEWAY_|DEEPSEEK_|MY_)/.test(k)) delete process.env[k];
  for (const k of KEYS) if (saved[k] !== undefined) process.env[k] = saved[k];
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('provider resolution from the environment', () => {
  it('presets need only a key; models default where verified', () => {
    process.env.LLM_CHAIN = 'groq,openai';
    process.env.GROQ_API_KEY = 'gsk_test1234';
    process.env.OPENAI_API_KEY = 'sk-test';          // no default model for OpenAI → skipped until one is set
    expect(resolveChain().map(e => e.id)).toEqual(['groq:qwen/qwen3.8-27b', 'groq:openai/gpt-oss-120b']);
    process.env.OPENAI_MODEL = 'gpt-test-mini';
    expect(resolveChain().map(e => e.id)).toContain('openai:gpt-test-mini');
  });

  it('any new provider works by name with LLM_<NAME>_* variables (no code change)', () => {
    process.env.LLM_CHAIN = 'my-vllm';
    process.env.LLM_MY_VLLM_TYPE = 'openai-compatible';
    process.env.LLM_MY_VLLM_BASE_URL = 'http://gpu-box:8000/v1';
    process.env.LLM_MY_VLLM_API_KEY = 'k';
    process.env.LLM_MY_VLLM_MODEL = 'org/model-a, org/model-b';
    const chain = resolveChain();
    expect(chain.map(e => e.id)).toEqual(['my-vllm:org/model-a', 'my-vllm:org/model-b']);
    expect(chain[0]).toMatchObject({ kind: 'openai-compatible', baseURL: 'http://gpu-box:8000/v1' });
  });

  it('every API style builds a real AI SDK model', () => {
    for (const kind of ['openai', 'anthropic', 'google', 'gateway', 'openai-compatible'] as const) {
      const m = buildModel({ id: `x:${kind}`, provider: 'x', kind, model: 'm', apiKey: 'k', baseURL: kind === 'openai-compatible' ? 'http://h/v1' : undefined });
      expect(m).toBeTruthy();
    }
  });

  it('legacy "custom" (LLM_PROVIDER/LLM_MODEL/LLM_API_BASE) still works, keyless for local servers', () => {
    process.env.LLM_PROVIDER = 'openai-compatible';
    process.env.LLM_API_BASE = 'http://127.0.0.1:8000/v1';
    process.env.LLM_MODEL = 'local-model';
    expect(resolveChain()).toEqual([expect.objectContaining({ id: 'custom:local-model', apiKey: 'not-needed' })]);
  });

  it('helpful error when nothing is usable', () => {
    process.env.LLM_CHAIN = 'groq';
    expect(() => resolveChain()).toThrow(/No LLM provider is configured/);
  });
});

describe('admin changes (hot-reloaded, encrypted)', () => {
  it('stores keys encrypted, never returns them, and applies without restart', () => {
    process.env.LLM_CHAIN = 'groq';
    process.env.GROQ_API_KEY = 'gsk_env_key_abcd';
    expect(resolveChain()[0].apiKey).toBe('gsk_env_key_abcd');

    applyConfigPatch({ providers: { deepseek: { apiKey: 'sk-deepseek-secret-WXYZ', models: ['deepseek-test'] } }, chain: ['deepseek', 'groq'] }, 'admin@test');
    const raw = fs.readFileSync(process.env.LLM_CONFIG_PATH!, 'utf8');
    expect(raw).not.toContain('sk-deepseek-secret');
    expect((fs.statSync(process.env.LLM_CONFIG_PATH!).mode & 0o777).toString(8)).toBe('600');
    expect(resolveChain().map(e => e.id)).toEqual(['deepseek:deepseek-test', 'groq:qwen/qwen3.8-27b', 'groq:openai/gpt-oss-120b']);
    expect(resolveChain()[0]).toMatchObject({ kind: 'openai-compatible', baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk-deepseek-secret-WXYZ' });

    const state = JSON.stringify(getAdminState());
    expect(state).not.toContain('sk-deepseek-secret');
    expect(state).not.toContain('gsk_env_key');
    const ds = getAdminState().providers.find(p => p.name === 'deepseek')!;
    expect(ds).toMatchObject({ keyHint: '…WXYZ', keySource: 'admin', usable: true, inChain: true });
  });

  it('disable, reset chain to .env, remove stored key', () => {
    process.env.LLM_CHAIN = 'groq';
    process.env.GROQ_API_KEY = 'gsk_env';
    applyConfigPatch({ providers: { groq: { enabled: false } } }, 'a');
    expect(() => resolveChain()).toThrow();
    applyConfigPatch({ providers: { groq: { enabled: true, apiKey: 'gsk_admin' } } }, 'a');
    expect(resolveChain()[0].apiKey).toBe('gsk_admin');
    applyConfigPatch({ providers: { groq: { apiKey: null } } }, 'a');
    expect(resolveChain()[0].apiKey).toBe('gsk_env');
    applyConfigPatch({ chain: ['custom'] }, 'a');
    expect(getAdminState().chainSource).toBe('admin');
    applyConfigPatch({ chain: null }, 'a');
    expect(getAdminState().chainSource).toBe('env');
  });

  it('a changed AUTH_SECRET makes stored keys unusable (and says so), never garbage', () => {
    process.env.LLM_CHAIN = 'deepseek';
    applyConfigPatch({ providers: { deepseek: { apiKey: 'sk-1', models: ['m'] } } }, 'a');
    process.env.AUTH_SECRET = 'y'.repeat(64);
    expect(() => resolveChain()).toThrow(/No LLM provider/);
    expect(getAdminState().providers.find(p => p.name === 'deepseek')!.problem).toMatch(/AUTH_SECRET changed/);
  });

  it('rejects invalid input', () => {
    expect(() => applyConfigPatch({ providers: { 'Bad Name': {} } }, 'a')).toThrow(/invalid provider name/);
    expect(() => applyConfigPatch({ providers: { x: { type: 'evil' as never } } }, 'a')).toThrow(/invalid type/);
    expect(() => applyConfigPatch({ providers: { x: { baseURL: 'file:///etc/passwd' } } }, 'a')).toThrow(/http/);
    expect(() => applyConfigPatch({ providers: { x: { baseURL: 'https://user:pw@h/v1' } } }, 'a')).toThrow(/credentials/);
    expect(() => applyConfigPatch({ providers: { x: { models: ['has space'] } } }, 'a')).toThrow(/model id/);
    expect(() => applyConfigPatch({ chain: ['nope-not-defined'] }, 'a')).toThrow(/unknown provider/);
  });

  it('survives a corrupt config file (falls back to env) and hot-reloads a fixed one', () => {
    process.env.LLM_CHAIN = 'groq';
    process.env.GROQ_API_KEY = 'gsk';
    fs.writeFileSync(process.env.LLM_CONFIG_PATH!, '{not json');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(resolveChain()[0].provider).toBe('groq');
    fs.writeFileSync(process.env.LLM_CONFIG_PATH!, JSON.stringify({ version: 1, providers: { groq: { models: ['only-this'] } } }));
    fs.utimesSync(process.env.LLM_CONFIG_PATH!, new Date(), new Date(Date.now() + 5000)); // ensure new mtime
    expect(loadStoredConfig().providers.groq.models).toEqual(['only-this']);
    expect(resolveChain().map(e => e.id)).toEqual(['groq:only-this']);
  });

  it('encryption round-trips and detects tampering', () => {
    const e = encryptKey('secret');
    expect(decryptKey(e)).toBe('secret');
    const parts = e.split(':'); parts[3] = Buffer.from('tampered').toString('base64');
    expect(() => decryptKey(parts.join(':'))).toThrow();
  });
});

describe('live model discovery', () => {
  it('reads the OpenAI-style /models list for compatible providers', async () => {
    process.env.GROQ_API_KEY = 'gsk';
    const fake = (async (url: string, init: { headers: Record<string, string> }) => {
      expect(url).toBe('https://api.groq.com/openai/v1/models');
      expect(init.headers.Authorization).toBe('Bearer gsk');
      return new Response(JSON.stringify({ data: [{ id: 'b-model' }, { id: 'a-model' }] }));
    }) as unknown as typeof fetch;
    expect(await listRemoteModels('groq', fake)).toEqual(['a-model', 'b-model']);
  });
  it('reads Anthropic and Google model lists with their own auth headers', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant';
    process.env.GOOGLE_API_KEY = 'AIza';
    const fake = (async (url: string, init: { headers: Record<string, string> }) => {
      if (url.includes('anthropic')) { expect(init.headers['x-api-key']).toBe('sk-ant'); return new Response(JSON.stringify({ data: [{ id: 'claude-x' }] })); }
      expect(init.headers['x-goog-api-key']).toBe('AIza');
      return new Response(JSON.stringify({ models: [{ name: 'models/gemini-x', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }] }));
    }) as unknown as typeof fetch;
    expect(await listRemoteModels('anthropic', fake)).toEqual(['claude-x']);
    expect(await listRemoteModels('google', fake)).toEqual(['gemini-x']);
  });
});
