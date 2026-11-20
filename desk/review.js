// "Review with Claude" helpers, kept free of Electron so they can be unit-tested.
const path = require("node:path");

const DEFAULT_REVIEW = {
  skill: "code-review", repos_dir: "~/Projects", open_in: "panel", terminal_app: "Terminal",
  permission_mode: "auto", model: "", effort: "", extra_args: "",
};
// bypassPermissions is left out on purpose: the PR under review is untrusted input.
const PERMISSION_MODES = new Set(["", "auto", "acceptEdits", "manual", "plan", "dontAsk"]);
const EFFORTS = new Set(["", "low", "medium", "high", "xhigh", "max"]);
const OPEN_IN = new Set(["panel", "terminal"]);
const NAME_PART = /^[A-Za-z0-9_.-]+$/;
const SKILL_NAME = /^[A-Za-z0-9][\w:.-]{0,99}$/;
const TERMINAL_APP = /^[\w][\w .-]{0,59}$/;
const MODEL_NAME = /^[\w.:[\]-]{0,80}$/;
const EXTRA_VALUE = /^[\w@%+=:,./~-]+$/;
// Only flags that can't widen what Claude may run unprompted (no --allowedTools, --settings, --mcp-config…).
const VALUE_FLAGS = new Set(["--add-dir", "--fallback-model", "--agent"]);
const PLAIN_FLAGS = new Set(["--verbose", "--debug"]);
// Shells that can run our POSIX programs; for others (fish, nu…) zsh runs them and the user's shell comes after.
const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
// Inherited from whatever launched the desk app; they'd confuse Claude (nested-session guard) or the skill (editor detection).
const DROPPED_ENV = /^(CLAUDECODE|CLAUDE_CODE_.*|VSCODE_.*|ELECTRON_.*|TERM_PROGRAM.*|NODE_OPTIONS|CURSOR_.*)$/;

// Only https://<host>/<owner>/<repo>/pull/<number>; the result is all the terminal ever sees.
function parsePullUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parts.length !== 4 || parts[2] !== "pull" || !/^\d{1,9}$/.test(parts[3])) return null;
  if (![parsed.hostname, parts[0], parts[1]].every(p => NAME_PART.test(p)) || parts[1] === "." || parts[1] === "..") return null;
  const [owner, repo, , number] = parts;
  return { host: parsed.host, owner, repo, number: Number(number), url: `https://${parsed.host}/${owner}/${repo}/pull/${number}` };
}

// Allowed: --verbose, --debug, and --add-dir / --fallback-model / --agent with a plain value (also as --flag=value).
function parseExtraArgs(text) {
  const tokens = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length > 20) return null;
  const args = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const [flag, inline] = tokens[i].split(/=(.*)/s);
    if (PLAIN_FLAGS.has(flag) && inline === undefined) {
      args.push(flag);
      continue;
    }
    const value = inline ?? tokens[++i];
    if (!VALUE_FLAGS.has(flag) || !value || value.startsWith("-") || !EXTRA_VALUE.test(value)) return null;
    args.push(flag, value);
  }
  return args;
}

