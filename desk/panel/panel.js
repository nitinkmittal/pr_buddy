// Terminal panel page, laid out like VS Code's: one xterm per Claude session or shell, a list on the right to switch.
const bridge = window.prBuddyPanel;
const tabsEl = document.getElementById("tabs");
const termsEl = document.getElementById("terms");
const terminals = new Map();
let activeId = null;
let mode = "open";
let pendingClose = null;

const THEME = {
  background: "#181818", foreground: "#d7dae0", cursor: "#d7dae0", selectionBackground: "#3a4252",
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
  updateSummary();
  fitTerminal(id);
  terminals.get(id).term.focus();
}

// Header text: the active terminal's name, plus how many are running when the list is hidden.
function updateSummary() {
  const entries = [...terminals.values()];
  const running = entries.filter(entry => !entry.finished).length;
  document.body.classList.toggle("single", entries.length < 2);
  const active = terminals.get(activeId);
  const parts = [];
  if (active) parts.push(active.title);
  if (entries.length > 1 && mode !== "open") parts.push(`${entries.length} open, ${running} running`);
  document.getElementById("summary").textContent = parts.join(" · ");
  document.getElementById("btn-kill").disabled = !active;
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
  const terminal = entry.kind === "terminal";
  document.getElementById("confirm-text").textContent = terminal
    ? `Kill ${entry.title}? Anything running in it will stop.`
    : `Stop the review of ${entry.title}? Claude and its shell will close.`;
  document.getElementById("confirm-yes").textContent = terminal ? "Kill terminal" : "Stop review";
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

const CHEVRON_UP = "M14.207 9.5 8 3.293 1.793 9.5l.707.707L8 4.707l5.5 5.5.707-.707z";
const CHEVRON_DOWN = "M1.793 6.5 8 12.707 14.207 6.5l-.707-.707L8 11.293l-5.5-5.5-.707.707z";

// Hidden, only the header shows; clicking it (or a terminal) brings the panel back.
function applyMode({ mode: next, expanded }) {
  mode = next;
  document.body.classList.toggle("collapsed", mode === "collapsed");
  // Hidden: ˄ shows the panel again and ✕ has nothing left to hide.
  document.getElementById("btn-hide").hidden = mode === "collapsed";
  const maximized = expanded && mode === "open";
  document.getElementById("expand-path").setAttribute("d", maximized ? CHEVRON_DOWN : CHEVRON_UP);
  document.getElementById("btn-expand").title = mode === "collapsed" ? "Show Panel (⌃`)" : maximized ? "Restore Panel Size" : "Maximize Panel Size";
  updateSummary();
  if (mode === "open" && activeId) requestAnimationFrame(() => fitTerminal(activeId));
}

const ICONS = {
  terminal: '<svg class="kind" viewBox="0 0 16 16"><path d="M1 3.5 1.5 3h13l.5.5v9l-.5.5h-13l-.5-.5v-9zM2 4v8h12V4H2zm1.646 1.354.708-.708L6.707 7l-2.353 2.354-.708-.708L5.293 7 3.646 5.354zM7 9h5v1H7V9z"/></svg>',
  review: '<svg class="kind" viewBox="0 0 100 100"><path fill="#D97757" d="m19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z"/></svg>',
};
const CLOSE_ICON = '<svg viewBox="0 0 16 16"><path d="m8 8.707 3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z"/></svg>';

function createSession({ id, title, tip, running, kind = "review" }) {
  if (terminals.has(id)) return;
  const el = document.createElement("div");
  el.className = "term";
  el.hidden = true;
  termsEl.append(el);

  const tab = document.createElement("button");
  tab.className = "tab";
  tab.setAttribute("role", "tab");
  tab.innerHTML = `${ICONS[kind] || ICONS.terminal}<span class="name"></span><span class="dot"></span>`
    + `<span class="x" role="button" title="${kind === "terminal" ? "Kill terminal" : "Stop this review"}">${CLOSE_ICON}</span>`;
  // Marks keep "#370" in place despite the right-to-left trick that moves the ellipsis to the start.
  tab.querySelector(".name").textContent = `\u200E${title}\u200E`;
  tab.addEventListener("click", e => {
    if (e.target.closest(".x")) return closeSession(id);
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
  terminals.set(id, { el, tab, term, fit, title, kind, tip: tip || title, finished: !running });
  if (!running) tab.classList.add("finished");
  updateTabTip(id);
  updateSummary();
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
  updateSummary();
  if (pendingClose === id) answerClose(true);
  entry.term.write(`\r\n\x1b[90m[${entry.kind === "terminal" ? "Shell exited" : "Session ended"}${code ? ` with code ${code}` : ""}. Close it from the list when you're done.]\x1b[0m\r\n`);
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
    activeId = null;
    const next = [...terminals.keys()].pop();
    if (next) selectSession(next);
  }
  updateSummary();
});

// Dragging the top edge resizes the panel, like VS Code's sash.
function bindSash() {
  const sash = document.getElementById("sash");
  sash.addEventListener("pointerdown", e => {
    sash.setPointerCapture(e.pointerId);
    sash.classList.add("dragging");
    bridge.dragStart(e.screenY);
  });
  sash.addEventListener("pointermove", e => { if (sash.hasPointerCapture(e.pointerId)) bridge.drag(e.screenY); });
  const stop = () => sash.classList.remove("dragging");
  sash.addEventListener("pointerup", stop);
  sash.addEventListener("lostpointercapture", stop);
  sash.addEventListener("dblclick", () => bridge.expand());
}

// The list's left edge resizes it; the width is remembered for next time.
const LIST_WIDTH_KEY = "pr-buddy-panel-list-width";
const DEFAULT_LIST_WIDTH = 220;

function applyListWidth(width) {
  const clamped = Math.round(Math.min(Math.max(width, 120), window.innerWidth * 0.7));
  document.body.style.setProperty("--list-w", `${clamped}px`);
  if (activeId !== null) fitTerminal(activeId);
  return clamped;
}

function bindListSash() {
  const sash = document.getElementById("list-sash");
  const list = document.getElementById("tabs");
  try { applyListWidth(Number(localStorage.getItem(LIST_WIDTH_KEY)) || DEFAULT_LIST_WIDTH); } catch { /* defaults */ }
  let start = null;
  sash.addEventListener("pointerdown", e => {
    sash.setPointerCapture(e.pointerId);
    sash.classList.add("dragging");
    start = { x: e.clientX, width: list.getBoundingClientRect().width };
  });
  sash.addEventListener("pointermove", e => {
    if (start) applyListWidth(start.width + start.x - e.clientX);
  });
  const stop = () => {
    if (!start) return;
    start = null;
    sash.classList.remove("dragging");
    try { localStorage.setItem(LIST_WIDTH_KEY, String(list.getBoundingClientRect().width)); } catch { /* not remembered */ }
  };
  sash.addEventListener("pointerup", stop);
  sash.addEventListener("lostpointercapture", stop);
  sash.addEventListener("dblclick", () => {
    applyListWidth(DEFAULT_LIST_WIDTH);
    try { localStorage.removeItem(LIST_WIDTH_KEY); } catch { /* nothing saved */ }
  });
}

const toggleShown = () => (mode === "open" ? bridge.hide() : bridge.open());
document.getElementById("btn-hide").addEventListener("click", toggleShown);
document.getElementById("title").addEventListener("click", toggleShown);
document.getElementById("btn-new").addEventListener("click", () => bridge.newTerminal());
document.getElementById("btn-kill").addEventListener("click", () => { if (activeId !== null) closeSession(activeId); });
document.getElementById("btn-expand").addEventListener("click", () => (mode === "collapsed" ? bridge.open() : bridge.expand()));
document.getElementById("confirm-yes").addEventListener("click", () => answerClose(true));
document.getElementById("confirm-no").addEventListener("click", () => answerClose(false));
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && pendingClose !== null) answerClose(false);
});
bindSash();
bindListSash();
new ResizeObserver(() => { if (activeId) fitTerminal(activeId); }).observe(termsEl);
bridge.ready();
