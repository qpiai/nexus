// ═══════════════════════════════════════════════════
// Nexus Desktop — Renderer
// ═══════════════════════════════════════════════════

// State
let connected = false;
let serverModels = [];
let downloadedModels = new Set();
let downloadedModelsList = [];
let chatMessages = [];
let showAllModels = false;
function toggleAllModels() { showAllModels = !showAllModels; renderServerModels(); }
let currentChatId = null;
let currentChatName = '';
let currentAbort = null;
let generating = false;
let inferenceMode = 'local'; // 'local' or 'server'
let currentServerUrl = '';
let currentChatModel = '';
let currentChatMethod = 'GGUF';
let chatReady = false;
let chatImageBase64 = null;
let chatImageFileName = null;
let metricsTimer = null;

// Token listener registry (lives outside window.nexus which is a sealed contextBridge proxy)
let _tokenListeners = [];
function addTokenListener(fn) { _tokenListeners.push(fn); }
function removeTokenListener(fn) { _tokenListeners = _tokenListeners.filter(f => f !== fn); }

// Active download state — survives DOM rebuilds from page navigation
let activeDownloadState = {}; // filename -> { downloaded, total, percent, speed, part, status }
let localVisionModels = new Set(); // downloaded models whose vision add-on is on disk

const $ = (id) => document.getElementById(id);

// ── Page Navigation ──
function showPage(page) {
  document.querySelectorAll('.sidebar .nav-item').forEach(n => n.classList.remove('active'));
  document.querySelector(`.nav-item[data-page="${page}"]`)?.classList.add('active');
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  $(`page-${page}`)?.classList.add('active');
  $('chatView')?.classList.remove('active');
  $('sidebar')?.classList.remove('hidden');

  // Clean up webcam when leaving vision page
  if (page !== 'vision' && webcamStream) {
    webcamStream.getTracks().forEach(t => t.stop());
    webcamStream = null;
    const video = $('visionWebcamVideo');
    if (video) video.classList.add('hidden');
    const captureBtn = $('visionCaptureBtn');
    if (captureBtn) captureBtn.classList.add('hidden');
    const webcamBtn = $('webcamBtn');
    if (webcamBtn) webcamBtn.textContent = '\u{1F4F9} Webcam';
  }

  if (page === 'chat-list') renderChatList();
  if (page === 'models') refreshDownloaded();
  if (page === 'vision') fetchVisionModels();
}

// ── Logging ──
function log(msg) {
  const time = new Date().toLocaleTimeString();
  const box = $('logBox');
  if (box) {
    box.textContent += `[${time}] ${msg}\n`;
    box.scrollTop = box.scrollHeight;
  }
}

function clearLogs() {
  const el = $('logBox');
  if (el) el.textContent = '';
}

// ── Connection Status ──
function setStatus(isConnected) {
  connected = isConnected;
  $('statusDot').classList.toggle('on', isConnected);
  $('statusLabel').textContent = isConnected ? 'Connected' : 'Disconnected';
  $('statusLabel').classList.toggle('on', isConnected);
}

// ── Mode Toggle ──
function setMode(mode) {
  inferenceMode = mode;
  $('modeLocal').classList.toggle('active', mode === 'local');
  $('modeServer').classList.toggle('active', mode === 'server');
}

// ── Connection UX helpers ──
function showMsg(text, type) {
  const el = $('connectMsg');
  if (!el) return;
  el.textContent = text;
  el.className = `connect-msg ${type}`;
  el.style.display = 'block';
  if (type === 'success') setTimeout(() => { el.style.display = 'none'; }, 4000);
}

function friendlyError(msg) {
  if (msg.includes('ECONNREFUSED') || msg.includes('Cannot reach'))
    return 'Cannot reach server. Check URL and make sure server is running.';
  if (msg.includes('ENOTFOUND'))
    return 'Server not found. Check the URL.';
  if (msg.includes('CERT') || msg.includes('SSL') || msg.includes('self-signed'))
    return 'SSL error. Try http:// instead of https://';
  if (msg.includes('Invalid email') || msg.includes('Invalid password') || msg.includes('401'))
    return 'Login failed. Check your username and password.';
  if (msg.includes('not found') && (msg.includes('user') || msg.includes('User')))
    return 'User not found. Try username "admin" instead of email.';
  if (msg.includes('Timeout'))
    return 'Timed out. Server may be starting — try again.';
  return msg;
}

function onConnected() {
  setStatus(true);
  const lf = $('loginFields'); if (lf) lf.style.display = 'none';
  const dc = $('disconnectBtn'); if (dc) dc.style.display = 'inline-flex';
  refreshModels();
  fetchVisionModels();
  connToast('');
  stopReconnectLoop();
  // Only move on from the Connect page. Never pull someone out of a chat or a list they are already using.
  if (document.querySelector('#page-connect.active')) showPage(downloadedModels.size ? 'chat-list' : 'models');
}

async function disconnectFromServer() {
  try {
    await window.nexus.disconnectServer();
  } catch (_) {}
  setStatus(false);
  serverModels = [];
  currentServerUrl = '';
  const lf = $('loginFields'); if (lf) lf.style.display = 'block';
  const dc = $('disconnectBtn'); if (dc) dc.style.display = 'none';
  $('connectBtn').innerHTML = 'Connect';
  showMsg('Disconnected', 'info');
  stopReconnectLoop();
  log('Disconnected');
  renderServerModels();
  restoreActiveDownloadUI();
}

// ── Connect to Server ──
async function connectToServer() {
  const url = $('serverUrl').value.trim();
  if (!url) { showMsg('Enter a server URL', 'error'); return; }

  const btn = $('connectBtn');
  btn.disabled = true;
  currentServerUrl = url.replace(/\/$/, '');

  // Try saved token first (auto-reconnect from previous session)
  const config = await window.nexus.getConfig();
  if (config.authToken && config.deviceId) {
    btn.innerHTML = 'Connecting…';
    showMsg('Connecting…', 'info');
    try {
      const result = await window.nexus.registerDevice(url, null);
      log(`Reconnected: ${result.id}`);
      showMsg('Connected', 'success');
      onConnected();
      btn.disabled = false;
      btn.innerHTML = '&#10003; Connected';
      return;
    } catch (e) {
      log(`Saved token failed: ${e.message}`);
      // Fall through to login
    }
  }

  // Login with credentials
  const email = $('loginEmail')?.value.trim();
  const password = $('loginPassword')?.value;
  if (!email || !password) {
    showMsg('Enter your username and password', 'error');
    btn.disabled = false;
    btn.innerHTML = 'Connect';
    return;
  }

  btn.innerHTML = 'Signing in…';
  showMsg('Authenticating...', 'info');
  log(`Logging in to ${url}...`);

  try {
    // Step 1: Login
    const loginResult = await window.nexus.loginToServer(url, email, password);
    log(`Logged in as ${loginResult.user?.name || email}`);
    showMsg('Signed in…', 'info');

    // Step 2: Register device with the user token
    btn.innerHTML = 'Almost there…';
    const result = await window.nexus.registerDevice(url, null);
    log(`Device registered: ${result.id}`);
    showMsg(`Connected as ${loginResult.user?.name || email}`, 'success');
    onConnected();
  } catch (e) {
    showMsg(friendlyError(e.message), 'error');
    log(`Connection failed: ${e.message}`);
    setStatus(false);
  } finally {
    btn.disabled = false;
    btn.innerHTML = connected ? '&#10003; Connected' : 'Connect';
  }
}

