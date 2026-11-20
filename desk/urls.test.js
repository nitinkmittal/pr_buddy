const test = require("node:test");
const assert = require("node:assert");
const { buildTabTitle, checkSameOrigin, checkWebUrl, getGithubPageKey, resolveGithubHosts } = require("./urls");

const ORIGIN = "http://localhost:8787";

test("same origin accepts the server and its paths", () => {
  assert.ok(checkSameOrigin("http://localhost:8787/?tab=mine", ORIGIN));
  assert.ok(checkSameOrigin("http://localhost:8787", ORIGIN));
});

test("same origin rejects look-alikes and other ports or schemes", () => {
  for (const url of ["http://localhost:8787.attacker.example/", "http://localhost:8788/", "https://localhost:8787/",
    "http://attacker.example/?http://localhost:8787", "not a url", ""]) {
    assert.ok(!checkSameOrigin(url, ORIGIN), url);
  }
});

test("only http(s) links may be opened externally", () => {
  assert.ok(checkWebUrl("https://github.com/o/r/pull/1"));
  for (const url of ["file:///System/Applications/Calculator.app", "javascript:alert(1)", "smb://host/share",
    "vscode://file/etc/passwd", "data:text/html,hi", "garbage"]) {
    assert.ok(!checkWebUrl(url), url);
  }
});

test("GitHub hosts are github.com plus the Enterprise host from the GraphQL URL", () => {
  assert.deepStrictEqual([...resolveGithubHosts("https://api.github.com/graphql")], ["github.com"]);
  assert.deepStrictEqual([...resolveGithubHosts(undefined)], ["github.com"]);
  assert.deepStrictEqual([...resolveGithubHosts("https://GHE.corp/api/graphql")], ["github.com", "ghe.corp"]);
  assert.deepStrictEqual([...resolveGithubHosts("http://ghe.corp/api/graphql")], ["github.com"]);
});

test("a PR's pages share one in-app window; other GitHub pages get their own; other sites none", () => {
  const hosts = resolveGithubHosts("https://ghe.corp/api/graphql");
  const pr = "https://github.com/o/r/pull/9";
  for (const url of [pr, `${pr}/files`, `${pr}#issuecomment-1`, `${pr}/commits/abc?x=1`, "https://github.com/O/R/pull/9/"]) {
    assert.strictEqual(getGithubPageKey(url, hosts), pr, url);
  }
  assert.strictEqual(getGithubPageKey("https://github.com/o/r/pull/90", hosts), "https://github.com/o/r/pull/90");
  assert.strictEqual(getGithubPageKey("https://github.com/o/r/issues/9#x", hosts), pr);
  assert.strictEqual(getGithubPageKey("https://ghe.corp/o/r/pull/1/files", hosts), "https://ghe.corp/o/r/pull/1");
  assert.strictEqual(getGithubPageKey("https://github.com/o/r/blob/main/a.py/", hosts), "https://github.com/o/r/blob/main/a.py");
  for (const url of ["https://evil.example/o/r/pull/1", "http://github.com/o/r/pull/1", "https://u:p@github.com/o/r/pull/1",
    "https://github.com.evil.example/o/r/pull/1", "javascript:alert(1)", ""]) {
    assert.strictEqual(getGithubPageKey(url, hosts), null, url);
  }
});

test("tab titles lead with the PR number and drop GitHub's suffixes", () => {
  assert.strictEqual(buildTabTitle("feat: prices by RishikaReddyV · Pull Request #370 · global-partners/pds"), "#370 feat: prices");
  assert.strictEqual(buildTabTitle("Fix login · Issue #3 · o/r"), "#3 Fix login");
  assert.strictEqual(buildTabTitle("Pull requests · GitHub"), "Pull requests");
  assert.strictEqual(buildTabTitle(""), "GitHub");
});
