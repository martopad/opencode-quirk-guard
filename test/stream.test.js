import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { I, ZW, R, C, F, DONE, chunk, run, parse } from "./helpers.js";

const SR = (o = {}) => new I.StreamRepair(o);
const call = (index, id, name, args) => chunk({ tool_calls: [{ index, ...(id ? { id, type: "function" } : {}), function: { ...(name ? { name } : {}), arguments: args } }] });

test("a normal reasoning -> answer stream passes byte for byte", () => {
  const input = R("Let me think.") + R(" Done.") + C("§3§ The answer") + C(" is 4.") + F("stop") + DONE;
  for (const size of [0, 1, 7]) {
    const { text, actions } = run(SR(), input, size);
    assert.equal(text, input);
    assert.deepEqual(actions, []);
  }
});

test("a leak goes back to the reasoning until the model's own close", () => {
  const input = R("For problem 4, be careful: the README contains `") + C("` markers — I must avoid") + C(" writing that tag.</th") +
    C("ink>§76§ Review complete.") + C(" All good.") + F("stop") + DONE;
  for (const size of [0, 1, 5]) {
    const sr = SR(), o = parse(run(sr, input, size).text);
    assert.equal(o.reasoning, "For problem 4, be careful: the README contains `<" + ZW + "/think>` markers — I must avoid writing that tag.");
    assert.equal(o.content, "§76§ Review complete. All good.");
    assert.equal(o.finish, "stop");
    assert.equal(sr.events[0].closed, true);
  }
});

test("a quoted </think> inside leaked thinking stays reasoning, escaped", () => {
  const input = R("the docstring says `") + C("` is appended before `</think>` in a continuation") + C(", fine.\n</think>\n\nDone: it works.") + F("stop");
  const o = parse(run(SR(), input).text);
  assert.ok(o.reasoning.includes("before `<" + ZW + "/think>` in a continuation, fine.\n"));
  assert.equal(o.content, "Done: it works.");
});

test("an unclosed leak at a stop is shown as the answer too (nothing hidden)", () => {
  const input = R("the tag `") + C("` ends the thinking, so the model") + C(" keeps going here") + F("stop") + DONE;
  const sr = SR(), o = parse(run(sr, input).text);
  assert.ok(o.reasoning.endsWith("` ends the thinking, so the model keeps going here"));
  assert.equal(o.content, "<" + ZW + "/think>` ends the thinking, so the model keeps going here");
  assert.ok(sr.events[0].reshown > 0);
});

test("a turn that ends inside leaked thinking is steered; not when the steer cannot follow, nor after a tool call", () => {
  const input = R("the tag `") + C("` ends the thinking, so the model") + C(" keeps going here") + F("stop") + DONE;
  assert.deepEqual(run(SR(), input).actions, [{ type: "steer", reason: "runaway" }]);
  assert.deepEqual(run(SR({ steerOk: false }), input).actions, []);
  assert.deepEqual(run(SR({ hasTools: false }), input).actions, []);
  const withCall = R("write `") + C("` into the file") + call(0, "call_1", "write", '{"path":"a"}') + F("tool_calls");
  assert.deepEqual(run(SR(), withCall).actions, []);
});

test("a leak that ends in a tool call stays reasoning; the call passes", () => {
  const input = R("write `") + C("` into the file") + call(0, "call_1", "write", '{"path":"a"}') + F("tool_calls");
  const o = parse(run(SR(), input).text);
  assert.equal(o.content, "");
  assert.ok(o.reasoning.endsWith("` into the file"));
  assert.deepEqual(o.calls, [{ id: "call_1", name: "write", args: '{"path":"a"}' }]);
  assert.equal(o.finish, "tool_calls");
});

