// Measured hardware profile of this machine, reported to the Nexus server so recommendations use
// real numbers (RAM available now, GPU memory, free disk, this app's llama.cpp build) instead of
// what someone typed into a form. Best-effort and never throws.
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function run(cmd, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    try { execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, out) => resolve(err ? '' : String(out || ''))); }
    catch (_) { resolve(''); }
  });
}

const GiB = 1024 ** 3;
const round = (n) => Math.round(n * 100) / 100;

/** RAM the OS can give to a new process now (Linux: MemAvailable includes reclaimable cache). */
function ramAvailableGB() {
  if (process.platform === 'linux') {
    try {
      const m = /MemAvailable:\s+(\d+)\s+kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
      if (m) return round((Number(m[1]) * 1024) / GiB);
    } catch (_) {}
  }
  return round(os.freemem() / GiB);
}

function disk(dir) {
  try {
    const st = fs.statfsSync(dir);
    return { totalGB: round((st.blocks * st.bsize) / 1e9), freeGB: round((st.bavail * st.bsize) / 1e9) };
  } catch (_) { return {}; }
}

async function nvidiaGpus() {
  const out = await run('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits']);
  return out.trim().split('\n').filter(Boolean).map((l) => {
    const [name, total, free] = l.split(',').map((s) => s.trim());
    return { name, vendor: 'nvidia', vramGB: round(Number(total) / 1024), vramFreeGB: round(Number(free) / 1024) };
  }).filter((g) => g.name && g.vramGB > 0);
}

/** Windows: 64-bit VRAM size from the display-adapter registry keys (WMI's AdapterRAM caps at 4 GB). */
async function windowsGpus() {
  const ps = "Get-ItemProperty 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | "
    + "Where-Object { $_.'HardwareInformation.qwMemorySize' } | ForEach-Object { \"$($_.DriverDesc)|$($_.'HardwareInformation.qwMemorySize')\" }";
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 8000);
  return out.trim().split('\n').filter(Boolean).map((l) => {
    const [name, bytes] = l.trim().split('|');
    const vendor = /nvidia/i.test(name) ? 'nvidia' : /amd|radeon/i.test(name) ? 'amd' : /intel/i.test(name) ? 'intel' : undefined;
    return { name, vendor, vramGB: round(Number(bytes) / GiB) };
  }).filter((g) => g.name && g.vramGB > 0.25);
}

/** Linux AMD (amdgpu sysfs). */
function linuxAmdGpus() {
  const out = [];
  try {
    for (const card of fs.readdirSync('/sys/class/drm').filter((c) => /^card\d+$/.test(c))) {
      const dev = `/sys/class/drm/${card}/device`;
      try {
        const total = Number(fs.readFileSync(`${dev}/mem_info_vram_total`, 'utf8'));
        const used = Number(fs.readFileSync(`${dev}/mem_info_vram_used`, 'utf8'));
        let name = 'AMD GPU';
        try { name = fs.readFileSync(`${dev}/product_name`, 'utf8').trim() || name; } catch (_) {}
        if (total > 0) out.push({ name, vendor: 'amd', vramGB: round(total / GiB), vramFreeGB: round((total - used) / GiB) });
      } catch (_) {}
    }
  } catch (_) {}
  return out;
}

async function hasBattery() {
  if (process.platform === 'linux') {
    try { return fs.readdirSync('/sys/class/power_supply').some((d) => /^BAT/i.test(d)); } catch (_) { return false; }
  }
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue | Measure-Object).Count']);
    return Number(out.trim()) > 0;
  }
  if (process.platform === 'darwin') {
    const model = await run('sysctl', ['-n', 'hw.model']);
    return /book/i.test(model);
  }
  return false;
}

// ── GPUs the bundled llama.cpp can actually use ──
// A GPU that nvidia-smi sees is useless to us if the runtime has no working backend for it (e.g. the
// Vulkan build on a Linux box without a Vulkan loader). Planning must only count memory llama.cpp
// will really use, so the runtime itself is asked: `llama-server --list-devices`.
let launcher = null; // { bin, env }
function setRuntimeLauncher(l) { launcher = l; }

/** Parse "  Vulkan0: NVIDIA GeForce RTX 4060 (8188 MiB, 7623 MiB free)" lines. */
function parseListDevices(out) {
  const devices = [];
  for (const line of String(out).split('\n')) {
    const m = /^\s*([A-Za-z]+\d+):\s*(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)\s*$/.exec(line);
    if (!m) continue;
    const [, id, name, total, free] = m;
    const backend = id.replace(/\d+$/, '').toLowerCase();
    if (backend === 'cpu') continue;
    const vendor = /nvidia|geforce|rtx|quadro|tesla/i.test(name) ? 'nvidia' : /amd|radeon/i.test(name) ? 'amd' : /intel|arc/i.test(name) ? 'intel' : /apple|m\d/i.test(name) ? 'apple' : undefined;
    devices.push({ id, backend, name, vendor, vramGB: round(Number(total) / 1024), vramFreeGB: round(Number(free) / 1024) });
  }
  return devices;
}

