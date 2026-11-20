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
  draft: "Draft", conflict: "Conflict", checks_failing: "Checks failing",
  changes_requested: "Changes requested", approved: "Ready to merge",
  waiting_review: "Awaiting review", open: "Open",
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
const FLOAT_SIZES = { icon: { width: 150, height: 170 }, card: { width: 340, height: 580 } };
const QUOTA_WARN_AT = 500;
const FACET_PREVIEW = 6;
const THEME_KEY = "pr-buddy-theme";
const THEME_SYNC_KEY = "pr-buddy-theme-synced";
const UI_KEY = "pr-buddy-ui";
// [id, name, bg, accent]; swatch colours mirror themes.css.
const THEMES = {
  dark: [["night", "Night shift", "#14161d", "#8d95ff"], ["deepsea", "Deep sea", "#0d191e", "#4fd1c5"], ["ember", "Ember", "#19130f", "#f0a04b"]],
  light: [["daylight", "Daylight", "#f3f5f8", "#3552f2"], ["meadow", "Meadow", "#eef3ea", "#2b7f52"], ["lilac", "Lilac", "#f5f1fa", "#7b45cf"]],
};
const DATE_RANGE_LABELS = { 1: "in the last 24 hours", 7: "in the last 7 days", 30: "in the last 30 days", older7: "more than 7 days ago" };
const STATUS_FILTER_LABELS = { needs_me: "Needs me", waiting_review: "Awaiting review", approved: "Ready to merge", trouble: "Needs fixing", draft: "Draft" };
const DEFAULT_FILTERS = {
  search: "", repos: [], authors: [], dateField: "updated_at", dateRange: "any",
  from: "", to: "", status: "all", hideBots: false, sort: "updated_desc", who: "needs_me",
};
// The old "To review" and "Reviewed" tabs are now one; links and saved state may still use their names.
const OLD_TABS = { review: "needs_me", reviewed: "waiting" };
// The server only accepts changes that carry this header.
const CHANGE_HEADERS = { "Content-Type": "application/json", "X-PR-Buddy": "1" };

let state = null;
let settings = null;
let moodOverride = null;
let bubbleQueue = [];
let bubbleTimer = null;
let pipWindow = null;
let audioCtx = null;
let floatLevel = "icon";
const miniMode = new URLSearchParams(location.search).has("mini");
// Desk mode: rendered inside the desk app's frameless window, which owns size, alerts and sound.
const deskMode = new URLSearchParams(location.search).has("desk");
const nativeBridge = window.prBuddyNative;
// Set only inside the desk app's dashboard window.
const dashboardBridge = window.prBuddyDashboard;
const DRAG_THRESHOLD_PX = 3;
let ui = loadUiState();
// The floating bot is a separate window: pick up filter changes made in the dashboard.
window.addEventListener("storage", e => {
  if (e.key !== UI_KEY) return;
  const tab = ui.tab;
  ui = { ...loadUiState(), tab };
  if (state) renderAll();
});

const findEl = (sel, root = document) => root.querySelector(sel);
const buddyEl = findEl("#buddy");
// #buddy moves between documents (page <-> PiP), so never look its children up via `document`.
const findInBuddy = sel => buddyEl.querySelector(sel);
const homeEl = findEl("#buddy-home");

