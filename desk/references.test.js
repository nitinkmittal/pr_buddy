// Catches calls to functions that don't exist (e.g. lost in a refactor), which only fail when clicked.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const FILES = ["main.js", "review-panel.js", "browser-tabs.js", "review.js", "review-sessions.js", "urls.js",
  "panel/panel.js", "tabs/tabs.js"];
const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "await", "new", "super", "import"]);
const GLOBALS = new Set(["require", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "encodeURIComponent",
  "Number", "String", "Boolean", "Array", "Object", "Date", "Math", "JSON", "Promise", "Set", "Map", "URL", "Error",
  "AbortSignal", "requestAnimationFrame", "ResizeObserver", "parseInt", "isNaN", "structuredClone",
  // CSS inside HTML templates the quick string-blanking can miss.
  "grayscale"]);

function listUndefinedCalls(source) {
  // Calls are read with strings blanked (so CSS like grayscale(1) isn't one); definitions from the whole file.
  const code = source.replace(/\/\/.*$/gm, "");
  const calls = code.replace(/`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  const called = new Set([...calls.matchAll(/(?<![\w$.])([a-zA-Z_$][\w$]*)\s*\(/g)].map(m => m[1]));
  const defined = new Set([
    ...[...code.matchAll(/function\s*\*?\s*([\w$]+)/g)].map(m => m[1]),
    ...[...code.matchAll(/(?:const|let|var)\s+([\w$]+)/g)].map(m => m[1]),
    // Destructured names and parameters: any identifier inside { … } = / ( … ) =>
    ...[...code.matchAll(/(?:const|let|var)\s*\{([^}]*)\}/g)].flatMap(m => m[1].match(/[\w$]+/g) || []),
    ...[...code.matchAll(/\(([^()]*)\)\s*=>/g)].flatMap(m => m[1].match(/[\w$]+/g) || []),
    ...[...code.matchAll(/([\w$]+)\s*=>/g)].map(m => m[1]),
    ...[...code.matchAll(/function\s*[\w$]*\s*\(([^)]*)\)/g)].flatMap(m => m[1].match(/[\w$]+/g) || []),
  ]);
  return [...called].filter(name => !KEYWORDS.has(name) && !GLOBALS.has(name) && !defined.has(name));
}

for (const file of FILES) {
  test(`${file} only calls functions it defines or imports`, () => {
    assert.deepStrictEqual(listUndefinedCalls(fs.readFileSync(path.join(__dirname, file), "utf8")), []);
  });
}

test("the check notices a missing function", () => {
  assert.deepStrictEqual(listUndefinedCalls("function a() { openTerminal(); }"), ["openTerminal"]);
});
