const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell } = require('electron');
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const os = require('os');
const { sampleCpuUsage, memoryUsagePct, readThermal } = require('./telemetry');
const { readGgufMetadata } = require('./gguf');
const { planLoad, checkDisk, memoryCritical } = require('./load-plan');
const deviceProfile = require('./device-profile');

let mainWindow = null;
let tray = null;
let serverUrl = '';
let deviceId = null;
let authToken = null;
let metricsInterval = null;
let totalInferences = 0;
let totalTokens = 0;

// ── llama-server subprocess state ──
let llamaProcess = null;   // child_process.ChildProcess
let llamaPort = null;      // HTTP port for llama-server
let activeModelFile = null;
let chatAbortController = null;

// Active download tracking (survives renderer navigation)
const activeDownloads = new Map(); // filename -> { downloaded, total, percent }
let activeVision = false; // the loaded model's vision add-on is active

// Paths
const modelsDir = path.join(app.getPath('userData'), 'models');
const configPath = path.join(app.getPath('userData'), 'config.json');

function loadConfig() {
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch (e) { /* ignore */ }
  return { serverUrl: '', deviceId: null };
}

function saveConfig(config) {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}

function getHardwareInfo() {
  const cpus = os.cpus();
  return {
    name: `${os.hostname()} (${os.platform()})`,
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    cpuModel: cpus.length > 0 ? cpus[0].model : 'Unknown',
    cpuCores: cpus.length,
    ramGB: Math.round(os.totalmem() / (1024 * 1024 * 1024)),
    storageGB: 0, // Will be updated per-drive
  };
}

function setAuthToken(token) {
  authToken = token;
  const config = loadConfig();
  config.authToken = token;
  saveConfig(config);
}

const isMac = process.platform === 'darwin';

function createWindow() {
  const windowOptions = {
    width: 1000,
    height: 750,
    minWidth: 800,
    minHeight: 600,
    title: 'QpiAI Nexus',
    // QpiAI icon for the window and taskbar (the .exe icon itself is set at build time).
    icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    backgroundColor: '#0a0a12',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    autoHideMenuBar: !isMac,
  };

  // macOS: hidden title bar with inset traffic lights
  if (isMac) {
    windowOptions.titleBarStyle = 'hiddenInset';
    windowOptions.trafficLightPosition = { x: 12, y: 12 };
  }

  mainWindow = new BrowserWindow(windowOptions);

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('close', (e) => {
    if (isMac) {
      // macOS: hide on close instead of quitting (dock behavior)
      e.preventDefault();
      mainWindow.hide();
    } else if (tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function createMacMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  // Use a simple label since we may not have an icon file
  tray = new Tray(path.join(__dirname, '..', 'assets', 'icon.png'));
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Show Nexus', click: () => mainWindow?.show() },
    { type: 'separator' },
    { label: 'Unload Model', click: () => killLlamaServer() },
    { type: 'separator' },
    { label: 'Quit', click: () => { tray = null; app.quit(); } },
  ]);
  tray.setToolTip('QpiAI Nexus');
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => mainWindow?.show());
}

// IPC Handlers
ipcMain.handle('get-platform', () => process.platform);
ipcMain.handle('get-hardware', () => getHardwareInfo());
const { createChatStore } = require('./chat-store');
const chatStore = createChatStore(path.join(app.getPath('userData'), 'chats.json'));
ipcMain.handle('chat-list', (_e, model) => chatStore.list(model));
ipcMain.handle('chat-get', (_e, id) => chatStore.get(String(id)));
ipcMain.handle('chat-save', (_e, chat) => chatStore.save(chat || {}));
ipcMain.handle('chat-delete', (_e, id) => { chatStore.remove(String(id)); return true; });

ipcMain.handle('get-config', () => loadConfig());
ipcMain.handle('save-config', (_, config) => { saveConfig(config); return true; });
ipcMain.handle('get-models-dir', () => modelsDir);
ipcMain.handle('get-active-downloads', () => Object.fromEntries(activeDownloads));
ipcMain.handle('open-models-dir', () => shell.openPath(modelsDir));
ipcMain.handle('get-auth-token', () => authToken);

ipcMain.handle('set-auth-token', (_, token) => {
  authToken = token;
  return true;
});

ipcMain.handle('login-to-server', async (_, url, email, password) => {
  const cleanUrl = url.replace(/\/$/, '');
  const body = JSON.stringify({ email, password });

  return new Promise((resolve, reject) => {
    const urlObj = new URL(`${cleanUrl}/api/auth/login`);
    const client = urlObj.protocol === 'https:' ? https : http;
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    };
    const req = client.request(urlObj, { method: 'POST', headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) {
          let errMsg = 'Invalid email or password';
          try {
            const parsed = JSON.parse(data);
            if (parsed.error) errMsg = parsed.error;
          } catch (_) {}
          reject(new Error(errMsg));
          return;
        }
        if (res.statusCode !== 200) {
          let errMsg = `Login failed (${res.statusCode})`;
          try {
            const parsed = JSON.parse(data);
            if (parsed.error) errMsg = parsed.error;
          } catch (_) {}
          reject(new Error(errMsg));
          return;
        }
        try {
          const result = JSON.parse(data);
          if (result.token) setAuthToken(result.token);
          resolve(result);
        } catch (e) {
          reject(new Error('Invalid server response'));
        }
      });
    });
    req.on('error', (e) => reject(new Error(`Cannot reach server: ${e.message}`)));
    req.write(body);
    req.end();
  });
});

