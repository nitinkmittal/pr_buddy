// PR Buddy desk bot: a frameless, transparent, always-on-top window showing the bot from the Docker server.
const { app, BrowserWindow, WebContentsView, ipcMain, Menu, Notification, net, screen, session, shell } = require("electron");
const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { checkSameOrigin, checkWebUrl, getGithubPageKey, parseUrl, resolveGithubHosts } = require("./urls");
const { createBrowserTabs } = require("./browser-tabs");
const {
  buildClaudeArgs, buildPtyEnv, buildRepoUrl, buildReviewScript, buildShellCommand, checkPullHost, checkRemoteMatches, parsePullUrl,
  resolveReviewSettings, selectCloneDir,
} = require("./review");
const { createReviewPanel } = require("./review-panel");
const { createSessionStore } = require("./review-sessions");

const SERVER = process.env.PR_BUDDY_URL || "http://localhost:8787";
const SERVER_ORIGIN = new URL(SERVER).origin;
// "review" and "reviewed" are older names the dashboard still maps to "others".
const DASHBOARD_TABS = new Set(["others", "review", "reviewed", "mine", "activity"]);
const SIZES = { icon: [112, 124], peek: [400, 124] };
const RETRY_MS = 5000;
// Names the dashboard may ask for; anything else falls back to Tink (never build a path from raw input).
const SYSTEM_SOUNDS = new Set(["Basso", "Blow", "Bottle", "Frog", "Funk", "Glass", "Hero", "Morse", "Ping", "Pop", "Purr", "Sosumi", "Submarine", "Tink"]);
const DEFAULT_SOUND = "Tink";
const DASHBOARD_SIZE = { width: 1500, height: 950 };
const REPO_ROOT = path.join(__dirname, "..");
const STOP_TIMEOUT_MS = 20000;
const REVIEW_SCRIPT_DIR = path.join(REPO_ROOT, "tmp", "reviews");
const BOT_SYNC_DELAY_MS = 150;
// Safety net in case macOS changes window state without telling us.
const BOT_CHECK_INTERVAL_MS = 5000;
const SETTINGS_TIMEOUT_MS = 5000;

let win = null;
// The main window (tab strip in its title bar) and the dashboard page, its first tab.
let dashboard = null;
let dashboardPage = null;
let level = "icon";
let side = "left"; // which side of the bot the update bubble opens on
let drag = null;
let botSyncTimer = null;
let stopping = false;
let quitting = false;
// Folders a review is cloning into right now, so two clicks never pick the same one.
const pendingClones = new Set();
const reviewPanel = createReviewPanel({ onChange: sendPanelStatus, onOpenLink: url => openLink(url), onNewTerminal: () => openTerminal() });
let terminalCount = 0;
const sessionStore = createSessionStore(
  path.join(app.getPath("userData"), "review-sessions.json"),
  process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
);

const getPositionFile = () => path.join(app.getPath("userData"), "position.json");
const getPrefsFile = () => path.join(app.getPath("userData"), "prefs.json");
let githubHosts = resolveGithubHosts();
const browserTabs = createBrowserTabs({
  getHosts: () => githubHosts,
  openExternal: url => openExternalSafely(url),
  getPanelHeight: () => reviewPanel.getStatus().height,
  raisePanel: () => reviewPanel.raise(),
});

function readPrefs() {
  try {
    return { githubInApp: true, ...JSON.parse(fs.readFileSync(getPrefsFile(), "utf8")) };
  } catch {
    return { githubInApp: true };
  }
}

function savePrefs(changes) {
  fs.writeFileSync(getPrefsFile(), JSON.stringify({ ...readPrefs(), ...changes }));
}

// GitHub pages open in PR Buddy's own tabs (unless turned off in the View menu); other links in the browser.
function openLink(url) {
  if (readPrefs().githubInApp && getGithubPageKey(url, githubHosts)) {
    if (!dashboard) createMainWindow(SERVER);
    browserTabs.openPage(url);
    bringMainWindowForward();
    return;
  }
  openExternalSafely(url);
}

// The Enterprise host (if any) comes from Settings.
async function refreshGithubHosts() {
  try {
    const resp = await net.fetch(`${SERVER}/api/settings`, { signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS) });
    githubHosts = resolveGithubHosts((await resp.json()).settings?.github_graphql_url);
  } catch { /* keep the last known hosts */ }
}

