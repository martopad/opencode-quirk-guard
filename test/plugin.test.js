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

test("wrapup is off by default: 60 tool calls on DeepSeek steer nothing", async () => {
  CFG({});
  const { hooks, steers } = await host({ w0: DS });
  await calls(hooks, "w0", Array(60).fill("read"));
  assert.equal(steers.length, 0);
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