async function registerDevice(url, tokenOverride) {
  serverUrl = url.replace(/\/$/, '');

  const config = loadConfig();
  // Use provided token if given, or saved device token
  if (tokenOverride) {
    authToken = tokenOverride;
  } else if (config.authToken) {
    authToken = config.authToken;
  }

  const hw = getHardwareInfo();
  let profile = null;
  try {
    profile = await deviceProfile.collectProfile({ modelsDir, runtimeDir: path.dirname(getLlamaServerPath()), appVersion: app.getVersion() });
  } catch (_) {}
  const payload = {
    ...(profile ? { profile } : {}),
    name: hw.name,
    platform: hw.platform,
    hardware: {
      cpuModel: hw.cpuModel,
      cpuCores: hw.cpuCores,
      ramGB: hw.ramGB,
      storageGB: hw.storageGB,
    },
  };
  if (config.deviceId) payload.deviceId = config.deviceId;
  const body = JSON.stringify(payload);

  return new Promise((resolve, reject) => {
    const urlObj = new URL(`${serverUrl}/api/mobile/register`);
    const client = urlObj.protocol === 'https:' ? https : http;
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const req = client.request(urlObj, {
      method: 'POST',
      headers,
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 401) {
          // Clear expired token
          authToken = null;
          const cfg = loadConfig();
          delete cfg.authToken;
          saveConfig(cfg);
          reject(new Error('Session expired — please log in again'));
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`Registration failed: ${res.statusCode} ${data.slice(0, 200)}`));
          return;
        }
        try {
          const result = JSON.parse(data);
          deviceId = result.id;
          // Store device token from registration response
          if (result.token) {
            authToken = result.token;
            saveConfig({ ...loadConfig(), serverUrl, deviceId, authToken: result.token });
          } else {
            saveConfig({ ...loadConfig(), serverUrl, deviceId });
          }
          startMetricsReporting();
          startSSEListener();
          offerUpdate(result.update);
          if (loadConfig().shareViaApi === true) apiShareRun();
          resolve(result);
        } catch (e) {
          reject(new Error(`Invalid response: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', (e) => reject(e));
    req.write(body);
    req.end();
  });
}

// ── In-app updates (see updater.js) ──
const updater = require('./updater');
const updatesDir = path.join(app.getPath('userData'), 'updates');
let updateState = { state: 'idle' }; // idle | downloading | ready | error
let updateOffer = null; let updateFile = null; let updateInstalling = false;

function setUpdateState(patch) {
  updateState = { ...updateState, ...patch };
  mainWindow?.webContents.send('update-state', updateState);
}

/** An update offered by the server (register/metrics reply or /api/releases/latest). */
async function offerUpdate(raw) {
  const offer = updater.parseOffer(raw, app.getVersion());
  if (!offer || !serverUrl) return;
  if (updateOffer && updateOffer.version === offer.version && updateState.state !== 'error') return;
  updateOffer = offer;
  setUpdateState({ state: 'idle', version: offer.version, llamaCpp: offer.llamaCpp, error: undefined, progress: 0 });
  if (loadConfig().autoUpdate === false) return;
  const dest = path.join(updatesDir, offer.file);
  try {
    setUpdateState({ state: 'downloading' });
    updateFile = await updater.download({ serverUrl, offer, dest, onProgress: (p) => setUpdateState({ progress: p }) });
    setUpdateState({ state: 'ready', progress: 1 });
  } catch (e) {
    updateOffer = null; // retry on the next offer
    setUpdateState({ state: 'error', error: e.message });
  }
}

/** Installs the downloaded update and relaunches. Returns false if it cannot (dev build, not downloaded). */
function installUpdate() {
  if (updateInstalling || updateState.state !== 'ready' || !updateFile || !app.isPackaged) return false;
  try {
    if (process.platform === 'win32') {
      const appDir = path.dirname(process.execPath);
      const script = path.join(updatesDir, 'apply-update.cmd');
      fs.writeFileSync(script, updater.windowsScript({ pid: process.pid, zip: updateFile, appDir, exeName: path.basename(process.execPath), stageDir: `${appDir}-update` }));
      require('child_process').spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'linux' && process.env.APPIMAGE) {
      const target = updater.installAppImage(updateFile, process.env.APPIMAGE);
      require('child_process').spawn(target, [], { detached: true, stdio: 'ignore' }).unref();
    } else {
      return false;
    }
    updateInstalling = true;
    return true;
  } catch (e) {
    setUpdateState({ state: 'error', error: `Could not install: ${e.message}` });
    return false;
  }
}

function checkForUpdate() {
  if (!serverUrl || !authToken) return;
  const urlObj = new URL(`${serverUrl}/api/releases/latest?platform=${process.platform === 'win32' ? 'windows' : process.platform}&version=${app.getVersion()}`);
  const client = urlObj.protocol === 'https:' ? https : http;
  client.get(urlObj, { headers: { Authorization: `Bearer ${authToken}` }, timeout: 15000 }, (res) => {
    let buf = '';
    res.on('data', (c) => { buf += c; });
    res.on('end', () => { try { offerUpdate(JSON.parse(buf).update); } catch (_) {} });
  }).on('error', () => {});
}
ipcMain.handle('app-version', () => app.getVersion());
ipcMain.handle('update-state', () => updateState);
ipcMain.handle('update-install', () => { const ok = installUpdate(); if (ok) setTimeout(() => app.quit(), 300); return ok; });
ipcMain.handle('update-check', () => { checkForUpdate(); return true; });
setInterval(checkForUpdate, 6 * 60 * 60 * 1000);


// ── API sharing (opt-in): serve the Nexus server's /v1 requests with the model loaded here ──
const apiShare = require('./api-share');
let apiShareLoop = false; let apiShareState = { on: false, serving: false, lastError: '' };

function sendApiShareState() { mainWindow?.webContents.send('api-share-state', apiShareState); }

function relayRequest(method, endpoint, payload, timeoutMs) {
  return new Promise((resolve) => {
    if (!serverUrl || !deviceId) return resolve({ status: 0, json: null });
    const urlObj = new URL(`${serverUrl}${endpoint}`);
    const client = urlObj.protocol === 'https:' ? https : http;
    const body = payload ? JSON.stringify(payload) : null;
    const headers = { Authorization: `Bearer ${authToken}` };
    if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(body); }
    const req = client.request(urlObj, { method, headers, timeout: timeoutMs }, (res) => {
      let buf = ''; res.on('data', (c) => { buf += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(buf); } catch (_) {} resolve({ status: res.statusCode, json }); });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ status: 0, json: null }));
    if (body) req.write(body);
    req.end();
  });
}

async function apiShareRun() {
  if (apiShareLoop) return;
  apiShareLoop = true;
  let backoff = 1000;
  while (loadConfig().shareViaApi === true && serverUrl && deviceId && authToken) {
    if (!llamaPort || !activeModelFile) { // nothing loaded: say so and wait
      apiShareState = { ...apiShareState, on: true, serving: false, lastError: 'Load a model to share it' }; sendApiShareState();
      await new Promise((r) => setTimeout(r, 3000)); continue;
    }
    const r = await relayRequest('GET', `/api/mobile/relay/next?deviceId=${encodeURIComponent(deviceId)}&model=${encodeURIComponent(activeModelFile)}&wait=25`, null, 35000);
    if (r.status === 200 && r.json && r.json.id) {
      apiShareState = { on: true, serving: true, lastError: '' }; sendApiShareState();
      await apiShare.serveRequest({
        port: llamaPort, body: r.json.body,
        post: async (b) => (await relayRequest('POST', `/api/mobile/relay/${encodeURIComponent(r.json.id)}`, b, 20000)).json || {},
      });
      backoff = 1000;
    } else if (r.status === 204) {
      apiShareState = { on: true, serving: false, lastError: '' }; sendApiShareState(); backoff = 1000;
    } else {
      apiShareState = { on: true, serving: false, lastError: r.status === 0 ? 'Cannot reach the server' : `Server answered ${r.status}` }; sendApiShareState();
      await new Promise((res) => setTimeout(res, backoff)); backoff = Math.min(backoff * 2, 15000);
    }
  }
  apiShareLoop = false; apiShareState = { on: false, serving: false, lastError: '' }; sendApiShareState();
}

ipcMain.handle('api-share-get', () => ({ ...apiShareState, on: loadConfig().shareViaApi === true }));
ipcMain.handle('api-share-set', (_e, on) => {
  const cfg = loadConfig(); cfg.shareViaApi = on === true; saveConfig(cfg);
  if (cfg.shareViaApi) apiShareRun(); else { apiShareState = { on: false, serving: false, lastError: '' }; sendApiShareState(); }
  return apiShareState;
});

ipcMain.handle('register-device', (_, url, tokenOverride) => registerDevice(url, tokenOverride));

ipcMain.handle('disconnect-server', async () => {
  stopMetricsReporting();
  stopSSEListener();
  authToken = null;
  deviceId = null;
  serverUrl = '';
  const config = loadConfig();
  delete config.authToken;
  delete config.deviceId;
  config.serverUrl = '';
  saveConfig(config);
  return true;
});

ipcMain.handle('fetch-models', async () => {
  if (!serverUrl) throw new Error('Not connected');

  return new Promise((resolve, reject) => {
    const urlObj = new URL(`${serverUrl}/api/chat/models${deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : ''}`);
    const client = urlObj.protocol === 'https:' ? https : http;
    const options = { headers: {} };
    if (authToken) options.headers['Authorization'] = `Bearer ${authToken}`;
    client.get(urlObj, options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 401) {
          reject(new Error('Session expired — please reconnect'));
        } else {
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        }
      });
    }).on('error', reject);
  });
});

/** Model file names come from the server (deploy pushes) — never allow paths. */
function safeModelName(name) {
  const base = path.basename(String(name || ''));
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.gguf$/.test(base) || base.includes('..')) throw new Error(`Invalid model file name: ${base}`);
  return base;
}

const downloadAborts = new Map(); // filename -> { ctrl, reason }

function projectorPathFor(modelFile) {
  return path.join(modelsDir, modelFile.replace(/\.gguf$/i, '') + '.mmproj.gguf');
}

/** Download one file with resume (HTTP Range + ETag). Resolves true when complete, false when paused/cancelled. */
function fetchResumable(url, dest, filename, part) {
  const tmp = dest + '.part';
  const etagFile = dest + '.part.etag';
  return new Promise((resolve, reject) => {
    const have = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
    const etag = fs.existsSync(etagFile) ? fs.readFileSync(etagFile, 'utf8') : null;
    const urlObj = new URL(url);
    const client = urlObj.protocol === 'https:' ? https : http;
    const headers = {};
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    if (have > 0) { headers['Range'] = `bytes=${have}-`; if (etag) headers['If-Range'] = etag; }
    const entry = downloadAborts.get(filename);
    const req = client.get(urlObj, { headers }, (res) => {
      if (res.statusCode === 416) { res.resume(); try { fs.unlinkSync(tmp); } catch (_) {} return resolve(fetchResumable(url, dest, filename, part)); }
      if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); return reject(new Error(`Download failed: ${res.statusCode}`)); }
      const resumed = res.statusCode === 206;
      const start = resumed ? have : 0;
      const total = start + parseInt(res.headers['content-length'] || '0', 10);
      if (res.headers.etag) fs.writeFileSync(etagFile, res.headers.etag);
      const freeBytes = (deviceProfile.disk(modelsDir).freeGB ?? Infinity) * 1e9;
      const diskOk = checkDisk(freeBytes, total - start);
      if (!diskOk.ok) { res.destroy(); return reject(new Error(diskOk.reason)); }
      const out = fs.createWriteStream(tmp, { flags: resumed ? 'a' : 'w' });
      let done = start; let lastT = Date.now(); let lastB = start; let speed = 0;
      res.on('data', (chunk) => {
        done += chunk.length;
        if (!out.write(chunk)) { res.pause(); out.once('drain', () => res.resume()); }
        const now = Date.now();
        if (now - lastT > 600) { speed = Math.round((done - lastB) * 1000 / (now - lastT)); lastT = now; lastB = done; }
        const percent = total > 0 ? Math.round((done / total) * 100) : 0;
        activeDownloads.set(filename, { downloaded: done, total, percent, speed, part, status: 'downloading' });
        mainWindow?.webContents.send('download-progress', { filename, downloaded: done, total, percent, speed, part });
      });
      res.on('end', () => out.end(() => {
        if (entry?.reason) return resolve(false);
        if (total > 0 && fs.statSync(tmp).size !== total) return reject(new Error('Connection dropped — press Resume to continue'));
        try { fs.renameSync(tmp, dest); try { fs.unlinkSync(etagFile); } catch (_) {} resolve(true); }
        catch (err) { reject(new Error(`Failed to save model: ${err.message}`)); }
      }));
      res.on('error', (e) => { out.end(); if (entry?.reason) resolve(false); else reject(e); });
    });
    req.on('error', (e) => { if (entry?.reason) resolve(false); else reject(e); });
    entry?.ctrl.signal.addEventListener('abort', () => req.destroy(), { once: true });
  });
}

ipcMain.handle('download-model', async (event, rawName, opts = {}) => {
  if (!serverUrl) throw new Error('Not connected');
  if (!fs.existsSync(modelsDir)) fs.mkdirSync(modelsDir, { recursive: true });
  const filename = safeModelName(rawName);
  if (downloadAborts.has(filename)) throw new Error('Already downloading');
  const filePath = path.join(modelsDir, filename);
  const base = `${serverUrl}/api/quantization/download?file=${encodeURIComponent(filename)}`;
  downloadAborts.set(filename, { ctrl: new AbortController(), reason: null });
  try {
    if (!fs.existsSync(filePath)) {
      const ok = await fetchResumable(base, filePath, filename, 'model');
      if (!ok) return finishStopped(filename);
    }
    if (opts.withVision) {
      const okV = await fetchResumable(`${base}&projector=1`, projectorPathFor(filename), filename, 'vision').catch((e) => {
        mainWindow?.webContents.send('llama-log', `Vision add-on not downloaded: ${e.message}\n`); return true;
      });
      if (!okV) return finishStopped(filename);
    }
    activeDownloads.delete(filename);
    mainWindow?.webContents.send('download-complete', { filename });
    return { path: filePath, vision: fs.existsSync(projectorPathFor(filename)) };
  } catch (e) {
    activeDownloads.set(filename, { ...(activeDownloads.get(filename) || {}), status: 'paused', error: e.message });
    throw e;
  } finally {
    downloadAborts.delete(filename);
  }
});

function finishStopped(filename) {
  const reason = downloadAborts.get(filename)?.reason;
  if (reason === 'cancel') {
    for (const f of [path.join(modelsDir, filename), projectorPathFor(filename)]) {
      for (const x of [f + '.part', f + '.part.etag']) { try { fs.unlinkSync(x); } catch (_) {} }
    }
    activeDownloads.delete(filename);
    return { cancelled: true };
  }
  activeDownloads.set(filename, { ...(activeDownloads.get(filename) || {}), status: 'paused', speed: 0 });
  return { paused: true };
}

ipcMain.handle('pause-download', (_, name) => { const e = downloadAborts.get(safeModelName(name)); if (e) { e.reason = 'pause'; e.ctrl.abort(); } return true; });
ipcMain.handle('cancel-download', (_, name) => {
  const filename = safeModelName(name);
  const e = downloadAborts.get(filename);
  if (e) { e.reason = 'cancel'; e.ctrl.abort(); return true; }
  for (const f of [path.join(modelsDir, filename), projectorPathFor(filename)]) {
    for (const x of [f + '.part', f + '.part.etag']) { try { fs.unlinkSync(x); } catch (_) {} }
  }
  activeDownloads.delete(filename);
  return true;
});

/** Downloads that were paused (or cut off) earlier: a .part file is waiting to be resumed. */
ipcMain.handle('list-partial', () => {
  if (!fs.existsSync(modelsDir)) return {};
  const out = {};
  for (const f of fs.readdirSync(modelsDir)) {
    if (!f.endsWith('.gguf.part') || f.includes('.mmproj.')) continue;
    const name = f.replace(/\.part$/, '');
    out[name] = { downloaded: fs.statSync(path.join(modelsDir, f)).size, status: downloadAborts.has(name) ? 'downloading' : 'paused' };
  }
  return out;
});

ipcMain.handle('list-downloaded', () => {
  if (!fs.existsSync(modelsDir)) return [];
  return fs.readdirSync(modelsDir)
    .filter(f => f.endsWith('.gguf') && !f.endsWith('.mmproj.gguf'))
    .map(f => {
      const stats = fs.statSync(path.join(modelsDir, f));
      return { name: f, sizeMB: Math.round(stats.size / (1024 * 1024)), vision: fs.existsSync(projectorPathFor(f)), loaded: activeModelFile === f };
    });
});

ipcMain.handle('delete-model', async (_, rawName) => {
  const filename = safeModelName(rawName);
  // Never delete a model out from under the running server.
  if (activeModelFile === filename) await killLlamaServer();
  let removed = false;
  for (const f of [path.join(modelsDir, filename), projectorPathFor(filename)]) {
    for (const x of [f, f + '.part', f + '.part.etag']) { try { fs.unlinkSync(x); removed = true; } catch (_) {} }
  }
  return removed;
});

ipcMain.handle('get-system-metrics', () => {
  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const memUsage = Math.round((1 - freeMem / totalMem) * 100);

  // CPU usage calculation
  let totalIdle = 0, totalTick = 0;
  cpus.forEach(cpu => {
    for (const type in cpu.times) totalTick += cpu.times[type];
    totalIdle += cpu.times.idle;
  });
  const cpuUsage = Math.round(100 - (totalIdle / totalTick * 100));

  return {
    cpuUsage,
    memoryUsage: memUsage,
    totalRamGB: Math.round(totalMem / (1024 * 1024 * 1024)),
    freeRamGB: (freeMem / (1024 * 1024 * 1024)).toFixed(1),
    uptime: os.uptime(),
  };
});

// ── llama-server subprocess utilities ──

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function getLlamaServerPath() {
  const platform = process.platform;   // 'win32', 'linux', 'darwin'
  const arch = process.arch;           // 'x64', 'arm64'
  const exe = platform === 'win32' ? 'llama-server.exe' : 'llama-server';

  // In packaged app: process.resourcesPath/bin/
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'bin', exe);
  }

  // In dev: bin/{platform}-{arch}/
  let dirName;
  if (platform === 'win32') dirName = 'win-x64';
  else if (platform === 'darwin') dirName = `darwin-${arch}`;
  else dirName = 'linux-x64';

  return path.join(__dirname, '..', 'bin', dirName, exe);
}

function getLlamaServerEnv() {
  const binDir = path.dirname(getLlamaServerPath());
  const env = { ...process.env };
  if (process.platform === 'linux') {
    env.LD_LIBRARY_PATH = binDir + (env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : '');
  } else if (process.platform === 'darwin') {
    env.DYLD_LIBRARY_PATH = binDir + (env.DYLD_LIBRARY_PATH ? `:${env.DYLD_LIBRARY_PATH}` : '');
  }
  return env;
}

function waitForHealth(port, timeoutMs = 60000, proc = null) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) return reject(new Error('LLAMA_EXITED'));
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`llama-server did not become ready within ${timeoutMs / 1000}s`));
      }
      const req = http.get(`http://127.0.0.1:${port}/health`, (res) => {
        let body = '';
        res.on('data', (c) => body += c);
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const json = JSON.parse(body);
              if (json.status === 'ok' || json.status === 'no slot available') {
                return resolve(true);
              }
            } catch (_) {}
            // Status might be "loading model" — keep polling
          }
          setTimeout(check, 250);
        });
      });
      req.on('error', () => setTimeout(check, 250));
    };
    check();
  });
}