function checkServerUrl(url) {
  return checkSameOrigin(url, SERVER_ORIGIN);
}

function openExternalSafely(url) {
  if (checkWebUrl(url)) shell.openExternal(parseUrl(url).href);
}

// Keep a window on PR Buddy pages; any other link opens in a GitHub tab or the browser instead.
function lockToServer(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    openLink(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (checkServerUrl(url)) return;
    event.preventDefault();
    openLink(url);
  });
}

function restoreIconPosition([width, height]) {
  const area = screen.getPrimaryDisplay().workArea;
  try {
    const saved = JSON.parse(fs.readFileSync(getPositionFile(), "utf8"));
    const onScreen = screen.getAllDisplays().some(d => {
      const a = d.workArea;
      return saved.x >= a.x - width / 2 && saved.x <= a.x + a.width - width / 2 && saved.y >= a.y && saved.y <= a.y + a.height - height / 2;
    });
    if (onScreen) return saved;
  } catch { /* first run */ }
  return { x: area.x + area.width - width - 24, y: area.y + 24 };
}

function saveIconPosition() {
  if (level !== "icon") return;
  const { x, y } = win.getBounds();
  fs.writeFileSync(getPositionFile(), JSON.stringify({ x, y }));
}

function resizeWindow(newLevel) {
  const size = SIZES[newLevel];
  if (!size) return;
  const [width, height] = size;
  const bounds = win.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  if (level === "icon" && newLevel !== "icon") {
    // Grow towards the screen centre, keeping the bot where the user put it.
    side = bounds.x + bounds.width / 2 > area.x + area.width / 2 ? "left" : "right";
  }
  let x = side === "left" ? bounds.x + bounds.width - width : bounds.x;
  let y = bounds.y;
  x = Math.min(Math.max(x, area.x), area.x + area.width - width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - height);
  level = newLevel;
  win.setBounds({ x, y, width, height });
  win.webContents.send("buddy-side", side);
  if (newLevel === "icon") saveIconPosition();
}

function loadBuddy() {
  win.loadURL(`${SERVER}/?desk=1`).catch(() => {});
}

function showOffline() {
  // Server not up yet: show a sleeping bot and retry.
  const html = `<body style="margin:0;background:transparent;display:grid;place-items:center;height:100vh;font:56px -apple-system">
    <span title="Waiting for PR Buddy at ${SERVER}" style="filter:grayscale(1);opacity:.7">🤖</span></body>`;
  level = "icon";
  win.setSize(...SIZES.icon);
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  setTimeout(loadBuddy, RETRY_MS);
}

function createMainWindow(url) {
  dashboard = new BrowserWindow({
    ...DASHBOARD_SIZE, minWidth: 720, minHeight: 480, title: "PR Buddy", show: false,
    // The tab strip takes the title bar's place, beside the traffic lights.
    titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 13 },
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, "tabs", "preload.js") },
  });
  const view = new WebContentsView({
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, "dashboard-preload.js") },
  });
  dashboardPage = view.webContents;
  lockToServer(dashboardPage);
  browserTabs.attach(dashboard, view);
  reviewPanel.attach(dashboard, { page: dashboardPage, focusPage: () => browserTabs.focusActive() });
  // Closing hides instead while reviews run, so their terminals survive (but never blocks quitting or logout).
  dashboard.on("close", event => {
    if (quitting || !reviewPanel.hasRunningSessions()) return;
    event.preventDefault();
    dashboard.hide();
  });
  dashboard.once("ready-to-show", () => dashboard.show());
  // Events are only a trigger: macOS sends spurious ones, so the bot's visibility is recomputed from real state.
  for (const event of ["show", "hide", "minimize", "restore", "focus", "blur"]) dashboard.on(event, scheduleBotSync);
  dashboard.on("closed", () => { dashboard = null; dashboardPage = null; scheduleBotSync(); });
  dashboardPage.loadURL(url);
}

function bringMainWindowForward() {
  if (dashboard.isMinimized()) dashboard.restore();
  dashboard.show();
  app.focus({ steal: true });
  dashboard.focus();
}

