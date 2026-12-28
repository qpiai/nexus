// Minimal, defensive GGUF metadata reader (header only — never loads tensors).
// Spec: https://github.com/ggml-org/ggml/blob/master/docs/gguf.md
// Used to check a model against this app's llama.cpp build and to plan memory before loading.
const fs = require('fs');

const MAX_KEY = 64 * 1024;
const MAX_STRING = 32 * 1024 * 1024;
const MAX_ARRAY = 20 * 1000 * 1000;
const MAX_KV = 100000;

class Reader {
  constructor(fd, size) {
    this.fd = fd; this.size = size; this.pos = 0;
    this.buf = Buffer.alloc(1 << 20); this.bufStart = 0; this.bufLen = 0;
  }
  ensure(n) {
    if (n > this.buf.length) {
      this.buf = Buffer.alloc(n);
      this.bufLen = 0;
    }
    const off = this.pos - this.bufStart;
    if (off >= 0 && off + n <= this.bufLen) return;
    if (this.pos + n > this.size) throw new Error('GGUF header is truncated');
    this.bufStart = this.pos;
    this.bufLen = fs.readSync(this.fd, this.buf, 0, this.buf.length, this.pos);
    if (this.bufLen < n) throw new Error('GGUF header is truncated');
  }
  take(n) { this.ensure(n); const o = this.pos - this.bufStart; this.pos += n; return o; }
  u8() { return this.buf.readUInt8(this.take(1)); }
  i8() { return this.buf.readInt8(this.take(1)); }
  u16() { return this.buf.readUInt16LE(this.take(2)); }
  i16() { return this.buf.readInt16LE(this.take(2)); }
  u32() { return this.buf.readUInt32LE(this.take(4)); }
  i32() { return this.buf.readInt32LE(this.take(4)); }
  f32() { return this.buf.readFloatLE(this.take(4)); }
  f64() { return this.buf.readDoubleLE(this.take(8)); }
  u64() { const v = this.buf.readBigUInt64LE(this.take(8)); if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('GGUF value too large'); return Number(v); }
  i64() { return Number(this.buf.readBigInt64LE(this.take(8))); }
  str(max) {
    const len = this.u64();
    if (len > max) throw new Error(`GGUF string too long (${len})`);
    if (len <= this.buf.length) { const o = this.take(len); return this.buf.toString('utf8', o, o + len); }
    this.pos += len; // skip very long strings (e.g. huge chat templates) without buffering them
    if (this.pos > this.size) throw new Error('GGUF header is truncated');
    return '';
  }
  skip(n) { this.pos += n; if (this.pos > this.size) throw new Error('GGUF header is truncated'); }
}

const SCALAR_SIZE = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

function readValue(r, type, keep) {
  switch (type) {
    case 0: return r.u8();
    case 1: return r.i8();
    case 2: return r.u16();
    case 3: return r.i16();
    case 4: return r.u32();
    case 5: return r.i32();
    case 6: return r.f32();
    case 7: return r.u8() !== 0;
    case 8: return r.str(MAX_STRING);
    case 10: return r.u64();
    case 11: return r.i64();
    case 12: return r.f64();
    case 9: {
      const itemType = r.u32();
      const count = r.u64();
      if (count > MAX_ARRAY) throw new Error('GGUF array too long');
      if (!keep) { // skip without materializing (tokenizer vocab etc.)
        if (SCALAR_SIZE[itemType] !== undefined) { r.skip(count * SCALAR_SIZE[itemType]); return null; }
        for (let i = 0; i < count; i++) readValue(r, itemType, false);
        return null;
      }
      const out = [];
      for (let i = 0; i < Math.min(count, 4096); i++) out.push(readValue(r, itemType, true));
      for (let i = 4096; i < count; i++) readValue(r, itemType, false);
      return out;
    }
    default: throw new Error(`unknown GGUF value type ${type}`);
  }
}

/** Read the metadata that matters for compatibility and memory planning. */
function readGgufMetadata(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const r = new Reader(fd, size);
    if (r.u32() !== 0x46554747) throw new Error('not a GGUF file');
    const version = r.u32();
    if (version < 2 || version > 3) throw new Error(`unsupported GGUF version ${version}`);
    const tensorCount = r.u64();
    const kvCount = r.u64();
    if (kvCount > MAX_KV) throw new Error('GGUF has too many metadata entries');
    const kv = {};
    let arch = null;
    for (let i = 0; i < kvCount; i++) {
      const key = r.str(MAX_KEY);
      const type = r.u32();
      // Keep scalars and small per-layer arrays; skip tokenizer data.
      const keep = !key.startsWith('tokenizer.');
      const value = readValue(r, type, keep);
      if (keep && value !== null && !(typeof value === 'string' && key === 'tokenizer.chat_template')) kv[key] = value;
      if (key === 'general.architecture') arch = value;
    }
    const a = (k) => (arch ? kv[`${arch}.${k}`] : undefined);
    const perLayer = (v) => (Array.isArray(v) ? v : undefined);
    const headCountKv = a('attention.head_count_kv');
    const kvHeadsPerLayer = perLayer(headCountKv);
    return {
      version,
      tensorCount,
      fileSize: size,
      architecture: arch,
      name: kv['general.name'],
      sizeLabel: kv['general.size_label'],
      quantVersion: kv['general.quantization_version'],
      fileType: kv['general.file_type'],
      blockCount: a('block_count'),
      contextLength: a('context_length'),
      embeddingLength: a('embedding_length'),
      headCount: perLayer(a('attention.head_count')) ? Math.max(...a('attention.head_count')) : a('attention.head_count'),
      // Some hybrid models give a per-layer array (0 = no attention / no KV cache on that layer).
      headCountKv: kvHeadsPerLayer ? Math.max(...kvHeadsPerLayer) : headCountKv,
      kvLayers: kvHeadsPerLayer ? kvHeadsPerLayer.filter(n => n > 0).length : undefined,
      keyLength: a('attention.key_length'),
      valueLength: a('attention.value_length'),
      slidingWindow: a('attention.sliding_window'),
      fullAttentionInterval: a('full_attention_interval'),
      expertCount: a('expert_count'),
      expertUsedCount: a('expert_used_count'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readGgufMetadata };
