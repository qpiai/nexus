/**
 * "What should THIS device run?" for the models a Nexus server hosts. The safety-checked pick is
 * attached to every client's model list so each client can highlight it.
 *
 * Deterministic and conservative (no LLM): memory need comes from the real file size plus a context
 * allowance, CPU Q4-class builds are assumed to hold a duplicate repacked copy (measured 1.5-1.65x in
 * the research lab) unless one copy still fits, and budgets follow the platform margins
 * (RAM <= 70% of total and <= 85% of free, VRAM <= 90%).
 */
import { RAM_SAFETY_FACTOR, VRAM_SAFETY_FACTOR } from './constants';
import { liveBudget, primaryGpu, type DeviceProfile } from './device-profile';

export type RecVerdict = 'best' | 'safe' | 'tight' | 'too_big';

export interface LocalRecommendation {
  verdict: RecVerdict;
  /** Short label for badges. */
  label: string;
  reason: string;
  needGB: number;
  budgetGB: number;
  placement: 'gpu' | 'cpu';
  /** Higher is better; only used to rank safe options. */
  quality: number;
  /** 1 = the best pick, 2-3 = the two alternatives worth a look; absent for the rest (shown under "all models"). */
  pick?: 1 | 2 | 3;
}

export interface RecInput { file: string; sizeMB: number; method: string }

const RAM_OF_FREE = 0.85;

export function parseParamsB(file: string): { total?: number; active?: number } {
  const base = file.replace(/\.gguf$/i, '');
  const act = /(?:^|[-_ ])A(\d+(?:\.\d+)?)B(?=[-_ .]|$)/i.exec(base);
  const m = Array.from(base.matchAll(/(?:^|[-_ ])(\d+(?:\.\d+)?)([BM])(?=[-_ .]|$)/gi)).find((x) => !/^A/i.test(x[0].replace(/^[-_ ]/, '')));
  if (!m) return {};
  const total = Number(m[1]) / (m[2].toUpperCase() === 'M' ? 1000 : 1);
  return { total, active: act ? Number(act[1]) : undefined };
}

export function bitsOf(file: string): number {
  const f = file.toUpperCase();
  const q = /Q(\d)(?:_|\.|-|$)/.exec(f);
  if (/BF16|F16/.test(f)) return 16;
  if (q) return Number(q[1]);
  const iq = /IQ(\d)/.exec(f);
  return iq ? Number(iq[1]) : 4;
}

/** Q4/Q5-class files get a second, repacked copy in RAM on x86 CPUs. */
const repackDuplicates = (file: string, bits: number) => bits >= 4 && bits <= 5 && !/IQ/i.test(file) && !/BF16|F16/i.test(file);

export function recommendLocal(files: RecInput[], p: DeviceProfile, now = Date.now()): Map<string, LocalRecommendation> {
  const out = new Map<string, LocalRecommendation>();
  const live = liveBudget(p, now);
  const gpu = primaryGpu(p);
  // An integrated GPU reports a "VRAM" carved from system RAM: it is not extra capacity.
  const sharedGpu = p.unifiedMemory || !gpu?.vramGB || gpu.vramGB >= p.ramTotalGB * 0.4 || /integrated|radeon\(tm\) graphics|intel/i.test(gpu.name ?? '');
  const ramBudget = Math.min(p.ramTotalGB * RAM_SAFETY_FACTOR, live.ramFreeGB !== undefined ? live.ramFreeGB * RAM_OF_FREE : Infinity);
  const vramBudget = !sharedGpu && gpu?.vramGB ? Math.min(gpu.vramGB, live.vramFreeGB ?? gpu.vramGB) * VRAM_SAFETY_FACTOR : 0;
  const x86 = !p.arch || /x64|x86|amd64/i.test(p.arch);

  for (const f of files) {
    if (f.method !== 'GGUF') continue;
    const sizeGB = f.sizeMB / 1024;
    const bits = bitsOf(f.file);
    const ctxGB = Math.max(0.25, sizeGB * 0.12);
    const oneCopy = sizeGB + ctxGB;
    const twoCopies = sizeGB * (repackDuplicates(f.file, bits) && x86 ? 1.6 : 1) + ctxGB;
    let placement: 'gpu' | 'cpu' = 'cpu';
    let need = twoCopies; let budget = ramBudget;
    if (vramBudget > 0 && oneCopy <= vramBudget) { placement = 'gpu'; need = oneCopy; budget = vramBudget; }
    else if (twoCopies > ramBudget && oneCopy <= ramBudget) { need = oneCopy; } // client loads with --no-repack
    const { total, active } = parseParamsB(f.file);
    const eff = Math.max(0.05, active && total ? (active * 0.6 + total * 0.4) : (total ?? sizeGB * 2));
    const quality = Math.log(eff) * 10 + Math.min(bits, 8) * 1.2;
    const ratio = need / Math.max(budget, 0.01);
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const where = placement === 'gpu' ? 'GPU memory' : 'RAM';
    let verdict: RecVerdict; let label: string; let reason: string;
    if (ratio <= 0.6) { verdict = 'safe'; label = 'Fits well'; reason = `Needs about ${r2(need)} GB of ${r2(budget)} GB safe ${where}.`; }
    else if (ratio <= 0.85) { verdict = 'safe'; label = 'Fits'; reason = `Needs about ${r2(need)} GB of ${r2(budget)} GB safe ${where}; other apps may slow it.`; }
    else if (ratio <= 1) { verdict = 'tight'; label = 'Tight'; reason = `Needs about ${r2(need)} GB of ${r2(budget)} GB safe ${where}; close other apps first.`; }
    else { verdict = 'too_big'; label = "Won't fit"; reason = `Needs about ${r2(need)} GB but only ${r2(budget)} GB is safe to use right now.`; }
    out.set(f.file, { verdict, label, reason, needGB: r2(need), budgetGB: r2(budget), placement, quality: r2(quality) });
  }
  // Picks: the three highest-quality options that fit comfortably (<=85% of the safe budget).
  // Fewer choices are easier to act on; every other model stays available under "show all".
  const safe = Array.from(out.entries()).filter(([, r]) => r.verdict === 'safe').sort((x, y) => y[1].quality - x[1].quality).slice(0, 3);
  safe.forEach(([file, r], i) => {
    if (i === 0) out.set(file, { ...r, verdict: 'best', pick: 1, label: 'Recommended for this device', reason: `Best quality that fits safely. ${r.reason}` });
    else out.set(file, { ...r, pick: (i + 1) as 2 | 3, label: 'Also a good fit', reason: r.reason });
  });
  return out;
}