async function killLlamaServer() {
  stopMemoryWatchdog();
  chatAbortController?.abort();
  chatAbortController = null;

  if (llamaProcess) {
    const proc = llamaProcess;
    llamaProcess = null;
    llamaPort = null;
    activeModelFile = null;

    try {
      proc.kill('SIGTERM');
    } catch (_) {}

    // Wait up to 3s for graceful exit, then SIGKILL
    await new Promise((resolve) => {
      let done = false;
      proc.on('exit', () => { done = true; resolve(); });
      setTimeout(() => {
        if (!done) {
          try { proc.kill('SIGKILL'); } catch (_) {}
        }
        resolve();
      }, 3000);
    });
  }
}

// ── Load model via llama-server subprocess ──
let lastLoadPlan = null;
let memWatch = null;

/** Unload the model if the machine is about to run out of memory — never let it freeze the device. */
function startMemoryWatchdog() {
  stopMemoryWatchdog();
  memWatch = setInterval(() => {
    if (!llamaProcess) { stopMemoryWatchdog(); return; }
    const total = os.totalmem() / 1024 ** 3;
    const avail = deviceProfile.ramAvailableGB();
    if (memoryCritical(total, avail)) {
      const model = activeModelFile;
      mainWindow?.webContents.send('llama-log', `Memory critical (${avail.toFixed(2)} GB free of ${total.toFixed(1)} GB) — unloading ${model} to protect the system\n`);
      mainWindow?.webContents.send('llama-stopped', 'Unloaded to protect system memory');
      killLlamaServer();
      sendToServer('/api/mobile/ws', { type: 'status_change', deviceId, data: { status: 'online', note: `unloaded ${model}: memory critical` } });
    }
  }, 5000);
}
function stopMemoryWatchdog() {
  if (memWatch) { clearInterval(memWatch); memWatch = null; }
}

