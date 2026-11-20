#!/usr/bin/env bash
# Wrap the installed Electron as dist/PR Buddy.app, so the Dock, ⌘Tab and menu bar show PR Buddy and its icon.
# The app code stays in desk/ (passed on the command line); rebuilt only when Electron or the icon changes.
set -euo pipefail
cd "$(dirname "$0")"

SRC=node_modules/electron/dist/Electron.app
OUT="dist/PR Buddy.app"
PLIST="$OUT/Contents/Info.plist"
[ -d "$SRC" ] || { echo "Electron isn't installed; run desk/install.sh first." >&2; exit 1; }

STAMP="$(node -p "require('./node_modules/electron/package.json').version") $(shasum icon.icns | cut -c1-12) 1"
[ "$(cat dist/build-stamp 2>/dev/null)" = "$STAMP" ] && exit 0

rm -rf "$OUT"
mkdir -p dist
ditto "$SRC" "$OUT"
set_key() {
  /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PLIST" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :$1 string $2" "$PLIST"
}
set_key CFBundleName "PR Buddy"
set_key CFBundleDisplayName "PR Buddy"
set_key CFBundleIdentifier "local.prbuddy.desk"
cp icon.icns "$OUT/Contents/Resources/electron.icns"
# Editing the bundle breaks Electron's signature; an ad-hoc one is enough to run it locally.
codesign --force --deep --sign - "$OUT" >/dev/null 2>&1
printf '%s' "$STAMP" > dist/build-stamp
echo "Built $OUT"
