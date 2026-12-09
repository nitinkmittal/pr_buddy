// "Review with Claude": runs Claude in a VS Code terminal, in your clone of the PR's repo.
const vscode = require("vscode");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const {
  buildClaudeArgs, buildRepoUrl, buildShellCommand, checkPullHost, checkRemoteMatches, parsePullUrl, resolveReviewSettings, selectCloneDir,
} = require("./review");

const CLONE_RESERVE_MS = 10 * 60 * 1000;
// Set on each review terminal, so PR Buddy finds its terminals again after the extensions restart.
const PR_URL_ENV = "PR_BUDDY_PR_URL";

function getOriginRemote(dir) {
  return new Promise(resolve => {
    execFile("git", ["-C", dir, "remote", "get-url", "origin"], (err, stdout) => resolve(err ? "" : stdout));
  });
}

function resolveLoginShell() {
  const shell = process.env.SHELL;
  return shell && path.isAbsolute(shell) && fs.existsSync(shell) ? shell : "/bin/zsh";
}

function createClaudeTerminals({ sessionStore, loadSettings, iconPath, onChange }) {
  // PR URL -> terminal running (or that ran) its review.
  const terminals = new Map();
  const pendingClones = new Set();

  // An open VS Code folder for the repo wins, then any clone directly under the projects folder (matched by origin).
  // No clone: { cloneDir } says where to clone it, still under the projects folder.
  async function resolveReviewFolder(pr, reposDir) {
    const open = (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === "file").map(f => f.uri.fsPath);
    const openRemotes = await Promise.all(open.map(getOriginRemote));
    const openMatch = open.find((_dir, i) => checkRemoteMatches(openRemotes[i], pr));
    if (openMatch) return { cwd: openMatch, cloneDir: null };
    let names = [];
    try {
      names = fs.readdirSync(reposDir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith(".") && fs.existsSync(path.join(reposDir, e.name, ".git")))
        .map(e => e.name);
    } catch { /* projects folder missing: the clone creates it */ }
    // The folder named after the repo wins if several clones match.
    names.sort((a, b) => (b === pr.repo) - (a === pr.repo));
    const remotes = await Promise.all(names.map(name => getOriginRemote(path.join(reposDir, name))));
    const match = names.find((_name, i) => checkRemoteMatches(remotes[i], pr));
    if (match) return { cwd: path.join(reposDir, match), cloneDir: null };
    fs.mkdirSync(reposDir, { recursive: true });
    return { cwd: reposDir, cloneDir: selectCloneDir(pr, reposDir, dir => pendingClones.has(dir) || fs.existsSync(dir)) };
  }

  function getSettings() {
    const settings = loadSettings();
    return { ...resolveReviewSettings(settings.claude_review, os.homedir()), graphqlUrl: settings.github_graphql_url };
  }

  function listSessions() {
    return [...terminals.keys()].map(key => ({ key, running: true }));
  }

  function showReview(url) {
    terminals.get(url)?.show();
  }

  // Starts Claude on this PR; its earlier session is resumed (same folder, same conversation) unless `fresh`.
  // run=false opens the session without sending the review prompt.
  async function startReview(url, { fresh = false, run = true } = {}) {
    const pr = parsePullUrl(url);
    if (!pr) return { ok: false, error: "Not a pull request link." };
    const review = getSettings();
    if (!checkPullHost(pr, review.graphqlUrl)) return { ok: false, error: `PRs from ${pr.host} aren't allowed. Check the GitHub endpoint in Settings.` };
    const existing = terminals.get(pr.url);
    if (existing) {
      existing.show();
      return { ok: true, existing: true };
    }
    const saved = fresh ? null : sessionStore.getSession(pr.url);
    let cwd = saved?.cwd;
    let clone = null;
    if (!saved) {
      const found = await resolveReviewFolder(pr, review.reposDir);
      cwd = found.cwd;
      clone = found.cloneDir ? { repoUrl: buildRepoUrl(pr), dir: found.cloneDir } : null;
    }
    const sessionId = saved?.sessionId || crypto.randomUUID();
    const folder = clone?.dir || cwd;
    const claudeArgs = buildClaudeArgs(pr, review, { sessionId, resume: Boolean(saved), run });
    // The folder exists once the clone finishes; until then nobody else may pick it.
    if (clone) {
      pendingClones.add(clone.dir);
      setTimeout(() => pendingClones.delete(clone.dir), CLONE_RESERVE_MS);
    }
    const [shellPath, shellArgs] = buildShellCommand(resolveLoginShell(), claudeArgs, clone);
    const terminal = vscode.window.createTerminal({
      name: `Claude: ${pr.repo}#${pr.number}`,
      cwd,
      shellPath,
      shellArgs,
      iconPath,
      // A restored terminal wouldn't run Claude again, so don't bring it back after a reload.
      isTransient: true,
      // Set if VS Code itself was started from a Claude session; Claude would refuse to start nested.
      env: { CLAUDECODE: null, [PR_URL_ENV]: pr.url },
      location: review.openIn === "editor" ? vscode.TerminalLocation.Editor : vscode.TerminalLocation.Panel,
    });
    terminals.set(pr.url, terminal);
    terminal.show();
    if (!saved) sessionStore.saveSession(pr.url, sessionId, folder);
    onChange();
    return { ok: true, folder, resumed: Boolean(saved), cloning: Boolean(clone), opened: !run, mode: review.openIn };
  }

  // Terminals opened before the extensions restarted (e.g. after an update) are still running Claude.
  function adoptOpenTerminals() {
    for (const terminal of vscode.window.terminals) {
      const pr = parsePullUrl(terminal.creationOptions?.env?.[PR_URL_ENV] || "");
      if (pr && terminal.exitStatus === undefined && !terminals.has(pr.url)) terminals.set(pr.url, terminal);
    }
    if (terminals.size) onChange();
  }

  const subscription = vscode.window.onDidCloseTerminal(closed => {
    for (const [url, terminal] of terminals) {
      if (terminal === closed) {
        terminals.delete(url);
        onChange();
      }
    }
  });

  return { startReview, showReview, listSessions, adoptOpenTerminals, listResumable: () => sessionStore.listResumable(), dispose: () => subscription.dispose() };
}

module.exports = { createClaudeTerminals };