// One window, reused: opening the dashboard again brings it forward on its tab (and the requested dashboard tab).
function openDashboard(requested = SERVER) {
  const url = checkServerUrl(requested) ? requested : SERVER;
  const tab = parseUrl(url).searchParams.get("tab");
  if (!dashboard) createMainWindow(url);
  else if (DASHBOARD_TABS.has(tab)) dashboardPage.executeJavaScript(`window.selectTab && selectTab("${tab}")`).catch(() => {});
  browserTabs.showDashboard();
  bringMainWindowForward();
}

// The bot and the dashboard take turns: the bot hides only while the dashboard is in front and focused.
// Minimizing, closing, clicking into another app or clicking the sidebar bot all bring it back.
function syncBotVisibility() {
  if (!win || win.isDestroyed()) return;
  const dashboardInFront = Boolean(dashboard && dashboard.isVisible() && !dashboard.isMinimized() && dashboard.isFocused());
  if (dashboardInFront && win.isVisible()) {
    win.hide();
  } else if (!dashboardInFront && !win.isVisible()) {
    // showInactive: coming back mustn't steal focus from whatever the user switched to.
    win.showInactive();
    keepBotFloating();
  }
}

function scheduleBotSync() {
  // Focus moves in several steps (blur, then focus elsewhere); settle before deciding.
  clearTimeout(botSyncTimer);
  botSyncTimer = setTimeout(syncBotVisibility, BOT_SYNC_DELAY_MS);
}

function keepBotFloating() {
  win.setAlwaysOnTop(true, "floating");
  // skipTransformProcessType: the default briefly hides every window (and is what made the bot vanish).
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
}

function minimizeDashboard() {
  if (dashboard && !dashboard.isMinimized()) dashboard.minimize();
}

function playSound(name) {
  const file = `/System/Library/Sounds/${SYSTEM_SOUNDS.has(name) ? name : DEFAULT_SOUND}.aiff`;
  if (fs.existsSync(file)) execFile("afplay", [file], () => {});
}

function showNotification({ title, body, url }) {
  if (!Notification.isSupported()) return;
  const note = new Notification({ title: String(title || "PR Buddy"), body: String(body || ""), silent: true });
  if (url) note.on("click", () => openLink(url));
  note.show();
}

async function getReviewSettings() {
  let saved = {};
  try {
    const resp = await net.fetch(`${SERVER}/api/settings`, { signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS) });
    saved = (await resp.json()).settings || {};
  } catch { /* defaults */ }
  if (saved.github_graphql_url !== undefined) githubHosts = resolveGithubHosts(saved.github_graphql_url);
  return { ...resolveReviewSettings(saved.claude_review, os.homedir()), graphqlUrl: saved.github_graphql_url };
}

function getOriginRemote(dir) {
  return new Promise(resolve => {
    execFile("git", ["-C", dir, "remote", "get-url", "origin"], (err, stdout) => resolve(err ? "" : stdout));
  });
}

// The PR's clone anywhere directly under the projects folder (matched by origin, so renamed folders count).
// No clone: { cloneDir } says where to clone it, still under the projects folder.
async function resolveReviewFolder(pr, reposDir) {
  let names = [];
  try {
    names = fs.readdirSync(reposDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith(".") && fs.existsSync(path.join(reposDir, e.name, ".git")))
      .map(e => e.name);
  } catch { /* projects folder missing: the clone creates it */ }
  // The folder named after the repo wins if several clones match.
  names.sort((a, b) => (b === pr.repo) - (a === pr.repo));
  const remotes = await Promise.all(names.map(name => getOriginRemote(path.join(reposDir, name))));
  const match = names.find((name, i) => checkRemoteMatches(remotes[i], pr));
  if (match) return { cwd: path.join(reposDir, match), cloneDir: null };
  fs.mkdirSync(reposDir, { recursive: true });
  return { cwd: reposDir, cloneDir: selectCloneDir(pr, reposDir, dir => pendingClones.has(dir) || fs.existsSync(dir)) };
}

function sendPanelStatus(status) {
  if (dashboardPage && !dashboardPage.isDestroyed()) dashboardPage.send("review-panel", status);
  browserTabs.layout();
}

