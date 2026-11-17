const test = require("node:test");
const assert = require("node:assert");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  parsePullUrl, parseExtraArgs, resolveReviewSettings, buildClaudeArgs, buildShellArgs, selectCloneDir, buildRepoUrl, buildPtyEnv,
  quoteShell, checkRemoteMatches, buildReviewScript,
} = require("./review");

const PR = parsePullUrl("https://github.com/o/r/pull/9");
const SESSION = { sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e" };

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

test("extra args allow plain flags and refuse permission bypasses", () => {
  assert.deepStrictEqual(parseExtraArgs(" --add-dir ~/notes  --verbose "), ["--add-dir", "~/notes", "--verbose"]);
  assert.deepStrictEqual(parseExtraArgs(""), []);
  for (const text of ["--dangerously-skip-permissions", "--permission-mode bypassPermissions", "a;b", "$(id)", "x'y"]) {
    assert.strictEqual(parseExtraArgs(text), null, text);
  }
});

test("review settings expand ~ and fall back on bad values", () => {
  assert.deepStrictEqual(resolveReviewSettings({
    skill: " my-review ", repos_dir: "~/code", open_in: "terminal", terminal_app: "iTerm",
    permission_mode: "plan", model: "opus", effort: "high", extra_args: "--verbose",
  }, "/Users/me"), {
    skill: "my-review", reposDir: "/Users/me/code", openIn: "terminal", terminalApp: "iTerm",
    permissionMode: "plan", model: "opus", effort: "high", extraArgs: ["--verbose"],
  });
  assert.deepStrictEqual(resolveReviewSettings({
    skill: "a;b", repos_dir: "rel", open_in: "x", terminal_app: "x'y",
    permission_mode: "bypassPermissions", model: "a b", effort: "huge", extra_args: "--dangerously-skip-permissions",
  }, "/Users/me"), {
    skill: "gp-nitin-review-pr", reposDir: "/Users/me/Projects", openIn: "panel", terminalApp: "Terminal",
    permissionMode: "auto", model: "", effort: "", extraArgs: [],
  });
  assert.strictEqual(resolveReviewSettings(undefined, "/h").reposDir, "/h/Projects");
  assert.strictEqual(resolveReviewSettings({ permission_mode: "" }, "/h").permissionMode, "");
});

test("Claude gets a session name and ID, the chosen options and the skill prompt last", () => {
  const review = resolveReviewSettings({ model: "opus", effort: "high", extra_args: "--verbose" }, "/h");
  assert.deepStrictEqual(buildClaudeArgs(PR, review, SESSION), ["-n", "Review o/r#9", "--session-id", SESSION.sessionId,
    "--permission-mode", "auto", "--model", "opus", "--effort", "high", "--verbose", "/gp-nitin-review-pr https://github.com/o/r/pull/9"]);
  assert.deepStrictEqual(buildClaudeArgs(PR, resolveReviewSettings({ permission_mode: "" }, "/h"), SESSION),
    ["-n", "Review o/r#9", "--session-id", SESSION.sessionId, "/gp-nitin-review-pr https://github.com/o/r/pull/9"]);
});

test("a re-review resumes the saved session and runs the skill again", () => {
  assert.deepStrictEqual(buildClaudeArgs(PR, resolveReviewSettings({}, "/h"), { ...SESSION, resume: true }),
    ["--resume", SESSION.sessionId, "--permission-mode", "auto", "/gp-nitin-review-pr https://github.com/o/r/pull/9"]);
});

test("the shell passes Claude's arguments through untouched", () => {
  // The shell left open afterwards exits non-zero without a terminal, so only stdout matters.
  const { stdout } = spawnSync("/bin/sh", buildShellArgs("/bin/sh", ["a b", "$(id)", "it's"]).map(a => a.replace(/^-ilc$/, "-c")),
    { env: { PATH: `${__dirname}/test-bin:/usr/bin:/bin` }, input: "" });
  assert.strictEqual(stdout.toString().split("\n")[0], "[a b] [$(id)] [it's]");
});

test("a missing clone is cloned into the projects folder, then reviewed from inside it", () => {
  const dir = path.join(__dirname, "..", "tmp", "clone-test", "r");
  const clone = { repoUrl: "https://github.com/o/r", dir };
  const { stdout } = spawnSync("/bin/sh", buildShellArgs("/bin/sh", ["x y"], clone).map(a => a.replace(/^-ilc$/, "-c")),
    { env: { PATH: `${__dirname}/test-bin:/usr/bin:/bin` }, input: "" });
  const lines = stdout.toString().split("\n");
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  assert.strictEqual(lines[0], `No local clone of https://github.com/o/r yet, cloning into ${dir}`);
  assert.ok(lines.includes(`[repo] [clone] [https://github.com/o/r] [${dir}]`), lines.join("|"));
  assert.ok(lines.includes("[x y]"), lines.join("|"));
});

test("clone folder is <projects>/<repo>, or <owner>-<repo> when taken", () => {
  assert.strictEqual(selectCloneDir(PR, "/p", () => false), "/p/r");
  assert.strictEqual(selectCloneDir(PR, "/p", dir => dir === "/p/r"), "/p/o-r");
  assert.strictEqual(buildRepoUrl(PR), "https://github.com/o/r");
});

test("pty env drops nested-session and editor variables", () => {
  const env = buildPtyEnv({ PATH: "/bin", HOME: "/h", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", VSCODE_PID: "1",
    TERM_PROGRAM: "vscode", NODE_OPTIONS: "--x", ELECTRON_RUN_AS_NODE: "1" });
  assert.deepStrictEqual(env, { PATH: "/bin", HOME: "/h", TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "PR-Buddy" });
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

test("the terminal script runs Claude with every argument in the chosen folder", () => {
  const claudeArgs = buildClaudeArgs(PR, resolveReviewSettings({}, "/h"), SESSION);
  const script = buildReviewScript({ pr: PR, claudeArgs, cwd: "/Users/me/My Projects/r" });
  assert.ok(script.startsWith("#!/bin/zsh\n"));
  assert.ok(script.includes(`cd -- '/Users/me/My Projects/r' || exit 1`));
  assert.ok(script.includes(`'--permission-mode' 'auto' '/gp-nitin-review-pr https://github.com/o/r/pull/9'`));
  execFileSync("/bin/zsh", ["-n"], { input: script });
  const cloneScript = buildReviewScript({ pr: PR, claudeArgs, cwd: "/p", clone: { repoUrl: "https://github.com/o/r", dir: "/p/r" } });
  assert.ok(cloneScript.includes(`"\${SHELL:-/bin/zsh}" 'https://github.com/o/r' '/p/r' '-n'`), cloneScript);
  execFileSync("/bin/zsh", ["-n"], { input: cloneScript });
});
