// GitHub GraphQL: the searches behind the dashboard, and turning PR nodes into what the dashboard shows.
const PR_FIELDS = `
  id number title url isDraft state createdAt updatedAt
  author { __typename login avatarUrl }
  repository { nameWithOwner }
  additions deletions changedFiles
  reviewDecision
  mergeable
  totalCommentsCount
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 1) {
    checkRunCountsByState { state count } statusContextCountsByState { state count }
  } } } } }
  reviewRequests(first: 20) {
    nodes { requestedReviewer { __typename ... on User { login avatarUrl } ... on Team { slug } } }
  }
  latestReviews(first: 20) { nodes { author { login avatarUrl } state submittedAt commit { oid } } }
  reviewThreads(first: 100) { nodes {
    isResolved isOutdated
    comments(first: 1) { totalCount nodes { author { login } } }
    latest: comments(last: 1) { nodes { author { login } createdAt } }
  } }
  comments(last: 20) { nodes { author { login } createdAt body } }
`;

// Search returns IDs only: heavy fields make GitHub search silently drop results.
const SEARCH_QUERY = `
query($reviewQuery: String!, $reviewedQuery: String!, $mineQuery: String!) {
  viewer { login avatarUrl }
  rateLimit { remaining resetAt }
  toReview: search(query: $reviewQuery, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { id } } }
  reviewed: search(query: $reviewedQuery, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { id } } }
  mine: search(query: $mineQuery, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { id } } }
}`;

