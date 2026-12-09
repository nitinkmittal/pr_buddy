const test = require("node:test");
const assert = require("node:assert");
const { buildPr } = require("./test-helpers");
const {
  buildClosedEvents, buildMineEvents, buildReviewListEvents, carryMissingPrs, carryUnknownMergeable, listRemovedPrs, resolvePrStatus,
} = require("./tracker");

const getTypes = events => events.map(e => e.type);

test("new review request and cleared request", () => {
  assert.deepStrictEqual(getTypes(buildReviewListEvents([buildPr("A")], [buildPr("B")])).sort(), ["review_request_cleared", "review_requested"]);
});

test("new commits on a PR under review", () => {
  assert.deepStrictEqual(getTypes(buildReviewListEvents([buildPr("P", { head_sha: "aaa" })], [buildPr("P", { head_sha: "bbb" })])), ["new_commits"]);
});

test("an unchanged review list is quiet", () => {
  assert.deepStrictEqual(buildReviewListEvents([buildPr()], [buildPr()]), []);
});

test("review events skip my own reviews", () => {
  const old = buildPr("P", { author: "me" });
  const next = buildPr("P", { author: "me", reviews: [
    { author: "bob", state: "APPROVED", submitted_at: "t1" },
    { author: "me", state: "COMMENTED", submitted_at: "t2" },
  ] });
  const events = buildMineEvents([old], [next], "me");
  assert.deepStrictEqual(getTypes(events), ["approved"]);
  assert.ok(events[0].message.includes("bob"));
});

test("more comments without a review is a comment event", () => {
  const events = buildMineEvents([buildPr("P", { comments: 1 })], [buildPr("P", { comments: 3 })], "me");
  assert.deepStrictEqual(getTypes(events), ["commented"]);
  assert.ok(events[0].message.startsWith("2 new comments"));
});

test("checks and conflict transitions", () => {
  const old = buildPr("P", { checks: "PENDING", mergeable: "MERGEABLE" });
  const next = buildPr("P", { checks: "FAILURE", mergeable: "CONFLICTING" });
  assert.deepStrictEqual(getTypes(buildMineEvents([old], [next], "me")), ["checks_failed", "merge_conflict"]);
  assert.deepStrictEqual(getTypes(buildMineEvents([next], [buildPr("P", { checks: "SUCCESS", mergeable: "CONFLICTING" })], "me")), ["checks_passed"]);
});

test("a newly opened PR of mine is quiet", () => {
  assert.deepStrictEqual(buildMineEvents([], [buildPr()], "me"), []);
});

test("closed and merged PRs", () => {
  const removed = listRemovedPrs([buildPr("A"), buildPr("B"), buildPr("C")], [buildPr("C")]);
  assert.deepStrictEqual(getTypes(buildClosedEvents(removed, { A: "MERGED", B: "CLOSED" })), ["pr_merged", "pr_closed"]);
});

test("PR status priority", () => {
  assert.strictEqual(resolvePrStatus(buildPr("P", { is_draft: true, mergeable: "CONFLICTING" })), "draft");
  assert.strictEqual(resolvePrStatus(buildPr("P", { mergeable: "CONFLICTING", checks: "FAILURE" })), "conflict");
  assert.strictEqual(resolvePrStatus(buildPr("P", { checks: "ERROR" })), "checks_failing");
  assert.strictEqual(resolvePrStatus(buildPr("P", { review_decision: "APPROVED" })), "approved");
  assert.strictEqual(resolvePrStatus(buildPr()), "waiting_review");
  assert.strictEqual(resolvePrStatus(buildPr("P", { pending_reviewers: [] })), "open");
});

test("UNKNOWN mergeable keeps the previous value", () => {
  const prev = [buildPr("P", { mergeable: "CONFLICTING" })];
  const curr = carryUnknownMergeable(prev, [buildPr("P", { mergeable: "UNKNOWN" })]);
  assert.strictEqual(curr[0].mergeable, "CONFLICTING");
  assert.deepStrictEqual(buildMineEvents(prev, curr, "me"), []);
});

test("a missing PR is kept for one check, then dropped", () => {
  const first = carryMissingPrs([buildPr("A"), buildPr("B")], [buildPr("A")]);
  assert.deepStrictEqual(first.map(p => p.id), ["A", "B"]);
  assert.strictEqual(first[1].missing_polls, 1);
  assert.deepStrictEqual(buildReviewListEvents([buildPr("A"), buildPr("B")], first), []);
  const second = carryMissingPrs(first, [buildPr("A")]);
  assert.deepStrictEqual(second.map(p => p.id), ["A"]);
  assert.deepStrictEqual(getTypes(buildReviewListEvents(first, second)), ["review_request_cleared"]);
});

test("a returning PR resets its missing count", () => {
  assert.deepStrictEqual(carryMissingPrs(carryMissingPrs([buildPr("A")], []), [buildPr("A")]), [buildPr("A")]);
});
