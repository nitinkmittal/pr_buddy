// Review panel page: one xterm per Claude session, with a tab strip to switch between them.
const bridge = window.prBuddyPanel;
const tabsEl = document.getElementById("tabs");
const termsEl = document.getElementById("terms");
const terminals = new Map();
let activeId = null;
let mode = "open";
let pendingClose = null;

const THEME = {
  background: "#101216", foreground: "#d7dae0", cursor: "#d7dae0", selectionBackground: "#3a4252",
  black: "#1d2026", red: "#ef6b73", green: "#5fc38a", yellow: "#e5c07b", blue: "#61afef", magenta: "#c678dd", cyan: "#56b6c2", white: "#d7dae0",
  brightBlack: "#5c6370", brightRed: "#ff8087", brightGreen: "#7fd9a2", brightYellow: "#f0d197", brightBlue: "#82c3ff", brightMagenta: "#d896ec", brightCyan: "#76cfd9", brightWhite: "#ffffff",
};

// Keys VS Code's terminal (with Claude's /terminal-setup) sends differently from a bare xterm.
const KEY_SEQUENCES = [
  [e => e.key === "Enter" && e.shiftKey && !e.metaKey && !e.ctrlKey, "\x1b\r"], // new line in Claude's prompt
  [e => e.key === "Tab" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey, "\x1b[Z"], // cycle permission modes
  [e => e.metaKey && e.key === "ArrowLeft", "\x01"], // start of line
  [e => e.metaKey && e.key === "ArrowRight", "\x05"], // end of line
  [e => e.metaKey && e.key === "Backspace", "\x15"], // delete to start of line
  [e => e.altKey && !e.metaKey && e.key === "ArrowLeft", "\x1bb"], // word left
  [e => e.altKey && !e.metaKey && e.key === "ArrowRight", "\x1bf"], // word right
];

function handleKey(id, e) {
  const match = KEY_SEQUENCES.find(([test]) => test(e));
  if (!match) return true;
  // Swallow keyup/keypress too, and keep the browser from moving focus on Shift+Tab.
  e.preventDefault();
  if (e.type === "keydown") bridge.input(id, match[1]);
  return false;
}

function fitTerminal(id) {
  const entry = terminals.get(id);
  if (!entry || entry.el.hidden) return;
  entry.fit.fit();
  bridge.resize(id, entry.term.cols, entry.term.rows);
}

function selectSession(id) {
  if (!terminals.has(id)) return;
  activeId = id;
  for (const [otherId, entry] of terminals) {
    const active = otherId === id;
    entry.el.hidden = !active;
    entry.tab.setAttribute("aria-selected", String(active));
  }
  fitTerminal(id);
  terminals.get(id).term.focus();
}

// window.confirm() freezes this view (it has no window of its own to attach to), so ask inline instead.
function closeSession(id) {
  const entry = terminals.get(id);
  if (!entry || entry.finished) {
    bridge.close(id);
    return;
  }
  pendingClose = id;
  selectSession(id);
  document.getElementById("confirm-text").textContent = `Stop the review of ${entry.title}? Claude and its shell will close.`;
  document.getElementById("confirm").hidden = false;
  if (mode !== "open") bridge.open();
  document.getElementById("confirm-no").focus();
}

function answerClose(stop) {
  document.getElementById("confirm").hidden = true;
  if (stop && pendingClose !== null) bridge.close(pendingClose);
  pendingClose = null;
  if (activeId) terminals.get(activeId)?.term.focus();
}

// Minimized, only the tab bar shows; picking a tab brings the panel back.
function applyMode({ mode: next, expanded }) {
  mode = next;
  document.body.classList.toggle("collapsed", mode === "collapsed");
  const hide = document.getElementById("btn-hide");
  hide.textContent = mode === "collapsed" ? "▴ Show" : "▾ Minimize";
  hide.title = mode === "collapsed" ? "Show the reviews (⌃`)" : "Minimize to this bar. Reviews keep running. (⌃`)";
  const expand = document.getElementById("btn-expand");
  expand.textContent = expanded && mode === "open" ? "⤓ Shorter" : "⤒ Taller";
  if (mode === "open" && activeId) requestAnimationFrame(() => fitTerminal(activeId));
}

function createSession({ id, title, tip, running }) {
  if (terminals.has(id)) return;
  const el = document.createElement("div");
  el.className = "term";
  el.hidden = true;
  termsEl.append(el);

  const tab = document.createElement("button");
  tab.className = "tab";
  tab.setAttribute("role", "tab");
  tab.title = tip || title;
  const dot = document.createElement("span");
  dot.className = "dot";
  const label = document.createElement("span");
  label.textContent = title;
  const close = document.createElement("span");
  close.className = "x";
  close.textContent = "✕";
  close.title = "Close this review";
  close.setAttribute("role", "button");
  tab.append(dot, label, close);
  tab.addEventListener("click", e => {
    if (e.target === close) return closeSession(id);
    selectSession(id);
    if (mode !== "open") bridge.open();
    return undefined;
  });
  tabsEl.append(tab);

  const term = new window.Terminal({
    theme: THEME, fontFamily: '"SF Mono", Menlo, Monaco, monospace', fontSize: 12.5, cursorBlink: true,
    scrollback: 10000, allowProposedApi: false, macOptionClickForcesSelection: true,
    // Claude's clickable links (OSC 8); the default handler asks with confirm(), which freezes the panel.
    linkHandler: { activate: (_event, uri) => window.open(uri), allowNonHttpProtocols: false },
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el);
  term.onData(data => bridge.input(id, data));
  term.attachCustomKeyEventHandler(e => handleKey(id, e));
  terminals.set(id, { el, tab, term, fit, title, tip: tip || title, finished: !running });
  if (!running) tab.classList.add("finished");
  updateTabTip(id);
}

function updateTabTip(id) {
  const entry = terminals.get(id);
  entry.tab.title = `${entry.tip}\n${entry.finished ? "Finished" : "Running"}`;
}

bridge.onSession(createSession);
bridge.onMode(applyMode);
bridge.onData((id, data) => terminals.get(id)?.term.write(data));
bridge.onSelect(selectSession);
bridge.onExit((id, code) => {
  const entry = terminals.get(id);
  if (!entry) return;
  entry.finished = true;
  entry.tab.classList.add("finished");
  updateTabTip(id);
  if (pendingClose === id) answerClose(true);
  entry.term.write(`\r\n\x1b[90m[Session ended${code ? ` with code ${code}` : ""}. Close the tab when you're done.]\x1b[0m\r\n`);
});
bridge.onClosed(id => {
  const entry = terminals.get(id);
  if (!entry) return;
  entry.term.dispose();
  entry.el.remove();
  entry.tab.remove();
  terminals.delete(id);
  if (pendingClose === id) answerClose(false);
  if (activeId === id) {
    const next = [...terminals.keys()].pop();
    if (next) selectSession(next);
  }
});

document.getElementById("btn-hide").addEventListener("click", () => (mode === "open" ? bridge.hide() : bridge.open()));
document.getElementById("confirm-yes").addEventListener("click", () => answerClose(true));
document.getElementById("confirm-no").addEventListener("click", () => answerClose(false));
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && pendingClose !== null) answerClose(false);
});
document.getElementById("btn-expand").addEventListener("click", () => bridge.expand());
new ResizeObserver(() => { if (activeId) fitTerminal(activeId); }).observe(termsEl);
bridge.ready();
