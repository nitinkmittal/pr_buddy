// Remembers the Claude session used for each PR, so the next review resumes it instead of starting over.
// One file per PR, so windows starting reviews at the same time never overwrite each other.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PRUNE_GRACE_MS = 24 * 60 * 60 * 1000;

// Claude keeps each session at <config>/projects/<encoded folder>/<id>.jsonl; one scan finds them all.
function listSessionIds(claudeDir) {
  const projects = path.join(claudeDir, "projects");
  const ids = new Set();
  try {
    for (const dir of fs.readdirSync(projects)) {
      for (const name of fs.readdirSync(path.join(projects, dir))) if (name.endsWith(".jsonl")) ids.add(name.slice(0, -6));
    }
  } catch { /* no Claude sessions yet */ }
  return ids;
}

function checkSessionExists(sessionId, claudeDir) {
  if (!SESSION_ID.test(String(sessionId))) return false;
  const projects = path.join(claudeDir, "projects");
  try {
    return fs.readdirSync(projects).some(dir => fs.existsSync(path.join(projects, dir, `${sessionId}.jsonl`)));
  } catch {
    return false;
  }
}

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// dir holds <hash of PR url>.json files; legacyFile is the old single file, split into dir on first use.
function createSessionStore(dir, claudeDir, { legacyFile = null, now = Date.now } = {}) {
  const buildFile = prUrl => path.join(dir, `${crypto.createHash("sha256").update(prUrl).digest("hex").slice(0, 32)}.json`);

  function saveSession(prUrl, sessionId, cwd) {
    writeJsonAtomic(buildFile(prUrl), { url: prUrl, sessionId, cwd, updatedAt: new Date(now()).toISOString() });
  }

  if (legacyFile && fs.existsSync(legacyFile)) {
    for (const [url, saved] of Object.entries(readJson(legacyFile) || {})) {
      if (saved && !fs.existsSync(buildFile(url))) writeJsonAtomic(buildFile(url), { url, ...saved });
    }
    fs.rmSync(legacyFile, { force: true });
  }

  function checkResumable(saved, ids) {
    return SESSION_ID.test(String(saved.sessionId)) && ids.has(saved.sessionId) && fs.existsSync(String(saved.cwd));
  }

  // Only sessions Claude actually saved, in a folder that still exists, are worth resuming.
  function getSession(prUrl) {
    const saved = readJson(buildFile(prUrl));
    if (!saved || saved.url !== prUrl || !checkSessionExists(saved.sessionId, claudeDir) || !fs.existsSync(String(saved.cwd))) return null;
    return saved;
  }

  // Also deletes entries whose session is gone. A new entry is kept a while: Claude writes its session file only after it starts.
  function listResumable() {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter(name => name.endsWith(".json"));
    } catch { return []; }
    const ids = listSessionIds(claudeDir);
    const urls = [];
    for (const name of names) {
      const file = path.join(dir, name);
      const saved = readJson(file);
      if (saved && typeof saved.url === "string" && file === buildFile(saved.url) && checkResumable(saved, ids)) urls.push(saved.url);
      else if (!saved || !(now() - Date.parse(saved.updatedAt) < PRUNE_GRACE_MS)) fs.rmSync(file, { force: true });
    }
    return urls;
  }

  return { getSession, saveSession, listResumable };
}

module.exports = { checkSessionExists, createSessionStore };
