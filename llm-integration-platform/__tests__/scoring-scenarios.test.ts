/**
 * Golden device scenarios for the deterministic scorer (Phase 0).
 * They lock in the fixes for the "16-bit FP16 DeepSeek-R1 1.5B on a 16 GB + RTX 4060 laptop" bug.
 */
import { scoreAllModels, estimateMemoryGB } from '@/lib/model-scoring';
import { SUPPORTED_MODELS, RAM_SAFETY_FACTOR, VRAM_SAFETY_FACTOR } from '@/lib/constants';
import { NEXUS_LLAMA_CPP_ARCHS, NEXUS_LLAMA_CPP_BUILD, runtimeRejection, runtimeFor, RUNTIMES } from '@/lib/runtime-profiles';
import type { DeviceInput } from '@/lib/types';

const laptop: DeviceInput = { deviceName: 'Windows gaming laptop', ramGB: 16, gpuInfo: 'NVIDIA RTX 4060 8GB', storageGB: 512, deviceType: 'laptop', gpuVRAMGB: 8 };
const phone: DeviceInput = { deviceName: 'Galaxy S24', ramGB: 8, gpuInfo: '', storageGB: 256, deviceType: 'mobile' };
const mac: DeviceInput = { deviceName: 'MacBook Pro M3', ramGB: 18, gpuInfo: 'Apple M3 Pro', storageGB: 512, deviceType: 'laptop' };
const pi: DeviceInput = { deviceName: 'Raspberry Pi 5', ramGB: 8, gpuInfo: '', storageGB: 64, deviceType: 'edge' };
const server: DeviceInput = { deviceName: 'GPU server', ramGB: 256, gpuInfo: 'NVIDIA A100 80GB', storageGB: 2000, deviceType: 'server', gpuVRAMGB: 80 };

describe('scoring scenarios', () => {
  it('laptop 16 GB + RTX 4060: recommends a ~8-10B model at 4-bit that runs fully on the GPU (not a 1.5B at FP16)', () => {
    const top = scoreAllModels(laptop, 'general')[0];
    expect(top.paramB).toBeGreaterThanOrEqual(7);
    expect(top.bitsPerWeight).toBeGreaterThanOrEqual(4);
    expect(top.bitsPerWeight).toBeLessThanOrEqual(8);
    expect(top.runMode).toBe('gpu');
    expect(top.estimatedMemoryGB).toBeLessThanOrEqual(8 * VRAM_SAFETY_FACTOR);
  });

  it('a small model at FP16 never beats a larger model at 4-bit on the same GPU', () => {
    const fits = scoreAllModels(laptop, 'general');
    const ds15 = fits.findIndex(f => f.modelName === 'DeepSeek-R1 1.5B');
    expect(ds15).toBeGreaterThan(5);
  });

  it('agents/tool-calling task puts a tool-capable model first', () => {
    const top = scoreAllModels(laptop, 'coding', { wantsTools: true, wantsCoding: true })[0];
    const model = SUPPORTED_MODELS.find(m => m.name === top.modelName)!;
    expect(model.capabilities).toContain('tools');
  });

  it('vision task only returns image-capable models', () => {
    const fits = scoreAllModels(laptop, 'multimodal', { wantsVision: true });
    expect(fits.length).toBeGreaterThan(0);
    for (const f of fits) {
      const m = SUPPORTED_MODELS.find(x => x.name === f.modelName)!;
      expect(m.isVLM || (m.capabilities ?? []).includes('vision')).toBe(true);
    }
  });

  it('long-context requirement removes models with smaller windows and plans memory for it', () => {
    const fits = scoreAllModels(laptop, 'general', { minContext: 32768 });
    for (const f of fits) {
      const m = SUPPORTED_MODELS.find(x => x.name === f.modelName)!;
      expect(m.contextLength ?? 0).toBeGreaterThanOrEqual(32768);
      expect(f.contextTokens).toBeGreaterThanOrEqual(32768);
    }
  });

  it('phone 8 GB: a 2-4B model at >= 4-bit, comfortably inside the RAM budget', () => {
    const top = scoreAllModels(phone, 'general')[0];
    expect(top.paramB).toBeGreaterThanOrEqual(1.5);
    expect(top.paramB).toBeLessThanOrEqual(5);
    expect(top.bitsPerWeight).toBeGreaterThanOrEqual(4);
    expect(top.method).toBe('GGUF');
  });

  it('Apple Silicon may get MLX; non-Apple devices never do', () => {
    expect(scoreAllModels(mac, 'general').some(f => f.method === 'MLX')).toBe(true);
    for (const d of [laptop, phone, pi]) expect(scoreAllModels(d, 'general').some(f => f.method === 'MLX')).toBe(false);
  });

  it('client devices only get GGUF/MLX (AWQ/GPTQ/FP16 need the server runtime)', () => {
    for (const d of [laptop, phone, pi, mac]) {
      for (const f of scoreAllModels(d, 'general')) expect(['GGUF', 'MLX']).toContain(f.method);
    }
  });

  it('never recommends a 2-bit build', () => {
    for (const d of [laptop, phone, pi, mac, server]) {
      for (const f of scoreAllModels(d, 'general')) expect(f.bitsPerWeight === 1 || f.bitsPerWeight >= 3).toBe(true);
    }
  });

  it('safety margin: every recommendation fits within 70% of device RAM', () => {
    for (const d of [laptop, phone, pi, mac, server]) {
      for (const f of scoreAllModels(d, 'general')) {
        expect(f.estimatedMemoryGB).toBeLessThanOrEqual(d.ramGB * RAM_SAFETY_FACTOR + 1e-9);
      }
    }
  });

  it('runtime gate: client devices never get architectures the client llama.cpp cannot load', () => {
    // Current client (b11972) loads gemma4 and lfm3; NVIDIA's "dory" still isn't supported anywhere.
    expect(NEXUS_LLAMA_CPP_ARCHS.has('gemma4')).toBe(true);
    expect(NEXUS_LLAMA_CPP_ARCHS.has('lfm3')).toBe(true);
    expect(NEXUS_LLAMA_CPP_ARCHS.has('dory')).toBe(false);
    for (const d of [laptop, phone, pi, mac]) {
      for (const f of scoreAllModels(d, 'general')) {
        const m = SUPPORTED_MODELS.find(x => x.name === f.modelName)!;
        expect(NEXUS_LLAMA_CPP_ARCHS.has(m.ggufArch!)).toBe(true);
      }
    }
    expect(runtimeRejection(RUNTIMES.nexusLlamaCpp, 'GGUF', 'dory')).toMatch(/newer llama.cpp/);
    expect(runtimeRejection(RUNTIMES.nexusLlamaCpp, 'GGUF', undefined)).toMatch(/unknown/);
    expect(runtimeRejection(RUNTIMES.nexusLlamaCpp, 'AWQ', 'llama')).toMatch(/cannot run AWQ/);
    expect(runtimeRejection(RUNTIMES.server, 'FP8', 'anything')).toBeNull();
  });

  it('older app installs (legacy b8533) still never get gemma4/lfm3', () => {
    const legacy = runtimeFor({ deviceType: 'laptop', isAppleSilicon: false }, { registered: true });
    expect(legacy.archs instanceof Set && legacy.archs.has('lfm3')).toBe(false);
    for (const f of scoreAllModels(laptop, 'general', {}, legacy)) {
      const m = SUPPORTED_MODELS.find(x => x.name === f.modelName)!;
      expect(['gemma4', 'lfm3', 'minicpm5']).not.toContain(m.ggufArch);
    }
  });

  it('a device is judged by the runtime it reported', () => {
    const t = { deviceType: 'desktop', isAppleSilicon: false };
    const exact = runtimeFor(t, { registered: true, runtime: { build: 'b99999', archs: ['llama', 'qwen35'] } });
    expect(runtimeRejection(exact, 'GGUF', 'qwen35')).toBeNull();
    expect(runtimeRejection(exact, 'GGUF', 'lfm3')).toMatch(/does not support/);
    const buildOnly = runtimeFor(t, { registered: true, runtime: { build: NEXUS_LLAMA_CPP_BUILD } }); // Android
    expect(runtimeRejection(buildOnly, 'GGUF', 'lfm3')).toBeNull();
    const unknownBuild = runtimeFor(t, { registered: true, runtime: { build: 'b1' } });
    expect(runtimeRejection(unknownBuild, 'GGUF', 'lfm3')).toMatch(/does not support/);
  });

  it('server picks a large model at high precision on the GPU', () => {
    const top = scoreAllModels(server, 'general')[0];
    expect(top.paramB).toBeGreaterThanOrEqual(20);
    expect(top.runMode).toBe('gpu');
  });

  it('MoE speed uses active parameters but memory uses total parameters', () => {
    const moe = SUPPORTED_MODELS.find(m => m.name === 'LFM2.5 8B-A1B (MoE)')!;
    const f = scoreAllModels(mac, 'general').find(x => x.modelName === moe.name)!;
    expect(f.estimatedMemoryGB).toBeGreaterThanOrEqual(estimateMemoryGB(moe.paramB!, f.quantization, 1024) - 0.01);
    expect(f.activeParamsB).toBe(moe.activeParamB);
  });

  it('every catalog model declares its GGUF architecture', () => {
    for (const m of SUPPORTED_MODELS.filter(x => x.modelType === 'LLM' || x.modelType === 'VLM')) expect(m.ggufArch).toBeTruthy();
  });
});

