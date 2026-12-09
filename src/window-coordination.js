// Every VS Code window runs PR Buddy. Each window writes only its own file in windows/, and every window reads them all,
// so no two windows ever write the same file and nothing needs a lock.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic } = require("./settings");

// A window that hasn't rewritten its file for this long is gone (closed, crashed or hung).
const WINDOW_STALE_MS = 30000;
const HEARTBEAT_MS = 10000;
const WINDOW_ID = /^[A-Za-z0-9-]{1,64}$/;

function createWindowCoordination(dir, windowId, { now = Date.now } = {}) {
  if (!WINDOW_ID.test(windowId)) throw new Error("Bad window id");
  const windowsDir = path.join(dir, "windows");
  const ownFile = path.join(windowsDir, `${windowId}.json`);
  const own = { startedAt: now(), heartbeat: now(), focusedAt: 0, openReviews: [] };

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

  function listReviewsElsewhere() {
    const urls = listLiveWindows().filter(w => w.id !== windowId).flatMap(w => (Array.isArray(w.openReviews) ? w.openReviews : []));
    return [...new Set(urls.filter(url => typeof url === "string"))];
  }

  function releaseWindow() {
    fs.rmSync(ownFile, { force: true });
  }

  return { windowsDir, sendHeartbeat, checkLeader, markFocused, checkAlertsHere, setOpenReviews, listReviewsElsewhere, releaseWindow };
}

module.exports = { createWindowCoordination, WINDOW_STALE_MS, HEARTBEAT_MS };
