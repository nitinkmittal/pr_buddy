const test = require("node:test");
const assert = require("node:assert");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  parsePullUrl, parseExtraArgs, checkReposDir, resolveReviewSettings, buildClaudeArgs, buildShellCommand, selectCloneDir, buildRepoUrl,
  buildPtyEnv, quoteShell, checkRemoteMatches, checkPullHost, buildReviewScript,
} = require("./review");

const PR = parsePullUrl("https://github.com/o/r/pull/9");
const SESSION = { sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e" };

test("pull URLs are parsed into their parts", () => {
  assert.deepStrictEqual(parsePullUrl("https://github.com/global-partners/cft/pull/42"),
    { host: "github.com", owner: "global-partners", repo: "cft", number: 42, url: "https://github.com/global-partners/cft/pull/42" });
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

test("extra args allow only a few harmless flags", () => {
  assert.deepStrictEqual(parseExtraArgs(" --add-dir ~/notes  --verbose "), ["--add-dir", "~/notes", "--verbose"]);
  assert.deepStrictEqual(parseExtraArgs("--fallback-model=sonnet --debug"), ["--fallback-model", "sonnet", "--debug"]);
  assert.deepStrictEqual(parseExtraArgs(""), []);
  for (const text of ["--dangerously-skip-permissions", "--permission-mode bypassPermissions", "a;b", "$(id)", "x'y",
    "--allowedTools=Bash", "--allowedTools Bash", "--settings=/x.json", "--mcp-config /x.json", "--plugin-dir=/x",
    "--add-dir", "--add-dir --allowedTools", "--verbose=1", "-p", "notes"]) {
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
    skill: "code-review", reposDir: "/Users/me/Projects", openIn: "panel", terminalApp: "Terminal",
    permissionMode: "auto", model: "", effort: "", extraArgs: [],
  });
  assert.strictEqual(resolveReviewSettings(undefined, "/h").reposDir, "/h/Projects");
  assert.strictEqual(resolveReviewSettings({ permission_mode: "" }, "/h").permissionMode, "");
  for (const dir of ["~/.claude/skills", "~/Library/x", "/etc", "~", "/Users/me/../other", "~/code/.hidden"]) {
    assert.strictEqual(resolveReviewSettings({ repos_dir: dir }, "/Users/me").reposDir, "/Users/me/Projects", dir);
  }
  assert.ok(checkReposDir("/Users/me/src/work", "/Users/me"));
});

test("PRs must come from github.com or the configured Enterprise host", () => {
  assert.ok(checkPullHost(PR, "https://api.github.com/graphql"));
  assert.ok(checkPullHost(PR, undefined));
  assert.ok(!checkPullHost(parsePullUrl("https://evil.example/o/r/pull/1"), "https://api.github.com/graphql"));
  assert.ok(checkPullHost(parsePullUrl("https://ghe.corp/o/r/pull/1"), "https://ghe.corp/api/graphql"));
  assert.ok(!checkPullHost(PR, "https://ghe.corp/api/graphql"));
});

test("Claude gets a session name and ID, the chosen options and the skill prompt last", () => {
  const review = resolveReviewSettings({ model: "opus", effort: "high", extra_args: "--verbose" }, "/h");
  assert.deepStrictEqual(buildClaudeArgs(PR, review, SESSION), ["-n", "Review o/r#9", "--session-id", SESSION.sessionId,
    "--permission-mode", "auto", "--model", "opus", "--effort", "high", "--verbose", "/code-review https://github.com/o/r/pull/9"]);
  assert.deepStrictEqual(buildClaudeArgs(PR, resolveReviewSettings({ permission_mode: "" }, "/h"), SESSION),
    ["-n", "Review o/r#9", "--session-id", SESSION.sessionId, "/code-review https://github.com/o/r/pull/9"]);
});

test("a re-review resumes the saved session and runs the skill again", () => {
  assert.deepStrictEqual(buildClaudeArgs(PR, resolveReviewSettings({}, "/h"), { ...SESSION, resume: true }),
    ["--resume", SESSION.sessionId, "--permission-mode", "auto", "/code-review https://github.com/o/r/pull/9"]);
});

test("opening Claude without running the review leaves out the skill prompt", () => {
  const review = resolveReviewSettings({ extra_args: "--verbose" }, "/h");
  assert.deepStrictEqual(buildClaudeArgs(PR, review, { ...SESSION, resume: true, run: false }),
    ["--resume", SESSION.sessionId, "--permission-mode", "auto", "--verbose"]);
  assert.deepStrictEqual(buildClaudeArgs(PR, review, { ...SESSION, run: false }),
    ["-n", "Review o/r#9", "--session-id", SESSION.sessionId, "--permission-mode", "auto", "--verbose"]);
});

test("the shell passes Claude's arguments through untouched", () => {
  // The shell left open afterwards exits non-zero without a terminal, so only stdout matters.
  const { stdout } = spawnSync("/bin/sh", buildShellCommand("/bin/sh", ["a b", "$(id)", "it's"])[1].map(a => a.replace(/^-ilc$/, "-c")),
    { env: { PATH: `${__dirname}/test-bin:/usr/bin:/bin` }, input: "" });
  assert.strictEqual(stdout.toString().split("\n")[0], "[a b] [$(id)] [it's]");
});

test("a missing clone is cloned into the projects folder, then reviewed from inside it", () => {
  const dir = path.join(__dirname, "..", "tmp", "clone-test", "r");
  const clone = { repoUrl: "https://github.com/o/r", dir };
  const { stdout } = spawnSync("/bin/sh", buildShellCommand("/bin/sh", ["x y"], clone)[1].map(a => a.replace(/^-ilc$/, "-c")),
    { env: { PATH: `${__dirname}/test-bin:/usr/bin:/bin` }, input: "" });
  const lines = stdout.toString().split("\n");
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  assert.strictEqual(lines[0], `No local clone of https://github.com/o/r yet, cloning into ${dir}`);
  assert.ok(lines.includes(`[repo] [clone] [https://github.com/o/r] [${dir}]`), lines.join("|"));
  assert.ok(lines.includes("[x y]"), lines.join("|"));
});

test("a non-POSIX login shell still runs the program, then stays open", () => {
  const [file, args] = buildShellCommand("/opt/homebrew/bin/fish", ["x"]);
  assert.strictEqual(file, "/bin/zsh");
  assert.strictEqual(args[2], "/opt/homebrew/bin/fish");
  assert.strictEqual(buildShellCommand("/bin/bash", ["x"])[0], "/bin/bash");
});

test("clone folder is <projects>/<repo>, then <owner>-<repo>, then numbered", () => {
  assert.strictEqual(selectCloneDir(PR, "/p", () => false), "/p/r");
  assert.strictEqual(selectCloneDir(PR, "/p", dir => dir === "/p/r"), "/p/o-r");
  assert.strictEqual(selectCloneDir(PR, "/p", dir => ["/p/r", "/p/o-r"].includes(dir)), "/p/r-2");
  assert.strictEqual(buildRepoUrl(PR), "https://github.com/o/r");
});

test("pty env drops nested-session and editor variables", () => {
  const env = buildPtyEnv({ PATH: "/bin", HOME: "/h", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", VSCODE_PID: "1",
    TERM_PROGRAM: "vscode", NODE_OPTIONS: "--x", ELECTRON_RUN_AS_NODE: "1" });
  assert.deepStrictEqual(env, { PATH: "/bin", HOME: "/h", TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "PR-Buddy" });
});

test("remote check accepts https and ssh remotes for the same host and repo only", () => {
  const pr = parsePullUrl("https://github.com/global-partners/cft/pull/1");
  assert.ok(checkRemoteMatches("https://github.com/Global-Partners/cft.git\n", pr));
  assert.ok(checkRemoteMatches("git@github.com:global-partners/cft", pr));
  assert.ok(checkRemoteMatches("ssh://git@ssh.github.com:443/global-partners/cft.git", pr));
  assert.ok(!checkRemoteMatches("https://github.com/global-partners/cft-old.git", pr));
  assert.ok(!checkRemoteMatches("https://github.com/someone-else/cft.git", pr));
  assert.ok(!checkRemoteMatches("https://ghe.corp/global-partners/cft.git", pr));
  assert.ok(!checkRemoteMatches("https://github.com/x/global-partners/cft.git", pr));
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
  assert.ok(script.includes(`'--permission-mode' 'auto' '/code-review https://github.com/o/r/pull/9'`));
  execFileSync("/bin/zsh", ["-n"], { input: script });
  const cloneScript = buildReviewScript({ pr: PR, claudeArgs, cwd: "/p", clone: { repoUrl: "https://github.com/o/r", dir: "/p/r" } });
  assert.ok(cloneScript.includes(`"\${SHELL:-/bin/zsh}" 'https://github.com/o/r' '/p/r' '-n'`), cloneScript);
  execFileSync("/bin/zsh", ["-n"], { input: cloneScript });
});
