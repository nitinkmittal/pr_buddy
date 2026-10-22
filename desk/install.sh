#!/usr/bin/env bash
# Install Electron for the desk bot. Falls back to a checksum-verified manual unzip when
# Electron's own extractor silently fails (seen with newer Node versions).
set -euo pipefail
cd "$(dirname "$0")"

npm install --no-audit --no-fund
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
