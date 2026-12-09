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
  const store = createSessionStore(path.join(ROOT, "sessions.json"), CLAUDE_DIR);
  store.saveSession(URL, ID, REPO_DIR);
  assert.strictEqual(store.getSession(URL), null);
  createClaudeSession(ID);
  assert.strictEqual(store.getSession(URL).sessionId, ID);
  assert.deepStrictEqual(store.listResumable(), [URL]);
  fs.rmSync(REPO_DIR, { recursive: true });
  assert.strictEqual(store.getSession(URL), null);
});

test("listing prunes sessions that are gone", () => {
  const file = path.join(ROOT, "sessions.json");
  const store = createSessionStore(file, CLAUDE_DIR);
  createClaudeSession(ID);
  store.saveSession(URL, ID, REPO_DIR);
  store.saveSession("https://github.com/o/r/pull/10", "11111111-2222-4333-8444-555555555555", REPO_DIR);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  saved["https://github.com/o/r/pull/10"].updatedAt = "2020-01-01T00:00:00.000Z";
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.deepStrictEqual(store.listResumable(), [URL]);
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), [URL]);
});

test("a just-started session isn't pruned before Claude saves its file", () => {
  const file = path.join(ROOT, "sessions.json");
  const store = createSessionStore(file, CLAUDE_DIR);
  store.saveSession(URL, ID, REPO_DIR);
  assert.deepStrictEqual(store.listResumable(), []);
  createClaudeSession(ID);
  assert.deepStrictEqual(store.listResumable(), [URL]);
});

test("a corrupt store file is treated as empty", () => {
  const file = path.join(ROOT, "sessions.json");
  fs.writeFileSync(file, "{not json");
  assert.deepStrictEqual(createSessionStore(file, CLAUDE_DIR).listResumable(), []);
});
