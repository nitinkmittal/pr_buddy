const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { RESERVATION_MS, WINDOW_STALE_MS, createWindowCoordination } = require("./window-coordination");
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

const PR = "https://github.com/o/r/pull/7";

test("of two windows starting the same review one after the other, only the first may", () => {
  const clock = { now: 1000 };
  const [a, b] = createWindows(createTempDir("reserve-sequential"), ["a", "b"], clock);
  assert.ok(a.reserveReview(PR));
  assert.ok(!b.reserveReview(PR));
  assert.deepStrictEqual(b.listReviewsElsewhere(), [PR]);
  // Asking again doesn't lose a reservation you already hold.
  assert.ok(a.reserveReview(PR));
});

// Simulates a window that has written its reservation but hasn't read the others yet.
function writeReservation(dir, id, url, at) {
  const file = path.join(dir, "windows", `${id}.json`);
  const entry = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...entry, reservations: { [url]: at } }));
}

test("a window that wrote first wins even if the other window reads first", () => {
  const clock = { now: 1000 };
  const dir = createTempDir("reserve-write-first");
  const [a, b] = createWindows(dir, ["a", "b"], clock);
  writeReservation(dir, "b", PR, clock.now);
  // a writes and reads, sees b, backs off; then b reads and finds the PR free.
  assert.ok(!a.reserveReview(PR));
  assert.ok(b.reserveReview(PR));
});

test("if both windows write before either reads, both back off and a second click wins", () => {
  const clock = { now: 1000 };
  const dir = createTempDir("reserve-simultaneous");
  const [a, b] = createWindows(dir, ["a", "b"], clock);
  writeReservation(dir, "b", PR, clock.now);
  assert.ok(!a.reserveReview(PR));
  // b reads before a's back-off is written.
  writeReservation(dir, "a", PR, clock.now);
  writeReservation(dir, "b", PR, clock.now);
  assert.ok(!b.reserveReview(PR));
  a.releaseReservation(PR);
  assert.ok(a.reserveReview(PR));
  assert.ok(!b.reserveReview(PR));
});

test("a review open in another window can't be started here", () => {
  const clock = { now: 1000 };
  const [a, b] = createWindows(createTempDir("reserve-open"), ["a", "b"], clock);
  a.setOpenReviews([PR]);
  assert.ok(!b.reserveReview(PR));
  assert.ok(a.reserveReview(PR));
});

test("a released reservation frees the PR for other windows", () => {
  const clock = { now: 1000 };
  const [a, b] = createWindows(createTempDir("reserve-release"), ["a", "b"], clock);
  assert.ok(a.reserveReview(PR));
  a.releaseReservation(PR);
  assert.deepStrictEqual(b.listReviewsElsewhere(), []);
  assert.ok(b.reserveReview(PR));
});

test("a reservation left behind expires, and one from a crashed window goes with it", () => {
  const clock = { now: 1000 };
  const [a, b, c] = createWindows(createTempDir("reserve-expiry"), ["a", "b", "c"], clock);
  assert.ok(a.reserveReview(PR));
  clock.now += RESERVATION_MS + 1;
  a.sendHeartbeat();
  b.sendHeartbeat();
  assert.ok(b.reserveReview(PR));
  b.releaseReservation(PR);
  assert.ok(c.reserveReview("https://github.com/o/r/pull/8"));
  clock.now += WINDOW_STALE_MS + 1;
  b.sendHeartbeat();
  assert.ok(b.reserveReview("https://github.com/o/r/pull/8"));
});
