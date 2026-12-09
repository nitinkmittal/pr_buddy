const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { compareVersions, findNewerVersion } = require("./updates");
const { buildVersion } = require("./package-extension");
const { createTempDir } = require("./test-helpers");

function installVersion(dir, version) {
  const folder = path.join(dir, `local.pr-buddy-${version}`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ version }));
  return folder;
}

test("versions compare by number, not as text", () => {
  assert.strictEqual(compareVersions("2.0.10", "2.0.9"), 1);
  assert.strictEqual(compareVersions("2.0.9", "2.1.0"), -1);
  assert.strictEqual(compareVersions("2.0.0", "2.0.0"), 0);
});

test("each build gets a later version than the one before", () => {
  const first = buildVersion("2.0.0", new Date(2026, 11, 9, 9, 5));
  const later = buildVersion("2.0.0", new Date(2026, 11, 9, 9, 6));
  assert.strictEqual(first, "2.0.2612090905");
  assert.strictEqual(compareVersions(later, first), 1);
  assert.strictEqual(compareVersions(buildVersion("2.0.0", new Date(2027, 0, 1, 0, 0)), later), 1);
});

test("a newer install next to the running one is found", () => {
  const dir = createTempDir("updates-newer");
  const running = installVersion(dir, "2.0.2612090905");
  assert.strictEqual(findNewerVersion(running, "local.pr-buddy", "2.0.2612090905"), null);
  installVersion(dir, "2.0.2612091000");
  installVersion(dir, "2.0.2612091100");
  assert.strictEqual(findNewerVersion(running, "local.pr-buddy", "2.0.2612090905"), "2.0.2612091100");
});

test("removed, older, half-installed and unrelated folders are ignored", () => {
  const dir = createTempDir("updates-ignored");
  const running = installVersion(dir, "2.0.2612091000");
  installVersion(dir, "2.0.2612090900");
  installVersion(dir, "2.0.2612091200");
  fs.writeFileSync(path.join(dir, ".obsolete"), JSON.stringify({ "local.pr-buddy-2.0.2612091200": true }));
  fs.mkdirSync(path.join(dir, "local.pr-buddy-2.0.2612091300"));
  const other = path.join(dir, "someone.else-9.9.9");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "package.json"), JSON.stringify({ version: "9.9.9" }));
  assert.strictEqual(findNewerVersion(running, "local.pr-buddy", "2.0.2612091000"), null);
});
