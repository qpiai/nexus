/**
 * @jest-environment node
 */
import { verifyProposal } from '@/lib/agent-v2/verify';
import { DeviceInput } from '@/lib/types';

const rtx64: DeviceInput = { deviceName: 'workstation', ramGB: 64, gpuInfo: '', storageGB: 2000, deviceType: 'desktop', cpuCores: 16 };
const laptop16: DeviceInput = { deviceName: 'laptop', ramGB: 16, gpuInfo: '', storageGB: 512, deviceType: 'laptop', cpuCores: 10 };

describe('Qwen 3.8 27B catalog entry', () => {
  it('verifies Q4_K_M on a 64 GB workstation', () => {
    expect(verifyProposal(rtx64, { model: 'Qwen 3.8 27B', method: 'GGUF', bits: 4 }).valid).toBe(true);
  });
  it('rejects Q4_K_M on a 16 GB laptop', () => {
    const v = verifyProposal(laptop16, { model: 'Qwen 3.8 27B', method: 'GGUF', bits: 4 });
    expect(v.violations.map(x => x.code)).toContain('does_not_fit');
  });
});
