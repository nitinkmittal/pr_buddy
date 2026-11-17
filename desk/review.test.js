const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const { parsePullUrl, resolveReviewSettings, quoteShell, checkRemoteMatches, buildReviewScript } = require("./review");

test("pull URLs are parsed into their parts", () => {
  assert.deepStrictEqual(parsePullUrl("https://github.com/global-partners/cft/pull/42"),
    { owner: "global-partners", repo: "cft", number: 42, url: "https://github.com/global-partners/cft/pull/42" });
  assert.strictEqual(parsePullUrl("https://ghe.example.com/o/r.x/pull/7/").url, "https://ghe.example.com/o/r.x/pull/7");
});

test("anything that isn't a plain https pull URL is rejected", () => {
  for (const url of ["http://github.com/o/r/pull/1", "https://github.com/o/r/issues/1", "https://github.com/o/r/pull/1/files",
    "https://github.com/o/r/pull/abc", "https://github.com/o/r'$(id)/pull/1", "https://github.com/o/../pull/1",
    "https://github.com/o/r/pull/1?x=1", "https://github.com/o/r/pull/1#x", "https://u:p@github.com/o/r/pull/1",
    "file:///etc/passwd", "not a url", ""]) {
    assert.strictEqual(parsePullUrl(url), null, url);
  }
});

test("review settings expand ~ and fall back on bad values", () => {
  assert.deepStrictEqual(resolveReviewSettings({ skill: " my-review ", repos_dir: "~/code", terminal_app: "iTerm" }, "/Users/me"),
    { skill: "my-review", terminalApp: "iTerm", reposDir: "/Users/me/code" });
  assert.deepStrictEqual(resolveReviewSettings({ skill: "a;b", repos_dir: "rel", terminal_app: "x'y" }, "/Users/me"),
    { skill: "gp-nitin-review-pr", terminalApp: "Terminal", reposDir: "/Users/me/Projects" });
  assert.strictEqual(resolveReviewSettings(undefined, "/h").reposDir, "/h/Projects");
});

test("remote check accepts https and ssh remotes for the same repo only", () => {
  assert.ok(checkRemoteMatches("https://github.com/Global-Partners/cft.git\n", "global-partners", "cft"));
  assert.ok(checkRemoteMatches("git@github.com:global-partners/cft", "global-partners", "cft"));
  assert.ok(!checkRemoteMatches("https://github.com/global-partners/cft-old.git", "global-partners", "cft"));
  assert.ok(!checkRemoteMatches("https://github.com/someone-else/cft.git", "global-partners", "cft"));
});

test("quoted values survive the shell unchanged", () => {
  for (const value of ["plain", "it's", "a b", "$(id)", "`id`", "'; rm -rf ~; '"]) {
    assert.strictEqual(execFileSync("/bin/sh", ["-c", `printf %s ${quoteShell(value)}`]).toString(), value);
  }
});

test("the script runs Claude with the skill and PR in the chosen folder", () => {
  const pr = parsePullUrl("https://github.com/o/r/pull/9");
  const script = buildReviewScript({ pr, skill: "gp-nitin-review-pr", cwd: "/Users/me/My Projects/r" });
  assert.ok(script.startsWith("#!/bin/zsh\n"));
  assert.ok(script.includes(`cd -- '/Users/me/My Projects/r' || exit 1`));
  assert.ok(script.includes(`claude '\\''/gp-nitin-review-pr https://github.com/o/r/pull/9'\\''`));
  execFileSync("/bin/zsh", ["-n"], { input: script });
});
