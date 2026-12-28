#!/usr/bin/env node
/**
 * Update the bundled llama.cpp runtime to an official ggml-org/llama.cpp release.
 *
 *   node scripts/update-llama-cpp.mjs b11972
 *
 * For each platform it downloads the release asset, verifies the SHA-256 digest GitHub publishes,
 * extracts only what llama-server needs into bin/<platform>/, and writes bin/<platform>/runtime.json
 * (build, commit, backends, supported model architectures, asset digest). The app reports
 * runtime.json to the Nexus server so recommendations only include models this build can load.
 *
 * Windows and Linux use the Vulkan builds: one package that uses NVIDIA/AMD/Intel GPUs when a Vulkan
 * driver is present and falls back to the bundled CPU backends otherwise. macOS uses Metal (arm64).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAG = process.argv[2];
if (!/^b\d+$/.test(TAG ?? '')) {
  console.error('usage: node scripts/update-llama-cpp.mjs b<build>   (e.g. b11972)');
  process.exit(2);
}

const PLATFORMS = [
  { dir: 'win-x64', asset: `llama-${TAG}-bin-win-vulkan-x64.zip`, backends: ['vulkan', 'cpu'] },
  { dir: 'linux-x64', asset: `llama-${TAG}-bin-ubuntu-vulkan-x64.tar.gz`, backends: ['vulkan', 'cpu'] },
  { dir: 'darwin-arm64', asset: `llama-${TAG}-bin-macos-arm64.tar.gz`, backends: ['metal', 'cpu'] },
  { dir: 'darwin-x64', asset: `llama-${TAG}-bin-macos-x64.tar.gz`, backends: ['cpu'] },
];

/** Files llama-server needs at runtime (everything else in the archive is tools/benchmarks). */
function isRuntimeFile(name) {
  const n = name.toLowerCase();
  if (/^llama-server(\.exe)?$/.test(n)) return true;
  if (n === 'license') return true;
  const SFX = '(\\.\\d+)*\\.(dll|so|dylib)(\\.\\d+)*$';
  if (new RegExp(`^(lib)?ggml(-[a-z0-9_]+)*${SFX}`).test(n)) return true;                 // ggml core + backends (cpu-*, vulkan, metal, blas, rpc)
  if (new RegExp(`^(lib)?llama(-server-impl|-common)?${SFX}`).test(n)) return true;        // libllama, server impl, common — not the bench/cli tools
  if (new RegExp(`^(lib)?mtmd${SFX}`).test(n)) return true;                                // multimodal (vision projectors)
  if (n === 'libomp.dll' || n === 'libomp140.x86_64.dll') return true;
  if (n.endsWith('.metal')) return true;
  return false;
}

/** Architectures llama.cpp knows about (superset; the scan keeps those present in this build). */
const ARCH_CANDIDATES = `llama llama4 deci falcon falcon-h1 grok gpt2 gptj gptneox mpt baichuan starcoder refact bert modern-bert
nomic-bert jina-bert-v2 bloom stablelm qwen qwen2 qwen2moe qwen2vl qwen3 qwen3moe qwen3next qwen35 qwen35moe qwen3vl qwen3vlmoe
phi2 phi3 phimoe plamo plamo2 codeshell orion internlm2 minicpm minicpm3 minicpm4 minicpm5 gemma gemma2 gemma3 gemma3n gemma4
gemma-embedding starcoder2 mamba mamba2 jamba xverse command-r cohere2 dbrx olmo olmo2 olmo3 olmoe openelm arctic deepseek
deepseek2 deepseek3 deepseek4 chatglm glm4 glm4moe bitnet t5 t5encoder jais nemotron nemotron_h nemotron_h_moe dory exaone
exaone4 rwkv6 rwkv7 granite granitemoe granitehybrid chameleon plm bailingmoe bailingmoe2 dots1 arcee ernie4_5 ernie4_5-moe
ernie5 hunyuan-moe hunyuan-dense smollm3 lfm2 lfm2moe lfm3 gpt-oss seed_oss apertus mistral3 ministral3 kimi-linear afmoe
grovemoe minimax-m2 cogvlm pangu-embedded`.split(/\s+/).filter(Boolean);
/** Long-established names the linker may store inside longer strings (suffix merging) — always supported. */
const BASELINE = ['llama', 'qwen', 'qwen2', 'bert', 'gemma', 'phi3'];

