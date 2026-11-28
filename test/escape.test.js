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
