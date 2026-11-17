// Builds the terminal script for "Review with Claude", kept free of Electron so it can be unit-tested.
const path = require("node:path");

const DEFAULT_REVIEW = { skill: "gp-nitin-review-pr", repos_dir: "~/Projects", terminal_app: "Terminal" };
const NAME_PART = /^[A-Za-z0-9_.-]+$/;
const SKILL_NAME = /^[A-Za-z0-9][\w:.-]{0,99}$/;
const TERMINAL_APP = /^[\w][\w .-]{0,59}$/;

// Only https://<host>/<owner>/<repo>/pull/<number>; the result is all the script ever sees.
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

// Settings come from the server; anything malformed falls back to the default.
function resolveReviewSettings(saved = {}, home = "") {
  const pick = (key, ok) => (typeof saved[key] === "string" && ok(saved[key].trim()) ? saved[key].trim() : DEFAULT_REVIEW[key]);
  const reposDir = pick("repos_dir", v => /^[~/]/.test(v) && !/[\x00-\x1f\x7f]/.test(v));
  return {
    skill: pick("skill", v => SKILL_NAME.test(v)),
    terminalApp: pick("terminal_app", v => TERMINAL_APP.test(v)),
    reposDir: path.resolve(reposDir.replace(/^~(?=$|\/)/, home)),
  };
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

// Runs Claude in a login shell (so PATH and certs match a normal terminal), then leaves a shell open for follow-ups.
function buildReviewScript({ pr, skill, cwd }) {
  const claude = `claude ${quoteShell(`/${skill} ${pr.url}`)}`;
  const title = `Claude review: ${pr.owner}/${pr.repo}#${pr.number}`;
  return [
    "#!/bin/zsh",
    'rm -f -- "$0"',
    `printf '\\033]0;%s\\007' ${quoteShell(title)}`,
    `cd -- ${quoteShell(cwd)} || exit 1`,
    `exec "\${SHELL:-/bin/zsh}" -ilc ${quoteShell(`${claude}; exec "\${SHELL:-/bin/zsh}" -il`)}`,
    "",
  ].join("\n");
}

module.exports = { DEFAULT_REVIEW, parsePullUrl, resolveReviewSettings, quoteShell, checkRemoteMatches, buildReviewScript };
