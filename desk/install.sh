#!/usr/bin/env bash
# Install Electron for the desk bot. Falls back to Electron's installer, then to a checksum-verified
# manual unzip when the extractor silently fails (seen with older Electron on newer Node).
set -euo pipefail
cd "$(dirname "$0")"

npm install --no-audit --no-fund
# node-pty's prebuilt helper ships without the execute bit ("posix_spawnp failed" otherwise).
chmod +x node_modules/node-pty/prebuilds/darwin-*/spawn-helper
[ -f node_modules/electron/path.txt ] && exit 0

# npm may skip the (approved) postinstall after a version bump; run Electron's own installer, which verifies checksums.
node node_modules/electron/install.js || true
[ -f node_modules/electron/path.txt ] && exit 0

VERSION=$(node -p "require('./node_modules/electron/package.json').version")
NAME="electron-v${VERSION}-darwin-$(uname -m).zip"
ZIP=$(find ~/Library/Caches/electron -name "$NAME" 2>/dev/null | head -1)
if [ -z "$ZIP" ]; then
  echo "Electron download not found in cache ($NAME); try: cd desk && npm rebuild electron" >&2
  exit 1
fi
EXPECTED=$(node -p "require('./node_modules/electron/checksums.json')['$NAME']")
ACTUAL=$(shasum -a 256 "$ZIP" | cut -d' ' -f1)
if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "Checksum mismatch for $ZIP; refusing to install it." >&2
  exit 1
fi
rm -rf node_modules/electron/dist && mkdir node_modules/electron/dist
ditto -x -k "$ZIP" node_modules/electron/dist
printf 'Electron.app/Contents/MacOS/Electron' > node_modules/electron/path.txt
echo "Installed Electron $VERSION"
