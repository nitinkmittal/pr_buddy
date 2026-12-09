const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { WINDOW_STALE_MS, createWindowCoordination } = require("./window-coordination");
const { createTempDir } = require("./test-helpers");

function createWindows(dir, ids, clock) {
  return ids.map(id => {
    const w = createWindowCoordination(dir, id, { now: () => clock.now });
    w.sendHeartbeat();
    clock.now += 1;
    return w;
  });
}

test("the window that started first checks GitHub, and all windows agree", () => {
  const clock = { now: 1000 };
  const [a, b, c] = createWindows(createTempDir("coordination-leader"), ["a", "b", "c"], clock);
  assert.deepStrictEqual([a.checkLeader(), b.checkLeader(), c.checkLeader()], [true, false, false]);
});

test("a window that closes or goes quiet hands over to the next oldest", () => {
  const clock = { now: 1000 };
  const [a, b, c] = createWindows(createTempDir("coordination-handover"), ["a", "b", "c"], clock);
  a.releaseWindow();
  assert.deepStrictEqual([b.checkLeader(), c.checkLeader()], [true, false]);
  clock.now += WINDOW_STALE_MS + 1;
  c.sendHeartbeat();
  // b stopped heartbeating (crashed): c takes over without b doing anything.
  assert.ok(c.checkLeader());
});

test("a window alone is the leader before its file is written", () => {
  const w = createWindowCoordination(createTempDir("coordination-alone"), "solo");
  assert.ok(w.checkLeader());
  assert.ok(w.checkAlertsHere());
});

test("alerts go to the window used last, else to the one checking GitHub", () => {
  const clock = { now: 1000 };
  const [a, b] = createWindows(createTempDir("coordination-focus"), ["a", "b"], clock);
  assert.deepStrictEqual([a.checkAlertsHere(), b.checkAlertsHere()], [true, false]);
  b.markFocused();
  assert.deepStrictEqual([a.checkAlertsHere(), b.checkAlertsHere()], [false, true]);
  clock.now += 1;
  a.markFocused();
  assert.deepStrictEqual([a.checkAlertsHere(), b.checkAlertsHere()], [true, false]);
  a.releaseWindow();
  assert.ok(b.checkAlertsHere());
});

test("each window's open reviews show in the others, and survive the others writing at the same time", () => {
  const clock = { now: 1000 };
  const [a, b, c] = createWindows(createTempDir("coordination-reviews"), ["a", "b", "c"], clock);
  a.setOpenReviews(["https://github.com/o/r/pull/1"]);
  b.setOpenReviews(["https://github.com/o/r/pull/2"]);
  c.markFocused();
  c.sendHeartbeat();
  assert.deepStrictEqual(c.listReviewsElsewhere().sort(), ["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"]);
  assert.deepStrictEqual(a.listReviewsElsewhere(), ["https://github.com/o/r/pull/2"]);
  a.setOpenReviews([]);
  assert.deepStrictEqual(c.listReviewsElsewhere(), ["https://github.com/o/r/pull/2"]);
  b.releaseWindow();
  assert.deepStrictEqual(c.listReviewsElsewhere(), []);
});

test("a crashed window's reviews expire, and its file is cleaned up later", () => {
  const clock = { now: 1000 };
  const dir = createTempDir("coordination-crash");
  const [a, b] = createWindows(dir, ["a", "b"], clock);
  a.setOpenReviews(["https://github.com/o/r/pull/1"]);
  assert.deepStrictEqual(b.listReviewsElsewhere(), ["https://github.com/o/r/pull/1"]);
  clock.now += WINDOW_STALE_MS + 1;
  b.sendHeartbeat();
  assert.deepStrictEqual(b.listReviewsElsewhere(), []);
  assert.ok(fs.existsSync(path.join(dir, "windows", "a.json")));
  clock.now += WINDOW_STALE_MS * 4;
  b.sendHeartbeat();
  assert.ok(!fs.existsSync(path.join(dir, "windows", "a.json")));
});

test("junk in the windows folder is ignored", () => {
  const clock = { now: 1000 };
  const dir = createTempDir("coordination-junk");
  const [a] = createWindows(dir, ["a"], clock);
  fs.writeFileSync(path.join(dir, "windows", "bad.json"), "{not json");
  fs.writeFileSync(path.join(dir, "windows", "..evil.json"), JSON.stringify({ startedAt: 0, heartbeat: clock.now, openReviews: ["x"] }));
  assert.ok(a.checkLeader());
  assert.deepStrictEqual(a.listReviewsElsewhere(), []);
  assert.throws(() => createWindowCoordination(dir, "../escape"));
});
