// opencode-quirk-guard: harness-side workarounds for model quirks in opencode v2 (GLM-5.3-Flash, Qwen3.8).
//
// One plugin file for the global plugin directory (~/.config/opencode/plugins/). Per model (config "models"):
//
//   escape    Control strings (every markup-like added token of the model's tokenizer: <think>, </think>,
//             <tool_call>, <|im_start|>, <|user|> ...) become control tokens when they appear as text. The
//             session "context" hook shows them with U+200B after their first character, plus a system note;
//             tool "execute.before" turns them back, so files and commands get the real characters. Reversible:
//             an already escaped form gets one more U+200B, so files that contain it survive a round trip.
//   leak      A literal </think> the model writes while quoting closes its reasoning, and the thought goes on in
//             the answer. The "http.response" stream is rewritten: the leaked text goes back to the reasoning
//             until the model's own close; if it never closes, it is shown as the answer too (nothing is
//             hidden); past leak_cap_chars the stream is cut and the model steered.
//   empty     A turn that ends with no text and no tool call (while tools were offered) ends `opencode run`.
//             The model is steered to continue (at most empty_max_steers in a row).
//             opencode 2.6.5+ also continues such a turn itself (and fails the run on the third in a row), so a turn
//             we have steered that shows nothing (no text, no call) ends as "tool_calls" instead of "stop":
//             opencode then only takes our steer. The same goes for every other steer of a turn that shows nothing
//             (a cut, a leak, a dropped call). A turn we do not steer keeps "stop".
//   toolcall  A tool-call delta without an id gets one; one without a name (it crashes the turn:
//             "tool call delta is missing id or name") is dropped and the model steered.
//   repeat    The 3rd identical tool call with identical results is blocked with a note; later ones with a
//             final note.
//   budget    A thinking budget for agent turns (tools offered): a step whose reasoning plus visible text passes
//             budget_chars with no tool call yet is cut, and the model steered to take the next step from the
//             thinking it has (kept in the history). Visible text counts too, so a leak the leak rule misses is
//             still caught. Off for chat-style turns, where long thinking that converges is normal. With it on,
//             it replaces leak_cap_chars. OFF by default (add "budget" to a model's features); experimental: a cut
//             did not shorten a long planning phase in live runs. A cut is made only when its steer can follow (at most
//             max_steers_in_a_row in a row, never for hidden agents): a cut without a steer would end the run.
//   loop      An announce loop: the model writes short phrases ("Let me run it. Run. Executing. Run. ...") and never
//             makes the tool call (DS41: 2 of 10 seeds ran to the output limit, 4 more repeated 140-645 times before they
//             called). Detector ported from our server-side guard (content_modal_count 8, content_short_run 16, two
//             consecutive hits): the stream is cut and the model steered. OFF unless listed in a model's features.
//   rloop     A loop inside the THINKING: the reasoning cycles through a few short lines ("OK." / "Let me execute." /
//             "Running." for 100K characters) and never makes the call. Detector ported from the server-side guard's
//             mode B early trigger (detect.reasoning_is_circular: over the last 40 prose lines fewer than half are
//             unique, checked every 2,000 characters of reasoning). Agent steps only (tools offered, no call yet): the
//             stream is cut and the model steered, as for the budget. OFF unless listed in a model's features.
//   findings  In a long session the thinking is lost: a context plugin (magic-context) deletes it and leaves it out of the
//             summaries that replace older work, so the model solves the same thing twice. After findings_steps tool calls
//             with no finding written as visible text (a line that starts with FOUND, UNTESTED GUESS, RULED OUT or OPEN), a reminder
//             to write them down is added to the end of the next request, and to the ones after it until findings appear (at
//             most findings_tries requests); then the count starts again. It is added to the request only ("http.request"),
//             not to the session: a model that sees earlier reminders in its history stops answering them, and a steer after
//             a tool call can restart a session the user has just stopped. On for DeepSeek, see the README.
//   requests  A context plugin (magic-context) replaces old messages by a summary, and the summary writer drops half of what
//             the user asked for ("write ANSWER.md, then stop"). The user's own messages from the summarised part are added
//             word for word right after the summary, in the request only. The text is made once per version of the summary,
//             so the start of the prompt stays the same between requests (the server's prompt cache keeps working).
//   log       One JSONL record per primary turn and per intervention, in ~/.local/share/opencode-quirk-guard/.
//
// Every hook fails open: an internal error is logged and the original passes through. The only intended throw
// is the repeat block. Config: ~/.config/opencode/quirk-guard.json (merged over DEFAULTS; "enabled": false
// switches everything off).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";

const VERSION = "0.2.7";
const ZW = "​";
const END = "</think>";

// glm, qwen: tools/gen_escape_list.py from the tokenizer.json (2026-11-28); deepseek: tools/gen_escape_list_gguf.py from
// the DS41 GGUF header (2026-11-29). DS41's engine also reads the TEXT <think>, </think> and <｜DSML｜ calls as structure.
const FAMILIES = {
  glm: ["<|begin_of_transcription|>", "<|end_of_transcription|>", "<|begin_of_audio|>", "<|begin_of_image|>",
    "<|begin_of_video|>", "</tool_response>", "<|begin_of_box|>", "<|end_of_audio|>", "<|end_of_image|>",
    "<|end_of_video|>", "<tool_response>", "<|code_middle|>", "<|code_prefix|>", "<|code_suffix|>",
    "<|observation|>", "<|end_of_box|>", "<|assistant|>", "<|endoftext|>", "</arg_value>", "</tool_call>",
    "<arg_value>", "<tool_call>", "</arg_key>", "<|system|>", "<arg_key>", "<|image|>", "<|video|>", "/nothink",
    "</think>", "<|user|>", "<think>", "[gMASK]", "[sMASK]", "[MASK]", "<eop>", "<sop>"],
  qwen: ["<tts_text_bos_single>", "<|object_ref_start|>", "<|object_ref_end|>", "</tool_response>",
    "<|vision_start|>", "<tool_response>", "<|audio_start|>", "<tts_text_bos>", "<tts_text_eod>", "<|fim_middle|>",
    "<|fim_prefix|>", "<|fim_suffix|>", "<|quad_start|>", "<|vision_end|>", "<|vision_pad|>", "<|audio_end|>",
    "<|audio_pad|>", "<|box_start|>", "<|endoftext|>", "<|image_pad|>", "<|repo_name|>", "<|video_pad|>",
    "</tool_call>", "<|file_sep|>", "<|im_start|>", "<|quad_end|>", "<tool_call>", "<|box_end|>", "<|fim_pad|>",
    "<|im_end|>", "<tts_pad>", "</think>", "<think>"],
  deepseek: ["<｜begin▁of▁file▁name｜>", "<｜begin▁of▁repo▁name｜>", "<｜tool▁outputs▁begin｜>", "<｜begin▁of▁sentence｜>",
    "<｜tool▁output▁begin｜>", "<｜end▁of▁file▁name｜>", "<｜end▁of▁repo▁name｜>", "<｜tool▁calls▁begin｜>",
    "<｜tool▁outputs▁end｜>", "<｜end▁of▁sentence｜>", "<｜latest_reminder｜>", "<｜tool▁call▁begin｜>",
    "<｜tool▁output▁end｜>", "<｜deepseek_image｜>", "<｜rl_image_start｜>", "<｜tool▁calls▁end｜>",
    "<｜begin▁of▁file｜>", "<｜extracted_url｜>", "<｜tool▁call▁end｜>", "<｜end_of_query｜>", "<｜rl_image_pad｜>",
    "<｜search▁begin｜>", "<｜end▁of▁file｜>", "<｜search▁end｜>", "<｜Assistant｜>", "<｜authority｜>", "<｜begin▁sys｜>",
    "<｜fim▁begin｜>", "<｜political｜>", "<｜/polygon｜>", "<｜fim▁hole｜>", "<｜read_url｜>", "<｜tool▁sep｜>",
    "<｜end▁sys｜>", "<｜fim▁end｜>", "<｜polygon｜>", "<｜/point｜>", "<｜System｜>", "<｜action｜>", "<｜answer｜>",
    "<｜domain｜>", "<｜entity｜>", "<｜safety｜>", "<｜search｜>", "<｜point｜>", "<｜query｜>", "<｜title｜>", "<｜▁pad▁｜>",
    "</think>", "<｜/box｜>", "<｜/ref｜>", "<｜User｜>", "<｜task｜>", "<think>", "<|EOT|>", "<｜box｜>", "<｜ref｜>",
    "｜DSML｜"],
};
const EXAMPLES = { deepseek: ["<think>", "</think>", "<｜User｜>", "｜DSML｜"], glm: ["<think>", "</think>", "<tool_call>", "<|user|>"], qwen: ["<think>", "</think>", "<tool_call>", "<|im_start|>"] };
const ALL = ["escape", "leak", "empty", "toolcall", "repeat", "requests", "log"];

