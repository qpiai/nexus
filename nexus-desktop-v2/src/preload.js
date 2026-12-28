const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nexus', {
  // Platform
  getPlatform: () => ipcRenderer.invoke('get-platform'),

  // Config
  getHardware: () => ipcRenderer.invoke('get-hardware'),
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (config) => ipcRenderer.invoke('save-config', config),

  // Server connection
  loginToServer: (url, email, password) => ipcRenderer.invoke('login-to-server', url, email, password),
  registerDevice: (url, token) => ipcRenderer.invoke('register-device', url, token),
  disconnectServer: () => ipcRenderer.invoke('disconnect-server'),
  fetchModels: () => ipcRenderer.invoke('fetch-models'),
  chatList: (model) => ipcRenderer.invoke('chat-list', model),
  chatGet: (id) => ipcRenderer.invoke('chat-get', id),
  chatSave: (chat) => ipcRenderer.invoke('chat-save', chat),
  chatDelete: (id) => ipcRenderer.invoke('chat-delete', id),
  getAuthToken: () => ipcRenderer.invoke('get-auth-token'),

  // Model management
  getModelsDir: () => ipcRenderer.invoke('get-models-dir'),
  downloadModel: (filename, opts) => ipcRenderer.invoke('download-model', filename, opts || {}),
  pauseDownload: (filename) => ipcRenderer.invoke('pause-download', filename),
  cancelDownload: (filename) => ipcRenderer.invoke('cancel-download', filename),
  listPartial: () => ipcRenderer.invoke('list-partial'),
  listDownloaded: () => ipcRenderer.invoke('list-downloaded'),
  deleteModel: (filename) => ipcRenderer.invoke('delete-model', filename),
  onDownloadProgress: (callback) => {
    ipcRenderer.on('download-progress', (_, data) => callback(data));
  },
  getActiveDownloads: () => ipcRenderer.invoke('get-active-downloads'),
  onDownloadComplete: (callback) => {
    ipcRenderer.on('download-complete', (_, data) => callback(data));
  },
  openModelsDir: () => ipcRenderer.invoke('open-models-dir'),

  // Llama inference (via llama-server subprocess)
  startLlamaServer: (modelFile) => ipcRenderer.invoke('start-llama-server', modelFile),
  stopLlamaServer: () => ipcRenderer.invoke('stop-llama-server'),
  llamaHealth: () => ipcRenderer.invoke('llama-health'),
  llamaChat: (messages) => ipcRenderer.invoke('llama-chat', messages),
  llamaAbort: () => ipcRenderer.invoke('llama-abort'),
  onLlamaToken: (callback) => {
    ipcRenderer.on('llama-token', (_, data) => callback(data));
  },
  onLlamaLog: (callback) => {
    ipcRenderer.on('llama-log', (_, data) => callback(data));
  },
  onLlamaStopped: (callback) => {
    ipcRenderer.on('llama-stopped', (_, data) => callback(data));
  },

  // Local inference engine check
  checkLlamaAvailable: () => ipcRenderer.invoke('check-llama-available'),

  // System metrics
  getSystemMetrics: () => ipcRenderer.invoke('get-system-metrics'),

  // Inference reporting
  reportInference: (data) => ipcRenderer.invoke('report-inference', data),

  // Server push events (SSE)
  getApiShare: () => ipcRenderer.invoke('api-share-get'),
  setApiShare: (on) => ipcRenderer.invoke('api-share-set', on),
  onApiShareState: (cb) => { ipcRenderer.on('api-share-state', (_, s) => cb(s)); },
  getAppVersion: () => ipcRenderer.invoke('app-version'),
  getUpdateState: () => ipcRenderer.invoke('update-state'),
  installUpdate: () => ipcRenderer.invoke('update-install'),
  checkForUpdate: () => ipcRenderer.invoke('update-check'),
  onUpdateState: (callback) => { ipcRenderer.on('update-state', (_, s) => callback(s)); },
  onDeployEvent: (callback) => {
    ipcRenderer.on('deploy-event', (_, data) => callback(data));
  },
});