// ── Fetch Models ──
async function refreshModels() {
  if (!connected) return;
  try {
    log('Fetching server models...');
    const data = await window.nexus.fetchModels();
    serverModels = data.models || [];
    log(`Found ${serverModels.length} server models`);
    renderServerModels();
    await refreshDownloaded();
  } catch (e) {
    log(`Fetch failed: ${e.message}`);
  }
}

function renderServerModels() {
  const container = $('serverModels');
  if (serverModels.length === 0) {
    const msg = connected
      ? 'No models found on server. Quantize models from the web dashboard first.'
      : 'Log in to a server to browse and download models.';
    const icon = connected ? '&#129504;' : '&#128279;';
    container.innerHTML = `
      <div class="empty-state" style="padding:24px;">
        <div class="icon">${icon}</div>
        <div class="sub">${msg}</div>
      </div>`;
    return;
  }

  // The recommended model first, then ones that fit, then tight, then too big.
  // The server marks up to three picks for this device; show those first and fold the rest away.
  const rank = { best: 0, safe: 1, tight: 2, too_big: 3 };
  const order = (m) => (m.recommendation?.pick ?? 9) * 10 + (rank[m.recommendation?.verdict] ?? 1.5);
  serverModels = [...serverModels].sort((a, b) => order(a) - order(b));
  const hasPicks = serverModels.some(m => m.recommendation?.pick);
  const visible = hasPicks && !showAllModels ? serverModels.filter(m => m.recommendation?.pick) : serverModels;
  const hiddenCount = serverModels.length - visible.length;
  container.innerHTML = (hasPicks ? `<div class="picks-head">Our top ${visible.filter(m => m.recommendation?.pick).length} for this device <span class="tip" title="Picked by the server from this device's measured memory. Every model is still available below.">&#9432;</span></div>` : '') + visible.map(m => {
    const rec = m.recommendation;
    const isDownloaded = downloadedModels.has(m.file);
    const badgeClass = `badge-${m.method.toLowerCase()}`;
    const canChat = m.method === 'GGUF';
    const sizeMB = m.sizeMB || 0;

    let actions = `<span class="badge ${badgeClass}">${esc(m.method)}</span>`;
    const dl = activeDownloadState[m.file];
    const serverVision = !!(m.vision || (m.method === 'GGUF' && m.isVLM));
    const localVision = localVisionModels.has(m.file);
    if (canChat && isDownloaded && !(dl && dl.part === 'vision')) {
      actions += `<span class="badge badge-local">Downloaded</span>`;
      if (localVision) actions += `<span class="badge badge-vision" title="Attach a picture in chat">&#128065; Sees pictures</span>`;
      actions += `<button class="btn btn-sm btn-success" onclick="openChat('${esc(m.file)}', '${esc(m.name)}', '${esc(m.method)}', 'local')">Chat Local</button>`;
      if (serverVision && !localVision) actions += `<button class="btn btn-sm btn-ghost" title="Download this model's vision add-on so it can see pictures" onclick="downloadModel('${esc(m.file)}', true)">&#128065; Add vision</button>`;
    } else if (canChat && dl && dl.status === 'downloading') {
      actions += `<button class="btn btn-sm btn-ghost" onclick="pauseDownload('${esc(m.file)}')">&#10074;&#10074; Pause</button>`;
      actions += `<button class="btn btn-sm btn-ghost" onclick="cancelDownload('${esc(m.file)}')">&#10005; Cancel</button>`;
    } else if (canChat && dl && dl.status === 'paused') {
      actions += `<button class="btn btn-sm btn-primary" onclick="downloadModel('${esc(m.file)}', ${serverVision})">&#9654; Resume</button>`;
      actions += `<button class="btn btn-sm btn-ghost" onclick="cancelDownload('${esc(m.file)}')">&#10005; Cancel</button>`;
    } else if (canChat) {
      actions += `<button class="btn btn-sm btn-primary" id="dl-${esc(m.file)}" title="${serverVision ? 'Includes the vision add-on so it can see pictures' : ''}" onclick="downloadModel('${esc(m.file)}', ${serverVision})">&#11015; Download${serverVision ? ' + vision' : ''}</button>`;
    }
    if (canChat) {
      actions += `<button class="btn btn-sm btn-ghost" onclick="openChat('${esc(m.file)}', '${esc(m.name)}', '${esc(m.method)}', 'server')">&#9729; Server</button>`;
    }

    const recBadge = rec ? `<span class="rec-badge rec-${esc(rec.verdict)}">${rec.verdict === 'best' ? '&#9733; ' : ''}${esc(rec.label)}</span>` : '';
    return `
      <div class="model-row${rec?.verdict === 'best' ? ' recommended' : rec?.pick ? ' alt-pick' : ''}${rec?.verdict === 'too_big' ? ' too-big' : ''}" id="model-${esc(m.file)}">
        <div class="model-info">
          <div class="model-name">${esc(m.name)} ${recBadge}</div>
          <div class="model-meta">${esc(m.method)} &middot; ${sizeMB} MB</div>
          ${rec ? `<div class="rec-reason">${esc(rec.reason)}</div>` : ''}
        </div>
        <div class="model-actions">${actions}</div>
      </div>
      <div id="progress-${esc(m.file)}" class="${dl ? '' : 'hidden '}progress-wrap">
        <div class="progress-bar"><div class="fill" id="fill-${esc(m.file)}" style="width:0%"></div></div>
        <div class="progress-text" id="ptext-${esc(m.file)}"></div>
      </div>`;
  }).join('') + (hasPicks ? `<button class="btn btn-sm btn-ghost show-all" onclick="toggleAllModels()">${showAllModels ? 'Show only the top picks' : `Show all models (${hiddenCount} more)`}</button>` : '');
}