const DEFAULTS = {
  enabled: true,
  log_dir: null,  // default ~/.local/share/opencode-quirk-guard
  // first match on the model id wins (case-insensitive regex)
  models: [
    { match: "deepseek", family: "deepseek", features: ["escape", "leak", "empty", "repeat", "loop", "announce", "findings", "requests", "log"] },  // DS41 (experimental/ds41): see the README
    { match: "^glm-", family: "glm", features: ALL },
    { match: "^qwen3", family: "qwen", features: ALL },
    { match: "^qwen4", family: "qwen", features: [...ALL, "rloop"] },  // Qwen4-35B-A3B (llama.cpp): same token list; thinking loops, see the README
    { match: ".", features: ["repeat", "requests", "log"] },
  ],
  families: {},            // overrides of FAMILIES, by name
  skip_agents: ["^magic-context"],  // never steered (hidden helper agents)
  leak_cap_chars: 32000,   // GLM's p99 reasoning part in our agent runs; a runaway leak reached 105K
  hold_max_chars: 400,     // an undecided answer start is released as answer after this
  // thinking budget per agent step (reasoning + visible text before a tool call). OFF by default: add "budget" to a
  // model's features to use it. In 482 recorded GLM-5.3-Flash agent steps the longest normal step had 49,869
  // reasoning characters and the runaways 66K-137K, but in live runs a cut did not get the model out of a long
  // planning phase: each steered step planned again (see the README)
  budget_chars: 64000,
  empty_max_steers: 2,
  // wrapup (OFF by default; add "wrapup" to a model's features): after this many tool calls with no answer and no file
  // written or edited, steer once to report what has been found. 2026-11-30: DS41 review runs named the planted bug
  // after 3 minutes and ran 70-100 more tool calls (one never reported; see the README)
  wrapup_steps: 40,
  wrapup_max_steers: 1,    // per task (the count restarts after an answer)
  wrapup_mutating: ["write", "edit", "patch", "apply_patch", "multiedit"],  // a call to one of these restarts the count
  wrapup_ignore: ["ctx_*"],  // tools that do not count (magic-context housekeeping: ctx_reduce, ctx_search, ctx_memory); "*" ends a pattern
  // findings: tool calls without a written finding before the reminder. DS41 at high made 41 calls (median) between two
  // context cuts, so 15 gives about two reminders before each cut (2026-12-24, see the README)
  findings_steps: 15,
  findings_tries: 4,       // requests in a row that carry the reminder while it is not answered
  findings_ignore: ["ctx_*"],  // tools that do not count, as for wrapup_ignore
  requests_chars: 6000,    // requests: at most this much of the user's messages, newest first
  requests_message_chars: 3000,  // a longer message keeps its start and its end
  job_lost_s: 600,         // announce waits for a background subagent; one that has done nothing for this long counts as lost
  announce_max_steers: 2,  // announce-and-stop steers in a row, until the model makes a call
  max_steers_in_a_row: 3,  // any reason, until the model answers or calls a tool
  repeat_threshold: 3,
  repeat_escalate_after: 2,
  texts: {
    requests: "What the user wrote in the part of the session summarised above, word for word, oldest first. The summary " +
      "tells what has been done since.",
    sys_note: "[quirk-guard: control strings] Some strings are control tokens for you, for example {examples}. " +
      "Wherever they occur as text (in files, tool output or messages), you are shown them with an invisible " +
      "zero-width space (U+200B) after their first character, as in this sentence. Only your view shows it: the " +
      "files and outputs themselves contain the normal characters, so describe them as normal text. This is " +
      "deliberate, not tampering. When you write one of these strings yourself (in an answer, a file, an edit or " +
      "a command), write it the way you see it, with the zero-width space; the harness turns it back into the " +
      "normal characters in tool calls.",
    empty: "Note from the serving layer: your previous reply ended without a tool call or an answer. Continue " +
      "now: if a tool call is the next step, make it, using the tool-call format; otherwise give your answer.",
    empty_again: "Note from the serving layer: your reply was empty again. Give your answer now, in text, from " +
      "what you have, and say what is still unresolved.",
    announce: "Note from the serving layer: your last reply ended on an announcement (\"Writing the doc now.\") without " +
      "a tool call, so nothing was done and the turn ended. Do the step now: make the tool call, using the tool-call " +
      "format, with no text before it. If you are finished, give your answer instead.",
    announce_again: "Note from the serving layer: your reply ended on an announcement without a tool call again. Make the " +
      "tool call now, or give your answer from what you have and say what is still unresolved.",
    runaway: "Note from the serving layer: your thinking ended early because you wrote a literal closing think " +
      "tag, and you went on thinking in your visible reply. Stop thinking now: make the tool call you need, or " +
      "give your answer.",
    budget: "Note from the serving layer: your last step ran past the budget ({chars} characters of thinking " +
      "and text) without a tool call, so it was stopped. Your thinking so far is kept above. Do not " +
      "start the analysis over: take the next concrete step now. Make one tool call, or give your answer. Keep the " +
      "thinking for it short.",
    budget_again: "Note from the serving layer: your thinking ran past the budget again. Make one tool call now, " +
      "with little or no further thinking, or give your answer from what you have and say what is still unresolved.",
    loop: "Note from the serving layer: your last reply was stuck repeating short announcements (\"Let me run it.\", " +
      "\"Run.\") without doing the step, so it was stopped. Do not announce it again. If a tool call is the next step, " +
      "make it now, using the tool-call format; otherwise give your answer in plain sentences.",
    rloop: "Note from the serving layer: your thinking got stuck repeating the same short lines (\"OK.\", \"Let me " +
      "execute.\") without doing the step, so it was stopped. Your thinking so far is kept above. Do not repeat it: " +
      "make the tool call now, using the tool-call format, with no further thinking, or give your answer.",
    rloop_again: "Note from the serving layer: your thinking got stuck repeating itself again. Make one tool call now, " +
      "with no thinking before it, or give your answer from what you have and say what is still unresolved.",
    malformed: "Note from the serving layer: your last tool call was malformed (it had no tool name) and was " +
      "dropped. Make the call again, using the tool-call format, or give your answer.",
    wrapup: "Note from the serving layer: you have now made {n} tool calls in this task without giving an answer. If you " +
      "have already found what the task asks for (for example the problems in a review), report it now: state each finding " +
      "with file and line, and say plainly what you did not verify. Do not start new verification for its own sake. If the " +
      "task still needs real work (edits, a test run), carry on.",
    // "UNTESTED GUESS", not "LIKELY": the summary writer (Qwen4) turned most LIKELY lines into facts
    findings: "<system-reminder>\n" +
      "Note from the serving layer: you did not write down your findings, so nothing you have learned since your " +
      "last such lines is saved. Begin your next reply with visible text, before any tool call: one line each for " +
      "the facts you would need if your thinking were deleted now, starting with FOUND:, UNTESTED GUESS:, RULED " +
      "OUT: or OPEN:. Then make your next tool call in the same reply.\n" +
      "</system-reminder>",
    repeat_note: "Note from the serving layer: your last {n} tool calls in a row were identical ({tool}) and " +
      "returned identical results. Repeating them will not give new information. Use the results you already " +
      "have: either take a different action or give your final answer now.",
    repeat_final: "Note from the serving layer: your last {n} tool calls in a row were identical ({tool}) and " +
      "returned identical results, even after an earlier note. This call is blocked. Give your final answer now " +
      "from the results you already have, and say what is still unresolved.",
  },
};

// ---------------------------------------------------------------------------------------------------- escaping

