#!/usr/bin/env bash
# Start PR Buddy: the server in Docker, the floating desk bot, and the dashboard window.
# Flags: --no-open (don't show the dashboard), --no-desk (no desk bot; dashboard opens in the browser),
#        --keep-desk (if the desk app is already running, just bring its dashboard forward instead of restarting it).
set -euo pipefail
cd "$(dirname "$0")"

# Apps launched from Finder get a minimal PATH; add Homebrew and Docker Desktop's CLI.
export PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"

OPEN_DASHBOARD=1
START_DESK=1
KEEP_DESK=0
for arg in "$@"; do
  case "$arg" in
    --no-open) OPEN_DASHBOARD=0 ;;
    --no-desk) START_DESK=0 ;;
    --keep-desk) KEEP_DESK=1 ;;
  esac
done

fail() {
  echo "$*" >&2
  exit 1
}

# One start at a time (e.g. the app double-clicked, or login item + manual launch); a stale lock expires.
acquire_lock() {
  mkdir -p tmp
  for _ in $(seq 1 120); do
    if mkdir tmp/start.lock 2>/dev/null; then
      trap 'rmdir tmp/start.lock 2>/dev/null' EXIT
      return
    fi
    [ -n "$(find tmp/start.lock -maxdepth 0 -mmin +3 2>/dev/null)" ] && rmdir tmp/start.lock 2>/dev/null
    sleep 1
  done
  fail "Another PR Buddy start seems stuck. Delete tmp/start.lock and try again."
}

check_docker() {
  command -v docker >/dev/null || fail "Docker Desktop isn't installed. Get it from https://www.docker.com/products/docker-desktop/"
  docker info >/dev/null 2>&1 && return
  echo "Starting Docker Desktop…"
  open -a Docker || fail "Couldn't start Docker Desktop. Open it manually, then try again."
  for _ in $(seq 1 90); do
    docker info >/dev/null 2>&1 && return
    sleep 1
  done
  fail "Docker Desktop didn't start within 90 seconds. Open it manually, then try again."
}

# Corporate proxies (e.g. Zscaler) re-sign HTTPS; the container must trust their root CA.
export_corporate_ca() {
  ls certs/*.crt >/dev/null 2>&1 && return
  security find-certificate -c "Zscaler Root CA" -p /Library/Keychains/System.keychain > certs/zscaler.crt 2>/dev/null \
    && echo "Using the Zscaler root certificate from the system keychain." \
    || rm -f certs/zscaler.crt
}

resolve_token() {
  [ -f .env ] || cp .env.example .env
  chmod 600 .env
  set -a; source .env; set +a
  # Token precedence: shell env / .env, then the GitHub CLI login.
  if [ -z "${GH_TOKEN:-}" ] && command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
    GH_TOKEN="$(gh auth token)"
  fi
  [ -n "${GH_TOKEN:-}" ] || fail "No GitHub token found. Run ./setup.sh (or 'gh auth login') once, then try again."
  export GH_TOKEN
}

start_server() {
  mkdir -p data tmp
  docker compose up -d --build >tmp/docker.log 2>&1 || fail "The PR Buddy server didn't build or start. Details: $(tail -3 tmp/docker.log)"
  printf "Waiting for PR Buddy"
  for _ in $(seq 1 30); do
    if curl -fs "${URL}/healthz" >/dev/null 2>&1; then
      echo " ready at ${URL}"
      return
    fi
    printf "."; sleep 1
  done
  fail "The PR Buddy server didn't respond. Check: docker compose logs"
}

start_desk() {
  command -v npm >/dev/null || fail "Node.js isn't installed, so the desk bot can't run. Install it with: brew install node"
  [ -f desk/node_modules/electron/path.txt ] || desk/install.sh >tmp/desk-install.log 2>&1 || fail "Couldn't install the desk bot. Details: tmp/desk-install.log"
  # A named app bundle, so the Dock and ⌘Tab say PR Buddy; plain Electron still works if this fails.
  local electron="$PWD/desk/dist/PR Buddy.app/Contents/MacOS/Electron"
  desk/build-app.sh >tmp/desk-app.log 2>&1 || electron="$PWD/desk/node_modules/.bin/electron"
  local running="$PWD/desk/(node_modules/electron|dist/PR Buddy.app)"
  local flags=()
  [ "$OPEN_DASHBOARD" = 1 ] && flags+=(--show-dashboard)
  # Electron rejects some Node flags (e.g. --use-system-ca), so don't pass NODE_OPTIONS through.
  if [ "$KEEP_DESK" = 1 ] && pgrep -f "$running" >/dev/null; then
    # The running app gets this second launch as "second-instance" and shows its dashboard; its reviews keep running.
    [ "$OPEN_DASHBOARD" = 1 ] && env -u NODE_OPTIONS PR_BUDDY_URL="$URL" "$electron" desk >/dev/null 2>&1
    echo "PR Buddy is already running."
    return
  fi
  # Restart so the bot picks up the current port and code; wait so the new one isn't refused as a second instance.
  pkill -f "$running" 2>/dev/null || true
  for _ in $(seq 1 10); do
    pgrep -f "$running" >/dev/null || break
    sleep 0.5
  done
  env -u NODE_OPTIONS PR_BUDDY_URL="$URL" nohup "$electron" desk ${flags[@]+"${flags[@]}"} > tmp/desk.log 2>&1 &
  echo "Desk bot started. Right-click it for options; 'Quit PR Buddy' stops everything."
}

acquire_lock
PORT="${PR_BUDDY_PORT:-8787}"
check_docker
export_corporate_ca
resolve_token
PORT="${PR_BUDDY_PORT:-$PORT}"
URL="http://localhost:${PORT}"
start_server
if [ "$START_DESK" = 1 ]; then
  start_desk
elif [ "$OPEN_DASHBOARD" = 1 ]; then
  open "$URL"
fi
