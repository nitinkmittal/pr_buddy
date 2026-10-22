"use strict";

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
const STATUS_LABELS = {
  draft: "draft", conflict: "conflict", checks_failing: "checks failing",
  changes_requested: "changes requested", approved: "ready to merge",
  waiting_review: "awaiting review", open: "open",
};
const ATTENTION_STATUSES = new Set(["changes_requested", "conflict", "checks_failing", "approved"]);
const TROUBLE_STATUSES = new Set(["changes_requested", "conflict", "checks_failing"]);
const HAPPY_EVENTS = new Set(["approved", "pr_merged", "checks_passed"]);
const WORRY_EVENTS = new Set(["changes_requested", "checks_failed", "merge_conflict"]);
const MOUTHS = {
  chill: "M50 70 Q60 77 70 70",
  happy: "M46 67 Q60 84 74 67",
  alert: "M55 72 Q60 65 65 72 Q60 79 55 72",
  worried: "M50 75 Q60 68 70 75",
  dizzy: "M50 73 Q55 69 60 73 Q65 77 70 73",
  sleepy: "M54 72 Q60 74 66 72",
};
const BUBBLE_MS = 7000;
const THEME_KEY = "pr-buddy-theme";
// [id, name, bg, accent] — swatch colours mirror themes.css.
const THEMES = {
  dark: [["night", "Night shift", "#14161d", "#8d95ff"], ["deepsea", "Deep sea", "#0d191e", "#4fd1c5"], ["ember", "Ember", "#19130f", "#f0a04b"]],
  light: [["daylight", "Daylight", "#f3f5f8", "#3552f2"], ["meadow", "Meadow", "#eef3ea", "#2b7f52"], ["lilac", "Lilac", "#f5f1fa", "#7b45cf"]],
};

let state = null;
let settings = null;
let moodOverride = null;
let bubbleQueue = [];
let bubbleTimer = null;
let pipWindow = null;
let audioCtx = null;

