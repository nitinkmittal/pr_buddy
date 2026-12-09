// Shared builders for the tests.
const fs = require("node:fs");
const path = require("node:path");

function buildPr(id = "PR1", overrides = {}) {
  return {
    id, number: 1, title: "Fix bug", url: "https://github.com/o/r/pull/1",
    repo: "o/r", author: "alice", author_avatar: null, is_draft: false,
    created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z",
    review_decision: null, mergeable: "MERGEABLE", comments: 0, head_sha: "aaa",
    checks: "PENDING", pending_reviewers: ["bob"], reviews: [],
    ...overrides,
  };
}

// A fresh folder under the project's tmp/, removed first if a previous run left it.
function createTempDir(name) {
  const dir = path.join(__dirname, "..", "tmp", "tests", name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = { buildPr, createTempDir };
