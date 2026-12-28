'use strict';
/**
 * In-app updates from the Nexus server the app is connected to.
 *
 * The server offers a newer build in its register / metrics replies (`update`) and at
 * GET /api/releases/latest. The app downloads it in the background (SHA-256 and size checked), then
 * installs it when the user clicks "Restart to update" or on the next quit:
 *   - Windows (portable zip): a small script waits for the app to exit, swaps the app folder and
 *     restarts it; the previous folder is kept until the new one is in place and restored on failure.
 *   - Linux (AppImage): the file is replaced atomically.
 * Only server-relative /releases/<file> URLs on the configured server are accepted.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

function compareVersions(a, b) {
  const parts = (v) => String(v).split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const x = parts(a); const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Validates an `update` offer from the server; returns a clean copy or null. */
function parseOffer(raw, currentVersion) {
  if (!raw || typeof raw !== 'object') return null;
  const { version, file, url, size, sha256 } = raw;
  if (typeof version !== 'string' || !/^\d+(\.\d+){1,3}$/.test(version)) return null;
  if (typeof url !== 'string' || !/^\/releases\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(url)) return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (!(Number(size) > 0)) return null;
  if (compareVersions(version, currentVersion) <= 0) return null;
  return { version, file: String(file || path.basename(url)), url, size: Number(size), sha256, llamaCpp: typeof raw.llamaCpp === 'string' ? raw.llamaCpp : undefined };
}

function download({ serverUrl, offer, dest, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(serverUrl.replace(/\/$/, '') + offer.url);
    const client = urlObj.protocol === 'https:' ? https : http;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.part`;
    const out = fs.createWriteStream(tmp);
    const hash = crypto.createHash('sha256');
    let got = 0; let last = 0;
    const fail = (e) => { out.destroy(); try { fs.unlinkSync(tmp); } catch (_) {} reject(e); };
    const req = client.get(urlObj, { signal }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return fail(new Error(`Server returned ${res.statusCode}`)); }
      res.on('data', (c) => {
        got += c.length;
        if (got > offer.size) { req.destroy(new Error('Download is larger than announced')); return; }
        hash.update(c); out.write(c);
        if (onProgress && Date.now() - last > 500) { last = Date.now(); onProgress(got / offer.size); }
      });
      res.on('end', () => out.end(() => {
        if (got !== offer.size || hash.digest('hex') !== offer.sha256) return fail(new Error('Update failed verification (size/SHA-256) and was deleted'));
        fs.renameSync(tmp, dest);
        resolve(dest);
      }));
      res.on('error', fail);
    });
    req.on('error', fail);
  });
}

/** Windows script: wait for exit, swap folders (restoring the old one on failure), relaunch. */
function windowsScript({ pid, zip, appDir, exeName, stageDir }) {
  const q = (s) => String(s).replace(/"/g, '');
  return [
    '@echo off',
    'setlocal',
    `set "PID=${Number(pid)}"`,
    `set "ZIP=${q(zip)}"`,
    `set "APPDIR=${q(appDir)}"`,
    `set "OLD=${q(appDir)}.old"`,
    `set "STAGE=${q(stageDir)}"`,
    `set "EXE=${q(exeName)}"`,
    ':wait',
    'tasklist /FI "PID eq %PID%" 2>nul | find "%PID%" >nul && (timeout /t 1 /nobreak >nul & goto wait)',
    'if exist "%STAGE%" rmdir /s /q "%STAGE%"',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath $env:ZIP -DestinationPath $env:STAGE -Force"',
    'if not exist "%STAGE%\\win-unpacked\\%EXE%" goto restore_and_start',
    'if exist "%OLD%" rmdir /s /q "%OLD%"',
    'move "%APPDIR%" "%OLD%" >nul || goto restore_and_start',
    'move "%STAGE%\\win-unpacked" "%APPDIR%" >nul || (move "%OLD%" "%APPDIR%" >nul & goto restore_and_start)',
    'rmdir /s /q "%OLD%"',
    'rmdir /s /q "%STAGE%"',
    'del "%ZIP%"',
    ':restore_and_start',
    'start "" "%APPDIR%\\%EXE%"',
    'endlocal',
    '',
  ].join('\r\n');
}

/** Linux: replace the AppImage in place (rename is atomic on one filesystem). Returns the path to relaunch. */
function installAppImage(downloaded, appImagePath) {
  const staged = `${appImagePath}.new`;
  fs.copyFileSync(downloaded, staged);
  fs.chmodSync(staged, 0o755);
  fs.renameSync(staged, appImagePath);
  try { fs.unlinkSync(downloaded); } catch (_) {}
  return appImagePath;
}

module.exports = { compareVersions, parseOffer, download, windowsScript, installAppImage };