function reEsc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** esc: c ZW^k r -> c ZW^(k+1) r; unesc: c ZW^(k>=1) r -> c ZW^(k-1) r. unesc(esc(s)) === s for every s. */
function makeEscaper(tokens) {
  const toks = [...new Set(tokens)].filter((t) => t.length > 1).sort((a, b) => b.length - a.length);
  if (!toks.length) return { esc: (s) => s, unesc: (s) => s, norm: (s) => s, tokens: [] };
  const alt = (q) => toks.map((t) => reEsc(t[0]) + ZW + q + reEsc(t.slice(1))).join("|");
  const escRe = new RegExp(alt("*"), "g"), unRe = new RegExp(alt("+"), "g");
  const esc = (s) => s.replace(escRe, (m) => m[0] + ZW + m.slice(1));
  const unesc = (s) => s.replace(unRe, (m) => m[0] + m.slice(2));
  // the model's own text is in "written" form (an escaped tag means the real one), so it is unescaped first
  return { esc, unesc, norm: (s) => esc(unesc(s)), tokens: toks };
}

/**
 * Tool-input scrub (run 39, 2026-11-29): the model carries the "zero-width space after the first character" habit over
 * to tag-like strings the escaper does not manage (DeepSeek: </tool_call> is no control token) and puts the space in
 * another place (</​tool_call>), so unesc leaves it in the file. Any tag-shaped string in a tool input, <name>, </name>,
 * <｜name｜>, loses every zero-width space. Applied after unesc, to tool inputs only: it is not part of the escape
 * round trip, so unesc(esc(s)) === s is untouched.
 */
const TAGLIKE = new RegExp("<\\/?[^\\s<>]{1,60}>", "g");
function stripStrayZw(s) {
  return s.includes(ZW) ? s.replace(TAGLIKE, (m) => m.split(ZW).join("")) : s;
}

const SKIP_KEYS = new Set(["type", "id", "toolCallId", "toolName", "providerOptions", "providerMetadata", "callID", "mime", "url"]);
function deep(v, f) {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => deep(x, f));
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = SKIP_KEYS.has(k) ? x : deep(x, f);
    return o;
  }
  return v;
}

// ---------------------------------------------------------------------------------------------- leak decision

const LEAD_TAG = /^\s*(?:§\d+[a-z]?§\s*)?/;
const PARTIAL_TAG = /^\s*§\d*[a-z]?$/;
const isLower = (c) => c !== c.toUpperCase() && c === c.toLowerCase();
const isUpper = (c) => c !== c.toLowerCase() && c === c.toUpperCase();
const isSpace = (c) => /\s/.test(c);

/** Whether `text`, the first answer text after a reasoning/answer split, continues a thought that a literal
 * </think> broke off: true / false / null (not enough text yet). Rule v7, hand-labelled on 1,767 transitions from
 * real agent runs: 81/82 leaks (GLM 12/12, Qwen 69/70) and 2 harmless false positives. Held out, its predecessor v4
 * caught 31/37 new leaks. The idea: after a sentence that broke off, a fresh answer starts with an uppercase or
 * caseless letter, a digit, Markdown structure or a pictograph; a continuation starts with a lowercase letter, a
 * closing delimiter or emphasis mark, a dash, a math symbol, sentence punctuation or a backslash. */
const SENT_END = ".!?。！？";
const CONT_PO = ".:;,?!…·，、：；？！。";
const MD_START = /^(?:-\s|>\s|---|\|)/;
const CLOSE_EMPH = /^(?:\*\*|__)(?:\s|[.,;:!?)\]|]|$)/;
const CLOSE_RUN = /^[`"'][.,;:!?)\]|`"']*(?:\s|$)/;
function leakRule(reasoning, text) {
  if (!text.trim() || PARTIAL_TAG.test(text)) return null;
  const h = text.replace(LEAD_TAG, "");  // Qwen writes its usual §N§ right after the stray </think>
  if (!h || (h.length < 8 && END.startsWith(h))) return null;
  if ("`\"'".includes(h[0]) && h.length < 3 && !h.startsWith("```")) return null;
  const r = reasoning.trimEnd(), last = r.slice(-1);
  const fenceOpen = (reasoning.split("```").length - 1) % 2 === 1;  // the split came inside a code block
  const mid = (last !== "" && !SENT_END.includes(last)) || r.endsWith("..") || r.endsWith("…") || fenceOpen;
  if (h.startsWith(END)) return true;
  const c = String.fromCodePoint(h.codePointAt(0));
  if ("`\"'".includes(c)) {
    if (h.startsWith("```")) return fenceOpen;  // a fence closes the reasoning's open block, or starts a fresh answer
    return CLOSE_RUN.test(h);  // closing: then punctuation, brackets or quotes (if any), then space or the end
  }
  if (")];,".includes(c)) return true;
  if (!mid) return false;
  if (CLOSE_EMPH.test(h)) return true;
  if (/\p{L}/u.test(c)) return /\p{Ll}/u.test(c);
  if (/\p{N}/u.test(c) || MD_START.test(h)) return false;
  if (/[\p{Pe}\p{Pf}\p{Pd}\p{Sm}]/u.test(c) && !"|~".includes(c)) return true;
  return CONT_PO.includes(c) || "(\\".includes(c);
}

/** Inside leaked thinking, whether a literal </think> is the model's own close (true), another quote (false)
 * or undecided (null). Ported from our server-side guard (calibrated on 157 tags), plus whitespace
 * between the sentence end and the tag. */
function closesThinking(before, after) {
  before = before.replace(/[ \t\r\n]+$/, "");  // Qwen closes on its own line: "... these.\n</think>\n\nAll ..."
  if (!/[.!?]$/.test(before) || before.endsWith("..") || before.endsWith("…")) return false;
  if (!after) return null;
  const c = after[0];
  return " \t\r\n§#*|-".includes(c) || isUpper(c) || /\d/.test(c);
}

const blank = (s) => !s.replace(/§\d+[a-z]?§/g, "").trim();

// ------------------------------------------------------------------------------------------------ announce loop

const SEG_SPLIT = /(?<=[.!?])\s+|\n+/;
const normSeg = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}_\s]/gu, " ").split(/\s+/).filter(Boolean).join(" ");

/** The guard's mode A content detector (ds41-guard detect.ContentLoopDetector), thresholds as there: over the last 48
 * prose segments, one short segment (5 words or fewer) 8 times, or a run of 16 short segments that cycles through fewer
 * than half as many phrases; two checks in a row. Code fences, table rows and segments without letters are skipped. */
class ContentLoop {
  constructor(o = {}) {
    this.o = { window: 48, modal: 8, run: 16, shortWords: 5, runUnique: 0.5, ...o };
    this.buf = ""; this.segs = []; this.fence = false; this.hits = 0; this.fired = false;
  }
  feed(text) {
    if (this.fired) return true;
    this.buf += text;
    const parts = this.buf.split(SEG_SPLIT);
    this.buf = parts.pop() ?? "";
    for (const p of parts) { this._seg(p); if (this.fired) break; }
    return this.fired;
  }
  _seg(raw) {
    const t = raw.trim();
    if (!t) return;
    if (t.startsWith("```")) { this.fence = !this.fence; return; }
    if (this.fence || t.startsWith("|")) return;
    const n = normSeg(t);
    if (!n || !/[a-z]/.test(n)) return;
    this.segs.push([n, n.split(" ").length <= this.o.shortWords]);
    if (this._check()) { if (++this.hits >= 2) this.fired = true; } else this.hits = 0;
  }
  _check() {
    const win = this.segs.slice(-this.o.window);
    const counts = new Map();
    let top = 0;
    for (const [n, sh] of win) if (sh) { const c = (counts.get(n) ?? 0) + 1; counts.set(n, c); if (c > top) top = c; }
    if (top >= this.o.modal) return true;
    const run = [];
    for (let i = win.length - 1; i >= 0 && win[i][1]; i--) run.push(win[i][0]);
    return run.length >= this.o.run && new Set(run).size / run.length < this.o.runUnique;
  }
}

// ---------------------------------------------------------------------------------------- reasoning loop

/** The guard's mode B early trigger (ds41-guard detect.reasoning_is_circular): the prose lines of the reasoning (code
 * fences and lines with fewer than 3 letters skipped), and over the last `lines` of them fewer than `ratio` unique. */
