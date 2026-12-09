const test = require("node:test");
const assert = require("node:assert");
const {
  CLAIM_MARKER, PartialResultsError, buildClaimComment, buildReviewers, buildSearchQueries, checkRepoAllowed, countChecks,
  countUnresolvedThreads, createGitHubClient, dropFinishedClaims, parsePullRequest, parseReviewClaims, parseThreads,
} = require("./github");
const { DEFAULT_SETTINGS } = require("./settings");

test("a GraphQL PR node is flattened for the dashboard", () => {
  const pr = parsePullRequest({
    id: "X", number: 7, title: "Add thing", url: "u", isDraft: false, state: "OPEN", createdAt: "c", updatedAt: "u2",
    author: { __typename: "User", login: "alice", avatarUrl: "a" },
    additions: 10, deletions: 2, changedFiles: 3,
    repository: { nameWithOwner: "org/repo" },
    reviewDecision: "REVIEW_REQUIRED", mergeable: "MERGEABLE", totalCommentsCount: 4,
    commits: { nodes: [{ commit: { oid: "sha1", statusCheckRollup: { state: "SUCCESS" } } }] },
    reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "bob" } }, { requestedReviewer: { __typename: "Team", slug: "core" } }] },
    latestReviews: { nodes: [{ author: { login: "carol" }, state: "COMMENTED", submittedAt: "t" }] },
  });
  assert.strictEqual(pr.repo, "org/repo");
  assert.ok(!pr.is_bot);
  assert.deepStrictEqual([pr.additions, pr.deletions, pr.changed_files], [10, 2, 3]);
  assert.strictEqual(pr.checks, "SUCCESS");
  assert.strictEqual(pr.head_sha, "sha1");
  assert.deepStrictEqual(pr.pending_reviewers, ["bob", "team:core"]);
  assert.deepStrictEqual(pr.reviews, [{ author: "carol", state: "COMMENTED", submitted_at: "t", commit: null }]);
});

test("a PR with no commit or author still parses", () => {
  const pr = parsePullRequest({ id: "X", number: 1, title: "t", url: "u", repository: { nameWithOwner: "o/r" }, author: null, commits: { nodes: [] } });
  assert.deepStrictEqual([pr.author, pr.checks, pr.head_sha], ["ghost", null, null]);
});

test("bots are flagged", () => {
  assert.ok(parsePullRequest({ id: "X", number: 1, title: "t", url: "u", repository: { nameWithOwner: "o/r" }, author: { __typename: "Bot", login: "dependabot" } }).is_bot);
});

test("repository patterns", () => {
  assert.ok(checkRepoAllowed("Org/Repo", [], []));
  assert.ok(checkRepoAllowed("org/repo", ["org/*"], []));
  assert.ok(!checkRepoAllowed("other/repo", ["org/*"], []));
  assert.ok(!checkRepoAllowed("org/sandbox", ["org/*"], ["org/sandbox"]));
  assert.ok(checkRepoAllowed("org/a.b", ["org/a.?"], []));
  assert.ok(!checkRepoAllowed("org/axb", ["org/a.b"], []));
});

test("search queries follow the settings", () => {
  const [review, reviewed, mine] = buildSearchQueries({ ...DEFAULT_SETTINGS, include_team_requests: false, include_drafts: false });
  assert.ok(review.includes("user-review-requested:@me") && review.includes("draft:false"));
  assert.ok(reviewed.includes("reviewed-by:@me") && reviewed.includes("-user-review-requested:@me") && reviewed.includes("-author:@me"));
  assert.ok(mine.includes("author:@me"));
});

test("check counts group runs and statuses", () => {
  const rollup = { state: "FAILURE", contexts: {
    checkRunCountsByState: [{ state: "SUCCESS", count: 5 }, { state: "SKIPPED", count: 2 }, { state: "TIMED_OUT", count: 1 }, { state: "IN_PROGRESS", count: 1 }],
    statusContextCountsByState: [{ state: "ERROR", count: 1 }, { state: "PENDING", count: 2 }],
  } };
  assert.deepStrictEqual(countChecks(rollup), { passed: 5, skipped: 2, failed: 2, running: 3 });
  assert.strictEqual(countChecks(null), null);
  assert.strictEqual(countChecks({ state: "SUCCESS" }), null);
});

test("reviewers merge reviews and requests; a re-request wins", () => {
  const byLogin = Object.fromEntries(buildReviewers([
    { author: { login: "alice", avatarUrl: "a" }, state: "APPROVED" },
    { author: { login: "bob", avatarUrl: "b" }, state: "CHANGES_REQUESTED" },
    { author: { login: "dan", avatarUrl: "d" }, state: "DISMISSED" },
  ], [
    { requestedReviewer: { __typename: "User", login: "bob", avatarUrl: "b" } },
    { requestedReviewer: { __typename: "Team", slug: "core" } },
  ]).map(r => [r.login, r]));
  assert.strictEqual(byLogin.alice.state, "APPROVED");
  assert.strictEqual(byLogin.bob.state, "PENDING");
  assert.deepStrictEqual(byLogin.core, { login: "core", avatar: null, state: "PENDING", is_team: true });
  assert.ok(!("dan" in byLogin));
});

test("unresolved threads are counted per author", () => {
  const thread = (login, resolved) => ({ isResolved: resolved, comments: { nodes: [{ author: { login } }] } });
  assert.deepStrictEqual(countUnresolvedThreads([thread("k", false), thread("k", false), thread("k", true), thread("claude", false),
    { isResolved: false, comments: { nodes: [] } }]), { k: 2, claude: 1, ghost: 1 });
});

