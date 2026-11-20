// Tab strip page: draws the tabs the desk app sends and reports clicks back.
const bridge = window.prBuddyTabs;
const tabsEl = document.getElementById("tabs");
const navEl = document.getElementById("nav");

const ICONS = {
  dashboard: '<svg class="icon" viewBox="0 0 64 64"><rect x="10" y="16" width="44" height="36" rx="14" fill="#2f6feb"/><rect x="16" y="22" width="32" height="22" rx="9" fill="#0d1117"/><circle cx="25" cy="33" r="4" fill="#5eead4"/><circle cx="39" cy="33" r="4" fill="#5eead4"/><rect x="30" y="6" width="4" height="10" rx="2" fill="#8b949e"/></svg>',
  github: '<svg class="icon" viewBox="0 0 16 16"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>',
};
const CLOSE = '<svg viewBox="0 0 16 16"><path d="m8 8.707 3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z"/></svg>';

function renderTab(tab, active) {
  const el = document.createElement("button");
  el.className = `tab ${tab.kind}`;
  el.setAttribute("role", "tab");
  el.setAttribute("aria-selected", String(tab.id === active));
  el.dataset.id = tab.id;
  el.title = tab.title;
  el.innerHTML = tab.loading ? '<span class="spinner"></span>' : ICONS[tab.kind];
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = tab.title;
  el.append(name);
  if (tab.badge) {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = tab.badge;
    badge.title = `${tab.badge} need you`;
    el.append(badge);
  }
  if (tab.kind !== "dashboard") el.insertAdjacentHTML("beforeend", `<span class="x" role="button" title="Close Tab (⌘W)">${CLOSE}</span>`);
  return el;
}

bridge.onState(({ tabs, active, canBack, canForward }) => {
  tabsEl.replaceChildren(...tabs.map(tab => renderTab(tab, active)));
  navEl.hidden = active === "dashboard";
  navEl.querySelector('[data-nav="back"]').disabled = !canBack;
  navEl.querySelector('[data-nav="forward"]').disabled = !canForward;
});
bridge.onFullscreen(on => document.body.classList.toggle("fullscreen", on));

tabsEl.addEventListener("click", e => {
  const tab = e.target.closest(".tab");
  if (!tab) return;
  bridge.send(e.target.closest(".x") ? "close" : "select", tab.dataset.id);
});
// Middle-click closes, as in browsers.
tabsEl.addEventListener("auxclick", e => {
  const tab = e.target.closest(".tab:not(.dashboard)");
  if (tab && e.button === 1) bridge.send("close", tab.dataset.id);
});
navEl.addEventListener("click", e => {
  const button = e.target.closest("[data-nav]");
  if (button) bridge.navigate(button.dataset.nav);
});
