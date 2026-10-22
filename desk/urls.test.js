const test = require("node:test");
const assert = require("node:assert");
const { checkSameOrigin, checkWebUrl } = require("./urls");

const ORIGIN = "http://localhost:8787";

test("same origin accepts the server and its paths", () => {
  assert.ok(checkSameOrigin("http://localhost:8787/?tab=mine", ORIGIN));
  assert.ok(checkSameOrigin("http://localhost:8787", ORIGIN));
});

test("same origin rejects look-alikes and other ports or schemes", () => {
  for (const url of ["http://localhost:8787.attacker.example/", "http://localhost:8788/", "https://localhost:8787/",
    "http://attacker.example/?http://localhost:8787", "not a url", ""]) {
    assert.ok(!checkSameOrigin(url, ORIGIN), url);
  }
});

test("only http(s) links may be opened externally", () => {
  assert.ok(checkWebUrl("https://github.com/o/r/pull/1"));
  for (const url of ["file:///System/Applications/Calculator.app", "javascript:alert(1)", "smb://host/share",
    "vscode://file/etc/passwd", "data:text/html,hi", "garbage"]) {
    assert.ok(!checkWebUrl(url), url);
  }
});
