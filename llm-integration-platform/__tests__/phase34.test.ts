/** @jest-environment node */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { setHfFetch, clearHfCache } from '@/lib/scout/hf';
import { scoutRecommend, type ScoutResult } from '@/lib/scout/scout';
import { recordObservation, lookupObserved, deviceClass, classifyFailure, artifactKeyFor, listObservations } from '@/lib/scout/observed';
import { buildSuite, serverModelSource, startValidation, validationStatus } from '@/lib/scout/validate';
import { chooseOption, parseChoice } from '@/lib/scout/choose';
import { getJob, jobToDevicePayload } from '@/lib/device-jobs';
import { sanitizeProfile } from '@/lib/device-profile';
import { SUPPORTED_MODELS, RAM_SAFETY_FACTOR } from '@/lib/constants';
import { NEXUS_LLAMA_CPP_ARCHS } from '@/lib/runtime-profiles';
import { createDeviceToken } from '@/lib/auth';
import type { DeviceInput } from '@/lib/types';

const SHA = 'c'.repeat(40);
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p34-'));
  process.env.OBSERVED_PERF_PATH = path.join(dir, 'observed.json');
  process.env.AUTH_SECRET = 'z'.repeat(64);
  jest.spyOn(process, 'cwd').mockReturnValue(dir);
  clearHfCache();
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

// ── synthetic Hugging Face: every catalog model has a bartowski GGUF repo sized from its params ──
const hex = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
function syntheticHf(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    const p = url.pathname;
    if (p === '/api/models') {
      const f = url.searchParams.get('filter') ?? '';
      if (f.startsWith('base_model:quantized:')) return json([{ id: `bartowski/${f.split('/').pop()}-GGUF`, downloads: 5000, tags: ['gguf'] }]);
      return json([]);
    }
    let m = /^\/api\/models\/bartowski\/(.+)-GGUF(\/tree\/[0-9a-f]{40})?$/.exec(p);
    if (m) {
      const model = SUPPORTED_MODELS.find(x => x.repoId.split('/')[1] === m![1]);
      if (!model) return json({}, 404);
      const pb = model.paramB ?? 1;
      const files = [['Q4_K_M', 0.6], ['Q5_K_M', 0.71], ['Q8_0', 1.06], ['Q3_K_M', 0.5], ['BF16', 2.0]].map(([q, f]) => ({
        type: 'file', path: `${m![1]}-${q}.gguf`, size: Math.round(pb * (f as number) * 1e9), lfs: { oid: hex(`${m![1]}${q}`), size: Math.round(pb * (f as number) * 1e9) },
      }));
      if (m[2]) return json(files);
      if (url.search.includes('gguf')) return json({ sha: SHA, gguf: { architecture: model.ggufArch, context_length: model.contextLength, chat_template: model.capabilities?.includes('tools') ? '{% if tools %}<tool_call>{% endif %}' : '' } });
      return json({ id: `bartowski/${m[1]}-GGUF`, sha: SHA, downloads: 5000, cardData: { license: 'apache-2.0' } });
    }
    return new Response('nf', { status: 404 });
  }) as unknown as typeof fetch;
}

