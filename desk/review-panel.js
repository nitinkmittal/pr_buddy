// The review panel: Claude sessions in real terminals (node-pty), shown in a view docked at the bottom of the dashboard.
const { WebContentsView, ipcMain } = require("electron");
const path = require("node:path");
const pty = require("node-pty");

const PANEL_SHARE = 0.45;
const EXPANDED_SHARE = 0.85;
const MIN_PANEL_PX = 240;
const MIN_PAGE_PX = 120;
// Replayed when the panel page (re)loads; Claude redraws on resize, so the tail is enough.
const MAX_BUFFER_CHARS = 2_000_000;

function createReviewPanel({ onChange }) {
  const sessions = new Map();
  let host = null;
  let view = null;
  let ready = false;
  let open = false;
  let expanded = false;
  let nextId = 1;

  const sendToView = (channel, ...args) => { if (ready && view) view.webContents.send(channel, ...args); };

  function getPanelHeight() {
    const { height } = host.getContentBounds();
    const wanted = Math.round(height * (expanded ? EXPANDED_SHARE : PANEL_SHARE));
    return Math.max(Math.min(MIN_PANEL_PX, height - MIN_PAGE_PX), Math.min(wanted, height - MIN_PAGE_PX));
  }

  function getStatus() {
    return { open, height: open && host ? getPanelHeight() : 0, count: sessions.size };
  }

  function updateLayout() {
    if (!host || host.isDestroyed()) return;
    if (view) {
      view.setVisible(open);
      if (open) {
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
    view.setBackgroundColor("#101216");
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    view.webContents.on("will-navigate", event => event.preventDefault());
    // A reload starts with empty terminals; the panel asks for a replay once it's listening.
    view.webContents.on("did-start-loading", () => { ready = false; });
    view.webContents.loadFile(path.join(__dirname, "panel", "index.html"));
    host.contentView.addChildView(view);
  }

  function attach(win) {
    host = win;
    view = null;
    ready = false;
    for (const event of ["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) win.on(event, updateLayout);
    win.webContents.on("did-finish-load", () => onChange(getStatus()));
    // The view's renderer outlives the window unless closed explicitly.
    win.on("closed", () => { view?.webContents.close(); host = null; view = null; ready = false; });
  }

  function show(focus = true) {
    if (!host) return;
    if (!view) createView();
    open = true;
    updateLayout();
    if (focus) view.webContents.focus();
  }

  function hide() {
    open = false;
    updateLayout();
    host?.webContents.focus();
  }

  function toggle() {
    if (open) hide();
    else if (sessions.size) show();
  }

  function describeSession(id, session) {
    return { id, title: session.title, tip: session.tip, running: session.running };
  }

  function replayAll() {
    ready = true;
    for (const [id, session] of sessions) {
      sendToView("panel:session", describeSession(id, session));
      if (session.buffer) sendToView("panel:data", id, session.buffer);
    }
    const active = [...sessions.keys()].pop();
    if (active) sendToView("panel:select", active);
  }

  // One session per PR: asking again just brings its tab forward.
  function startSession({ key, title, tip, file, args, cwd, env }) {
    for (const [id, session] of sessions) {
      if (session.key === key && session.running) {
        show();
        sendToView("panel:select", id);
        return { existing: true };
      }
    }
    const id = nextId++;
    const proc = pty.spawn(file, args, { name: "xterm-256color", cols: 120, rows: 30, cwd, env });
    const session = { key, title, tip, proc, running: true, buffer: "" };
    sessions.set(id, session);
    proc.onData(data => {
      session.buffer = (session.buffer + data).slice(-MAX_BUFFER_CHARS);
      sendToView("panel:data", id, data);
    });
    proc.onExit(({ exitCode }) => {
      session.running = false;
      sendToView("panel:exit", id, exitCode);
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
    if (!sessions.size) hide();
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
      case "hide": return hide();
      case "expand":
        expanded = !expanded;
        return updateLayout();
      default: return undefined;
    }
  });

  const hasRunningSessions = () => [...sessions.values()].some(session => session.running);
  return { attach, startSession, toggle, getStatus, killAll, hasRunningSessions };
}

module.exports = { createReviewPanel };
