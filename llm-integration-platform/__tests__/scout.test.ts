/** @jest-environment node */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setHfFetch, clearHfCache, type HfRepoInfo, type HfAttentionConfig } from '@/lib/scout/hf';
import { artifactsFromRepo, ggufBitClass } from '@/lib/scout/artifacts';
import { trustGate, runtimeGate, memoryGate, kvCacheGB, diskGate, type DeviceBudget } from '@/lib/scout/gates';
import { scoutRecommend } from '@/lib/scout/scout';
import { startDownload, getDownload, safeFileName } from '@/lib/scout/download';
import { finalizeChoice } from '@/lib/engines/agent-system';
import { RUNTIMES } from '@/lib/runtime-profiles';
import type { DeviceInput } from '@/lib/types';

const SHA = 'a'.repeat(40);
const h = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const f = (p: string, sizeGB: number, sha = h(p)) => ({ path: p, size: Math.round(sizeGB * 1e9), sha256: sha });

function repo(id: string, files: { path: string; size: number; sha256?: string }[], extra: Partial<HfRepoInfo> = {}): HfRepoInfo {
  return { id, sha: SHA, gated: false, license: 'apache-2.0', baseModels: [], tags: ['gguf'], downloads: 100000, likes: 10, files, ...extra };
}

// ── artifacts ────────────────────────────────────────────────────────
describe('artifactsFromRepo', () => {
  it('groups quants, attaches the projector, ignores MTP/imatrix files', () => {
    const arts = artifactsFromRepo(repo('ornith-ai/Ornith-1.5-9B-GGUF', [
      f('Ornith-1.5-9B-Q4_K_M.gguf', 5.78), f('Ornith-1.5-9B-Q8_0.gguf', 9.79), f('Ornith-1.5-9B-BF16.gguf', 18.4),
      f('mmproj-Ornith-1.5-9B-BF16.gguf', 0.92), f('MTP/mtp-Ornith-Q4_0.gguf', 0.3), f('imatrix.gguf', 0.01),
    ]));
    expect(arts.map(a => a.quant).sort()).toEqual(['BF16', 'Q4_K_M', 'Q8_0']);
    expect(arts.every(a => a.projector?.path.startsWith('mmproj'))).toBe(true);
    expect(arts.find(a => a.quant === 'Q4_K_M')!.bitClass).toBe(4);
    expect(arts.every(a => a.tier === 'official')).toBe(true);
  });

  it('recognises QAT, QAD, unsloth dynamic quants and complete split sets only', () => {
    const qat = artifactsFromRepo(repo('google/gemma-4-E4B-it-qat-q4_0-gguf', [f('gemma-4-E4B_q4_0-it.gguf', 5.15)]));
    expect(qat[0].quant).toBe('QAT-Q4_0');
    expect(qat[0].quantAware).toBe(true);
    const qad = artifactsFromRepo(repo('LiquidAI/LFM3-1.7B-GGUF', [f('LFM3-1.7B-QAD-Q4_0.gguf', 1.05), f('LFM3-1.7B-Q4_K_M.gguf', 1.1)]));
    expect(qad.find(a => a.quant === 'QAD-Q4_0')!.quantAware).toBe(true);
    const ud = artifactsFromRepo(repo('unsloth/Qwen3.8-27B-GGUF', [
      f('Qwen3.8-27B-UD-Q4_K_XL.gguf', 16.9),
      f('BF16/Qwen3.8-27B-BF16-00001-of-00002.gguf', 30), f('BF16/Qwen3.8-27B-BF16-00002-of-00002.gguf', 25),
      f('Q8_0/Qwen3.8-27B-Q8_0-00001-of-00002.gguf', 20), // incomplete split set
    ]));
    expect(ud.find(a => a.quant === 'UD-Q4_K_XL')!.calibrated).toBe(true);
    const bf16 = ud.find(a => a.quant === 'BF16')!;
    expect(bf16.files).toHaveLength(2);
    expect(bf16.sizeBytes).toBe(55e9);
    expect(ud.find(a => a.quant === 'Q8_0')).toBeUndefined();
  });

  it('bit classes', () => {
    expect(ggufBitClass('UD-IQ2_XXS')).toBe(2);
    expect(ggufBitClass('IQ4_XS')).toBe(4);
    expect(ggufBitClass('Q5_K_M')).toBe(5);
    expect(ggufBitClass('BF16')).toBe(16);
  });
});

