#!/usr/bin/env bash
# Remove PR Buddy: stops it, removes the app, login item and Docker image.
# Flag: --purge also deletes your settings, saved token (.env), history and the desk bot's preferences.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"

AGENT_LABEL="local.pr-buddy"
launchctl bootout "gui/$(id -u)/${AGENT_LABEL}" >/dev/null 2>&1 || true
rm -f "$HOME/Library/LaunchAgents/${AGENT_LABEL}.plist"
pkill -f "$PWD/desk/(node_modules/electron|dist/PR Buddy.app)" 2>/dev/null || true
docker compose down --rmi local >/dev/null 2>&1 || true
rm -rf "$HOME/Applications/PR Buddy.app"
echo "Removed the PR Buddy app, login item, container and image."

if [ "${1:-}" = "--purge" ]; then
  rm -rf data .env desk/node_modules desk/dist "$HOME/Library/Application Support/pr-buddy-desk"
  echo "Also deleted settings, history, the saved token and the desk bot's files."
else
  echo "Your settings and history are kept in ./data (use --purge to delete them too)."
fi
