// Remembers the Claude session used for each PR, so the next review resumes it instead of starting over.
const fs = require("node:fs");
const path = require("node:path");

const PRUNE_GRACE_MS = 24 * 60 * 60 * 1000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

function createSessionStore(file, claudeDir) {
  const readAll = () => {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      return data && typeof data === "object" ? data : {};
    } catch {
      return {};
    }
  };
  const writeAll = data => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  };

  // Only sessions Claude actually saved, in a folder that still exists, are worth resuming.
  function getSession(prUrl) {
    const saved = readAll()[prUrl];
    if (!saved || !checkSessionExists(saved.sessionId, claudeDir) || !fs.existsSync(String(saved.cwd))) return null;
    return saved;
  }

  function saveSession(prUrl, sessionId, cwd) {
    writeAll({ ...readAll(), [prUrl]: { sessionId, cwd, updatedAt: new Date().toISOString() } });
  }

  // Also drops entries whose session is gone, so the file doesn't grow forever.
  // A new entry is kept a while: Claude writes its session file only after it starts.
  function listResumable() {
    const all = readAll();
    const ids = listSessionIds(claudeDir);
    const checkResumable = saved => saved && SESSION_ID.test(String(saved.sessionId)) && ids.has(saved.sessionId) && fs.existsSync(String(saved.cwd));
    const checkNew = saved => saved && Date.now() - Date.parse(saved.updatedAt) < PRUNE_GRACE_MS;
    const kept = Object.fromEntries(Object.entries(all).filter(([, saved]) => checkResumable(saved) || checkNew(saved)));
    if (Object.keys(kept).length !== Object.keys(all).length) writeAll(kept);
    return Object.keys(kept).filter(url => checkResumable(kept[url]));
  }

  return { getSession, saveSession, listResumable };
}

module.exports = { checkSessionExists, createSessionStore };