const findEl = (sel, root = document) => root.querySelector(sel);
const buddyEl = findEl("#buddy");
const homeEl = findEl("#buddy-home");

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function checkQuietHours() {
  const qh = settings?.quiet_hours;
  if (!qh?.enabled) return false;
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = qh.start.split(":").map(Number);
  const [eh, em] = qh.end.split(":").map(Number);
  const start = sh * 60 + sm, end = eh * 60 + em;
  // Overnight windows (e.g. 19:00 → 08:00) wrap past midnight.
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

function countAttention(s) {
  return s.mine.filter(pr => ATTENTION_STATUSES.has(pr.status)).length;
}

function resolveMood(s) {
  if (s.error) return "dizzy";
  if (moodOverride && Date.now() < moodOverride.until) return moodOverride.mood;
  if (s.mine.some(pr => TROUBLE_STATUSES.has(pr.status))) return "worried";
  if (s.to_review.length) return "alert";
  return checkQuietHours() ? "sleepy" : "chill";
}

function buildIdleMessage(s) {
  if (!s.token_configured) return "I need a GH_TOKEN to start watching 🔑";
  if (s.error) return `Ouch, GitHub trouble: ${s.error}`;
  if (!s.last_poll) return "Checking GitHub…";
  const parts = [];
  if (s.to_review.length) parts.push(`${s.to_review.length} PR${s.to_review.length > 1 ? "s" : ""} waiting for your review`);
  const attention = countAttention(s);
  if (attention) parts.push(`${attention} of yours need${attention > 1 ? "" : "s"} you`);
  return parts.length ? parts.join(" · ") : "All clear, nothing needs you right now ✨";
}

function renderPrRow(pr, kind) {
  const checks = pr.checks ? `<span><i class="dot ${pr.checks}"></i>${pr.checks.toLowerCase()}</span>` : "";
  let chip;
  if (kind === "mine") {
    const reviewers = pr.pending_reviewers.length ? `<span>waiting on ${escapeHtml(pr.pending_reviewers.join(", "))}</span>` : "";
    chip = `<span class="chip ${pr.status}">${STATUS_LABELS[pr.status] || pr.status}</span>`;
    return `<li class="pr-row">
      <img src="${escapeHtml(pr.author_avatar)}" alt="" loading="lazy">
      <div><a class="pr-title" href="${escapeHtml(pr.url)}" target="_blank" rel="noopener">${escapeHtml(pr.title)}</a>
        <div class="pr-meta"><span>${escapeHtml(pr.repo)}#${pr.number}</span>${checks}${reviewers}<span>💬 ${pr.comments}</span><span>updated ${formatRelativeTime(pr.updated_at)}</span></div></div>
      ${chip}</li>`;
  }
  const ageDays = (Date.now() - new Date(pr.created_at).getTime()) / 86400000;
  chip = ageDays > 2 ? `<span class="chip stale">opened ${Math.floor(ageDays)}d ago</span>` : (pr.is_draft ? `<span class="chip">draft</span>` : "");
  return `<li class="pr-row">
    <img src="${escapeHtml(pr.author_avatar)}" alt="" loading="lazy">
    <div><a class="pr-title" href="${escapeHtml(pr.url)}" target="_blank" rel="noopener">${escapeHtml(pr.title)}</a>
      <div class="pr-meta"><span>${escapeHtml(pr.repo)}#${pr.number}</span><span>by ${escapeHtml(pr.author)}</span>${checks}<span>updated ${formatRelativeTime(pr.updated_at)}</span></div></div>
    ${chip}</li>`;
}

function renderMiniRow(pr, kind) {
  const meta = kind === "mine"
    ? `<span class="chip ${pr.status}">${STATUS_LABELS[pr.status] || pr.status}</span>`
    : `<span>by ${escapeHtml(pr.author)} · ${formatRelativeTime(pr.created_at)}</span>`;
  return `<li><a href="${escapeHtml(pr.url)}" target="_blank" rel="noopener" title="${escapeHtml(pr.title)}">${escapeHtml(pr.title)}</a>
    <div class="pr-meta"><span>${escapeHtml(pr.repo)}#${pr.number}</span>${meta}</div></li>`;
}

function renderList(el, items, renderRow, kind, emptyText) {
  el.innerHTML = items.length ? items.map(pr => renderRow(pr, kind)).join("") : `<li class="empty">${emptyText}</li>`;
}

function renderActivity(events) {
  const el = findEl("#activity-list");
  if (!events.length) {
    el.innerHTML = `<li class="empty" style="display:block">No activity yet. I'll log updates here as they happen.</li>`;
    return;
  }
  el.innerHTML = events.slice(0, 50).map(e => {
    const [icon, label] = EVENT_LABELS[e.type] || ["•", e.type];
    return `<li><span>${icon}</span>
      <div><strong>${label}</strong>: ${escapeHtml(e.message)}
        <a href="${escapeHtml(e.pr.url)}" target="_blank" rel="noopener">${escapeHtml(e.pr.repo)}#${e.pr.number} · ${escapeHtml(e.pr.title)}</a></div>
      <span class="when">${formatRelativeTime(e.at)}</span></li>`;
  }).join("");
}

function renderBuddy(s) {
  const mood = resolveMood(s);
  buddyEl.dataset.mood = mood;
  findEl(".mouth", buddyEl).setAttribute("d", MOUTHS[mood]);
  const badge = findEl("#bot-badge");
  badge.hidden = !s.to_review.length;
  badge.textContent = s.to_review.length;
  findEl("#count-review").textContent = s.to_review.length;
  findEl("#count-attention").textContent = countAttention(s);
  findEl("#count-mine").textContent = s.mine.length;
  renderList(findEl("#mini-review"), s.to_review.slice(0, 8), renderMiniRow, "review", "Nothing to review 🙌");
  const sortedMine = [...s.mine].sort((a, b) => ATTENTION_STATUSES.has(b.status) - ATTENTION_STATUSES.has(a.status));
  renderList(findEl("#mini-mine"), sortedMine.slice(0, 8), renderMiniRow, "mine", "No open PRs");
  if (!bubbleTimer) showBubble(buildIdleMessage(s));
}

function renderStatus(s) {
  const who = s.viewer ? `@${s.viewer.login}` : "";
  const when = s.polling ? "checking GitHub…" : (s.last_poll ? `checked ${formatRelativeTime(s.last_poll)}` : "waiting for first check");
  const rate = s.rate_limit ? ` · ${s.rate_limit.remaining} API pts left` : "";
  findEl("#poll-status").textContent = [who, when].filter(Boolean).join(" · ") + rate;
  const banner = findEl("#error-banner");
  banner.hidden = !s.error;
  banner.textContent = s.error ? `⚠ ${s.error}` : "";
}

function renderAll() {
  if (!state) return;
  renderStatus(state);
  renderBuddy(state);
  findEl("#review-count").textContent = state.to_review.length;
  findEl("#mine-count").textContent = state.mine.length;
  renderList(findEl("#review-list"), state.to_review, renderPrRow, "review", "No PRs waiting on your review 🎈");
  renderList(findEl("#mine-list"), state.mine, renderPrRow, "mine", "You have no open PRs.");
  renderActivity(state.events);
  const n = state.to_review.length;
  document.title = n ? `(${n}) PR Buddy` : "PR Buddy";
  if (pipWindow) pipWindow.document.title = document.title;
}

function showBubble(text, url) {
  findEl("#bubble-text").textContent = text;
  const link = findEl("#bubble-link");
  link.hidden = !url;
  if (url) link.href = url;
}

function runBubbleQueue() {
  const next = bubbleQueue.shift();
  if (!next) {
    bubbleTimer = null;
    if (state) showBubble(buildIdleMessage(state));
    return;
  }
  const [icon] = EVENT_LABELS[next.type] || ["•"];
  showBubble(`${icon} ${next.message}: “${next.pr.title}”`, next.pr.url);
  bubbleTimer = setTimeout(runBubbleQueue, BUBBLE_MS);
}

function bounceBot() {
  const bot = findEl(".bot", buddyEl);
  bot.classList.remove("bounce");
  void bot.getBoundingClientRect();
  bot.classList.add("bounce");
}

function playChirp() {
  try {
    audioCtx ||= new AudioContext();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, audioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1320, audioCtx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.12, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.3);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.3);
  } catch { /* audio is best-effort */ }
}

