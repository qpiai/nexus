import { parseDownloadRecommendation } from '@/components/pipeline/scout-download';

describe('vision requests carry the vision add-on through to the download', () => {
  it('reads "with vision"', () => {
    const s = parseDownloadRecommendation('DOWNLOAD Qwen3.5 2B Q4_K_M GGUF from unsloth/Qwen3.5-2B-GGUF/Qwen3.5-2B-Q4_K_M.gguf (1.9 GB) with vision');
    expect(s).toMatchObject({ repo: 'unsloth/Qwen3.5-2B-GGUF', file: 'Qwen3.5-2B-Q4_K_M.gguf', sizeGB: 1.9, withProjector: true });
  });
  it('text-only recommendations do not fetch the projector', () => {
    expect(parseDownloadRecommendation('DOWNLOAD LFM2.5 1.2B Q4_K_M GGUF from unsloth/LFM2.5-1.2B-GGUF/LFM2.5-1.2B-Q4_K_M.gguf (0.7 GB)')?.withProjector).toBe(false);
  });
});
