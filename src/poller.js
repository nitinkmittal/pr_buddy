// Checks GitHub on a timer, keeps the last snapshot on disk, and reports what changed.
const { GitHubError, PartialResultsError, buildClaimComment, createGitHubClient, dropFinishedClaims } = require("./github");
const { readJson, writeJsonAtomic } = require("./settings");
const {
  buildClosedEvents, buildMineEvents, buildReviewListEvents, buildReviewedEvents, carryMissingPrs, carryUnknownMergeable,
  indexById, listRemovedPrs, resolvePrStatus,
} = require("./tracker");

const MAX_EVENTS = 100;
// After this many partial searches in a row, tell the user instead of quietly waiting.
const PARTIAL_LIMIT = 3;
const LISTS = ["to_review", "reviewed", "mine"];

function buildScopeKey(settings) {
  return JSON.stringify(["include_team_requests", "include_drafts", "repo_include", "repo_exclude", "github_graphql_url"].map(k => settings[k]));
}

function createEmptySnapshot() {
  return { viewer: null, to_review: [], reviewed: [], mine: [], rate_limit: null };
}

// getToken() resolves to a token or "" (not signed in); onChange/onEvents feed the views and alerts.
function createPoller({ stateFile, settingsStore, getToken, onChange = () => {}, onEvents = () => {}, createClient = createGitHubClient }) {
  let snapshot = createEmptySnapshot();
  let events = [];
  let lastPoll = null;
  let hasBaseline = false;
  let error = null;
  let signedIn = true;
  let polling = false;
  let partialCount = 0;
  let running = false;
  // Bumped on each start, so a loop left over from before a stop/start ends instead of running twice.
  let loopId = 0;
  let timer = null;
  let wake = null;
  let client = null;
  let clientKey = "";

  function loadState() {
    const saved = readJson(stateFile, null);
    if (!saved || typeof saved !== "object") return;
    snapshot = saved.snapshot || createEmptySnapshot();
    events = Array.isArray(saved.events) ? saved.events : [];
    lastPoll = saved.last_poll || null;
    error = saved.error || null;
    signedIn = saved.signed_in !== false;
    hasBaseline = Boolean(lastPoll);
  }

  function saveState() {
    writeJsonAtomic(stateFile, { snapshot, events, last_poll: lastPoll, error, signed_in: signedIn });
  }

  function buildPublicState() {
    const settings = settingsStore.loadSettings();
    return {
      viewer: snapshot.viewer,
      rate_limit: snapshot.rate_limit,
      to_review: snapshot.to_review,
      reviewed: snapshot.reviewed || [],
      mine: snapshot.mine.map(pr => ({ ...pr, status: resolvePrStatus(pr) })),
      events,
      last_poll: lastPoll,
      error,
      signed_in: signedIn,
      polling,
      theme: settings.theme,
    };
  }

  const publish = () => onChange(buildPublicState());

  async function getClient(settings) {
    const token = await getToken();
    if (!token) return null;
    const key = `${token}\n${settings.github_graphql_url}`;
    if (clientKey !== key) {
      client = createClient(token, settings.github_graphql_url);
      clientKey = key;
    }
    return client;
  }

  function findPr(prId) {
    return LISTS.flatMap(key => snapshot[key] || []).find(pr => pr.id === prId) || null;
  }

  async function runPoll(githubClient, settings) {
    const fresh = await githubClient.fetchDashboard(settings);
    const viewer = fresh.viewer.login;
    fresh.scope = buildScopeKey(settings);
    for (const key of LISTS) fresh[key] = carryUnknownMergeable(snapshot[key] || [], fresh[key]);
    let newEvents = [];
    // Diff only against a comparable baseline: same user and same filters, else just reset.
    if (hasBaseline && snapshot.viewer?.login === viewer && snapshot.scope === fresh.scope) {
      fresh.to_review = carryMissingPrs(snapshot.to_review, fresh.to_review);
      // A PR leaving "to review" because I reviewed it lands in "reviewed"; don't carry it in both.
      const reviewedIds = indexById(fresh.reviewed);
      fresh.to_review = fresh.to_review.filter(pr => !reviewedIds.has(pr.id));
      fresh.reviewed = carryMissingPrs(snapshot.reviewed || [], fresh.reviewed);
      const removed = listRemovedPrs(snapshot.mine, fresh.mine);
      if (removed.length) {
        const states = await githubClient.fetchPrStates(removed.map(pr => pr.id));
        // Still open means search just missed it; keep it instead of reporting a change.
        fresh.mine.push(...removed.filter(pr => states[pr.id] === "OPEN"));
        newEvents.push(...buildClosedEvents(removed, states));
      }
      newEvents.push(...buildReviewListEvents(snapshot.to_review, fresh.to_review));
      newEvents.push(...buildMineEvents(snapshot.mine, fresh.mine, viewer));
      newEvents.push(...buildReviewedEvents(snapshot.reviewed || [], fresh.reviewed));
    }
    newEvents = newEvents.filter(e => settings.notify[e.type] ?? true);
    snapshot = fresh;
    hasBaseline = true;
    events = [...newEvents.reverse(), ...events].slice(0, MAX_EVENTS);
    return newEvents;
  }

  async function checkOnce() {
    const settings = settingsStore.loadSettings();
    let newEvents = [];
    try {
      const githubClient = await getClient(settings);
      signedIn = Boolean(githubClient);
      if (!githubClient) {
        error = null;
        return;
      }
      polling = true;
      publish();
      newEvents = await runPoll(githubClient, settings);
      error = null;
      partialCount = 0;
      lastPoll = new Date().toISOString();
    } catch (err) {
      if (err instanceof PartialResultsError) {
        // Usually a transient search glitch; if it keeps happening (e.g. SSO not authorised), say so.
        partialCount += 1;
        if (partialCount >= PARTIAL_LIMIT) error = `${err.message}. If your org uses SAML SSO, authorise VS Code's GitHub sign-in for it.`;
      } else if (err instanceof GitHubError || err?.name === "TimeoutError") {
        error = err.message || err.name;
      } else if (err?.name === "TypeError" && err.cause) {
        // fetch's own message is just "fetch failed"; the cause says why (DNS, certificate, proxy…).
        error = `Couldn't reach GitHub: ${err.cause.message || err.cause.code}`;
      } else {
        // Never let one odd response stop polling for good.
        error = `Checking GitHub failed unexpectedly (${err?.name || "Error"}). Retrying.`;
      }
    } finally {
      polling = false;
      try { saveState(); } catch { /* the next check saves again */ }
      publish();
    }
    if (newEvents.length) onEvents(newEvents);
  }

  async function runLoop(id) {
    while (running && id === loopId) {
      await checkOnce();
      if (!running || id !== loopId) break;
      const seconds = settingsStore.loadSettings().poll_interval_seconds;
      await new Promise(resolve => {
        wake = resolve;
        timer = setTimeout(resolve, seconds * 1000);
      });
      clearTimeout(timer);
      wake = null;
    }
  }

  function start() {
    if (running) return;
    running = true;
    loopId += 1;
    runLoop(loopId);
  }

  function stop() {
    running = false;
    wake?.();
  }

  // Checks now instead of waiting out the interval.
  function requestRefresh() {
    wake?.();
  }

  // Before a review: stop if someone else started one recently (unless forced), else post our marker.
  async function claimReview(prId, force) {
    const settings = settingsStore.loadSettings();
    const review = settings.claude_review;
    const githubClient = await getClient(settings);
    if (!githubClient) throw new GitHubError("Not signed in to GitHub.");
    let { viewer, claims } = await githubClient.fetchClaims(prId);
    claims = dropFinishedClaims(claims, findPr(prId)?.reviews || []);
    const since = Date.now() - review.claim_minutes * 60000;
    const recent = claims.filter(c => Date.parse(c.at) >= since);
    const others = recent.filter(c => c.login !== viewer);
    if (others.length && !force) return { status: "claimed", claims: others };
    let posted = false;
    if (review.announce && !recent.some(c => c.login === viewer)) {
      const at = await githubClient.postComment(prId, buildClaimComment(viewer));
      claims = [{ login: viewer, at }, ...claims.filter(c => c.login !== viewer)];
      posted = true;
    }
    for (const key of LISTS) for (const pr of snapshot[key] || []) if (pr.id === prId) pr.review_claims = claims;
    try { saveState(); } catch { /* shown anyway */ }
    publish();
    return { status: "ok", posted };
  }

  function clearEvents() {
    events = [];
    saveState();
    publish();
  }

  loadState();
  return {
    start, stop, requestRefresh, claimReview, clearEvents, findPr, loadState, buildPublicState, checkOnce,
    runPoll, getSnapshot: () => snapshot,
  };
}

module.exports = { createPoller, buildScopeKey };