function sendDesktopNotification(event) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const [icon, label] = EVENT_LABELS[event.type] || ["", event.type];
  const note = new Notification(`${icon} ${label}: ${event.pr.repo}#${event.pr.number}`, {
    body: `${event.pr.title}\n${event.message}`,
    tag: event.id,
  });
  note.onclick = () => { window.open(event.pr.url, "_blank"); note.close(); };
}

function announceEvents(events) {
  if (!events.length) return;
  const quiet = checkQuietHours();
  const latest = events[events.length - 1];
  if (HAPPY_EVENTS.has(latest.type)) moodOverride = { mood: "happy", until: Date.now() + 10000 };
  else if (WORRY_EVENTS.has(latest.type)) moodOverride = { mood: "worried", until: Date.now() + 10000 };
  bubbleQueue.push(...events);
  if (!bubbleTimer) runBubbleQueue();
  bounceBot();
  if (quiet) return;
  if (settings?.sound) playChirp();
  if (settings?.desktop_notifications) events.slice(0, 5).forEach(sendDesktopNotification);
}

function connectStream() {
  const source = new EventSource("/api/stream");
  source.onmessage = msg => {
    const data = JSON.parse(msg.data);
    if (data.type === "state") { state = data.state; renderAll(); }
    if (data.type === "events") announceEvents(data.events);
  };
  source.onerror = () => { findEl("#poll-status").textContent = "reconnecting to PR Buddy…"; };
}

