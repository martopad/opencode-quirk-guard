// The plugin against a mock opencode v2 host (the hook shapes seen in opencode 2.4.1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../quirk-guard.js";
import { I, ZW, R, C, F, DONE, parse } from "./helpers.js";

const tmp = mkdtempSync(join(tmpdir(), "quirk-guard-test-"));
mkdirSync(join(tmp, "opencode"), { recursive: true });
writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log") }));
process.env.XDG_CONFIG_HOME = tmp;

async function host(models = {}) {
  const hooks = {}, steers = [];
  const ctx = {
    location: { directory: tmp },
    session: {
      hook: async (name, cb) => { hooks["s:" + name] = cb; },
      synthetic: async (x) => { steers.push(x); return { id: x.id }; },
      get: async ({ sessionID }) => ({ model: models[sessionID] }),
    },
    tool: { hook: async (name, cb) => { hooks["t:" + name] = cb; } },
  };
  await plugin.setup(ctx);
  return { hooks, steers };
}
const GLM = { id: "glm-5.3-flash-tp2", providerID: "m5" }, DS = { id: "deepseek-v4.1-flash-tp2", providerID: "m5" }, OTHER = { id: "llama-3", providerID: "m5" };

test("context: tool output and user text escaped, assistant text normalised, one note", async () => {
  const { hooks } = await host();
  const mk = () => ({ sessionID: "s1", model: GLM, agent: "build", tools: {},
    system: [{ type: "text", text: "You are opencode." }],
    messages: [
      { role: "user", content: [{ type: "text", text: "explain <|user|> and </think>" }] },
      { role: "assistant", content: [{ type: "text", text: "the tag <" + ZW + "/think> is" }, { type: "tool-call", toolCallId: "c1", toolName: "read", input: { path: "a" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", output: { type: "text", value: "x <tool_call> y" } }] },
    ] });
  const d = mk();
  await hooks["s:context"](d);
  assert.equal(d.messages[0].content[0].text, "explain <" + ZW + "|user|> and <" + ZW + "/think>");
  assert.equal(d.messages[1].content[0].text, "the tag <" + ZW + "/think> is");
  assert.equal(d.messages[2].content[0].output.value, "x <" + ZW + "tool_call> y");
  assert.equal(d.system.length, 2);
  assert.ok(d.system[1].text.includes("<" + ZW + "think>"));
  assert.ok(!d.system[1].text.includes(ZW + ZW));
  const d2 = mk();  // opencode builds a fresh draft per request: the same input gives the same bytes
  await hooks["s:context"](d2);
  assert.equal(JSON.stringify(d2), JSON.stringify(d));
  assert.ok(!JSON.stringify(d).includes(ZW + ZW));
});

test("tool input unescaped for GLM and DeepSeek, untouched for other models; repeat blocks throw", async () => {
  const { hooks } = await host({ g: GLM, d: OTHER });
  const a = { tool: "write", sessionID: "g", input: { content: "x <" + ZW + "/think> y" } };
  await hooks["t:execute.before"](a);
  assert.equal(a.input.content, "x </think> y");
  const b = { tool: "write", sessionID: "d", input: { content: "x <" + ZW + "/think> y" } };
  await hooks["t:execute.before"](b);
  assert.equal(b.input.content, "x <" + ZW + "/think> y");
  const { hooks: h2 } = await host({ s: DS });
  const e = { tool: "write", sessionID: "s", input: { content: "<｜" + ZW + "DSML｜ calls> x <" + ZW + "｜User｜>" } };
  await h2["t:execute.before"](e);
  assert.equal(e.input.content, "<｜DSML｜ calls> x <｜User｜>");
  for (let i = 0; i < 2; i++) {
    const c = { tool: "read", sessionID: "g", input: { p: 1 } };
    await hooks["t:execute.before"](c);
    await hooks["t:execute.after"]({ ...c, status: "completed", result: { content: "same" } });
  }
  await assert.rejects(hooks["t:execute.before"]({ tool: "read", sessionID: "g", input: { p: 1 } }), /identical/);
});

test("tool input: a stray zero-width space inside </tool_call> (not a DeepSeek control token) is removed and logged", async () => {
  const { hooks: h2 } = await host({ s: DS });
  const e = { tool: "write", sessionID: "s", input: { content: 'CALL_CLOSE = "</' + ZW + 'tool_call>" and <' + ZW + 'tool_call>' } };
  await h2["t:execute.before"](e);
  assert.equal(e.input.content, 'CALL_CLOSE = "</tool_call>" and <tool_call>');
});

test("http.response: an empty answer is steered once with an ascending id, and logged", async () => {
  const { hooks, steers } = await host();
  await hooks["s:context"]({ sessionID: "e1", model: GLM, agent: "build", tools: {}, system: [], messages: [] });
  const body = R("I will now call") + F("stop") + DONE;
  const d = { sessionID: "e1", kind: "primary", model: GLM, response: new Response(body, { headers: { "content-type": "text/event-stream" } }) };
  const before = I.ascendingId();
  await hooks["s:http.response"](d);
  const out = await d.response.text();
  assert.equal(parse(out).finish, "tool_calls");
  assert.equal(steers.length, 1);
  assert.match(steers[0].text, /ended without a tool call or an answer/);
  assert.ok(steers[0].id > before, "steer id sorts after earlier ids");
  const logs = readdirSync(join(tmp, "log")).flatMap((f) => readFileSync(join(tmp, "log", f), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  assert.ok(logs.some((l) => l.type === "turn" && l.session === "e1" && l.answer_chars === 0));
  assert.ok(logs.some((l) => l.type === "intervention" && l.reason === "empty" && l.action === "steered"));
});

test("http.response: hidden agents are never steered; other kinds and DeepSeek are not wrapped", async () => {
  const { hooks, steers } = await host();
  await hooks["s:context"]({ sessionID: "h1", model: GLM, agent: "magic-context-historian", tools: {}, system: [], messages: [] });
  const d = { sessionID: "h1", kind: "primary", model: GLM, response: new Response(R("x") + F("stop")) };
  await hooks["s:http.response"](d);
  await d.response.text();
  assert.equal(steers.length, 0);
  const t = new Response("x"), e = { sessionID: "h2", kind: "title", model: GLM, response: t };
  await hooks["s:http.response"](e);
  assert.equal(e.response, t);
});

test("http.response: a leak is repaired through the wrapper", async () => {
  const { hooks } = await host();
  const body = R("contains `") + C("` markers here.</think>§2§ Report.") + F("stop") + DONE;
  const d = { sessionID: "l1", kind: "primary", model: GLM, response: new Response(body) };
  await hooks["s:http.response"](d);
  const o = parse(await d.response.text());
  assert.equal(o.content, "§2§ Report.");
  assert.equal(o.reasoning, "contains `<" + ZW + "/think>` markers here.");
});

test("http.response: only a steered turn that shows nothing ends as tool_calls (opencode 2.6.5+ continues a silent stop itself)", async () => {
  const { hooks, steers } = await host();
  const turn = async (sid, model, agent, body) => {
    await hooks["s:context"]({ sessionID: sid, model, agent, tools: {}, system: [], messages: [] });
    const d = { sessionID: sid, kind: "primary", model, response: new Response(body) };
    await hooks["s:http.response"](d);
    return parse(await d.response.text());
  };
  const empty = R("Thinking.") + F("stop") + DONE;
  for (let i = 0; i < 2; i++) assert.equal((await turn("q1", GLM, "build", empty)).finish, "tool_calls");
  const third = await turn("q1", GLM, "build", empty);  // past empty_max_steers: no steer, so opencode's own note applies
  assert.equal(steers.length, 2);
  assert.equal(third.finish, "stop");
  assert.equal(third.done, true);
  assert.equal((await turn("q2", GLM, "magic-context-historian", empty)).finish, "stop");  // never steered
  const said = await turn("q3", DS, "build", R("x.") + C("Writing the doc now.") + F("stop") + DONE);  // steered, but visible
  assert.equal(said.finish, "stop");
  // the rebuilt-event path: a call with no name is dropped, and the turn has nothing left to show
  const nameless = `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"arguments":"{}"}}]},"finish_reason":null}]}\n\n`;
  const dropped = await turn("q4", GLM, "build", nameless + F("tool_calls") + DONE);
  assert.equal(dropped.finish, "tool_calls");
  assert.deepEqual(dropped.calls, []);
});

test("disabled by config: no hooks", async () => {
  writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ enabled: false, log_dir: join(tmp, "log") }));
  const { hooks } = await host();
  assert.deepEqual(Object.keys(hooks), []);
  writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log") }));
});

test("ascending ids sort by time and within a millisecond", () => {
  const a = I.ascendingId("msg", 1795830091781), b = I.ascendingId("msg", 1795830091781), c = I.ascendingId("msg", 1795830091782);
  assert.ok(a < b && b < c);
  const ms = (id) => parseInt(id.slice(4, 13), 16);  // the id's millisecond, mod 2^36
  assert.equal(ms(a), 1795830091781 % 2 ** 36);
  const oc = ms("msg_21fce32e1001DFjGHgRqqbGpQe"), ev = 1795830091781 % 2 ** 36;  // opencode's own id, and an event of it
  assert.ok(oc <= ev && ev - oc < 5 * 60 * 1000, "opencode uses the same scheme");
});

test("http.response: a stream delivered one event at a time, with held text, does not stall", async () => {
  // regression: the 2026-11-28 smoke run hung ("Timed out waiting for response data") because pull() returned
  // without enqueuing while the answer start was held for the leak decision
  const { hooks } = await host();
  const events = [R("Done."), C("§1"), C("2§"), C(" Hello"), F("stop"), DONE];
  const body = new ReadableStream({ pull(ctrl) { const e = events.shift(); if (e) ctrl.enqueue(new TextEncoder().encode(e)); else ctrl.close(); } });
  const d = { sessionID: "p1", kind: "primary", model: GLM, response: new Response(body) };
  await hooks["s:http.response"](d);
  const out = await Promise.race([d.response.text(), new Promise((_, rej) => setTimeout(() => rej(new Error("stalled")), 2000))]);
  assert.equal(parse(out).content, "§12§ Hello");
});

test("http.response: a budget cut steers with the budget note, then the firmer one; a productive turn resets it", async () => {
  writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log"), budget_chars: 200, models: [{ match: "^glm-", family: "glm", features: ["escape", "leak", "empty", "toolcall", "repeat", "budget", "log"] }, { match: ".", features: ["log"] }] }));
  const { hooks, steers } = await host();
  let body = "";
  for (let i = 0; i < 30; i++) body += R("planning the whole change, part " + i + ". ");
  const turn = async (b) => {
    const d = { sessionID: "b1", kind: "primary", model: GLM, response: new Response(b) };
    await hooks["s:http.response"](d);
    return parse(await d.response.text());
  };
  const o = await turn(body + F("length"));
  assert.equal(o.finish, "tool_calls");
  assert.equal(steers.length, 1);
  assert.match(steers[0].text, /ran past the budget \(2\d\d characters of thinking and text\)/);
  await turn(body + F("length"));
  assert.match(steers[1].text, /past the budget again/);
  await turn(R("short.") + C("Done.") + F("stop"));  // productive: counters reset
  await turn(body + F("length"));
  assert.match(steers[2].text, /ran past the budget \(/);
  writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log") }));
});

test("http.response: after max_steers_in_a_row cuts, the next long step is not cut, so the run is never ended by a cut", async () => {
  writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log"), budget_chars: 200, models: [{ match: "^glm-", family: "glm", features: ["escape", "leak", "empty", "toolcall", "repeat", "budget", "log"] }, { match: ".", features: ["log"] }] }));
  const { hooks, steers } = await host();
  let body = "";
  for (let i = 0; i < 30; i++) body += R("planning the whole change, part " + i + ". ");
  const turn = async (b) => {
    const d = { sessionID: "m1", kind: "primary", model: GLM, response: new Response(b) };
    await hooks["s:http.response"](d);
    return parse(await d.response.text());
  };
  for (let i = 0; i < 3; i++) assert.equal((await turn(body + F("length"))).finish, "tool_calls");  // cut and steered
  assert.equal(steers.length, 3);
  const o = await turn(body + C("Final answer.") + F("stop"));  // the allowance is used: run on, uncut
  assert.equal(steers.length, 3);
  assert.equal(o.content, "Final answer.");
  assert.ok(o.reasoning.length > 600);
  await turn(R("ok.") + C("Done.") + F("stop"));  // a productive turn resets the allowance
  assert.equal((await turn(body + F("length"))).finish, "tool_calls");
  assert.equal(steers.length, 4);
  writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log") }));
});

test("the budget is off by default: with the default features a long step is not cut, even with a tiny budget_chars", async () => {
  writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log"), budget_chars: 200 }));
  const { hooks, steers } = await host();
  let body = "";
  for (let i = 0; i < 30; i++) body += R("planning the whole change, part " + i + ". ");
  const d = { sessionID: "off1", kind: "primary", model: GLM, response: new Response(body + C("Answer.") + F("stop")) };
  await hooks["s:http.response"](d);
  const o = parse(await d.response.text());
  assert.equal(steers.length, 0);
  assert.equal(o.content, "Answer.");
  assert.ok(o.reasoning.length > 600);
  writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log") }));
});

test("http.response: announce-and-stop on DeepSeek is steered, capped in a row, and the cap resets after a tool call", async () => {
  const { hooks, steers } = await host();
  await hooks["s:context"]({ sessionID: "a1", model: DS, agent: "build", tools: {}, system: [], messages: [] });
  const turn = async (body) => {
    const d = { sessionID: "a1", kind: "primary", model: DS, response: new Response(body, { headers: { "content-type": "text/event-stream" } }) };
    await hooks["s:http.response"](d); await d.response.text();
  };
  const ann = R("x.") + C("Writing the doc now.") + F("stop") + DONE;
  await turn(ann); await turn(ann); await turn(ann);
  assert.equal(steers.length, 2, "announce_max_steers = 2 in a row");
  assert.match(steers[0].text, /ended on an announcement/);
  assert.match(steers[1].text, /announcement without a tool call again/);
  await turn(R("x.") + C("") + `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"write","arguments":"{}"}}]},"finish_reason":null}]}\n\n` + F("tool_calls") + DONE);
  await turn(ann);
  assert.equal(steers.length, 3, "a tool call resets the count");
  const logs = readdirSync(join(tmp, "log")).flatMap((f) => readFileSync(join(tmp, "log", f), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  assert.ok(logs.some((l) => l.type === "intervention" && l.mode === "announce" && l.session === "a1"));
  assert.ok(logs.some((l) => l.type === "intervention" && l.reason === "announce" && l.action === "skipped" && l.why === "announce_max_steers"));
});

// ---------------------------------------------------------------------------------------------------- wrapup (2026-11-30)
const CFG = (extra) => writeFileSync(join(tmp, "opencode", "quirk-guard.json"), JSON.stringify({ log_dir: join(tmp, "log"), ...extra }));
const WRAP = { models: [{ match: "deepseek", family: "deepseek", features: ["escape", "leak", "empty", "repeat", "loop", "announce", "wrapup", "log"] }, { match: ".", features: ["log"] }] };
async function calls(hooks, sid, tools) {
  let i = 0;
  for (const t of tools) {
    const c = { tool: t, sessionID: sid, input: { n: i++ } };  // distinct inputs: the repeat guard stays quiet
    await hooks["t:execute.before"](c);
    await hooks["t:execute.after"]({ ...c, status: "completed", result: { content: "r" + i } });
  }
}

test("wrapup is off by default: 60 tool calls on DeepSeek bring no wrapup note", async () => {
  CFG({});
  const { hooks, steers } = await host({ w0: DS });
  await calls(hooks, "w0", Array(60).fill("read"));
  assert.equal(steers.filter((x) => /without giving an answer/.test(x.text)).length, 0);  // the findings reminder does come, see below
});

test("wrapup: one steer after 40 calls with no answer and no edit, with the count in the note; not again", async () => {
  CFG(WRAP);
  const { hooks, steers } = await host({ w1: DS });
  await calls(hooks, "w1", Array(39).fill("shell"));
  assert.equal(steers.length, 0);
  await calls(hooks, "w1", ["read"]);
  assert.equal(steers.length, 1);
  assert.match(steers[0].text, /you have now made 40 tool calls in this task without giving an answer/);
  assert.equal(steers[0].delivery, "steer");
  await calls(hooks, "w1", Array(80).fill("shell"));
  assert.equal(steers.length, 1);  // once per task
  CFG({});
});

test("wrapup: ctx_* housekeeping calls (magic-context) do not count toward the threshold", async () => {
  CFG(WRAP);
  const { hooks, steers } = await host({ w5: DS });
  await calls(hooks, "w5", Array(39).fill("shell"));
  await calls(hooks, "w5", Array(30).fill("ctx_reduce"));
  await calls(hooks, "w5", ["ctx_search", "ctx_memory"]);
  assert.equal(steers.length, 0);          // 39 real calls plus 32 housekeeping calls: still under 40
  await calls(hooks, "w5", ["read"]);
  assert.equal(steers.length, 1);          // the 40th real call
  assert.match(steers[0].text, /you have now made 40 tool calls/);
  CFG({});
});

test("wrapup: a write or edit restarts the count, so a coding task that keeps editing is not steered", async () => {
  CFG(WRAP);
  const { hooks, steers } = await host({ w2: DS });
  for (let k = 0; k < 5; k++) await calls(hooks, "w2", [...Array(30).fill("shell"), "edit"]);
  assert.equal(steers.length, 0);
  await calls(hooks, "w2", Array(40).fill("grep"));
  assert.equal(steers.length, 1);
  CFG({});
});

test("wrapup: an answer ends the task, the next task counts from zero and may be steered again", async () => {
  CFG(WRAP);
  const { hooks, steers } = await host({ w3: DS });
  await hooks["s:context"]({ sessionID: "w3", model: DS, agent: "build", tools: {}, system: [], messages: [] });
  await calls(hooks, "w3", Array(40).fill("read"));
  assert.equal(steers.length, 1);
  const d = { sessionID: "w3", kind: "primary", model: DS, response: new Response(R("done") + C("Findings: none.") + F("stop") + DONE, { headers: { "content-type": "text/event-stream" } }) };
  await hooks["s:http.response"](d); await d.response.text();
  await calls(hooks, "w3", Array(39).fill("read"));
  assert.equal(steers.length, 1);
  await calls(hooks, "w3", ["read"]);
  assert.equal(steers.length, 2);
  CFG({});
});

test("wrapup: never for hidden agents", async () => {
  CFG(WRAP);
  const { hooks, steers } = await host({ w4: DS });
  await hooks["s:context"]({ sessionID: "w4", model: DS, agent: "magic-context-compactor", tools: {}, system: [], messages: [] });
  await calls(hooks, "w4", Array(60).fill("read"));
  assert.equal(steers.length, 0);
  CFG({});
});

// -------------------------------------------------------------------------------------------------- findings (2026-12-24)
const CALL = (name = "shell") => `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", type: "function", function: { name, arguments: "{}" } }] }, finish_reason: null }] })}\n\n`;
let uniq = 0;  // distinct inputs, so the repeat guard stays quiet
/** One step as opencode runs it: request, reply, tool calls. Returns the body that was sent. */
async function step(hooks, sid, { text = "", tools = ["shell"], last = "tool", model = DS, agent = "build", offered = [{}] } = {}) {
  await hooks["s:context"]({ sessionID: sid, model, agent, tools: {}, system: [], messages: [] });
  const body = JSON.stringify({ model: model.id, tools: offered, messages: [{ role: "user", content: "go" }, { role: last, content: "out" }] });
  const q = { sessionID: sid, kind: "primary", model, request: new Request("http://x/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer k" }, body }) };
  await hooks["s:http.request"](q);
  const sent = await q.request.text();
  const d = { sessionID: sid, kind: "primary", model, response: new Response(R("I think so.") + (text ? C(text) : "") + (tools.length ? CALL() + F("tool_calls") : F("stop")) + DONE, { headers: { "content-type": "text/event-stream" } }) };
  await hooks["s:http.response"](d); await d.response.text();
  for (const tool of tools) {
    const c = { tool, sessionID: sid, input: { u: uniq++ } };
    await hooks["t:execute.before"](c); await hooks["t:execute.after"]({ ...c, status: "completed", result: { content: "r" } });
  }
  const j = JSON.parse(sent);
  return { sent, body, headers: q.request.headers, note: /serving layer: you did not write down your findings/.test(j.messages.at(-1).content), messages: j.messages };
}
const many = async (n, hooks, sid, o) => { const r = []; for (let i = 0; i < n; i++) r.push((await step(hooks, sid, o)).note); return r; };

test("findings: after 15 calls the next request carries the reminder; the session gets nothing", async () => {
  CFG({});
  const { hooks, steers } = await host();
  assert.deepEqual(await many(15, hooks, "f1"), Array(15).fill(false));
  const x = await step(hooks, "f1", { text: "FOUND: port 8081 is taken (seen in ss)" });
  assert.equal(x.note, true);
  assert.equal(x.messages.length, 3);
  const t = x.messages[2];
  assert.equal(t.role, "user");
  assert.match(t.content, /^<system-reminder>\nNote from the serving layer/);
  assert.match(t.content, /FOUND:, UNTESTED GUESS:, RULED OUT: or OPEN:/);
  assert.ok(t.content.endsWith("</system-reminder>"));
  assert.equal(x.headers.get("authorization"), "Bearer k");
  assert.equal(x.headers.get("content-length"), null);  // the old length would be wrong
  assert.equal(steers.length, 0);
  assert.deepEqual(await many(14, hooks, "f1"), Array(14).fill(false));  // answered: the next 15 calls include that reply's own
  assert.equal((await step(hooks, "f1")).note, true);
});

test("findings: an ignored reminder comes again, at most 4 requests in a row, then the count starts again", async () => {
  CFG({});
  const { hooks } = await host();
  await many(15, hooks, "f2");
  assert.deepEqual(await many(4, hooks, "f2"), [true, true, true, true]);
  assert.deepEqual(await many(14, hooks, "f2"), Array(14).fill(false));
  assert.equal((await step(hooks, "f2")).note, true);
  CFG({ findings_tries: 1 });
  const b = await host();
  await many(15, b.hooks, "f3");
  assert.deepEqual(await many(3, b.hooks, "f3"), [true, false, false]);
  CFG({});
});

test("findings: other requests are sent byte for byte", async () => {
  CFG({});
  const { hooks } = await host();
  for (let i = 0; i < 15; i++) { const x = await step(hooks, "f4"); assert.equal(x.sent, x.body); }
});

test("findings: only for DeepSeek, never for hidden agents or without tools", async () => {
  CFG({});
  const { hooks } = await host();
  for (const [sid, o] of [["g1", { model: GLM }], ["g2", { model: { id: "qwen4-35b-a3b-swift", providerID: "desktop" } }], ["g3", { model: OTHER }], ["g4", { agent: "magic-context-historian" }], ["g5", { offered: [] }]])
    assert.deepEqual(await many(20, hooks, sid, o), Array(20).fill(false), sid);
});

test("findings: a message from the user stays last; the reminder waits for the next step", async () => {
  CFG({});
  const { hooks } = await host();
  await many(15, hooks, "f5");
  assert.equal((await step(hooks, "f5", { last: "user" })).note, false);
  assert.equal((await step(hooks, "f5")).note, true);
});

test("findings: housekeeping calls and calls inside a code-mode script do not count, parallel calls do", async () => {
  CFG({});
  const { hooks } = await host();
  await many(14, hooks, "f6");
  await many(5, hooks, "f6", { tools: ["ctx_reduce", "ctx_search"] });
  for (let i = 0; i < 20; i++) await hooks["t:execute.after"]({ tool: "read", codemode: true, sessionID: "f6", input: { i }, status: "completed", result: { content: "x" } });
  assert.equal((await step(hooks, "f6")).note, false);
  assert.equal((await step(hooks, "f6", { text: "OPEN: why" })).note, true);
  await many(4, hooks, "f6", { tools: ["shell", "read", "grep"] });
  assert.equal((await step(hooks, "f6", { tools: ["shell", "read"] })).note, false);
  assert.equal((await step(hooks, "f6")).note, true);
});

test("findings: findings written without a reminder and an answer restart the count; other text does not", async () => {
  CFG({});
  const { hooks } = await host();
  await many(10, hooks, "f7");
  await step(hooks, "f7", { text: "\u00a712\u00a7 RULED OUT: the firewall (by curl)" });
  assert.deepEqual(await many(14, hooks, "f7"), Array(14).fill(false));
  assert.equal((await step(hooks, "f7", { text: "The port was taken. It starts now.", tools: [] })).note, true);
  assert.deepEqual(await many(14, hooks, "f7", { text: "Next I will look at the log." }), Array(14).fill(false));
  await step(hooks, "f7");
  assert.equal((await step(hooks, "f7")).note, true);
});

test("findings: a request that failed is not a try", async () => {
  CFG({});
  const { hooks } = await host();
  await many(15, hooks, "f8");
  const q = () => ({ sessionID: "f8", kind: "primary", request: new Request("http://x/", { method: "POST", body: JSON.stringify({ tools: [{}], messages: [{ role: "tool", content: "o" }] }) }) });
  for (let i = 0; i < 6; i++) { const x = q(); await hooks["s:http.request"](x); assert.match(await x.request.text(), /serving layer/); await hooks["s:http.response"]({ sessionID: "f8", kind: "primary", model: DS, response: new Response("busy", { status: 503 }) }); }
  assert.equal((await step(hooks, "f8")).note, true);
});

test("findings: which lines count, and what the log records", async () => {
  const n = I.countFindings;
  assert.equal(n("FOUND: a\n- LIKELY: b\n**RULED OUT:** c\n> OPEN: d\n\u00a75\u00a7 FOUND: e\nUNTESTED GUESS: f"), 6);
  assert.equal(n("I found the cause. The port is open.\nOPENING the file\nfound: x\nWe FOUND: it"), 0);
  CFG({});
  const { hooks } = await host();
  await many(16, hooks, "f9");
  await step(hooks, "f9", { text: "FOUND: a (seen in b)\nLIKELY: c, not tested yet; next test: d" });
  const dir = join(tmp, "log"), recs = readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n")).map((l) => JSON.parse(l)).filter((x) => x.session === "f9");
  assert.deepEqual(recs.filter((x) => x.mode === "findings").map((x) => [x.action, x.try, x.calls, x.lines]), [["ignored", 1, 15, 0], ["answered", 2, 16, 2]]);
  assert.equal(recs.filter((x) => x.type === "turn").at(-1).findings, 2);
});

// ------------------------------------------------------------------- announce while a background job runs (2026-12-24)
// The cases are the seven announce steers recorded until then: six while a job was running, one with nothing running.
const LATER = "It runs now; I'll check the result once it lands.";
const back = (id, state) => `<background-result kind="${id.startsWith("ses_") ? "subagent" : "shell"}" ${id.startsWith("ses_") ? "sessionID" : "id"}="${id}" state="${state}" x="y">\nreport\n</background-result>`;
/** One step: the new messages after the last reply, the reply, and its tool calls as [tool, id of the job it starts]. */
async function turn(h, sid, { fresh = [], text = "", calls = [], parts = false } = {}) {
  await h.hooks["s:context"]({ sessionID: sid, model: DS, agent: "build", tools: {}, system: [], messages: [] });
  const messages = [{ role: "user", content: "go" }, { role: "assistant", content: "ok" }, ...fresh.map((x) => ({ role: "user", content: parts ? [{ type: "text", text: x }] : x }))];
  const q = { sessionID: sid, kind: "primary", model: DS, request: new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: DS.id, tools: [{}], messages }) }) };
  await h.hooks["s:http.request"](q);
  const before = h.steers.length;
  const d = { sessionID: sid, kind: "primary", model: DS, response: new Response(R("hm.") + (text ? C(text) : "") + (calls.length ? CALL() + F("tool_calls") : F("stop")) + DONE, { headers: { "content-type": "text/event-stream" } }) };
  await h.hooks["s:http.response"](d); await d.response.text();
  for (const [tool, id] of calls) {
    const c = { tool, sessionID: sid, input: { u: uniq++ } }; await h.hooks["t:execute.before"](c);
    const out = !id ? "out" : id.startsWith("ses_") ? `The subagent is working in the background (sessionID: ${id}). You will receive a message.` : `Command moved to the background (shell ID: ${id}).\nPID: 1`;
    await h.hooks["t:execute.after"]({ ...c, status: "completed", result: { content: [{ type: "text", text: out }] } });
  }
  return h.steers.length > before;
}
test("announce: quiet while a subagent works, also steps later, after housekeeping and after a report in between", async () => {
  CFG({}); const h = await host();
  await turn(h, "j1", { calls: [["subagent", "ses_k1"]] });
  assert.equal(await turn(h, "j1", { text: LATER }), false);
  await turn(h, "j1", { calls: [["shell"], ["read"]] }); await turn(h, "j1", { calls: [["ctx_reduce"]] });
  assert.equal(await turn(h, "j1", { text: LATER }), false);
  assert.equal(await turn(h, "j1", { fresh: [back("ses_k1", "running")], text: LATER }), false);
  assert.equal(await turn(h, "j1", { fresh: [back("ses_k1", "completed")], text: LATER }), true, "the job is back: the rule applies again");
  await turn(h, "j1", { calls: [["subagent", "ses_k1"]] });
  assert.equal(await turn(h, "j1", { text: LATER }), false, "a second job for the same subagent");
  assert.equal(await turn(h, "j1", { fresh: [back("ses_k1", "failed")], parts: true, text: LATER }), true);
});
test("announce: quiet right after a background command, not for an older one or one that is back", async () => {
  CFG({}); const h = await host();
  await turn(h, "j2", { calls: [["shell", "sh_1"]] });
  assert.equal(await turn(h, "j2", { text: LATER }), false);
  await turn(h, "j2", { calls: [["shell"]] });
  assert.equal(await turn(h, "j2", { text: LATER }), true, "an older command, for example a server");
  await turn(h, "j2", { calls: [["shell", "sh_2"], ["read"]] }); await turn(h, "j2", { calls: [["ctx_reduce"]] });
  assert.equal(await turn(h, "j2", { text: LATER }), false, "housekeeping in between, other calls in the same step");
  assert.equal(await turn(h, "j2", { fresh: [back("sh_2", "completed")], text: LATER }), true);
});
test("announce: steers when nothing runs, or when the subagent has been silent for 10 minutes", async () => {
  CFG({}); const h = await host();
  await turn(h, "j3", { calls: [["shell"]] });
  assert.equal(await turn(h, "j3", { text: "The download goes on in the background; I'll verify it as soon as it completes." }), true);
  const b = await host(), real = Date.now; let plus = 0; Date.now = () => real() + plus;
  try {
    await turn(b, "j4", { calls: [["subagent", "ses_k4"]] });
    plus = 500e3; await turn(b, "ses_k4", { calls: [["shell"]] });
    plus = 1000e3; assert.equal(await turn(b, "j4", { text: LATER }), false, "it worked 500 s ago");
    plus = 1200e3; assert.equal(await turn(b, "j4", { text: LATER }), true, "nothing for 700 s");
  } finally { Date.now = real; }
  const logs = readdirSync(join(tmp, "log")).flatMap((x) => readFileSync(join(tmp, "log", x), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  assert.ok(logs.some((l) => l.mode === "announce" && l.action === "waiting" && l.session === "j4"));
});
