// PR Buddy's own settings (edited in the dashboard), stored as JSON next to its state.
const fs = require("node:fs");
const path = require("node:path");

const EVENT_TYPES = [
  "review_requested", "review_request_cleared", "new_commits", "approved", "changes_requested",
  "commented", "checks_failed", "checks_passed", "merge_conflict", "pr_merged", "pr_closed",
];
const THEMES = ["system", "night", "deepsea", "ember", "daylight", "meadow", "lilac"];
// macOS system sounds (/System/Library/Sounds); "" = no sound.
const SOUNDS = ["Basso", "Blow", "Bottle", "Frog", "Funk", "Glass", "Hero", "Morse", "Ping", "Pop", "Purr", "Sosumi", "Submarine", "Tink"];
const DEFAULT_SOUND = "Tink";
// Changing these doesn't need a fresh GitHub check.
const DISPLAY_ONLY_KEYS = new Set(["theme", "claude_review", "desktop_notifications", "sound", "sound_name", "quiet_hours"]);

const DEFAULT_SETTINGS = {
  poll_interval_seconds: 60,
  include_team_requests: true,
  include_drafts: false,
  repo_include: [],
  repo_exclude: [],
  github_graphql_url: "https://api.github.com/graphql",
  theme: "system",
  desktop_notifications: true,
  sound: true,
  sound_name: DEFAULT_SOUND,
  quiet_hours: { enabled: false, start: "19:00", end: "08:00" },
  notify: Object.fromEntries(EVENT_TYPES.map(t => [t, !["review_request_cleared", "checks_passed"].includes(t)])),
  // Reviews run `claude [options] "/<skill> <PR url>"` in your clone of the repo.
  claude_review: {
    skill: "code-review", repos_dir: "~/Projects", open_in: "panel",
    permission_mode: "auto", model: "", effort: "", extra_args: "",
    // Post a "started reviewing" comment, and treat others' comments as taken for this many minutes.
    announce: true, claim_minutes: 30,
  },
};

const MIN_CLAIM_MINUTES = 1;
const MAX_CLAIM_MINUTES = 1440;
const MIN_POLL_SECONDS = 20;
const MAX_POLL_SECONDS = 3600;
const BOOL_KEYS = ["include_team_requests", "include_drafts", "desktop_notifications", "sound"];
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const SKILL_PATTERN = /^[A-Za-z0-9][\w:.-]{0,99}$/;
const REPOS_DIR_PATTERN = /^[~/][^\x00-\x1f\x7f]{0,499}$/;
const MODEL_PATTERN = /^[\w.:[\]-]{0,80}$/;
const EXTRA_VALUE_PATTERN = /^[\w@%+=:,./~-]+$/;
// Only flags that can't widen what Claude may run unprompted (no --allowedTools, --settings, --mcp-config…).
const EXTRA_VALUE_FLAGS = new Set(["--add-dir", "--fallback-model", "--agent"]);
const EXTRA_PLAIN_FLAGS = new Set(["--verbose", "--debug"]);
// Hidden folders (~/.claude…) and ~/Library are off limits for clones.
const REPOS_DIR_FORBIDDEN = /(^|\/)\.|^~\/Library(\/|$)/;
// "" = Claude's own default. bypassPermissions is left out on purpose: the PR under review is untrusted input.
const PERMISSION_MODES = ["", "auto", "acceptEdits", "manual", "plan", "dontAsk"];
const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];
const OPEN_IN = ["panel", "editor"];

// The message is safe to show the user.
class SettingsError extends Error {}

const checkPlainObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Deep-merges override into base, ignoring unknown keys.
function mergeSettings(base, override) {
  if (!checkPlainObject(override)) throw new SettingsError("Settings must be a JSON object.");
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (!(key in result)) continue;
    if (checkPlainObject(result[key])) {
      if (!checkPlainObject(value)) throw new SettingsError(`${key} must be an object.`);
      result[key] = mergeSettings(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

// The GitHub token is sent to this URL, so only https to a real host.
function validateGraphqlUrl(url) {
  let parsed = null;
  try { parsed = typeof url === "string" ? new URL(url.trim()) : null; } catch { /* invalid */ }
  if (!parsed || parsed.protocol !== "https:" || !parsed.hostname) throw new SettingsError("GitHub GraphQL endpoint must be an https:// URL.");
  return url.trim();
}

function validateExtraArgs(text) {
  const message = "Extra Claude arguments can only be --add-dir PATH, --fallback-model NAME, --agent NAME, --verbose or --debug.";
  if (typeof text !== "string") throw new SettingsError(message);
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length > 20) throw new SettingsError(message);
  const args = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const eq = tokens[i].indexOf("=");
    const flag = eq < 0 ? tokens[i] : tokens[i].slice(0, eq);
    if (EXTRA_PLAIN_FLAGS.has(flag) && eq < 0) {
      args.push(flag);
      continue;
    }
    const value = eq < 0 ? tokens[++i] || "" : tokens[i].slice(eq + 1);
    if (!EXTRA_VALUE_FLAGS.has(flag) || !value || value.startsWith("-") || !EXTRA_VALUE_PATTERN.test(value)) throw new SettingsError(message);
    args.push(flag, value);
  }
  return args.join(" ");
}

function validateClaudeReview(review) {
  const cleaned = Object.fromEntries(Object.entries(review).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]));
  if (typeof cleaned.skill === "string") cleaned.skill = cleaned.skill.replace(/^\/+/, "");
  if (typeof cleaned.skill !== "string" || !SKILL_PATTERN.test(cleaned.skill)) throw new SettingsError("Claude review skill must be a skill name like code-review.");
  if (typeof cleaned.repos_dir !== "string" || !REPOS_DIR_PATTERN.test(cleaned.repos_dir)) throw new SettingsError("Projects folder must be a path starting with ~ or /.");
  if (REPOS_DIR_FORBIDDEN.test(cleaned.repos_dir)) throw new SettingsError("Projects folder can't be a hidden folder or inside ~/Library.");
  if (!OPEN_IN.includes(cleaned.open_in)) throw new SettingsError("Open reviews in must be panel or editor.");
  if (!PERMISSION_MODES.includes(cleaned.permission_mode)) {
    throw new SettingsError(`Permission mode must be one of: ${PERMISSION_MODES.map(m => m || "default").join(", ")}.`);
  }
  if (!EFFORTS.includes(cleaned.effort)) throw new SettingsError(`Effort must be one of: ${EFFORTS.map(e => e || "default").join(", ")}.`);
  if (typeof cleaned.model !== "string" || !MODEL_PATTERN.test(cleaned.model)) {
    throw new SettingsError("Model must be a model name or alias like opus, or empty for Claude's default.");
  }
  cleaned.extra_args = validateExtraArgs(cleaned.extra_args);
  if (typeof cleaned.announce !== "boolean") throw new SettingsError("Posting a \"started reviewing\" comment must be on or off.");
  const minutes = cleaned.claim_minutes;
  if (!Number.isInteger(minutes) || minutes < MIN_CLAIM_MINUTES || minutes > MAX_CLAIM_MINUTES) {
    throw new SettingsError(`Skip time must be ${MIN_CLAIM_MINUTES} to ${MAX_CLAIM_MINUTES} minutes.`);
  }
  return cleaned;
}

function validateSettings(settings) {
  const interval = settings.poll_interval_seconds;
  if (typeof interval !== "number" || !Number.isFinite(interval)) throw new SettingsError("Check interval must be a number of seconds.");
  settings.poll_interval_seconds = Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.trunc(interval)));
  for (const key of ["repo_include", "repo_exclude"]) {
    const patterns = settings[key];
    if (!Array.isArray(patterns) || !patterns.every(p => typeof p === "string")) throw new SettingsError(`${key} must be a list of repository patterns.`);
    settings[key] = patterns.map(p => p.trim()).filter(Boolean);
  }
  for (const key of BOOL_KEYS) if (typeof settings[key] !== "boolean") throw new SettingsError(`${key} must be true or false.`);
  if (!THEMES.includes(settings.theme)) settings.theme = "system";
  if (!SOUNDS.includes(settings.sound_name)) settings.sound_name = DEFAULT_SOUND;
  settings.github_graphql_url = validateGraphqlUrl(settings.github_graphql_url);
  const quiet = settings.quiet_hours;
  if (typeof quiet.enabled !== "boolean" || !["start", "end"].every(k => typeof quiet[k] === "string" && TIME_PATTERN.test(quiet[k]))) {
    throw new SettingsError("Quiet hours need an on/off flag and HH:MM start and end times.");
  }
  if (!Object.values(settings.notify).every(v => typeof v === "boolean")) throw new SettingsError("Alert choices must be true or false.");
  settings.claude_review = validateClaudeReview(settings.claude_review);
  return settings;
}

// Via a temp file + rename, so a crash mid-write never leaves a half-written file.
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function createSettingsStore(file) {
  function loadSettings() {
    const stored = readJson(file, {});
    try {
      return validateSettings(mergeSettings(DEFAULT_SETTINGS, checkPlainObject(stored) ? stored : {}));
    } catch {
      // A hand-edited or old settings file shouldn't take PR Buddy down.
      return validateSettings(structuredClone(DEFAULT_SETTINGS));
    }
  }

  function saveSettings(update) {
    const settings = validateSettings(mergeSettings(loadSettings(), update));
    writeJsonAtomic(file, settings);
    return settings;
  }

  return { loadSettings, saveSettings };
}

module.exports = {
  EVENT_TYPES, SOUNDS, DEFAULT_SOUND, DEFAULT_SETTINGS, DISPLAY_ONLY_KEYS, SettingsError,
  mergeSettings, validateSettings, validateExtraArgs, writeJsonAtomic, readJson, createSettingsStore,
};
