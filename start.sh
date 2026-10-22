#!/usr/bin/env bash
# Start PR Buddy in Docker and open it in Chrome.
set -euo pipefail
cd "$(dirname "$0")"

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

mkdir -p data
docker compose up -d --build

PORT="${PR_BUDDY_PORT:-8765}"
URL="http://localhost:${PORT}"
printf "Waiting for PR Buddy"
for _ in $(seq 1 30); do
  curl -fs "${URL}/healthz" >/dev/null 2>&1 && break
  printf "."; sleep 1
done
echo " ready at ${URL}"

if [ "${1:-}" != "--no-open" ]; then
  open -a "Google Chrome" "$URL" 2>/dev/null || open "$URL"
fi