async function openFloatingBuddy() {
  if (pipWindow) { pipWindow.focus(); return; }
  if (!("documentPictureInPicture" in window)) {
    // No Document PiP (Safari/Firefox): a small popup works, but it won't stay on top.
    window.open("/?mini", "pr-buddy-mini", "popup,width=340,height=560");
    return;
  }
  pipWindow = await documentPictureInPicture.requestWindow({ width: 340, height: 540 });
  const doc = pipWindow.document;
  document.querySelectorAll('link[rel="stylesheet"]').forEach(el => {
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = el.href;
    doc.head.append(link);
  });
  applyTheme(getSavedTheme(), doc);
  doc.title = document.title;
  doc.body.classList.add("pip");
  doc.body.append(buddyEl);
  homeEl.classList.add("away");
  pipWindow.addEventListener("pagehide", () => {
    homeEl.append(buddyEl);
    homeEl.classList.remove("away");
    pipWindow = null;
  });
}

function updateNotifyButton() {
  const btn = findEl("#btn-notify");
  if (!("Notification" in window)) { btn.hidden = true; return; }
  btn.textContent = Notification.permission === "granted" ? "🔔 Alerts on" : "🔔 Enable alerts";
  btn.disabled = Notification.permission === "granted";
}

async function requestNotifications() {
  await Notification.requestPermission();
  updateNotifyButton();
  if (Notification.permission === "granted") {
    new Notification("🤖 PR Buddy", { body: "Alerts are on. I'll ping you when PRs need you." });
  }
}

/* Themes */

function getSavedTheme() {
  try { return localStorage.getItem(THEME_KEY) || "system"; } catch { return "system"; }
}

function applyTheme(theme, doc = document) {
  if (theme === "system") delete doc.documentElement.dataset.theme;
  else doc.documentElement.dataset.theme = theme;
}

function renderThemePicker() {
  const current = getSavedTheme();
  const renderOption = ([id, name, bg, accent]) =>
    `<button class="theme-opt" role="menuitemradio" aria-checked="${id === current}" data-theme-id="${id}">
      <span class="swatch" style="background:${bg}"><i style="background:${accent}"></i></span>${name}</button>`;
  findEl("#theme-pop").innerHTML =
    `<button class="theme-opt system" role="menuitemradio" aria-checked="${current === "system"}" data-theme-id="system">
      <span class="swatch" style="background:linear-gradient(135deg,#f3f5f8 50%,#14161d 50%)"></span>Match system</button>
    <h4>Dark</h4>${THEMES.dark.map(renderOption).join("")}
    <h4>Light</h4>${THEMES.light.map(renderOption).join("")}`;
}

function selectTheme(theme) {
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* per-browser convenience only */ }
  applyTheme(theme);
  if (pipWindow) applyTheme(theme, pipWindow.document);
  renderThemePicker();
}

function toggleThemePicker(open) {
  const pop = findEl("#theme-pop");
  const show = open ?? pop.hidden;
  pop.hidden = !show;
  findEl("#btn-theme").setAttribute("aria-expanded", String(show));
  if (show) renderThemePicker();
}

/* Settings */

function getField(form, name) {
  return form.elements.namedItem(name);
}

function fillSettingsForm(s, eventTypes) {
  const form = findEl("#settings-form");
  getField(form, "poll_interval_seconds").value = s.poll_interval_seconds;
  getField(form, "github_graphql_url").value = s.github_graphql_url;
  getField(form, "repo_include").value = s.repo_include.join("\n");
  getField(form, "repo_exclude").value = s.repo_exclude.join("\n");
  for (const key of ["include_team_requests", "include_drafts", "desktop_notifications", "sound"]) {
    getField(form, key).checked = s[key];
  }
  getField(form, "quiet_hours.enabled").checked = s.quiet_hours.enabled;
  getField(form, "quiet_hours.start").value = s.quiet_hours.start;
  getField(form, "quiet_hours.end").value = s.quiet_hours.end;
  findEl("#notify-options").innerHTML = eventTypes.map(t => {
    const [icon, label] = EVENT_LABELS[t] || ["", t];
    return `<label class="check"><input type="checkbox" name="notify.${t}" ${s.notify[t] ? "checked" : ""}> ${icon} ${label}</label>`;
  }).join("");
}