// The projects folder must be a normal folder in your home: not hidden (e.g. ~/.claude) and not ~/Library.
function checkReposDir(dir, home) {
  const rel = path.relative(home, dir);
  if (!home || !rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  return parts[0] !== "Library" && !parts.some(part => part.startsWith("."));
}

// Settings come from the server; anything malformed falls back to the default.
function resolveReviewSettings(saved, home = "") {
  const source = saved && typeof saved === "object" ? saved : {};
  const pick = (key, ok) => {
    const value = typeof source[key] === "string" ? source[key].trim() : undefined;
    return value !== undefined && ok(value) ? value : DEFAULT_REVIEW[key];
  };
  const expand = dir => path.resolve(dir.replace(/^~(?=$|\/)/, home));
  const reposDir = pick("repos_dir", v => /^[~/]/.test(v) && !/[\x00-\x1f\x7f]/.test(v) && checkReposDir(expand(v), home));
  return {
    skill: pick("skill", v => SKILL_NAME.test(v)),
    reposDir: expand(reposDir),
    openIn: pick("open_in", v => OPEN_IN.has(v)),
    terminalApp: pick("terminal_app", v => TERMINAL_APP.test(v)),
    permissionMode: pick("permission_mode", v => PERMISSION_MODES.has(v)),
    model: pick("model", v => MODEL_NAME.test(v)),
    effort: pick("effort", v => EFFORTS.has(v)),
    extraArgs: parseExtraArgs(pick("extra_args", v => parseExtraArgs(v) !== null)),
  };
}

// New review: a session ID we pick, so it can be resumed later. Re-review: resume it and run the skill again.
// run=false just opens the session (new or resumed) without sending the skill prompt.
function buildClaudeArgs(pr, review, { sessionId, resume = false, run = true }) {
  const args = resume ? ["--resume", sessionId] : ["-n", `Review ${pr.owner}/${pr.repo}#${pr.number}`, "--session-id", sessionId];
  if (review.permissionMode) args.push("--permission-mode", review.permissionMode);
  if (review.model) args.push("--model", review.model);
  if (review.effort) args.push("--effort", review.effort);
  return run ? [...args, ...review.extraArgs, `/${review.skill} ${pr.url}`] : [...args, ...review.extraArgs];
}

// A login shell (so PATH and certs match a normal terminal) runs Claude, then $0 (your shell) stays open for follow-ups.
const SHELL_PROGRAM = 'claude "$@"; exec "$0" -il';
// No local clone yet: clone into the projects folder first ($1 = repo URL, $2 = folder), then review from inside it.
const CLONE_PROGRAM = 'printf "No local clone of %s yet, cloning into %s\\n\\n" "$1" "$2"; '
  + 'gh repo clone "$1" "$2" && cd -- "$2" && shift 2 && claude "$@"; exec "$0" -il';

function resolveProgramShell(shell) {
  return POSIX_SHELLS.has(path.basename(shell)) ? shell : "/bin/zsh";
}

// Returns [program to run, its args]; the user's own shell is $0 so it's what stays open afterwards.
function buildShellCommand(shell, claudeArgs, clone = null) {
  const args = clone
    ? ["-ilc", CLONE_PROGRAM, shell, clone.repoUrl, clone.dir, ...claudeArgs]
    : ["-ilc", SHELL_PROGRAM, shell, ...claudeArgs];
  return [resolveProgramShell(shell), args];
}

// Where a missing clone goes: <projects>/<repo>, else <owner>-<repo>, else a numbered name; `checkTaken` covers in-flight clones too.
function selectCloneDir(pr, reposDir, checkTaken) {
  const names = [pr.repo, `${pr.owner}-${pr.repo}`, ...Array.from({ length: 98 }, (_, i) => `${pr.repo}-${i + 2}`)];
  const dir = names.map(name => path.join(reposDir, name)).find(candidate => !checkTaken(candidate));
  return dir || path.join(reposDir, `${pr.repo}-${Date.now()}`);
}

function buildRepoUrl(pr) {
  return pr.url.replace(/\/pull\/\d+$/, "");
}

function buildPtyEnv(env) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !DROPPED_ENV.test(key)));
  return { ...clean, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "PR-Buddy" };
}

function quoteShell(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// True when a git remote points at host/owner/repo: https://h/o/r.git, git@h:o/r, ssh://git@h:22/o/r.
function checkRemoteMatches(remote, pr) {
  const match = String(remote).trim().toLowerCase().replace(/\.git$/, "").replace(/\/$/, "")
    .match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/](.+)$/);
  if (!match) return false;
  // GitHub's ssh-over-443 host is the same server.
  const host = match[1] === "ssh.github.com" ? "github.com" : match[1];
  return host === pr.host.toLowerCase() && match[2] === `${pr.owner}/${pr.repo}`.toLowerCase();
}

// PRs may only come from github.com or your Enterprise host (taken from the GraphQL endpoint in Settings).
function checkPullHost(pr, graphqlUrl) {
  let host = "github.com";
  try {
    const parsed = new URL(graphqlUrl);
    host = parsed.hostname === "api.github.com" ? "github.com" : parsed.hostname;
  } catch { /* default */ }
  return pr.host.toLowerCase() === host.toLowerCase();
}

// For a separate terminal app: a self-deleting .command script.
function buildReviewScript({ pr, claudeArgs, cwd, clone = null }) {
  const title = `Claude review: ${pr.owner}/${pr.repo}#${pr.number}`;
  const shell = '"${SHELL:-/bin/zsh}"';
  return [
    "#!/bin/zsh",
    'rm -f -- "$0"',
    `printf '\\033]0;%s\\007' ${quoteShell(title)}`,
    `cd -- ${quoteShell(cwd)} || exit 1`,
    // A non-POSIX $SHELL (fish…) can't run the program, so zsh does and $SHELL stays open afterwards.
    `case "\${SHELL##*/}" in sh|bash|zsh|dash|ksh) RUN=${shell} ;; *) RUN=/bin/zsh ;; esac`,
    `exec "$RUN" ${buildShellCommand("", claudeArgs, clone)[1].map((a, i) => (i === 2 ? shell : quoteShell(a))).join(" ")}`,
    "",
  ].join("\n");
}

module.exports = {
  DEFAULT_REVIEW, parsePullUrl, parseExtraArgs, checkReposDir, resolveReviewSettings, buildClaudeArgs, buildShellCommand, selectCloneDir,
  buildRepoUrl, buildPtyEnv, quoteShell, checkRemoteMatches, checkPullHost, buildReviewScript,
};
