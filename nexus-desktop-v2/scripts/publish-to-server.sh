#!/usr/bin/env bash
# Build the desktop clients and publish them to the Nexus server's /releases folder.
#   bash scripts/publish-to-server.sh            (run from nexus-desktop-v2)
# Windows: portable app (no installer; built without Wine, so the .exe keeps Electron's default icon/metadata).
# Linux:   AppImage.  macOS needs a Mac to build (electron-builder limitation).
set -euo pipefail
cd "$(dirname "$0")/.."
DEST="${NEXUS_RELEASES_DIR:-../llm-integration-platform/releases}"
VERSION=$(node -p "require('./package.json').version")
LLAMA=$(node -p "require('./bin/win-x64/runtime.json').build")

rm -rf dist
npx electron-builder --win dir --linux AppImage --x64 --publish never -c.win.signAndEditExecutable=false

mkdir -p "$DEST"
rm -f "$DEST"/nexus-desktop-windows.zip "$DEST"/nexus-desktop-windows.tar.gz "$DEST"/nexus-desktop-linux.AppImage  # (.tar.gz is no longer published)
python3 - "$DEST/nexus-desktop-windows.zip" dist <<'PY'
import os, sys, zipfile
out, root = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for base, _, files in os.walk(os.path.join(root, 'win-unpacked')):
        for f in files:
            full = os.path.join(base, f)
            z.write(full, os.path.relpath(full, root))
PY
cp "dist/QpiAI Nexus-${VERSION}.AppImage" "$DEST/nexus-desktop-linux.AppImage"
# Optional Android build (built elsewhere): NEXUS_ANDROID_APK=/path/app-release.apk NEXUS_ANDROID_VERSION=2.3.0
if [ -n "${NEXUS_ANDROID_APK:-}" ] && [ -f "$NEXUS_ANDROID_APK" ]; then cp "$NEXUS_ANDROID_APK" "$DEST/nexus-android.apk"; fi
chmod 644 "$DEST"/nexus-desktop-* "$DEST"/nexus-android.apk 2>/dev/null || true
# dist/ is ~850 MB of intermediate output; the published files above are all that is needed.
rm -rf dist

python3 - "$DEST" "$VERSION" "$LLAMA" "${NEXUS_ANDROID_VERSION:-}" <<'PY'
import hashlib, json, os, sys, datetime
dest, version, llama, android_version = sys.argv[1:5]
platforms = {'nexus-desktop-windows.zip': 'windows', 'nexus-desktop-linux.AppImage': 'linux'}
if android_version and os.path.exists(os.path.join(dest, 'nexus-android.apk')): platforms['nexus-android.apk'] = 'android'
entries = []
for name, platform in platforms.items():
    p = os.path.join(dest, name)
    version_of = android_version if platform == 'android' else version
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''): h.update(chunk)
    entries.append({'file': name, 'platform': platform, 'version': version_of, 'llamaCpp': llama,
                    'size': os.path.getsize(p), 'sha256': h.hexdigest(),
                    'builtAt': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')})
json.dump({'entries': entries}, open(os.path.join(dest, 'manifest.json'), 'w'), indent=2)
for e in entries: print(f"{e['file']:32} {e['size']/1e6:7.1f} MB  v{e['version']}  llama.cpp {llama}  sha256 {e['sha256'][:16]}…")
PY
