// Review panel page: one xterm per Claude session, with a tab strip to switch between them.
const bridge = window.prBuddyPanel;
const tabsEl = document.getElementById("tabs");
const termsEl = document.getElementById("terms");
const terminals = new Map();
let activeId = null;

const THEME = {
  background: "#101216", foreground: "#d7dae0", cursor: "#d7dae0", selectionBackground: "#3a4252",
  black: "#1d2026", red: "#ef6b73", green: "#5fc38a", yellow: "#e5c07b", blue: "#61afef", magenta: "#c678dd", cyan: "#56b6c2", white: "#d7dae0",
  brightBlack: "#5c6370", brightRed: "#ff8087", brightGreen: "#7fd9a2", brightYellow: "#f0d197", brightBlue: "#82c3ff", brightMagenta: "#d896ec", brightCyan: "#76cfd9", brightWhite: "#ffffff",
};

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

function closeSession(id) {
  const entry = terminals.get(id);
  if (entry && !entry.finished && !window.confirm(`Stop "${entry.title}"? Claude and its shell will be closed.`)) return;
  bridge.close(id);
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
  tab.append(dot, label, close);
  tab.addEventListener("click", e => (e.target === close ? closeSession(id) : selectSession(id)));
  tabsEl.append(tab);

  const term = new window.Terminal({
    theme: THEME, fontFamily: '"SF Mono", Menlo, Monaco, monospace', fontSize: 12.5, cursorBlink: true,
    scrollback: 10000, allowProposedApi: false, macOptionClickForcesSelection: true,
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el);
  term.onData(data => bridge.input(id, data));
  terminals.set(id, { el, tab, term, fit, title, finished: !running });
  if (!running) tab.classList.add("finished");
}

bridge.onSession(createSession);
bridge.onData((id, data) => terminals.get(id)?.term.write(data));
bridge.onSelect(selectSession);
bridge.onExit((id, code) => {
  const entry = terminals.get(id);
  if (!entry) return;
  entry.finished = true;
  entry.tab.classList.add("finished");
  entry.term.write(`\r\n\x1b[90m[Session ended${code ? ` with code ${code}` : ""}. Close the tab when you're done.]\x1b[0m\r\n`);
});
bridge.onClosed(id => {
  const entry = terminals.get(id);
  if (!entry) return;
  entry.term.dispose();
  entry.el.remove();
  entry.tab.remove();
  terminals.delete(id);
  if (activeId === id) {
    const next = [...terminals.keys()].pop();
    if (next) selectSession(next);
  }
});

document.getElementById("btn-hide").addEventListener("click", () => bridge.hide());
document.getElementById("btn-expand").addEventListener("click", () => bridge.expand());
new ResizeObserver(() => { if (activeId) fitTerminal(activeId); }).observe(termsEl);
bridge.ready();