// ── gates ────────────────────────────────────────────────────────────
describe('gates', () => {
  const ok = artifactsFromRepo(repo('bartowski/Qwen3.5-9B-GGUF', [f('Qwen3.5-9B-Q4_K_M.gguf', 5.6)]))[0];

  it('trust: blocks safety-modified and unknown publishers, gated without token, unverifiable files', () => {
    const bad = artifactsFromRepo(repo('someone/Qwen3.5-9B-abliterated-GGUF', [f('x-Q4_K_M.gguf', 5)]))[0];
    expect(trustGate(repo(bad.repo, []), bad).reason).toMatch(/safety-modified/);
    const community = artifactsFromRepo(repo('randomuser/Qwen3.5-9B-GGUF', [f('x-Q4_K_M.gguf', 5)]))[0];
    expect(trustGate(repo(community.repo, []), community).reason).toMatch(/not on the trusted list/);
    expect(trustGate(repo(community.repo, []), community, { allowCommunity: true }).ok).toBe(true);
    const saved = process.env.HF_TOKEN; delete process.env.HF_TOKEN;
    expect(trustGate(repo(ok.repo, [], { gated: true }), ok).reason).toMatch(/gated/);
    process.env.HF_TOKEN = saved;
    const noHash = artifactsFromRepo(repo('bartowski/X-GGUF', [{ path: 'X-Q4_K_M.gguf', size: 5e9 }]))[0];
    expect(trustGate(repo(noHash.repo, []), noHash).reason).toMatch(/SHA-256/);
  });

  it('trust: license warnings, not blocks', () => {
    expect(trustGate(repo(ok.repo, [], { license: 'cc-by-nc-4.0' }), ok).warnings[0]).toMatch(/non-commercial/);
    expect(trustGate(repo(ok.repo, [], { license: 'other' }), ok).warnings[0]).toMatch(/custom license/);
  });

  it('runtime: architecture and format must be supported by the device runtime', () => {
    expect(runtimeGate(RUNTIMES.nexusLlamaCpp, ok, 'qwen35').ok).toBe(true);
    expect(runtimeGate(RUNTIMES.nexusLlamaCpp, ok, 'dory').reason).toMatch(/newer llama.cpp/);
    expect(runtimeGate(RUNTIMES.legacyLlamaCpp, ok, 'gemma4').reason).toMatch(/newer llama.cpp/);
    expect(runtimeGate(RUNTIMES.nexusLlamaCpp, ok, undefined).ok).toBe(false);
  });

  const qwen35: HfAttentionConfig = { numLayers: 32, numKvHeads: 4, headDim: 256, fullAttentionLayers: 8, slidingAttentionLayers: 0 };
  const laptop: DeviceBudget = { deviceType: 'laptop', ramTotalGB: 16, vramGB: 8, unifiedMemory: false, storageTotalGB: 512 };

  it('kv cache counts only attention layers (hybrid models are cheap)', () => {
    // 8 full layers × 2 × 4 heads × 256 dim × 2 bytes = 32 KiB/token → 8192 tokens ≈ 0.27 GB
    expect(kvCacheGB(qwen35, 8192, 9)).toBeCloseTo(0.268, 2);
    const sliding: HfAttentionConfig = { ...qwen35, fullAttentionLayers: 0, slidingAttentionLayers: 8, slidingWindow: 512 };
    expect(kvCacheGB(sliding, 131072, 9)).toBeCloseTo(kvCacheGB(sliding, 512, 9), 6);
  });

  it('memory: full GPU when it fits VRAM×0.9, otherwise RAM×0.7, shrinking context first', () => {
    const gpu = memoryGate(laptop, 5.6e9, qwen35, 9.65, 8192, 0);
    expect(gpu).toMatchObject({ fits: true, placement: 'gpu', ctx: 8192 });
    expect(gpu.memGB).toBeLessThanOrEqual(8 * 0.9);
    const partial = memoryGate(laptop, 9.8e9, qwen35, 9.65, 8192, 0);
    expect(partial.placement).toBe('partial_gpu');
    expect(partial.memGB).toBeLessThanOrEqual(16 * 0.7);
    const huge = memoryGate(laptop, 18.4e9, qwen35, 9.65, 8192, 0);
    expect(huge.fits).toBe(false);
    expect(huge.reason).toMatch(/safe budget is 11.2 GB/);
    // long context that doesn't fit at full size is halved, never below the user's minimum
    const dense: HfAttentionConfig = { numLayers: 40, numKvHeads: 8, headDim: 128, fullAttentionLayers: 40, slidingAttentionLayers: 0 };
    const shrunk = memoryGate(laptop, 6e9, dense, 9, 131072, 0);
    expect(shrunk.fits).toBe(true);
    expect(shrunk.ctx).toBeLessThan(131072);
    expect(memoryGate(laptop, 6e9, dense, 9, 131072, 131072).fits).toBe(false);
  });

  it('memory: measured free RAM tightens the budget', () => {
    expect(memoryGate({ ...laptop, vramGB: null, ramFreeGB: 4 }, 5.6e9, qwen35, 9.65, 8192, 0).fits).toBe(false);
  });

  it('disk: rejects downloads that cannot fit, warns when over half the storage', () => {
    expect(diskGate({ ...laptop, storageTotalGB: 8 }, 7e9).ok).toBe(false);
    expect(diskGate({ ...laptop, storageTotalGB: 16 }, 7e9).warnings[0]).toMatch(/over half/);
    expect(diskGate({ ...laptop, diskFreeGB: 6 }, 5e9).ok).toBe(false);
  });
});

