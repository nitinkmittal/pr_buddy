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
const { ATTENTION_STATUSES, TROUBLE_STATUSES, DEFAULT_FILTERS } = PrBuddyLogic;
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
const QUOTA_WARN_AT = 500;
const FACET_PREVIEW = 6;
// [id, name, bg, accent]; swatch colours mirror themes.css.
const THEMES = {
  dark: [["night", "Night shift", "#14161d", "#8d95ff"], ["deepsea", "Deep sea", "#0d191e", "#4fd1c5"], ["ember", "Ember", "#19130f", "#f0a04b"]],
  light: [["daylight", "Daylight", "#f3f5f8", "#3552f2"], ["meadow", "Meadow", "#eef3ea", "#2b7f52"], ["lilac", "Lilac", "#f5f1fa", "#7b45cf"]],
};
const DATE_RANGE_LABELS = { 1: "in the last 24 hours", 7: "in the last 7 days", 30: "in the last 30 days", older7: "more than 7 days ago" };
const STATUS_FILTER_LABELS = { needs_me: "Needs me", waiting_review: "Awaiting review", approved: "Ready to merge", trouble: "Needs fixing", draft: "Draft" };

let state = null;
let settings = null;
let moodOverride = null;
let bubbleQueue = [];
let bubbleTimer = null;
// "dashboard" (an editor tab) or "sidebar" (the bot in PR Buddy's side bar).
const layout = document.body.dataset.layout;
const vscodeApi = acquireVsCodeApi();
const pendingCalls = new Map();
let nextCallId = 1;
// Filters are shared by every PR Buddy view (and the status bar count); the open tab is per view.
let ui = { tab: "others", filters: {}, expanded: {}, ...(vscodeApi.getState() || {}) };

const findEl = (sel, root = document) => root.querySelector(sel);
const buddyEl = findEl("#buddy");
const findInBuddy = sel => buddyEl.querySelector(sel);

// Calls that wait on GitHub or a clone get longer to answer.
const SLOW_CALLS = new Set(["claim", "startReview", "refresh", "signIn"]);

// Asks the extension to do something and resolves with its answer, or null if it never answers.
function callExtension(type, payload = {}) {
  const id = nextCallId++;
  vscodeApi.postMessage({ type, id, ...payload });
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingCalls.delete(id);
      showMessage("PR Buddy isn't answering this page. Close this tab and open the dashboard again, or reload the window.");
      resolve(null);
    }, SLOW_CALLS.has(type) ? 90000 : 8000);
    pendingCalls.set(id, result => { clearTimeout(timer); resolve(result); });
  });
}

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

const listNeedsYou = () => PrBuddyLogic.listNeedsYou(state, ui);
const listMine = () => PrBuddyLogic.listMine(state, ui);
const countAttention = () => PrBuddyLogic.countAttention(state, ui);
const getOthersPrs = () => PrBuddyLogic.getOthersPrs(state);
const describeMyReview = pr => PrBuddyLogic.describeMyReview(pr, state?.viewer?.login);
const checkItemMatch = (item, f, tab, skip) => PrBuddyLogic.checkItemMatch(item, f, tab, state?.viewer?.login, skip);
const { checkWhoMatch, getAgeDays } = PrBuddyLogic;

/* UI state */

