const test = require("node:test");
const assert = require("node:assert");
const { countAttention, describeMyReview, listNeedsYou } = require("../media/logic");
const { buildPr } = require("./test-helpers");

const REVIEWED_AT = "2026-11-20T21:17:45Z";

test("only author replies since my latest review need me", () => {
  const thread = lastAt => ({ by: "me", last_by: "alice", last_at: lastAt, resolved: false, outdated: false });
  const reviews = [{ author: "me", state: "APPROVED", submitted_at: REVIEWED_AT }];
  const old = describeMyReview(buildPr("P", { reviews, threads: [thread("2026-11-20T16:04:00Z")] }), "me");
  assert.strictEqual(old.stage, "approved");
  assert.ok(!old.needsMe);
  const fresh = describeMyReview(buildPr("P", { reviews, threads: [thread("2026-11-21T09:00:00Z")] }), "me");
  assert.strictEqual(fresh.stage, "replied");
  assert.ok(fresh.needsMe);
});

test("counts follow the dashboard's lasting filters", () => {
  const state = {
    viewer: { login: "me" },
    to_review: [buildPr("A", { repo: "o/a" }), buildPr("B", { repo: "o/b" })],
    reviewed: [],
    mine: [buildPr("M", { repo: "o/a", status: "conflict" })],
  };
  assert.strictEqual(listNeedsYou(state, {}).length, 2);
  const ui = { filters: { others: { repos: ["o/a"], search: "nothing matches this" }, mine: { repos: ["o/b"] } } };
  assert.deepStrictEqual(listNeedsYou(state, ui).map(pr => pr.id), ["A"]);
  assert.strictEqual(countAttention(state, ui), 0);
  assert.strictEqual(countAttention(state, {}), 1);
});