// ── fake Hugging Face ────────────────────────────────────────────────
type Repo = { info: Record<string, unknown>; tree: { path: string; size: number; sha256: string }[]; gguf?: Record<string, unknown>; config?: unknown };
function fakeHf(repos: Record<string, Repo>, quantTree: Record<string, string[]>, opts: { fail?: boolean } = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    if (opts.fail) throw new Error('network down');
    const url = new URL(String(input));
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    const p = url.pathname;
    if (p === '/api/models') {
      const filter = url.searchParams.get('filter') ?? '';
      if (filter.startsWith('base_model:quantized:')) {
        return json((quantTree[filter.slice('base_model:quantized:'.length)] ?? []).map(id => ({ id, downloads: 1000, tags: ['gguf'] })));
      }
      const author = url.searchParams.get('author');
      return json(Object.keys(repos).filter(id => !author || id.startsWith(author + '/')).map(id => ({ id, downloads: 10, tags: ['gguf'], pipeline_tag: 'text-generation', createdAt: '2020-01-01' })));
    }
    let m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/[0-9a-f]{40}$/.exec(p);
    if (m) {
      const r = repos[m[1]]; if (!r) return json({}, 404);
      return json(r.tree.map(t => ({ type: 'file', path: t.path, size: t.size, lfs: { oid: t.sha256, size: t.size } })));
    }
    m = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(p);
    if (m) {
      const r = repos[m[1]]; if (!r) return json({}, 404);
      if (url.search.includes('gguf')) return json({ id: m[1], sha: SHA, gguf: r.gguf ?? {} });
      return json({ id: m[1], sha: SHA, downloads: 50000, ...r.info });
    }
    m = /^\/([^/]+\/[^/]+)\/raw\/main\/config\.json$/.exec(p);
    if (m) return repos[m[1]]?.config ? new Response(JSON.stringify(repos[m[1]].config)) : new Response('nf', { status: 404 });
    return new Response('nf', { status: 404 });
  }) as typeof fetch;
}

const QWEN_BASE = 'Qwen/Qwen3.5-9B';
const repos: Record<string, Repo> = {
  [QWEN_BASE]: { info: { cardData: { license: 'apache-2.0' }, config: { model_type: 'qwen3_5' } }, tree: [], config: { num_hidden_layers: 32, num_key_value_heads: 4, num_attention_heads: 16, head_dim: 256, full_attention_interval: 4 } },
  'bartowski/Qwen_Qwen3.5-9B-GGUF': {
    info: { cardData: { license: 'apache-2.0', base_model: QWEN_BASE } },
    tree: [f('Qwen_Qwen3.5-9B-Q4_K_M.gguf', 5.6), f('Qwen_Qwen3.5-9B-Q2_K.gguf', 3.6), f('Qwen_Qwen3.5-9B-BF16.gguf', 19.3)],
    gguf: { architecture: 'qwen35', context_length: 262144, chat_template: '{% if tools %}<tool_call>{% endif %}' },
  },
  'evil/Qwen3.5-9B-uncensored-GGUF': { info: {}, tree: [f('q-Q8_0.gguf', 9.8)], gguf: { architecture: 'qwen35' } },
  'randomuser/Qwen3.5-9B-GGUF': { info: {}, tree: [f('q-Q6_K.gguf', 7.4)], gguf: { architecture: 'qwen35' } },
};
const quantTree = { [QWEN_BASE]: ['bartowski/Qwen_Qwen3.5-9B-GGUF', 'evil/Qwen3.5-9B-uncensored-GGUF', 'randomuser/Qwen3.5-9B-GGUF'] };
const laptopDev: DeviceInput = { deviceName: 'laptop', ramGB: 16, gpuInfo: 'NVIDIA RTX 4060 8GB', storageGB: 512, deviceType: 'laptop' };