function saveUiState() {
  vscodeApi.setState(ui);
  callExtension("saveUi", { ui: { filters: ui.filters, expanded: ui.expanded } });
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

function getTabItems(tab) {
  if (!state) return [];
  if (tab === "others") return getOthersPrs();
  if (tab === "mine") return state.mine;
  return state.events.map(e => ({ ...e.pr, event: e, created_at: e.at, updated_at: e.at, is_bot: false }));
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
    <div><a class="pr-title" href="${escapeHtml(getSafeUrl(pr.url))}" title="${escapeHtml(pr.title)}"><span class="pr-title-text">${escapeHtml(pr.title)}</span><span class="num">#${escapeHtml(pr.number)}</span></a>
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

// PR URLs whose earlier Claude session can be resumed.
let resumableReviews = new Set();
// PR URL -> "here" while its review terminal is open in this window, "elsewhere" if in another VS Code window.
let panelSessions = new Map();
// PR URL -> label shown while a review is starting, so a re-render can't reset the button mid-start.
const startingReviews = new Map();

// One line of Claude actions per PR: review (posts "started reviewing"), or just open Claude there.
function renderClaudeLine(pr) {
  const starting = startingReviews.get(pr.url);
  const line = inner => `<div class="claude-line">${inner}</div>`;
  if (starting) return line(`<button type="button" class="claude-review" disabled>${CLAUDE_MARK}<span>${escapeHtml(starting)}</span></button>`);
  if (panelSessions.get(pr.url) === "elsewhere") {
    return line(`<span class="claim-tag mine" title="Switch to that window to see Claude's terminal">${CLAUDE_MARK} Claude is reviewing this in another VS Code window</span>`);
  }
  if (panelSessions.get(pr.url)) {
    return line(`<button type="button" class="claude-review running" data-show-review="${escapeHtml(getSafeUrl(pr.url))}" title="Bring this PR's Claude terminal forward">${CLAUDE_MARK}<span>Show Claude</span></button>`
      + `<span class="claude-note">open in a terminal</span>`);
  }
  const claimed = getActiveClaims(pr).others.length > 0;
  const data = `data-review-url="${escapeHtml(getSafeUrl(pr.url))}" data-pr-id="${escapeHtml(pr.id)}" data-claimed="${claimed ? 1 : 0}"`;
  // A teammate is on it: still offered, but quieter and it asks first.
  const primary = (label, tip, extra = "") => `<button type="button" class="claude-review${claimed ? " claimed" : ""}" ${data} ${extra} title="${tip}">${CLAUDE_MARK}<span>${claimed ? "Review anyway" : label}</span></button>`;
  const action = (label, tip, extra) => `<button type="button" class="link claude-action" ${data} ${extra} title="${tip}">${label}</button>`;
  if (!resumableReviews.has(pr.url)) {
    return line(renderClaim(pr) + primary("Review with Claude", "Start a Claude review of this PR"));
  }
  return line(renderClaim(pr) + primary("Re-review", "Resume your earlier Claude session for this PR and review it again")
    + action("Open review", "Open your earlier Claude session for this PR without reviewing again", 'data-open="1"')
    + action("New review", "Start a new Claude session and review this PR from scratch", 'data-review-fresh="1"'));
}

async function refreshResumableReviews() {
  const urls = (await callExtension("listResumable")) || [];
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
      <a href="${escapeHtml(getSafeUrl(e.pr.url))}">${escapeHtml(formatRepo(e.pr.repo))}#${escapeHtml(e.pr.number)} ${escapeHtml(e.pr.title)}</a></div>
    <span class="when" title="${new Date(e.at).toLocaleString()}">${formatRelativeTime(e.at)}</span></li>`;
}

function renderMiniRow(pr, kind) {
  const meta = kind === "mine"
    ? `<span class="chip ${escapeHtml(pr.status)}">${escapeHtml(STATUS_LABELS[pr.status] || pr.status)}</span>`
    : `<span>${escapeHtml(pr.author)}</span><span>${formatRelativeTime(pr.created_at)}</span>`;
  return `<li><a href="${escapeHtml(getSafeUrl(pr.url))}" title="${escapeHtml(pr.title)}">${escapeHtml(pr.title)}</a>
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
  if (s.error || !s.signed_in) return "dizzy";
  if (moodOverride && Date.now() < moodOverride.until) return moodOverride.mood;
  if (s.mine.some(pr => TROUBLE_STATUSES.has(pr.status))) return "worried";
  if (listNeedsYou().length) return "alert";
  return checkQuietHours() ? "sleepy" : "chill";
}

// The counts sit right below the bubble, so it points at one PR instead of repeating them.
function buildIdleMessage(s) {
  if (!s.signed_in) return { text: "Sign in to GitHub and I'll start watching your PRs." };
  if (s.error) return { text: `I can't reach GitHub: ${s.error}` };
  if (!s.last_poll) return { text: "Checking GitHub…" };
  const oldest = [...listNeedsYou()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0];
  if (oldest) return { text: `Waiting longest: “${oldest.title}”, opened ${formatRelativeTime(oldest.created_at)}`, url: oldest.url };
  const mine = listMine().find(pr => ATTENTION_STATUSES.has(pr.status));
  if (mine) return { text: `Yours needs you: “${mine.title}”`, url: mine.url };
  return { text: "All clear. Nothing needs you right now ✨" };
}

function showIdleBubble(s) {
  const { text, url } = buildIdleMessage(s);
  showBubble(text, url);
}

function renderBuddy(s) {
  const mood = resolveMood(s);
  buddyEl.dataset.mood = mood;
  findEl(".mouth", buddyEl).setAttribute("d", MOUTHS[mood]);
  const needsYou = listNeedsYou();
  const mine = listMine();
  const attention = countAttention();
  const mineBadge = findInBuddy("#bot-badge-mine");
  mineBadge.hidden = !attention;
  mineBadge.textContent = attention;
  const badge = findInBuddy("#bot-badge");
  badge.hidden = !needsYou.length;
  badge.textContent = needsYou.length;
  findInBuddy("#count-review").textContent = needsYou.length;
  findInBuddy("#count-attention").textContent = attention;
  findInBuddy("#count-mine").textContent = mine.length;
  renderMiniList(findInBuddy("#mini-review"), needsYou.slice(0, 8), "review", "Nothing needs you 🙌");
  const sortedMine = [...mine].sort((a, b) => ATTENTION_STATUSES.has(b.status) - ATTENTION_STATUSES.has(a.status));
  renderMiniList(findInBuddy("#mini-mine"), sortedMine.slice(0, 8), "mine", "No open PRs");
  findInBuddy("[data-action='sign-in']").hidden = s.signed_in;
  if (!bubbleTimer) showIdleBubble(s);
}

function renderQuota(s) {
  const rl = s.rate_limit;
  const warn = findEl("#quota-warning");
  warn.hidden = !rl || rl.remaining >= QUOTA_WARN_AT;
  if (rl) {
    warn.textContent = `GitHub API budget low: ${rl.remaining} left until ${formatClock(rl.resetAt)}`;
    findEl("#quota-detail").textContent =
      `GitHub API budget: ${rl.remaining.toLocaleString()} of 5,000 points left this hour (resets at ${formatClock(rl.resetAt)}). ` +
      `Each check uses about 3, so you only run low if other tools share your GitHub sign-in.`;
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
  const banner = findEl("#error-banner");
  banner.hidden = s.signed_in && !s.error;
  banner.innerHTML = !s.signed_in
    ? `PR Buddy needs your GitHub sign-in to watch your PRs. <button class="primary" data-action="sign-in">Sign in to GitHub</button>`
    : (s.error ? `⚠ ${escapeHtml(s.error)}` : "");
}

function renderAll() {
  if (!state) return;
  renderHeader(state);
  renderBuddy(state);
  renderWorkspace();
}

/* Bubble and events */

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
    if (state) showIdleBubble(state);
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

// Notifications and sounds come from the extension; the bot just reacts.
function announceEvents(events) {
  if (!events.length) return;
  const latest = events[events.length - 1];
  if (HAPPY_EVENTS.has(latest.type)) moodOverride = { mood: "happy", until: Date.now() + 10000 };
  else if (WORRY_EVENTS.has(latest.type)) moodOverride = { mood: "worried", until: Date.now() + 10000 };
  bubbleQueue.push(...events);
  if (!bubbleTimer) runBubbleQueue();
  bounceBot();
}

// Webviews can't show alert() or confirm(), so a small dialog of our own asks instead.
function askConfirm(text, okLabel = "OK", cancelLabel = "Cancel") {
  const dialog = findEl("#confirm-dialog");
  findEl("#confirm-text").textContent = text;
  findEl("#confirm-ok").textContent = okLabel;
  findEl("#confirm-cancel").textContent = cancelLabel;
  findEl("#confirm-cancel").hidden = !cancelLabel;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true }));
}

