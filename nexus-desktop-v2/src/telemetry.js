// Device telemetry helpers for the Nexus desktop client.
//
// Everything here is best-effort and never throws: a value of 0 means "unavailable".
//   - CPU usage: delta between two samples (os.cpus() times are cumulative since boot).
//   - GPU temp / power / utilisation: nvidia-smi when present (Windows + Linux).
//   - CPU temp on Windows, in order of preference:
//       1. LibreHardwareMonitor / OpenHardwareMonitor "Remote Web Server" (http://127.0.0.1:8085/data.json)
//          — the only reliable way to get real CPU die temps on most consumer PCs.
//       2. WMI thermal zones (MSAcpi_ThermalZoneTemperature needs admin; the
//          ThermalZoneInformation perf counter does not). Many desktop boards expose neither.
//   - CPU temp on Linux: /sys/class/thermal.
const os = require('os');
const fs = require('fs');
const http = require('http');
const { execFile } = require('child_process');

// ── CPU usage (delta based) ──
let lastCpu = null;

function cpuTotals() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    for (const k in c.times) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

/** CPU % since the previous call (first call measures over a short window since boot-time cumulative). */
function sampleCpuUsage() {
  const now = cpuTotals();
  let pct;
  if (lastCpu) {
    const dTotal = now.total - lastCpu.total;
    const dIdle = now.idle - lastCpu.idle;
    pct = dTotal > 0 ? (1 - dIdle / dTotal) * 100 : 0;
  } else {
    pct = now.total > 0 ? (1 - now.idle / now.total) * 100 : 0;
  }
  lastCpu = now;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function memoryUsagePct() {
  return Math.round((1 - os.freemem() / os.totalmem()) * 100);
}

// ── small exec helper ──
function run(cmd, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        resolve(err ? '' : String(stdout || ''));
      });
    } catch (_) { resolve(''); }
  });
}

function httpGetJson(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      const req = http.get(url, { timeout: timeoutMs }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return resolve(null); }
        let body = '';
        res.on('data', (c) => { body += c; if (body.length > 5e6) req.destroy(); });
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (_) { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    } catch (_) { resolve(null); }
  });
}

// ── sources ──
async function readNvidia() {
  const out = await run('nvidia-smi', [
    '--query-gpu=temperature.gpu,power.draw,utilization.gpu',
    '--format=csv,noheader,nounits',
  ]);
  const line = out.trim().split('\n')[0];
  if (!line) return null;
  const [t, p, u] = line.split(',').map((x) => parseFloat(x));
  return {
    gpuTemp: Number.isFinite(t) ? t : 0,
    powerDraw: Number.isFinite(p) ? p : 0,
    gpuUsage: Number.isFinite(u) ? u : 0,
  };
}

/** Walk LibreHardwareMonitor's data.json tree and pull max CPU / GPU temperature sensors. */
async function readHardwareMonitorWeb() {
  const root = await httpGetJson('http://127.0.0.1:8085/data.json');
  if (!root) return null;
  let cpuTemp = 0, gpuTemp = 0, found = false;
  const walk = (node, hw) => {
    const text = String(node.Text || '');
    const here = /cpu|ryzen|intel|core/i.test(text) ? 'cpu' : /gpu|nvidia|radeon|geforce|arc/i.test(text) ? 'gpu' : hw;
    const val = typeof node.Value === 'string' ? node.Value : '';
    if (val.includes('°C')) {
      const v = parseFloat(val.replace(',', '.'));
      if (Number.isFinite(v)) {
        found = true;
        if (here === 'gpu') gpuTemp = Math.max(gpuTemp, v);
        else if (here === 'cpu') cpuTemp = Math.max(cpuTemp, v);
      }
    }
    for (const c of node.Children || []) walk(c, here);
  };
  walk(root, '');
  return found ? { cpuTemp, gpuTemp } : null;
}

async function readWindowsThermalZone() {
  const ps = (cmd) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], 6000);
  // Perf-counter class: Kelvin, no admin needed.
  let out = await ps(
    "(Get-CimInstance -ClassName Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction SilentlyContinue | Measure-Object -Property Temperature -Maximum).Maximum"
  );
  let k = parseFloat(out);
  if (Number.isFinite(k) && k > 200) return k - 273.15;
  // ACPI thermal zone: tenths of Kelvin, usually needs admin.
  out = await ps(
    "(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue | Measure-Object -Property CurrentTemperature -Maximum).Maximum"
  );
  k = parseFloat(out);
  if (Number.isFinite(k) && k > 2000) return k / 10 - 273.15;
  return 0;
}

function readLinuxThermal() {
  try {
    let max = 0;
    for (const z of fs.readdirSync('/sys/class/thermal')) {
      if (!z.startsWith('thermal_zone')) continue;
      const v = parseInt(fs.readFileSync(`/sys/class/thermal/${z}/temp`, 'utf8'), 10);
      if (Number.isFinite(v)) max = Math.max(max, v / 1000);
    }
    return max;
  } catch (_) { return 0; }
}

// ── cached aggregate ──
let cache = null;       // { at, data }
let inflight = null;

/**
 * @returns {Promise<{cpuTemp:number,gpuTemp:number,temperature:number,gpuUsage:number,powerDraw:number,source:string}>}
 * `temperature` is the hotter of CPU/GPU — what the server's heat thresholds compare against.
 */
async function readThermal(maxAgeMs = 8000) {
  if (cache && Date.now() - cache.at < maxAgeMs) return cache.data;
  if (inflight) return inflight;
  inflight = (async () => {
    const sources = [];
    let cpuTemp = 0, gpuTemp = 0, gpuUsage = 0, powerDraw = 0;

    const nv = await readNvidia();
    if (nv) { gpuTemp = nv.gpuTemp; gpuUsage = nv.gpuUsage; powerDraw = nv.powerDraw; sources.push('nvidia-smi'); }

    if (process.platform === 'win32') {
      const hm = await readHardwareMonitorWeb();
      if (hm) {
        cpuTemp = hm.cpuTemp;
        if (!gpuTemp) gpuTemp = hm.gpuTemp;
        sources.push('hwmonitor');
      } else {
        cpuTemp = await readWindowsThermalZone();
        if (cpuTemp) sources.push('wmi');
      }
    } else if (process.platform === 'linux') {
      cpuTemp = readLinuxThermal();
      if (cpuTemp) sources.push('sysfs');
    }

    const r = (x) => Math.round(x * 10) / 10;
    const data = {
      cpuTemp: r(cpuTemp),
      gpuTemp: r(gpuTemp),
      temperature: r(Math.max(cpuTemp, gpuTemp)),
      gpuUsage: Math.round(gpuUsage),
      powerDraw: r(powerDraw),
      source: sources.join('+') || 'unavailable',
    };
    cache = { at: Date.now(), data };
    return data;
  })().finally(() => { inflight = null; });
  return inflight;
}

module.exports = { sampleCpuUsage, memoryUsagePct, readThermal };
