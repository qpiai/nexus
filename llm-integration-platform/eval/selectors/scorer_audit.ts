/**
 * Scorer audit — reproduces Table 3 and the enumeration claims of the paper
 * (Section 5.1) from the first-generation deterministic scorer
 * (src/lib/model-scoring.ts, ported from llmfit).
 *
 * Run (from llm-integration-platform/):
 *   npx ts-node --transpile-only -O '{"module":"commonjs"}' eval/selectors/scorer_audit.ts
 *
 * Writes eval/results/scorer_audit.json and prints a summary.
 */

import * as fs from 'fs';
import * as path from 'path';
import { scoreAllModels, ModelFit } from '../../src/lib/model-scoring';
import { SUPPORTED_MODELS } from '../../src/lib/constants';
import { DeviceInput } from '../../src/lib/types';

const RESULTS_DIR = path.join(__dirname, '..', 'results');
fs.mkdirSync(RESULTS_DIR, { recursive: true });

// NexusBench checkpoints (paper Section 5.2), by catalog name.
const NEXUSBENCH_MODELS = [
  'SmolLM2 135M', 'SmolLM2 360M', 'SmolLM2 1.7B',
  'Qwen 2.5 0.5B', 'Qwen 2.5 1.5B',
  'Qwen 3 0.6B', 'Qwen 3 1.7B',
];

type Profile = { label: string; device: DeviceInput };

function cpuOnly(ramGB: number, cores: number): DeviceInput {
  return {
    deviceName: `CPU-only ${ramGB}GB ${cores}c`,
    ramGB,
    gpuInfo: '',
    storageGB: 500,
    deviceType: 'laptop',
    cpuCores: cores,
  };
}

function pick(fits: ModelFit[]): ModelFit | null {
  return fits.length ? fits[0] : null;
}

function describe(f: ModelFit | null): string {
  if (!f) return 'none';
  return `${f.modelName} / ${f.quantization}`;
}

// ── 1. Table 3: top-1 pick on the full catalog, three hardware profiles ──
const TABLE3_RAM = [1, 2, 4, 8, 12, 16, 32, 64, 128];
const table3Profiles: { name: string; make: (ram: number) => DeviceInput }[] = [
  { name: 'CPU-only (8 cores)', make: (ram) => cpuOnly(ram, 8) },
  {
    name: 'RTX 4090',
    make: (ram) => ({
      deviceName: `RTX 4090 host ${ram}GB`, ramGB: ram,
      gpuInfo: 'NVIDIA GeForce RTX 4090', gpuVRAMGB: 24, storageGB: 500,
      deviceType: 'desktop', cpuCores: 8,
    }),
  },
  {
    name: 'Apple M3 Pro',
    make: (ram) => ({
      deviceName: `MacBook Pro M3 Pro ${ram}GB`, ramGB: ram,
      gpuInfo: 'Apple M3 Pro', storageGB: 500, deviceType: 'laptop', cpuCores: 8,
    }),
  },
];

const table3: Record<string, Record<number, string>> = {};
for (const p of table3Profiles) {
  table3[p.name] = {};
  for (const ram of TABLE3_RAM) {
    const fits = scoreAllModels(p.make(ram), 'general');
    table3[p.name][ram] = describe(pick(fits));
  }
}

// ── 2. Enumeration over a CPU-only grid ─────────────────────────────────
// The paper does not list its grid; we use RAM in {1,2,3,4,6,8,10,12} GB and
// cores in {1,2} (the NexusBench device range), and additionally report the
// full 1–128 GB sweep. Decode requirement τ does not change the scorer's pick.
const GRID_RAM = [1, 2, 3, 4, 6, 8, 10, 12];
const GRID_CORES = [1, 2];
const TAUS = [0, 5, 10, 20];

const catalogLLM = SUPPORTED_MODELS.filter(m => m.modelType === 'LLM' || m.modelType === 'VLM');
const nexusSubset = new Set(NEXUSBENCH_MODELS);

