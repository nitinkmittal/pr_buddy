const test = require("node:test");
const assert = require("node:assert");
const { LEADER_STALE_MS, createWindowCoordination } = require("./window-coordination");
const { createTempDir } = require("./test-helpers");

test("one window checks GitHub; another takes over when it goes quiet or closes", () => {
  const dir = createTempDir("coordination-leader");
  let now = 1000;
  const a = createWindowCoordination(dir, "a", { now: () => now });
  const b = createWindowCoordination(dir, "b", { now: () => now });
  assert.ok(a.claimLeadership());
  assert.ok(!b.claimLeadership());
  assert.ok(a.claimLeadership());
  now += LEADER_STALE_MS + 1;
  assert.ok(b.claimLeadership());
  assert.ok(!a.claimLeadership());
  b.releaseWindow();
  assert.ok(a.claimLeadership());
});

test("alerts go to the window used last, else to the one checking GitHub", () => {
  const dir = createTempDir("coordination-focus");
  const a = createWindowCoordination(dir, "a");
  const b = createWindowCoordination(dir, "b");
  assert.ok(a.checkAlertsHere(true));
  assert.ok(!b.checkAlertsHere(false));
  b.markFocused();
  assert.ok(!a.checkAlertsHere(true));
  assert.ok(b.checkAlertsHere(false));
  b.releaseWindow();
  assert.ok(a.checkAlertsHere(true));
});

test("a Claude review open in one window shows in the others until it closes or the window goes quiet", () => {
  const dir = createTempDir("coordination-reviews");
  let now = 1000;
  const a = createWindowCoordination(dir, "a", { now: () => now });
  const b = createWindowCoordination(dir, "b", { now: () => now });
  a.publishReviews(["https://github.com/o/r/pull/1"]);
  assert.deepStrictEqual(b.listReviewsElsewhere(), ["https://github.com/o/r/pull/1"]);
  assert.deepStrictEqual(a.listReviewsElsewhere(), []);
  b.publishReviews(["https://github.com/o/r/pull/2"]);
  assert.deepStrictEqual(a.listReviewsElsewhere(), ["https://github.com/o/r/pull/2"]);
  assert.deepStrictEqual(b.listReviewsElsewhere(), ["https://github.com/o/r/pull/1"]);
  a.publishReviews([]);
  assert.deepStrictEqual(b.listReviewsElsewhere(), []);
  b.publishReviews(["https://github.com/o/r/pull/2"]);
  now += LEADER_STALE_MS + 1;
  assert.deepStrictEqual(a.listReviewsElsewhere(), []);
  b.publishReviews(["https://github.com/o/r/pull/2"]);
  b.releaseWindow();
  assert.deepStrictEqual(a.listReviewsElsewhere(), []);
});