// ── 1. observed store ────────────────────────────────────────────────
describe('observed performance store', () => {
  const prof = sanitizeProfile({ os: 'windows', ramTotalGB: 16, gpus: [{ name: 'RTX 4060', vendor: 'nvidia', vramGB: 8 }], runtime: { build: 'b11972', archs: ['llama'] } })!;

  it('device classes bucket similar hardware together', () => {
    expect(deviceClass(prof)).toBe('windows|nvidia8|ram16|b11972');
    expect(deviceClass(sanitizeProfile({ os: 'macos', ramTotalGB: 18 })!)).toBe('macos|unified24|ram24|legacy');
    expect(deviceClass(sanitizeProfile({ os: 'linux', ramTotalGB: 200 })!)).toBe('linux|cpu|ram256|legacy');
  });

  it('classifies failures from client error messages', () => {
    expect(classifyFailure('This app\'s llama.cpp (b11972) cannot load "dory" models yet.')).toBe('refused');
    expect(classifyFailure('Model needs about 20 GB … only 11 GB can be used safely right now')).toBe('refused');
    expect(classifyFailure('Model failed to load within 60s')).toBe('load_failed');
    expect(classifyFailure('socket hang up')).toBe('error');
  });

  it('records, summarizes per device and per similar devices, persists with mode 600', () => {
    const key = artifactKeyFor('bartowski/X-GGUF', 'X-Q4_K_M.gguf', 'X');
    for (const tps of [30, 34, 32]) recordObservation({ at: Date.now(), userId: 'u', deviceId: 'd1', deviceClass: 'c', artifactKey: key, outcome: 'ok', tps, passRate: 1, peakTemp: 70 });
    recordObservation({ at: Date.now(), userId: 'u2', deviceId: 'd2', deviceClass: 'c', artifactKey: key, outcome: 'refused', reason: 'needs about 9 GB' });
    const r = lookupObserved(key, 'd1', 'c');
    expect(r.device).toMatchObject({ runs: 3, okRuns: 3, tpsMedian: 32, passRate: 1, peakTemp: 70 });
    expect(r.similar).toMatchObject({ runs: 1, failures: 1, lastOutcome: 'refused' });
    expect((fs.statSync(process.env.OBSERVED_PERF_PATH!).mode & 0o777).toString(8)).toBe('600');
    expect(listObservations('u').length).toBe(3); // only your own
  });
});

// ── 2. scout learns from observations ────────────────────────────────
describe('scout uses observed results', () => {
  const profile = sanitizeProfile({ os: 'windows', formFactor: 'laptop', ramTotalGB: 16, ramFreeGB: 12, gpus: [{ name: 'NVIDIA RTX 4060 Laptop GPU', vendor: 'nvidia', vramGB: 8 }], runtime: { build: 'b11972', archs: Array.from(NEXUS_LLAMA_CPP_ARCHS) } })!;
  const dev: DeviceInput = { deviceName: 'lap', ramGB: 16, storageGB: 512, gpuInfo: '', deviceType: 'laptop' };
  const run = () => scoutRecommend(dev, { types: ['agents'] }, { noDiscovery: true, deviceProfile: profile, deviceId: 'mine', maxOptions: 50 });
  // Every GGUF build of the same model (the scout keeps the best build per model).
  const allBuilds = (o: { repo?: string; file?: string }) => ['Q4_K_M', 'Q5_K_M', 'Q8_0', 'Q3_K_M', 'BF16'].map(q => `${o.repo}::${o.file!.replace(/-(Q4_K_M|Q5_K_M|Q8_0|Q3_K_M|BF16)\.gguf$/, `-${q}.gguf`)}`);

  it('measured speed replaces the estimate and is shown as a badge', async () => {
    setHfFetch(syntheticHf());
    const before = await run();
    const top = before.options.find(o => o.acquisition === 'download')!;
    for (const key of allBuilds(top)) recordObservation({ at: Date.now(), userId: 'u', deviceId: 'mine', deviceClass: deviceClass(profile), artifactKey: key, outcome: 'ok', tps: 12.5, passRate: 1 });
    clearHfCache(); setHfFetch(syntheticHf());
    const after = (await run()).options.find(o => o.repo === top.repo)!;
    expect(after.tps).toBe(12.5);
    expect(after.measured).toMatchObject({ source: 'this device', runs: 1, tokensPerSec: 12.5, passRate: 1 });
    expect(after.reasons.join(' ')).toMatch(/measured 13 tok\/s on this device/);
  });

  it('a build that was refused on this device is not recommended again', async () => {
    setHfFetch(syntheticHf());
    const top = (await run()).options.find(o => o.acquisition === 'download')!;
    recordObservation({ at: Date.now(), userId: 'u', deviceId: 'mine', deviceClass: deviceClass(profile), artifactKey: `${top.repo}::${top.file}`, outcome: 'refused', reason: 'needs about 9 GB, only 7 GB safe' });
    clearHfCache(); setHfFetch(syntheticHf());
    const r = await run();
    expect(r.options.some(o => o.repo === top.repo && o.file === top.file)).toBe(false);
    expect(r.rejected.some(x => /failed on this device before: needs about 9 GB/.test(x.reason))).toBe(true);
  });

  it('failures on similar devices and low pass rates become warnings', async () => {
    setHfFetch(syntheticHf());
    const [a, b] = (await run()).options.filter(o => o.acquisition === 'download');
    const cls = deviceClass(profile);
    for (const key of allBuilds(a)) for (const d of ['x1', 'x2']) recordObservation({ at: Date.now(), userId: 'o', deviceId: d, deviceClass: cls, artifactKey: key, outcome: 'load_failed', reason: 'Model failed to load' });
    for (const key of allBuilds(b)) recordObservation({ at: Date.now(), userId: 'o', deviceId: 'x3', deviceClass: cls, artifactKey: key, outcome: 'ok', tps: 20, passRate: 0.25, peakTemp: 91 });
    clearHfCache(); setHfFetch(syntheticHf());
    const r = await run();
    const a2 = r.options.find(o => o.repo === a.repo)!;
    expect(a2.warnings.join(' ')).toMatch(/failed on 2 similar devices/);
    const b2 = r.options.find(o => o.repo === b.repo)!;
    expect(b2.warnings.join(' ')).toMatch(/answered only 25% of validation checks/);
    expect(b2.warnings.join(' ')).toMatch(/ran hot \(91°C peak\)/);
    expect(b2.measured?.source).toBe('similar devices');
  });
});

