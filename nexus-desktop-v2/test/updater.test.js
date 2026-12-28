const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { compareVersions, parseOffer, download, windowsScript, installAppImage } = require('../src/updater');

const sha = 'a'.repeat(64);
const good = { version: '2.2.4', file: 'x.zip', url: '/releases/x.zip', size: 10, sha256: sha };

test('compareVersions', () => {
  assert.equal(compareVersions('2.2.10', '2.2.9'), 1);
  assert.equal(compareVersions('2.2.3', '2.2.3'), 0);
  assert.equal(compareVersions('2.2.0', '2.2.3'), -1);
});
test('parseOffer accepts only a newer, well-formed, server-relative offer', () => {
  assert.ok(parseOffer(good, '2.2.3'));
  assert.equal(parseOffer(good, '2.2.4'), null);
  assert.equal(parseOffer({ ...good, url: 'https://evil.example/x.zip' }, '2.2.3'), null);
  assert.equal(parseOffer({ ...good, url: '/releases/../etc/passwd' }, '2.2.3'), null);
  assert.equal(parseOffer({ ...good, sha256: 'zz' }, '2.2.3'), null);
  assert.equal(parseOffer({ ...good, size: 0 }, '2.2.3'), null);
  assert.equal(parseOffer(null, '2.2.3'), null);
});
test('download verifies size and SHA-256', async () => {
  const body = Buffer.from('hello world!');
  const srv = http.createServer((req, res) => { res.end(req.url === '/releases/bad.zip' ? Buffer.from('tampered!!!') : body); }).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-'));
  const offer = { url: '/releases/ok.zip', size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  const dest = path.join(dir, 'ok.zip');
  await download({ serverUrl: base, offer, dest });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'hello world!');
  await assert.rejects(download({ serverUrl: base, offer: { ...offer, url: '/releases/bad.zip', size: 11 }, dest: path.join(dir, 'bad.zip') }), /verification/);
  assert.ok(!fs.existsSync(path.join(dir, 'bad.zip')) && !fs.existsSync(path.join(dir, 'bad.zip.part')));
  srv.close();
});
test('installAppImage replaces the file and makes it executable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-'));
  const cur = path.join(dir, 'App.AppImage'); const nu = path.join(dir, 'dl.AppImage');
  fs.writeFileSync(cur, 'old'); fs.writeFileSync(nu, 'new');
  installAppImage(nu, cur);
  assert.equal(fs.readFileSync(cur, 'utf8'), 'new');
  assert.ok(fs.statSync(cur).mode & 0o100);
  assert.ok(!fs.existsSync(nu));
});
test('windowsScript waits for exit, keeps a rollback and relaunches', () => {
  const s = windowsScript({ pid: 123, zip: 'C:\\u\\n.zip', appDir: 'C:\\Apps\\Nexus', exeName: 'QpiAI Nexus.exe', stageDir: 'C:\\Apps\\Nexus-stage' });
  assert.match(s, /tasklist \/FI "PID eq %PID%"/);
  assert.match(s, /Expand-Archive/);
  assert.match(s, /move "%APPDIR%" "%OLD%"/);
  assert.match(s, /move "%OLD%" "%APPDIR%"/);   // rollback
  assert.match(s, /start "" "%APPDIR%\\%EXE%"/);
  assert.ok(s.includes('\r\n'));
});