async function startLlamaServer(modelFile, opts = {}) {
  await killLlamaServer();

  const sanitized = path.basename(modelFile);
  const modelPath = path.join(modelsDir, sanitized);
  if (!fs.existsSync(modelPath)) throw new Error(`Model not found: ${sanitized}`);

  const serverBin = getLlamaServerPath();
  if (!fs.existsSync(serverBin)) {
    throw new Error('llama-server binary not found. Reinstall the app or place the binary in the bin/ directory.');
  }

  // Safety plan: refuse instead of risking swap/OOM; pick the context that fits.
  let meta;
  try { meta = readGgufMetadata(modelPath); } catch (e) { throw new Error(`Cannot read model file: ${e.message}`); }
  const runtime = deviceProfile.loadRuntime(path.dirname(serverBin));
  const mem = await deviceProfile.memoryForPlanning();
  if (opts.cpuOnly) { delete mem.vramTotalGB; delete mem.vramFreeGB; }
  const plan = planLoad({ meta, runtime, mem, wantCtx: opts.ctx, minCtx: opts.minCtx });
  lastLoadPlan = { model: sanitized, ...plan };
  if (!plan.ok) {
    mainWindow?.webContents.send('llama-log', `Not loading ${sanitized}: ${plan.reason}\n`);
    throw new Error(plan.reason);
  }
  const availRamMB = Math.round(mem.ramAvailableGB * 1024);
  mainWindow?.webContents.send('llama-log',
    `Plan: ${meta.architecture} · ~${plan.estimate.totalGB} GB (weights ${plan.estimate.weightsGB} + KV ${plan.estimate.kvGB} @ ${plan.ctx} ctx) · `
    + `safe budget ${plan.estimate.ramBudgetGB} GB RAM${plan.estimate.vramBudgetGB ? ` + ${plan.estimate.vramBudgetGB} GB GPU` : ''} · ${plan.placement} · ${plan.estimate.headroomPct}% headroom\n`);

  const port = await findFreePort();
  mainWindow?.webContents.send('llama-log', `Starting llama-server on port ${port}...\n`);

  // GPU layers are placed by llama.cpp's --fit (keeps a VRAM margin); context comes from our plan.
  // Vision add-on downloaded next to the model (<model>.mmproj.gguf): the same server then accepts pictures.
  const projector = projectorPathFor(sanitized);
  const hasVision = fs.existsSync(projector);
  const args = [
    '--model', modelPath,
    ...(hasVision ? ['--mmproj', projector] : []),
    '--port', String(port),
    '--host', '127.0.0.1',
    ...plan.args,
    ...(opts.cpuOnly ? ['--device', 'none', '-ngl', '0'] : []),
  ];

  let proc = null;
  const outTail = []; // last lines of llama-server output, to explain a crash
  try {
    proc = spawn(serverBin, args, {
      env: getLlamaServerEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Stream stderr/stdout to renderer as logs
    const onOut = (data) => {
      const text = data.toString();
      mainWindow?.webContents.send('llama-log', text);
      for (const l of text.split(/\r?\n/)) { if (l.trim()) { outTail.push(l.trim().slice(0, 300)); if (outTail.length > 60) outTail.shift(); } }
    };
    proc.stdout.on('data', onOut);
    proc.stderr.on('data', onOut);

    // Handle unexpected exit
    proc.on('exit', (code) => {
      if (llamaProcess === proc) {
        llamaProcess = null;
        llamaPort = null;
        activeModelFile = null;
        mainWindow?.webContents.send('llama-log', `llama-server exited (code ${code})\n`);
        mainWindow?.webContents.send('llama-stopped', `Process exited with code ${code}`);
      }
    });

    llamaProcess = proc;
    llamaPort = port;
    activeModelFile = sanitized;
    startMemoryWatchdog();

    mainWindow?.webContents.send('llama-log', 'Waiting for model to load...\n');
    await waitForHealth(port, 60000, proc);

    activeVision = hasVision;
    mainWindow?.webContents.send('llama-log', `Model loaded${hasVision ? ' (can see pictures)' : ''}. Ready to chat!\n`);
    return { ready: true, model: sanitized, vision: hasVision };
  } catch (err) {
    let msg = err.message || String(err);
    if (msg === 'LLAMA_EXITED') {
      const code = proc ? (proc.exitCode ?? proc.signalCode) : '?';
      const clue = outTail.filter((l) => /error|fail|unknown|unsupported|cannot|can't|out of memory|oom|vk|vulkan|cuda|assert|abort|invalid/i.test(l)).slice(-3);
      const reason = (clue.length ? clue : outTail.slice(-3)).join(' | ');
      msg = `llama-server exited with code ${code}${reason ? `: ${reason}` : ''}`;
      // GPU problems (driver, Vulkan, VRAM) are the usual cause: try once more on the CPU.
      if (!opts.cpuOnly) {
        mainWindow?.webContents.send('llama-log', `Load failed (${msg}). Retrying on the CPU…\n`);
        stopMemoryWatchdog();
        await killLlamaServer();
        return startLlamaServer(modelFile, { ...opts, cpuOnly: true });
      }
    } else if (msg.includes('ENOENT')) {
      msg = 'llama-server binary not found. Reinstall the app.';
    } else if (msg.includes('EACCES')) {
      msg = 'Permission denied running llama-server. Check file permissions.';
    } else if (msg.includes('did not become ready')) {
      msg = `Model failed to load within 60s. It may be too large for available RAM (${availRamMB} MB free).`;
    }
    mainWindow?.webContents.send('llama-log', `Load failed: ${msg}\n`);
    stopMemoryWatchdog();
    await killLlamaServer();
    throw new Error(msg);
  }
}
ipcMain.handle('start-llama-server', (_, modelFile) => startLlamaServer(modelFile));
ipcMain.handle('get-load-plan', () => lastLoadPlan);

ipcMain.handle('stop-llama-server', async () => {
  await killLlamaServer();
  return true;
});

// ── Stream chat via llama-server HTTP API ──
ipcMain.handle('llama-chat', async (event, messages) => {
  if (!llamaProcess || !llamaPort) throw new Error('Model not loaded');

  const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
  if (!lastUserMsg) throw new Error('No user message');

  // Build messages array for OpenAI-compatible API
  // Pictures go to the model as OpenAI image parts when its vision add-on is loaded.
  const apiMessages = messages.map(m => (m.image && activeVision && m.role === 'user')
    ? { role: m.role, content: [{ type: 'text', text: m.content || 'Describe this picture.' }, { type: 'image_url', image_url: { url: String(m.image) } }] }
    : { role: m.role, content: m.content });

  chatAbortController = new AbortController();
  const signal = chatAbortController.signal;

  const reqBody = JSON.stringify({
    messages: apiMessages,
    stream: true,
    max_tokens: 1024,
    temperature: 0.7,
  });

  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${llamaPort}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(reqBody),
        },
      }, resolve);

      req.on('error', reject);
      signal.addEventListener('abort', () => {
        req.destroy();
        reject(new Error('AbortError'));
      });
      req.write(reqBody);
      req.end();
    });

    if (response.statusCode !== 200) {
      let body = '';
      for await (const chunk of response) body += chunk;
      throw new Error(`llama-server error ${response.statusCode}: ${body.slice(0, 200)}`);
    }

    // Parse SSE stream
    let buffer = '';
    for await (const chunk of response) {
      if (signal.aborted) break;
      buffer += chunk.toString();

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') {
          mainWindow?.webContents.send('llama-token', '__DONE__');
          return true;
        }
        try {
          const json = JSON.parse(data);
          const content = json.choices?.[0]?.delta?.content;
          if (content) {
            mainWindow?.webContents.send('llama-token', content);
          }
          // llama-server's own measurements: answer tokens, decode speed, prompt size.
          if (json.timings) {
            const t = json.timings;
            mainWindow?.webContents.send('llama-token', '__STATS__' + JSON.stringify({ tokens: t.predicted_n, tps: t.predicted_per_second, promptTokens: t.prompt_n, promptMs: t.prompt_ms }));
          }
        } catch (_) {}
      }
    }

    mainWindow?.webContents.send('llama-token', '__DONE__');
  } catch (err) {
    if (err.message === 'AbortError' || signal.aborted) {
      mainWindow?.webContents.send('llama-token', '__DONE__');
    } else {
      mainWindow?.webContents.send('llama-token', `__ERROR__${err.message}`);
    }
  } finally {
    chatAbortController = null;
  }
  return true;
});

