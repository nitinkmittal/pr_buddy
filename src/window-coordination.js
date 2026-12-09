// Every VS Code window runs PR Buddy. Each window writes only its own file in windows/, and every window reads them all,
// so no two windows ever write the same file and nothing needs a lock.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic } = require("./settings");

// A window that hasn't rewritten its file for this long is gone (closed, crashed or hung).
const WINDOW_STALE_MS = 30000;
const HEARTBEAT_MS = 10000;
// A reservation covers posting the GitHub comment and opening the terminal; one left behind by a failed start expires.
const RESERVATION_MS = 120000;
const WINDOW_ID = /^[A-Za-z0-9-]{1,64}$/;

function createWindowCoordination(dir, windowId, { now = Date.now } = {}) {
  if (!WINDOW_ID.test(windowId)) throw new Error("Bad window id");
  const windowsDir = path.join(dir, "windows");
  const ownFile = path.join(windowsDir, `${windowId}.json`);
  const own = { startedAt: now(), heartbeat: now(), focusedAt: 0, openReviews: [], reservations: {} };

  function writeOwn() {
    own.heartbeat = now();
    writeJsonAtomic(ownFile, own);
  }

  // Live windows, this one included even before its file is written.
  function listLiveWindows() {
    let names = [];
    try {
      names = fs.readdirSync(windowsDir).filter(name => name.endsWith(".json"));
    } catch { /* no windows yet */ }
    const windows = new Map([[windowId, own]]);
    for (const name of names) {
      const id = name.slice(0, -5);
      if (id === windowId || !WINDOW_ID.test(id)) continue;
      const entry = readJson(path.join(windowsDir, name), null);
      if (entry && now() - (Number(entry.heartbeat) || 0) <= WINDOW_STALE_MS) windows.set(id, entry);
    }
    return [...windows].map(([id, entry]) => ({ id, ...entry }));
  }

  // Rewrites this window's file and deletes files of windows that are long gone.
  function sendHeartbeat() {
    writeOwn();
    let names = [];
    try {
      names = fs.readdirSync(windowsDir);
    } catch { return; }
    for (const name of names) {
      const file = path.join(windowsDir, name);
      if (file === ownFile) continue;
      const entry = name.endsWith(".json") ? readJson(file, null) : null;
      // Leftover temp files have no heartbeat, so their modified time stands in.
      const lastSeen = Number(entry?.heartbeat) || fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs || 0;
      if (now() - lastSeen > WINDOW_STALE_MS * 4) fs.rmSync(file, { force: true });
    }
  }

  // The live window that started first checks GitHub; every window works this out the same way.
  function checkLeader() {
    const [first] = listLiveWindows().sort((a, b) => (a.startedAt - b.startedAt) || a.id.localeCompare(b.id));
    return first.id === windowId;
  }

  function markFocused() {
    own.focusedAt = now();
    writeOwn();
  }

  // Alerts belong to the window you used last; if none was used yet, to the one checking GitHub.
  function checkAlertsHere() {
    const focused = listLiveWindows().filter(w => w.focusedAt > 0).sort((a, b) => (b.focusedAt - a.focusedAt) || a.id.localeCompare(b.id));
    return focused.length ? focused[0].id === windowId : checkLeader();
  }

  function setOpenReviews(urls) {
    own.openReviews = [...urls];
    writeOwn();
  }

  // PRs another live window has a review open for, or is starting one for.
  function listReviewsElsewhere() {
    const urls = listLiveWindows().filter(w => w.id !== windowId).flatMap(w => [...listOpen(w), ...Object.keys(listReservations(w))]);
    return [...new Set(urls)];
  }

  function listOpen(w) {
    return Array.isArray(w.openReviews) ? w.openReviews.filter(url => typeof url === "string") : [];
  }

  function listReservations(w) {
    const entries = w.reservations && typeof w.reservations === "object" ? Object.entries(w.reservations) : [];
    return Object.fromEntries(entries.filter(([, at]) => Number.isFinite(at) && now() - at <= RESERVATION_MS));
  }

  // Claims the right to start a review of this PR: write our reservation first, then back off if any other window
  // has one or has the review open. Whichever window writes second always sees the first, so two can never both win;
  // if both write before either reads, both back off and a second click settles it.
  function reserveReview(url) {
    if (own.openReviews.includes(url)) return true;
    own.reservations = { ...listReservations(own), [url]: listReservations(own)[url] ?? now() };
    writeOwn();
    const taken = listLiveWindows().some(w => w.id !== windowId && (listOpen(w).includes(url) || url in listReservations(w)));
    if (taken) releaseReservation(url);
    return !taken;
  }

  function releaseReservation(url) {
    if (!(url in own.reservations)) return;
    const { [url]: _released, ...rest } = own.reservations;
    own.reservations = rest;
    writeOwn();
  }

  function releaseWindow() {
    fs.rmSync(ownFile, { force: true });
  }

  return {
    windowsDir, sendHeartbeat, checkLeader, markFocused, checkAlertsHere,
    setOpenReviews, listReviewsElsewhere, reserveReview, releaseReservation, releaseWindow,
  };
}

module.exports = { createWindowCoordination, WINDOW_STALE_MS, HEARTBEAT_MS, RESERVATION_MS };