// ── 3. validation ────────────────────────────────────────────────────
describe('validate on device', () => {
  it('suite matches the task', () => {
    const base = buildSuite();
    expect(base.map(i => i.id)).toEqual(['fact', 'math', 'instruct', 'json']);
    expect(buildSuite(['agents']).map(i => i.id)).toEqual(expect.arrayContaining(['tool', 'code']));
    expect(buildSuite(['reasoning']).map(i => i.id)).toContain('reason');
    expect(buildSuite([], 5).filter(i => i.id.startsWith('soak')).length).toBe(5);
    for (const i of buildSuite(['agents', 'reasoning'])) if (i.expectRegex) expect(() => new RegExp(i.expectRegex!)).not.toThrow();
    // the checks actually accept a good answer
    expect(new RegExp(buildSuite(['agents']).find(i => i.id === 'tool')!.expectRegex!).test('{"tool": "get_weather", "arguments": {"city": "Berlin"}}')).toBe(true);
  });

  it('hashes a server file once, dispatches a job carrying the source, and records the outcome via the device route', async () => {
    const out = path.join(dir, 'output'); fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'Tiny-Q4_K_M.gguf'), 'model-bytes');
    const src = await serverModelSource('Tiny-Q4_K_M.gguf');
    expect(src).toMatchObject({ sha256: hex('model-bytes'), size: 11 });
    expect(JSON.parse(fs.readFileSync(path.join(out, '_downloads', 'Tiny-Q4_K_M.gguf.json'), 'utf8')).sha256).toBe(src.sha256);

    const profile = sanitizeProfile({ os: 'linux', ramTotalGB: 32, runtime: { build: 'b11972', archs: ['llama'] } });
    (globalThis as Record<string, unknown>).__nexus_devices = new Map([['devA', { id: 'devA', userId: 'alice', name: 'A', status: 'online', lastSeen: Date.now(), profile }]]);
    const v = await startValidation({ userId: 'alice', deviceId: 'devA', modelFile: 'Tiny-Q4_K_M.gguf', modelName: 'Tiny', types: ['chat'] });
    const job = getJob(v.jobId!)!;
    expect(job.kind).toBe('validate');
    expect(jobToDevicePayload(job)).toMatchObject({ model: 'Tiny-Q4_K_M.gguf', modelSource: { url: '/api/quantization/download?file=Tiny-Q4_K_M.gguf', sha256: src.sha256, size: 11 } });
    expect(job.artifact?.key).toBe('file::Tiny-Q4_K_M.gguf');
    expect(validationStatus(v.id, 'alice')?.stage).toBe('waiting_for_device');
    expect(validationStatus(v.id, 'mallory')).toBeNull();

    // the device reports through the real route
    const { POST } = await import('@/app/api/mobile/ws/route');
    const token = await createDeviceToken('alice', 'devA');
    const post = (body: unknown) => POST(new NextRequest('http://localhost/api/mobile/ws', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    expect((await post({ deviceId: 'devA', type: 'job_status', data: { jobId: job.id, status: 'running', loadPlan: { ctx: 8192, placement: 'cpu', totalGB: 1.2, headroomPct: 95, evil: 'x' } } })).status).toBe(200);
    for (const it of job.items) {
      await post({ deviceId: 'devA', type: 'job_item', data: { jobId: job.id, result: { id: it.id, output: 'ok', passed: it.id !== 'json', tokensPerSec: 40, latencyMs: 300, timeToFirstTokenMs: 50, cpuUsage: 50, memoryUsage: 40, temperature: 60 } } });
    }
    await post({ deviceId: 'devA', type: 'job_status', data: { jobId: job.id, status: 'done' } });
    expect(job.loadPlan).toEqual({ ctx: 8192, placement: 'cpu', totalGB: 1.2, ramBudgetGB: undefined, vramBudgetGB: undefined, headroomPct: 95 });
    const obs = lookupObserved('file::Tiny-Q4_K_M.gguf', 'devA').device!;
    expect(obs).toMatchObject({ runs: 1, okRuns: 1, tpsMedian: 40, ttftMedian: 50, passRate: 0.75 });
    // a second "done" (retry) must not double-count
    await post({ deviceId: 'devA', type: 'job_status', data: { jobId: job.id, status: 'done' } });
    expect(lookupObserved('file::Tiny-Q4_K_M.gguf', 'devA').device!.runs).toBe(1);
  });

  it('refuses unknown or unsafe models', async () => {
    await expect(startValidation({ userId: 'a', deviceId: 'd', modelFile: '../etc/passwd' })).rejects.toThrow();
    await expect(startValidation({ userId: 'a', deviceId: 'd', modelFile: 'missing-Q4_K_M.gguf' })).rejects.toThrow(/not on the server/);
  });
});