// ── Abort ongoing generation ──
ipcMain.handle('llama-abort', () => {
  if (chatAbortController) {
    chatAbortController.abort();
    chatAbortController = null;
  }
  return true;
});

ipcMain.handle('report-inference', (_, data) => {
  totalInferences++;
  totalTokens += (data.tokenCount || 0);
  sendToServer('/api/mobile/ws', {
    type: 'inference_metrics',
    deviceId,
    data: {
      timestamp: Date.now(),
      tokensPerSec: data.tokensPerSec || 0,
      tokenCount: data.tokenCount || 0,
      elapsed: data.elapsed || 0,
      memoryUsage: Math.round((1 - os.freemem() / os.totalmem()) * 100),
      cpuUsage: 0,
      activeModel: data.model || '',
      engineType: 'desktop-electron',
      inferenceMode: data.mode || 'local',
    },
  });
  return true;
});

ipcMain.handle('llama-health', async () => {
  if (!llamaProcess || !llamaPort) return { ok: false, model: null };
  try {
    const body = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${llamaPort}/health`, (res) => {
        let d = '';
        res.on('data', (c) => d += c);
        res.on('end', () => resolve(d));
      });
      req.on('error', reject);
      req.setTimeout(3000, () => { req.destroy(); reject(new Error('timeout')); });
    });
    const json = JSON.parse(body);
    return { ok: json.status === 'ok', model: activeModelFile };
  } catch (_) {
    return { ok: false, model: activeModelFile };
  }
});

ipcMain.handle('check-llama-available', async () => {
  const serverBin = getLlamaServerPath();
  if (fs.existsSync(serverBin)) {
    return { available: true };
  }
  return { available: false, error: 'llama-server binary not found' };
});

// The server forgot this device (it restarted without a saved registry, or the device was revoked
// and re-added): register again by ourselves — at most once a minute — instead of retrying forever.
let lastReRegister = 0;
async function reRegisterIfForgotten(status) {
  if (status !== 404 && status !== 401) return;
  if (!serverUrl || Date.now() - lastReRegister < 60000) return;
  lastReRegister = Date.now();
  try {
    mainWindow?.webContents.send('llama-log', `Server no longer knows this device (HTTP ${status}) — registering again…\n`);
    await registerDevice(serverUrl);
    mainWindow?.webContents.send('llama-log', 'Registered again.\n');
  } catch (e) {
    mainWindow?.webContents.send('llama-log', `Could not register again: ${e.message}\n`);
  }
}

function sendToServer(endpoint, data) {
  if (!serverUrl || !deviceId) return;
  const body = JSON.stringify(data);
  try {
    const urlObj = new URL(`${serverUrl}${endpoint}`);
    const client = urlObj.protocol === 'https:' ? https : http;
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const req = client.request(urlObj, {
      method: 'POST',
      headers,
    }, (res) => { res.resume(); reRegisterIfForgotten(res.statusCode); }); // consume response to free memory
    req.on('error', () => {});
    req.write(body);
    req.end();
  } catch (_) {}
}


// ── Remote prompt / eval jobs (server → device) ─────────────────────────────
// The server pushes a `job` SSE event; we run each prompt against the local
// llama-server and report per-item results (tps, latency, CPU/mem/temperature)
// back via /api/mobile/ws. Jobs run one at a time, in arrival order.
// Disable by setting "allowRemoteJobs": false in the client config.json.

const jobQueue = [];
let currentJob = null; // { id, cancelled, abort: AbortController }

function jobLog(msg) {
  mainWindow?.webContents.send('llama-log', `[remote-job] ${msg}\n`);
}

/** POST to the server and resolve with { status, json } — retried on network errors. */
function postToServer(endpoint, data, attempts = 3) {
  return new Promise((resolve) => {
    if (!serverUrl || !deviceId) return resolve({ status: 0, json: null });
    const body = JSON.stringify(data);
    const attempt = (n) => {
      try {
        const urlObj = new URL(`${serverUrl}${endpoint}`);
        const client = urlObj.protocol === 'https:' ? https : http;
        const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
        if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
        const req = client.request(urlObj, { method: 'POST', headers, timeout: 20000 }, (res) => {
          let buf = '';
          res.on('data', (c) => { buf += c; });
          res.on('end', () => {
            let json = null;
            try { json = JSON.parse(buf); } catch (_) {}
            reRegisterIfForgotten(res.statusCode);
            resolve({ status: res.statusCode, json });
          });
        });
        const retry = () => (n < attempts ? setTimeout(() => attempt(n + 1), 1000 * n) : resolve({ status: 0, json: null }));
        req.on('error', retry);
        req.on('timeout', () => { req.destroy(); });
        req.write(body);
        req.end();
      } catch (_) { resolve({ status: 0, json: null }); }
    };
    attempt(1);
  });
}

function reportJobStatus(jobId, status, error, extra) {
  return postToServer('/api/mobile/ws', { type: 'job_status', deviceId, data: { jobId, status, error, ...(extra || {}) } });
}

/** SHA-256 of a local file (streamed). */
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = require('crypto').createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

/**
 * Validation jobs may name a model this device doesn't have yet: fetch it from the Nexus server and
 * verify it. Only server-relative URLs are accepted (the job can't point the app at another host).
 */
async function ensureModelFile(name, src, onProgress) {
  if (!src || typeof src.url !== 'string' || !src.url.startsWith('/api/') || src.url.includes('..')) throw new Error('Invalid model source');
  if (!/^[0-9a-f]{64}$/.test(String(src.sha256)) || !(Number(src.size) > 0)) throw new Error('Model source has no valid SHA-256/size');
  if (!fs.existsSync(modelsDir)) fs.mkdirSync(modelsDir, { recursive: true });
  const target = path.join(modelsDir, name);
  const sidecar = `${target}.sha256`;

  if (fs.existsSync(target)) {
    try { if (fs.readFileSync(sidecar, 'utf8').trim() === src.sha256) return; } catch (_) {}
    if (fs.statSync(target).size === Number(src.size)) {
      jobLog(`Verifying local copy of ${name}…`);
      if (await hashFile(target) === src.sha256) { fs.writeFileSync(sidecar, src.sha256); return; }
    }
    throw new Error(`The local ${name} differs from the server's copy — delete or rename it, then retry`);
  }

  const diskOk = checkDisk((deviceProfile.disk(modelsDir).freeGB ?? Infinity) * 1e9, Number(src.size));
  if (!diskOk.ok) throw new Error(diskOk.reason);
  jobLog(`Downloading ${name} (${(src.size / 1e9).toFixed(2)} GB) from the server…`);
  const tmp = `${target}.tmp`;
  await new Promise((resolve, reject) => {
    const urlObj = new URL(`${serverUrl}${src.url}`);
    const client = urlObj.protocol === 'https:' ? https : http;
    const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};
    client.get(urlObj, { headers }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`Server returned ${res.statusCode} for ${name}`)); return; }
      const h = require('crypto').createHash('sha256');
      const out = fs.createWriteStream(tmp);
      let got = 0; let lastPct = 0; let lastReport = 0;
      res.on('data', (chunk) => {
        got += chunk.length;
        if (got > Number(src.size)) { res.destroy(new Error('Download is larger than announced — aborted')); return; }
        h.update(chunk); out.write(chunk);
        const pct = Math.floor((got / src.size) * 10) * 10;
        if (pct > lastPct) { lastPct = pct; jobLog(`  ${name}: ${pct}%`); }
        const nowMs = Date.now();
        if (onProgress && nowMs - lastReport > 3000) { lastReport = nowMs; onProgress({ phase: 'downloading', pct: (got / src.size) * 100, note: `${(got / 1e6).toFixed(0)} of ${(src.size / 1e6).toFixed(0)} MB` }); }
      });
      res.on('end', () => out.end(() => {
        const digest = h.digest('hex');
        if (got !== Number(src.size) || digest !== src.sha256) {
          try { fs.unlinkSync(tmp); } catch (_) {}
          reject(new Error(`Downloaded ${name} failed verification (SHA-256/size mismatch) — deleted`));
          return;
        }
        fs.renameSync(tmp, target);
        fs.writeFileSync(sidecar, digest);
        resolve();
      }));
      res.on('error', (e) => { out.destroy(); try { fs.unlinkSync(tmp); } catch (_) {} reject(e); });
    }).on('error', reject);
  });
}

