#!/usr/bin/env bash
# Stop PR Buddy: the desk bot and the Docker server (settings and state stay in ./data).
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
pkill -f "$PWD/desk/(node_modules/electron|dist/PR Buddy.app)" 2>/dev/null || true
docker compose stop
