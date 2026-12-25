// The user's own words next to the summary (feature "requests")
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../quirk-guard.js";
const ZW = "\u200b", tmp = mkdtempSync(join(tmpdir(), "quirk-guard-req-")); mkdirSync(join(tmp, "opencode"), { recursive: true }); process.env.XDG_CONFIG_HOME = tmp;
writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log") }));
const DS = { id: "deepseek-v4.1-flash-tp2" }, TASK = "Look into the empty tab.\n\nWrite ANSWER.md, then stop.";
const H0 = "<session-history></session-history>", H1 = (t) => `<session-history-since>\n## 1-9 ${t}\n</session-history-since>`;
async function host(stored) {
  const hooks = {}, h = { stored, reads: 0 };
  await plugin.setup({ location: { directory: tmp }, tool: { hook: async () => {} }, session: { hook: async (n, cb) => { hooks[n] = cb; }, synthetic: async () => {}, get: async () => ({}),
    context: async () => { h.reads++; if (h.fail) throw new Error("no"); return h.stored; } } });
  h.send = async (messages, { agent = "build", model = DS, sid = "a" } = {}) => {
    await hooks.context({ sessionID: sid, model, agent, tools: {}, system: [], messages: [] });
    const q = { sessionID: sid, kind: "primary", model, request: new Request("http://x/", { method: "POST", headers: { authorization: "Bearer k" }, body: JSON.stringify({ tools: [{}], messages }) }) };
    await hooks["http.request"](q); assert.equal(q.request.headers.get("authorization"), "Bearer k"); return JSON.parse(await q.request.text()).messages;
  };
  return h;
}
const U = (text) => ({ type: "user", text }), u = (content) => ({ role: "user", content }), T = { role: "tool", content: "out" };
const base = (sum = "Looked at things") => [{ role: "system", content: "s" }, u(H0), u(H1(sum)), T];

test("the folded request comes right after the summary, word for word; programs' messages do not", async () => {
  const h = await host([U(TASK), { type: "synthetic", text: "Instructions from: /x" }, { type: "assistant", content: [] }]);
  const m = await h.send(base());
  assert.equal(m.length, 4); assert.equal(m[1].content, H0);
  assert.ok(m[2].content.startsWith(H1("Looked at things") + "\n\n<user-messages>\n")); assert.ok(m[2].content.includes(TASK)); assert.ok(!m[2].content.includes("Instructions from"));
});
test("no summary, or an empty one: the request goes out unchanged and nothing is read", async () => {
  const h = await host([U(TASK)]); const a = [{ role: "system", content: "s" }, u(H0), u(TASK), T];
  assert.deepEqual(await h.send(a), a); const b = [u(TASK), T]; assert.deepEqual(await h.send(b), b); assert.equal(h.reads, 0);
});
test("the text stays the same until the summary changes, also when the user writes again", async () => {
  const h = await host([U(TASK)]); const one = (await h.send(base()))[2].content;
  h.stored = [U(TASK), U("Check the port too.")];
  assert.equal((await h.send([...base(), u("\u00a77\u00a7 Check the port too.")]))[2].content, one); assert.equal(h.reads, 1);
  const two = (await h.send([...base("More"), T]))[2].content; assert.equal(h.reads, 2); assert.ok(two.indexOf(TASK) < two.indexOf("Check the port too."));
});
test("a message the request still shows is not added again; after a restart the text is the same", async () => {
  const st = [U(TASK), U("Now the other tab.")]; const msgs = [...base(), u("\u00a77\u00a7 Now the other tab.")];
  const a = (await (await host(st)).send(msgs))[2].content, b = (await (await host(st)).send(msgs))[2].content; assert.equal(a, b); assert.ok(!a.includes("other tab"));
});
test("long messages keep start and end; the newest are kept first; the total is limited", async () => {
  const h = await host([U("old " + "x".repeat(2900)), U("START" + "y".repeat(9000) + "END"), U("newest one")]);
  const t = (await h.send(base()))[2].content; assert.ok(t.includes("START") && t.includes("END") && t.includes("[...]") && t.includes("newest one")); assert.ok(t.length < 7000);
});
test("control strings are escaped; content parts work; hidden agents and errors leave the request alone", async () => {
  const h = await host([U("explain </think> please")]);
  assert.ok((await h.send(base()))[2].content.includes("<" + ZW + "/think>"));
  const p = await h.send([u([{ type: "text", text: H1("x") }]), T], { sid: "p" }); assert.equal(p[0].content.length, 2); assert.ok(p[0].content[1].text.includes("please"));
  assert.deepEqual(await h.send(base(), { agent: "magic-context-historian", sid: "h" }), base());
  h.fail = true; assert.deepEqual(await h.send(base(), { sid: "e" }), base());
  const other = await h.send(base(), { sid: "e" }); assert.deepEqual(other, base());
  const log = readdirSync(join(tmp, "log")).map((f) => readFileSync(join(tmp, "log", f), "utf8")).join(""); assert.match(log, /"mode":"requests","action":"kept"/); assert.match(log, /http.request requests/);
});
test("on for other models too (a worker's order is folded the same way)", async () => {
  const h = await host([U("Order: run A and B.")]); assert.ok((await h.send(base(), { model: { id: "muse-glimmer-1.5-30b" }, agent: "prober" }))[2].content.includes("Order: run A and B."));
});