function handleJobEvent(job) {
  if (!job || typeof job.id !== 'string' || !Array.isArray(job.items)) return;
  if (loadConfig().allowRemoteJobs === false) {
    jobLog(`Rejected job ${job.id}: remote jobs are disabled on this device`);
    reportJobStatus(job.id, 'failed', 'Remote jobs are disabled on this device');
    return;
  }
  if (currentJob?.id === job.id || jobQueue.some((j) => j.id === job.id)) return; // duplicate delivery
  jobQueue.push(job);
  reportJobStatus(job.id, 'received', undefined, { progress: { phase: 'received', note: jobQueue.length > 1 || currentJob ? 'queued on device' : undefined } });
  jobLog(`Received ${job.kind} job ${job.id.slice(0, 8)} (${job.items.length} prompts)`);
  processJobQueue();
}

function handleJobCancel({ id } = {}) {
  const qi = jobQueue.findIndex((j) => j.id === id);
  if (qi >= 0) jobQueue.splice(qi, 1);
  if (currentJob?.id === id) {
    currentJob.cancelled = true;
    currentJob.abort.abort();
    jobLog(`Cancelling job ${id.slice(0, 8)}`);
  }
}

async function processJobQueue() {
  if (currentJob) return;
  const job = jobQueue.shift();
  if (!job) return;
  currentJob = { id: job.id, cancelled: false, abort: new AbortController() };
  try {
    await runJob(job, currentJob);
  } catch (err) {
    jobLog(`Job ${job.id.slice(0, 8)} failed: ${err.message}`);
    if (!currentJob.cancelled) await reportJobStatus(job.id, 'failed', err.message);
  } finally {
    currentJob = null;
    processJobQueue();
  }
}