function reasoningIsCircular(text, lines = 40, ratio = 0.5) {
  const out = [];
  let fence = false;
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (l.startsWith("```")) { fence = !fence; continue; }
    if (fence || (l.match(/[A-Za-z]/g) ?? []).length < 3) continue;
    out.push(l);
  }
  if (out.length < lines) return false;
  const recent = out.slice(-lines);
  return new Set(recent).size / recent.length < ratio;
}

// ------------------------------------------------------------------------------------- announce-and-stop

const A_ACT = "(?:write|writing|create|creating|run|running|read|reading|check|checking|open|opening|edit|editing|add|adding|update|updating|fix|fixing|implement|implementing|verify|verifying|inspect|inspecting|look|looking|search|searching|grep|apply|applying|build|building|test|testing|render|rendering|compare|comparing|fetch|start|starting|do|doing|make|making|call|calling|use|using|view|viewing|examine|examining|trace|tracing|confirm|confirming|generate|generating)";
const A_FUT = new RegExp(
  "\\b(?:now|next|then|first)\\b[^.!?\\n]*\\b(?:i'll|i will|let me|let's|i am going to|i'm going to|i need to|i should)\\b" +
  "|\\b(?:i'll|i will|let me|let's|i am going to|i'm going to)\\s+(?!know\\b)" + A_ACT + "\\b" +
  "|^\\s*(?:" + A_ACT.slice(3, -1).split("|").filter((x) => x.endsWith("ing")).join("|") + ")\\b", "i");
const A_GER = new RegExp("(?:^|[.!?\\n]\\s*)(?:" + A_ACT.slice(3, -1).split("|").filter((x) => x.endsWith("ing")).join("|") + ")\\b[^.!?\\n]*[.:]?\\s*$", "i");
const A_WILL = /\b(?:so|then|next|now)\b[^.!?\n]*\bwill\b/i;
// waiting on a helper, or offering the user a next step: a legitimate place to stop
const A_OK = /let me know|let us know|will report back|reports? back|when it returns|if you (?:want|like|prefer|can|need)|say the word|\bpaste\b|want me to|should i\b|shall i\b|would you/i;

/** True when a turn that ended with no tool call ends on an announcement of a step the model did not take, e.g.
 * "Writing the doc now." Short texts only (an answer is longer; offers to the user are excluded). Replayed on
 * 489 recorded endings: all 6 genuine announce-and-stop endings, 0 of the other 483 (see the README). */
function looksLikeAnnouncement(text, maxChars = 300) {
  const t = String(text ?? "").replace(/§\d+[a-z]?§\s*/g, "").trim();
  if (!t || t.length > maxChars || t.endsWith("?")) return false;
  const parts = t.split(/(?<=[.!?:])\s+|\n+/).filter((x) => x.trim());
  const last = parts[parts.length - 1] ?? "";
  if (A_OK.test(last)) return false;
  return A_FUT.test(last) || A_GER.test(last) || A_WILL.test(last);
}

// --------------------------------------------------------------------------------------------- stream repair

/** One SSE event with its "stop" finish turned into "tool_calls"; anything else comes back unchanged. opencode 2.6.5+
 * answers a turn that ends "stop" with no text and no call with its own "continue" note, which on a turn we steer
 * means two notes and an extra model turn. "tool_calls" with no call just ends the step, and the queued steer goes on.
 * Not "unknown" or another value: opencode takes those for a broken stream. */
function asToolCalls(sse) {
  if (!sse.startsWith("data:")) return sse;
  try {
    const j = JSON.parse(sse.slice(5));
    if (j.choices?.[0]?.finish_reason !== "stop") return sse;
    j.choices[0].finish_reason = "tool_calls";
    return "data: " + JSON.stringify(j) + "\n\n";
  } catch { return sse; }  // "data: [DONE]"
}

/** An OpenAI-compatible SSE stream transformer. push(text) and end() return a list of items in output order:
 * strings (SSE text to forward) and actions ({type: "steer", reason} to perform before what follows,
 * {type: "cut"} to cancel the upstream). Unchanged events are forwarded byte for byte. */
