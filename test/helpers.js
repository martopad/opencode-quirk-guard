import plugin from "../quirk-guard.js";
export const I = plugin._internals;
export const ZW = I.ZW;

export function chunk(delta, finish = null) {
  return "data: " + JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";
}
export const R = (s) => chunk({ reasoning_content: s });
export const C = (s) => chunk({ content: s });
export const F = (f) => chunk({}, f);
export const DONE = "data: [DONE]\n\n";

/** Feed text into a StreamRepair in pieces of `size` characters; returns {text, actions}. */
export function run(sr, input, size = 0) {
  const items = [];
  if (!size) items.push(...sr.push(input));
  else for (let i = 0; i < input.length; i += size) items.push(...sr.push(input.slice(i, i + size)));
  items.push(...sr.end());
  return { text: items.filter((x) => typeof x === "string").join(""), actions: items.filter((x) => typeof x !== "string"), items };
}

/** Parse SSE text into what a client sees. */
export function parse(text) {
  const o = { reasoning: "", content: "", calls: [], finish: null, done: false, order: [] };
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const d = line.slice(5).trim();
    if (d === "[DONE]") { o.done = true; continue; }
    const j = JSON.parse(d);
    const ch = j.choices?.[0];
    if (!ch) continue;
    const dl = ch.delta ?? {};
    if (dl.reasoning_content) { o.reasoning += dl.reasoning_content; o.order.push("r"); }
    if (dl.content) { o.content += dl.content; o.order.push("c"); }
    if (dl.tool_calls) for (const t of dl.tool_calls) {
      const k = t.index ?? 0;
      o.calls[k] = o.calls[k] ?? { id: null, name: null, args: "" };
      if (t.id) o.calls[k].id = t.id;
      if (t.function?.name) o.calls[k].name = t.function.name;
      if (t.function?.arguments) o.calls[k].args += t.function.arguments;
    }
    if (ch.finish_reason) o.finish = ch.finish_reason;
  }
  o.calls = o.calls.filter(Boolean);
  return o;
}