test("a runaway leak is cut at the cap, steered, and finished cleanly", () => {
  const sr = SR({ cap: 200 });
  let input = R("the tag `") + C("` again, and");
  for (let i = 0; i < 40; i++) input += C(" more thinking in the open,");
  input += F("length") + DONE;
  const { text, actions } = run(sr, input);
  const o = parse(text);
  assert.deepEqual(actions.map((a) => a.type + (a.reason ? ":" + a.reason : "")), ["cut", "steer:runaway"]);
  assert.equal(o.finish, "stop");
  assert.ok(o.done);
  assert.ok(sr.routed.length > 200 && sr.routed.length < 260);
  assert.equal((text.match(/finish_reason":"stop"/g) ?? []).length, 1);
});

test("an empty answer gets a steer before the finish; not without tools", () => {
  for (const content of ["", "   ", "§12§ \n"]) {
    const input = R("I should now call the edit tool with") + (content ? C(content) : "") + F("stop") + DONE;
    const { items } = run(SR(), input);
    const i = items.findIndex((x) => x.type === "steer");
    assert.equal(items[i].reason, "empty");
    assert.ok(items.slice(i + 1).some((x) => typeof x === "string" && x.includes('"finish_reason":"stop"')));
    assert.deepEqual(run(SR({ hasTools: false }), input).actions, []);
  }
  assert.deepEqual(run(SR(), R("x.") + C("Answer.") + F("stop")).actions, []);
  assert.deepEqual(run(SR(), R("x.") + call(0, "c", "read", "{}") + F("tool_calls")).actions, []);
});

test("tool-call deltas: a missing id is added, a missing name is dropped and steered", () => {
  let o = parse(run(SR(), call(0, null, "read", '{"p":') + call(0, null, null, '1}') + F("tool_calls")).text);
  assert.equal(o.calls.length, 1);
  assert.match(o.calls[0].id, /^call_qg/);
  assert.equal(o.calls[0].args, '{"p":1}');
  const sr = SR(), r = run(sr, call(0, "x", null, "find /home -maxdepth 3") + F("tool_calls"));
  o = parse(r.text);
  assert.equal(o.calls.length, 0);
  assert.equal(o.finish, "stop");
  assert.deepEqual(r.actions, [{ type: "steer", reason: "malformed" }]);
  o = parse(run(SR(), call(0, "a", "read", "{}") + call(1, "b", null, "junk") + F("tool_calls")).text);
  assert.equal(o.calls.length, 1);
  assert.equal(o.finish, "tool_calls");
});

test("an undecided start (a partial §N§ tag) is held, then released", () => {
  const o = parse(run(SR(), R("Done.") + C("§1") + C("2§ Hello") + F("stop")).text);
  assert.equal(o.content, "§12§ Hello");
});

test("features off: pass through", () => {
  const input = R("the tag `") + C("` ends it") + F("stop");
  assert.equal(run(SR({ leak: false, empty: false, toolcall: false }), input).text, input);
});

test("usage chunks and comments pass untouched", () => {
  const usage = 'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":5}}\n\n';
  const input = ": keepalive\n\n" + R("a.") + C("B") + F("stop") + usage + DONE;
  assert.equal(run(SR(), input).text, input);
});

// Optional: real SSE streams recorded from the servers (folders of probe-sse-*.txt); point QUIRK_GUARD_STREAMS at them.
const P0 = process.env.QUIRK_GUARD_STREAMS;
test("recorded server streams keep their meaning", { skip: !(P0 && existsSync(P0)) && "set QUIRK_GUARD_STREAMS to run" }, () => {
  let n = 0;
  for (const d of readdirSync(P0)) for (const f of readdirSync(join(P0, d)).filter((x) => x.startsWith("probe-sse-"))) {
    let raw = readFileSync(join(P0, d, f), "utf8");
    raw = raw.slice(0, raw.lastIndexOf("\n\n") + 2);  // the probe caps a recording at 256 KB: whole events only
    if (d.includes("reroute")) continue;
    const a = parse(raw), b = parse(run(SR(), raw, 13).text);
    assert.deepEqual({ ...b, order: null }, { ...a, order: null }, `${d}/${f}`);
    n++;
  }
  assert.ok(n >= 4);
});

test("budget: reasoning past the budget in an agent turn is cut and steered; the thinking so far is forwarded", () => {
  const sr = SR({ budget: 300 });
  let input = "";
  for (let i = 0; i < 40; i++) input += R("thinking about the plan, step " + i + ". ");
  input += C("never reached") + F("stop") + DONE;
  const { text, actions } = run(sr, input);
  const o = parse(text);
  assert.deepEqual(actions.map((a) => a.type + (a.reason ? ":" + a.reason : "")), ["cut", "steer:budget"]);
  assert.ok(actions[1].chars > 300 && actions[1].chars < 360);
  assert.ok(o.reasoning.length > 300 && o.reasoning.length < 360 && o.reasoning.startsWith("thinking about the plan, step 0."));
  assert.equal(o.content, "");
  assert.equal(o.finish, "stop");
  assert.ok(o.done);
  assert.equal((text.match(/finish_reason":"stop"/g) ?? []).length, 1);
  assert.equal(sr.cutReason, "budget");
});

test("budget: not without tools, not after an answer or a call started, not when off", () => {
  let long = "";
  for (let i = 0; i < 40; i++) long += R("more thinking, part " + i + ". ");
  assert.deepEqual(run(SR({ budget: 300, hasTools: false }), long + F("stop")).actions, []);
  assert.deepEqual(run(SR({ budget: 0 }), long + F("stop")).actions.map((a) => a.reason), ["empty"]);
  assert.deepEqual(run(SR({ budget: 300 }), R("ok.") + C("Here is my answer.") + F("stop")).actions, []);
  assert.deepEqual(run(SR({ budget: 300 }), R("ok.") + call(0, "c1", "read", "{}") + long + F("tool_calls")).actions, []);
});

test("budget: leaked thinking counts; the leak cap guards only when there is no budget", () => {
  let leak = R("the tag `") + C("` ends it, and");
  for (let i = 0; i < 40; i++) leak += C(" the thought goes on " + i + ",");
  const a = SR({ budget: 200, cap: 10000 });
  assert.deepEqual(run(a, leak + F("stop")).actions.map((x) => x.reason).filter(Boolean), ["budget"]);
  const b = SR({ budget: 0, cap: 200 });  // without a budget the leak cap guards
  assert.deepEqual(run(b, leak + F("stop")).actions.map((x) => x.reason).filter(Boolean), ["runaway"]);
  const c = SR({ budget: 100000, cap: 200 });  // with a budget the cap is not used: the leak runs on to the budget
  assert.deepEqual(run(c, leak + F("stop")).actions, [{ type: "steer", reason: "runaway" }]);  // it ended inside the leak: steered
});

test("budget: visible text counts while no tool call has happened (a leak the rule missed)", () => {
  let input = R("thinking.") + C("Here is a plan:");
  for (let i = 0; i < 40; i++) input += C(" and then step " + i + " of the plan,");
  const sr = SR({ budget: 300, leak: false });
  const { actions } = run(sr, input + F("stop"));
  assert.deepEqual(actions.map((a) => a.reason).filter(Boolean), ["budget"]);
  assert.ok(sr.content.length + sr.reasoning.length > 300 && sr.content.length + sr.reasoning.length < 360);
});

test("no cut without a steer: with steerOk false nothing is cut, the turn runs on and is logged once", () => {
  let long = R("start. ");
  for (let i = 0; i < 40; i++) long += R("more thinking, part " + i + ". ");
  const a = SR({ budget: 300, steerOk: false }), ra = run(a, long + C("Answer.") + F("stop"));
  assert.deepEqual(ra.actions, []);
  assert.equal(parse(ra.text).content, "Answer.");
  assert.equal(a.cut, false);
  assert.deepEqual(a.events.filter((e) => e.action === "not cut").map((e) => e.mode + ":" + e.why), ["budget:no steer left"]);
  const leak = R("the tag `") + C("` ends it, and") + C(" more".repeat(100));
  const b = SR({ budget: 0, cap: 200, steerOk: false }), rb = run(b, leak + F("stop"));
  assert.deepEqual(rb.actions, []);
  assert.deepEqual(b.events.filter((e) => e.action === "not cut").map((e) => e.mode), ["leak"]);
});

// ---- announce loop (the `loop` feature; detector ported from the server-side guard)
const ANNOUNCE = "Activated the new release. Let me verify the fix.\n\n" + "Let me run it.\n\nRun.\n\nExecuting.\n\nNow.\n\n".repeat(12);

test("loop: the detector fires on cycling announcements, not on unique short items, code or long prose", () => {
  const fire = (t) => { const d = new I.ContentLoop(); for (let i = 0; i < t.length; i += 37) if (d.feed(t.slice(i, i + 37))) return true; return false; };
  assert.equal(fire(ANNOUNCE), true);
  assert.equal(fire(Array.from({ length: 40 }, (_, i) => `Item ${"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN"[i]}${i}.`).join("\n\n")), false);  // a checklist of unique short items
  assert.equal(fire("```\n" + "Run.\n".repeat(40) + "```\n"), false);  // code is not prose
  assert.equal(fire("The release is active and the vendor rule now resolves to deepseek, so the review chain keeps its reviewer.\n\n".repeat(3)), false);
});

test("loop: the stream is cut with a loop steer; not without the feature, after a call, or when the steer cannot follow", () => {
  const input = C("Activated the release.\n\n") + [...ANNOUNCE.matchAll(/[^\n]+\n\n/g)].map((m) => C(m[0])).join("") + F("stop");
  const reasons = (o) => run(SR(o), input).actions.map((x) => x.reason).filter(Boolean);
  assert.deepEqual(reasons({ loop: true }), ["loop"]);
  assert.deepEqual(reasons({ loop: false }), []);
  assert.deepEqual(reasons({ loop: true, steerOk: false }), []);
  const o = run(SR({ loop: true }), input);
  assert.ok(o.actions.some((x) => x.type === "cut"));
  assert.ok(o.text.length < input.length / 2);  // what follows the detection point is not forwarded
  const afterCall = call(0, "call_1", "bash", '{"command":"ls"}') + input;
  assert.deepEqual(run(SR({ loop: true }), afterCall).actions.map((x) => x.reason).filter(Boolean), []);
});

// ---- reasoning loop (the `rloop` feature; detector ported from the server-side guard's mode B)
const THINK_LOOP = "The build failed on the duplicate chk_fail, so the binary is stale.\n\n" + "OK.\n\nLet me execute.\n\nRunning.\n\nLet me do it.\n\nOK, doing it.\n\nExecuting.\n\n".repeat(400);
const RLINES = (t) => [...t.matchAll(/[^\n]*\n\n/g)].map((m) => R(m[0])).join("");

test("rloop: the detector fires on cycling lines, not on varied reasoning, code or too few lines", () => {
  assert.equal(I.reasoningIsCircular(THINK_LOOP), true);
  assert.equal(I.reasoningIsCircular(Array.from({ length: 80 }, (_, i) => `Step ${i}: check the value of register r${i} against the table.`).join("\n")), false);
  assert.equal(I.reasoningIsCircular("```\n" + "Running the thing.\n".repeat(80) + "```\n"), false);  // code is not prose
  assert.equal(I.reasoningIsCircular("OK.\n".repeat(30)), false);  // lines with fewer than 3 letters do not count, and neither do 30 lines
  assert.equal(I.reasoningIsCircular("Let me run it.\n".repeat(39)), false);  // under 40 lines
  assert.equal(I.reasoningIsCircular("Let me run it.\n".repeat(40)), true);
});

test("rloop: the stream is cut with an rloop steer; not without the feature, after a call, without tools, or when the steer cannot follow", () => {
  const input = RLINES(THINK_LOOP) + F("length");
  const reasons = (o) => run(SR(o), input).actions.map((x) => x.reason).filter(Boolean);
  assert.deepEqual(reasons({ rloop: true }), ["rloop"]);
  assert.deepEqual(reasons({ rloop: false }), []);
  assert.deepEqual(reasons({ rloop: true, hasTools: false }), []);
  assert.deepEqual(reasons({ rloop: true, steerOk: false }), []);
  const sr = SR({ rloop: true }), o = run(sr, input);
  assert.ok(o.actions.some((x) => x.type === "cut"));
  assert.ok(o.text.length < input.length / 4);  // what follows the detection point is not forwarded
  assert.equal(parse(o.text).finish, "stop");
  assert.equal(sr.cutReason, "rloop");
  assert.equal(sr.events[0].mode, "rloop");
  assert.ok(sr.reasoning.length >= 2000 && sr.reasoning.length < 40000);
  const afterCall = call(0, "call_1", "bash", '{"command":"ls"}') + input;
  assert.deepEqual(run(SR({ rloop: true }), afterCall).actions.map((x) => x.reason).filter(Boolean), []);
  const varied = Array.from({ length: 600 }, (_, i) => R(`Step ${i}: compare entry ${i} of the table with the map and note the result.\n\n`)).join("") + F("stop");
  assert.deepEqual(run(SR({ rloop: true, empty: false }), varied).actions, []);
});

test("rloop: the Qwen4 rule turns it on, Qwen3 and the catch-all do not", () => {
  const rule = (id) => I.DEFAULTS.models.find((r) => new RegExp(r.match, "i").test(id));
  assert.ok(rule("qwen4-35b-a3b-swift").features.includes("rloop"));
  assert.equal(rule("qwen4-35b-a3b-swift").family, "qwen");
  assert.ok(!rule("qwen3.8-27b-text").features.includes("rloop"));
  assert.ok(!rule("something-else").features.includes("rloop"));
});

test("announce-and-stop: a short announcement with no call is steered; answers, offers and questions are not", () => {
  const A = (t, o = {}) => run(SR({ announce: true, ...o }), R("x.") + C(t) + F("stop") + DONE).actions.map((a) => a.reason);
  for (const t of ["Writing the doc now.", "§30§ Now I'll write the doc, then verify it byte for byte.",
    "The markers are built from one constant, so the doc will quote the exact source fragments.", "Confirming the return values with a read-only run."])
    assert.deepEqual(A(t), ["announce"], t);
  for (const t of ["Done — 97 tests pass.", "Say the word and I'll implement it.", "If you want, I'll write the doc next.", "Should I write the doc now?",
    "The sub-agent is running; I'll summarize when it reports back.", "Let me know if you want it changed.",
    "Wrote `docs/chat-format.md`. It covers the render order and the escaping, and I verified the example against the renderer."])
    assert.deepEqual(A(t), [], t);
  assert.deepEqual(A("Writing the doc now.", { announce: false }), []);
  assert.deepEqual(A("Writing the doc now.", { hasTools: false }), []);
  assert.deepEqual(A("Writing the doc now.", { steerOk: false }), []);
  assert.deepEqual(A("Writing the doc now. " + "More text. ".repeat(40)), [], "a long text is an answer, not an announcement");
  assert.deepEqual(run(SR({ announce: true }), R("x.") + C("Writing the doc now.") + call(0, "c", "write", "{}") + F("tool_calls")).actions, []);
  const sr = SR({ announce: true }); run(sr, R("x.") + C("Writing the doc now.") + F("stop"));
  assert.equal(sr.events.some((e) => e.mode === "announce" && e.action === "steer"), true);
});
