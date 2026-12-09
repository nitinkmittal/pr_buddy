// Builds dist/pr-buddy.vsix with a version unique to this build, so VS Code and PR Buddy see it as an update.
// package.json keeps its major.minor; the patch becomes the build time (YYMMDDHHmm). package.json is restored afterwards.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const PACKAGE_FILE = path.join(ROOT, "package.json");

function buildVersion(baseVersion, date = new Date()) {
  const [major, minor] = baseVersion.split(".");
  const pad = n => String(n).padStart(2, "0");
  const stamp = `${pad(date.getFullYear() % 100)}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `${major}.${minor}.${Number(stamp)}`;
}

function runPackage() {
  const original = fs.readFileSync(PACKAGE_FILE, "utf8");
  const manifest = JSON.parse(original);
  const version = buildVersion(manifest.version);
  fs.mkdirSync(path.join(ROOT, "dist"), { recursive: true });
  fs.writeFileSync(PACKAGE_FILE, JSON.stringify({ ...manifest, version }, null, 2) + "\n");
  try {
    execFileSync("npx", ["--yes", "@vscode/vsce@3", "package", "-o", path.join("dist", "pr-buddy.vsix")], { cwd: ROOT, stdio: "inherit" });
  } finally {
    fs.writeFileSync(PACKAGE_FILE, original);
  }
  console.log(`Built PR Buddy ${version}`);
}

if (require.main === module) runPackage();

module.exports = { buildVersion };