// ── 4. one engine: the LLM only picks among checked options ─────────
describe('chooseOption', () => {
  const scout = { options: [1, 2, 3].map(rank => ({ rank, modelName: `M${rank}`, acquisition: 'download', quant: 'Q4_K_M', repo: 'a/b', memGB: 1, budgetGB: 10, marginPct: 0.9, placement: 'cpu', tps: 20, ctx: 8192, score: 90 - rank, reasons: ['r'], warnings: [], line: `RECOMMENDATION: DOWNLOAD M${rank} Q4 GGUF from a/b/m${rank}.gguf (1 GB)` })), device: { usableRAMGB: 10, vramGB: null, runtime: 'r', placementNote: 'cpu' }, notes: [], rejected: [], live: true, elapsedMs: 0 } as unknown as ScoutResult;
  it('accepts a listed pick', async () => {
    const r = await chooseOption(scout, async () => '{"option": 2, "why": "best"}', 'Task: chat');
    expect(r).toMatchObject({ status: 'verified', rounds: 1, line: scout.options[1].line });
  });
  it('retries an invalid pick, then falls back to the top option', async () => {
    const answers = ['{"option": 9}', 'I like the second one: option 2'];
    const r = await chooseOption(scout, async () => answers.shift()!, 'Task: chat');
    expect(r.status).toBe('verified'); expect(r.rounds).toBe(2);
    const f = await chooseOption(scout, async () => 'no idea', 'Task: chat');
    expect(f.status).toBe('fallback'); expect(f.line).toMatch(/M1 .*top-ranked option/);
  });
  it('no options → says so', async () => {
    expect((await chooseOption({ ...scout, options: [] }, async () => '', '')).status).toBe('no_feasible_model');
  });
  it('parses common answer shapes', () => {
    expect(parseChoice('{"option":3}')).toBe(3);
    expect(parseChoice('Option #4 is best')).toBe(4);
    expect(parseChoice('2')).toBe(2);
    expect(parseChoice('nothing')).toBeNull();
  });
});

