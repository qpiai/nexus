// Run: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readGgufMetadata } = require('../src/gguf');
const { planLoad, checkDisk, memoryCritical, kvBytesPerToken } = require('../src/load-plan');
const deviceProfile = require('../src/device-profile');

// ── synthetic GGUF writer (spec v3) ──
function ggufBuffer(kvs, { truncateAt } = {}) {
  const parts = [];
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); };
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); };
  const str = (s) => { const b = Buffer.from(s, 'utf8'); u64(b.length); parts.push(b); };
  u32(0x46554747); u32(3); u64(0); u64(kvs.length);
  for (const [k, type, v] of kvs) {
    str(k); u32(type);
    if (type === 4) u32(v);
    else if (type === 8) str(v);
    else if (type === 9) { const [itemType, items] = v; u32(itemType); u64(items.length); for (const it of items) itemType === 8 ? str(it) : u32(it); }
  }
  const buf = Buffer.concat(parts);
  return truncateAt ? buf.subarray(0, truncateAt) : buf;
}
function tmpFile(buf) { const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-')), 'm.gguf'); fs.writeFileSync(p, buf); return p; }

const qwenLike = [
  ['general.architecture', 8, 'qwen35'], ['general.name', 8, 'Test'], ['qwen35.block_count', 4, 32],
  ['qwen35.context_length', 4, 262144], ['qwen35.embedding_length', 4, 4096], ['qwen35.attention.head_count', 4, 16],
  ['qwen35.attention.head_count_kv', 4, 4], ['qwen35.attention.key_length', 4, 256], ['qwen35.attention.value_length', 4, 256],
  ['qwen35.full_attention_interval', 4, 4],
  ['tokenizer.ggml.tokens', 9, [8, Array.from({ length: 5000 }, (_, i) => `tok${i}`)]],
];

test('gguf: reads architecture and attention shape, skips tokenizer arrays', () => {
  const m = readGgufMetadata(tmpFile(ggufBuffer(qwenLike)));
  assert.equal(m.architecture, 'qwen35');
  assert.equal(m.blockCount, 32);
  assert.equal(m.headCountKv, 4);
  assert.equal(m.fullAttentionInterval, 4);
});

test('gguf: per-layer KV head arrays give the exact number of attention layers', () => {
  const m = readGgufMetadata(tmpFile(ggufBuffer([
    ['general.architecture', 8, 'lfm3'], ['lfm3.block_count', 4, 6], ['lfm3.attention.head_count', 4, 16],
    ['lfm3.attention.head_count_kv', 9, [4, [0, 4, 0, 4, 0, 0]]], ['lfm3.embedding_length', 4, 2048],
  ])));
  assert.equal(m.kvLayers, 2);
  assert.equal(m.headCountKv, 4);
});

test('gguf: rejects non-GGUF, truncated and absurd headers instead of crashing', () => {
  assert.throws(() => readGgufMetadata(tmpFile(Buffer.from('not a model at all'))), /not a GGUF/);
  assert.throws(() => readGgufMetadata(tmpFile(ggufBuffer(qwenLike, { truncateAt: 60 }))), /truncated/);
  const huge = Buffer.alloc(24); huge.writeUInt32LE(0x46554747, 0); huge.writeUInt32LE(3, 4); huge.writeBigUInt64LE(0n, 8); huge.writeBigUInt64LE(10n ** 9n, 16);
  assert.throws(() => readGgufMetadata(tmpFile(huge)), /too many/);
});

test('gguf: real downloaded models (if present)', (t) => {
  const f = '/workspace/nexus/nexus/llm-integration-platform/output/LFM3-1.7B-QAD-Q4_0.gguf';
  if (!fs.existsSync(f)) return t.skip('model not present');
  const m = readGgufMetadata(f);
  assert.equal(m.architecture, 'lfm3');
  assert.ok(m.kvLayers > 0 && m.kvLayers < m.blockCount);
});

const meta9b = { architecture: 'qwen35', fileSize: 5.6e9, blockCount: 32, headCount: 16, headCountKv: 4, keyLength: 256, valueLength: 256, fullAttentionInterval: 4, contextLength: 262144 };
const runtime = { build: 'b11972', archs: ['qwen35', 'lfm3', 'llama'] };
const laptop = { ramTotalGB: 16, ramAvailableGB: 12, vramTotalGB: 8, vramFreeGB: 7.6 };

test('plan: hybrid KV is small (8 attention layers of 32)', () => {
  assert.equal(kvBytesPerToken(meta9b), 4 * 512 * 2 * 8);
});

test('plan: refuses architectures this llama.cpp build cannot load', () => {
  const r = planLoad({ meta: { ...meta9b, architecture: 'dory' }, runtime, mem: laptop });
  assert.equal(r.ok, false);
  assert.match(r.reason, /cannot load "dory"/);
});

test('plan: 9B Q4 on 16 GB + 8 GB GPU fits fully on the GPU with --fit and a VRAM margin', () => {
  const r = planLoad({ meta: meta9b, runtime, mem: laptop });
  assert.equal(r.ok, true);
  assert.equal(r.placement, 'gpu');
  assert.equal(r.ctx, 8192);
  assert.deepEqual(r.args.slice(0, 2), ['--ctx-size', '8192']);
  assert.ok(r.args.includes('--fit') && r.args.includes('on'));
  assert.ok(!r.args.includes('--n-gpu-layers'), 'GPU layers are left to llama.cpp --fit');
  assert.equal(r.args[r.args.indexOf('--fit-target') + 1], '1024');
});

test('plan: shrinks context before refusing, and never goes below the minimum', () => {
  const dense = { architecture: 'llama', fileSize: 4.5e9, blockCount: 32, headCount: 32, headCountKv: 8, keyLength: 128, contextLength: 131072 };
  const tight = { ramTotalGB: 8, ramAvailableGB: 7 };            // 5.6 GB budget, no GPU
  const r = planLoad({ meta: dense, runtime, mem: tight, wantCtx: 131072 });
  assert.equal(r.ok, true);
  assert.ok(r.ctx < 131072 && r.ctx >= 2048);
  assert.equal(r.placement, 'cpu');
  assert.equal(planLoad({ meta: dense, runtime, mem: tight, wantCtx: 131072, minCtx: 131072 }).ok, false);
});

test('plan: refuses a model that cannot fit, with a human reason', () => {
  const r = planLoad({ meta: { ...meta9b, fileSize: 19e9 }, runtime, mem: { ramTotalGB: 16, ramAvailableGB: 12 } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /needs about .* GB .* only .* GB can be used safely/);
});

test('plan: what other apps use right now counts (available RAM), not just total', () => {
  const busy = { ramTotalGB: 32, ramAvailableGB: 4 };
  assert.equal(planLoad({ meta: meta9b, runtime, mem: busy }).ok, false);
  assert.equal(planLoad({ meta: meta9b, runtime, mem: { ramTotalGB: 32, ramAvailableGB: 24 } }).ok, true);
});

test('plan: Apple unified memory uses only the RAM budget', () => {
  const r = planLoad({ meta: meta9b, runtime, mem: { ramTotalGB: 18, ramAvailableGB: 14, unified: true } });
  assert.equal(r.ok, true);
  assert.equal(r.placement, 'unified');
  assert.equal(r.estimate.vramBudgetGB, 0);
});

test('disk and watchdog rules', () => {
  assert.equal(checkDisk(10e9, 7e9).ok, true);
  assert.equal(checkDisk(8e9, 7e9).ok, false);
  assert.match(checkDisk(8e9, 7e9).reason, /needs 8.8 GB free/);
  assert.equal(memoryCritical(16, 0.5), true);   // < 5% of 16 GB
  assert.equal(memoryCritical(16, 2), false);
  assert.equal(memoryCritical(4, 0.3), true);    // absolute floor 0.4 GB
});

test('device profile: measures this machine', async () => {
  deviceProfile._resetCache();
  const p = await deviceProfile.collectProfile({ modelsDir: os.tmpdir(), runtimeDir: path.join(__dirname, '..', 'bin', process.platform === 'win32' ? 'win-x64' : 'linux-x64'), appVersion: 'test' });
  assert.ok(p.ramTotalGB > 0 && p.ramFreeGB > 0 && p.ramFreeGB <= p.ramTotalGB + 0.01);
  assert.ok(p.diskTotalGB > 0 && p.diskFreeGB >= 0);
  assert.ok(['windows', 'linux', 'macos', 'other'].includes(p.os));
  assert.equal(p.runtime.build, 'b11972');
  assert.ok(p.runtime.archs.includes('lfm3'));
  const live = await deviceProfile.liveValues(os.tmpdir());
  assert.ok(live.ramFreeGB > 0);
});

test('runtime devices: only GPUs llama.cpp can use count', () => {
  const out = 'Available devices:\n  Vulkan0: NVIDIA GeForce RTX 4060 Laptop GPU (8188 MiB, 7623 MiB free)\n  Vulkan1: Intel(R) UHD Graphics (16000 MiB, 15000 MiB free)\n';
  const d = deviceProfile.parseListDevices(out);
  assert.equal(d.length, 2);
  assert.deepEqual([d[0].backend, d[0].vendor, d[0].vramGB], ['vulkan', 'nvidia', 8]);
  assert.equal(d[1].name, 'Intel(R) UHD Graphics');
  assert.deepEqual(deviceProfile.parseListDevices('Available devices:\n  (none)\n'), []);
});

test('plan: with no usable GPU, capacity is RAM only (a detected-but-unusable GPU adds nothing)', () => {
  const big = { ...meta9b, fileSize: 160e9, kvLayers: 8 };
  // 216 GB RAM machine: 151 GB RAM budget. A 160 GB model must be refused when the runtime can't use the GPU…
  assert.equal(planLoad({ meta: big, runtime, mem: { ramTotalGB: 216, ramAvailableGB: 209 } }).ok, false);
  // …even though it would "fit" if an unusable 80 GB GPU were wrongly counted.
  assert.equal(planLoad({ meta: big, runtime, mem: { ramTotalGB: 216, ramAvailableGB: 209, vramTotalGB: 80, vramFreeGB: 79 } }).ok, true);
});

test('plan: --no-repack only when the repacked duplicate would not fit but one copy does (CPU placement)', () => {
  const m8b = { architecture: 'llama', fileSize: 5.03e9, blockCount: 36, headCount: 32, headCountKv: 8, keyLength: 128, contextLength: 40960 };
  // 10 GB RAM, no GPU: budget 7 GB. One copy (+KV +overhead = 6.4 GB) fits, a second copy does not -> lean.
  // (8 GB is still refused: 6.1 GB needed vs a 5.6 GB safety budget — the margins are unchanged.)
  const r = planLoad({ meta: m8b, runtime, mem: { ramTotalGB: 10, ramAvailableGB: 9 }, wantCtx: 4096 });
  assert.equal(r.ok, true); assert.equal(r.placement, 'cpu'); assert.equal(r.leanRepack, true);
  assert.equal(planLoad({ meta: m8b, runtime, mem: { ramTotalGB: 8, ramAvailableGB: 7 }, wantCtx: 4096 }).ok, false);
  assert.ok(r.args.includes('--no-repack'));
  // 32 GB RAM: plenty of room, keep the default (repack can speed up some CPUs).
  const big = planLoad({ meta: m8b, runtime, mem: { ramTotalGB: 32, ramAvailableGB: 28 }, wantCtx: 4096 });
  assert.equal(big.leanRepack, false); assert.ok(!big.args.includes('--no-repack'));
  // Fully on the GPU: weights are not repacked on the CPU, flag never added.
  const gpu = planLoad({ meta: m8b, runtime, mem: { ramTotalGB: 10, ramAvailableGB: 9, vramTotalGB: 24, vramFreeGB: 23 }, wantCtx: 4096 });
  assert.equal(gpu.placement, 'gpu'); assert.ok(!gpu.args.includes('--no-repack'));
});
