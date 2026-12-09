const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { DEFAULT_SETTINGS, createSettingsStore, mergeSettings, validateSettings, writeJsonAtomic } = require("./settings");
const { createTempDir } = require("./test-helpers");

test("unknown keys are ignored and the interval is clamped", () => {
  const merged = validateSettings(mergeSettings(DEFAULT_SETTINGS, { poll_interval_seconds: 1, bogus: 1, notify: { approved: false } }));
  assert.strictEqual(merged.poll_interval_seconds, 20);
  assert.ok(!("bogus" in merged));
  assert.strictEqual(merged.notify.approved, false);
  assert.strictEqual(merged.notify.review_requested, true);
});

test("an unknown theme or sound falls back", () => {
  assert.strictEqual(validateSettings(mergeSettings(DEFAULT_SETTINGS, { theme: "neon" })).theme, "system");
  assert.strictEqual(validateSettings(mergeSettings(DEFAULT_SETTINGS, { theme: "ember" })).theme, "ember");
  assert.strictEqual(validateSettings(mergeSettings(DEFAULT_SETTINGS, { sound_name: "../../etc/passwd" })).sound_name, "Tink");
});

const INVALID = [
  { github_graphql_url: "http://attacker.example/graphql" },
  { github_graphql_url: "file:///etc/passwd" },
  { notify: "yes" },
  { repo_include: "my-org/*" },
  { poll_interval_seconds: "soon" },
  { poll_interval_seconds: Infinity },
  { sound: "true" },
  { quiet_hours: { start: "25:99" } },
  { claude_review: { skill: "x; rm -rf ~" } },
  { claude_review: { repos_dir: "relative/path" } },
  { claude_review: { repos_dir: "~/Projects\nrm -rf ~" } },
  { claude_review: { permission_mode: "bypassPermissions" } },
  { claude_review: { effort: "huge" } },
  { claude_review: { open_in: "tmux" } },
  { claude_review: { model: "opus; id" } },
  { claude_review: { extra_args: "--dangerously-skip-permissions" } },
  { claude_review: { extra_args: "--add-dir $(id)" } },
  { claude_review: { extra_args: "--allowedTools=Bash" } },
  { claude_review: { extra_args: "--mcp-config /tmp/x.json" } },
  { claude_review: { extra_args: "--add-dir --settings" } },
  { claude_review: { repos_dir: "~/.claude/skills" } },
  { claude_review: { announce: "yes" } },
  { claude_review: { claim_minutes: 0 } },
  { claude_review: { claim_minutes: 30.5 } },
  { claude_review: { repos_dir: "~/Library/Mobile Documents" } },
  ["not", "an", "object"],
];

test("invalid settings are rejected and not saved", () => {
  const store = createSettingsStore(path.join(createTempDir("settings-invalid"), "settings.json"));
  const before = store.loadSettings();
  for (const update of INVALID) {
    assert.throws(() => store.saveSettings(update), err => err.message.length > 0, JSON.stringify(update));
    assert.deepStrictEqual(store.loadSettings(), before, JSON.stringify(update));
  }
});

test("valid settings are saved and Claude options trimmed", () => {
  const store = createSettingsStore(path.join(createTempDir("settings-valid"), "settings.json"));
  store.saveSettings({ github_graphql_url: "https://ghe.example.com/api/graphql", poll_interval_seconds: 90 });
  store.saveSettings({ claude_review: { skill: " /my-review ", repos_dir: "~/code", open_in: "editor", permission_mode: "plan",
    model: "opus", effort: "high", extra_args: " --add-dir  ~/notes " } });
  const saved = store.loadSettings();
  assert.strictEqual(saved.github_graphql_url, "https://ghe.example.com/api/graphql");
  assert.strictEqual(saved.poll_interval_seconds, 90);
  assert.deepStrictEqual(saved.claude_review, { skill: "my-review", repos_dir: "~/code", open_in: "editor", permission_mode: "plan",
    model: "opus", effort: "high", extra_args: "--add-dir ~/notes", announce: true, claim_minutes: 30 });
});

test("a broken settings file falls back to the defaults", () => {
  const file = path.join(createTempDir("settings-broken"), "settings.json");
  fs.writeFileSync(file, "{not json");
  assert.deepStrictEqual(createSettingsStore(file).loadSettings(), validateSettings(structuredClone(DEFAULT_SETTINGS)));
});

test("atomic writes replace the file and leave no temp file", () => {
  const target = path.join(createTempDir("settings-atomic"), "nested", "settings.json");
  writeJsonAtomic(target, { a: 1 });
  writeJsonAtomic(target, { a: 2 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(target, "utf8")), { a: 2 });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(target)), ["settings.json"]);
});
