/**
 * @jest-environment node
 */
import { suggestModels, verifyProposal } from '@/lib/agent-v2/verify';
import { invoke } from '@/lib/agent-v2/registry';
import { DeviceInput } from '@/lib/types';

const laptop8: DeviceInput = { deviceName: 'laptop', ramGB: 8, gpuInfo: '', storageGB: 256, deviceType: 'laptop', cpuCores: 8 };

describe('catalog names', () => {
  it('finds the Qwen 3.5 0.8B entry from a no-space spelling', () => {
    expect(suggestModels('Qwen3.5-0.8B')).toContain('Qwen 3.5 0.8B');
  });
  it('finds the MoE entry from a short query', () => {
    expect(suggestModels('qwen 3.5 35b')[0]).toBe('Qwen 3.5 35B-A3B (MoE)');
  });
  it('unknown-name violations suggest close catalog names', () => {
    const v = verifyProposal(laptop8, { model: 'Qwen3.5-0.8B', method: 'GGUF', bits: 4 });
    expect(v.valid).toBe(false);
    expect(v.violations[0].message).toContain('"Qwen 3.5 0.8B"');
  });
  it('search_models returns exact names, formats and sizes', async () => {
    const r = await invoke('search_models', { query: 'qwen 3.5 0.8b' }, { baseUrl: 'http://t' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const d = r.data as { matches: { name: string; formats: string[]; paramB: number }[] };
      expect(d.matches[0]).toMatchObject({ name: 'Qwen 3.5 0.8B', paramB: 0.87 }); // verified on Hugging Face
      expect(d.matches[0].formats).toContain('GGUF');
    }
  });
  it('the catalog has no duplicate repositories added by this change', () => {
    // Gemma 3 4B is a pre-existing duplicate and is excluded here.
    const { SUPPORTED_MODELS } = require('@/lib/constants');
    const repos = SUPPORTED_MODELS.map((m: { repoId: string }) => m.repoId).filter((r: string) => r.includes('Qwen3.5'));
    expect(new Set(repos).size).toBe(repos.length);
  });
});
