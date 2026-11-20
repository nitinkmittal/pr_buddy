// The review panel: Claude sessions in real terminals (node-pty), shown in a view docked at the bottom of the dashboard.
const { WebContentsView, ipcMain } = require("electron");
const path = require("node:path");
const pty = require("node-pty");

const PANEL_SHARE = 0.45;
const EXPANDED_SHARE = 0.85;
const MIN_PANEL_PX = 240;
const MIN_PAGE_PX = 120;
// Hidden, the panel shrinks to its header so terminals stay one click away.
const BAR_PX = 36;
// Replayed when the panel page (re)loads; Claude redraws on resize, so the tail is enough.
const MAX_BUFFER_CHARS = 2_000_000;

function createReviewPanel({ onChange, onOpenLink, onNewTerminal }) {
  const sessions = new Map();
  let host = null;
  let focusPage = () => {};
  let view = null;
  let ready = false;
  // "hidden" (no reviews), "collapsed" (tab bar only) or "open".
  let mode = "hidden";
  let expanded = false;
  // Height picked by dragging the top edge; null = the default share of the window.
  let chosenHeight = null;
  let drag = null;
  let nextId = 1;

  const sendToView = (channel, ...args) => { if (ready && view) view.webContents.send(channel, ...args); };

  function getPanelHeight() {
    if (mode === "collapsed") return BAR_PX;
    const { height } = host.getContentBounds();
    const wanted = expanded ? Math.round(height * EXPANDED_SHARE) : (chosenHeight ?? Math.round(height * PANEL_SHARE));
    const lowest = chosenHeight !== null && !expanded ? MIN_PANEL_PX / 2 : MIN_PANEL_PX;
    return Math.max(Math.min(lowest, height - MIN_PAGE_PX), Math.min(wanted, height - MIN_PAGE_PX));
  }

  function getStatus() {
    const list = [...sessions.values()].map(session => ({ key: session.key, running: session.running }));
    return {
      open: mode === "open", collapsed: mode === "collapsed", expanded,
      height: mode !== "hidden" && host ? getPanelHeight() : 0,
      count: sessions.size, running: list.filter(session => session.running).length, sessions: list,
    };
  }

  function updateLayout() {
    if (!host || host.isDestroyed()) return;
    if (view) {
      view.setVisible(mode !== "hidden");
      sendToView("panel:mode", { mode, expanded });
      if (mode !== "hidden") {
        const { width, height } = host.getContentBounds();
        const panelHeight = getPanelHeight();
        view.setBounds({ x: 0, y: height - panelHeight, width, height: panelHeight });
      }
    }
    onChange(getStatus());
  }

  function createView() {
    view = new WebContentsView({
      webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, "panel", "preload.js") },
    });
    view.setBackgroundColor("#181818");
    view.webContents.setWindowOpenHandler(({ url }) => {
      onOpenLink?.(url);
      return { action: "deny" };
    });
    view.webContents.on("will-navigate", event => event.preventDefault());
    // A reload starts with empty terminals; the panel asks for a replay once it's listening.
    view.webContents.on("did-start-loading", () => { ready = false; });
    view.webContents.loadFile(path.join(__dirname, "panel", "index.html"));
    host.contentView.addChildView(view);
  }

  // page: the dashboard, told the panel's height so it can pad itself; focusPage: where focus goes when the panel hides.
  function attach(win, { page, focusPage: focus }) {
    host = win;
    view = null;
    ready = false;
    focusPage = focus;
    for (const event of ["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) win.on(event, updateLayout);
    page.on("did-finish-load", () => onChange(getStatus()));
    // The view's renderer outlives the window unless closed explicitly.
    win.on("closed", () => { view?.webContents.close(); host = null; view = null; ready = false; });
  }

  function show(focus = true) {
    if (!host || !sessions.size) return;
    if (!view) createView();
    mode = "open";
    updateLayout();
    if (focus) view.webContents.focus();
  }

  function collapse() {
    if (!host) return;
    mode = sessions.size ? "collapsed" : "hidden";
    updateLayout();
    focusPage();
  }

  // New pages are added on top; keep the panel above them.
  function raise() {
    if (host && view) host.contentView.addChildView(view);
  }

  // Like VS Code's ⌃`: with nothing open yet, it opens a terminal.
  function toggle() {
    if (!sessions.size) onNewTerminal?.();
    else if (mode === "open") collapse();
    else show();
  }

  // Opens the panel on this PR's tab (its running session if there is one).
  function showSession(key) {
    const matches = [...sessions].filter(([, session]) => session.key === key);
    const [id] = matches.find(([, session]) => session.running) || matches.pop() || [];
    if (id === undefined) return false;
    show();
    sendToView("panel:select", id);
    return true;
  }

  function describeSession(id, session) {
    return { id, title: session.title, tip: session.tip, running: session.running, kind: session.kind };
  }

  function replayAll() {
    ready = true;
    for (const [id, session] of sessions) {
      sendToView("panel:session", describeSession(id, session));
      if (session.buffer) sendToView("panel:data", id, session.buffer);
    }
    const active = [...sessions.keys()].pop();
    if (active) sendToView("panel:select", active);
    sendToView("panel:mode", { mode, expanded });
  }

  // One session per PR: asking again just brings its tab forward.
  function startSession({ key, title, tip, file, args, cwd, env, kind = "review" }) {
    for (const [id, session] of sessions) {
      if (session.key === key && session.running) {
        show();
        sendToView("panel:select", id);
        return { existing: true };
      }
    }
    const id = nextId++;
    const proc = pty.spawn(file, args, { name: "xterm-256color", cols: 120, rows: 30, cwd, env });
    const session = { key, title, tip, proc, running: true, buffer: "", kind };
    sessions.set(id, session);
    proc.onData(data => {
      session.buffer = (session.buffer + data).slice(-MAX_BUFFER_CHARS);
      sendToView("panel:data", id, data);
    });
    // Like VS Code: when the shell exits (e.g. you type exit), its tab closes.
    proc.onExit(() => {
      session.running = false;
      closeSession(id);
    });
    show();
    sendToView("panel:session", describeSession(id, session));
    sendToView("panel:select", id);
    onChange(getStatus());
    return { existing: false };
  }

  function closeSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    if (session.running) session.proc.kill();
    sessions.delete(id);
    sendToView("panel:closed", id);
    if (!sessions.size) collapse();
    else onChange(getStatus());
  }

  function killAll() {
    for (const session of sessions.values()) if (session.running) session.proc.kill();
  }

  ipcMain.on("panel", (event, message) => {
    if (!view || event.sender !== view.webContents) return;
    const session = sessions.get(message?.id);
    switch (message?.type) {
      case "ready": return replayAll();
      case "input": if (session?.running) session.proc.write(String(message.data)); return undefined;
      case "resize":
        if (session?.running && Number.isInteger(message.cols) && Number.isInteger(message.rows) && message.cols > 1 && message.rows > 1) {
          session.proc.resize(Math.min(message.cols, 1000), Math.min(message.rows, 500));
        }
        return undefined;
      case "close": return closeSession(message.id);
      case "hide": return collapse();
      case "open": return show(false);
      case "new-terminal": return onNewTerminal?.();
      case "drag-start":
        if (Number.isFinite(message.screenY)) drag = { y: message.screenY, height: getPanelHeight() };
        return undefined;
      case "drag":
        if (!drag || !Number.isFinite(message.screenY)) return undefined;
        chosenHeight = Math.max(MIN_PANEL_PX / 2, drag.height + drag.y - message.screenY);
        expanded = false;
        mode = "open";
        return updateLayout();
      case "expand":
        expanded = !expanded;
        mode = "open";
        return updateLayout();
      default: return undefined;
    }
  });

  const hasRunningSessions = () => [...sessions.values()].some(session => session.running);
  return { attach, raise, startSession, showSession, toggle, getStatus, killAll, hasRunningSessions };
}

module.exports = { createReviewPanel };