function restoreActiveDownloadUI() {
  for (const filename of Object.keys(activeDownloadState)) {
    const state = activeDownloadState[filename];
    const progressDiv = document.getElementById(`progress-${filename}`);
    const fill = document.getElementById(`fill-${filename}`);
    const ptext = document.getElementById(`ptext-${filename}`);
    const dlBtn = document.getElementById(`dl-${filename}`);

    if (progressDiv) progressDiv.classList.remove('hidden');
    if (fill) fill.style.width = `${state.percent}%`;
    if (ptext) {
      const dlMB = Math.round(state.downloaded / (1024 * 1024));
      const totalMB = Math.round(state.total / (1024 * 1024));
      ptext.textContent = `${dlMB} MB / ${totalMB} MB (${state.percent}%)`;
    }
    if (dlBtn) { dlBtn.disabled = true; dlBtn.textContent = '\u23F3'; }
  }
}

async function refreshDownloaded() {
  try {
    const models = await window.nexus.listDownloaded();
    downloadedModelsList = models;
    downloadedModels = new Set(models.map(m => m.name));
    localVisionModels = new Set(models.filter(m => m.vision).map(m => m.name));
    // Downloads paused earlier (or cut off when the app closed) can be resumed.
    try {
      const partial = await window.nexus.listPartial();
      for (const [name, p] of Object.entries(partial || {})) {
        if (!activeDownloadState[name]) activeDownloadState[name] = { downloaded: p.downloaded, total: 0, percent: 0, status: p.status };
      }
    } catch (_) {}

    const container = $('localModels');
    if (models.length === 0) {
      container.innerHTML = `
        <div class="empty-state" style="padding:24px;">
          <div class="icon">&#128230;</div>
          <div class="sub">No models downloaded yet</div>
        </div>`;
    } else {
      container.innerHTML = models.map(m => `
        <div class="model-row">
          <div class="model-info">
            <div class="model-name">${esc(m.name)} ${m.loaded ? '<span class="badge badge-local" title="Loaded in memory now">&#9679; In memory</span>' : ''} ${m.vision ? '<span class="badge badge-vision">&#128065; Sees pictures</span>' : ''}</div>
            <div class="model-meta">${m.sizeMB} MB &middot; GGUF &middot; Ready</div>
          </div>
          <div class="model-actions">
            <span class="badge badge-gguf">GGUF</span>
            <button class="btn btn-sm btn-success" onclick="openChat('${esc(m.name)}', '${esc(m.name)}', 'GGUF', 'local')">&#128172; Chat</button>
            <button class="btn btn-sm btn-ghost" onclick="deleteLocalModel('${esc(m.name)}')" title="Delete model">&#128465;</button>
          </div>
        </div>`).join('');
    }
    renderServerModels();
    restoreActiveDownloadUI();
  } catch (e) {
    log(`List error: ${e.message}`);
  }
}

async function deleteLocalModel(filename) {
  if (!confirm(`Delete ${filename}? This cannot be undone.`)) return;
  try {
    await window.nexus.deleteModel(filename);
    log(`Deleted: ${filename}`);
    await refreshDownloaded();
  } catch (e) {
    log(`Delete failed: ${e.message}`);
  }
}

function renderChatList() {
  const container = $('chatModelList');
  const models = [];

  // Add downloaded models for local chat
  downloadedModels.forEach(name => {
    models.push({ name, file: name, method: 'GGUF', mode: 'local', label: 'Local' });
  });

  // Add server models for server chat
  serverModels.filter(m => m.method === 'GGUF').forEach(m => {
    models.push({ name: m.name, file: m.file, method: m.method, mode: 'server', label: 'Server' });
  });

  if (models.length === 0) {
    let title, sub;
    if (!connected && downloadedModels.size === 0) {
      title = 'No Models Available';
      sub = 'Connect to a server to download models, or use "Skip \u2014 Use Offline" if you already have models.';
    } else if (connected && downloadedModels.size === 0) {
      title = 'No GGUF Models Yet';
      sub = 'Go to the Models tab to download a GGUF model for local chat, or use Server mode.';
    } else {
      title = 'No Chat Models';
      sub = 'Download GGUF models from the Models tab for local inference.';
    }
    container.innerHTML = `
      <div class="empty-state" style="padding:24px;">
        <div class="icon">&#128172;</div>
        <div class="title">${title}</div>
        <div class="sub">${sub}</div>
      </div>`;
    return;
  }

  container.innerHTML = models.map(m => {
    const badgeClass = m.mode === 'local' ? 'badge-local' : 'badge-server';
    const icon = m.mode === 'local' ? '&#128187;' : '&#9729;';
    return `
    <div class="model-row" style="cursor:pointer;" onclick="openChat('${esc(m.file)}', '${esc(m.name)}', '${m.method}', '${m.mode}')">
      <div class="model-info">
        <div class="model-name">${esc(m.name)}</div>
        <div class="model-meta">${m.method} &middot; ${m.label}</div>
      </div>
      <div class="model-actions">
        <span class="badge ${badgeClass}">${icon} ${m.label}</span>
      </div>
    </div>`;
  }).join('');
}

// ── Download ──
async function downloadModel(filename, withVision = false) {
  if (activeDownloadState[filename]?.status === 'downloading') return;
  log(`Downloading: ${filename}${withVision ? ' + vision add-on' : ''}`);
  activeDownloadState[filename] = { ...(activeDownloadState[filename] || { downloaded: 0, total: 0, percent: 0 }), status: 'downloading' };
  renderServerModels(); restoreActiveDownloadUI();
  try {
    const r = await window.nexus.downloadModel(filename, { withVision });
    if (r?.paused) { activeDownloadState[filename] = { ...activeDownloadState[filename], status: 'paused', speed: 0 }; log(`Paused: ${filename}`); }
    else if (r?.cancelled) { delete activeDownloadState[filename]; log(`Cancelled: ${filename}`); }
    else { delete activeDownloadState[filename]; log(`Download complete: ${filename}`); }
    await refreshDownloaded();
  } catch (e) {
    log(`Download stopped: ${e.message} — press Resume to continue where it left off`);
    activeDownloadState[filename] = { ...(activeDownloadState[filename] || {}), status: 'paused', speed: 0, error: e.message };
    renderServerModels(); restoreActiveDownloadUI();
  }
}

async function pauseDownload(filename) { await window.nexus.pauseDownload(filename); }
async function cancelDownload(filename) {
  await window.nexus.cancelDownload(filename);
  delete activeDownloadState[filename];
  renderServerModels();
}