function resolveLoginShell() {
  const shell = process.env.SHELL;
  return shell && path.isAbsolute(shell) && fs.existsSync(shell) ? shell : "/bin/zsh";
}

function openReviewInTerminalApp({ pr, claudeArgs, cwd, clone, terminalApp }) {
  fs.mkdirSync(REVIEW_SCRIPT_DIR, { recursive: true });
  // The script deletes itself once the terminal has started it.
  const script = path.join(REVIEW_SCRIPT_DIR, `review-${pr.repo}-${pr.number}-${Date.now()}.command`);
  fs.writeFileSync(script, buildReviewScript({ pr, claudeArgs, cwd, clone }), { mode: 0o700 });
  return new Promise(resolve => {
    execFile("open", ["-a", terminalApp, script], err => {
      if (!err) return resolve({ ok: true, mode: "terminal", folder: clone?.dir || cwd, terminalApp });
      fs.rmSync(script, { force: true });
      resolve({ ok: false, error: `Couldn't open ${terminalApp}. Check the terminal app in Settings.` });
    });
  });
}

// Starts an interactive Claude session running the review skill on this PR, in the panel or a terminal app.
// The PR's earlier session is resumed (same folder, same conversation) unless a fresh one is asked for.
async function startClaudeReview(url, options) {
  try {
    return await runClaudeReview(url, options);
  } catch (err) {
    return { ok: false, error: `Couldn't start the review: ${err.message}` };
  }
}

async function runClaudeReview(url, { fresh = false, run = true } = {}) {
  const pr = parsePullUrl(url);
  if (!pr) return { ok: false, error: "Not a pull request link." };
  const review = await getReviewSettings();
  if (!checkPullHost(pr, review.graphqlUrl)) return { ok: false, error: `PRs from ${pr.host} aren't allowed. Check the GitHub endpoint in Settings.` };
  const saved = fresh ? null : sessionStore.getSession(pr.url);
  let cwd = saved?.cwd;
  let clone = null;
  if (!saved) {
    const found = await resolveReviewFolder(pr, review.reposDir);
    cwd = found.cwd;
    clone = found.cloneDir ? { repoUrl: buildRepoUrl(pr), dir: found.cloneDir } : null;
  }
  const sessionId = saved?.sessionId || crypto.randomUUID();
  const folder = clone?.dir || cwd;
  const claudeArgs = buildClaudeArgs(pr, review, { sessionId, resume: Boolean(saved), run });
  const details = { folder, resumed: Boolean(saved), cloning: Boolean(clone), opened: !run };
  const remember = () => { if (!saved) sessionStore.saveSession(pr.url, sessionId, folder); };
  // The folder exists once the clone finishes; until then nobody else may pick it.
  if (clone) {
    pendingClones.add(clone.dir);
    setTimeout(() => pendingClones.delete(clone.dir), 10 * 60 * 1000);
  }

  if (review.openIn === "terminal") {
    const result = await openReviewInTerminalApp({ pr, claudeArgs, cwd, clone, terminalApp: review.terminalApp });
    if (result.ok) remember();
    return { ...result, ...details };
  }
  const [file, args] = buildShellCommand(resolveLoginShell(), claudeArgs, clone);
  const { existing } = reviewPanel.startSession({
    key: pr.url, title: `${pr.repo}#${pr.number}`,
    tip: `${pr.owner}/${pr.repo}#${pr.number} in ${folder}${saved ? " (resumed)" : ""}\nSession ${sessionId}`,
    file, args, cwd, env: buildPtyEnv(process.env),
  });
  // A tab already running for this PR keeps its own session.
  if (existing) return { ok: true, mode: "panel", existing, folder };
  remember();
  return { ok: true, mode: "panel", existing, ...details };
}

// A plain shell in the projects folder, as a tab in the panel (VS Code's ⌃⇧`).
async function openTerminal() {
  if (!dashboard) openDashboard();
  const { reposDir } = await getReviewSettings();
  const cwd = fs.existsSync(reposDir) ? reposDir : os.homedir();
  terminalCount += 1;
  reviewPanel.startSession({
    key: `terminal:${terminalCount}`, title: terminalCount > 1 ? `Terminal ${terminalCount}` : "Terminal", kind: "terminal",
    tip: `Your shell in ${cwd}`, file: resolveLoginShell(), args: ["-il"], cwd, env: buildPtyEnv(process.env),
  });
}