test("threads record who started them and who spoke last", () => {
  assert.deepStrictEqual(parseThreads([
    { isResolved: false, isOutdated: false, comments: { totalCount: 2, nodes: [{ author: { login: "me" } }] },
      latest: { nodes: [{ author: { login: "alice" }, createdAt: "2026-01-02T00:00:00Z" }] } },
    { isResolved: true, isOutdated: true, comments: { totalCount: 1, nodes: [{ author: null }] }, latest: { nodes: [] } },
  ]), [
    { by: "me", last_by: "alice", last_at: "2026-01-02T00:00:00Z", resolved: false, outdated: false, comments: 2 },
    { by: "ghost", last_by: "ghost", last_at: null, resolved: true, outdated: true, comments: 1 },
  ]);
});

test("claims keep the latest marker per person", () => {
  const old = { author: { login: "alice" }, createdAt: "2026-01-01T09:00:00Z", body: CLAIM_MARKER };
  const fresh = { author: { login: "alice" }, createdAt: "2026-01-01T10:00:00Z", body: CLAIM_MARKER };
  const claims = parseReviewClaims([old, { author: { login: "bob" }, createdAt: "2026-01-01T10:00:00Z", body: "lgtm" }, fresh, { author: null, body: CLAIM_MARKER }]);
  assert.deepStrictEqual(claims, [{ login: "alice", at: fresh.createdAt }]);
});

test("the claim comment is one line plus the hidden marker", () => {
  const body = buildClaimComment("me");
  assert.strictEqual(body, `👀 me started reviewing this PR with Claude\n${CLAIM_MARKER}`);
  assert.strictEqual(parseReviewClaims([{ author: { login: "me" }, createdAt: "2026-01-01T00:00:00Z", body }]).length, 1);
});

test("a claim ends once that person submits a review", () => {
  const claims = [{ login: "me", at: "2026-01-01T10:00:00Z" }, { login: "alice", at: "2026-01-01T10:00:00Z" }];
  const reviews = [{ author: "me", submitted_at: "2026-01-01T10:20:00Z" }, { author: "alice", submitted_at: "2026-01-01T09:00:00Z" }];
  assert.deepStrictEqual(dropFinishedClaims(claims, reviews), [{ login: "alice", at: "2026-01-01T10:00:00Z" }]);
  assert.deepStrictEqual(dropFinishedClaims(claims, []), claims);
});

// A fetch stand-in answering the search and details queries.
function createFakeFetch({ reviewIds, reviewCount, mineIds = [], partialFirst = 0 }) {
  const calls = { searches: 0, details: [] };
  const respond = data => ({ status: 200, json: async () => ({ data }) });
  const fetchImpl = async (_url, { body }) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("toReview:")) {
      calls.searches += 1;
      const ids = calls.searches <= partialFirst ? reviewIds.slice(0, 1) : reviewIds;
      return respond({
        viewer: { login: "me" }, rateLimit: { remaining: 1, resetAt: "x" },
        toReview: { issueCount: reviewCount, nodes: ids.map(id => ({ id })) },
        reviewed: { issueCount: 0, nodes: [] },
        mine: { issueCount: mineIds.length, nodes: mineIds.map(id => ({ id })) },
      });
    }
    calls.details.push(variables.ids);
    return respond({ nodes: variables.ids.map(id => ({ id, number: 1, title: "t", url: "u", repository: { nameWithOwner: "o/r" }, author: { login: "a" } })) });
  };
  return { fetchImpl, calls };
}

test("the dashboard keeps search order and batches details", async () => {
  const fake = createFakeFetch({ reviewIds: ["C", "A", "B"], reviewCount: 3, mineIds: ["A", "D"] });
  const result = await createGitHubClient("t", "https://api.github.com/graphql", { fetchImpl: fake.fetchImpl }).fetchDashboard(DEFAULT_SETTINGS);
  assert.deepStrictEqual(result.to_review.map(p => p.id), ["C", "A", "B"]);
  assert.deepStrictEqual(result.mine.map(p => p.id), ["A", "D"]);
  assert.deepStrictEqual(fake.calls.details, [["C", "A", "B", "D"]]);
});

test("partial search results are retried, then given up on", async () => {
  const retried = createFakeFetch({ reviewIds: ["A", "B", "C"], reviewCount: 3, partialFirst: 2 });
  const client = createGitHubClient("t", "https://x/graphql", { fetchImpl: retried.fetchImpl, retryDelayMs: 0 });
  assert.strictEqual((await client.fetchDashboard(DEFAULT_SETTINGS)).to_review.length, 3);
  assert.strictEqual(retried.calls.searches, 3);
  const stuck = createFakeFetch({ reviewIds: ["A"], reviewCount: 5 });
  await assert.rejects(createGitHubClient("t", "https://x/graphql", { fetchImpl: stuck.fetchImpl, retryDelayMs: 0 }).fetchDashboard(DEFAULT_SETTINGS), PartialResultsError);
});

test("a rejected sign-in is not retried", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { status: 401, text: async () => "" }; };
  await assert.rejects(createGitHubClient("t", "https://x/graphql", { fetchImpl, retryDelayMs: 0 }).fetchDashboard(DEFAULT_SETTINGS), /401/);
  assert.strictEqual(calls, 1);
});
