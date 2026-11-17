// "Review with Claude" helpers, kept free of Electron so they can be unit-tested.
const path = require("node:path");

const DEFAULT_REVIEW = {
  skill: "gp-nitin-review-pr", repos_dir: "~/Projects", open_in: "panel", terminal_app: "Terminal",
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
const EXTRA_ARG = /^[\w@%+=:,./~-]+$/;
const FORBIDDEN_ARG = /dangerously|bypassPermissions/i;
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
  return { owner, repo, number: Number(number), url: `https://${parsed.host}/${owner}/${repo}/pull/${number}` };
}

function parseExtraArgs(text) {
  const args = String(text || "").trim().split(/\s+/).filter(Boolean);
  return args.length <= 20 && args.every(a => EXTRA_ARG.test(a) && !FORBIDDEN_ARG.test(a)) ? args : null;
}

// Settings come from the server; anything malformed falls back to the default.
function resolveReviewSettings(saved, home = "") {
  const source = saved && typeof saved === "object" ? saved : {};
  const pick = (key, ok) => {
    const value = typeof source[key] === "string" ? source[key].trim() : undefined;
    return value !== undefined && ok(value) ? value : DEFAULT_REVIEW[key];
  };
  const reposDir = pick("repos_dir", v => /^[~/]/.test(v) && !/[\x00-\x1f\x7f]/.test(v));
  return {
    skill: pick("skill", v => SKILL_NAME.test(v)),
    reposDir: path.resolve(reposDir.replace(/^~(?=$|\/)/, home)),
    openIn: pick("open_in", v => OPEN_IN.has(v)),
    terminalApp: pick("terminal_app", v => TERMINAL_APP.test(v)),
    permissionMode: pick("permission_mode", v => PERMISSION_MODES.has(v)),
    model: pick("model", v => MODEL_NAME.test(v)),
    effort: pick("effort", v => EFFORTS.has(v)),
    extraArgs: parseExtraArgs(pick("extra_args", v => parseExtraArgs(v) !== null)),
  };
}

// New review: a session ID we pick, so it can be resumed later. Re-review: resume it and run the skill again.
function buildClaudeArgs(pr, review, { sessionId, resume = false }) {
  const args = resume ? ["--resume", sessionId] : ["-n", `Review ${pr.owner}/${pr.repo}#${pr.number}`, "--session-id", sessionId];
  if (review.permissionMode) args.push("--permission-mode", review.permissionMode);
  if (review.model) args.push("--model", review.model);
  if (review.effort) args.push("--effort", review.effort);
  return [...args, ...review.extraArgs, `/${review.skill} ${pr.url}`];
}

// A login shell (so PATH and certs match a normal terminal) runs Claude, then stays open for follow-ups.
const SHELL_PROGRAM = 'claude "$@"; exec "$0" -il';
// No local clone yet: clone into the projects folder first ($1 = repo URL, $2 = folder), then review from inside it.
const CLONE_PROGRAM = 'printf "No local clone of %s yet, cloning into %s\\n\\n" "$1" "$2"; '
  + 'gh repo clone "$1" "$2" && cd -- "$2" && shift 2 && claude "$@"; exec "$0" -il';

function buildShellArgs(shell, claudeArgs, clone = null) {
  return clone
    ? ["-ilc", CLONE_PROGRAM, shell, clone.repoUrl, clone.dir, ...claudeArgs]
    : ["-ilc", SHELL_PROGRAM, shell, ...claudeArgs];
}

// Where a missing clone goes: <projects>/<repo>, or <projects>/<owner>-<repo> if that name is taken.
function selectCloneDir(pr, reposDir, checkExists) {
  const plain = path.join(reposDir, pr.repo);
  return checkExists(plain) ? path.join(reposDir, `${pr.owner}-${pr.repo}`) : plain;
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

// True when a git remote URL points at owner/repo, e.g. https://github.com/o/r.git or git@github.com:o/r.
function checkRemoteMatches(remote, owner, repo) {
  const tail = String(remote).trim().replace(/\.git$/, "").toLowerCase();
  const want = `${owner}/${repo}`.toLowerCase();
  return tail.endsWith(`/${want}`) || tail.endsWith(`:${want}`);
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
    `exec ${shell} ${buildShellArgs("", claudeArgs, clone).map((a, i) => (i === 2 ? shell : quoteShell(a))).join(" ")}`,
    "",
  ].join("\n");
}

module.exports = {
  DEFAULT_REVIEW, parsePullUrl, parseExtraArgs, resolveReviewSettings, buildClaudeArgs, buildShellArgs, selectCloneDir, buildRepoUrl,
  buildPtyEnv, quoteShell, checkRemoteMatches, buildReviewScript,
};
