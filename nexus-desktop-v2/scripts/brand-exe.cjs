/**
 * electron-builder afterPack hook: put the QpiAI icon and product details into the Windows .exe.
 * electron-builder normally does this with rcedit, which needs Wine on Linux; resedit is pure JavaScript.
 */
const fs = require('fs');
const path = require('path');

async function brandExe(exePath, { icoPath, version, productName = 'QpiAI Nexus', company = 'QpiAI' }) {
  const R = await import('resedit');
  const exe = R.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = R.NtExecutableResource.from(exe);
  const ico = R.Data.IconFile.from(fs.readFileSync(icoPath));
  const groups = R.Resource.IconGroupEntry.fromEntries(res.entries);
  const targets = groups.length ? groups.map((g) => [g.id, g.lang]) : [[1, 1033]];
  for (const [id, lang] of targets) R.Resource.IconGroupEntry.replaceIconsForResource(res.entries, id, lang, ico.icons.map((i) => i.data));
  const vi = R.Resource.VersionInfo.fromEntries(res.entries)[0] || R.Resource.VersionInfo.createEmpty();
  const [a, b, c] = String(version).split('.').map((n) => parseInt(n, 10) || 0);
  vi.setFileVersion(a, b, c, 0, 1033); vi.setProductVersion(a, b, c, 0, 1033);
  const langs = vi.getAllLanguagesForStringValues();
  for (const l of (langs.length ? langs : [{ lang: 1033, codepage: 1200 }])) {
    vi.setStringValues(l, { ProductName: productName, FileDescription: productName, CompanyName: company, ProductVersion: version, FileVersion: version, OriginalFilename: path.basename(exePath), InternalName: productName, LegalCopyright: `© ${new Date().getFullYear()} ${company}` });
  }
  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  return { iconGroups: targets.length, icons: ico.icons.length };
}

module.exports = async function afterPack(ctx) {
  if (ctx.electronPlatformName !== 'win32') return;
  const exe = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.exe`);
  const r = await brandExe(exe, { icoPath: path.join(__dirname, '..', 'assets', 'icon.ico'), version: ctx.packager.appInfo.version });
  console.log(`  • branded ${path.basename(exe)}: QpiAI icon (${r.icons} sizes) and version info`);
};
module.exports.brandExe = brandExe;