function showMessage(text) {
  return askConfirm(text, "OK", "");
}

function openDashboard(tab) {
  if (layout === "dashboard") {
    if (tab) selectTab(tab);
    return;
  }
  callExtension("openDashboard", { tab });
}

/* Themes */

function applyTheme(theme) {
  if (!theme || theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

function renderThemePicker() {
  const current = state?.theme || "system";
  const renderOption = ([id, name, bg, accent]) =>
    `<button class="theme-opt" role="menuitemradio" aria-checked="${id === current}" data-theme-id="${id}">
      <span class="swatch" style="background:${bg}"><i style="background:${accent}"></i></span>${name}</button>`;
  findEl("#theme-pop").innerHTML =
    `<button class="theme-opt system" role="menuitemradio" aria-checked="${current === "system"}" data-theme-id="system">
      <span class="swatch" style="background:linear-gradient(135deg,#f3f5f8 50%,#14161d 50%)"></span>Match VS Code</button>
    <h4>Dark</h4>${THEMES.dark.map(renderOption).join("")}
    <h4>Light</h4>${THEMES.light.map(renderOption).join("")}`;
}

function selectTheme(theme) {
  applyTheme(theme);
  if (state) state.theme = theme;
  if (!findEl("#theme-pop").hidden) renderThemePicker();
  callExtension("saveSettings", { update: { theme } });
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
    `<option value="${escapeHtml(name)}" ${name === s.sound_name ? "selected" : ""}>${escapeHtml(name)}</option>`).join("");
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
  const data = await callExtension("getSettings");
  if (!data?.settings) throw new Error("PR Buddy didn't send its settings.");
  settings = data.settings;
  fillSettingsForm(settings, data.event_types, data.sounds);
}

async function saveSettings() {
  const status = findEl("#settings-status");
  status.textContent = "Saving…";
  const result = await callExtension("saveSettings", { update: readSettingsForm() });
  if (result?.error || !result?.settings) {
    status.textContent = result?.error || "Couldn't save settings";
    return false;
  }
  settings = result.settings;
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
  const result = await callExtension("saveSettings", { update: { claude_review: readClaudeForm() } });
  if (result?.error || !result?.settings) {
    status.textContent = result?.error || "Couldn't save";
    return false;
  }
  settings = result.settings;
  renderWorkspace();
  return true;
}

// Teammates' "started reviewing" comments that are recent enough to skip the PR for.
function getActiveClaims(pr) {
  const minutes = settings?.claude_review?.claim_minutes ?? 30;
  const viewer = state?.viewer?.login;
  const recent = (pr.review_claims || []).filter(c => Date.now() - Date.parse(c.at) < minutes * 60000);
  return { others: recent.filter(c => c.login !== viewer) };
}

function describeClaims(claims) {
  return claims.map(c => `${c.login} (${formatRelativeTime(c.at)})`).join(", ");
}

// Your own review shows as "Show Claude" while its terminal is open, so only teammates get a tag.
function renderClaim(pr) {
  const { others } = getActiveClaims(pr);
  if (!others.length) return "";
  const names = others.map(c => c.login).join(", ");
  return `<span class="claim-tag" title="Started reviewing: ${escapeHtml(describeClaims(others))}">👀 ${escapeHtml(names)} reviewing</span>`;
}

// Asks GitHub (fresh) whether a teammate just started; posts our comment unless they did. False = don't review.
async function claimReview(button) {
  const id = button.dataset.prId;
  let force = button.dataset.claimed === "1";
  if (force) {
    const pr = findPr(id);
    const others = pr ? getActiveClaims(pr).others : [];
    if (others.length && !(await askConfirm(`${describeClaims(others)} already started reviewing this PR. Review it anyway?`, "Review anyway"))) return false;
  }
  for (;;) {
    const result = await callExtension("claim", { prId: id, force });
    if (result?.status === "ok") return true;
    if (result?.status === "elsewhere") {
      await showMessage("Claude is already reviewing this PR in another VS Code window. Switch to that window to continue.");
      return false;
    }
    if (result?.status === "claimed" && !force) {
      if (!(await askConfirm(`${describeClaims(result.claims || [])} just started reviewing this PR. Review it anyway?`, "Review anyway"))) return false;
      force = true;
      continue;
    }
    const reason = result?.error || "PR Buddy didn't answer.";
    return askConfirm(`Couldn't post the “started reviewing” comment, so teammates won't know you're on it. ${reason}`, "Review anyway");
  }
}

function findPr(id) {
  return ["to_review", "reviewed", "mine"].flatMap(key => state?.[key] || []).find(pr => pr.id === id);
}

function describeReviewStart(result) {
  if (result.existing) return "Already open";
  const where = result.mode === "editor" ? "in an editor tab" : "in the terminal";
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
  if (button.dataset.open === "1") {
    setStartingLabel(url, "Opening…");
    const result = (await callExtension("startReview", { url, fresh, run: false })) || { ok: false, error: "PR Buddy didn't answer." };
    setStartingLabel(url, result.ok ? `✓ ${describeReviewStart(result)}` : "Couldn't open Claude", 3000);
    if (!result.ok) showMessage(`Couldn't open Claude. ${result.error}`);
    refreshResumableReviews();
    return;
  }
  setStartingLabel(url, "Checking…");
  if (!settings?.claude_review) await loadSettings().catch(() => {});
  if (!(await claimReview(button))) {
    setStartingLabel(url, "Skipped", 3000);
    return;
  }
  setStartingLabel(url, "Starting…");
  const result = (await callExtension("startReview", { url, fresh })) || { ok: false, error: "PR Buddy didn't answer." };
  setStartingLabel(url, result.ok ? `✓ ${describeReviewStart(result)}` : "Couldn't start review", 3000);
  if (!result.ok) showMessage(`Couldn't start the Claude review. ${result.error}`);
  refreshResumableReviews();
}

/* Wiring */

function selectTab(tab) {
  if (!["others", "mine", "activity"].includes(tab)) return;
  ui.tab = tab;
  vscodeApi.setState(ui);
  renderWorkspace();
}

function applySessions(sessions = []) {
  // A terminal in this window wins over the same PR open in another window.
  const next = new Map();
  sessions.filter(session => session.running).forEach(session => {
    if (next.get(session.key) !== "here") next.set(session.key, session.elsewhere ? "elsewhere" : "here");
  });
  const changed = next.size !== panelSessions.size || [...next].some(([key, running]) => panelSessions.get(key) !== running);
  panelSessions = next;
  if (changed) {
    renderWorkspace();
    refreshResumableReviews();
  }
}

function receiveState(next) {
  state = next;
  applyTheme(state.theme);
  renderAll();
}

function receiveMessage(message) {
  if (message?.type === "reply") {
    pendingCalls.get(message.id)?.(message.result);
    pendingCalls.delete(message.id);
  } else if (message?.type === "state") {
    receiveState(message.state);
  } else if (message?.type === "events") {
    announceEvents(message.events);
  } else if (message?.type === "ui") {
    ui = { ...ui, filters: message.ui?.filters || {}, expanded: message.ui?.expanded || {} };
    vscodeApi.setState(ui);
    renderAll();
  } else if (message?.type === "reviews") {
    applySessions(message.sessions);
  } else if (message?.type === "tab") {
    selectTab(message.tab);
  }
}

// Web links open in your browser; the page itself never navigates.
function handleLinkClick(e) {
  const link = e.target.closest("a[href]");
  if (!link) return;
  e.preventDefault();
  if (/^https?:/.test(link.href)) callExtension("openUrl", { url: link.href });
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
    if (showButton) return callExtension("showReview", { url: showButton.dataset.showReview });
    const reviewButton = e.target.closest(".claude-review, .claude-action");
    if (reviewButton && !reviewButton.disabled) startClaudeReview(reviewButton);
    return undefined;
  });
}

