#!/usr/bin/env bash
# Start PR Buddy: the server in Docker, the floating desk bot on the Mac, and the dashboard in Chrome.
# Flags: --no-open (skip the browser), --no-desk (skip the desk bot).
set -euo pipefail
cd "$(dirname "$0")"

OPEN_BROWSER=1
START_DESK=1
for arg in "$@"; do
  case "$arg" in
    --no-open) OPEN_BROWSER=0 ;;
    --no-desk) START_DESK=0 ;;
  esac
done

[ -f .env ] || cp .env.example .env
set -a; source .env; set +a

# Token precedence: shell env / .env, then the GitHub CLI login.
if [ -z "${GH_TOKEN:-}" ] && command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
  GH_TOKEN="$(gh auth token)"
  echo "Using token from 'gh auth token'."
fi
if [ -z "${GH_TOKEN:-}" ]; then
  echo "No GitHub token found. Set GH_TOKEN in .env (needs 'repo' scope) or run 'gh auth login'." >&2
  exit 1
fi
export GH_TOKEN

mkdir -p data tmp
docker compose up -d --build

PORT="${PR_BUDDY_PORT:-8787}"
URL="http://localhost:${PORT}"
printf "Waiting for PR Buddy"
for _ in $(seq 1 30); do
  curl -fs "${URL}/healthz" >/dev/null 2>&1 && break
  printf "."; sleep 1
done
echo " ready at ${URL}"

start_desk() {
  if ! command -v npm >/dev/null; then
    echo "Node.js not found, so the floating desk bot is skipped (install with: brew install node)."
    return
  fi
  [ -f desk/node_modules/electron/path.txt ] || desk/install.sh
  # Restart so the bot picks up the current port and code.
  pkill -f "$PWD/desk/node_modules/electron" 2>/dev/null || true
  # Electron rejects some Node flags (e.g. --use-system-ca), so don't pass NODE_OPTIONS through.
  local flags=()
  # The desk bot shows the dashboard in its own reusable window.
  [ "$OPEN_BROWSER" = 1 ] && flags+=(--show-dashboard)
  env -u NODE_OPTIONS PR_BUDDY_URL="$URL" nohup desk/node_modules/.bin/electron desk ${flags[@]+"${flags[@]}"} > tmp/desk.log 2>&1 &
  DESK_STARTED=1
  echo "Desk bot started (logs: tmp/desk.log). Right-click it for options."
}

DESK_STARTED=0
[ "$START_DESK" = 1 ] && start_desk
if [ "$OPEN_BROWSER" = 1 ] && [ "$DESK_STARTED" = 0 ]; then
  open -a "Google Chrome" "$URL" 2>/dev/null || open "$URL"
fi