// ⌘W closes a GitHub tab; on the dashboard tab it closes the window.
function closeTabOrWindow() {
  const win = BrowserWindow.getFocusedWindow();
  if (win === dashboard && browserTabs.closeActive()) return;
  win?.close();
}

function checkNow() {
  net.request({ method: "POST", url: `${SERVER}/api/refresh`, headers: { "X-PR-Buddy": "1" } }).on("error", () => {}).end();
}

// Quitting from the menu or ⌘Q also stops the Docker server, so nothing keeps polling GitHub in the background.
// Other exits (start.sh restarts, stop.sh) leave the server to those scripts.
function stopServerAndExit() {
  if (stopping) return;
  stopping = true;
  reviewPanel.killAll();
  const finish = () => app.exit(0);
  const timer = setTimeout(finish, STOP_TIMEOUT_MS);
  execFile("docker", ["compose", "stop"], { cwd: REPO_ROOT }, () => { clearTimeout(timer); finish(); });
}

function showMenu() {
  Menu.buildFromTemplate([
    { label: "Open dashboard", click: () => openDashboard() },
    { label: "Check GitHub now", click: checkNow },
    { type: "separator" },
    { label: "Quit PR Buddy", click: stopServerAndExit },
  ]).popup({ window: win });
}

function handleMessage(event, message) {
  // Only the bot's own page, loaded from the PR Buddy server, may drive the app.
  if (event.sender !== win?.webContents || !checkServerUrl(event.senderFrame?.url)) return undefined;
  switch (message?.type) {
    case "level": return resizeWindow(message.level);
    case "open": return openDashboard(message.url);
    case "sound": return playSound(message.sound);
    case "notify": return showNotification(message);
    case "drag-start":
      drag = { bounds: win.getBounds(), cursor: screen.getCursorScreenPoint() };
      return undefined;
    case "drag-move": {
      if (!drag) return undefined;
      const now = screen.getCursorScreenPoint();
      win.setPosition(drag.bounds.x + now.x - drag.cursor.x, drag.bounds.y + now.y - drag.cursor.y);
      return undefined;
    }
    case "drag-end":
      drag = null;
      return saveIconPosition();
    case "solid":
      // Transparent areas pass clicks and scrolling through to the app underneath.
      return win.setIgnoreMouseEvents(!message.value, { forward: true });
    default:
      return undefined;
  }
}