const DETAILS_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequest { ${PR_FIELDS} } } }`;
const PR_STATE_QUERY = "query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequest { id state merged } } }";
const CLAIMS_QUERY = `query($id: ID!) {
  viewer { login }
  node(id: $id) { ... on PullRequest { comments(last: 50) { nodes { author { login } createdAt body } } } }
}`;
const ADD_COMMENT_MUTATION = `mutation($id: ID!, $body: String!) {
  addComment(input: {subjectId: $id, body: $body}) { commentEdge { node { createdAt } } }
}`;

const DETAILS_BATCH = 10;
const SEARCH_LIMIT = 100;
const SEARCH_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2000;
const REQUEST_TIMEOUT_MS = 30000;
// Hidden tag in the "started reviewing" comment; other PR Buddy users look for it.
const CLAIM_MARKER = "<!-- pr-buddy:review-started -->";

// GitHub check-run and commit-status states, grouped the way the dashboard shows them.
const CHECK_GROUPS = {
  passed: new Set(["SUCCESS"]),
  skipped: new Set(["SKIPPED", "NEUTRAL"]),
  failed: new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]),
  running: new Set(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"]),
};
const REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]);

class GitHubError extends Error {}
// GitHub search dropped results; the caller should keep its last snapshot.
class PartialResultsError extends GitHubError {}

const waitFor = ms => new Promise(resolve => setTimeout(resolve, ms));
const getNodes = connection => connection?.nodes || [];
const getLogin = user => user?.login || "ghost";

// Waiting on my review; already reviewed by me (and not waiting on me again); authored by me.
function buildSearchQueries(settings) {
  const base = "is:pr is:open archived:false";
  const reviewFilter = settings.include_team_requests ? "review-requested:@me" : "user-review-requested:@me";
  const draftFilter = settings.include_drafts ? "" : " draft:false";
  // GitHub drops my review request once I review, so these would otherwise vanish from the dashboard.
  const reviewed = `${base} reviewed-by:@me -author:@me -${reviewFilter}`;
  return [`${base} ${reviewFilter}${draftFilter}`, reviewed, `${base} author:@me`];
}

function countChecks(rollup) {
  const contexts = rollup?.contexts;
  if (!contexts) return null;
  const counts = Object.fromEntries(Object.keys(CHECK_GROUPS).map(group => [group, 0]));
  for (const item of [...(contexts.checkRunCountsByState || []), ...(contexts.statusContextCountsByState || [])]) {
    for (const [group, states] of Object.entries(CHECK_GROUPS)) if (states.has(item.state)) counts[group] += item.count;
  }
  return counts;
}

// Open review conversations per person who started them; comments asking for changes often live here.
function countUnresolvedThreads(threadNodes) {
  const counts = {};
  for (const thread of threadNodes) {
    if (thread?.isResolved) continue;
    const login = getLogin(getNodes(thread?.comments)[0]?.author);
    counts[login] = (counts[login] || 0) + 1;
  }
  return counts;
}

// Latest "started reviewing" comment per person, newest first.
function parseReviewClaims(commentNodes) {
  const latest = {};
  for (const comment of commentNodes) {
    const login = comment?.author?.login;
    if (login && (comment.body || "").includes(CLAIM_MARKER) && (comment.createdAt || "") > (latest[login] || "")) latest[login] = comment.createdAt;
  }
  return Object.entries(latest).map(([login, at]) => ({ login, at })).sort((a, b) => b.at.localeCompare(a.at));
}

// The marker is an HTML comment: invisible on GitHub, but how other PR Buddy users spot the claim.
function buildClaimComment(login) {
  return `👀 ${login} started reviewing this PR with Claude\n${CLAIM_MARKER}`;
}

// A "started reviewing" claim ends once that person submits a review after it.
function dropFinishedClaims(claims, reviews) {
  const reviewedAt = Object.fromEntries(reviews.map(r => [r.author, r.submitted_at || ""]));
  return claims.filter(c => !reviewedAt[c.login] || Date.parse(reviewedAt[c.login]) < Date.parse(c.at));
}

// Each review conversation: who started it, whether it's resolved, and who spoke last.
function parseThreads(threadNodes) {
  return threadNodes.map(thread => {
    const first = getNodes(thread?.comments)[0] || {};
    const latest = getNodes(thread?.latest);
    const last = latest.length ? latest[latest.length - 1] : first;
    return {
      by: getLogin(first.author),
      last_by: getLogin(last.author),
      last_at: last.createdAt ?? null,
      resolved: Boolean(thread?.isResolved),
      outdated: Boolean(thread?.isOutdated),
      comments: thread?.comments?.totalCount || 1,
    };
  });
}

// One entry per reviewer with their current state; a pending (re-)request wins over an older review.
function buildReviewers(reviewNodes, requestNodes) {
  const reviewers = new Map();
  for (const review of reviewNodes) {
    const author = review?.author || {};
    if (author.login && REVIEW_STATES.has(review.state)) {
      reviewers.set(author.login, { login: author.login, avatar: author.avatarUrl ?? null, state: review.state, is_team: false });
    }
  }
  for (const request of requestNodes) {
    const reviewer = request?.requestedReviewer || {};
    if (reviewer.login) reviewers.set(reviewer.login, { login: reviewer.login, avatar: reviewer.avatarUrl ?? null, state: "PENDING", is_team: false });
    else if (reviewer.slug) reviewers.set(`team:${reviewer.slug}`, { login: reviewer.slug, avatar: null, state: "PENDING", is_team: true });
  }
  return [...reviewers.values()];
}

function parsePullRequest(node) {
  const commits = getNodes(node.commits);
  const commit = (commits.length ? commits[commits.length - 1] : {}).commit || {};
  const rollup = commit.statusCheckRollup || {};
  const reviewNodes = getNodes(node.latestReviews);
  const requestNodes = getNodes(node.reviewRequests);
  const threadNodes = getNodes(node.reviewThreads);
  const pending = requestNodes.map(req => {
    const reviewer = req?.requestedReviewer || {};
    return reviewer.login || (reviewer.slug ? `team:${reviewer.slug}` : null);
  }).filter(Boolean);
  const reviews = reviewNodes.map(r => ({
    author: getLogin(r?.author), state: r.state, submitted_at: r.submittedAt ?? null, commit: r.commit?.oid ?? null,
  }));
  const author = node.author || {};
  return {
    id: node.id,
    number: node.number,
    title: node.title,
    url: node.url,
    repo: node.repository.nameWithOwner,
    author: getLogin(author),
    author_avatar: author.avatarUrl ?? null,
    is_bot: author.__typename === "Bot" || (author.login || "").endsWith("[bot]"),
    additions: node.additions || 0,
    deletions: node.deletions || 0,
    changed_files: node.changedFiles || 0,
    is_draft: node.isDraft || false,
    created_at: node.createdAt ?? null,
    updated_at: node.updatedAt ?? null,
    review_decision: node.reviewDecision ?? null,
    mergeable: node.mergeable ?? null,
    comments: node.totalCommentsCount || 0,
    head_sha: commit.oid ?? null,
    checks: rollup.state ?? null,
    check_counts: countChecks(rollup),
    reviewers: buildReviewers(reviewNodes, requestNodes),
    unresolved_threads: countUnresolvedThreads(threadNodes),
    threads: parseThreads(threadNodes),
    pending_reviewers: pending,
    review_claims: dropFinishedClaims(parseReviewClaims(getNodes(node.comments)), reviews),
    reviews,
  };
}

// Shell-style wildcards (* ? [...]), case-insensitive, like Python's fnmatch.
function buildGlobPattern(glob) {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*") source += ".*";
    else if (c === "?") source += ".";
    else if (c === "[" && glob.indexOf("]", i + 2) > 0) {
      const end = glob.indexOf("]", i + 2);
      let set = glob.slice(i + 1, end).replace(/\\/g, "\\\\");
      if (set.startsWith("!")) set = `^${set.slice(1)}`;
      source += `[${set}]`;
      i = end;
    } else source += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "is");
}

function checkRepoAllowed(repo, include, exclude) {
  const matches = pattern => buildGlobPattern(pattern.toLowerCase()).test(repo.toLowerCase());
  if (include.length && !include.some(matches)) return false;
  return !exclude.some(matches);
}

function filterPullRequests(prs, settings) {
  return prs.filter(pr => checkRepoAllowed(pr.repo, settings.repo_include, settings.repo_exclude));
}

function createGitHubClient(token, graphqlUrl, { fetchImpl = globalThis.fetch, retryDelayMs = RETRY_DELAY_MS } = {}) {
  async function runQueryOnce(query, variables) {
    const resp = await fetchImpl(graphqlUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "pr-buddy", "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (resp.status === 401) throw new GitHubError("GitHub rejected the sign-in (401). Sign in to GitHub again.");
    if (resp.status >= 400) throw new GitHubError(`GitHub API error ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    let payload;
    try {
      payload = await resp.json();
    } catch {
      throw new GitHubError(`GitHub sent an unreadable response (HTTP ${resp.status}).`);
    }
    if (payload.errors?.length && !payload.data) throw new GitHubError(payload.errors.map(e => e.message || "unknown").join("; "));
    return payload.data;
  }

  // Retries once on transient network or response errors.
  async function runQuery(query, variables) {
    try {
      return await runQueryOnce(query, variables);
    } catch (err) {
      if (String(err.message).includes("401")) throw err;
      await waitFor(retryDelayMs);
      return runQueryOnce(query, variables);
    }
  }

  async function fetchDetails(ids) {
    const batches = [];
    for (let i = 0; i < ids.length; i += DETAILS_BATCH) batches.push(ids.slice(i, i + DETAILS_BATCH));
    const results = await Promise.all(batches.map(batch => runQuery(DETAILS_QUERY, { ids: batch })));
    return Object.fromEntries(results.flatMap(data => data.nodes).filter(n => n?.id).map(n => [n.id, n]));
  }

  // Searches until all lists are complete; GitHub drops results on roughly 1 in 10 calls.
  async function searchIds(settings) {
    const [reviewQuery, reviewedQuery, mineQuery] = buildSearchQueries(settings);
    let missing = "";
    for (let attempt = 0; attempt < SEARCH_ATTEMPTS; attempt += 1) {
      if (attempt) await waitFor(retryDelayMs / 2);
      const data = await runQuery(SEARCH_QUERY, { reviewQuery, reviewedQuery, mineQuery });
      const idLists = {};
      missing = "";
      for (const key of ["toReview", "reviewed", "mine"]) {
        const ids = [...new Set(data[key].nodes.filter(n => n?.id).map(n => n.id))];
        const expected = Math.min(data[key].issueCount, SEARCH_LIMIT);
        if (ids.length < expected) missing = `${ids.length} of ${expected}`;
        idLists[key] = ids;
      }
      if (!missing) return { data, idLists };
    }
    throw new PartialResultsError(`GitHub search kept returning partial results (${missing})`);
  }

  async function fetchDashboard(settings) {
    const { data, idLists } = await searchIds(settings);
    const details = await fetchDetails([...new Set([...idLists.toReview, ...idLists.reviewed, ...idLists.mine])]);
    const parseIds = key => filterPullRequests(idLists[key].filter(id => details[id]).map(id => parsePullRequest(details[id])), settings);
    return { viewer: data.viewer, rate_limit: data.rateLimit, to_review: parseIds("toReview"), reviewed: parseIds("reviewed"), mine: parseIds("mine") };
  }

  // PR id -> MERGED / CLOSED / OPEN for PRs that left the open list.
  async function fetchPrStates(ids) {
    if (!ids.length) return {};
    const data = await runQuery(PR_STATE_QUERY, { ids });
    return Object.fromEntries(data.nodes.filter(Boolean).map(n => [n.id, n.merged ? "MERGED" : n.state || "CLOSED"]));
  }

  // Fresh viewer login and claims for one PR, so two people clicking at once see each other.
  async function fetchClaims(prId) {
    const data = await runQuery(CLAIMS_QUERY, { id: prId });
    return { viewer: data.viewer.login, claims: parseReviewClaims(getNodes(data.node?.comments)) };
  }

  // Not retried: a retry after a timeout could post the comment twice.
  async function postComment(prId, body) {
    const data = await runQueryOnce(ADD_COMMENT_MUTATION, { id: prId, body });
    return data.addComment.commentEdge.node.createdAt;
  }

  return { fetchDashboard, fetchPrStates, fetchClaims, postComment };
}

module.exports = {
  CLAIM_MARKER, GitHubError, PartialResultsError, buildSearchQueries, countChecks, countUnresolvedThreads, parseReviewClaims,
  buildClaimComment, dropFinishedClaims, parseThreads, buildReviewers, parsePullRequest, checkRepoAllowed, filterPullRequests,
  createGitHubClient,
};
