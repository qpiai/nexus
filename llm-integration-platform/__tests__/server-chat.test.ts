/** @jest-environment node */
import { metricsFromTimings, buildMessages, friendlyServerError } from '@/lib/server-chat';
import { baseModelName, familyHasVision, projectorName, visionInfo } from '@/lib/projectors';
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('chat metrics come from llama-server timings, not the prompt', () => {
  it('reports generated tokens and decode speed exactly', () => {
    const m = metricsFromTimings({ prompt_n: 1500, prompt_ms: 600, predicted_n: 200, predicted_ms: 4000, predicted_per_second: 50, prompt_per_second: 2500, cache_n: 1200 }, 4900, 700, 0, 0);
    expect(m.tokens_generated).toBe(200);          // not 1500 (the old bug reported the prompt length)
    expect(m.tokens_per_sec).toBe(50);
    expect(m.prompt_tokens).toBe(1500);
    expect(m.cached_tokens).toBe(1200);
    expect(m.ttft_ms).toBe(700);
  });
  it('a longer history does not make the reported speed climb', () => {
    const short = metricsFromTimings({ prompt_n: 20, prompt_ms: 10, predicted_n: 300, predicted_ms: 6000 }, 6100, 50, 0, 0);
    const long = metricsFromTimings({ prompt_n: 1800, prompt_ms: 700, predicted_n: 300, predicted_ms: 6000 }, 6800, 750, 0, 0);
    expect(short.tokens_per_sec).toBe(50);
    expect(long.tokens_per_sec).toBe(50);
  });
  it('falls back to counted pieces when timings are missing', () => {
    expect(metricsFromTimings(undefined, 1000, 100, 0, 42).tokens_generated).toBe(42);
  });
});

describe('messages for llama-server', () => {
  it('keeps roles, drops junk, and attaches the image to the last question', () => {
    const out = buildMessages([
      { role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'What is in this picture?' }, { role: 'tool' as never, content: 'x' },
    ], 'AAAA') as Array<{ role: string; content: unknown }>;
    expect(out.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    const last = out[3].content as Array<{ type: string; image_url?: { url: string } }>;
    // picture first, then the question: small vision models (SmolVLM) only read the picture in this order
    expect(last[0].image_url?.url).toBe('data:image/jpeg;base64,AAAA');
    expect(last[1]).toEqual({ type: 'text', text: 'What is in this picture?' });
  });
  it('passes data: URLs through unchanged', () => {
    const out = buildMessages([{ role: 'user', content: 'x' }], 'data:image/png;base64,BBBB') as Array<{ content: Array<{ image_url?: { url: string } }> }>;
    expect(out[0].content[0].image_url?.url).toBe('data:image/png;base64,BBBB');
  });
  it('explains errors in plain words', () => {
    expect(friendlyServerError(400, '{"error":{"message":"the request exceeds the available context size"}}')).toMatch(/too long/);
  });
});

describe('vision projectors', () => {
  it('finds the base model name under the quant label', () => {
    expect(baseModelName('Qwen3.5-0.8B-q8_0.gguf')).toBe('Qwen3.5-0.8B');
    expect(baseModelName('Qwen3.5-2B-Q6_K.gguf')).toBe('Qwen3.5-2B');
    expect(baseModelName('gemma-3-4b-it-UD-Q4_K_XL.gguf')).toBe('gemma-3-4b-it');
    expect(baseModelName('LFM2.5-2.6B-QAD-Q4_0.gguf')).toBe('LFM2.5-2.6B');
  });
  it('knows which families have vision add-ons', () => {
    expect(familyHasVision('Qwen3.5-2B-Q6_K.gguf')).toBe(true);
    expect(familyHasVision('gemma-3-4b-it-Q4_K_M.gguf')).toBe(true);
    expect(familyHasVision('gemma-3n-E2B-Q4_K_M.gguf')).toBe(false);
    expect(familyHasVision('LFM2.5-1.2B-Instruct-Q4_K_M.gguf')).toBe(false);
    expect(familyHasVision('Qwen3-4B-Q4_K_M.gguf')).toBe(false);
  });
  it('reports vision only when the projector file is really there', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-proj-'));
    fs.mkdirSync(path.join(root, '_projectors'));
    expect(visionInfo('Qwen3.5-2B-Q6_K.gguf', root)).toEqual({ vision: false, canAddVision: true });
    fs.writeFileSync(path.join(root, '_projectors', projectorName('Qwen3.5-2B-Q6_K.gguf')), 'x');
    expect(visionInfo('Qwen3.5-2B-Q6_K.gguf', root)).toEqual({ vision: true, canAddVision: false });
    fs.rmSync(root, { recursive: true, force: true });
  });
});