/** One streamed chat completion against local llama-server; measures TTFT + tps. */
function llamaComplete({ messages, maxTokens, temperature, signal }) {
  return new Promise((resolve, reject) => {
    if (!llamaPort) return reject(new Error('Model not loaded'));
    const t0 = Date.now();
    const reqBody = JSON.stringify({
      messages, stream: true, max_tokens: maxTokens, temperature,
      cache_prompt: false, stream_options: { include_usage: true },
    });
    const req = http.request(`http://127.0.0.1:${llamaPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(reqBody) },
    }, (res) => {
      if (res.statusCode !== 200) {
        let b = '';
        res.on('data', (c) => { b += c; });
        res.on('end', () => reject(new Error(`llama-server ${res.statusCode}: ${b.slice(0, 200)}`)));
        return;
      }
      let text = '', buffer = '', ttft = null, chunks = 0, timings = null, usage = null;
      res.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const d = line.slice(6).trim();
          if (d === '[DONE]') continue;
          try {
            const j = JSON.parse(d);
            const c = j.choices?.[0]?.delta?.content;
            if (c) { if (ttft === null) ttft = Date.now() - t0; text += c; chunks++; }
            if (j.timings) timings = j.timings;
            if (j.usage) usage = j.usage;
          } catch (_) {}
        }
      });
      res.on('end', () => resolve({ text, ttft, chunks, timings, usage, elapsedMs: Date.now() - t0 }));
      res.on('error', reject);
    });
    req.on('error', reject);
    signal.addEventListener('abort', () => { req.destroy(); reject(new Error('Cancelled')); }, { once: true });
    req.write(reqBody);
    req.end();
  });
}

function checkExpectation(item, output) {
  if (item.expectContains) return output.toLowerCase().includes(item.expectContains.toLowerCase());
  if (item.expectRegex) { try { return new RegExp(item.expectRegex).test(output); } catch (_) { return false; } }
  return undefined;
}

async function runJob(job, ctl) {
  await reportJobStatus(job.id, 'running');

  // Make sure the requested model is loaded.
  if (job.model) {
    const want = safeModelName(job.model);
    if (job.modelSource) await ensureModelFile(want, job.modelSource, (progress) => reportJobStatus(job.id, 'progress', undefined, { progress }));
    if (ctl.cancelled) return;
    if (activeModelFile !== want || !llamaProcess) {
      jobLog(`Loading model ${want}…`);
      reportJobStatus(job.id, 'progress', undefined, { progress: { phase: 'loading', note: want } });
      await startLlamaServer(want);
    }
    if (lastLoadPlan && lastLoadPlan.ok) {
      const e = lastLoadPlan.estimate || {};
      await reportJobStatus(job.id, 'running', undefined, { loadPlan: { ctx: lastLoadPlan.ctx, placement: lastLoadPlan.placement, totalGB: e.totalGB, ramBudgetGB: e.ramBudgetGB, vramBudgetGB: e.vramBudgetGB, headroomPct: e.headroomPct } });
    }
  } else if (!llamaProcess || !llamaPort) {
    throw new Error('No model loaded on this device. Load one, or include "model" in the job.');
  }

  const params = job.params || {};
  const maxTokens = Math.max(1, Math.min(4096, Number(params.maxTokens) || 256));
  const temperature = Number.isFinite(Number(params.temperature)) ? Number(params.temperature) : 0;

  for (const item of job.items) {
    if (ctl.cancelled) return;
    sampleCpuUsage(); // reset the delta window for this item
    const messages = [];
    if (item.system) messages.push({ role: 'system', content: String(item.system) });
    messages.push({ role: 'user', content: String(item.prompt) });

    let result;
    try {
      const r = await llamaComplete({ messages, maxTokens, temperature, signal: ctl.abort.signal });
      const th = await readThermal(3000);
      const completionTokens = r.timings?.predicted_n ?? r.usage?.completion_tokens ?? r.chunks;
      const promptTokens = r.timings?.prompt_n ?? r.usage?.prompt_tokens ?? 0;
      let tps = r.timings?.predicted_per_second;
      if (!tps) {
        const genMs = Math.max(1, r.elapsedMs - (r.ttft ?? 0));
        tps = completionTokens > 1 ? ((completionTokens - 1) / genMs) * 1000 : 0;
      }
      result = {
        id: item.id,
        output: r.text,
        passed: checkExpectation(item, r.text),
        tokensPerSec: Math.round(tps * 100) / 100,
        promptTokens,
        completionTokens,
        latencyMs: r.elapsedMs,
        timeToFirstTokenMs: r.ttft ?? undefined,
        cpuUsage: sampleCpuUsage(),
        memoryUsage: memoryUsagePct(),
        temperature: th.temperature,
        gpuTemp: th.gpuTemp,
        powerDraw: th.powerDraw,
      };
      totalInferences++;
      totalTokens += completionTokens || 0;
    } catch (err) {
      if (ctl.cancelled) return;
      result = {
        id: item.id, output: '', error: err.message, tokensPerSec: 0, promptTokens: 0,
        completionTokens: 0, latencyMs: 0, cpuUsage: 0, memoryUsage: memoryUsagePct(), temperature: 0,
      };
    }

    const resp = await postToServer('/api/mobile/ws', { type: 'job_item', deviceId, data: { jobId: job.id, result } });
    if (resp.json?.cancelled) { jobLog(`Job ${job.id.slice(0, 8)} cancelled by server`); return; }
    if (resp.status === 0) jobLog(`Could not report result for ${item.id} (server unreachable)`);
  }

  if (!ctl.cancelled) {
    await reportJobStatus(job.id, 'done');
    jobLog(`Job ${job.id.slice(0, 8)} complete`);
  }
}

// ── SSE Push Listener — receives deploy events from server ──
let sseReq = null;

function startSSEListener() {
  if (!serverUrl || !deviceId) return;
  if (sseReq) { try { sseReq.destroy(); } catch (_) {} sseReq = null; }

  const urlObj = new URL(`${serverUrl}/api/mobile/ws?deviceId=${deviceId}`);
  const client = urlObj.protocol === 'https:' ? https : http;
  const headers = {};
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

  let lastByte = Date.now();
  const watchdog = setInterval(() => {
    // The server sends a heartbeat every 15 s; silence for 50 s means a half-open connection.
    if (Date.now() - lastByte > 50000 && sseReq) { stopWatch(); try { sseReq.destroy(); } catch (_) {} sseReq = null; setTimeout(startSSEListener, 2000); }
  }, 10000);
  const stopWatch = () => clearInterval(watchdog);
  sseReq = client.get(urlObj, { headers }, (res) => {
    res.on('close', stopWatch);
    if (res.statusCode !== 200) {
      res.resume();
      reRegisterIfForgotten(res.statusCode);
      setTimeout(startSSEListener, 10000);
      return;
    }

    let buffer = '';
    let currentEvent = '';

    res.on('data', (chunk) => {
      lastByte = Date.now();
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('event: ')) {
          currentEvent = line.slice(7).trim();
        } else if (line.startsWith('data: ') && currentEvent) {
          try {
            const data = JSON.parse(line.slice(6));
            if (currentEvent === 'deploy' && mainWindow) {
              mainWindow.webContents.send('deploy-event', data);
            }
            else if (currentEvent === 'job') handleJobEvent(data);
            else if (currentEvent === 'job_cancel') handleJobCancel(data);
          } catch (_) {}
          currentEvent = '';
        }
      }
    });

    res.on('end', () => {
      sseReq = null;
      setTimeout(startSSEListener, 5000);
    });

    res.on('error', () => {
      sseReq = null;
      setTimeout(startSSEListener, 10000);
    });
  });

  sseReq.on('error', () => {
    stopWatch();
    sseReq = null;
    setTimeout(startSSEListener, 10000);
  });
}

function stopSSEListener() {
  if (sseReq) { try { sseReq.destroy(); } catch (_) {} sseReq = null; }
}

function startMetricsReporting() {
  if (metricsInterval) clearInterval(metricsInterval);
  sampleCpuUsage(); // prime the delta sampler
  metricsInterval = setInterval(async () => {
    if (!serverUrl || !deviceId) return;
    const th = await readThermal();
    let live = {};
    try { live = await deviceProfile.liveValues(modelsDir); } catch (_) {}
    postToServer('/api/mobile/ws', {
      type: 'metrics_update',
      deviceId,
      data: {
        ...live,
        cpuUsage: sampleCpuUsage(),
        memoryUsage: memoryUsagePct(),
        temperature: th.temperature,   // hotter of CPU/GPU, 0 = unavailable
        cpuTemp: th.cpuTemp,
        gpuTemp: th.gpuTemp,
        gpuUsage: th.gpuUsage,
        powerDraw: th.powerDraw,
        thermalSource: th.source,
        batteryLevel: 100,
        activeModel: activeModelFile || '',
        totalInferences,
        totalTokens,
        engineType: 'desktop-electron',
      },
    }, 1).then((r) => {
      // The server re-sends jobs it never saw acknowledged (the push channel can drop silently).
      if (r.json && Array.isArray(r.json.jobs)) for (const j of r.json.jobs) handleJobEvent(j);
      if (r.json && r.json.update) offerUpdate(r.json.update);
    });
  }, 15000);
}

function stopMetricsReporting() {
  if (metricsInterval) {
    clearInterval(metricsInterval);
    metricsInterval = null;
  }
}

app.whenReady().then(() => {
  if (!fs.existsSync(modelsDir)) fs.mkdirSync(modelsDir, { recursive: true });
  // Let the profile ask the bundled runtime which GPUs it can really use.
  deviceProfile.setRuntimeLauncher({ bin: getLlamaServerPath(), env: getLlamaServerEnv() });

  // Clean up stale .tmp files from interrupted downloads
  try {
    fs.readdirSync(modelsDir).filter(f => f.endsWith('.tmp')).forEach(f => {
      try { fs.unlinkSync(path.join(modelsDir, f)); } catch (_) {}
    });
  } catch (_) {}

  const config = loadConfig();
  serverUrl = config.serverUrl || '';
  deviceId = config.deviceId || null;
  authToken = config.authToken || null;

  // macOS: set up application menu (enables Cmd+Q, Cmd+C/V, etc.)
  if (isMac) {
    createMacMenu();
  }

  createWindow();

  // Start metrics and SSE if already registered
  if (serverUrl && deviceId) {
    startMetricsReporting();
    startSSEListener();
  }

  // Create tray on non-macOS only (macOS uses the dock instead)
  if (!isMac) {
    const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
    if (fs.existsSync(iconPath)) {
      try { createTray(); } catch (_) {}
    }
  }

  app.on('activate', () => {
    // macOS: re-show hidden window on dock click
    if (mainWindow && !mainWindow.isVisible()) {
      mainWindow.show();
    } else if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    killLlamaServer();
    app.quit();
  }
});

app.on('before-quit', () => {
  // A downloaded update installs when the app is closed (unless turned off in config).
  if (!updateInstalling && updateState.state === 'ready' && loadConfig().installUpdateOnQuit !== false) installUpdate();
  jobQueue.length = 0;
  if (currentJob) { currentJob.cancelled = true; currentJob.abort.abort(); }
  stopMetricsReporting();
  stopSSEListener();
  killLlamaServer();
  tray = null;
});