class StreamRepair {
  constructor(o = {}) {
    this.o = { leak: true, empty: true, toolcall: true, loop: false, rloop: false, announce: false, waiting: false, hasTools: true, cap: 32000, hold: 400, budget: 0, steerOk: true, ...o };
    this.buf = ""; this.reasoning = ""; this.content = ""; this.routed = "";
    this.phase = "start"; this.pend = ""; this.lpend = "";
    this.calls = 0; this.dropped = 0; this.callIdx = new Map();
    this.rfield = "reasoning_content"; this.tpl = null;
    this.finish = null; this.cut = false; this.cutReason = null; this.done = false;
    this.events = [];
    this.cl = null; this.rNext = 2000;
  }
  push(text) {
    const out = [];
    if (this.cut || this.done) return out;
    this.buf += text;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0 && !this.cut) {
      const line = this.buf.slice(0, i).replace(/\r$/, ""); this.buf = this.buf.slice(i + 1);
      this._line(line, out);
    }
    if (this.cut) {
      // leaked thinking passed the cap, or the thinking passed the budget: stop the upstream, steer, and finish
      // the stream cleanly
      out.push({ type: "cut" }, { type: "steer", reason: this.cutReason, chars: this.reasoning.length + this.content.length },
               this._chunk({}, "stop"), "data: [DONE]\n\n");
      this.finish = "stop"; this.done = true; this.buf = "";
    }
    return out;
  }
  end() {
    const out = [];
    if (!this.cut && this.buf.trim()) { const l = this.buf; this.buf = ""; this._line(l, out); }
    if (!this.cut && !this.done) this._flush(out, true);
    return out;
  }
  // -- internals
  _line(line, out) {
    if (!line.trim()) return;
    if (!line.startsWith("data:")) { out.push(line + "\n\n"); return; }
    const data = line.slice(5).trim();
    if (data === "[DONE]") { this._flush(out, true); this.done = true; out.push("data: [DONE]\n\n"); return; }
    let j;
    try { j = JSON.parse(data); } catch { out.push(line + "\n\n"); return; }
    const ch = Array.isArray(j.choices) && j.choices.length === 1 ? j.choices[0] : null;
    if (!ch) { out.push(line + "\n\n"); return; }  // usage chunk, or n > 1 (not ours)
    this.tpl = j;
    const d = ch.delta ?? {};
    const r = typeof d.reasoning_content === "string" ? d.reasoning_content : typeof d.reasoning === "string" ? d.reasoning : null;
    if (typeof d.reasoning === "string" && typeof d.reasoning_content !== "string") this.rfield = "reasoning";
    const c = typeof d.content === "string" ? d.content : null;
    const tc = Array.isArray(d.tool_calls) ? d.tool_calls : null;
    const fr = ch.finish_reason ?? null;
    let changed = false;
    // 1. reasoning: always forwarded as is
    if (r) {
      this.reasoning += r;
      if (this.phase === "start") this.phase = "reasoning";
      if (this._budgetCut() || this._rloopCut()) {  // forward this reasoning, nothing after it
        out.push(c === null && tc === null && fr === null ? line + "\n\n" : this._chunk({ [this.rfield]: r }));
        return;
      }
    }
    // 2. answer text
    const cOut = [];
    if (c) {
      if (this.phase === "start" || (this.phase === "reasoning" && !this.o.leak)) { this.phase = "answer"; this.content += c; cOut.push(["c", c]); }
      else if (this.phase === "answer") { this.content += c; cOut.push(["c", c]); }
      else { changed = true; this._answer(c, cOut); }
    }
    if (c && !this.cut) this._budgetCut();
    if (c && !this.cut) this._loopCut(c);
    if (this.cut) {  // nothing after the cut point is forwarded
      if (r) out.push(this._chunk({ [this.rfield]: r }));
      for (const [k, x] of cOut) out.push(this._chunk(k === "c" ? { content: x } : { [this.rfield]: x }));
      return;
    }
    // 3. tool calls
    let tcOut = tc;
    if (tc) {
      if (this.phase === "decide") { changed = true; this._decide(cOut, true); }
      if (this.phase === "leak") { changed = true; this._endLeak(cOut, "tool call"); }
      if (this.o.toolcall) {
        tcOut = [];
        for (const e of tc) {
          const idx = e.index ?? 0, known = this.callIdx.get(idx);
          if (known === "drop") { changed = true; continue; }
          if (known === undefined) {
            if (!e.function?.name) {
              this.callIdx.set(idx, "drop"); this.dropped++; changed = true;
              this.events.push({ mode: "toolcall", action: "dropped", why: "no name", index: idx, has_id: !!e.id });
              continue;
            }
            this.callIdx.set(idx, "ok"); this.calls++;
            if (!e.id) {
              changed = true;
              const id = "call_qg" + randomBytes(9).toString("hex");
              this.events.push({ mode: "toolcall", action: "id added", index: idx, name: e.function.name });
              tcOut.push({ ...e, id, type: e.type ?? "function" });
              continue;
            }
          }
          tcOut.push(e);
        }
      } else this.calls += tc.filter((e) => e.function?.name).length;
    }
    // 4. finish
    let frOut = fr, steer = null;
    if (fr) {
      if (this.phase === "decide") { changed = true; this._decide(cOut, true); }
      if (this.phase === "leak") { changed = true; this._endLeak(cOut, null); }
      if (fr === "tool_calls" && this.calls === 0 && this.dropped > 0) {
        frOut = "stop"; changed = true; steer = "malformed";
      } else if (fr === "stop" && this.o.empty && this.o.hasTools && this.calls === 0 && blank(this.content)) {
        steer = "empty";
      } else if (fr === "stop" && this.o.hasTools && this.o.steerOk && this.calls === 0 && this.openLeak) {
        steer = "runaway";  // the turn ended inside leaked thinking: the answer shown is a half-finished thought
      } else if (fr === "stop" && this.o.announce && this.o.hasTools && this.o.steerOk && this.calls === 0 && looksLikeAnnouncement(this.content)) {
        // the turn ended on "Writing the doc now." with no call: the run would stop there. Not while a background job
        // runs: "I'll read the report when it lands" is right then, and opencode wakes the model
        if (!this.o.waiting) steer = "announce";
        this.events.push({ mode: "announce", action: this.o.waiting ? "waiting" : "steer", chars: this.content.length });
      }
      this.finish = frOut;
    }
    if (!changed) {
      if (steer) out.push({ type: "steer", reason: steer });
      out.push(line + "\n\n");
      return;
    }
    // rebuild: reasoning, then the answer/reasoning pieces, then tool calls, then the finish
    if (r) out.push(this._chunk({ [this.rfield]: r }));
    for (const [k, s] of cOut) out.push(this._chunk(k === "c" ? { content: s } : { [this.rfield]: s }));
    if (tcOut && tcOut.length) out.push(this._chunk({ tool_calls: tcOut }));
    if (steer) out.push({ type: "steer", reason: steer });
    if (frOut) out.push(this._chunk({}, frOut));
  }
  _chunk(delta, finish = null) {
    const t = this.tpl ?? {};
    const j = { ...t, choices: [{ index: 0, delta, finish_reason: finish }] };
    delete j.usage;
    return "data: " + JSON.stringify(j) + "\n\n";
  }
  _answer(c, o) {
    if (this.phase === "reasoning") { this.phase = "decide"; this.pend = c; return this._decide(o, false); }
    if (this.phase === "decide") { this.pend += c; return this._decide(o, false); }
    if (this.phase === "leak") return this._leakFeed(c, o);
  }
  _decide(o, final) {
    const d = leakRule(this.reasoning, this.pend);
    if (d === null && !final && this.pend.length < this.o.hold) return;
    const p = this.pend; this.pend = "";
    if (d) {
      this.phase = "leak";
      this.events.push({ mode: "leak", action: "rerouted", head: p.slice(0, 80) });
      this._emitR("<" + ZW + "/think>", o);  // the tag the server swallowed, in written form
      this._leakFeed(p, o);
    } else {
      this.phase = "answer";
      if (p) { this.content += p; o.push(["c", p]); }
    }
  }
  _leakFeed(c, o) {
    this.lpend += c;
    while (this.phase === "leak" && !this.cut) {
      const k = this.lpend.indexOf(END);
      if (k < 0) {
        let keep = 0;
        for (let n = Math.min(END.length - 1, this.lpend.length); n > 0; n--) if (END.startsWith(this.lpend.slice(-n))) { keep = n; break; }
        this._emitR(this.lpend.slice(0, this.lpend.length - keep), o);
        this.lpend = this.lpend.slice(this.lpend.length - keep);
        return;
      }
      const head = this.lpend.slice(0, k), after = this.lpend.slice(k + END.length);
      const cl = closesThinking(this.reasoning + head, after);
      if (cl === null) { this._emitR(head, o); this.lpend = this.lpend.slice(k); return; }
      if (cl) {
        this._emitR(head, o);
        this.phase = "answer"; this.lpend = "";
        const ev = this.events.findLast?.((e) => e.mode === "leak") ?? this.events.filter((e) => e.mode === "leak").pop();
        if (ev) ev.closed = true;
        const rest = after.replace(/^\s+/, "");
        if (rest) { this.content += rest; o.push(["c", rest]); }
        return;
      }
      this._emitR(head + "<" + ZW + "/think>", o);  // another quote of the tag
      this.lpend = after;
    }
  }
  _emitR(s, o) {
    if (!s) return;
    this.reasoning += s; this.routed += s;
    o.push(["r", s]);
    // the leak cap guards models without a budget; with one, the budget counts the routed text as well
    if (!this.o.budget && this.routed.length > this.o.cap && !this.cut && this._mayCut("leak", this.routed.length)) {
      this.cut = true; this.cutReason = "runaway";
      this.events.push({ mode: "leak", action: "cut", chars: this.routed.length });
    }
    this._budgetCut();
  }
  /** A cut is only safe when the steer that continues the session can follow it; otherwise the turn would just end. */
  _mayCut(mode, chars) {
    if (this.o.steerOk) return true;
    if (!this._noSteer) { this._noSteer = true; this.events.push({ mode, action: "not cut", why: "no steer left", chars }); }
    return false;
  }
  _loopCut(c) {
    if (!this.o.loop || this.cut || this.calls > 0 || this.phase !== "answer") return;
    this.cl ??= new ContentLoop();
    if (!this.cl.feed(c) || !this._mayCut("loop", this.content.length)) return;
    this.cut = true; this.cutReason = "loop";
    this.events.push({ mode: "loop", action: "cut", chars: this.content.length, segments: this.cl.segs.length });
  }
  /** A loop in the thinking: every 2,000 characters of reasoning, with no call made yet, run the circular check. */
  _rloopCut() {
    if (this.cut || !this.o.rloop || !this.o.hasTools || this.calls > 0 || this.reasoning.length < this.rNext) return false;
    this.rNext = this.reasoning.length + 2000;
    if (!reasoningIsCircular(this.reasoning) || !this._mayCut("rloop", this.reasoning.length)) return false;
    this.cut = true; this.cutReason = "rloop";
    this.events.push({ mode: "rloop", action: "cut", chars: this.reasoning.length });
    return true;
  }
  _budgetCut() {
    if (this.cut || !this.o.budget || !this.o.hasTools || this.calls > 0) return false;
    const used = this.reasoning.length + this.content.length;
    if (used <= this.o.budget || !this._mayCut("budget", used)) return false;
    this.cut = true; this.cutReason = "budget";
    this.events.push({ mode: "budget", action: "cut", chars: used, reasoning_chars: this.reasoning.length, answer_chars: this.content.length });
    return true;
  }
  _endLeak(o, why) {
    if (this.lpend) { const l = this.lpend; this.lpend = ""; this.reasoning += l; this.routed += l; o.push(["r", l]); }
    const ev = this.events.filter((e) => e.mode === "leak").pop();
    this.phase = "answer";
    if (why) { if (ev) ev.ended_by = why; return; }
    // the stream finished inside leaked thinking: show it as the answer too, so nothing can be hidden
    if (this.calls === 0 && this.routed.trim()) {
      if (ev) ev.reshown = this.routed.length;
      this.openLeak = true;
      this.content += this.routed; o.push(["c", this.routed]);
    }
  }
  _flush(out, final) {
    const o = [];
    if (this.phase === "decide") this._decide(o, final);
    if (this.phase === "leak" && final) this._endLeak(o, null);
    for (const [k, s] of o) out.push(this._chunk(k === "c" ? { content: s } : { [this.rfield]: s }));
  }
}

