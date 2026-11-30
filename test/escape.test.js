import { test } from "node:test";
import assert from "node:assert/strict";
import { I, ZW } from "./helpers.js";

for (const fam of Object.keys(I.FAMILIES)) {
  const e = I.makeEscaper(I.FAMILIES[fam]);

  test(`${fam}: every token is escaped and comes back`, () => {
    for (const t of I.FAMILIES[fam]) {
      const x = e.esc(`a ${t} b`);
      assert.ok(!x.includes(t), `${t} still raw`);
      assert.equal(x, `a ${t[0]}${ZW}${t.slice(1)} b`);
      assert.equal(e.unesc(x), `a ${t} b`);
    }
  });

  test(`${fam}: unesc(esc(s)) === s on random strings built from token pieces`, () => {
    const toks = I.FAMILIES[fam];
    const pieces = [...toks, ZW, ZW + ZW, "<", "</", "|", ">", "[", "/", "a", " ", "\n", "think", "tool_call"];
    let seed = 12345;
    const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let k = 0; k < 3000; k++) {
      let s = "";
      for (let i = rnd(12); i >= 0; i--) {
        const p = pieces[rnd(pieces.length)];
        s += rnd(4) === 0 && p.length > 2 ? p[0] + ZW.repeat(rnd(3)) + p.slice(1) : p;
      }
      assert.equal(e.unesc(e.esc(s)), s, JSON.stringify(s));
      const x = e.esc(s);
      for (const t of toks) assert.ok(!x.includes(t), `raw ${t} after esc of ${JSON.stringify(s)}`);
    }
  });

  test(`${fam}: the model's written form is normalised, not escaped twice`, () => {
    const t = I.FAMILIES[fam].find((x) => x === "</think>");
    const written = "<" + ZW + "/think>";  // what the model writes, meaning the real tag
    assert.equal(e.norm(written), written);
    assert.equal(e.norm(t), written);       // a real tag that leaked into its text
    assert.equal(e.unesc(written), t);      // what the tool gets
  });
}

test("no token's rest is a prefix of another token's rest with the same first character", () => {
  for (const toks of Object.values(I.FAMILIES))
    for (const a of toks) for (const b of toks)
      if (a !== b && a[0] === b[0]) assert.ok(!b.slice(1).startsWith(a.slice(1)) || !a.slice(1).length, `${a} / ${b}`);
});

test("deep escapes strings but leaves ids and types", () => {
  const e = I.makeEscaper(I.FAMILIES.glm);
  const m = { role: "tool", content: [{ type: "tool-result", toolCallId: "<think>", output: { type: "text", value: "x </think> y" } }] };
  const o = I.deep(m, e.esc);
  assert.equal(o.content[0].toolCallId, "<think>");
  assert.equal(o.content[0].type, "tool-result");
  assert.equal(o.content[0].output.value, "x <" + ZW + "/think> y");
});

// run 39 (2026-11-29): the model put the zero-width space after "</" of </tool_call>, a tag the DeepSeek escaper does not manage
test("stripStrayZw: a zero-width space anywhere inside a tag-like string is removed", () => {
  const s = I.stripStrayZw;
  assert.equal(s("CALL_CLOSE = \"</" + ZW + "tool_call>\""), "CALL_CLOSE = \"</tool_call>\"");
  assert.equal(s("<" + ZW + "tool_call> and <" + ZW + "/tool_call>"), "<tool_call> and </tool_call>");
  assert.equal(s("<tool" + ZW + "_call>"), "<tool_call>");
  assert.equal(s("<｜" + ZW + "DSML｜>"), "<｜DSML｜>");
  assert.equal(s("<｜" + ZW + "DSML｜ calls>"), "<｜" + ZW + "DSML｜ calls>");  // not tag-shaped (a space): the DSML token is the escaper's job
  assert.equal(s("| Each tool call | `<tool_call>` | `</" + ZW + "tool_call>` |"), "| Each tool call | `<tool_call>` | `</tool_call>` |");
});

test("stripStrayZw: text outside tags and plain strings are untouched", () => {
  const s = I.stripStrayZw;
  for (const x of ["no tags here", "a" + ZW + "b", "x < y and y > z", "a <" + ZW + " b", "<>" , "price is 3" + ZW + "5 <5", ""])
    assert.equal(s(x), x);
  assert.equal(s("zw" + ZW + " in text, tag </" + ZW + "b>"), "zw" + ZW + " in text, tag </b>");
});

test("stripStrayZw does not change the escape round trip", () => {
  for (const fam of Object.keys(I.FAMILIES)) {
    const e = I.makeEscaper(I.FAMILIES[fam]);
    for (const t of I.FAMILIES[fam]) assert.equal(e.unesc(e.esc(`a ${t} b`)), `a ${t} b`);
  }
});
