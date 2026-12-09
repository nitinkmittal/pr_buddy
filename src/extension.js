// PR Buddy for VS Code: watches GitHub for PRs that need you, alerts you, and starts Claude reviews in a terminal.
const vscode = require("vscode");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { createClaudeTerminals } = require("./claude-terminals");
const { createPoller } = require("./poller");
const { createSessionStore } = require("./review-sessions");
const { DISPLAY_ONLY_KEYS, EVENT_TYPES, SOUNDS, SettingsError, createSettingsStore, readJson, writeJsonAtomic } = require("./settings");
const { createViews } = require("./views");
const { HEARTBEAT_MS, createWindowCoordination } = require("./window-coordination");
const { findNewerVersion } = require("./updates");
const { countAttention, listNeedsYou } = require("../media/logic");

// repo: private repos and posting the "started reviewing" comment; read:org: review requests sent to your teams.
const SCOPES = ["repo", "read:org"];
const FILE_WATCH_MS = 1000;
const REVIEW_ELSEWHERE = "Claude is already reviewing this PR in another VS Code window. Switch to that window to continue.";
const MAX_ALERTS = 5;
const EVENT_LABELS = {
  review_requested: ["👀", "Review requested"],
  review_request_cleared: ["🧹", "Review request cleared"],
  new_commits: ["🔁", "New commits to review"],
  approved: ["🎉", "Approved"],
  changes_requested: ["✋", "Changes requested"],
  commented: ["💬", "New comment"],
  checks_failed: ["❌", "Checks failing"],
  checks_passed: ["✅", "Checks passed"],
  merge_conflict: ["⚠️", "Merge conflict"],
  pr_merged: ["🟣", "Merged"],
  pr_closed: ["🚫", "Closed"],
};

// github.com uses VS Code's GitHub sign-in; anything else its GitHub Enterprise sign-in (set github-enterprise.uri).
function resolveAuthProvider(graphqlUrl) {
  try {
    return new URL(graphqlUrl).hostname === "api.github.com" ? "github" : "github-enterprise";
  } catch {
    return "github";
  }
}

