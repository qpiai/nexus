import { recommendLocal, parseParamsB, bitsOf } from '@/lib/local-recommend';
import type { DeviceProfile } from '@/lib/device-profile';

const laptop: DeviceProfile = { os: 'windows', arch: 'x64', formFactor: 'laptop', ramTotalGB: 22.8, ramFreeGB: 4.4, gpus: [{ name: 'AMD Radeon(TM) Graphics', vramGB: 12.2, vramFreeGB: 11.5 }], unifiedMemory: false, measuredAt: Date.now() };
const files = [
  { file: 'LFM2.5-350M-Q4_K_M.gguf', sizeMB: 218, method: 'GGUF' },
  { file: 'LFM2.5-2.6B-QAD-Q4_0.gguf', sizeMB: 1520, method: 'GGUF' },
  { file: 'LFM2.5-8B-A1B-Q5_K_M.gguf', sizeMB: 5750, method: 'GGUF' },
  { file: 'thing-awq-4bit', sizeMB: 900, method: 'AWQ' },
];

describe('parse', () => {
  it('reads params and bits', () => {
    expect(parseParamsB('LFM2.5-350M-Q4_K_M.gguf').total).toBeCloseTo(0.35);
    expect(parseParamsB('LFM2.5-8B-A1B-Q5_K_M.gguf')).toEqual({ total: 8, active: 1 });
    expect(bitsOf('x-Q5_K_M.gguf')).toBe(5); expect(bitsOf('x-Q8_0.gguf')).toBe(8);
  });
});
describe('recommendLocal', () => {
  it('does not count an integrated GPU as extra memory; refuses what the free RAM cannot hold', () => {
    const r = recommendLocal(files, laptop);
    expect(r.get('LFM2.5-8B-A1B-Q5_K_M.gguf')!.verdict).toBe('too_big');
    expect(r.get('LFM2.5-8B-A1B-Q5_K_M.gguf')!.placement).toBe('cpu');
  });
  it('marks exactly one best, the highest-quality safe option', () => {
    const r = recommendLocal(files, laptop);
    const best = Array.from(r.entries()).filter(([, v]) => v.verdict === 'best');
    expect(best).toHaveLength(1);
    expect(best[0][0]).toBe('LFM2.5-2.6B-QAD-Q4_0.gguf');
  });
  it('skips non-GGUF and uses a discrete GPU when it fits', () => {
    const gpu = { ...laptop, ramTotalGB: 32, ramFreeGB: 20, gpus: [{ name: 'NVIDIA RTX 4070', vramGB: 12, vramFreeGB: 11 }] };
    const r = recommendLocal(files, gpu);
    expect(r.has('thing-awq-4bit')).toBe(false);
    expect(r.get('LFM2.5-8B-A1B-Q5_K_M.gguf')!.placement).toBe('gpu');
    expect(r.get('LFM2.5-8B-A1B-Q5_K_M.gguf')!.verdict).toBe('best');
  });
  it('marks at most three picks: one best and two alternatives', () => {
    const many = [100, 200, 300, 400, 500, 600].map((mb, i) => ({ file: `m${i}-${i + 1}B-Q4_K_M.gguf`, sizeMB: mb, method: 'GGUF' }));
    const roomy = { ...laptop, ramTotalGB: 64, ramFreeGB: 60 };
    const r = Array.from(recommendLocal(many, roomy).values());
    expect(r.filter((v) => v.pick).map((v) => v.pick).sort()).toEqual([1, 2, 3]);
    expect(r.filter((v) => v.verdict === 'best')).toHaveLength(1);
    expect(r.find((v) => v.pick === 1)!.quality).toBeGreaterThanOrEqual(Math.max(...r.filter((v) => v.pick && v.pick > 1).map((v) => v.quality)));
  });
  it('no recommendation when nothing fits', () => {
    const tiny = { ...laptop, ramTotalGB: 1, ramFreeGB: 0.5 };
    expect(Array.from(recommendLocal(files, tiny).values()).some((v) => v.verdict === 'best')).toBe(false);
  });
});
