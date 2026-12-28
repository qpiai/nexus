/** @jest-environment node */
import { createJob, jobToDevicePayload, sanitizeResult, LIMITS } from '@/lib/device-jobs';

describe('remote jobs with pictures and engine settings', () => {
  const base = { userId: 'u', deviceId: 'd', kind: 'eval' as const, params: { maxTokens: 64, temperature: 0 } };

  it('hands the device pictures, the vision add-on source and the engine settings', () => {
    const job = createJob({
      ...base, model: 'm.gguf',
      projectorSource: { url: '/api/quantization/download?file=m.gguf&projector=1', sha256: 'a'.repeat(64), size: 1 },
      engine: { threads: 4, ctx: 4096, kv: 'q8_0', flash: 1 },
      items: [{ id: 'p1', prompt: 'What colour is the square?', image: 'QUJD', expectContains: 'blue' }],
    });
    const payload = jobToDevicePayload(job) as Record<string, unknown>;
    expect((payload.items as Array<{ image?: string }>)[0].image).toBe('QUJD');
    expect(payload.engine).toEqual({ threads: 4, ctx: 4096, kv: 'q8_0', flash: 1 });
    expect((payload.projectorSource as { url: string }).url).toContain('projector=1');
  });

  it('keeps the prefill time and engine description the device reports (they used to be dropped)', () => {
    const r = sanitizeResult({ id: 'x', output: 'ok', tokensPerSec: 30, promptTokens: 1200, completionTokens: 5, latencyMs: 900, promptMs: 410.4, generationMs: 160, engine: 'threads=4 ctx=8192 batch=512', cpuUsage: 0, memoryUsage: 50, temperature: 33 });
    expect(r.promptMs).toBeCloseTo(410.4);
    expect(r.generationMs).toBe(160);
    expect(r.engine).toContain('threads=4');
  });

  it('has limits that keep one test small', () => {
    expect(LIMITS.maxImageChars).toBeLessThanOrEqual(300_000);
    expect(LIMITS.maxImages).toBeGreaterThan(20);
  });
});