type ScenarioRow = {
  ram: number; cores: number; tau: number;
  fullCatalogPick: string; fullCatalogParamB: number | null;
  nexusSubsetPick: string; nexusSubsetParamB: number | null;
};
const scenarios: ScenarioRow[] = [];
for (const ram of GRID_RAM) for (const cores of GRID_CORES) for (const tau of TAUS) {
  const dev = cpuOnly(ram, cores);
  const fits = scoreAllModels(dev, 'general');
  const full = pick(fits);
  const sub = pick(fits.filter(f => nexusSubset.has(f.modelName)));
  scenarios.push({
    ram, cores, tau,
    fullCatalogPick: describe(full), fullCatalogParamB: full ? full.paramB : null,
    nexusSubsetPick: describe(sub), nexusSubsetParamB: sub ? sub.paramB : null,
  });
}

const nScen = scenarios.length;
const fullSub1B = scenarios.filter(s => s.fullCatalogParamB !== null && s.fullCatalogParamB < 1).length;
const smallestNexus = scenarios.filter(s => s.nexusSubsetParamB !== null &&
  s.nexusSubsetParamB === Math.min(...NEXUSBENCH_MODELS.map(n => SUPPORTED_MODELS.find(m => m.name === n)!.paramB!))).length;
const nexusSubsetCounts: Record<string, number> = {};
for (const s of scenarios) nexusSubsetCounts[s.nexusSubsetPick] = (nexusSubsetCounts[s.nexusSubsetPick] || 0) + 1;

// Full 1–128 GB sweep, CPU-only, 8 cores: fraction with a sub-1B top pick.
const sweepRam = Array.from({ length: 128 }, (_, i) => i + 1);
const sweep = sweepRam.map(ram => ({ ram, pick: describe(pick(scoreAllModels(cpuOnly(ram, 8), 'general'))) }));
const sweepSub1B = sweep.filter(r => {
  const f = pick(scoreAllModels(cpuOnly(r.ram, 8), 'general'));
  return f !== null && f.paramB < 1;
}).length;

// Apple-silicon sweep ≥ 8 GB: fraction with a 1B-class top pick (paper: 40/40).
const appleRams = [8, 12, 16, 18, 24, 32, 36, 48, 64, 96, 128];
const appleTop1B = appleRams.filter(ram => {
  const f = pick(scoreAllModels({
    deviceName: `MacBook ${ram}GB`, ramGB: ram, gpuInfo: 'Apple M3 Pro',
    storageGB: 500, deviceType: 'laptop', cpuCores: 8,
  }, 'general'));
  return f !== null && f.paramB <= 1.5;
}).length;

const out = {
  commit: 'see git rev-parse HEAD of nexus/',
  catalogSize: catalogLLM.length,
  nexusBenchSubsetSize: NEXUSBENCH_MODELS.length,
  table3,
  grid: { ram: GRID_RAM, cores: GRID_CORES, tau: TAUS, scenarios: nScen },
  gridFullCatalogSub1BCount: fullSub1B,
  gridNexusSubsetSmallestCount: smallestNexus,
  gridNexusSubsetPickCounts: nexusSubsetCounts,
  cpuSweep1to128: { total: sweepRam.length, top1BCount: sweepSub1B },
  appleSweepGE8GB: { total: appleRams.length, top1_5BCount: appleTop1B },
  scenarios,
};
fs.writeFileSync(path.join(RESULTS_DIR, 'scorer_audit.json'), JSON.stringify(out, null, 2));

console.log(`Catalog (LLM+VLM): ${catalogLLM.length}`);
console.log('\nTable 3 (top-1, full catalog, general, 8 cores):');
for (const ram of TABLE3_RAM) {
  console.log(`${String(ram).padStart(4)} GB | ` + table3Profiles.map(p => table3[p.name][ram].padEnd(34)).join(' | '));
}
console.log(`\nCPU grid (${nScen} scenarios): full-catalog top-1 has <1B params in ${fullSub1B}/${nScen}`);
console.log(`CPU grid: NexusBench-subset top-1 is the smallest checkpoint in ${smallestNexus}/${nScen}`);
console.log('NexusBench-subset top-1 counts:', nexusSubsetCounts);
console.log(`CPU sweep 1–128 GB (8c): top-1 <1B in ${sweepSub1B}/128`);
console.log(`Apple M3 Pro sweep ≥8 GB: top-1 ≤1.5B in ${appleTop1B}/${appleRams.length}`);
console.log(`\nWrote ${path.join(RESULTS_DIR, 'scorer_audit.json')}`);