window.nexus.onDownloadProgress((data) => {
  // Keep renderer-side state in sync for DOM rebuilds
  if (activeDownloadState[data.filename]) {
    activeDownloadState[data.filename] = {
      downloaded: data.downloaded,
      total: data.total,
      percent: data.percent,
      speed: data.speed,
      part: data.part,
      status: 'downloading',
    };
  }
  const fill = document.getElementById(`fill-${data.filename}`);
  const text = document.getElementById(`ptext-${data.filename}`);
  if (fill) fill.style.width = `${data.percent}%`;
  if (text) {
    const dlMB = Math.round(data.downloaded / (1024 * 1024));
    const totalMB = Math.round(data.total / (1024 * 1024));
    const left = data.speed > 0 && data.total > 0 ? Math.round((data.total - data.downloaded) / data.speed) : 0;
    const eta = left ? (left < 60 ? ` · ${left}s left` : ` · ${Math.round(left / 60)} min left`) : '';
    const speed = data.speed ? ` · ${(data.speed / 1048576).toFixed(1)} MB/s` : '';
    text.textContent = `${data.part === 'vision' ? 'Vision add-on: ' : ''}${dlMB} MB / ${totalMB} MB (${data.percent}%)${speed}${eta}`;
  }
});

// Download complete event from main process (fires even if renderer navigated away)
window.nexus.onDownloadComplete((data) => {
  delete activeDownloadState[data.filename];
  if (document.getElementById('page-models')?.classList.contains('active')) {
    refreshDownloaded();
  }
});

// ── Chat ──
async function openChat(modelFile, modelName, method, mode) {
  currentChatModel = modelFile;
  currentChatMethod = method;

  $('chatModelName').textContent = modelName;
  fillModelSelect(modelFile);

  const badge = $('chatModeBadge');
  if (mode === 'local') {
    badge.textContent = '\u{1F4BB} Local';
    badge.style.color = '#34d399';
    badge.style.background = 'rgba(52,211,153,0.12)';
    badge.style.border = '1px solid rgba(52,211,153,0.2)';
  } else {
    badge.textContent = '\u2601 Server';
    badge.style.color = '#7b9fc7';
    badge.style.background = 'rgba(123,159,199,0.12)';
    badge.style.border = '1px solid rgba(123,159,199,0.2)';
  }

  $('chatMetrics').textContent = '';
  clearChatImage();

  // Highlight image button for VLM models
  const sm = serverModels.find(x => x.file === modelFile);
  const isVlm = mode === 'server' ? !!(sm && (sm.isVLM || sm.vision)) : localVisionModels.has(modelFile);
  $('chatImageBtn').classList.toggle('vlm-active', isVlm);
  $('chatImageBtn').style.display = isVlm ? '' : 'none';

  // Hide pages, show chat
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  $('chatView').classList.add('active');

  $('chatMessages').innerHTML = '';
  chatMessages = [];
  currentChatId = null;
  currentChatName = modelName;
  restoreLastChat().then(() => { if (chatMessages.length) appendSystemMsg('Restored your previous conversation.'); }).catch(() => {});
  chatReady = false;
  $('sendBtn').disabled = true;

  if (mode === 'server') {
    $('stopServerBtn').classList.add('hidden');
    appendSystemMsg('Connecting to Nexus server...');
    chatReady = true;
    $('sendBtn').disabled = false;
    appendSystemMsg(`Ready to chat with ${modelName} via server.`);
  } else {
    $('stopServerBtn').classList.remove('hidden');
    appendSystemMsg('Starting local inference server...');
    appendSystemMsg('Loading model into memory...');
    log(`Loading model: ${modelFile}...`);

    try {
      const started = await window.nexus.startLlamaServer(modelFile);
      log('Model loaded successfully');
      if (started && started.vision) { $('chatImageBtn').style.display = ''; $('chatImageBtn').classList.add('vlm-active'); appendSystemMsg('This model can see pictures — attach one with the camera button.'); }
      chatReady = true;
      $('sendBtn').disabled = false;
      appendSystemMsg('Model loaded. Ready to chat!');
    } catch (e) {
      const errMsg = e.message || String(e);
      log(`Model load error: ${errMsg}`);
      if (errMsg.includes('binary not found')) {
        appendSystemMsg('llama-server binary not found. Reinstall the app.');
      } else if (errMsg.includes('Not enough RAM') || errMsg.includes('too large')) {
        appendSystemMsg('Not enough RAM for this model. Try a smaller model or close other apps.');
      } else if (errMsg.includes('Permission denied')) {
        appendSystemMsg('Permission denied running llama-server. Check file permissions.');
      } else {
        appendSystemMsg(`Failed to load model: ${errMsg}`);
      }
    }
  }

  $('chatInput').focus();
}

// Fill the model switcher with every model on this computer (plus server models when connected).
function fillModelSelect(current) {
  const sel = $('chatModelSelect'); if (!sel) return;
  const opts = [];
  downloadedModels.forEach(n => opts.push({ v: `local|${n}`, t: n.replace(/\.gguf$/i, ''), g: 'On this computer' }));
  serverModels.filter(m => m.method === 'GGUF').forEach(m => opts.push({ v: `server|${m.file}|${m.name}`, t: m.name, g: 'Server' }));
  sel.innerHTML = opts.map(o => `<option value="${esc(o.v)}">${esc(o.t)}${o.g === 'Server' ? '  \u2601' : ''}</option>`).join('');
  const cur = opts.find(o => o.v.split('|')[1] === current);
  if (cur) sel.value = cur.v;
}
async function switchModel(v) {
  const [mode, file, name] = String(v).split('|');
  if (!file || file === currentChatModel || generating) { fillModelSelect(currentChatModel); return; }
  await persistChat();
  if (mode === 'local') { try { await window.nexus.stopLlamaServer(); } catch (_) {} }
  openChat(file, name || file.replace(/\.gguf$/i, ''), 'GGUF', mode);
}

// ── Gentle reconnecting: quiet retries (2s, 4s … 30s), instantly when the network returns ──
let _reconTimer = null, _reconDelay = 2000, _reconBusy = false;
function connToast(text) { const t = $('connToast'); if (!t) return; t.textContent = text; t.style.display = text ? 'block' : 'none'; }
function stopReconnectLoop() { clearTimeout(_reconTimer); _reconTimer = null; _reconDelay = 2000; connToast(''); }
async function reconnectTry() {
  if (connected || _reconBusy) return;
  const cfg = await window.nexus.getConfig().catch(() => ({}));
  if (!cfg.serverUrl || !cfg.authToken || !cfg.deviceId) return;   // nothing saved: the person connects by hand
  _reconBusy = true;
  try {
    await Promise.race([window.nexus.registerDevice(cfg.serverUrl, null), new Promise((_, r) => setTimeout(() => r(new Error('Timeout')), 8000))]);
    currentServerUrl = cfg.serverUrl.replace(/\/$/, '');
    onConnected(); log('Back online');
  } catch (e) {
    if (/log in again|expired/i.test(e.message || '')) { connToast(''); showMsg('Sign in again to connect', 'info'); _reconBusy = false; return; }
    connToast('Offline. Your downloaded models still work.');
    _reconDelay = Math.min(_reconDelay * 2, 30000);
    _reconTimer = setTimeout(reconnectTry, _reconDelay);
  }
  _reconBusy = false;
}
function startReconnectLoop() { if (_reconTimer || connected) return; _reconTimer = setTimeout(reconnectTry, 1500); }
window.addEventListener('online', () => { if (!connected) { clearTimeout(_reconTimer); _reconTimer = null; _reconDelay = 2000; reconnectTry(); } });
window.addEventListener('offline', () => { if (connected) { setStatus(false); connToast('Offline. Your downloaded models still work.'); startReconnectLoop(); } });