function readSettingsForm() {
  const form = findEl("#settings-form");
  const splitLines = v => v.split("\n").map(x => x.trim()).filter(Boolean);
  const notify = {};
  form.querySelectorAll('input[name^="notify."]').forEach(el => { notify[el.name.slice(7)] = el.checked; });
  return {
    poll_interval_seconds: Number(getField(form, "poll_interval_seconds").value),
    github_graphql_url: getField(form, "github_graphql_url").value.trim(),
    repo_include: splitLines(getField(form, "repo_include").value),
    repo_exclude: splitLines(getField(form, "repo_exclude").value),
    include_team_requests: getField(form, "include_team_requests").checked,
    include_drafts: getField(form, "include_drafts").checked,
    desktop_notifications: getField(form, "desktop_notifications").checked,
    sound: getField(form, "sound").checked,
    quiet_hours: {
      enabled: getField(form, "quiet_hours.enabled").checked,
      start: getField(form, "quiet_hours.start").value || "19:00",
      end: getField(form, "quiet_hours.end").value || "08:00",
    },
    notify,
  };
}

async function loadSettings() {
  const resp = await fetch("/api/settings");
  const data = await resp.json();
  settings = data.settings;
  fillSettingsForm(settings, data.event_types);
}

async function saveSettings() {
  const status = findEl("#settings-status");
  status.textContent = "saving…";
  const resp = await fetch("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(readSettingsForm()),
  });
  if (!resp.ok) { status.textContent = `save failed (${resp.status})`; return false; }
  settings = (await resp.json()).settings;
  status.textContent = "";
  renderAll();
  return true;
}

function bindUi() {
  findEl("#btn-float").addEventListener("click", openFloatingBuddy);
  findEl("#btn-notify").addEventListener("click", requestNotifications);
  findEl("#btn-refresh").addEventListener("click", () => fetch("/api/refresh", { method: "POST" }));
  findEl("#btn-clear").addEventListener("click", () => fetch("/api/events/clear", { method: "POST" }));
  findEl("#btn-theme").addEventListener("click", e => { e.stopPropagation(); toggleThemePicker(); });
  findEl("#theme-pop").addEventListener("click", e => {
    const opt = e.target.closest("[data-theme-id]");
    if (opt) selectTheme(opt.dataset.themeId);
  });
  document.addEventListener("click", e => { if (!e.target.closest(".theme-menu")) toggleThemePicker(false); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") toggleThemePicker(false); });
  findEl("#btn-settings").addEventListener("click", async () => { await loadSettings(); findEl("#settings-dialog").showModal(); });
  findEl("#settings-form").addEventListener("submit", async e => {
    if (e.submitter?.value !== "save") return;
    e.preventDefault();
    if (await saveSettings()) findEl("#settings-dialog").close();
  });
  document.querySelectorAll("[data-jump]").forEach(btn => btn.addEventListener("click", () => {
    window.focus();
    document.getElementById(btn.dataset.jump).scrollIntoView({ behavior: "smooth" });
  }));
  // Unlock audio on first interaction so chirps can play later.
  document.addEventListener("click", () => { audioCtx ||= new AudioContext(); }, { once: true });
}

function applyMiniMode() {
  if (new URLSearchParams(location.search).has("mini")) document.body.classList.add("pip", "mini");
}

applyMiniMode();
bindUi();
updateNotifyButton();
loadSettings().catch(() => {});
connectStream();
setInterval(renderAll, 30000);