function checkQuietHours(quiet) {
  if (!quiet?.enabled) return false;
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  const [start, end] = [quiet.start, quiet.end].map(t => t.split(":").map(Number)).map(([h, m]) => h * 60 + m);
  // Overnight windows (e.g. 19:00 → 08:00) wrap past midnight.
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

function playSound(name) {
  const file = `/System/Library/Sounds/${SOUNDS.includes(name) ? name : "Tink"}.aiff`;
  if (process.platform === "darwin" && fs.existsSync(file)) execFile("afplay", [file], () => {});
}

// Only web pages go to the browser (never file: or command links).
function openWebPage(url) {
  let parsed = null;
  try { parsed = new URL(url); } catch { /* ignored */ }
  if (parsed?.protocol === "https:" || parsed?.protocol === "http:") vscode.env.openExternal(vscode.Uri.parse(parsed.href));
}

function activate(context) {
  const dir = context.globalStorageUri.fsPath;
  fs.mkdirSync(dir, { recursive: true });
  const stateFile = path.join(dir, "state.json");
  const uiFile = path.join(dir, "ui.json");
  const refreshFile = path.join(dir, "refresh.json");
  const settingsStore = createSettingsStore(path.join(dir, "settings.json"));
  const coordination = createWindowCoordination(dir, crypto.randomUUID());
  const sessionStore = createSessionStore(path.join(dir, "review-sessions"), process.env.CLAUDE_CONFIG_DIR || path.join(require("node:os").homedir(), ".claude"), {
    legacyFile: path.join(dir, "review-sessions.json"),
  });
  let isLeader = false;
  let ui = readJson(uiFile, {});
  let views = null;
  // Events already shown (or there before this window opened), so each is announced once.
  const seenEvents = new Set();

  async function getToken({ ask = false } = {}) {
    const provider = resolveAuthProvider(settingsStore.loadSettings().github_graphql_url);
    try {
      const session = await vscode.authentication.getSession(provider, SCOPES, ask ? { createIfNone: true } : { silent: true });
      return session?.accessToken || "";
    } catch {
      return "";
    }
  }

  const poller = createPoller({ stateFile, settingsStore, getToken, onChange: state => publishState(state) });
  for (const event of poller.buildPublicState().events) seenEvents.add(event.id);

  const claude = createClaudeTerminals({
    sessionStore,
    loadSettings: settingsStore.loadSettings,
    iconPath: vscode.Uri.file(path.join(context.extensionPath, "media", "claude.svg")),
    onChange: () => {
      coordination.setOpenReviews(claude.listSessions().map(session => session.key));
      publishSessions();
    },
  });

  // This window's terminals, plus reviews open in other VS Code windows (shown, but not controllable from here).
  function listAllSessions() {
    const here = claude.listSessions();
    const mine = new Set(here.map(session => session.key));
    const elsewhere = coordination.listReviewsElsewhere().filter(url => !mine.has(url)).map(key => ({ key, running: true, elsewhere: true }));
    return [...here, ...elsewhere];
  }

  // Held from the GitHub comment until the terminal is open, so two windows clicking at once can't both start.
  function reserveReview(url) {
    return claude.listSessions().some(session => session.key === url) || coordination.reserveReview(url);
  }

  function publishSessions() {
    views?.postAll({ type: "reviews", sessions: listAllSessions() });
  }

  claude.adoptOpenTerminals();

  const statusItem = vscode.window.createStatusBarItem("prBuddy.status", vscode.StatusBarAlignment.Left, 50);
  statusItem.name = "PR Buddy";
  statusItem.command = "prBuddy.openDashboard";
  statusItem.show();

  function renderStatus(state) {
    if (!state.signed_in) {
      statusItem.text = "$(github) Sign in to PR Buddy";
      statusItem.tooltip = "PR Buddy needs your GitHub sign-in to watch your PRs";
      statusItem.command = "prBuddy.signIn";
      statusItem.backgroundColor = undefined;
      views?.setBadge(0);
      return;
    }
    statusItem.command = "prBuddy.openDashboard";
    const needsYou = listNeedsYou(state, ui).length;
    const attention = countAttention(state, ui);
    const parts = [`${needsYou} PR${needsYou === 1 ? "" : "s"} need${needsYou === 1 ? "s" : ""} your review`];
    if (attention) parts.push(`${attention} of yours need${attention === 1 ? "s" : ""} you`);
    statusItem.text = state.error ? "$(warning) PR Buddy" : `$(git-pull-request) ${needsYou}${attention ? ` · ${attention}` : ""}`;
    statusItem.tooltip = state.error ? `PR Buddy can't reach GitHub: ${state.error}` : `PR Buddy: ${parts.join(", ")}`;
    statusItem.backgroundColor = needsYou ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    views?.setBadge(needsYou, parts[0]);
  }

  function publishState(state) {
    renderStatus(state);
    views?.postAll({ type: "state", state });
    announceNewEvents(state.events);
  }

  function announceNewEvents(events) {
    const fresh = events.filter(e => !seenEvents.has(e.id)).reverse();
    for (const event of fresh) seenEvents.add(event.id);
    if (!fresh.length) return;
    views?.postAll({ type: "events", events: fresh });
    const settings = settingsStore.loadSettings();
    if (!coordination.checkAlertsHere() || checkQuietHours(settings.quiet_hours)) return;
    if (settings.sound) playSound(settings.sound_name);
    if (!settings.desktop_notifications) return;
    for (const event of fresh.slice(-MAX_ALERTS)) {
      const [icon, label] = EVENT_LABELS[event.type] || ["", event.type];
      const text = `${icon} ${label}: ${event.pr.repo}#${event.pr.number} “${event.pr.title}”. ${event.message}`;
      vscode.window.showInformationMessage(text, "Open PR", "Dashboard").then(choice => {
        if (choice === "Open PR") openWebPage(event.pr.url);
        if (choice === "Dashboard") views.openDashboard();
      });
    }
  }

  // Re-checked on every heartbeat and whenever another window's file changes.
  function updateLeadership() {
    const leading = coordination.checkLeader();
    if (leading === isLeader) return;
    isLeader = leading;
    if (isLeader) poller.start();
    else poller.stop();
  }

  // Windows that don't check GitHub follow the one that does through its state file.
  function watchFile(file, onChange) {
    const listener = (curr, prev) => { if (curr.mtimeMs !== prev.mtimeMs) onChange(); };
    fs.watchFile(file, { interval: FILE_WATCH_MS }, listener);
    context.subscriptions.push({ dispose: () => fs.unwatchFile(file, listener) });
  }

  watchFile(stateFile, () => {
    if (isLeader) return;
    poller.loadState();
    publishState(poller.buildPublicState());
  });
  watchFile(uiFile, () => {
    ui = readJson(uiFile, {});
    views?.postAll({ type: "ui", ui });
    renderStatus(poller.buildPublicState());
  });
  watchFile(refreshFile, () => { if (isLeader) poller.requestRefresh(); });

  // The OS reports other windows' changes right away; the heartbeat timer catches anything it misses.
  let windowsTimer = null;
  function handleWindowsChange() {
    clearTimeout(windowsTimer);
    windowsTimer = setTimeout(() => {
      updateLeadership();
      publishSessions();
    }, 200);
  }
  fs.mkdirSync(coordination.windowsDir, { recursive: true });
  try {
    const watcher = fs.watch(coordination.windowsDir, handleWindowsChange);
    watcher.on("error", () => watcher.close());
    context.subscriptions.push({ dispose: () => watcher.close() });
  } catch { /* the heartbeat still keeps windows in step */ }

  function requestRefresh() {
    if (isLeader) poller.requestRefresh();
    // Only a nudge for the checking window; if two windows write at once, nothing is lost.
    else writeJsonAtomic(refreshFile, { at: Date.now() });
  }

  async function signIn() {
    if (await getToken({ ask: true })) requestRefresh();
  }

  async function handleMessage(message) {
    switch (message.type) {
      case "ready":
        return { state: poller.buildPublicState(), ui, sessions: listAllSessions(), resumable: claude.listResumable() };
      case "getSettings":
        return { settings: settingsStore.loadSettings(), event_types: EVENT_TYPES, sounds: SOUNDS };
      case "saveSettings": {
        let saved;
        try {
          saved = settingsStore.saveSettings(message.update);
        } catch (err) {
          if (err instanceof SettingsError) return { error: err.message };
          throw err;
        }
        if (Object.keys(message.update || {}).some(key => !DISPLAY_ONLY_KEYS.has(key))) requestRefresh();
        publishState(poller.buildPublicState());
        return { settings: saved };
      }
      case "refresh":
        return requestRefresh();
      case "claim": {
        // Only PRs on the dashboard, so this can't comment anywhere else.
        if (typeof message.prId !== "string" || !poller.findPr(message.prId)) return { error: "That PR isn't on your dashboard." };
        const prUrl = poller.findPr(message.prId).url;
        if (!reserveReview(prUrl)) return { status: "elsewhere" };
        let result;
        try {
          result = await poller.claimReview(message.prId, message.force === true);
        } catch (err) {
          result = { error: `GitHub said: ${err.message || err.name}` };
        }
        // Kept on success until startReview opens the terminal; otherwise the page asks first, and asking again reserves again.
        if (result?.status !== "ok") coordination.releaseReservation(prUrl);
        requestRefresh();
        return result;
      }
      case "clearEvents":
        return poller.clearEvents();
      case "startReview":
        if (!reserveReview(String(message.url))) return { ok: false, error: REVIEW_ELSEWHERE };
        try {
          return await claude.startReview(String(message.url), { fresh: message.fresh === true, run: message.run !== false });
        } finally {
          coordination.releaseReservation(String(message.url));
        }
      case "showReview":
        return claude.showReview(String(message.url));
      case "listResumable":
        return claude.listResumable();
      case "previewSound":
        return playSound(String(message.name));
      case "openUrl":
        return openWebPage(String(message.url));
      case "saveUi":
        ui = message.ui && typeof message.ui === "object" ? message.ui : {};
        writeJsonAtomic(uiFile, ui);
        return renderStatus(poller.buildPublicState());
      case "openDashboard":
        return views.openDashboard(message.tab);
      case "signIn":
        return signIn();
      default:
        return undefined;
    }
  }

  views = createViews({ context, handleMessage, getTheme: () => settingsStore.loadSettings().theme });
  renderStatus(poller.buildPublicState());

  context.subscriptions.push(
    statusItem,
    { dispose: () => claude.dispose() },
    vscode.commands.registerCommand("prBuddy.openDashboard", () => views.openDashboard()),
    vscode.commands.registerCommand("prBuddy.checkNow", requestRefresh),
    vscode.commands.registerCommand("prBuddy.signIn", signIn),
    vscode.authentication.onDidChangeSessions(() => requestRefresh()),
    vscode.window.onDidChangeWindowState(state => { if (state.focused) coordination.markFocused(); }),
  );
  if (vscode.window.state.focused) coordination.markFocused();
  coordination.sendHeartbeat();
  updateLeadership();
  // Files from the old shared-file coordination.
  for (const name of ["leader.json", "focus.json", "open-reviews.json"]) fs.rmSync(path.join(dir, name), { force: true });
  // A newer PR Buddy installed while this window runs: point to VS Code's own Restart Extensions, the only restart
  // that loads the new version (once per version).
  let offeredVersion = null;
  function checkForUpdate() {
    const newer = findNewerVersion(context.extensionPath, context.extension.id, context.extension.packageJSON.version);
    if (!newer || newer === offeredVersion) return;
    offeredVersion = newer;
    vscode.window.showInformationMessage(`PR Buddy was updated to ${newer}. Click Restart Extensions in the Extensions view to use it; your editors and terminals stay open.`, "Show me")
      .then(choice => { if (choice === "Show me") vscode.commands.executeCommand("workbench.extensions.search", "@restartrequired"); });
  }

  const heartbeatTimer = setInterval(() => {
    coordination.sendHeartbeat();
    updateLeadership();
    checkForUpdate();
  }, HEARTBEAT_MS);
  context.subscriptions.push({
    dispose: () => {
      clearInterval(heartbeatTimer);
      clearTimeout(windowsTimer);
      poller.stop();
      coordination.releaseWindow();
    },
  });
}

function deactivate() {}

module.exports = { activate, deactivate };