// ── Pair from the link on the Devices page: {"url": "...", "token": "..."} or just the address ──
async function pairFromLink() {
  const raw = ($('pairInput').value || '').trim(); if (!raw) return;
  let url = '', token = null;
  try { const j = JSON.parse(raw); url = j.url || ''; token = j.token || null; } catch (_) { url = raw; }
  try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw 0; } catch (_) { showMsg('That link doesn\'t look right', 'error'); return; }
  url = url.replace(/\/$/, ''); $('serverUrl').value = url; currentServerUrl = url;
  if (!token) { showMsg('Address filled in. Now sign in.', 'info'); return; }
  showMsg('Pairing…', 'info');
  try {
    await window.nexus.registerDevice(url, token);
    showMsg('Paired', 'success'); $('pairInput').value = ''; onConnected();
  } catch (e) { showMsg(friendlyError(e.message), 'error'); }
}

function closeChat() {
  $('chatView').classList.remove('active');
  clearChatImage();
  _tokenListeners = [];
  showPage('chat-list');
}

function clearChatImage() {
  chatImageBase64 = null;
  chatImageFileName = null;
  $('chatImagePreview').style.display = 'none';
  $('chatImageInput').value = '';
}

function handleChatImageSelect(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  chatImageFileName = file.name;

  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1024;
      let w = img.width, h = img.height;
      if (w > maxDim || h > maxDim) {
        const scale = maxDim / Math.max(w, h);
        w = Math.round(w * scale);
        h = Math.round(h * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      chatImageBase64 = canvas.toDataURL('image/jpeg', 0.85);
      $('chatPreviewImg').src = chatImageBase64;
      $('chatImagePreview').style.display = 'block';
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

async function stopServer() {
  await window.nexus.stopLlamaServer();
  log('Model unloaded');
  closeChat();
}

async function sendChat() {
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text || generating || !chatReady) return;

  input.value = '';
  const attachedImage = chatImageBase64;
  clearChatImage();

  chatMessages.push({ role: 'user', content: text, image: attachedImage || undefined });
  if (chatMessages.length > 200) {
    chatMessages.splice(1, chatMessages.length - 200);
  }
  appendBubble('user', text, attachedImage);

  chatMessages.push({ role: 'assistant', content: '' });
  const bubbleEl = appendBubble('assistant', '');
  bubbleEl.querySelector('.bubble').innerHTML = '<span class="typing-dots"><span>&#8226;</span><span>&#8226;</span><span>&#8226;</span></span>';

  setGenerating(true);
  const startTime = Date.now();
  let tokenCount = 0;
  let fullResponse = '';
  let exact = null; // llama.cpp's own numbers (answer tokens, decode tok/s, prompt tokens)

  const isServer = $('chatModeBadge').textContent.includes('Server');

  try {
    if (isServer) {
      // ── Server-mode streaming via Nexus /api/chat ──
      const controller = new AbortController();
      currentAbort = controller;

      const serverMessages = chatMessages.slice(0, -1).map(m => {
        const msg = { role: m.role, content: m.content };
        if (m.image) msg.image = m.image;
        return msg;
      });
      const reqBody = JSON.stringify({
        model: currentChatModel,
        method: currentChatMethod,
        messages: serverMessages,
        maxTokens: 1024,
      });

      const chatHeaders = { 'Content-Type': 'application/json' };
      try {
        const token = await window.nexus.getAuthToken();
        if (token) chatHeaders['Authorization'] = `Bearer ${token}`;
      } catch (_) {}

      const res = await fetch(`${currentServerUrl}/api/chat`, {
        method: 'POST',
        headers: chatHeaders,
        body: reqBody,
        signal: controller.signal,
      });

      if (!res.ok) throw new Error(`Server: ${res.status} ${res.statusText}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6).trim();
          if (data === '[DONE]') break;
          try {
            const json = JSON.parse(data);
            if (json.tokens_generated !== undefined) { exact = { tokens: json.tokens_generated, tps: json.tokens_per_sec, promptTokens: json.prompt_tokens }; continue; }
            const token = json.text || json.content;
            const type = json.type;
            if (token && type !== 'error') {
              fullResponse += token;
              tokenCount++;
              bubbleEl.querySelector('.bubble').textContent = fullResponse;
              scrollChat();
            } else if (type === 'error') {
              const errMsg = json.message || json.error || 'Server error';
              if (!fullResponse) bubbleEl.querySelector('.bubble').textContent = `Error: ${errMsg}`;
            }
          } catch (_) {}
        }
      }

    } else {
      // ── Local-mode streaming via llama-server (IPC) ──
      await new Promise((resolve, reject) => {
        currentAbort = { abort: () => window.nexus.llamaAbort() };

        const tokenHandler = (data) => {
          if (data === '__DONE__') {
            removeTokenListener(tokenHandler);
            resolve();
          } else if (data.startsWith('__STATS__')) {
            try { exact = JSON.parse(data.slice(9)); } catch (_) {}
          } else if (data.startsWith('__ERROR__')) {
            removeTokenListener(tokenHandler);
            reject(new Error(data.slice(9)));
          } else {
            fullResponse += data;
            tokenCount++;
            bubbleEl.querySelector('.bubble').textContent = fullResponse;
            scrollChat();
          }
        };

        addTokenListener(tokenHandler);

        window.nexus.llamaChat(chatMessages.slice(0, -1)).catch(reject);
      });
    }

    chatMessages[chatMessages.length - 1].content = fullResponse;
    await persistChat();

  } catch (e) {
    if (e.name !== 'AbortError') {
      if (!fullResponse) bubbleEl.querySelector('.bubble').textContent = `Error: ${e.message}`;
      log(`Chat error: ${e.message}`);
    }
  } finally {
    currentAbort = null;
    setGenerating(false);

    const elapsed = (Date.now() - startTime) / 1000;
    // Prefer llama.cpp's measurements: counting streamed pieces over wall time includes reading the prompt.
    if (exact && exact.tokens >= 0) tokenCount = exact.tokens;
    const tokPerSec = exact && exact.tps > 0 ? Number(exact.tps).toFixed(1) : (elapsed > 0 ? (tokenCount / elapsed).toFixed(1) : '0');
    if (tokenCount > 0) {
      $('chatMetrics').textContent = `${tokenCount} tokens \u2022 ${tokPerSec} tok/s \u2022 ${elapsed.toFixed(1)}s${exact && exact.promptTokens ? ` \u2022 read ${exact.promptTokens}` : ''}`;
      try {
        window.nexus.reportInference({
          tokensPerSec: parseFloat(tokPerSec),
          tokenCount,
          elapsed,
          model: currentChatModel,
          mode: isServer ? 'server' : 'local',
        });
      } catch (_) {}
    }
  }
}

function stopGeneration() {
  if (currentAbort) {
    currentAbort.abort();
    currentAbort = null;
  }
}

function setGenerating(val) {
  generating = val;
  $('sendBtn').classList.toggle('hidden', val);
  $('stopGenBtn').classList.toggle('hidden', !val);
  $('chatInput').disabled = val;
  if (!val) $('chatInput').focus();
}

function appendBubble(role, text, imageData) {
  const div = document.createElement('div');
  div.className = `chat-msg ${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (imageData) {
    const img = document.createElement('img');
    img.className = 'chat-img';
    img.src = imageData;
    bubble.appendChild(img);
  }

  const textNode = document.createTextNode(text);
  bubble.appendChild(textNode);

  if (role === 'assistant') {
    const copyBtn = document.createElement('button');
    copyBtn.className = 'copy-btn';
    copyBtn.textContent = 'Copy';
    copyBtn.onclick = () => {
      navigator.clipboard.writeText(bubble.textContent.replace('Copy', '').replace('Copied!', '').trim());
      copyBtn.textContent = 'Copied!';
      setTimeout(() => copyBtn.textContent = 'Copy', 1500);
    };
    bubble.appendChild(copyBtn);
  }

  div.appendChild(bubble);
  $('chatMessages').appendChild(div);
  scrollChat();
  return div;
}

function appendSystemMsg(text) {
  const div = document.createElement('div');
  div.className = 'chat-msg system';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  div.appendChild(bubble);
  $('chatMessages')?.appendChild(div);
  scrollChat();
}

function scrollChat() {
  const el = $('chatMessages');
  if (el) el.scrollTop = el.scrollHeight;
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ── Llama engine events ──
window.nexus.onLlamaLog((text) => log(`[llama] ${text.trim()}`));
window.nexus.onLlamaStopped((msg) => log(`[llama] Stopped: ${msg}`));
window.nexus.onLlamaToken((data) => {
  _tokenListeners.forEach(fn => fn(data));
});

// ── System Metrics (sidebar) ──
async function updateSysMetrics() {
  try {
    const m = await window.nexus.getSystemMetrics();
    const cpuBar = $('cpuBar');
    const memBar = $('memBar');
    const cpuVal = $('cpuVal');
    const memVal = $('memVal');
    if (cpuBar) cpuBar.style.width = `${m.cpuUsage}%`;
    if (memBar) memBar.style.width = `${m.memoryUsage}%`;
    if (cpuVal) cpuVal.textContent = `${m.cpuUsage}%`;
    if (memVal) memVal.textContent = `${m.memoryUsage}%`;
  } catch (_) {}
}

// ── Vision ──
let visionModels = [];
let visionCurrentFile = null;

async function fetchVisionModels() {
  if (!connected) return;
  try {
    const token = await window.nexus.getAuthToken();
    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${currentServerUrl}/api/mobile/vision/models`, { headers });
    if (!res.ok) return;
    const data = await res.json();
    visionModels = data.models || [];
    renderVisionModelSelect();
  } catch (e) {
    log(`Vision models: ${e.message}`);
  }
}

function renderVisionModelSelect() {
  const select = $('visionModelSelect');
  if (!select) return;
  if (visionModels.length === 0) {
    select.innerHTML = '<option value="">No vision models</option>';
    return;
  }
  select.innerHTML = visionModels.map(m =>
    `<option value="${esc(m.dirName + '/' + m.fileName)}">${esc(m.name)} (${m.format})</option>`
  ).join('');
  updateDetectBtn();
}

function selectVisionImage() {
  $('visionFileInput').click();
}

function handleVisionFile(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  visionCurrentFile = file;

  const reader = new FileReader();
  reader.onload = (e) => {
    const img = $('visionImg');
    img.src = e.target.result;
    img.onload = () => {
      const canvas = $('visionCanvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.style.width = img.clientWidth + 'px';
      canvas.style.height = img.clientHeight + 'px';
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      $('visionPreview').classList.remove('hidden');
      $('visionEmptyState').classList.add('hidden');
      $('visionResults').classList.add('hidden');
      updateDetectBtn();
    };
  };
  reader.readAsDataURL(file);
}

function updateDetectBtn() {
  const select = $('visionModelSelect');
  $('detectBtn').disabled = !visionCurrentFile || !select?.value;
}

async function runVisionDetection() {
  if (!visionCurrentFile || !connected) return;

  const select = $('visionModelSelect');
  const modelVal = select?.value;
  if (!modelVal) return;

  const parts = modelVal.split('/');
  if (parts.length < 2) { log('Error: Invalid model selection'); return; }
  const [dirName, fileName] = parts;
  const btn = $('detectBtn');
  btn.disabled = true;
  btn.innerHTML = '<span style="animation:pulse 1s infinite">\u23F3</span> Running...';
  log('Running vision inference...');

  try {
    const token = await window.nexus.getAuthToken();
    const formData = new FormData();
    formData.append('image', visionCurrentFile);
    formData.append('modelDirName', dirName);
    formData.append('modelFile', fileName);
    formData.append('task', 'detect');
    formData.append('conf', '0.25');
    formData.append('iou', '0.45');

    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch(`${currentServerUrl}/api/mobile/vision/infer`, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Server error ${res.status}`);
    }

    const result = await res.json();
    const detections = result.detections || [];

    const img = $('visionImg');
    const canvas = $('visionCanvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.style.width = img.clientWidth + 'px';
    canvas.style.height = img.clientHeight + 'px';
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const colors = ['#7b9fc7', '#3b82f6', '#34d399', '#f59e0b', '#f87171', '#d63384', '#06b6d4', '#84cc16'];

    detections.forEach((det, i) => {
      const color = colors[i % colors.length];
      const [x1, y1, x2, y2] = det.box || det.bbox || [0, 0, 0, 0];
      const w = x2 - x1;
      const h = y2 - y1;

      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.strokeRect(x1, y1, w, h);

      const label = `${det.class || det.label || 'obj'} ${((det.confidence || det.conf || 0) * 100).toFixed(0)}%`;
      ctx.font = 'bold 14px Inter, -apple-system, sans-serif';
      const tm = ctx.measureText(label);
      ctx.fillStyle = color;
      ctx.fillRect(x1, y1 - 22, tm.width + 10, 22);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, x1 + 5, y1 - 6);
    });

    $('visionDetCount').textContent = detections.length;
    $('visionTime').textContent = `${result.inferenceTimeMs || 0}ms`;
    $('visionResults').classList.remove('hidden');
    log(`Detection complete: ${detections.length} objects in ${result.inferenceTimeMs}ms`);

  } catch (e) {
    log(`Detection failed: ${e.message}`);
  } finally {
    btn.disabled = false;
    btn.innerHTML = '&#9654; Detect';
    updateDetectBtn();
  }
}

// ── Vision: Webcam ──
let webcamStream = null;

async function startWebcam() {
  const video = $('visionWebcamVideo');
  const captureBtn = $('visionCaptureBtn');
  if (!video) return;

  if (webcamStream) {
    webcamStream.getTracks().forEach(t => t.stop());
    webcamStream = null;
    video.classList.add('hidden');
    captureBtn.classList.add('hidden');
    $('webcamBtn').textContent = '\u{1F4F9} Webcam';
    return;
  }

  try {
    webcamStream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } });
    video.srcObject = webcamStream;
    video.classList.remove('hidden');
    captureBtn.classList.remove('hidden');
    $('webcamBtn').textContent = '\u23F9 Stop Webcam';
    $('visionEmptyState').classList.add('hidden');
    log('Webcam started');
  } catch (e) {
    log(`Webcam error: ${e.message}`);
  }
}

function captureWebcamFrame() {
  const video = $('visionWebcamVideo');
  if (!video || !webcamStream) return;

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0);

  canvas.toBlob((blob) => {
    if (!blob) return;
    visionCurrentFile = new File([blob], 'webcam-capture.jpg', { type: 'image/jpeg' });

    const img = $('visionImg');
    img.src = canvas.toDataURL('image/jpeg');
    img.onload = () => {
      const overlay = $('visionCanvas');
      overlay.width = img.naturalWidth;
      overlay.height = img.naturalHeight;
      overlay.style.width = img.clientWidth + 'px';
      overlay.style.height = img.clientHeight + 'px';
      overlay.getContext('2d').clearRect(0, 0, overlay.width, overlay.height);
      $('visionPreview').classList.remove('hidden');
      $('visionResults').classList.add('hidden');
      updateDetectBtn();
    };

    webcamStream.getTracks().forEach(t => t.stop());
    webcamStream = null;
    video.classList.add('hidden');
    $('visionCaptureBtn').classList.add('hidden');
    $('webcamBtn').textContent = '\u{1F4F9} Webcam';
    log('Webcam frame captured');
  }, 'image/jpeg', 0.9);
}

// ── Vision: Model Download ──
async function downloadVisionModel() {
  const select = $('visionModelSelect');
  if (!select?.value || !connected) return;

  const dlParts = select.value.split('/');
  if (dlParts.length < 2) { log('Error: Invalid model selection'); return; }
  const [dirName, fileName] = dlParts;
  const dlBtn = $('visionDownloadBtn');
  if (dlBtn) {
    dlBtn.disabled = true;
    dlBtn.innerHTML = '<span style="animation:pulse 1s infinite">\u23F3</span> Downloading...';
  }

  try {
    const token = await window.nexus.getAuthToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch(`${currentServerUrl}/api/mobile/vision/download`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dirName, fileName }),
    });

    if (!res.ok) throw new Error(`Download failed: ${res.status}`);

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
    log(`Vision model downloaded: ${fileName}`);
  } catch (e) {
    log(`Vision model download failed: ${e.message}`);
  } finally {
    if (dlBtn) {
      dlBtn.disabled = false;
      dlBtn.innerHTML = '\u2B07 Download';
    }
  }
}