describe('GPU memory awareness', () => {
  const { lookupGPUVRAM } = require('@/lib/constants');
  const { buildHardwareProfile } = require('@/lib/model-scoring');
  it('knows common GPUs and uses the smaller laptop variant', () => {
    expect(lookupGPUVRAM('NVIDIA RTX 4090', 'desktop')).toBe(24);
    expect(lookupGPUVRAM('NVIDIA RTX 4090', 'laptop')).toBe(16);
    expect(lookupGPUVRAM('RTX 4060 Ti', 'desktop')).toBe(8);
    expect(lookupGPUVRAM('Some unknown GPU', 'desktop')).toBeNull();
  });
  it('an explicit size in the GPU text wins', () => {
    expect(buildHardwareProfile({ deviceName: 'x', ramGB: 32, gpuInfo: 'RTX 4060 Ti 16GB', storageGB: 1, deviceType: 'desktop' }).gpuVRAMGB).toBe(16);
  });
  it('a GPU with unknown memory is never treated as "fits fully on the GPU"', () => {
    const d: DeviceInput = { deviceName: 'x', ramGB: 32, gpuInfo: 'Mystery Accelerator', storageGB: 100, deviceType: 'desktop' };
    for (const f of scoreAllModels(d, 'general')) expect(f.runMode).not.toBe('gpu');
  });
  it('without a VRAM number, "RTX 4060" on a laptop still resolves to 8 GB', () => {
    const d: DeviceInput = { deviceName: 'x', ramGB: 16, gpuInfo: 'NVIDIA RTX 4060', storageGB: 512, deviceType: 'laptop' };
    const top = scoreAllModels(d, 'general')[0];
    expect(top.runMode).toBe('gpu');
    expect(top.estimatedMemoryGB).toBeLessThanOrEqual(8 * VRAM_SAFETY_FACTOR);
  });
});
