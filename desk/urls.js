// URL checks for the desk app, kept free of Electron so they can be unit-tested.

function parseUrl(url) {
  try { return new URL(url); } catch { return null; }
}

// Exact origin match: a prefix check would also accept e.g. http://localhost:8787.attacker.example
function checkSameOrigin(url, origin) {
  return parseUrl(url)?.origin === origin;
}

// Only web links may go to the OS; file:, smb:, custom app schemes etc. could launch programs.
function checkWebUrl(url) {
  const protocol = parseUrl(url)?.protocol;
  return protocol === "https:" || protocol === "http:";
}

// The GitHub hosts PR Buddy may show in its own windows: github.com, plus the Enterprise host from Settings.
function resolveGithubHosts(graphqlUrl) {
  const hosts = new Set(["github.com"]);
  const parsed = parseUrl(graphqlUrl || "");
  if (parsed?.protocol === "https:" && parsed.hostname !== "api.github.com") hosts.add(parsed.host.toLowerCase());
  return hosts;
}

// Which in-app window shows this page: all of a PR's (or issue's) pages share one; other pages get their own.
// null = not a GitHub page we show in-app.
function getGithubPageKey(url, hosts) {
  const parsed = parseUrl(url);
  if (parsed?.protocol !== "https:" || parsed.username || parsed.password || !hosts.has(parsed.host.toLowerCase())) return null;
  const item = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)(?:\/|$)/);
  // A PR and an issue share numbers, and GitHub redirects one to the other, so both map to /pull/N.
  if (item) return `https://${parsed.host}/${item[1]}/${item[2]}/pull/${item[4]}`.toLowerCase();
  return `https://${parsed.host}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`.toLowerCase();
}

// "Fix login by someone · Pull Request #370 · org/repo" -> "#370 Fix login".
function buildTabTitle(title) {
  const match = String(title || "").match(/^(.*?)(?: by \S+)? · (?:Pull Request|Issue) #(\d+) · /);
  return match ? `#${match[2]} ${match[1]}` : String(title || "GitHub").replace(/ · GitHub$/, "");
}

module.exports = { parseUrl, checkSameOrigin, checkWebUrl, resolveGithubHosts, getGithubPageKey, buildTabTitle };