async function runtimeDevices() {
  if (!launcher || !fs.existsSync(launcher.bin)) return null; // unknown → caller treats as "no usable GPU"
  const out = await new Promise((resolve) => {
    try {
      execFile(launcher.bin, ['--list-devices'], { timeout: 15000, windowsHide: true, env: launcher.env }, (err, stdout, stderr) => resolve(`${stdout || ''}\n${stderr || ''}`));
    } catch (_) { resolve(''); }
  });
  return parseListDevices(out);
}

let staticCache = null; // GPU names/totals and battery don't change while the app runs

async function staticInfo() {
  if (staticCache) return staticCache;
  // What the OS reports (for information) …
  let detected = await nvidiaGpus();
  if (!detected.length && process.platform === 'win32') detected = await windowsGpus();
  if (!detected.length && process.platform === 'linux') detected = linuxAmdGpus();
  // … and what llama.cpp can actually use (the only GPUs that count for planning).
  const usable = await runtimeDevices();
  const gpus = (usable || []).map((d) => {
    // Prefer the OS's exact VRAM for the same card when we have it.
    const os = detected.find((g) => g.name && d.name && (g.name.includes(d.name) || d.name.includes(g.name)));
    return { name: d.name, vendor: d.vendor || (os && os.vendor), backend: d.backend, vramGB: d.vramGB || (os && os.vramGB), vramFreeGB: d.vramFreeGB };
  });
  staticCache = { gpus, detectedGpus: detected, laptop: await hasBattery() };
  return staticCache;
}

function loadRuntime(runtimeDir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'runtime.json'), 'utf8'));
    return { engine: m.engine, build: m.build, archs: m.archs, backends: m.backends };
  } catch (_) { return null; }
}

/** Live free values (cheap; nvidia-smi only when an NVIDIA GPU exists). */
async function liveValues(modelsDir) {
  const s = await staticInfo();
  const out = { ramFreeGB: ramAvailableGB(), diskFreeGB: disk(modelsDir).freeGB };
  // Only GPUs the runtime can use carry a free-VRAM value (cheap OS query, same card).
  if (s.gpus[0] && s.gpus[0].vendor === 'nvidia') {
    const now = await nvidiaGpus();
    const same = now.find((g) => g.name.includes(s.gpus[0].name) || s.gpus[0].name.includes(g.name)) || now[0];
    if (same) out.vramFreeGB = same.vramFreeGB;
  } else if (process.platform === 'linux' && s.gpus[0] && s.gpus[0].vendor === 'amd') {
    const now = linuxAmdGpus();
    if (now[0]) out.vramFreeGB = now[0].vramFreeGB;
  }
  return out;
}

/** Full profile for registration. */
async function collectProfile({ modelsDir, runtimeDir, appVersion }) {
  const s = await staticInfo();
  const cpus = os.cpus();
  const d = disk(modelsDir);
  const platform = process.platform;
  const unified = platform === 'darwin' && process.arch === 'arm64';
  return {
    os: platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : 'other',
    arch: process.arch,
    formFactor: s.laptop ? 'laptop' : 'desktop',
    cpuModel: cpus[0] ? cpus[0].model.trim() : undefined,
    cpuCores: cpus.length,
    ramTotalGB: round(os.totalmem() / GiB),
    ramFreeGB: ramAvailableGB(),
    diskTotalGB: d.totalGB,
    diskFreeGB: d.freeGB,
    gpus: unified ? [] : s.gpus,
    // GPUs the OS sees but the bundled runtime can't use (e.g. no Vulkan driver) — informational only.
    detectedGpus: s.detectedGpus.filter((g) => !s.gpus.some((u) => u.name === g.name)).map((g) => ({ name: g.name, vendor: g.vendor, vramGB: g.vramGB })),
    unifiedMemory: unified,
    runtime: loadRuntime(runtimeDir),
    appVersion,
  };
}

/** Memory numbers for the load planner. */
async function memoryForPlanning() {
  const s = await staticInfo();
  const unified = process.platform === 'darwin' && process.arch === 'arm64';
  const mem = { ramTotalGB: round(os.totalmem() / GiB), ramAvailableGB: ramAvailableGB(), unified };
  if (!unified && s.gpus.length) {
    // Fresh numbers from the runtime itself (free VRAM changes as other apps use the GPU).
    const now = (await runtimeDevices()) || [];
    const gpu = [...(now.length ? now : s.gpus)].sort((a, b) => b.vramGB - a.vramGB)[0];
    if (gpu) { mem.vramTotalGB = gpu.vramGB; if (gpu.vramFreeGB !== undefined) mem.vramFreeGB = gpu.vramFreeGB; }
  }
  return mem;
}

function _resetCache() { staticCache = null; }

module.exports = { collectProfile, liveValues, memoryForPlanning, loadRuntime, ramAvailableGB, disk, setRuntimeLauncher, parseListDevices, runtimeDevices, _resetCache };
