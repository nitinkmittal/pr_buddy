// Every VS Code window runs PR Buddy; files in its global storage make one window check GitHub and one window alert.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic } = require("./settings");

const LEADER_STALE_MS = 60000;

function createWindowCoordination(dir, windowId, { now = Date.now } = {}) {
  const leaderFile = path.join(dir, "leader.json");
  const focusFile = path.join(dir, "focus.json");
  const reviewsFile = path.join(dir, "open-reviews.json");

  // True if this window should check GitHub: nobody else is, or the one that was has gone quiet.
  function claimLeadership() {
    const leader = readJson(leaderFile, null);
    const free = !leader?.id || leader.id === windowId || now() - (Number(leader.at) || 0) > LEADER_STALE_MS;
    if (!free) return false;
    writeJsonAtomic(leaderFile, { id: windowId, at: now() });
    // Two windows starting at once both write; only the last one keeps the job.
    return readJson(leaderFile, null)?.id === windowId;
  }

  function markFocused() {
    writeJsonAtomic(focusFile, { id: windowId, at: now() });
  }

  // Alerts belong to the window you used last; with none recorded, to the one checking GitHub.
  function checkAlertsHere(isLeader) {
    const focused = readJson(focusFile, null)?.id;
    return focused ? focused === windowId : isLeader;
  }

  // Each window lists the PRs it has a Claude terminal open for; republished on a timer so a crashed window's list expires.
  function publishReviews(urls) {
    const all = readJson(reviewsFile, {});
    const fresh = Object.fromEntries(Object.entries(all).filter(([id, entry]) => id !== windowId && now() - (Number(entry?.at) || 0) <= LEADER_STALE_MS));
    if (urls.length) fresh[windowId] = { at: now(), urls };
    writeJsonAtomic(reviewsFile, fresh);
  }

  function listReviewsElsewhere() {
    const all = readJson(reviewsFile, {});
    const urls = Object.entries(all)
      .filter(([id, entry]) => id !== windowId && now() - (Number(entry?.at) || 0) <= LEADER_STALE_MS && Array.isArray(entry?.urls))
      .flatMap(([, entry]) => entry.urls);
    return [...new Set(urls.filter(url => typeof url === "string"))];
  }

  function releaseWindow() {
    for (const file of [leaderFile, focusFile]) {
      if (readJson(file, null)?.id === windowId) fs.rmSync(file, { force: true });
    }
    publishReviews([]);
  }

  return { claimLeadership, markFocused, checkAlertsHere, publishReviews, listReviewsElsewhere, releaseWindow, reviewsFile };
}

module.exports = { createWindowCoordination, LEADER_STALE_MS };
