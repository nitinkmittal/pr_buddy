const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { checkSessionExists, createSessionStore } = require("./review-sessions");

const ROOT = path.join(__dirname, "..", "tmp", "session-store-test");
const CLAUDE_DIR = path.join(ROOT, "claude");
const REPO_DIR = path.join(ROOT, "repo");
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const URL = "https://github.com/o/r/pull/9";

function createClaudeSession(id) {
  const dir = path.join(CLAUDE_DIR, "projects", "-repo");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), "{}\n");
}

test.beforeEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(REPO_DIR, { recursive: true });
});
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test("a session exists only once Claude has saved it", () => {
  assert.ok(!checkSessionExists(ID, CLAUDE_DIR));
  createClaudeSession(ID);
  assert.ok(checkSessionExists(ID, CLAUDE_DIR));
  assert.ok(!checkSessionExists("../../etc/passwd", CLAUDE_DIR));
});

test("saved sessions are resumable only while Claude's file and the folder exist", () => {
  const store = createSessionStore(path.join(ROOT, "sessions"), CLAUDE_DIR);
  store.saveSession(URL, ID, REPO_DIR);
  assert.strictEqual(store.getSession(URL), null);
  createClaudeSession(ID);
  assert.strictEqual(store.getSession(URL).sessionId, ID);
  assert.deepStrictEqual(store.listResumable(), [URL]);
  fs.rmSync(REPO_DIR, { recursive: true });
  assert.strictEqual(store.getSession(URL), null);
});

test("listing prunes sessions that are gone, after a grace period", () => {
  const dir = path.join(ROOT, "sessions");
  let now = Date.now();
  const store = createSessionStore(dir, CLAUDE_DIR, { now: () => now });
  createClaudeSession(ID);
  store.saveSession(URL, ID, REPO_DIR);
  store.saveSession("https://github.com/o/r/pull/10", "11111111-2222-4333-8444-555555555555", REPO_DIR);
  assert.deepStrictEqual(store.listResumable(), [URL]);
  assert.strictEqual(fs.readdirSync(dir).length, 2);
  now += 25 * 60 * 60 * 1000;
  assert.deepStrictEqual(store.listResumable(), [URL]);
  assert.strictEqual(fs.readdirSync(dir).length, 1);
});

test("a just-started session isn't pruned before Claude saves its file", () => {
  const store = createSessionStore(path.join(ROOT, "sessions"), CLAUDE_DIR);
  store.saveSession(URL, ID, REPO_DIR);
  assert.deepStrictEqual(store.listResumable(), []);
  createClaudeSession(ID);
  assert.deepStrictEqual(store.listResumable(), [URL]);
});

test("windows saving sessions for different PRs at once don't overwrite each other", () => {
  const dir = path.join(ROOT, "sessions");
  const a = createSessionStore(dir, CLAUDE_DIR);
  const b = createSessionStore(dir, CLAUDE_DIR);
  const ID2 = "11111111-2222-4333-8444-555555555555";
  createClaudeSession(ID);
  createClaudeSession(ID2);
  a.saveSession(URL, ID, REPO_DIR);
  b.saveSession("https://github.com/o/r/pull/10", ID2, REPO_DIR);
  assert.deepStrictEqual(a.listResumable().sort(), [URL, "https://github.com/o/r/pull/10"].sort());
});

test("the old single sessions file is split into per-PR files once", () => {
  const legacyFile = path.join(ROOT, "review-sessions.json");
  fs.writeFileSync(legacyFile, JSON.stringify({ [URL]: { sessionId: ID, cwd: REPO_DIR, updatedAt: new Date().toISOString() } }));
  createClaudeSession(ID);
  const store = createSessionStore(path.join(ROOT, "sessions"), CLAUDE_DIR, { legacyFile });
  assert.ok(!fs.existsSync(legacyFile));
  assert.strictEqual(store.getSession(URL).sessionId, ID);
  assert.deepStrictEqual(store.listResumable(), [URL]);
});

test("corrupt or misplaced session files are ignored and removed", () => {
  const dir = path.join(ROOT, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "junk.json"), "{not json");
  fs.writeFileSync(path.join(dir, "wrong.json"), JSON.stringify({ url: URL, sessionId: ID, cwd: REPO_DIR, updatedAt: "2020-01-01T00:00:00Z" }));
  createClaudeSession(ID);
  const store = createSessionStore(dir, CLAUDE_DIR);
  assert.deepStrictEqual(store.listResumable(), []);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});
