// Decide whether (and how) a model can be loaded on this machine without hurting it.
// The device must never be pushed into swap/OOM: we refuse with a reason instead.
//
//  - architecture must be supported by this app's llama.cpp build (runtime.json)
//  - weights + KV cache + overhead must fit the safety budget:
//      RAM  ≤ min(70% of total, 85% of currently available)
//      VRAM ≤ 90% of total (and of free, when measured) — llama.cpp's own --fit places layers
//  - the context is reduced (never below 2048 or what the caller requires) until it fits
const MARGINS = { ramOfTotal: 0.70, ramOfAvailable: 0.85, vramOfTotal: 0.90, minCtx: 2048, defaultCtx: 8192, overheadGB: 0.5, overheadFraction: 0.05 };

/** KV cache bytes per token (f16), using per-layer info when the GGUF provides it. */
function kvBytesPerToken(meta) {
  const kvHeads = meta.headCountKv || meta.headCount;
  const headDim = meta.keyLength || (meta.embeddingLength && meta.headCount ? meta.embeddingLength / meta.headCount : 0);
  const valDim = meta.valueLength || headDim;
  if (!kvHeads || !headDim || !meta.blockCount) return null;
  let layers = meta.blockCount;
  if (meta.kvLayers) layers = meta.kvLayers;                          // hybrid: only attention layers keep KV
  else if (meta.fullAttentionInterval) layers = Math.ceil(meta.blockCount / meta.fullAttentionInterval);
  return kvHeads * (headDim + valDim) * 2 * layers;                    // K + V, 2 bytes each
}

/**
 * @param {object} p
 * @param {object} p.meta            readGgufMetadata() result
 * @param {number} [p.projectorBytes]
 * @param {{archs?: string[], build?: string}|null} p.runtime   bin/<platform>/runtime.json
 * @param {{ramTotalGB:number, ramAvailableGB:number, vramTotalGB?:number, vramFreeGB?:number, unified?:boolean}} p.mem
 * @param {number} [p.wantCtx]
 * @param {number} [p.minCtx]
 */
function planLoad({ meta, projectorBytes = 0, runtime, mem, wantCtx, minCtx }) {
  const GB = 1e9;
  if (!meta || !meta.architecture) return { ok: false, reason: 'Not a valid GGUF model file.' };
  if (runtime && Array.isArray(runtime.archs) && runtime.archs.length && !runtime.archs.includes(meta.architecture)) {
    return { ok: false, reason: `This app's llama.cpp (${runtime.build || 'bundled'}) cannot load "${meta.architecture}" models yet. Update the Nexus app, or choose another model.` };
  }

  const weightsGB = (meta.fileSize + projectorBytes) / GB;
  const overheadGB = MARGINS.overheadGB + weightsGB * MARGINS.overheadFraction;
  const perToken = kvBytesPerToken(meta);
  // Unknown attention shape → assume a heavy cache (safe side): ~0.125 MB/token per GB of weights.
  const kvGB = (ctx) => (perToken ? perToken * ctx : 0.000125e9 * weightsGB * ctx) / GB;

  const ramBudget = Math.min(mem.ramTotalGB * MARGINS.ramOfTotal, mem.ramAvailableGB * MARGINS.ramOfAvailable);
  const vramBudget = !mem.unified && mem.vramTotalGB
    ? Math.min(mem.vramTotalGB * MARGINS.vramOfTotal, mem.vramFreeGB !== undefined ? mem.vramFreeGB * MARGINS.vramOfTotal : Infinity)
    : 0;
  const capacity = ramBudget + vramBudget;

  const floor = Math.max(MARGINS.minCtx, minCtx || 0);
  const maxCtx = meta.contextLength ? Math.max(floor, meta.contextLength) : Infinity;
  let ctx = Math.min(Math.max(wantCtx || MARGINS.defaultCtx, floor), maxCtx);
  const tries = [];
  for (let c = ctx; c >= floor; c = Math.floor(c / 2)) tries.push(c);
  if (tries[tries.length - 1] !== floor) tries.push(floor);

  for (const c of tries) {
    const total = weightsGB + kvGB(c) + overheadGB;
    if (total <= capacity) {
      // Margin llama.cpp's --fit keeps free on each GPU: 10% of VRAM, at least 1 GiB.
      const fitTargetMiB = Math.max(1024, Math.round((mem.vramTotalGB || 0) * 0.10 * 1024));
      const args = ['--ctx-size', String(c), '--fit', 'on', '--fit-target', String(fitTargetMiB), '--fit-ctx', String(c)];
      // CPU weight repacking keeps a second, repacked copy of the weights in RAM (measured ~2x the file for
      // Q4_K_M on x86). When that duplicate would not fit but a single copy does, turn it off: the Qwen3 study
      // (research/lab) measured no speed loss on AVX2 and a 4 GB lower footprint for an 8B Q4_K_M model.
      const placement = mem.unified ? 'unified' : total <= vramBudget ? 'gpu' : vramBudget > 0 ? 'partial_gpu' : 'cpu';
      const repackDuplicate = placement === 'cpu' || placement === 'partial_gpu';
      const leanRepack = repackDuplicate && total + weightsGB > capacity;
      if (leanRepack) args.push('--no-repack');
      return {
        ok: true,
        ctx: c,
        args,
        estimate: {
          weightsGB: +weightsGB.toFixed(2), kvGB: +kvGB(c).toFixed(2), overheadGB: +overheadGB.toFixed(2), totalGB: +total.toFixed(2),
          ramBudgetGB: +ramBudget.toFixed(2), vramBudgetGB: +vramBudget.toFixed(2), headroomPct: Math.round((1 - total / capacity) * 100),
        },
        placement,
        leanRepack,
      };
    }
  }
  const need = weightsGB + kvGB(floor) + overheadGB;
  return {
    ok: false,
    reason: `Model needs about ${need.toFixed(1)} GB even with a ${floor}-token context, but only ${capacity.toFixed(1)} GB can be used safely right now `
      + `(${Math.round(MARGINS.ramOfTotal * 100)}% of RAM${vramBudget ? ' plus 90% of GPU memory' : ''}, after what other apps are using). Close some apps or pick a smaller model.`,
    estimate: { totalGB: +need.toFixed(2), ramBudgetGB: +ramBudget.toFixed(2), vramBudgetGB: +vramBudget.toFixed(2) },
  };
}

/** Disk check before downloading: need 1.25× the file size free. */
function checkDisk(freeBytes, downloadBytes) {
  if (!Number.isFinite(freeBytes) || !Number.isFinite(downloadBytes) || downloadBytes <= 0) return { ok: true };
  const need = downloadBytes * 1.25;
  return need <= freeBytes
    ? { ok: true }
    : { ok: false, reason: `Not enough disk space: the download needs ${(need / 1e9).toFixed(1)} GB free (incl. margin), ${(freeBytes / 1e9).toFixed(1)} GB available.` };
}

/** Watchdog rule: unload when the system is about to run out of memory. */
function memoryCritical(ramTotalGB, ramAvailableGB) {
  return ramAvailableGB < Math.max(0.4, ramTotalGB * 0.05);
}

module.exports = { planLoad, checkDisk, memoryCritical, kvBytesPerToken, MARGINS };
