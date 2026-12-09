const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { CLAIM_MARKER, parseReviewClaims } = require("./github");
const { createPoller } = require("./poller");
const { createSettingsStore } = require("./settings");
const { buildPr, createTempDir } = require("./test-helpers");

function createFakeClient({ toReview = [], mine = [], reviewed = [], states = {} } = {}) {
  return {
    fetchDashboard: async () => ({ viewer: { login: "me" }, rate_limit: null, to_review: [...toReview], reviewed: [...reviewed], mine: [...mine] }),
    fetchPrStates: async ids => Object.fromEntries(ids.filter(id => states[id]).map(id => [id, states[id]])),
  };
}

function createTestPoller(name, settingsUpdate) {
  const dir = createTempDir(name);
  const settingsStore = createSettingsStore(path.join(dir, "settings.json"));
  if (settingsUpdate) settingsStore.saveSettings(settingsUpdate);
  return { poller: createPoller({ stateFile: path.join(dir, "state.json"), settingsStore, getToken: async () => "token" }), settingsStore };
}

const getTypes = events => events.map(e => e.type);

test("changing filters resets the baseline instead of alerting", async () => {
  const { poller, settingsStore } = createTestPoller("poller-scope");
  const settings = settingsStore.loadSettings();
  assert.deepStrictEqual(await poller.runPoll(createFakeClient({ toReview: [buildPr("A")] }), settings), []);
  assert.deepStrictEqual(getTypes(await poller.runPoll(createFakeClient({ toReview: [buildPr("A"), buildPr("B")] }), settings)), ["review_requested"]);
  const widened = { ...settings, repo_exclude: ["x/y"] };
  assert.deepStrictEqual(await poller.runPoll(createFakeClient({ toReview: [buildPr("A"), buildPr("B"), buildPr("C")] }), widened), []);
});

test("an open PR missing from search is kept; a merged one is reported", async () => {
  const { poller, settingsStore } = createTestPoller("poller-missing");
  const settings = settingsStore.loadSettings();
  await poller.runPoll(createFakeClient({ mine: [buildPr("M1"), buildPr("M2")] }), settings);
  assert.deepStrictEqual(await poller.runPoll(createFakeClient({ mine: [buildPr("M1")], states: { M2: "OPEN" } }), settings), []);
  assert.deepStrictEqual(poller.getSnapshot().mine.map(p => p.id).sort(), ["M1", "M2"]);
  assert.deepStrictEqual(getTypes(await poller.runPoll(createFakeClient({ mine: [buildPr("M1")], states: { M2: "MERGED" } }), settings)), ["pr_merged"]);
});

test("reviewing moves a PR to reviewed, and new commits there alert", async () => {
  const { poller, settingsStore } = createTestPoller("poller-reviewed");
  const settings = settingsStore.loadSettings();
  await poller.runPoll(createFakeClient({ toReview: [buildPr("P", { head_sha: "a" })] }), settings);
  const events = await poller.runPoll(createFakeClient({ reviewed: [buildPr("P", { head_sha: "a" })] }), settings);
  assert.deepStrictEqual(poller.getSnapshot().reviewed.map(p => p.id), ["P"]);
  assert.deepStrictEqual(poller.getSnapshot().to_review, []);
  assert.ok(events.every(e => e.type !== "review_requested"));
  const later = await poller.runPoll(createFakeClient({ reviewed: [buildPr("P", { head_sha: "b" })] }), settings);
  assert.deepStrictEqual(getTypes(later), ["new_commits"]);
  assert.ok(later[0].message.includes("after your review"));
});

test("an unexpected error is reported and saved for other windows", async () => {
  const dir = createTempDir("poller-error");
  const settingsStore = createSettingsStore(path.join(dir, "settings.json"));
  const stateFile = path.join(dir, "state.json");
  const createClient = () => ({ fetchDashboard: async () => { throw new TypeError("x is undefined"); } });
  const poller = createPoller({ stateFile, settingsStore, getToken: async () => "token", createClient });
  await poller.checkOnce();
  assert.match(poller.buildPublicState().error, /unexpectedly/);
  const follower = createPoller({ stateFile, settingsStore, getToken: async () => "" });
  assert.match(follower.buildPublicState().error, /unexpectedly/);
});

test("without a GitHub sign-in nothing is fetched", async () => {
  const dir = createTempDir("poller-signed-out");
  let created = 0;
  const poller = createPoller({
    stateFile: path.join(dir, "state.json"), settingsStore: createSettingsStore(path.join(dir, "settings.json")),
    getToken: async () => "", createClient: () => { created += 1; return createFakeClient(); },
  });
  await poller.checkOnce();
  assert.strictEqual(poller.buildPublicState().signed_in, false);
  assert.strictEqual(created, 0);
});

function buildComment(login, minutesAgo, body = CLAIM_MARKER) {
  return { author: { login }, createdAt: new Date(Date.now() - minutesAgo * 60000).toISOString().replace(/\.\d+Z$/, "Z"), body };
}

async function runClaim(name, comments, { force = false, settings, pr = buildPr("P") } = {}) {
  const dir = createTempDir(name);
  const settingsStore = createSettingsStore(path.join(dir, "settings.json"));
  if (settings) settingsStore.saveSettings(settings);
  const posted = [];
  const client = {
    ...createFakeClient({ toReview: [pr] }),
    fetchClaims: async () => ({ viewer: "me", claims: parseReviewClaims(comments) }),
    postComment: async (_id, body) => { posted.push(body); return new Date().toISOString(); },
  };
  const poller = createPoller({ stateFile: path.join(dir, "state.json"), settingsStore, getToken: async () => "token", createClient: () => client });
  await poller.checkOnce();
  return { result: await poller.claimReview("P", force), posted, poller };
}

test("someone else's recent claim blocks unless forced", async () => {
  let { result, posted } = await runClaim("claim-block", [buildComment("alice", 10)]);
  assert.strictEqual(result.status, "claimed");
  assert.strictEqual(result.claims[0].login, "alice");
  assert.deepStrictEqual(posted, []);
  let poller;
  ({ result, posted, poller } = await runClaim("claim-force", [buildComment("alice", 10)], { force: true }));
  assert.deepStrictEqual(result, { status: "ok", posted: true });
  assert.strictEqual(posted.length, 1);
  assert.deepStrictEqual(poller.findPr("P").review_claims.map(c => c.login), ["me", "alice"]);
});

test("old claims expire and my own recent claim isn't repeated", async () => {
  let { result, posted } = await runClaim("claim-expired", [buildComment("alice", 31)]);
  assert.ok(result.posted && posted.length === 1);
  ({ result, posted } = await runClaim("claim-mine", [buildComment("me", 5)]));
  assert.deepStrictEqual(result, { status: "ok", posted: false });
  assert.deepStrictEqual(posted, []);
});

test("announcing can be turned off, and the skip time is a setting", async () => {
  const settings = { claude_review: { announce: false, claim_minutes: 60 } };
  let { result, posted } = await runClaim("claim-quiet", [], { settings });
  assert.deepStrictEqual(result, { status: "ok", posted: false });
  assert.deepStrictEqual(posted, []);
  ({ result } = await runClaim("claim-long", [buildComment("alice", 45)], { settings }));
  assert.strictEqual(result.status, "claimed");
});

test("a teammate who already reviewed no longer blocks", async () => {
  const pr = buildPr("P", { reviews: [{ author: "alice", state: "APPROVED", submitted_at: new Date().toISOString() }] });
  const { result } = await runClaim("claim-reviewed", [buildComment("alice", 10)], { pr });
  assert.strictEqual(result.status, "ok");
});
