// Catches calls to functions that don't exist (e.g. lost in a refactor), which only fail when clicked.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const FILES = ["src/extension.js", "src/views.js", "src/claude-terminals.js", "src/window-coordination.js", "src/poller.js",
  "src/github.js", "src/tracker.js", "src/settings.js", "src/review.js", "src/review-sessions.js", "media/app.js", "media/logic.js"];
const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "await", "new", "super", "import", "async"]);
const GLOBALS = new Set(["require", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "encodeURIComponent",
  "Number", "String", "Boolean", "Array", "Object", "Date", "Math", "JSON", "Promise", "Set", "Map", "URL", "Error",
  "AbortSignal", "requestAnimationFrame", "ResizeObserver", "parseInt", "isNaN", "structuredClone", "acquireVsCodeApi",
  "matchMedia", "RegExp", "factory",
  // CSS inside HTML templates the quick string-blanking can miss.
  "grayscale"]);

const REGEX_LITERAL = /(?<=[=(,:!&|?{};]\s*)\/(?![*/])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[dgimsuy]*/g;

function listUndefinedCalls(source) {
  // Calls are read with strings blanked (so CSS like grayscale(1) isn't one); definitions from the whole file.
  // Regex literals first: their quotes would otherwise start a string (e.g. /[&<>"']/g).
  const code = source.replace(REGEX_LITERAL, "/x/").replace(/\/\/.*$/gm, "");
  const calls = code.replace(/`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  const called = new Set([...calls.matchAll(/(?<![\w$.])([a-zA-Z_$][\w$]*)\s*\(/g)].map(m => m[1]));
  const defined = new Set([
    ...[...code.matchAll(/(?:function\s*\*?|class)\s+([\w$]+)/g)].map(m => m[1]),
    // Method shorthand: `name(args) {` at the start of a line.
    ...[...code.matchAll(/^\s*(?:async\s+)?([\w$]+)\s*\([^)]*\)\s*\{/gm)].map(m => m[1]),
    // Destructured parameters with defaults: `{ a, b = () => {} }`.
    ...[...code.matchAll(/[{,]\s*([\w$]+)\s*=(?!=)/g)].map(m => m[1]),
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
    assert.deepStrictEqual(listUndefinedCalls(fs.readFileSync(path.join(__dirname, "..", file), "utf8")), []);
  });
}

test("the check notices a missing function", () => {
  assert.deepStrictEqual(listUndefinedCalls("function a() { openTerminal(); }"), ["openTerminal"]);
});