/* Helpers */

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Escaping stops HTML injection but not javascript: links, so only allow web URLs.
function getSafeUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "#";
  } catch { return "#"; }
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function formatClock(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function getAgeDays(iso) {
  return (Date.now() - new Date(iso).getTime()) / 86400000;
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

// The dashboard's lasting filters (repos, authors, bots, dates), not the search box or quick filters.
function getScopeFilters(tab) {
  return { ...getFilters(tab), search: "", who: "all", status: "all" };
}

// Others' PRs that need you, within the dashboard's filters, so the bot and every count agree.
function listNeedsYou() {
  const f = getScopeFilters("others");
  return getOthersPrs().filter(pr => checkItemMatch(pr, f, "others") && describeMyReview(pr).needsMe);
}

function listMine() {
  const f = getScopeFilters("mine");
  return (state?.mine || []).filter(pr => checkItemMatch(pr, f, "mine"));
}

function countAttention() {
  return listMine().filter(pr => ATTENTION_STATUSES.has(pr.status)).length;
}

/* Persisted UI state (per browser) */

function loadUiState() {
  const fresh = { tab: "others", filters: {}, expanded: {} };
  try {
    const saved = { ...fresh, ...JSON.parse(localStorage.getItem(UI_KEY) || "{}") };
    if (OLD_TABS[saved.tab]) saved.tab = "others";
    saved.filters.others ||= saved.filters.review;
    return saved;
  } catch { return fresh; }
}

function saveUiState() {
  try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch { /* convenience only */ }
}

function getFilters(tab = ui.tab) {
  ui.filters[tab] = { ...DEFAULT_FILTERS, ...(ui.filters[tab] || {}) };
  return ui.filters[tab];
}

function updateFilters(patch) {
  Object.assign(getFilters(), patch);
  saveUiState();
  renderWorkspace();
}

/* Filtering */

// The tab listing other people's PRs (as opposed to mine or the activity log).
function checkReviewerTab(tab) {
  return tab === "others";
}

// Other people's PRs: those waiting on my review plus those I've already reviewed.
function getOthersPrs() {
  if (!state) return [];
  const requested = state.to_review.map(pr => ({ ...pr, requested: true }));
  const ids = new Set(requested.map(pr => pr.id));
  return [...requested, ...(state.reviewed || []).filter(pr => !ids.has(pr.id)).map(pr => ({ ...pr, requested: false }))];
}

// Where I stand on someone else's PR, from my latest review and the conversations I started.
function describeMyReview(pr) {
  const me = state?.viewer?.login;
  const review = (pr.reviews || []).find(r => r.author === me);
  const mine = (pr.threads || []).filter(t => t.by === me);
  const open = mine.filter(t => !t.resolved);
  // Only replies since my latest review need me; older ones I've already seen and answered with that review.
  const reviewedAt = Date.parse(review?.submitted_at || "") || 0;
  const repliedSince = t => t.last_by === pr.author && (!t.last_at || Date.parse(t.last_at) > reviewedAt);
  const counts = {
    resolved: mine.length - open.length,
    replied: open.filter(t => t.last_by === pr.author).length,
    newReplies: open.filter(repliedSince).length,
    // Code under the comment changed: often fixed without a reply or "resolve".
    changed: open.filter(t => t.last_by !== pr.author && t.outdated).length,
  };
  counts.waiting = open.length - counts.replied - counts.changed;
  const newCommits = Boolean(review?.commit && pr.head_sha && review.commit !== pr.head_sha);
  let stage = "waiting";
  if (pr.requested) stage = review ? "rereview" : "requested";
  else if (counts.newReplies) stage = "replied";
  else if (review?.state === "APPROVED") stage = "approved";
  return { review, total: mine.length, counts, newCommits, stage, needsMe: pr.requested || counts.newReplies > 0 };
}

function checkWhoMatch(info, who) {
  if (who === "needs_me") return info.needsMe;
  if (who === "waiting") return !info.needsMe && info.stage !== "approved";
  if (who === "approved") return !info.needsMe && info.stage === "approved";
  return true;
}

function getTabItems(tab) {
  if (!state) return [];
  if (tab === "others") return getOthersPrs();
  if (tab === "mine") return state.mine;
  return state.events.map(e => ({ ...e.pr, event: e, created_at: e.at, updated_at: e.at, is_bot: false }));
}

function checkDateMatch(iso, f) {
  if (f.dateRange === "any" || !iso) return true;
  const age = getAgeDays(iso);
  if (f.dateRange === "older7") return age > 7;
  if (f.dateRange === "custom") {
    const t = new Date(iso).getTime();
    if (f.from && t < new Date(`${f.from}T00:00:00`).getTime()) return false;
    if (f.to && t > new Date(`${f.to}T23:59:59`).getTime()) return false;
    return true;
  }
  return age <= Number(f.dateRange);
}

function checkStatusMatch(item, status) {
  if (status === "all" || !item.status) return true;
  if (status === "needs_me") return ATTENTION_STATUSES.has(item.status);
  if (status === "trouble") return TROUBLE_STATUSES.has(item.status);
  return item.status === status;
}

function checkItemMatch(item, f, tab, skip) {
  if (f.search) {
    const q = f.search.trim().toLowerCase().replace(/^#/, "");
    const haystack = [item.title, item.repo, item.author, String(item.number), item.event?.message].join(" ").toLowerCase();
    if (q && !haystack.includes(q)) return false;
  }
  if (skip !== "repos" && f.repos.length && !f.repos.includes(item.repo)) return false;
  if (skip !== "authors" && f.authors.length && !f.authors.includes(item.author)) return false;
  if (checkReviewerTab(tab) && f.hideBots && item.is_bot) return false;
  if (!checkDateMatch(tab === "activity" ? item.created_at : item[f.dateField], f)) return false;
  if (tab === "others" && skip !== "who" && !checkWhoMatch(describeMyReview(item), f.who)) return false;
  return tab !== "mine" || checkStatusMatch(item, f.status);
}

function sortItems(items, sort) {
  const by = {
    updated_desc: (a, b) => b.updated_at.localeCompare(a.updated_at),
    created_asc: (a, b) => a.created_at.localeCompare(b.created_at),
    created_desc: (a, b) => b.created_at.localeCompare(a.created_at),
    size_asc: (a, b) => (a.additions + a.deletions) - (b.additions + b.deletions),
    repo: (a, b) => a.repo.localeCompare(b.repo) || a.number - b.number,
  }[sort] || (() => 0);
  return [...items].sort(by);
}

function getCommonOwner() {
  const owners = new Set([...state.to_review, ...state.mine].map(pr => pr.repo.split("/")[0]));
  return owners.size === 1 ? [...owners][0] : null;
}

function formatRepo(repo) {
  const owner = state && getCommonOwner();
  return owner && repo.startsWith(`${owner}/`) ? repo.slice(owner.length + 1) : repo;
}

/* Rendering: PR rows */

function renderSize(pr) {
  if (pr.additions == null) return "";
  const files = pr.changed_files === 1 ? "1 file" : `${pr.changed_files} files`;
  return `<span class="size" title="${files} changed"><span class="add">+${escapeHtml(pr.additions)}</span> <span class="del">−${escapeHtml(pr.deletions)}</span></span>`;
}

const REVIEW_VERBS = { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "commented", PENDING: "hasn't reviewed yet" };
// Most decisive reviews first, so the avatars that matter are never hidden behind "+N".
const REVIEW_ORDER = ["CHANGES_REQUESTED", "APPROVED", "COMMENTED", "PENDING"];
const MAX_REVIEWER_AVATARS = 4;

// Each summary is [tone, icon, label, tooltip]; tone drives the colour.
function summarizeReviews(pr) {
  const reviewers = pr.reviewers || [];
  const count = st => reviewers.filter(r => r.state === st).length;
  const approvals = count("APPROVED");
  const viewer = state?.viewer?.login;
  const tip = sortReviewers(reviewers).map(r => {
    const who = r.is_team ? `${r.login} team` : (r.login === viewer ? "You" : r.login);
    return `${who} ${REVIEW_VERBS[r.state]}`;
  }).join("\n") || "Nobody has been asked to review";
  const unresolved = countUnresolved(pr);
  const tipWithThreads = unresolved ? `${tip}\n${unresolved} unresolved conversation${unresolved > 1 ? "s" : ""}` : tip;
  if (pr.review_decision === "CHANGES_REQUESTED" || count("CHANGES_REQUESTED")) return ["bad", "✕", "Changes requested", tipWithThreads];
  if (pr.review_decision === "APPROVED") return ["ok", "✓", approvals > 1 ? `${approvals} approvals` : "Approved", tipWithThreads];
  // Reviewers often ask for changes in comments without formally requesting them.
  if (unresolved) return ["warn", "💬", `${unresolved} unresolved`, tipWithThreads];
  // Branch protection wants more approvals than it has.
  if (approvals && pr.review_decision === "REVIEW_REQUIRED") return ["warn", "✓", approvals > 1 ? `${approvals} approvals` : "1 approval", `${tip}\nMore approvals required`];
  if (approvals) return ["ok", "✓", "Approved", tip];
  if (count("PENDING")) return ["warn", "◷", "Awaiting review", tip];
  if (count("COMMENTED")) return ["info", "💬", "Commented", tip];
  return ["muted", "–", "No reviewers", tip];
}

function describeOtherChecks(c, headline) {
  return [["failing", c.failed], ["running", c.running], ["passed", c.passed], ["skipped", c.skipped]]
    .filter(([word, n]) => n && word !== headline).map(([word, n]) => `${n} ${word}`).join(", ");
}

function summarizeChecks(pr) {
  const c = pr.check_counts;
  if (c) {
    const parts = [["passed", c.passed], ["skipped", c.skipped], ["failing", c.failed], ["running", c.running]];
    const tip = parts.filter(([, n]) => n).map(([word, n]) => `${n} ${word}`).join(", ") || "No checks reported";
    if (c.failed) return ["bad", "✕", `${c.failed} failing`, tip];
    if (c.running) return ["warn", "◷", `${c.running} running`, tip];
    if (c.passed) return ["ok", "✓", `${c.passed} passed`, tip];
    if (c.skipped) return ["muted", "✓", "Skipped", tip];
  }
  // Older saved data only has the overall rollup.
  if (pr.checks === "FAILURE" || pr.checks === "ERROR") return ["bad", "✕", "Failing", "Checks failing"];
  if (pr.checks === "PENDING" || pr.checks === "EXPECTED") return ["warn", "◷", "Running", "Checks running"];
  if (pr.checks === "SUCCESS") return ["ok", "✓", "Passed", "All checks passed"];
  return ["muted", "–", "No checks", "This PR has no CI checks"];
}

function summarizeState(pr, reviews, checks) {
  const opened = `Opened ${new Date(pr.created_at).toLocaleDateString()}`;
  if (pr.is_draft) return ["muted", "✎", "Draft", opened];
  if (pr.mergeable === "CONFLICTING") return ["bad", "!", "Conflicts", "Has merge conflicts with the base branch"];
  if (reviews[0] === "ok" && checks[0] !== "bad" && checks[0] !== "warn" && pr.mergeable === "MERGEABLE" && !countUnresolved(pr)) {
    return ["ok", "✓", "Ready to merge", "Approved, checks passing, no conflicts"];
  }
  const age = Math.floor(getAgeDays(pr.created_at));
  return [age > 14 ? "bad" : age > 2 ? "warn" : "muted", "●", age > 2 ? `Open ${age}d` : "Open", opened];
}

function countUnresolved(pr) {
  return Object.values(pr.unresolved_threads || {}).reduce((sum, n) => sum + n, 0);
}

function sortReviewers(reviewers) {
  return [...reviewers].sort((a, b) => REVIEW_ORDER.indexOf(a.state) - REVIEW_ORDER.indexOf(b.state));
}

// Second line under the checks headline, e.g. "3 passed, 2 skipped" under "1 failing".
function renderCheckDetail(pr, checks) {
  const c = pr.check_counts;
  if (!c) return "";
  const headline = checks[2].split(" ").pop();
  const rest = describeOtherChecks(c, headline === "Skipped" ? "skipped" : headline);
  return rest ? `<span class="st-sub">${escapeHtml(rest)}</span>` : "";
}

function renderStatus([tone, icon, label, tip]) {
  return `<span class="st st-${tone}" title="${escapeHtml(tip)}"><i aria-hidden="true">${icon}</i>${escapeHtml(label)}</span>`;
}

function renderReviewerAvatars(pr) {
  const reviewers = sortReviewers(pr.reviewers || []);
  if (!reviewers.length) return "";
  const shown = reviewers.slice(0, MAX_REVIEWER_AVATARS).map(r => {
    const cls = `rv rv-${escapeHtml(r.state)}`;
    return r.is_team
      ? `<span class="${cls} rv-team">${escapeHtml(r.login.slice(0, 1).toUpperCase())}</span>`
      : `<img class="${cls}" src="${escapeHtml(getSafeUrl(r.avatar))}" alt="" loading="lazy">`;
  });
  const more = reviewers.length - MAX_REVIEWER_AVATARS;
  if (more > 0) shown.push(`<span class="rv rv-more">+${more}</span>`);
  return `<span class="rv-stack" aria-hidden="true">${shown.join("")}</span>`;
}

const REVIEW_ICONS = { APPROVED: "✓", CHANGES_REQUESTED: "✕", COMMENTED: "💬" };
const REVIEW_TONES = { APPROVED: "ok", CHANGES_REQUESTED: "bad", COMMENTED: "info" };

// Names of people who've reviewed (with their verdict), then who it's still waiting on.
function renderReviewerNames(pr) {
  const viewer = state?.viewer?.login;
  const nameOf = r => (r.is_team ? `${r.login} team` : r.login === viewer ? "you" : r.login);
  const reviewers = sortReviewers(pr.reviewers || []);
  const threads = pr.unresolved_threads || {};
  const openCount = login => (threads[login] ? ` (${threads[login]} unresolved)` : "");
  const done = reviewers.filter(r => r.state !== "PENDING");
  const waiting = reviewers.filter(r => r.state === "PENDING");
  const parts = done.map(r => `<span class="st-${REVIEW_TONES[r.state]}">${REVIEW_ICONS[r.state]} ${escapeHtml(nameOf(r))}${openCount(r.login)}</span>`);
  // Re-requested reviewers who still have open conversations: one entry, not "commented" plus "waiting".
  waiting.filter(r => threads[r.login]).forEach(r => {
    parts.push(`<span class="st-warn">💬 ${escapeHtml(nameOf(r))} (${threads[r.login]} unresolved, re-review requested)</span>`);
  });
  // People with open conversations who aren't reviewers at all (e.g. bots, drive-by commenters).
  const known = new Set(reviewers.map(r => r.login));
  Object.entries(threads).filter(([login]) => !known.has(login)).forEach(([login, n]) => {
    parts.push(`<span class="st-warn">💬 ${escapeHtml(login === viewer ? "you" : login)} (${n} unresolved)</span>`);
  });
  const stillWaiting = waiting.filter(r => !threads[r.login]);
  if (stillWaiting.length) parts.push(`<span class="st-muted">waiting on ${escapeHtml(stillWaiting.map(nameOf).join(", "))}</span>`);
  return parts.length ? `<span class="rv-names">${parts.join(", ")}</span>` : "";
}

function renderPrRow(pr, kind) {
  const bot = pr.is_bot ? `<span class="bot-tag">bot</span>` : "";
  const meta = [`<span class="repo-tag" title="${escapeHtml(pr.repo)}">${escapeHtml(formatRepo(pr.repo))}</span>`];
  if (kind === "mine") meta.push(`<span>💬 ${escapeHtml(pr.comments)}</span>`);
  else meta.push(`<span>${escapeHtml(pr.author)}${bot}</span>`);
  meta.push(`<span>Updated ${formatRelativeTime(pr.updated_at)}</span>`);
  const reviews = summarizeReviews(pr);
  const checks = summarizeChecks(pr);
  const you = kind === "others" ? renderMyReview(pr) + renderClaudeLine(pr) : "";
  return `<li class="pr-row">
    <img class="avatar" src="${escapeHtml(getSafeUrl(pr.author_avatar))}" alt="" loading="lazy">
    <div><a class="pr-title" href="${escapeHtml(getSafeUrl(pr.url))}" target="_blank" rel="noopener" title="${escapeHtml(pr.title)}"><span class="pr-title-text">${escapeHtml(pr.title)}</span><span class="num">#${escapeHtml(pr.number)}</span></a>
      <div class="pr-meta">${meta.join("")}</div>${you}</div>
    <div class="pr-status">
      <span class="cell cell-reviews" title="${escapeHtml(reviews[3])}">
        <span class="cell-line">${renderStatus(reviews)}${renderReviewerAvatars(pr)}</span>${renderReviewerNames(pr)}</span>
      <span class="cell cell-stack" title="${escapeHtml(checks[3])}">${renderStatus(checks)}${renderCheckDetail(pr, checks)}</span>
      <span class="cell">${renderStatus(summarizeState(pr, reviews, checks))}</span>
      <span class="cell">${renderSize(pr)}</span>
    </div></li>`;
}

const CLAUDE_MARK = '<svg class="claude-mark" viewBox="0 0 100 100" aria-hidden="true"><path fill="#D97757" d="m19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z"/></svg>';

// PR URLs whose earlier Claude session can be resumed (desk app only).
let resumableReviews = new Set();
// PR URL -> true while its review tab is open and Claude is running in it.
let panelSessions = new Map();
// PR URL -> label shown while a review is starting, so a re-render can't reset the button mid-start.
const startingReviews = new Map();

// One line of Claude actions per PR: review (posts "started reviewing"), or just open Claude there.
function renderClaudeLine(pr) {
  const starting = startingReviews.get(pr.url);
  const line = inner => `<div class="claude-line">${inner}</div>`;
  if (starting) return line(`<button type="button" class="claude-review" disabled>${CLAUDE_MARK}<span>${escapeHtml(starting)}</span></button>`);
  if (panelSessions.get(pr.url)) {
    return line(`<button type="button" class="claude-review running" data-show-review="${escapeHtml(getSafeUrl(pr.url))}" title="Bring this PR's Claude tab forward">${CLAUDE_MARK}<span>Show Claude</span></button>`
      + `<span class="claude-note">running below</span>`);
  }
  const claimed = getActiveClaims(pr).others.length > 0;
  const data = `data-review-url="${escapeHtml(getSafeUrl(pr.url))}" data-pr-id="${escapeHtml(pr.id)}" data-claimed="${claimed ? 1 : 0}"`;
  // A teammate is on it: still offered, but quieter and it asks first.
  const primary = (label, tip, extra = "") => `<button type="button" class="claude-review${claimed ? " claimed" : ""}" ${data} ${extra} title="${tip}">${CLAUDE_MARK}<span>${claimed ? "Review anyway" : label}</span></button>`;
  const action = (label, tip, extra) => `<button type="button" class="link claude-action" ${data} ${extra} title="${tip}">${label}</button>`;
  if (!dashboardBridge) return line(renderClaim(pr) + primary("Review with Claude", "Copy the Claude command for this PR"));
  const canOpen = Boolean(dashboardBridge.openClaude);
  if (!resumableReviews.has(pr.url)) {
    return line(renderClaim(pr) + primary("Review with Claude", "Start a Claude review of this PR"));
  }
  return line(renderClaim(pr) + primary("Re-review", "Resume your earlier Claude session for this PR and review it again")
    + (canOpen ? action("Open review", "Open your earlier Claude session for this PR without reviewing again", 'data-open="1"') : "")
    + action("New review", "Start a new Claude session and review this PR from scratch", 'data-review-fresh="1"'));
}

async function refreshResumableReviews() {
  if (!dashboardBridge?.listReviewSessions) return;
  const urls = await dashboardBridge.listReviewSessions().catch(() => []);
  const changed = urls.length !== resumableReviews.size || urls.some(url => !resumableReviews.has(url));
  resumableReviews = new Set(urls);
  if (changed) renderWorkspace();
}

const STAGES = {
  requested: ["warn", "👀", "Review requested"],
  rereview: ["warn", "↻", "Re-review requested"],
  replied: ["warn", "💬", "Author replied to you"],
  approved: ["ok", "✓", "You approved"],
  waiting: ["muted", "◷", "Waiting on author"],
};

// "Re-review requested · your 6 comments: 3 resolved, 2 replied, 1 no reply · new commits since your review"
function renderMyReview(pr) {
  const info = describeMyReview(pr);
  const [tone, icon, label] = STAGES[info.stage];
  const team = pr.requested && !(pr.pending_reviewers || []).includes(state?.viewer?.login);
  const parts = [`<span class="st st-${tone}"><i aria-hidden="true">${icon}</i>${label}${team ? " (team)" : ""}</span>`];
  if (info.total) {
    const c = info.counts;
    // Replies from before your latest review are old news: shown, but not highlighted.
    const replied = c.newReplies ? `replied (${c.newReplies} since your review)` : "replied";
    const bits = [[c.resolved, "resolved", "ok"], [c.replied, replied, c.newReplies ? "warn" : "muted"], [c.changed, "code changed", "info"], [c.waiting, "no reply", "muted"]]
      .filter(([n]) => n).map(([n, word, t]) => `<span class="st-${t}">${n} ${word}</span>`);
    const tip = "Conversations you started. “Code changed” means the lines you commented on were edited, often a fix that wasn't marked resolved.";
    parts.push(`<span title="${tip}">your ${info.total} comment${info.total > 1 ? "s" : ""}: ${bits.join(", ")}</span>`);
  } else if (info.review) {
    parts.push(`<span>you ${REVIEW_VERBS[info.review.state] || "reviewed"}</span>`);
  }
  if (info.newCommits) parts.push(`<span class="st-info" title="The PR has commits newer than the one you reviewed">new commits since your review</span>`);
  return `<div class="you-line">${parts.join('<span class="sep">·</span>')}</div>`;
}

const PR_LIST_HEADER = `<li class="pr-head" aria-hidden="true"><span></span><span></span>
  <span class="pr-status"><span>Reviews</span><span>Checks</span><span>State</span><span>Size</span></span></li>`;

function renderActivityRow(item) {
  const e = item.event;
  const [icon, label] = EVENT_LABELS[e.type] || ["•", e.type];
  return `<li><span>${icon}</span>
    <div><strong>${escapeHtml(label)}</strong>: ${escapeHtml(e.message)}
      <a href="${escapeHtml(getSafeUrl(e.pr.url))}" target="_blank" rel="noopener">${escapeHtml(formatRepo(e.pr.repo))}#${escapeHtml(e.pr.number)} ${escapeHtml(e.pr.title)}</a></div>
    <span class="when" title="${new Date(e.at).toLocaleString()}">${formatRelativeTime(e.at)}</span></li>`;
}

function renderMiniRow(pr, kind) {
  const meta = kind === "mine"
    ? `<span class="chip ${escapeHtml(pr.status)}">${escapeHtml(STATUS_LABELS[pr.status] || pr.status)}</span>`
    : `<span>${escapeHtml(pr.author)}</span><span>${formatRelativeTime(pr.created_at)}</span>`;
  return `<li><a href="${escapeHtml(getSafeUrl(pr.url))}" target="_blank" rel="noopener" title="${escapeHtml(pr.title)}">${escapeHtml(pr.title)}</a>
    <div class="pr-meta"><span>${escapeHtml(formatRepo(pr.repo))}#${escapeHtml(pr.number)}</span>${meta}</div></li>`;
}

function renderMiniList(el, items, kind, emptyText) {
  el.innerHTML = items.length ? items.map(pr => renderMiniRow(pr, kind)).join("") : `<li class="empty">${emptyText}</li>`;
}

/* Rendering: facets, filter bar, workspace */

function renderFacet(key, values, items) {
  const counts = new Map();
  items.forEach(item => counts.set(item[key === "repos" ? "repo" : "author"], (counts.get(item[key === "repos" ? "repo" : "author"]) || 0) + 1));
  const selected = new Set(values);
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  selected.forEach(v => { if (!counts.has(v)) entries.push([v, 0]); });
  const max = Math.max(1, ...entries.map(([, n]) => n));
  const expanded = ui.expanded[key];
  const visible = expanded ? entries : entries.filter(([v], i) => i < FACET_PREVIEW || selected.has(v));
  const list = findEl(`#facet-${key}`);
  if (!entries.length) {
    list.innerHTML = `<li class="facet-empty">Nothing here yet</li>`;
  } else {
    const bots = new Set(items.filter(i => i.is_bot).map(i => i.author));
    list.innerHTML = visible.map(([value, n]) => {
      const name = key === "repos" ? formatRepo(value) : value;
      const tag = key === "authors" && bots.has(value) ? `<span class="bot-tag">bot</span>` : "";
      return `<li><label style="--share:${n / max}" title="${escapeHtml(value)}">
        <input type="checkbox" data-facet="${key}" value="${escapeHtml(value)}" ${selected.has(value) ? "checked" : ""}>
        <span class="name">${escapeHtml(name)}${tag}</span><span class="n">${n}</span></label></li>`;
    }).join("") + (entries.length > FACET_PREVIEW
      ? `<li class="facet-more"><button class="link" data-expand-facet="${key}">${expanded ? "Show fewer" : `Show all ${entries.length}`}</button></li>` : "");
  }
  findEl(`[data-clear-facet="${key}"]`).hidden = !values.length;
}

function syncFilterControls(f) {
  findEl("#f-search").value = f.search;
  findEl("#f-date-field").value = f.dateField;
  findEl("#f-date-range").value = f.dateRange;
  findEl("#f-from").value = f.from;
  findEl("#f-to").value = f.to;
  findEl("#f-custom").hidden = f.dateRange !== "custom";
  findEl("#f-status").value = f.status;
  findEl("#f-hide-bots").checked = f.hideBots;
  findEl("#f-sort").value = f.sort;
  findEl("#f-status").hidden = ui.tab !== "mine";
  findEl("#f-sort").hidden = ui.tab === "activity";
  findEl("#f-date-field").hidden = ui.tab === "activity";
  findEl("#f-hide-bots").closest("label").hidden = !checkReviewerTab(ui.tab);
  findEl("#facet-authors-box").hidden = ui.tab === "mine";
}

function describeActiveFilters(f) {
  const chips = [];
  if (f.search) chips.push(["search", `“${f.search}”`]);
  f.repos.forEach(r => chips.push([`repos:${r}`, formatRepo(r)]));
  f.authors.forEach(a => chips.push([`authors:${a}`, a]));
  if (f.dateRange !== "any") {
    const field = ui.tab === "activity" ? "Happened" : (f.dateField === "created_at" ? "Opened" : "Updated");
    const range = f.dateRange === "custom" ? describeCustomRange(f) : DATE_RANGE_LABELS[f.dateRange];
    chips.push(["date", `${field} ${range}`]);
  }
  if (ui.tab === "mine" && f.status !== "all") chips.push(["status", STATUS_FILTER_LABELS[f.status]]);
  if (checkReviewerTab(ui.tab) && f.hideBots) chips.push(["bots", "Bots hidden"]);
  return chips;
}

function formatShortDate(ymd) {
  return new Date(`${ymd}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
}

function describeCustomRange(f) {
  if (f.from && f.to) return `between ${formatShortDate(f.from)} and ${formatShortDate(f.to)}`;
  if (f.from) return `since ${formatShortDate(f.from)}`;
  if (f.to) return `before ${formatShortDate(f.to)}`;
  return "any time";
}

function removeFilter(key) {
  const f = getFilters();
  if (key === "search") f.search = "";
  else if (key === "date") Object.assign(f, { dateRange: "any", from: "", to: "" });
  else if (key === "status") f.status = "all";
  else if (key === "bots") f.hideBots = false;
  else {
    const [facet, value] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    f[facet] = f[facet].filter(v => v !== value);
  }
  saveUiState();
  renderWorkspace();
}

function renderEmptyState(total) {
  const messages = {
    needs_me: ["Nothing needs you", "Review requests, re-requests and replies to your comments show up here, and the bot will tell you."],
    waiting: ["Nothing is waiting on an author", "PRs you've reviewed sit here until the author re-requests you, replies, or it's merged."],
    approved: ["No open PRs you've approved", "PRs you approve stay here until they're merged or need you again."],
    all: ["No open PRs from others", "PRs you're asked to review, or have reviewed, show up here."],
    mine: ["You have no open PRs", "PRs you open will show up here with their review and CI status."],
    activity: ["No activity yet", "Approvals, comments, CI results and new requests get logged here as they happen."],
  };
  if (total) return `<li class="empty"><strong>No matches</strong>Nothing matches these filters. <button class="link" data-action="clear-filters">Clear filters</button></li>`;
  const [title, body] = messages[ui.tab === "others" ? getFilters().who : ui.tab];
  return `<li class="empty"><strong>${title}</strong>${body}</li>`;
}

function renderWorkspace() {
  if (!state) return;
  const tab = ui.tab;
  const f = getFilters();
  const all = getTabItems(tab);
  const matches = sortItems(all.filter(item => checkItemMatch(item, f, tab)), tab === "activity" ? "updated_desc" : f.sort);

  document.querySelectorAll("[data-tab]").forEach(btn => btn.setAttribute("aria-selected", String(btn.dataset.tab === tab)));
  const others = getOthersPrs();
  const needsMe = listNeedsYou().length;
  findEl("#tab-count-others").textContent = needsMe;
  findEl("#tab-others").title = `${needsMe} need you (with your filters), of ${others.length} open PRs from others`;
  findEl("#tab-count-mine").textContent = listMine().length;
  renderWhoFilter(f, others.filter(item => checkItemMatch(item, f, tab, "who")));
  findEl("#tab-count-activity").textContent = state.events.length;

  syncFilterControls(f);
  renderFacet("repos", f.repos, all.filter(item => checkItemMatch(item, f, tab, "repos")));
  renderFacet("authors", f.authors, all.filter(item => checkItemMatch(item, f, tab, "authors")));

  const chips = describeActiveFilters(f);
  findEl("#active-filters").innerHTML = chips.map(([key, label]) =>
    `<button data-remove-filter="${escapeHtml(key)}" title="Remove filter">${escapeHtml(label)} ✕</button>`).join("");
  findEl("#btn-clear-filters").hidden = !chips.length;
  findEl("#btn-clear").hidden = tab !== "activity" || !state.events.length;
  findEl("#result-count").textContent = all.length
    ? (matches.length === all.length ? `${all.length} ${tab === "activity" ? "updates" : "PRs"}` : `Showing ${matches.length} of ${all.length}`)
    : "";

  const prList = findEl("#pr-list");
  const activityList = findEl("#activity-list");
  prList.hidden = tab === "activity";
  activityList.hidden = tab !== "activity";
  const target = tab === "activity" ? activityList : prList;
  const header = tab === "activity" ? "" : PR_LIST_HEADER;
  target.innerHTML = matches.length
    ? header + matches.map(item => (tab === "activity" ? renderActivityRow(item) : renderPrRow(item, tab))).join("")
    : renderEmptyState(all.length);
}

function renderWhoFilter(f, items) {
  const box = findEl("#f-who");
  box.hidden = ui.tab !== "others";
  if (box.hidden) return;
  const infos = items.map(describeMyReview);
  box.querySelectorAll("[data-who]").forEach(btn => {
    btn.setAttribute("aria-checked", String(btn.dataset.who === f.who));
    btn.querySelector(".n").textContent = infos.filter(info => checkWhoMatch(info, btn.dataset.who)).length;
  });
}

/* Rendering: bot, header */

function resolveMood(s) {
  if (s.error) return "dizzy";
  if (moodOverride && Date.now() < moodOverride.until) return moodOverride.mood;
  if (s.mine.some(pr => TROUBLE_STATUSES.has(pr.status))) return "worried";
  if (listNeedsYou().length) return "alert";
  return checkQuietHours() ? "sleepy" : "chill";
}

function buildIdleMessage(s) {
  if (!s.token_configured) return "I need a GitHub token to start watching. Run ./start.sh";
  if (s.error) return `I can't reach GitHub: ${s.error}`;
  if (!s.last_poll) return "Checking GitHub…";
  const parts = [];
  const needsYou = listNeedsYou().length;
  if (needsYou) parts.push(`${needsYou} PR${needsYou > 1 ? "s" : ""} need${needsYou > 1 ? "" : "s"} your review.`);
  const attention = countAttention();
  if (attention) parts.push(`${attention} of yours need${attention > 1 ? "" : "s"} you.`);
  return parts.length ? parts.join(" ") : "All clear. Nothing needs you right now ✨";
}

function renderBuddy(s) {
  const mood = resolveMood(s);
  buddyEl.dataset.mood = mood;
  findEl(".mouth", buddyEl).setAttribute("d", MOUTHS[mood]);
  const mineBadge = findInBuddy("#bot-badge-mine");
  const needsYou = listNeedsYou();
  const mine = listMine();
  mineBadge.hidden = !countAttention();
  mineBadge.textContent = countAttention();
  const badge = findInBuddy("#bot-badge");
  badge.hidden = !needsYou.length;
  badge.textContent = needsYou.length;
  findInBuddy("#count-review").textContent = needsYou.length;
  findInBuddy("#count-attention").textContent = countAttention();
  findInBuddy("#count-mine").textContent = mine.length;
  renderMiniList(findInBuddy("#mini-review"), needsYou.slice(0, 8), "review", "Nothing needs you 🙌");
  const sortedMine = [...mine].sort((a, b) => ATTENTION_STATUSES.has(b.status) - ATTENTION_STATUSES.has(a.status));
  renderMiniList(findInBuddy("#mini-mine"), sortedMine.slice(0, 8), "mine", "No open PRs");
  if (!bubbleTimer) showBubble(buildIdleMessage(s));
  const iconHint = checkFloating() && floatLevel === "icon";
  buddyEl.title = iconHint ? `${buildIdleMessage(s)}\n${deskMode ? "Click to open the dashboard" : "Click to expand"}` : "";
  if (checkFloating()) findInBuddy(".bot-wrap").title = floatLevel === "card" ? "Open the full dashboard" : "";
}

function renderQuota(s) {
  const rl = s.rate_limit;
  const warn = findEl("#quota-warning");
  warn.hidden = !rl || rl.remaining >= QUOTA_WARN_AT;
  if (rl) {
    warn.textContent = `GitHub API budget low: ${rl.remaining} left until ${formatClock(rl.resetAt)}`;
    findEl("#quota-detail").textContent =
      `GitHub API budget: ${rl.remaining.toLocaleString()} of 5,000 points left this hour (resets at ${formatClock(rl.resetAt)}). ` +
      `Each check uses about 3, so you only run low if other tools share this token.`;
  }
}

function renderHeader(s) {
  const avatar = findEl("#viewer-avatar");
  if (s.viewer) {
    avatar.src = getSafeUrl(s.viewer.avatarUrl);
    avatar.hidden = false;
    findEl("#viewer-login").textContent = `@${s.viewer.login}`;
  }
  findEl("#poll-status").textContent = s.polling
    ? "Checking GitHub…"
    : (s.last_poll ? `Checked ${formatRelativeTime(s.last_poll)}` : "Waiting for first check");
  renderQuota(s);
  // The desk bot already floats and sends alerts.
  findEl("#btn-float").hidden = s.desk_connected;
  if (s.desk_connected) findEl("#btn-notify").hidden = true;
  else updateNotifyButton();
  const banner = findEl("#error-banner");
  banner.hidden = !s.error;
  banner.textContent = s.error ? `⚠ ${s.error}` : "";
}

function renderAll() {
  if (!state) return;
  renderHeader(state);
  renderBuddy(state);
  renderWorkspace();
  const n = listNeedsYou().length;
  document.title = n ? `(${n}) PR Buddy` : "PR Buddy";
  if (pipWindow) pipWindow.document.title = document.title;
}

/* Bubble, sound, notifications */

function showBubble(text, url) {
  findInBuddy("#bubble-text").textContent = text;
  const link = findInBuddy("#bubble-link");
  link.hidden = !url;
  if (url) link.href = getSafeUrl(url);
}

function runBubbleQueue() {
  const next = bubbleQueue.shift();
  if (!next) {
    bubbleTimer = null;
    if (state) showBubble(buildIdleMessage(state));
    if (floatLevel === "peek") setFloatLevel("icon");
    return;
  }
  const [icon] = EVENT_LABELS[next.type] || ["•"];
  showBubble(`${icon} ${next.message}: “${next.pr.title}”`, next.pr.url);
  bubbleTimer = setTimeout(runBubbleQueue, BUBBLE_MS);
}

function postToNative(message) {
  try { nativeBridge?.postMessage(message); } catch { /* not running inside the desk app */ }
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

const SOUND_LABELS = { chirp: "PR Buddy chirp" };

// macOS sounds are played by the desk app; a plain browser tab can only play the built-in chirp.
function playAlertSound(name) {
  if (name === "chirp") playChirp();
  else if (deskMode) postToNative({ type: "sound", sound: name });
  else if (dashboardBridge) dashboardBridge.previewSound(name);
  else playChirp();
}

function previewSelectedSound() {
  const name = findEl("#sound-select").value;
  const systemSoundInBrowser = name !== "chirp" && !dashboardBridge && !deskMode;
  findEl("#sound-hint").textContent = systemSoundInBrowser ? "macOS sounds play from the desk bot; this tab can only play the chirp." : "";
  playAlertSound(name);
}

function sendDesktopNotification(event) {
  const [icon, label] = EVENT_LABELS[event.type] || ["", event.type];
  if (deskMode) {
    postToNative({ type: "notify", title: `${icon} ${label}: ${event.pr.repo}#${event.pr.number}`, body: `${event.pr.title}\n${event.message}`, url: event.pr.url, id: event.id });
    return;
  }
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const note = new Notification(`${icon} ${label}: ${event.pr.repo}#${event.pr.number}`, {
    body: `${event.pr.title}\n${event.message}`,
    tag: event.id,
  });
  note.onclick = () => { window.open(getSafeUrl(event.pr.url), "_blank"); note.close(); };
}

function announceEvents(events) {
  if (!events.length) return;
  const latest = events[events.length - 1];
  if (HAPPY_EVENTS.has(latest.type)) moodOverride = { mood: "happy", until: Date.now() + 10000 };
  else if (WORRY_EVENTS.has(latest.type)) moodOverride = { mood: "worried", until: Date.now() + 10000 };
  bubbleQueue.push(...events);
  // The desk icon peeks out a speech bubble while there are updates to show.
  if (deskMode && floatLevel === "icon") setFloatLevel("peek");
  if (!bubbleTimer) runBubbleQueue();
  bounceBot();
  if (checkQuietHours()) return;
  // When the desktop bot is running it handles alerts, so browser tabs stay quiet.
  if (!deskMode && state?.desk_connected) return;
  if (settings?.sound) playAlertSound(settings.sound_name);
  if (settings?.desktop_notifications) events.slice(0, 5).forEach(sendDesktopNotification);
}

function connectStream() {
  const source = new EventSource(deskMode ? "/api/stream?client=desk" : "/api/stream");
  source.onmessage = msg => {
    const data = JSON.parse(msg.data);
    if (data.type === "state") {
      state = data.state;
      // Alert settings change in the dashboard; the desk bot must follow without a restart.
      if (state.alert_settings) settings = { ...(settings || {}), ...state.alert_settings };
      syncThemeFromServer(state);
      renderAll();
    }
    if (data.type === "events") announceEvents(data.events);
  };
  source.onerror = () => { findEl("#poll-status").textContent = "Reconnecting to PR Buddy…"; };
}

/* Floating window: icon -> card -> dashboard */

function checkFloating() {
  return Boolean(pipWindow) || miniMode || deskMode;
}

function setFloatLevel(level) {
  floatLevel = level;
  if (deskMode) {
    document.body.dataset.level = level;
    postToNative({ type: "level", level });
    if (state) renderBuddy(state);
    return;
  }
  const win = pipWindow || (miniMode ? window : null);
  if (!win) return;
  win.document.body.dataset.level = level;
  const { width, height } = FLOAT_SIZES[level];
  try { win.resizeTo(width, height); } catch { /* resizing needs a click; layout still adapts */ }
  if (state) renderBuddy(state);
}

// Bring the dashboard forward (optionally on a given tab) and tuck the floating bot back into its icon.
function openDashboard(tab) {
  if (deskMode) postToNative({ type: "open", url: tab ? `${location.origin}/?tab=${tab}` : `${location.origin}/` });
  window.focus();
  if (miniMode) window.opener?.focus();
  setFloatLevel("icon");
}

function handleFloatingClick(e) {
  if (!checkFloating()) return;
  if (deskMode) {
    // The desk bot has no card: a click goes straight to the dashboard (the bubble's "Open PR" link still works).
    // Each badge opens its own tab; the bot itself keeps whatever tab the dashboard was on.
    if (e.target.closest("a")) return;
    e.preventDefault();
    if (e.target.closest("#bot-badge")) openDashboard("others");
    else if (e.target.closest("#bot-badge-mine")) openDashboard("mine");
    else openDashboard();
    return;
  }
  if (floatLevel === "icon" || floatLevel === "peek") {
    // In peek, the bubble's own "Open PR" link still works.
    if (floatLevel === "peek" && e.target.closest("a")) return;
    e.preventDefault();
    setFloatLevel("card");
    return;
  }
  const action = e.target.closest("[data-float]")?.dataset.float;
  if (action === "icon") setFloatLevel("icon");
  else if (action === "dashboard" || e.target.closest(".bot-wrap")) openDashboard();
}

async function openFloatingBuddy() {
  if (pipWindow) { pipWindow.focus(); return; }
  if (!("documentPictureInPicture" in window)) {
    // No Document PiP (Safari/Firefox): a small popup works, but it won't stay on top.
    const { width, height } = FLOAT_SIZES.icon;
    window.open("/?mini", "pr-buddy-mini", `popup,width=${width},height=${height}`);
    return;
  }
  pipWindow = await documentPictureInPicture.requestWindow(FLOAT_SIZES.icon);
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
  setFloatLevel("icon");
  pipWindow.addEventListener("pagehide", () => {
    homeEl.append(buddyEl);
    homeEl.classList.remove("away");
    pipWindow = null;
    floatLevel = "icon";
    if (state) renderBuddy(state);
  });
}

function updateNotifyButton() {
  const btn = findEl("#btn-notify");
  if (!("Notification" in window)) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.textContent = Notification.permission === "granted" ? "🔔 Alerts on" : "🔔 Turn on alerts";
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

// The theme lives in server settings so the dashboard, floating window and desk bot match;
// localStorage only avoids a flash of the wrong theme on load.
function applySharedTheme(theme) {
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* first-paint cache only */ }
  applyTheme(theme);
  if (pipWindow) applyTheme(theme, pipWindow.document);
  if (!findEl("#theme-pop").hidden) renderThemePicker();
}

function selectTheme(theme) {
  applySharedTheme(theme);
  fetch("/api/settings", { method: "PUT", headers: CHANGE_HEADERS, body: JSON.stringify({ theme }) });
}

function syncThemeFromServer(s) {
  if (!s.theme) return;
  // One-time move of a theme picked before themes were shared.
  let migrated = true;
  try { migrated = localStorage.getItem(THEME_SYNC_KEY) === "1"; localStorage.setItem(THEME_SYNC_KEY, "1"); } catch { /* ignore */ }
  const local = getSavedTheme();
  if (!migrated && !deskMode && s.theme === "system" && local !== "system") {
    selectTheme(local);
    return;
  }
  if (s.theme !== local || document.documentElement.dataset.theme !== (s.theme === "system" ? undefined : s.theme)) applySharedTheme(s.theme);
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

function fillSettingsForm(s, eventTypes, sounds = []) {
  findEl("#sound-select").innerHTML = sounds.map(name =>
    `<option value="${escapeHtml(name)}" ${name === s.sound_name ? "selected" : ""}>${escapeHtml(SOUND_LABELS[name] || name)}</option>`).join("");
  findEl("#sound-hint").textContent = "";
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
    sound_name: getField(form, "sound_name").value,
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
  fillSettingsForm(settings, data.event_types, data.sounds);
}

async function saveSettings() {
  const status = findEl("#settings-status");
  status.textContent = "Saving…";
  const resp = await fetch("/api/settings", {
    method: "PUT",
    headers: CHANGE_HEADERS,
    body: JSON.stringify(readSettingsForm()),
  });
  if (!resp.ok) {
    const detail = await resp.json().catch(() => ({}));
    status.textContent = detail.error || `Couldn't save settings (HTTP ${resp.status})`;
    return false;
  }
  settings = (await resp.json()).settings;
  status.textContent = "";
  renderAll();
  return true;
}

/* Claude review */

function fillClaudeForm(review) {
  const form = findEl("#claude-form");
  for (const [key, value] of Object.entries(review)) {
    const field = getField(form, key);
    if (!field) continue;
    if (field.type === "checkbox") field.checked = value;
    else field.value = value;
  }
  // Known aliases pick from the list; anything else is a full model name typed under "Other".
  const picker = findEl("#model-picker");
  const known = [...picker.options].some(o => o.value === review.model && o.value !== "custom");
  picker.value = known ? review.model : "custom";
  syncModelPicker();
  findEl("#claude-status").textContent = "";
  updateCommandPreview();
}

function readClaudeForm() {
  const form = findEl("#claude-form");
  const values = Object.fromEntries([...form.elements].filter(el => el.name).map(el => {
    if (el.type === "checkbox") return [el.name, el.checked];
    if (el.type === "number") return [el.name, Number(el.value)];
    return [el.name, el.value.trim()];
  }));
  const picked = findEl("#model-picker").value;
  if (picked !== "custom") values.model = picked;
  return values;
}

function syncModelPicker() {
  const custom = findEl("#model-picker").value === "custom";
  const input = getField(findEl("#claude-form"), "model");
  input.hidden = !custom;
  if (!custom) input.value = findEl("#model-picker").value;
}

// What the button will run, so the options are easy to check before saving.
function updateCommandPreview() {
  const r = readClaudeForm();
  const parts = ["claude"];
  if (r.permission_mode) parts.push(`--permission-mode ${r.permission_mode}`);
  if (r.model) parts.push(`--model ${r.model}`);
  if (r.effort) parts.push(`--effort ${r.effort}`);
  if (r.extra_args) parts.push(r.extra_args.replace(/\s+/g, " "));
  parts.push(`"/${r.skill.replace(/^\//, "") || "SKILL"} <PR link>"`);
  findEl("#claude-command").textContent = parts.join(" ");
}

async function openClaudeSettings() {
  await loadSettings();
  fillClaudeForm(settings.claude_review);
  findEl("#claude-dialog").showModal();
}

async function saveClaudeSettings() {
  const status = findEl("#claude-status");
  status.textContent = "Saving…";
  const resp = await fetch("/api/settings", { method: "PUT", headers: CHANGE_HEADERS, body: JSON.stringify({ claude_review: readClaudeForm() }) });
  if (!resp.ok) {
    const detail = await resp.json().catch(() => ({}));
    status.textContent = detail.error || `Couldn't save (HTTP ${resp.status})`;
    return false;
  }
  settings = (await resp.json()).settings;
  renderWorkspace();
  return true;
}

// Teammates' "started reviewing" comments that are recent enough to skip the PR for; mine are listed apart.
function getActiveClaims(pr) {
  const minutes = settings?.claude_review?.claim_minutes ?? 30;
  const viewer = state?.viewer?.login;
  const recent = (pr.review_claims || []).filter(c => Date.now() - Date.parse(c.at) < minutes * 60000);
  return { others: recent.filter(c => c.login !== viewer), mine: recent.some(c => c.login === viewer) };
}

function describeClaims(claims) {
  return claims.map(c => `${c.login} (${formatRelativeTime(c.at)})`).join(", ");
}

function renderClaim(pr) {
  const { others, mine } = getActiveClaims(pr);
  if (others.length) {
    const names = others.map(c => c.login).join(", ");
    return `<span class="claim-tag" title="Started reviewing: ${escapeHtml(describeClaims(others))}">👀 ${escapeHtml(names)} reviewing</span>`;
  }
  return mine ? `<span class="claim-tag mine" title="You posted a “started reviewing” comment">👀 you're reviewing</span>` : "";
}

// Asks GitHub (fresh) whether a teammate just started; posts our comment unless they did. False = don't review.
async function claimReview(button) {
  const id = button.dataset.prId;
  let force = button.dataset.claimed === "1";
  if (force) {
    const pr = findPr(id);
    const others = pr ? getActiveClaims(pr).others : [];
    if (others.length && !confirm(`${describeClaims(others)} already started reviewing this PR.\n\nReview it anyway?`)) return false;
  }
  for (;;) {
    const resp = await fetch("/api/prs/claim", { method: "POST", headers: CHANGE_HEADERS, body: JSON.stringify({ id, force }) })
      .catch(() => null);
    const body = await resp?.json().catch(() => ({}));
    if (resp?.ok) return true;
    if (resp?.status === 409 && !force) {
      if (!confirm(`${describeClaims(body.claims || [])} just started reviewing this PR.\n\nReview it anyway?`)) return false;
      force = true;
      continue;
    }
    const reason = body?.error || "PR Buddy's server didn't answer.";
    return confirm(`Couldn't post the “started reviewing” comment, so teammates won't know you're on it.\n\n${reason}\n\nReview anyway?`);
  }
}

function findPr(id) {
  return ["to_review", "reviewed", "mine"].flatMap(key => state?.[key] || []).find(pr => pr.id === id);
}

function getReviewSkill() {
  return settings?.claude_review?.skill || "code-review";
}

function flashButton(button, label, tip) {
  const text = button.querySelector("span") || button;
  const original = [text.textContent, button.title];
  text.textContent = label;
  if (tip) button.title = tip;
  setTimeout(() => { [text.textContent, button.title] = original; button.disabled = false; }, 4000);
}

// Desk app: opens a terminal running the skill. Browser: copies the command to paste into one.
function describeReviewStart(result) {
  if (result.existing) return "Already running below";
  const where = result.mode === "panel" ? "below" : `in ${result.terminalApp}`;
  if (result.cloning) return `Cloning, then ${result.opened ? "opening Claude" : "reviewing"} ${where}`;
  if (result.opened) return `Opened ${where}`;
  return `${result.resumed ? "Resumed" : "Started"} ${where}`;
}

// Shows a label on this PR's button that survives re-renders, then clears it.
function setStartingLabel(url, label, ms = 0) {
  startingReviews.set(url, label);
  renderWorkspace();
  if (ms) setTimeout(() => { if (startingReviews.get(url) === label) { startingReviews.delete(url); renderWorkspace(); } }, ms);
}

async function startClaudeReview(button) {
  const url = button.dataset.reviewUrl;
  if (startingReviews.has(url)) return;
  const fresh = button.dataset.reviewFresh === "1";
  // Just opening Claude isn't reviewing, so it posts no "started reviewing" comment.
  if (button.dataset.open === "1" && dashboardBridge?.openClaude) {
    setStartingLabel(url, "Opening…");
    const result = await dashboardBridge.openClaude(url, fresh).catch(() => ({ ok: false, error: "The desk app didn't answer." }));
    setStartingLabel(url, result.ok ? `✓ ${describeReviewStart(result)}` : "Couldn't open Claude", 3000);
    if (!result.ok) alert(`Couldn't open Claude.\n\n${result.error}`);
    refreshResumableReviews();
    return;
  }
  setStartingLabel(url, "Checking…");
  if (!settings?.claude_review) await loadSettings().catch(() => {});
  if (!(await claimReview(button))) {
    setStartingLabel(url, "Skipped: a teammate is on it", 3000);
    return;
  }
  if (dashboardBridge?.startClaudeReview) {
    setStartingLabel(url, "Starting…");
    const result = await dashboardBridge.startClaudeReview(url, fresh).catch(() => ({ ok: false, error: "The desk app didn't answer." }));
    setStartingLabel(url, result.ok ? `✓ ${describeReviewStart(result)}` : "Couldn't start review", 3000);
    if (!result.ok) alert(`Couldn't start the Claude review.\n\n${result.error}`);
    refreshResumableReviews();
    return;
  }
  startingReviews.delete(url);
  renderWorkspace();
  const command = `claude "/${getReviewSkill()} ${url}"`;
  try {
    await navigator.clipboard.writeText(command);
    flashButton(button, "✓ Command copied", command);
  } catch {
    flashButton(button, "Copy failed", command);
  }
}

// The desk app docks its review panel over the bottom of this window; keep the page scrollable above it.
function bindReviewPanel() {
  if (!dashboardBridge?.onReviewPanel) return;
  refreshResumableReviews();
  // Sessions can disappear (e.g. deleted in Claude), so check again whenever the window comes back.
  window.addEventListener("focus", refreshResumableReviews);
  const button = findEl("#btn-reviews");
  button.addEventListener("click", () => dashboardBridge.toggleReviewPanel());
  dashboardBridge.onReviewPanel(({ open, height, count, running = 0, sessions = [] }) => {
    document.documentElement.style.setProperty("--review-panel-h", `${height}px`);
    // Always there, like VS Code's terminal toggle: with nothing open it starts a terminal.
    button.hidden = false;
    findEl("#reviews-label").textContent = !count ? "Terminal" : running ? `Terminal (${running} running)` : `Terminal (${count})`;
    button.title = !count ? "Open a terminal in your projects folder (⌃`)" : open ? "Minimize the terminal panel (⌃`)" : "Show the terminal panel (⌃`)";
    button.setAttribute("aria-pressed", String(open));
    // A PR can have a finished tab and a running one; running wins.
    const next = new Map();
    sessions.forEach(session => next.set(session.key, Boolean(next.get(session.key) || session.running)));
    const changed = next.size !== panelSessions.size || [...next].some(([key, running]) => panelSessions.get(key) !== running);
    panelSessions = next;
    if (changed) {
      renderWorkspace();
      refreshResumableReviews();
    }
  });
}

/* Wiring */

function selectTab(tab) {
  if (OLD_TABS[tab]) {
    getFilters("others").who = OLD_TABS[tab];
    tab = "others";
  }
  ui.tab = tab;
  saveUiState();
  renderWorkspace();
}

function bindFilterControls() {
  let searchTimer;
  findEl("#f-search").addEventListener("input", e => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => updateFilters({ search: e.target.value }), 150);
  });
  findEl("#f-date-field").addEventListener("change", e => updateFilters({ dateField: e.target.value }));
  findEl("#f-date-range").addEventListener("change", e => updateFilters({ dateRange: e.target.value }));
  findEl("#f-from").addEventListener("change", e => updateFilters({ from: e.target.value }));
  findEl("#f-to").addEventListener("change", e => updateFilters({ to: e.target.value }));
  findEl("#f-status").addEventListener("change", e => updateFilters({ status: e.target.value }));
  findEl("#f-hide-bots").addEventListener("change", e => updateFilters({ hideBots: e.target.checked }));
  findEl("#f-sort").addEventListener("change", e => updateFilters({ sort: e.target.value }));

  findEl(".facets").addEventListener("change", e => {
    const box = e.target.closest("[data-facet]");
    if (!box) return;
    const key = box.dataset.facet;
    const values = new Set(getFilters()[key]);
    box.checked ? values.add(box.value) : values.delete(box.value);
    updateFilters({ [key]: [...values] });
  });
  findEl(".facets").addEventListener("click", e => {
    const clear = e.target.closest("[data-clear-facet]");
    const expand = e.target.closest("[data-expand-facet]");
    if (clear) { e.preventDefault(); updateFilters({ [clear.dataset.clearFacet]: [] }); }
    if (expand) {
      ui.expanded[expand.dataset.expandFacet] = !ui.expanded[expand.dataset.expandFacet];
      saveUiState();
      renderWorkspace();
    }
  });
  findEl("#active-filters").addEventListener("click", e => {
    const chip = e.target.closest("[data-remove-filter]");
    if (chip) removeFilter(chip.dataset.removeFilter);
  });
  const clearAll = () => { ui.filters[ui.tab] = { ...DEFAULT_FILTERS, sort: getFilters().sort, who: getFilters().who }; saveUiState(); renderWorkspace(); };
  findEl("#btn-clear-filters").addEventListener("click", clearAll);
  findEl("#f-who").addEventListener("click", e => {
    const btn = e.target.closest("[data-who]");
    if (btn) updateFilters({ who: btn.dataset.who });
  });
  findEl(".workspace").addEventListener("click", e => {
    if (e.target.closest('[data-action="clear-filters"]')) clearAll();
    const showButton = e.target.closest("[data-show-review]");
    if (showButton) return dashboardBridge?.showReview(showButton.dataset.showReview);
    const reviewButton = e.target.closest(".claude-review, .claude-action");
    if (reviewButton && !reviewButton.disabled) startClaudeReview(reviewButton);
    return undefined;
  });
}

function bindUi() {
  findEl("#btn-float").addEventListener("click", openFloatingBuddy);
  findEl("#btn-preview-sound").addEventListener("click", previewSelectedSound);
  buddyEl.addEventListener("click", handleFloatingClick);
  bindDashboardBot();
  findEl("#btn-notify").addEventListener("click", requestNotifications);
  findEl("#btn-refresh").addEventListener("click", () => fetch("/api/refresh", { method: "POST", headers: CHANGE_HEADERS }));
  findEl("#btn-clear").addEventListener("click", () => {
    // It sits next to "Clear filters" and can't be undone, so ask first.
    const n = state?.events.length || 0;
    if (confirm(`Delete all ${n} activity entries? This can't be undone.`)) fetch("/api/events/clear", { method: "POST", headers: CHANGE_HEADERS });
  });
  findEl("#btn-theme").addEventListener("click", e => { e.stopPropagation(); toggleThemePicker(); });
  findEl("#theme-pop").addEventListener("click", e => {
    const opt = e.target.closest("[data-theme-id]");
    if (opt) selectTheme(opt.dataset.themeId);
  });
  document.addEventListener("click", e => { if (!e.target.closest(".theme-menu")) toggleThemePicker(false); });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") toggleThemePicker(false);
    // "/" jumps to search, like GitHub.
    if (e.key === "/" && !e.target.closest("input, textarea, select")) { e.preventDefault(); findEl("#f-search").focus(); }
  });
  findEl("#btn-settings").addEventListener("click", async () => {
    await loadSettings();
    if (state) renderQuota(state);
    findEl("#settings-dialog").showModal();
  });
  findEl("#btn-claude").addEventListener("click", openClaudeSettings);
  findEl("#claude-form").addEventListener("input", updateCommandPreview);
  findEl("#model-picker").addEventListener("change", () => {
    syncModelPicker();
    if (findEl("#model-picker").value === "custom") getField(findEl("#claude-form"), "model").focus();
    updateCommandPreview();
  });
  findEl("#claude-form").addEventListener("submit", async e => {
    if (e.submitter?.value !== "save") return;
    e.preventDefault();
    if (await saveClaudeSettings()) findEl("#claude-dialog").close();
  });
  findEl("#settings-form").addEventListener("submit", async e => {
    if (e.submitter?.value !== "save") return;
    e.preventDefault();
    if (await saveSettings()) findEl("#settings-dialog").close();
  });
  document.querySelectorAll("[data-tab]").forEach(btn => btn.addEventListener("click", () => selectTab(btn.dataset.tab)));
  document.querySelectorAll("[data-jump]").forEach(btn => btn.addEventListener("click", () => {
    selectTab(btn.dataset.jump);
    if (checkFloating()) openDashboard(btn.dataset.jump);
    else findEl(".workspace").scrollIntoView({ behavior: "smooth" });
  }));
  bindFilterControls();
  // Unlock audio on first interaction so chirps can play later.
  document.addEventListener("click", () => { audioCtx ||= new AudioContext(); }, { once: true });
}

// In the desk app's dashboard window, the sidebar bot sends you back to the floating bot.
function bindDashboardBot() {
  bindReviewPanel();
  if (!dashboardBridge || deskMode) return;
  const bot = findInBuddy(".bot-wrap");
  bot.classList.add("to-desk");
  bot.title = "Minimize the dashboard and bring back the floating bot";
  bot.addEventListener("click", () => dashboardBridge.showBot());
}

function applyMiniMode() {
  if (!miniMode && !deskMode) return;
  document.body.classList.add("pip", "mini");
  if (deskMode) document.body.classList.add("desk");
  document.body.dataset.level = floatLevel;
}

// Commands from the desk app: which side has room for the bubble/card, or a level change from its menu.
function listenToDeskApp() {
  nativeBridge?.onCommand?.(cmd => {
    if (cmd.type === "side") document.body.dataset.side = cmd.side;
    if (cmd.type === "level") setFloatLevel(cmd.level);
  });
}

// Only the visible parts of the desk bot catch the mouse; the rest is click-through.
const SOLID_SELECTOR = ".bot-wrap, .bubble";

function bindDeskClickThrough() {
  if (!deskMode) return;
  let solid = false;
  const setSolid = value => {
    if (value === solid) return;
    solid = value;
    postToNative({ type: "solid", value });
  };
  // With click-through on, the desk app still forwards mouse moves so we can tell where the pointer is.
  document.addEventListener("mousemove", e => {
    setSolid(Boolean(e.target.closest(SOLID_SELECTOR)) || deskDragging);
  });
  document.addEventListener("mouseleave", () => { if (!deskDragging) setSolid(false); });
}

let deskDragging = false;

// The desk window has no title bar, so dragging the bot moves the window.
function bindDeskDrag() {
  if (!deskMode) return;
  let start = null;
  let dragging = false;
  let suppressClick = false;
  buddyEl.addEventListener("pointerdown", e => {
    if (e.button === 0 && !e.target.closest(".buddy-lists, a, button")) start = { x: e.screenX, y: e.screenY, id: e.pointerId };
  });
  buddyEl.addEventListener("pointermove", e => {
    if (!start) return;
    if (!dragging && Math.hypot(e.screenX - start.x, e.screenY - start.y) > DRAG_THRESHOLD_PX) {
      dragging = true;
      deskDragging = true;
      // Capture only once dragging, so ordinary clicks keep their real target.
      buddyEl.setPointerCapture(start.id);
      postToNative({ type: "drag-start" });
    }
    if (dragging) postToNative({ type: "drag-move" });
  });
  buddyEl.addEventListener("pointerup", () => {
    if (dragging) {
      postToNative({ type: "drag-end" });
      // Swallow only the click that ends this drag.
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 50);
    }
    start = null;
    dragging = false;
    deskDragging = false;
  });
  buddyEl.addEventListener("click", e => {
    if (!suppressClick) return;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);
}

function applyTabFromUrl() {
  const tab = new URLSearchParams(location.search).get("tab");
  if (OLD_TABS[tab]) getFilters("others").who = OLD_TABS[tab];
  const resolved = OLD_TABS[tab] ? "others" : tab;
  if (["others", "mine", "activity"].includes(resolved)) { ui.tab = resolved; saveUiState(); }
}

function collapseFacetsOnSmallScreens() {
  if (matchMedia("(max-width: 860px)").matches) document.querySelectorAll(".facet").forEach(d => { d.open = false; });
}

applyMiniMode();
applyTabFromUrl();
bindDeskDrag();
bindDeskClickThrough();
listenToDeskApp();
collapseFacetsOnSmallScreens();
bindUi();
updateNotifyButton();
loadSettings().catch(() => {});
connectStream();
setInterval(renderAll, 30000);