function printableStrings(buf) {
  const out = new Set();
  let start = -1;
  for (let i = 0; i <= buf.length; i++) {
    const c = i < buf.length ? buf[i] : 0;
    const printable = c >= 0x20 && c < 0x7f;
    if (printable && start < 0) start = i;
    if (!printable && start >= 0) {
      if (i - start >= 2 && i - start <= 40) out.add(buf.toString('latin1', start, i));
      start = -1;
    }
  }
  return out;
}

function scanArchs(dir) {
  const lib = fs.readdirSync(dir).find(f => /^(lib)?llama\.(dll|so(\.\d+)*|(\d+\.)*dylib)$/i.test(f) || /^libllama\.\d/.test(f));
  if (!lib) throw new Error(`no llama library found in ${dir}`);
  const strings = printableStrings(fs.readFileSync(path.join(dir, lib)));
  return Array.from(new Set([...ARCH_CANDIDATES.filter(a => strings.has(a)), ...BASELINE])).sort();
}

async function main() {
  const res = await fetch(`https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${TAG}`, { headers: { 'User-Agent': 'nexus-build', Accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`GitHub: ${res.status} for release ${TAG}`);
  const release = await res.json();
  const ref = await fetch(`https://api.github.com/repos/ggml-org/llama.cpp/git/ref/tags/${TAG}`, { headers: { 'User-Agent': 'nexus-build', Accept: 'application/vnd.github+json' } });
  const commit = ref.ok ? String((await ref.json()).object?.sha ?? '').slice(0, 12) || undefined : undefined;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `llama-${TAG}-`));

  for (const p of PLATFORMS) {
    const asset = release.assets.find(a => a.name === p.asset);
    if (!asset) throw new Error(`asset ${p.asset} not in ${TAG}`);
    const expected = String(asset.digest ?? '').replace(/^sha256:/, '');
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error(`no SHA-256 digest published for ${p.asset}`);

    const archive = path.join(work, p.asset);
    const dl = await fetch(asset.browser_download_url, { headers: { 'User-Agent': 'nexus-build' } });
    if (!dl.ok) throw new Error(`download ${p.asset}: ${dl.status}`);
    const buf = Buffer.from(await dl.arrayBuffer());
    const got = createHash('sha256').update(buf).digest('hex');
    if (got !== expected) throw new Error(`SHA-256 mismatch for ${p.asset}`);
    fs.writeFileSync(archive, buf);

    const unpack = path.join(work, p.dir);
    fs.mkdirSync(unpack, { recursive: true });
    if (p.asset.endsWith('.zip')) execFileSync('unzip', ['-q', '-o', archive, '-d', unpack]);
    else execFileSync('tar', ['-xzf', archive, '-C', unpack]);

    // Archives either contain files at the top level or inside llama-<tag>/
    const inner = fs.existsSync(path.join(unpack, `llama-${TAG}`)) ? path.join(unpack, `llama-${TAG}`) : unpack;
    const dest = path.join(ROOT, 'bin', p.dir);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    let count = 0;
    for (const name of fs.readdirSync(inner)) {
      if (!isRuntimeFile(name)) continue;
      const src = path.join(inner, name);
      const st = fs.lstatSync(src);
      if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), path.join(dest, name));
      else if (st.isFile()) { fs.copyFileSync(src, path.join(dest, name)); fs.chmodSync(path.join(dest, name), st.mode); }
      else continue;
      count++;
    }
    const archs = scanArchs(dest);
    const manifest = {
      engine: 'llama.cpp',
      build: TAG,
      commit,
      platform: p.dir,
      backends: p.backends,
      archs,
      source: asset.browser_download_url,
      sha256: expected,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dest, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n');
    console.log(`${p.dir}: ${count} files, ${archs.length} architectures, sha256 verified`);
  }
  fs.rmSync(work, { recursive: true, force: true });
}

main().catch(e => { console.error(e.message ?? e); process.exit(1); });