// ── 5. golden scenarios: five device types, end to end through the scout ──
describe('golden scenarios (scout, synthetic Hugging Face)', () => {
  const devices: Record<string, DeviceInput> = {
    laptop: { deviceName: 'laptop', ramGB: 16, gpuInfo: 'NVIDIA RTX 4060 8GB', storageGB: 512, deviceType: 'laptop' },
    phone: { deviceName: 'phone', ramGB: 8, gpuInfo: '', storageGB: 256, deviceType: 'mobile' },
    mac: { deviceName: 'mac', ramGB: 18, gpuInfo: 'Apple M3 Pro', storageGB: 512, deviceType: 'laptop' },
    pi: { deviceName: 'pi', ramGB: 8, gpuInfo: '', storageGB: 64, deviceType: 'edge' },
    server: { deviceName: 'server', ramGB: 256, gpuInfo: 'NVIDIA A100 80GB', storageGB: 2000, deviceType: 'server', gpuVRAMGB: 80 },
  };
  const results: Record<string, ScoutResult> = {};
  beforeEach(async () => {
    for (const [k, d] of Object.entries(devices)) { clearHfCache(); setHfFetch(syntheticHf()); results[k] = await scoutRecommend(d, undefined, { noDiscovery: true }); }
  });

  it('every option on every device respects the safety invariants', () => {
    for (const [k, r] of Object.entries(results)) {
      const d = devices[k];
      expect(r.options.length).toBeGreaterThan(0);
      for (const o of r.options) {
        expect(o.memGB).toBeLessThanOrEqual(o.budgetGB + 1e-9);
        expect(o.memGB).toBeLessThanOrEqual(Math.max(d.ramGB * RAM_SAFETY_FACTOR, (d.gpuVRAMGB ?? 0) * 0.9) + 1e-9);
        expect(o.bitClass === 1 || o.bitClass >= 3).toBe(true);
        if (d.deviceType !== 'server') expect(['GGUF', 'MLX']).toContain(o.format);
        const m = SUPPORTED_MODELS.find(x => x.name === o.modelName);
        if (m && d.deviceType !== 'server') expect(NEXUS_LLAMA_CPP_ARCHS.has(m.ggufArch!)).toBe(true);
      }
      // ready-made builds win when they exist ("pull, don't rebuild")
      expect(r.options[0].acquisition).toBe('download');
    }
  });

  it('each device gets a sensible top pick', () => {
    const top = (k: string) => SUPPORTED_MODELS.find(m => m.name === results[k].options[0].modelName)!;
    expect(top('laptop').paramB!).toBeGreaterThanOrEqual(3.5);
    expect(results.laptop.options[0].placement).toBe('gpu');
    expect(top('phone').paramB!).toBeLessThanOrEqual(5);
    expect(results.mac.options[0].placement).toBe('unified');
    expect(top('pi').paramB!).toBeLessThanOrEqual(3);
    expect(top('server').paramB!).toBeGreaterThanOrEqual(20);
  });
});
