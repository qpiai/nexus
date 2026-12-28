import { VISION_MODELS, fitVisionModels, visionModelById } from '@/lib/vision-models';
import { TRUSTED_QUANTIZERS } from '@/lib/scout/config';

describe('vision models for phones', () => {
  it('lists only trusted-publisher GGUF files (the same publishers the server downloader trusts)', () => {
    for (const m of VISION_MODELS) {
      expect((TRUSTED_QUANTIZERS as readonly string[]).includes(m.repo.split('/')[0])).toBe(true);
      expect(m.file.endsWith('.gguf')).toBe(true);
    }
  });
  it('keeps only models that fit free memory, smallest first', () => {
    expect(fitVisionModels(1500).map(m => m.id)).toEqual(['smolvlm-256m', 'smolvlm-500m']);
    expect(fitVisionModels(null).length).toBe(VISION_MODELS.length);
  });
  it('falls back to the smallest model when none fit', () => {
    expect(fitVisionModels(100).map(m => m.id)).toEqual(['smolvlm-256m']);
  });
  it('finds a model by id', () => {
    expect(visionModelById('smolvlm-500m')?.file).toMatch(/500M/);
    expect(visionModelById('nope')).toBeUndefined();
  });
});