function bindUi() {
  window.addEventListener("message", e => receiveMessage(e.data));
  document.addEventListener("click", handleLinkClick);
  findEl("#btn-preview-sound").addEventListener("click", () => callExtension("previewSound", { name: findEl("#sound-select").value }));
  findEl("#btn-refresh").addEventListener("click", () => callExtension("refresh"));
  findEl("#btn-clear").addEventListener("click", async () => {
    // It sits next to "Clear filters" and can't be undone, so ask first.
    const n = state?.events.length || 0;
    if (await askConfirm(`Delete all ${n} activity entries? This can't be undone.`, "Delete")) callExtension("clearEvents");
  });
  document.addEventListener("click", e => {
    const action = e.target.closest("[data-action]")?.dataset.action;
    if (action === "sign-in") callExtension("signIn");
    if (action === "check-now") callExtension("refresh");
    if (action === "open-dashboard") openDashboard();
  });
  findInBuddy(".bot-wrap").addEventListener("click", () => openDashboard());
  findEl("#btn-theme").addEventListener("click", e => { e.stopPropagation(); toggleThemePicker(); });
  findEl("#theme-pop").addEventListener("click", e => {
    const opt = e.target.closest("[data-theme-id]");
    if (opt) selectTheme(opt.dataset.themeId);
  });
  document.addEventListener("click", e => { if (!e.target.closest(".theme-menu")) toggleThemePicker(false); });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") toggleThemePicker(false);
    // "/" jumps to search, like GitHub.
    if (e.key === "/" && layout === "dashboard" && !e.target.closest("input, textarea, select")) { e.preventDefault(); findEl("#f-search").focus(); }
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
    if (layout === "sidebar") return openDashboard(btn.dataset.jump);
    selectTab(btn.dataset.jump);
    return findEl(".workspace").scrollIntoView({ behavior: "smooth" });
  }));
  bindFilterControls();
  // Sessions can disappear (e.g. deleted in Claude), so check again whenever the page comes back.
  window.addEventListener("focus", refreshResumableReviews);
}

function collapseFacetsOnSmallScreens() {
  if (matchMedia("(max-width: 860px)").matches) document.querySelectorAll(".facet").forEach(d => { d.open = false; });
}

async function startDashboard() {
  bindUi();
  collapseFacetsOnSmallScreens();
  const startTab = document.body.dataset.startTab;
  if (startTab) selectTab(startTab);
  const initial = await callExtension("ready");
  ui = { ...ui, filters: initial.ui?.filters || {}, expanded: initial.ui?.expanded || {} };
  resumableReviews = new Set(initial.resumable || []);
  applySessions(initial.sessions);
  receiveState(initial.state);
  loadSettings().then(renderAll).catch(() => {});
  setInterval(renderAll, 30000);
}

startDashboard();
