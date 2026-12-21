#!/bin/sh
# Install the built macOS app into /Applications.
#
#   npm run build:mac && npm run install:mac
#
# The quarantine flag is removed on the way: a build that reached this
# machine through a download (the DMG) carries it, and without Apple's
# notarization macOS would then refuse to open the app ("无法验证开发者").
# A build made here is not quarantined at all — the command is harmless.
set -e

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUILT="$APP_DIR/dist/mac-arm64/Tomatodo.app"

if [ ! -d "$BUILT" ]; then
  echo "no build found — run: npx electron-vite build && npx electron-builder --mac" >&2
  exit 1
fi

# the old copy must be gone before the new one is put in place
pkill -f "Tomatodo.app/Contents/MacOS/Tomatodo" 2>/dev/null || true
sleep 1
rm -rf /Applications/Tomatodo.app
cp -R "$BUILT" /Applications/
touch /Applications/Tomatodo.app

# a downloaded build carries the quarantine flag — drop it, or macOS blocks
# the app until it is opened through right click → 打开
xattr -dr com.apple.quarantine /Applications/Tomatodo.app 2>/dev/null || true

killall Dock 2>/dev/null || true
killall Finder 2>/dev/null || true
sleep 1
open -a /Applications/Tomatodo.app

echo "installed: /Applications/Tomatodo.app"
