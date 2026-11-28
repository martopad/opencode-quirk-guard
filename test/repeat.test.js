import { test } from "node:test";
import assert from "node:assert/strict";
import { I } from "./helpers.js";

const callOnce = (g, sid, tool, input, result) => {
  const b = g.before(sid, tool, input);
  if (!b) g.after(sid, tool, result);
  return b;
};

test("the 3rd identical call with identical results is blocked, later ones get the final note", () => {
  const g = new I.RepeatGuard(3, 2);
  assert.equal(callOnce(g, "s", "read", { p: "a", n: 1 }, "same"), null);
  assert.equal(callOnce(g, "s", "read", { n: 1, p: "a" }, "same"), null);  // key order does not matter
  assert.deepEqual(callOnce(g, "s", "read", { p: "a", n: 1 }, "same"), { n: 3, final: false, tool: "read" });
  assert.equal(callOnce(g, "s", "read", { p: "a", n: 1 }, "same").final, false);
  assert.equal(callOnce(g, "s", "read", { p: "a", n: 1 }, "same").final, true);
});

test("different results, a different call, or another session are not blocked", () => {
  const g = new I.RepeatGuard(3, 2);
  callOnce(g, "s", "bash", { c: "date" }, "1");
  callOnce(g, "s", "bash", { c: "date" }, "2");
  assert.equal(callOnce(g, "s", "bash", { c: "date" }, "3"), null);
  const h = new I.RepeatGuard(3, 2);
  callOnce(h, "s", "read", { p: "a" }, "x");
  callOnce(h, "s", "read", { p: "a" }, "x");
  assert.equal(callOnce(h, "t", "read", { p: "a" }, "x"), null);
  assert.ok(callOnce(h, "s", "read", { p: "a" }, "x"));
  assert.equal(callOnce(h, "s", "read", { p: "b" }, "y"), null);  // a different call resets
  assert.equal(callOnce(h, "s", "read", { p: "a" }, "x"), null);
});