// ── Open models directory in OS file manager ──
async function openModelsDir() {
  try { await window.nexus.openModelsDir(); } catch (_) {}
}

// ── Init ──
let currentPlatform = '';

async function init() {
  try {
    currentPlatform = await window.nexus.getPlatform();
    if (currentPlatform === 'darwin') document.body.classList.add('platform-darwin');

    const hw = await window.nexus.getHardware();
    $('deviceInfo').innerHTML = `
      <div style="display:grid;grid-template-columns:auto 1fr;gap:4px 12px;">
        <span style="color:#7b9fc7;font-weight:600;">Host</span><span>${hw.name}</span>
        <span style="color:#7b9fc7;font-weight:600;">OS</span><span>${hw.platform}</span>
        <span style="color:#7b9fc7;font-weight:600;">CPU</span><span>${hw.cpuModel}</span>
        <span style="color:#7b9fc7;font-weight:600;">Cores</span><span>${hw.cpuCores}</span>
        <span style="color:#7b9fc7;font-weight:600;">RAM</span><span>${hw.ramGB} GB</span>
      </div>`;
    $('hwInfo').innerHTML = `${hw.cpuCores} cores &middot; ${hw.ramGB} GB`;

    updateSysMetrics();
    metricsTimer = setInterval(updateSysMetrics, 5000);

    // Check local inference engine status
    try {
      const llama = await window.nexus.checkLlamaAvailable();
      if (llama.available) {
        log('Local inference engine: ready (llama-server)');
      } else {
        log('Local inference engine: llama-server binary not found');
      }
    } catch (_) {}

    // Show what is already on this computer right away; connecting happens quietly behind it.
    await refreshDownloaded();
    if (downloadedModels.size > 0) showPage('chat-list');

    const config = await window.nexus.getConfig();
    if (config.serverUrl) {
      $('serverUrl').value = config.serverUrl;
      currentServerUrl = config.serverUrl.replace(/\/$/, '');

      // Auto-reconnect with saved device token
      if (config.deviceId && config.authToken) {
        log('Auto-reconnecting...');
        showMsg('Connecting…', 'info');
        const btn = $('connectBtn');
        btn.disabled = true;
        btn.innerHTML = 'Connecting…';

        try {
          await Promise.race([
            window.nexus.registerDevice(config.serverUrl, null),
            new Promise((_, rej) => setTimeout(() => rej(new Error('Timeout')), 10000)),
          ]);
          showMsg('Connected', 'success');
          onConnected();
          log('Reconnected to server');
        } catch (e) {
          log(`Auto-connect failed: ${e.message}`);
          startReconnectLoop();
          showMsg('Sign in again to connect', 'info');
          startReconnectLoop();
        } finally {
          btn.disabled = false;
          btn.innerHTML = connected ? '&#10003; Connected' : 'Connect';
        }
      }
    }

    await refreshDownloaded();
    $('chatImageInput').addEventListener('change', handleChatImageSelect);

    // Show models directory path in UI
    try {
      const modelsPath = await window.nexus.getModelsDir();
      const pathEl = $('modelsDirPath');
      if (pathEl && modelsPath) pathEl.textContent = modelsPath;
    } catch (_) {}

    // Sync active downloads from main process (in case app was reloaded mid-download)
    try {
      const downloads = await window.nexus.getActiveDownloads();
      if (downloads && Object.keys(downloads).length > 0) {
        activeDownloadState = downloads;
        restoreActiveDownloadUI();
      }
    } catch (_) {}

    if (!connected && downloadedModels.size > 0) {
      log(`${downloadedModels.size} local model(s) ready for offline chat`);
      showPage('chat-list');
    }
  } catch (e) {
    log(`Init error: ${e.message}`);
  }
}

