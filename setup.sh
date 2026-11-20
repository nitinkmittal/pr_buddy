#!/usr/bin/env bash
# One-time setup: checks prerequisites, sets up the GitHub token, installs the desk bot,
# adds "PR Buddy" to ~/Applications, optionally starts it at login, then launches it.
# Flags: --login / --no-login (answer the start-at-login question without asking).
set -euo pipefail
cd "$(dirname "$0")"
REPO="$(pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"

APP_PATH="$HOME/Applications/PR Buddy.app"
AGENT_LABEL="local.pr-buddy"
AGENT_PATH="$HOME/Library/LaunchAgents/${AGENT_LABEL}.plist"
LOGIN_CHOICE=""
for arg in "$@"; do
  case "$arg" in
    --login) LOGIN_CHOICE=y ;;
    --no-login) LOGIN_CHOICE=n ;;
  esac
done

say_step() { printf "\n\033[1m%s\033[0m\n" "$*"; }
fail() { printf "\n\033[31m%s\033[0m\n" "$*" >&2; exit 1; }

check_prerequisites() {
  say_step "1/5 Checking prerequisites"
  [ "$(uname)" = "Darwin" ] || fail "PR Buddy's desk app is for macOS."
  local missing=()
  { command -v docker >/dev/null || [ -d /Applications/Docker.app ]; } || missing+=("Docker Desktop  ->  brew install --cask docker   (or https://www.docker.com/products/docker-desktop/)")
  command -v npm >/dev/null || missing+=("Node.js         ->  brew install node")
  if [ ${#missing[@]} -gt 0 ]; then
    printf "  Missing:\n"; printf "   - %s\n" "${missing[@]}"
    fail "Install the above, then run ./setup.sh again."
  fi
  echo "  Docker Desktop and Node.js found."
}

# The header goes through stdin so the token never shows up in `ps`.
check_token() {
  printf 'Authorization: Bearer %s\n' "$1" | curl -s -o /dev/null -w "%{http_code}" -H @- https://api.github.com/user
}

# The repo path ends up in an AppleScript string (via sed) and in plist XML; escape it for each.
build_applescript_path() {
  printf '%s' "$REPO" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | sed 's/[\\&|]/\\&/g'
}
build_xml_path() {
  printf '%s' "$REPO" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

configure_token() {
  say_step "2/5 GitHub access"
  [ -f .env ] || cp .env.example .env
  chmod 600 .env
  if grep -qE '^GH_TOKEN=.+' .env; then
    echo "  Using the token saved in .env."
    return
  fi
  if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
    echo "  Using your GitHub CLI login (gh). Nothing is saved to disk."
    return
  fi
  echo "  PR Buddy needs a GitHub token that can read pull requests."
  echo "  Create one at https://github.com/settings/tokens (classic, 'repo' scope; authorize SSO for your org if asked)."
  local token=""
  while true; do
    read -rsp "  Paste the token (input hidden): " token; echo
    [ -n "$token" ] || continue
    [ "$(check_token "$token")" = "200" ] && break
    echo "  GitHub didn't accept that token. Try again (Ctrl+C to stop)."
  done
  # Only this file holds the token; it's git-ignored and readable by you alone.
  local rest
  rest="$(grep -v '^GH_TOKEN=' .env || true)"
  printf 'GH_TOKEN=%s\n%s\n' "$token" "$rest" > .env
  chmod 600 .env
  echo "  Token saved to .env (private to your user)."
}

install_desk() {
  say_step "3/5 Installing the desk bot (first time downloads ~150 MB)"
  mkdir -p tmp
  desk/install.sh > tmp/desk-install.log 2>&1 || fail "Desk bot install failed. Details: tmp/desk-install.log"
  echo "  Done."
}

create_launcher_app() {
  say_step "4/5 Adding PR Buddy to your Applications"
  mkdir -p "$HOME/Applications" tmp
  sed "s|__REPO__|$(build_applescript_path)|" desk/launcher.applescript > tmp/launcher.applescript
  rm -rf "$APP_PATH"
  osacompile -o "$APP_PATH" tmp/launcher.applescript 2>/dev/null
  cp desk/icon.icns "$APP_PATH/Contents/Resources/applet.icns"
  # Changing the icon invalidates osacompile's signature; re-sign so macOS will open it.
  codesign --force --deep --sign - "$APP_PATH" >/dev/null 2>&1
  # Refresh Finder's icon cache for the new bundle.
  touch "$APP_PATH"
  echo "  Created $APP_PATH (find it with Spotlight: \"PR Buddy\")."
}

configure_login_item() {
  say_step "5/5 Start at login"
  local answer="$LOGIN_CHOICE"
  [ -n "$answer" ] || read -rp "  Start PR Buddy automatically when you log in? [y/N] " answer
  launchctl bootout "gui/$(id -u)/${AGENT_LABEL}" >/dev/null 2>&1 || true
  if [[ "$answer" =~ ^[Yy] ]]; then
    local repo_xml
    repo_xml="$(build_xml_path)"
    mkdir -p "$(dirname "$AGENT_PATH")"
    cat > "$AGENT_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key><array><string>${repo_xml}/start.sh</string><string>--no-open</string></array>
  <key>RunAtLoad</key><true/>
  <!-- start.sh exits after launching the bot; keep the bot running. -->
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${repo_xml}/tmp/login.log</string>
  <key>StandardErrorPath</key><string>${repo_xml}/tmp/login.log</string>
</dict>
</plist>
PLIST
    # macOS loads ~/Library/LaunchAgents at the next login; loading it now would race with the start below.
    echo "  PR Buddy will start when you log in (just the bot; the dashboard opens when you click it)."
  else
    rm -f "$AGENT_PATH"
    echo "  Not starting at login. Open PR Buddy from Applications when you want it."
  fi
}

check_prerequisites
configure_token
install_desk
create_launcher_app
configure_login_item

say_step "Starting PR Buddy…"
./start.sh
cat <<EOF

PR Buddy is running.
  Open it:   Spotlight / Launchpad / ~/Applications -> "PR Buddy" (drag it to the Dock if you like)
  Use it:    click the bot to expand it; click again for the dashboard; right-click for options
  Quit it:   right-click the bot -> Quit PR Buddy (stops everything), or ⌘Q in the dashboard
  Remove it: ./uninstall.sh
EOF
