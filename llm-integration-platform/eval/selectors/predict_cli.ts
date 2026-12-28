// Reads a JSON array of {paramB, quant, ctx, ramGB, cores, deviceType} on stdin; prints the scorer's
// memory estimate, fit level and CPU tok/s estimate. Used by research/lab/study_emulated.
import { estimateMemoryGB, estimateTPS, buildHardwareProfile, scoreFitLevel } from '../../src/lib/model-scoring';
const rows = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const out = rows.map((r: any) => {
  const hw = buildHardwareProfile({ ramGB: r.ramGB, cpuCores: r.cores, deviceType: r.deviceType, gpuInfo: 'none' } as any);
  const mem = estimateMemoryGB(r.paramB, r.quant, r.ctx);
  return { ...r, memGB: mem, usableGB: hw.usableRAMGB, fit: scoreFitLevel(mem, hw.usableRAMGB, 'cpu_only'), tps: estimateTPS(r.paramB, r.quant, hw, 'cpu_only') };
});
process.stdout.write(JSON.stringify(out));