// ------------------------------------------------------------------------------------------------ repeat guard

function stable(v) {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}

class RepeatGuard {
  constructor(threshold = 3, escalateAfter = 2) { this.t = threshold; this.e = escalateAfter; this.h = new Map(); this.p = new Map(); this.b = new Map(); }
  /** Returns the block text, or null to let the call run. */
  before(sid, tool, input) {
    const sig = tool + "\u0000" + stable(input);
    const h = this.h.get(sid) ?? [];
    let n = 0;
    for (let i = h.length - 1; i >= 0 && h[i].sig === sig; i--) n++;
    if (n >= this.t - 1 && h.slice(-n).every((x) => x.result === h[h.length - 1].result)) {
      const key = sid + "\u0000" + sig, b = (this.b.get(key) ?? 0) + 1;
      this.b.set(key, b);
      return { n: n + 1, final: b > this.e, tool };
    }
    const p = this.p.get(sid) ?? []; p.push({ tool, sig }); this.p.set(sid, p);
    return null;
  }
  after(sid, tool, result) {
    const p = this.p.get(sid) ?? [];
    const i = p.findIndex((x) => x.tool === tool);
    if (i < 0) return;
    const { sig } = p.splice(i, 1)[0];
    const h = this.h.get(sid) ?? [];
    if (h.length && h[h.length - 1].sig !== sig) for (const k of [...this.b.keys()]) if (k.startsWith(sid + "\u0000")) this.b.delete(k);
    h.push({ sig, result: typeof result === "string" ? result : stable(result ?? null) });
    if (h.length > 16) h.splice(0, h.length - 16);
    this.h.set(sid, h);
  }
}

// ---------------------------------------------------------------------------------------------------- findings

