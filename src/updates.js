// Spots a newer PR Buddy installed next to the one this window is running, so the window can offer to switch to it.
const fs = require("node:fs");
const path = require("node:path");

function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

// VS Code installs each version in its own <id>-<version> folder and lists removed ones in .obsolete.
function findNewerVersion(extensionPath, extensionId, runningVersion) {
  const dir = path.dirname(extensionPath);
  let obsolete = {};
  try {
    obsolete = JSON.parse(fs.readFileSync(path.join(dir, ".obsolete"), "utf8")) || {};
  } catch { /* none removed */ }
  let names = [];
  try {
    names = fs.readdirSync(dir).filter(name => name.toLowerCase().startsWith(`${extensionId.toLowerCase()}-`) && !obsolete[name]);
  } catch {
    return null;
  }
  let newest = null;
  for (const name of names) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, name, "package.json"), "utf8"));
      if (compareVersions(manifest.version, newest || runningVersion) > 0) newest = manifest.version;
    } catch { /* half-installed or unreadable */ }
  }
  return newest;
}

module.exports = { compareVersions, findNewerVersion };