// ── Server Push (Deploy Events) ──
window.nexus.onDeployEvent((data) => {
  const model = data.model || data.file || 'Unknown model';
  log(`[Push] Server deployed: ${model}`);

  // Show notification
  const notif = document.createElement('div');
  notif.style.cssText = 'position:fixed;top:16px;right:16px;background:#1e293b;border:1px solid #7b9fc7;border-radius:8px;padding:12px 20px;color:#e2e8f0;z-index:9999;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.3);';
  notif.innerHTML = `<strong>\u{1F4E6} Server Push</strong><br>${esc(model)}<br><small>Downloading...</small>`;
  document.body.appendChild(notif);
  setTimeout(() => notif.remove(), 8000);

  // Auto-download if it's a GGUF model
  const filename = data.file || data.model;
  if (filename && filename.endsWith('.gguf')) {
    downloadModel(filename);
  }
});

init();


// ── Persistent chat history ──
async function persistChat() {
  try {
    const id = await window.nexus.chatSave({ id: currentChatId, model: currentChatModel, modelName: currentChatName, messages: chatMessages });
    if (id) { currentChatId = id; refreshChatHistory(); }
  } catch (e) { log(`Could not save chat: ${e.message}`); }
}

async function refreshChatHistory() {
  const sel = $('chatHistory');
  if (!sel) return;
  const list = await window.nexus.chatList(currentChatModel);
  sel.innerHTML = '<option value="">New conversation</option>' + list.map(c =>
    `<option value="${esc(c.id)}"${c.id === currentChatId ? ' selected' : ''}>${esc(c.title)} (${c.count})</option>`).join('');
  return list;
}