function createWindow() {
  const [width, height] = SIZES.icon;
  win = new BrowserWindow({
    ...restoreIconPosition(SIZES.icon),
    width,
    height,
    // A panel floats over full-screen apps and every Space even though PR Buddy has a Dock icon.
    type: "panel",
    // The bot never needs the keyboard, so it shouldn't take keyboard focus from the app you're in.
    focusable: false,
    frame: false,
    transparent: true,
    // Without these macOS paints a white, rounded window behind the transparent page.
    backgroundColor: "#00000000",
    roundedCorners: false,
    hasShadow: false,
    resizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: "PR Buddy",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  win.setIgnoreMouseEvents(true, { forward: true });
  keepBotFloating();
  setInterval(syncBotVisibility, BOT_CHECK_INTERVAL_MS);
  lockToServer(win.webContents);
  // -3 is an aborted navigation (e.g. a reload), not the server being down.
  win.webContents.on("did-fail-load", (_e, code, _desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && !url.startsWith("data:")) showOffline();
  });
  win.webContents.on("did-finish-load", () => {
    // A freshly loaded page always starts as the icon, so the window must match.
    if (level !== "icon") resizeWindow("icon");
    win.webContents.send("buddy-side", side);
    win.setIgnoreMouseEvents(true, { forward: true });
  });
  win.webContents.on("context-menu", showMenu);
  loadBuddy();
  if (process.argv.includes("--show-dashboard")) openDashboard();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setName("PR Buddy");
  ipcMain.on("buddy", handleMessage);
  // Only the dashboard window's own page may ask for these.
  const checkDashboardSender = event => Boolean(dashboardPage) && event.sender === dashboardPage && checkServerUrl(event.senderFrame?.url);
  ipcMain.on("dashboard", (event, message) => {
    if (!checkDashboardSender(event)) return;
    if (message?.type === "show-bot") minimizeDashboard();
    if (message?.type === "preview-sound") playSound(message.sound);
  });
  ipcMain.handle("claude-review", (event, url, options) =>
    (checkDashboardSender(event)
      ? startClaudeReview(String(url), { fresh: options?.fresh === true, run: options?.run !== false })
      : { ok: false, error: "Not allowed." }));
  ipcMain.handle("claude-review-sessions", event => (checkDashboardSender(event) ? sessionStore.listResumable() : []));
  ipcMain.on("review-panel", event => { if (checkDashboardSender(event)) reviewPanel.toggle(); });
  ipcMain.on("review-panel-show", (event, url) => {
    const pr = checkDashboardSender(event) && parsePullUrl(String(url));
    if (pr) reviewPanel.showSession(pr.url);
  });
  app.whenReady().then(() => {
    // ⌘Q quits everything (server included); Edit gives copy/paste in the search box.
    app.setAboutPanelOptions({ applicationName: "PR Buddy", applicationVersion: require("./package.json").version, version: "" });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: "PR Buddy", submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Open Dashboard", accelerator: "CmdOrCtrl+0", click: () => openDashboard() },
        { label: "Check GitHub Now", accelerator: "CmdOrCtrl+Shift+R", click: checkNow },
        { type: "separator" },
        { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
        { type: "separator" },
        { label: "Quit PR Buddy", accelerator: "CmdOrCtrl+Q", click: stopServerAndExit },
      ] },
      { label: "File", submenu: [{ label: "Close Tab", accelerator: "CmdOrCtrl+W", click: closeTabOrWindow }] },
      { role: "editMenu" },
      { label: "View", submenu: [
        { label: "Show or Minimize Terminal Panel", accelerator: "Ctrl+`", click: () => reviewPanel.toggle() },
        { label: "New Terminal", accelerator: "Ctrl+Shift+`", click: () => openTerminal() },
        { type: "separator" },
        { label: "Reload Page", accelerator: "CmdOrCtrl+R", click: () => browserTabs.navigate("reload") },
        { label: "Back", accelerator: "CmdOrCtrl+[", click: () => browserTabs.navigate("back") },
        { label: "Forward", accelerator: "CmdOrCtrl+]", click: () => browserTabs.navigate("forward") },
        { label: "Open Page in Browser", accelerator: "CmdOrCtrl+Shift+O", click: () => browserTabs.navigate("browser") },
        { type: "separator" },
        { label: "Show Dashboard", accelerator: "CmdOrCtrl+1", click: () => openDashboard() },
        { label: "Next Tab", accelerator: "Ctrl+Tab", click: () => browserTabs.cycle(1) },
        { label: "Previous Tab", accelerator: "Ctrl+Shift+Tab", click: () => browserTabs.cycle(-1) },
        ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => ({ label: `Tab ${n}`, accelerator: `CmdOrCtrl+${n}`, visible: false, click: () => browserTabs.selectIndex(n - 1) })),
        { type: "separator" },
        { label: "Open GitHub Links in PR Buddy", type: "checkbox", checked: readPrefs().githubInApp,
          click: item => savePrefs({ githubInApp: item.checked }) },
        { type: "separator" },
        { role: "togglefullscreen" },
      ] },
      { role: "windowMenu" },
    ]));
    // The pages need no camera, mic, location etc.; only allow notifications.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === "notifications"));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === "notifications");
    app.dock?.setIcon(path.join(__dirname, "icon.png"));
    app.dock?.setMenu(Menu.buildFromTemplate([
      { label: "Open Dashboard", click: () => openDashboard() },
      { label: "Check GitHub Now", click: checkNow },
    ]));
    createWindow();
    refreshGithubHosts();
  });
  // Clicking the Dock icon, or opening PR Buddy again while it runs, brings the dashboard back.
  app.on("activate", () => openDashboard());
  app.on("second-instance", () => openDashboard());
  app.on("before-quit", () => { quitting = true; });
  app.on("window-all-closed", () => app.quit());

}