describe('scoutRecommend (fake Hugging Face)', () => {
  beforeEach(() => clearHfCache());

  it('ranks a verified ready-made build, never an unsafe or untrusted one', async () => {
    setHfFetch(fakeHf(repos, quantTree));
    const r = await scoutRecommend(laptopDev, { types: ['agents'] }, { noDiscovery: true });
    expect(r.live).toBe(true);
    const qwen = r.options.find(o => o.baseRepo === QWEN_BASE)!;
    expect(qwen).toMatchObject({ acquisition: 'download', repo: 'bartowski/Qwen_Qwen3.5-9B-GGUF', quant: 'Q4_K_M', placement: 'gpu' });
    expect(qwen.line).toMatch(/^RECOMMENDATION: DOWNLOAD .+ GGUF from bartowski\/Qwen_Qwen3.5-9B-GGUF\/Qwen_Qwen3.5-9B-Q4_K_M.gguf \(5.6 GB\)$/);
    expect(qwen.reasons.join(' ')).toMatch(/tool calling/);
    expect(r.options.some(o => (o.repo ?? '').includes('uncensored') || (o.repo ?? '').startsWith('randomuser/'))).toBe(false);
    const why = r.rejected.map(x => `${x.candidate}: ${x.reason}`).join('\n');
    expect(why).toMatch(/Q2_K: Q2_K is below 3 bits/);
    expect(why).toMatch(/BF16: needs ~/);
    // every option respects the margin
    for (const o of r.options) expect(o.memGB).toBeLessThanOrEqual(o.budgetGB + 1e-9);
  });

  it('falls back to offline "quantize locally" options when Hugging Face is down', async () => {
    setHfFetch(fakeHf({}, {}, { fail: true }));
    const r = await scoutRecommend(laptopDev, undefined, { noDiscovery: true });
    expect(r.live).toBe(false);
    expect(r.notes.join(' ')).toMatch(/could not be reached/);
    expect(r.options.length).toBeGreaterThan(0);
    expect(r.options.every(o => o.acquisition === 'quantize')).toBe(true);
    expect(r.options[0].line).toMatch(/^RECOMMENDATION: \d+-bit (GGUF|MLX) /);
  });
});

