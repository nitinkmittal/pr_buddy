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
