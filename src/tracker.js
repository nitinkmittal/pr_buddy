// Compares one GitHub check with the last to decide what's worth an alert.
const crypto = require("node:crypto");

const FAILED_CHECKS = new Set(["FAILURE", "ERROR"]);
const REVIEW_EVENT_TYPES = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented" };
const REVIEW_VERBS = { approved: "approved", changes_requested: "requested changes on", commented: "reviewed" };

function createEvent(type, pr, message) {
  const fields = ["id", "number", "title", "url", "repo", "author"];
  return {
    id: crypto.randomUUID().replace(/-/g, ""),
    type,
    message,
    at: new Date().toISOString(),
    pr: Object.fromEntries(fields.map(k => [k, pr[k] ?? null])),
  };
}

function indexById(prs) {
  return new Map(prs.map(pr => [pr.id, pr]));
}

function buildReviewListEvents(prev, curr) {
  const events = [];
  const before = indexById(prev);
  const after = indexById(curr);
  for (const [id, pr] of after) {
    const old = before.get(id);
    if (!old) events.push(createEvent("review_requested", pr, `${pr.author} requested your review`));
    else if (old.head_sha && pr.head_sha !== old.head_sha) events.push(createEvent("new_commits", pr, `${pr.author} pushed new commits`));
  }
  for (const [id, pr] of before) {
    if (!after.has(id)) events.push(createEvent("review_request_cleared", pr, "No longer waiting on your review"));
  }
  return events;
}

// PRs I've already reviewed: tell me when the author pushes again, so I know to take another look.
function buildReviewedEvents(prev, curr) {
  const before = indexById(prev);
  return curr.filter(pr => {
    const old = before.get(pr.id);
    return old && old.head_sha && pr.head_sha !== old.head_sha;
  }).map(pr => createEvent("new_commits", pr, `${pr.author} pushed new commits after your review`));
}

function buildNewReviewEvents(old, pr, viewer) {
  const seen = new Set(old.reviews.map(r => `${r.author}\n${r.submitted_at}`));
  const events = [];
  for (const review of pr.reviews) {
    if (seen.has(`${review.author}\n${review.submitted_at}`) || review.author === viewer) continue;
    const type = REVIEW_EVENT_TYPES[review.state];
    if (type) events.push(createEvent(type, pr, `${review.author} ${REVIEW_VERBS[type]} your PR`));
  }
  return events;
}

function buildMineEvents(prev, curr, viewer) {
  const events = [];
  const before = indexById(prev);
  for (const pr of curr) {
    const old = before.get(pr.id);
    if (!old) continue;
    const reviewEvents = buildNewReviewEvents(old, pr, viewer);
    events.push(...reviewEvents);
    const newComments = pr.comments - old.comments;
    if (newComments > 0 && !reviewEvents.length) {
      events.push(createEvent("commented", pr, `${newComments} new comment${newComments > 1 ? "s" : ""} on your PR`));
    }
    if (FAILED_CHECKS.has(pr.checks) && !FAILED_CHECKS.has(old.checks)) events.push(createEvent("checks_failed", pr, "CI checks are failing"));
    else if (pr.checks === "SUCCESS" && old.checks !== "SUCCESS") events.push(createEvent("checks_passed", pr, "All CI checks passed"));
    if (pr.mergeable === "CONFLICTING" && old.mergeable !== "CONFLICTING") events.push(createEvent("merge_conflict", pr, "Your PR has merge conflicts"));
  }
  return events;
}

function listRemovedPrs(prev, curr) {
  const after = indexById(curr);
  return prev.filter(pr => !after.has(pr.id));
}

function buildClosedEvents(removed, states) {
  return removed.flatMap(pr => {
    if (states[pr.id] === "MERGED") return [createEvent("pr_merged", pr, "Your PR was merged 🎉")];
    if (states[pr.id] === "CLOSED") return [createEvent("pr_closed", pr, "Your PR was closed")];
    return [];
  });
}

// GitHub reports UNKNOWN while recomputing mergeability; keep the last known value.
function carryUnknownMergeable(prev, curr) {
  const before = indexById(prev);
  for (const pr of curr) {
    const old = before.get(pr.id);
    if (pr.mergeable === "UNKNOWN" && old) pr.mergeable = old.mergeable;
  }
  return curr;
}

// Keeps PRs that vanished for up to `grace` checks; GitHub search sometimes drops results.
function carryMissingPrs(prev, curr, grace = 1) {
  const seen = new Set(curr.map(pr => pr.id));
  const carried = prev
    .filter(pr => !seen.has(pr.id) && (pr.missing_polls || 0) < grace)
    .map(pr => ({ ...pr, missing_polls: (pr.missing_polls || 0) + 1 }));
  return [...curr, ...carried];
}

// Single headline status for one of the viewer's PRs.
function resolvePrStatus(pr) {
  if (pr.is_draft) return "draft";
  if (pr.mergeable === "CONFLICTING") return "conflict";
  if (FAILED_CHECKS.has(pr.checks)) return "checks_failing";
  if (pr.review_decision === "CHANGES_REQUESTED") return "changes_requested";
  if (pr.review_decision === "APPROVED") return "approved";
  if (pr.pending_reviewers?.length) return "waiting_review";
  return "open";
}

module.exports = {
  createEvent, indexById, buildReviewListEvents, buildReviewedEvents, buildMineEvents, listRemovedPrs,
  buildClosedEvents, carryUnknownMergeable, carryMissingPrs, resolvePrStatus,
};