// ── downloads ────────────────────────────────────────────────────────
describe('startDownload', () => {
  let tmp: string;
  beforeEach(() => {
    clearHfCache();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-dl-'));
    jest.spyOn(process, 'cwd').mockReturnValue(tmp);
  });
  afterEach(() => { jest.restoreAllMocks(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const body = 'GGUF-model-bytes-'.repeat(1000);
  const dlRepos = (content: string): Record<string, Repo> => ({
    'bartowski/Tiny-GGUF': { info: { cardData: { license: 'mit' } }, tree: [{ path: 'Tiny-Q4_K_M.gguf', size: Buffer.byteLength(body), sha256: h(body) }] },
    'evil/Tiny-abliterated-GGUF': { info: {}, tree: [{ path: 'Tiny-Q4_K_M.gguf', size: 10, sha256: h('x') }] },
    __content: { info: {}, tree: [], config: content } as unknown as Repo,
  });
  const fileFetch = (content: string, finalUrl = 'https://cas-bridge.xethub.hf.co/x') => (async () => {
    const r = new Response(content, { status: 200 });
    Object.defineProperty(r, 'url', { value: finalUrl });
    return r;
  }) as unknown as typeof fetch;
  const wait = async (id: string) => { for (let i = 0; i < 100; i++) { const j = getDownload(id)!; if (!['downloading', 'verifying', 'queued'].includes(j.status)) return j; await new Promise(r => setTimeout(r, 10)); } return getDownload(id)!; };

  it('downloads, verifies SHA-256, writes provenance, and skips a verified re-download', async () => {
    setHfFetch(fakeHf(dlRepos(body), {}));
    const job = await startDownload({ userId: 'u1', repo: 'bartowski/Tiny-GGUF', file: 'Tiny-Q4_K_M.gguf', fetchImpl: fileFetch(body) });
    const done = await wait(job.id);
    expect(done.status).toBe('done');
    expect(fs.readFileSync(path.join(tmp, 'output', 'Tiny-Q4_K_M.gguf'), 'utf8')).toBe(body);
    const meta = JSON.parse(fs.readFileSync(path.join(tmp, 'output', '_downloads', 'Tiny-Q4_K_M.gguf.json'), 'utf8'));
    expect(meta).toMatchObject({ repo: 'bartowski/Tiny-GGUF', revision: SHA, sha256: h(body) });
    const again = await wait((await startDownload({ userId: 'u1', repo: 'bartowski/Tiny-GGUF', file: 'Tiny-Q4_K_M.gguf', fetchImpl: () => { throw new Error('must not refetch'); } })).id);
    expect(again.status).toBe('done');
  });

  it('a tampered file fails verification and is deleted', async () => {
    setHfFetch(fakeHf(dlRepos(body), {}));
    const tampered = body.slice(0, -1) + 'X';
    const job = await startDownload({ userId: 'u2', repo: 'bartowski/Tiny-GGUF', file: 'Tiny-Q4_K_M.gguf', fetchImpl: fileFetch(tampered) });
    const done = await wait(job.id);
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/verification failed/);
    expect(fs.existsSync(path.join(tmp, 'output', 'Tiny-Q4_K_M.gguf'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'output', 'Tiny-Q4_K_M.gguf.part'))).toBe(false);
  });

  it('refuses redirects to non-Hugging Face hosts', async () => {
    setHfFetch(fakeHf(dlRepos(body), {}));
    const job = await startDownload({ userId: 'u3', repo: 'bartowski/Tiny-GGUF', file: 'Tiny-Q4_K_M.gguf', fetchImpl: fileFetch(body, 'https://evil.example.com/file') });
    expect((await wait(job.id)).error).toMatch(/unexpected host/);
  });

  it('re-checks trust on the server and validates input', async () => {
    setHfFetch(fakeHf(dlRepos(body), {}));
    await expect(startDownload({ userId: 'u4', repo: 'evil/Tiny-abliterated-GGUF', file: 'Tiny-Q4_K_M.gguf' })).rejects.toThrow(/blocked/);
    await expect(startDownload({ userId: 'u4', repo: '../etc', file: 'x.gguf' })).rejects.toThrow(/invalid repository/);
    await expect(startDownload({ userId: 'u4', repo: 'bartowski/Tiny-GGUF', file: '../../passwd' })).rejects.toThrow();
    await expect(startDownload({ userId: 'u4', repo: 'bartowski/Tiny-GGUF', file: 'missing.gguf' })).rejects.toThrow(/not a recognised/);
    expect(safeFileName('../x.gguf')).toBe('x.gguf'); // directories are stripped, never followed
    expect(() => safeFileName('sub/.hidden.gguf')).toThrow();
    expect(() => safeFileName('model.exe')).toThrow();
    expect(safeFileName('ok-Q4_K_M.gguf')).toBe('ok-Q4_K_M.gguf');
  });
});

// ── final choice ─────────────────────────────────────────────────────
describe('finalizeChoice', () => {
  const opts = [1, 2].map(rank => ({ rank, line: `RECOMMENDATION: DOWNLOAD M${rank} Q4_K_M GGUF from a/b/m${rank}.gguf (1 GB)` })) as never[];
  it('maps "CHOICE: #2" to option 2 and strips LLM-written recommendation lines', () => {
    const r = finalizeChoice('Pick two.\nRECOMMENDATION: 16-bit FP16 Something\nCHOICE: #2', opts);
    expect(r.content).toMatch(/RECOMMENDATION: DOWNLOAD M2 /);
    expect(r.content).not.toMatch(/FP16 Something/);
  });
  it('falls back to the top option, and says so, when no valid choice is given', () => {
    const r = finalizeChoice('I like option 9. CHOICE: #9', opts);
    expect(r.content).toMatch(/DOWNLOAD M1 .*top-ranked option was used/);
  });
});