function renderStoredChat(chat) {
  $('chatMessages').innerHTML = '';
  chatMessages = chat.messages.map(m => ({ role: m.role, content: m.content }));
  for (const m of chat.messages) appendBubble(m.role, m.hadImage ? `${m.content}\n[image not kept]` : m.content);
}

async function switchChat(id) {
  if (generating) return;
  if (!id) return newChat();
  const chat = await window.nexus.chatGet(id);
  if (!chat) return;
  currentChatId = chat.id;
  renderStoredChat(chat);
}

function newChat() {
  if (generating) return;
  currentChatId = null; chatMessages = [];
  $('chatMessages').innerHTML = '';
  appendSystemMsg('New conversation.');
  refreshChatHistory();
}

async function deleteChat() {
  if (generating || !currentChatId) return;
  await window.nexus.chatDelete(currentChatId);
  newChat();
}

/** Restore the latest conversation for this model when a chat opens. */
async function restoreLastChat() {
  const list = await refreshChatHistory();
  if (list && list.length) await switchChat(list[0].id).then(() => refreshChatHistory());
}


// ── In-app update banner ──
let _updateDismissed = '';
function dismissUpdate() { const b = $('updateBanner'); if (b) b.style.display = 'none'; _updateDismissed = (window._lastUpdate && window._lastUpdate.version) || ''; }
window.dismissUpdate = dismissUpdate;
function renderUpdate(s) {
  window._lastUpdate = s;
  const b = $('updateBanner'); if (!b) return;
  if (!s || (s.state === 'idle' && !s.version) || (s.state !== 'ready' && s.version === _updateDismissed)) { b.style.display = 'none'; return; }
  b.style.display = 'flex';
  const btn = $('updateBtn'), bar = $('updateBar');
  btn.style.display = s.state === 'ready' ? '' : 'none';
  bar.style.display = s.state === 'downloading' ? 'block' : 'none';
  $('updateBarFill').style.width = Math.round((s.progress || 0) * 100) + '%';
  $('updateTitle').textContent = s.state === 'ready' ? 'Ready to install' : s.state === 'error' ? 'Update didn\u2019t finish' : 'A new Nexus is coming';
  $('updateText').textContent =
    s.state === 'downloading' ? `Version ${s.version} \u00B7 ${Math.round((s.progress || 0) * 100)}%` :
    s.state === 'ready' ? `Version ${s.version}. Your chats and models stay.` :
    s.state === 'error' ? 'We\u2019ll try again soon.' : `Version ${s.version}`;
}
window.installUpdate = async () => {
  const ok = await window.nexus.installUpdate();
  if (!ok) log('Update could not be installed from this build (run the packaged app).');
};
window.nexus.onUpdateState(renderUpdate);
window.nexus.getUpdateState().then(renderUpdate).catch(() => {});

window.nexus.getAppVersion().then(v => { const el = $('appVersion'); if (el) el.textContent = 'v' + v; }).catch(() => {});


// ── API sharing card ──
function renderApiShare(s) {
  const card = $('apiShareCard'); if (!card) return;
  card.style.display = connected ? '' : 'none';
  $('apiShareToggle').checked = !!s.on;
  const badge = $('apiShareBadge');
  const state = !s.on ? ['Off', 'badge-server'] : s.serving ? ['Answering a request', 'badge-local'] : s.lastError ? ['Waiting', 'badge-gptq'] : ['On \u2022 ready', 'badge-local'];
  badge.textContent = state[0]; badge.className = `badge ${state[1]}`;
  $('apiShareText').textContent = s.on && s.lastError ? s.lastError
    : "Apps you build can call this device's model with a Nexus API key (OpenAI-compatible). Only the model you have loaded is shared, one request at a time, and only for keys that belong to your account. Turn it off any time.";
}
window.setApiShare = async (on) => renderApiShare(await window.nexus.setApiShare(on));
window.nexus.onApiShareState(renderApiShare);
setInterval(() => window.nexus.getApiShare().then(renderApiShare).catch(() => {}), 4000);