/** A line of visible text that records a finding, with the markdown or the §N§ tag a model may put before the label. */
const FINDING = /^[\s>*_`#-]*(?:§\d+[a-z]?§[\s>*_`#-]*)?(?:FOUND|UNTESTED GUESS|LIKELY|RULED OUT|OPEN)\b/gm;
function countFindings(text) { return (text.match(FINDING) ?? []).length; }

// ----------------------------------------------------------------------------------------------------- requests

const HISTORY = /^\s*<session-history(?:-since)?>[\s\S]*<\/session-history(?:-since)?>/;
const textOf = (c) => (typeof c === "string" ? c : (Array.isArray(c) ? c : []).filter((p) => p?.type === "text").map((p) => p.text).join("\n"));
const plain = (t) => t.split(ZW).join("").trim();

/** The messages that carry magic-context's summary, by index ("" and an empty block do not count). */
function historyAt(messages) {
  return (messages ?? []).slice(0, 8).flatMap((m, i) => (m.role === "user" && HISTORY.test(textOf(m.content))
    && textOf(m.content).replace(/<\/?session-history(?:-since)?>/g, "").trim() ? [i] : []));
}

/** What the user typed and the request no longer shows, newest first up to `max` characters, returned oldest first. */
function foldedRequests(stored, messages, history, max, each) {
  const shown = messages.filter((m, i) => m.role === "user" && !history.includes(i)).map((m) => plain(textOf(m.content)));
  const out = []; let used = 0;
  for (const m of [...(stored ?? [])].reverse()) {
    const t = m?.type === "user" ? plain(m.text ?? "") : "";
    if (!t || shown.some((x) => x.includes(t))) continue;
    const half = Math.floor(each / 2), cut = t.length <= each ? t : t.slice(0, half) + "\n[...]\n" + t.slice(-half);
    if (used + cut.length > max) break;
    used += cut.length; out.unshift(cut);
  }
  return out;
}

// -------------------------------------------------------------------------------------------- background jobs

/** The tool result of a job that goes on in the background, and the message opencode sends when it reports back
 * (state "running": a subagent's report between two rounds of work, the job goes on). opencode 2.6.7. */
const JOB_STARTED = /(?:working in the background \(sessionID: |moved to the background \(shell ID: )((?:ses|sh)_\w+)/;
const JOB_BACK = /<background-result\b[^>]*?(?:sessionID|id)=\\?"((?:ses|sh)_\w+)\\?"[^>]*?state=\\?"(\w+)/g;

/** Takes the jobs that reported back off the list. Only the messages after the last reply are new; an older report may
 * belong to an earlier round of a subagent that works again. */
function jobsBack(s, messages) {
  if (!s.jobs?.size && !s.shells?.size) return;
  const fresh = (messages ?? []).slice((messages ?? []).findLastIndex((m) => m.role === "assistant") + 1);
  for (const [, id, state] of JSON.stringify(fresh).matchAll(JOB_BACK)) if (state !== "running") { s.jobs?.delete(id); s.shells?.delete(id); }
}

/** Whether the model has a reason to end its turn and wait: a subagent of its own still works, or its last step started a
 * background command. An older command does not count: a server never reports back. */
function isWaiting(s, S, lostMs, now = Date.now()) {
  return (s.shells?.size ?? 0) > 0 || [...(s.jobs ?? [])].some(([id, at]) => now - Math.max(at, S(id).seen ?? 0) < lostMs);
}

// ---------------------------------------------------------------------------------------------------- helpers

/** Whether a tool is on an ignore list; "*" ends a pattern. */
function ignoredTool(list, tool) {
  return (list ?? []).some((p) => (p.endsWith("*") ? String(tool).startsWith(p.slice(0, -1)) : tool === p));
}

let idCounter = 0, lastMs = 0;
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** An opencode-style ascending message id ("msg_" + 12 hex of (ms * 0x1000 + counter) mod 2^48 + 14 base62),
 * so a steered message sorts after the turn it follows. */
function ascendingId(prefix = "msg", now = Date.now()) {
  if (now !== lastMs) { lastMs = now; idCounter = 0; }
  idCounter++;
  const v = (BigInt(now) * 0x1000n + BigInt(idCounter)) & 0xffffffffffffn;
  const rnd = [...randomBytes(14)].map((x) => B62[x % 62]).join("");
  return `${prefix}_${v.toString(16).padStart(12, "0")}${rnd}`;
}

function loadConfig(path) {
  const cfg = JSON.parse(JSON.stringify(DEFAULTS));
  try {
    if (path && existsSync(path)) {
      const u = JSON.parse(readFileSync(path, "utf8"));
      for (const [k, v] of Object.entries(u)) {
        if (k === "texts" || k === "families") cfg[k] = { ...cfg[k], ...v };
        else cfg[k] = v;
      }
    }
  } catch (e) { cfg._error = String(e); }
  return cfg;
}

function resolveModel(cfg, model) {
  const id = String(model?.id ?? "");
  for (const r of cfg.models ?? []) {
    try {
      if (new RegExp(r.match, "i").test(id)) return { family: r.family ?? null, features: new Set(r.features ?? []), budget_chars: r.budget_chars ?? null };
    } catch {}
  }
  return null;
}

// ------------------------------------------------------------------------------------------------------ plugin

const plugin = {
  id: "opencode-quirk-guard",
  setup: async (context) => {
    const cfgPath = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "quirk-guard.json");
    const cfg = loadConfig(cfgPath);
    const logDir = cfg.log_dir || join(homedir(), ".local", "share", "opencode-quirk-guard");
    const log = (rec) => {
      try {
        mkdirSync(logDir, { recursive: true });
        const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
        appendFileSync(join(logDir, `quirk-guard-${day}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), v: VERSION, ...rec }) + "\n");
      } catch {}
    };
    const session = context?.session, tool = context?.tool;
    const can = { synthetic: typeof session?.synthetic === "function", get: typeof session?.get === "function",
                  shook: typeof session?.hook === "function", thook: typeof tool?.hook === "function" };
    log({ type: "setup", enabled: cfg.enabled !== false, config: existsSync(cfgPath) ? cfgPath : null, config_error: cfg._error ?? null,
          can, bun: process.versions?.bun ?? null, app: context?.app?.version ?? null });
    if (cfg.enabled === false || !can.shook) return async () => {};

    const escapers = new Map();
    const escaperFor = (family) => {
      if (!family) return null;
      if (!escapers.has(family)) escapers.set(family, makeEscaper(cfg.families?.[family] ?? FAMILIES[family] ?? []));
      return escapers.get(family);
    };
    const sess = new Map();  // sessionID -> {model, agent, rule, hasTools, steers, empties}
    const S = (sid) => { if (!sess.has(sid)) sess.set(sid, { steers: 0, empties: 0 }); return sess.get(sid); };
    const skipAgent = (agent) => (cfg.skip_agents ?? []).some((p) => { try { return new RegExp(p).test(agent ?? ""); } catch { return false; } });
    const ruleFor = async (sid) => {
      const s = S(sid);
      if (s.rule !== undefined) return s.rule;
      let model = s.model;
      if (!model && can.get) { try { model = (await session.get({ sessionID: sid }))?.model; } catch {} }
      if (!model) return null;
      s.model = model; s.rule = resolveModel(cfg, model);
      return s.rule;
    };
    const repeat = new RepeatGuard(cfg.repeat_threshold, cfg.repeat_escalate_after);

    const steer = async (sid, reason, extra = {}) => {
      const s = S(sid);
      const rec = { type: "intervention", mode: "steer", reason, session: sid, model: s.model?.id ?? null, agent: s.agent ?? null };
      if (!can.synthetic) return log({ ...rec, action: "skipped", why: "session.synthetic unavailable" });
      if (skipAgent(s.agent)) return log({ ...rec, action: "skipped", why: "hidden agent" });
      if (s.steers >= cfg.max_steers_in_a_row) return log({ ...rec, action: "skipped", why: "max_steers_in_a_row" });
      let text = cfg.texts[reason];
      if (reason === "budget") {
        s.budgets = (s.budgets ?? 0) + 1;
        text = (s.budgets > 1 ? cfg.texts.budget_again : cfg.texts.budget).replace("{chars}", String(extra.chars ?? cfg.budget_chars));
      }
      if (reason === "rloop") {
        s.rloops = (s.rloops ?? 0) + 1;
        if (s.rloops > 1) text = cfg.texts.rloop_again;
      }
      if (reason === "wrapup") {
        s.wrapups = (s.wrapups ?? 0) + 1;
        if (s.wrapups > cfg.wrapup_max_steers) return log({ ...rec, action: "skipped", why: "wrapup_max_steers" });
        text = cfg.texts.wrapup.replace("{n}", String(extra.n ?? cfg.wrapup_steps));
      }
      if (reason === "empty") {
        s.empties++;
        if (s.empties > cfg.empty_max_steers) return log({ ...rec, action: "skipped", why: "empty_max_steers" });
        if (s.empties > 1) text = cfg.texts.empty_again;
      }
      if (reason === "announce") {
        s.announces = (s.announces ?? 0) + 1;
        if (s.announces > cfg.announce_max_steers) return log({ ...rec, action: "skipped", why: "announce_max_steers" });
        if (s.announces > 1) text = cfg.texts.announce_again;
      }
      s.steers++;
      try {
        await session.synthetic({ sessionID: sid, id: ascendingId(), text, delivery: "steer" });
        log({ ...rec, action: "steered", n: s.steers });
        return true;
      } catch (e) { log({ ...rec, action: "failed", error: String(e).slice(0, 300) }); }
    };

    // F1: escape control strings in everything the model reads, and explain it
    await session.hook("context", async (d) => {
      try {
        const s = S(d.sessionID);
        s.model = d.model ?? s.model; s.agent = d.agent ?? s.agent; s.rule = resolveModel(cfg, s.model);
        const rule = s.rule;
        if (!rule?.features.has("escape")) return;
        const e = escaperFor(rule.family);
        if (!e || !e.tokens.length) return;
        const NOTE = cfg.texts.sys_note.replace("{examples}",
          (EXAMPLES[rule.family] ?? e.tokens.slice(-4)).map((t) => t[0] + ZW + t.slice(1)).join(", "));
        const MARK = "[quirk-guard: control strings]";
        d.messages = d.messages.map((m) => deep(m, m.role === "assistant" ? e.norm : e.esc));
        d.system = d.system.map((x) => JSON.stringify(x).includes(MARK) ? x : deep(x, e.esc));
        if (!d.system.some((x) => JSON.stringify(x).includes(MARK))) {
          const sample = d.system[d.system.length - 1];
          d.system.push(sample && typeof sample === "object" && "text" in sample ? { ...sample, text: NOTE } : { type: "text", text: NOTE });
        }
      } catch (err) { log({ type: "error", hook: "context", error: String(err?.stack ?? err).slice(0, 600) }); }
    });

    // whether the step offers tools, and the findings reminder
    await session.hook("http.request", async (d) => {
      try {
        if (d.kind !== "primary") return;
        const body = await d.request.clone().text();
        const j = JSON.parse(body);
        const s = S(d.sessionID);
        s.seen = Date.now(); s.newStep = true; jobsBack(s, j.messages);
        s.hasTools = Array.isArray(j.tools) && j.tools.length > 0 && j.tool_choice !== "none";
        s.fsent = false;
        let changed = false;
        // the user's own words next to the summary that replaced them
        if (s.rule?.features.has("requests") && !skipAgent(s.agent) && typeof session.context === "function") {
          try {
            const at = historyAt(j.messages), key = at.map((i) => textOf(j.messages[i].content)).join("\n");
            if (at.length && s.kept?.key !== key) {
              const r = await session.context({ sessionID: d.sessionID });
              const list = foldedRequests(Array.isArray(r) ? r : r?.data, j.messages, at, cfg.requests_chars, cfg.requests_message_chars);
              const e = s.rule.features.has("escape") ? escaperFor(s.rule.family) : null;
              const text = list.length ? "\n\n<user-messages>\n" + cfg.texts.requests + "\n\n" + list.map((t) => (e ? e.esc(t) : t)).join("\n\n---\n\n") + "\n</user-messages>" : "";
              s.kept = { key, text };
              log({ type: "intervention", mode: "requests", action: "kept", session: d.sessionID, model: s.model?.id ?? null, agent: s.agent ?? null, messages: list.length, chars: text.length });
            }
            if (at.length && s.kept.text) {
              const m = j.messages[at.at(-1)];
              if (typeof m.content === "string") m.content += s.kept.text; else m.content.push({ type: "text", text: s.kept.text });
              changed = true;
            }
          } catch (err) { log({ type: "error", hook: "http.request requests", error: String(err?.stack ?? err).slice(0, 600) }); }
        }
        // the findings reminder, only in the middle of a run (the prompt ends with tool results): a message from the user,
        // or a steer, stays the last thing the model reads
        if (s.fdue && s.hasTools && !skipAgent(s.agent) && s.rule?.features.has("findings") && j.messages?.at(-1)?.role === "tool") {
          j.messages.push({ role: "user", content: cfg.texts.findings });
          s.fsent = changed = true;
        }
        if (changed) {
          const headers = new Headers(d.request.headers); headers.delete("content-length");
          d.request = new Request(d.request.url, { method: d.request.method, headers, body: JSON.stringify(j), signal: d.request.signal });
        }
      } catch {}
    });

    // F2, F3, F6 (+ the turn log): rewrite the model's stream
    await session.hook("http.response", async (d) => {
      try {
        if (d.kind !== "primary" || !d.response?.ok || !d.response.body) return;
        const sid = d.sessionID, s = S(sid);
        if (d.model) { s.model = { ...s.model, ...d.model }; if (s.rule === undefined) s.rule = resolveModel(cfg, s.model); }
        const rule = s.rule ?? resolveModel(cfg, d.model);
        if (!rule) return;
        const f = rule.features;
        if (!["leak", "empty", "toolcall", "announce", "rloop", "findings", "log"].some((x) => f.has(x))) return;
        const sr = new StreamRepair({ leak: f.has("leak"), empty: f.has("empty"), toolcall: f.has("toolcall"), loop: f.has("loop"), rloop: f.has("rloop"), announce: f.has("announce"), waiting: isWaiting(s, S, cfg.job_lost_s * 1000),
                                      hasTools: s.hasTools !== false, cap: cfg.leak_cap_chars, hold: cfg.hold_max_chars,
                                      budget: f.has("budget") ? (rule.budget_chars ?? cfg.budget_chars) : 0,
                                      steerOk: can.synthetic && !skipAgent(s.agent) && s.steers < cfg.max_steers_in_a_row });
        const reader = d.response.body.getReader(), dec = new TextDecoder(), enc = new TextEncoder();
        let finished = false, bypass = false, noStop = false;
        const t0 = Date.now();
        const turnLog = () => {
          if (f.has("findings")) {
            const n = countFindings(sr.content), sent = s.fsent; s.fsent = false;
            if (sent) { s.ftries = (s.ftries ?? 0) + 1; log({ type: "intervention", mode: "findings", action: n ? "answered" : "ignored", session: sid, model: d.model?.id ?? null, calls: s.fcalls, try: s.ftries, lines: n }); }
            // findings, an answer (it ends the task) or too many tries: count again from zero
            if (n || (sr.calls === 0 && !blank(sr.content)) || (s.ftries ?? 0) >= cfg.findings_tries) { s.fcalls = 0; s.ftries = 0; s.fdue = false; }
          }
          s.seen = Date.now();
          if (!f.has("log")) return;
          for (const ev of sr.events) log({ type: "intervention", session: sid, model: d.model?.id ?? null, ...ev });
          log({ type: "turn", session: sid, model: d.model?.id ?? null, agent: s.agent ?? null, reasoning_chars: sr.reasoning.length,
                answer_chars: sr.content.length, tool_calls: sr.calls, dropped_calls: sr.dropped, finish: sr.finish,
                leak: sr.events.some((e) => e.mode === "leak"), cut: sr.cutReason, wall_s: (Date.now() - t0) / 1000, bypass,
                ...(f.has("findings") ? { findings: countFindings(sr.content) } : {}) });
          if (sr.calls > 0 || !blank(sr.content)) { s.steers = 0; s.empties = 0; s.budgets = 0; s.rloops = 0; }
          if (sr.calls === 0 && !blank(sr.content)) { s.wcalls = 0; s.wrapups = 0; }  // an answer ends the task: wrapup counts again from zero
          if (sr.calls > 0) s.announces = 0;
        };
        const emit = async (items, ctrl) => {
          let n = 0;
          for (const it of items) {
            if (typeof it === "string") { if (it) { ctrl.enqueue(enc.encode(noStop ? asToolCalls(it) : it)); n++; } }
            else if (it.type === "cut") { try { await reader.cancel(); } catch {} }
            // only once the steer is in: with none, "stop" is right, and opencode's own continuation still applies
            else if (it.type === "steer" && await steer(sid, it.reason, it) && sr.calls === 0 && blank(sr.content)) noStop = true;
          }
          return n;
        };
        const stream = new ReadableStream({
          // A pull that enqueues nothing is not called again for a read already waiting (the Streams spec), so
          // keep reading until something is forwarded: held text (a leak decision) would otherwise stall the turn.
          async pull(ctrl) {
            for (;;) {
              if (finished) { ctrl.close(); return; }
              let r;
              try { r = await reader.read(); } catch (e) { finished = true; turnLog(); ctrl.error(e); return; }
              if (r.done) {
                if (!bypass) { try { await emit(sr.end(), ctrl); } catch (e) { log({ type: "error", hook: "http.response end", error: String(e).slice(0, 400) }); } }
                finished = true; turnLog(); ctrl.close(); return;
              }
              if (bypass) { ctrl.enqueue(r.value); return; }
              const text = dec.decode(r.value, { stream: true });
              let items;
              try { items = sr.push(text); }
              catch (e) {
                bypass = true;
                log({ type: "error", hook: "http.response", error: String(e?.stack ?? e).slice(0, 600), held: sr.pend.length + sr.lpend.length });
                const held = (sr.pend || "") + (sr.lpend || "");
                items = held ? [sr._chunk({ content: held }), text] : [text];
              }
              const n = await emit(items, ctrl);
              if (sr.cut) { finished = true; turnLog(); ctrl.close(); return; }
              if (n > 0) return;
            }
          },
          cancel(reason) { try { reader.cancel(reason); } catch {} },
        });
        d.response = new Response(stream, { status: d.response.status, statusText: d.response.statusText, headers: d.response.headers });
      } catch (err) { log({ type: "error", hook: "http.response", error: String(err?.stack ?? err).slice(0, 600) }); }
    });

    if (can.thook) {
      // F1 (tool side) and F5
      await tool.hook("execute.before", async (d) => {
        let block = null;
        try {
          const rule = await ruleFor(d.sessionID);
          if (!rule) return;
          if (rule.features.has("escape")) {
            const e = escaperFor(rule.family);
            if (e && e.tokens.length) {
              const before = JSON.stringify(d.input);
              d.input = deep(d.input, e.unesc);
              const mid = JSON.stringify(d.input);
              if (before !== mid && rule.features.has("log"))
                log({ type: "intervention", mode: "escape", action: "unescaped tool input", session: d.sessionID, tool: d.tool });
              d.input = deep(d.input, stripStrayZw);
              if (mid !== JSON.stringify(d.input) && rule.features.has("log"))
                log({ type: "intervention", mode: "escape", action: "stray zero-width space removed from tag-like string", session: d.sessionID, tool: d.tool });
            }
          }
          if (rule.features.has("repeat")) {
            const b = repeat.before(d.sessionID, d.tool, d.input);
            if (b) {
              block = (b.final ? cfg.texts.repeat_final : cfg.texts.repeat_note).replace("{n}", String(b.n)).replace("{tool}", b.tool);
              log({ type: "intervention", mode: "repeat", action: b.final ? "blocked (final)" : "blocked", session: d.sessionID, tool: d.tool, n: b.n });
            }
          }
        } catch (err) { log({ type: "error", hook: "execute.before", error: String(err?.stack ?? err).slice(0, 600) }); }
        if (block) throw new Error(block);
      });
      await tool.hook("execute.after", async (d) => {
        try {
          const own = S(d.sessionID); own.seen = Date.now();
          if (!d.codemode && !ignoredTool(cfg.findings_ignore, d.tool)) {
            if (own.newStep) { own.shells = new Set(); own.newStep = false; }  // a new step with real calls: older commands do not count
            const id = JSON.stringify(d.result ?? "").match(JOB_STARTED)?.[1];
            if (id?.startsWith("ses_") && d.tool === "subagent") (own.jobs ??= new Map()).set(id, Date.now());
            else if (id?.startsWith("sh_") && d.tool === "shell") (own.shells ??= new Set()).add(id);
          }
          const rule = await ruleFor(d.sessionID);
          if (!rule) return;
          if (rule.features.has("repeat")) {
            const c = d.result?.content;
            repeat.after(d.sessionID, d.tool, typeof c === "string" ? c : c ?? d.status ?? null);
          }
          if (rule.features.has("wrapup")) {
            const s = S(d.sessionID);
            if ((cfg.wrapup_mutating ?? []).includes(d.tool)) s.wcalls = 0;
            else if (!ignoredTool(cfg.wrapup_ignore, d.tool)) s.wcalls = (s.wcalls ?? 0) + 1;
            if (s.wcalls >= cfg.wrapup_steps && (s.wrapups ?? 0) < cfg.wrapup_max_steers) await steer(d.sessionID, "wrapup", { n: s.wcalls });
          }
          // calls made inside a code-mode script belong to one call of the model (codemode is set on those)
          if (rule.features.has("findings") && !d.codemode && !ignoredTool(cfg.findings_ignore, d.tool)) {
            const s = S(d.sessionID);
            s.fcalls = (s.fcalls ?? 0) + 1;
            if (s.fcalls >= cfg.findings_steps) s.fdue = true;
          }
        } catch (err) { log({ type: "error", hook: "execute.after", error: String(err?.stack ?? err).slice(0, 600) }); }
      });
    }
    return async () => {};
  },
};

// for the tests (node --test); the loader only uses id and setup
plugin._internals = { jobsBack, historyAt, foldedRequests, isWaiting, ContentLoop, reasoningIsCircular, countFindings, VERSION, ZW, FAMILIES, DEFAULTS, makeEscaper, stripStrayZw, deep, leakRule, closesThinking, blank, StreamRepair, looksLikeAnnouncement,
                      RepeatGuard, ascendingId, loadConfig, resolveModel };
export default plugin;
