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

module.exports = { parseUrl, checkSameOrigin, checkWebUrl };
