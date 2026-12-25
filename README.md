# opencode-quirk-guard

An [opencode](https://opencode.ai) v2 plugin with harness-side workarounds for the quirks of locally served
reasoning models. Built and measured on **GLM-5.3-Flash** and **Qwen3.8** in unattended agent runs; the model table
is configurable.

It is one file, `quirk-guard.js`, with no dependencies and no build step.

## Why

Open reasoning models are served with chat templates in which strings like `<think>`, `</think>`, `<tool_call>`,
`<|im_start|>` or `<|user|>` are **tokens**. When they appear as ordinary text (in a file the agent reads, in tool
output, in the model's own quotes), most servers turn them into the real control tokens. In our measurements every
markup-like added token of both models' tokenizers behaved this way, role markers included. The effects in real
agent runs:

- **Misreading, and injection.** The model reads a file's `</think>` as structure, or a file can open a fake
  `system` turn.
- **Leaked thinking.** When the model quotes `</think>` while thinking, its reasoning ends there and the rest of the
  thought spills into the visible answer. It happened in 4 of 15 GLM runs and 6 of 72 Qwen runs; one leak ran for
  105K characters, up to the output limit.
- **Empty answers.** A turn ends with neither text nor a tool call, which ends an unattended `opencode run`.
- **Broken tool-call deltas** (`tool call delta is missing id or name`) crash the turn.
- **Thinking runaways.** In long agent tasks a single step can think for 130K+ characters (about 15 minutes) before it
  acts, most of the time with no answer and no tool call at the end. In our runs this was the main time sink.

A harness can fix these without touching the server.

## What it does

| Feature | What the plugin does |
|---|---|
| `escape` | **Input:** in everything the model reads, control strings are shown with U+200B after their first character, and a system note explains the convention. **Tool inputs:** they are turned back before the tool runs, so files and commands get the real characters. **Reversible:** a string that is already escaped gets one more U+200B. **Deterministic:** prompts stay byte-stable, so prefix caches keep hitting. |
| `leak` | **Repair:** the answer stream is rewritten. When the answer starts by continuing a thought (a closing quote or backtick, a mid-sentence lowercase continuation and the like), the text goes back to the reasoning until the model's own close. **Safety:** a leak that never closes is shown as the answer too, so nothing is hidden. **Runaway cap:** past `leak_cap_chars`, the stream is cut and the model steered. |
| `budget` | **Experimental, off by default** (add `"budget"` to a model's `features`). **Agent steps only** (tools offered): when a step's reasoning plus visible text passes `budget_chars` (default 64,000) without a tool call, the stream is cut and the model is steered to take the next step from the thinking it already has (opencode keeps that thinking in the history). Visible text counts too. With it on, it replaces `leak_cap_chars`. A cut is made only when its steer can follow (`max_steers_in_a_row`, never for hidden agents), because a cut without a steer ends the run. **It did not help in our live runs:** see "The budget". |
| `empty` | A turn with no text and no tool call (while tools were offered) gets a steer to continue, at most `empty_max_steers` times in a row. |
| `toolcall` | A tool-call delta without an id gets one. One without a name is dropped, and the model steered. |
| `repeat` | The 3rd identical tool call with identical results is blocked with a note; later identical calls get a final note. |
| `wrapup` | **Experimental, off by default** (add `"wrapup"` to a model's `features`; built for DeepSeek). After `wrapup_steps` (40) tool calls with no answer and no call to a file-writing tool (`wrapup_mutating`: write, edit, patch, apply_patch, multiedit), the model is steered once per task to report what it has found and say what it did not verify, or to carry on if the task still needs real work. The count restarts after an answer. Calls to `ctx_*` tools (magic-context housekeeping) do not count (`wrapup_ignore`, 0.2.2). Reason: in the 2026-11-30 review runs both arms named the planted bug after about 3 minutes and then made 71 and 99 more tool calls; one never reported. Live test 2026-12-01 (18 reviews, 6 per threshold at 25, 30, 40): mean wall 24 to 27 min against 59 min without it, all reported, the planted bug named in every case; thresholds 25 and 30 gained nothing over 40. Only tested on read-only reviews. |
| `findings` | **Off unless listed** (on for the DeepSeek rule, 0.2.5). After `findings_steps` (15) tool calls with no finding in the visible text (a line that starts with `FOUND`, `UNTESTED GUESS`, `LIKELY`, `RULED OUT` or `OPEN`), a reminder to write them down is added to the end of the next request, and again to the ones after it until findings appear, at most `findings_tries` (4) requests in a row. A written finding or an answer restarts the count. Calls to `ctx_*` tools (`findings_ignore`) and calls made inside a code-mode script do not count. It is added in the `http.request` hook and never stored in the session. See the DeepSeek section. |
| `rloop` | **Off unless listed** (on for the Qwen4 rule). A loop inside the *thinking*: the reasoning cycles through a few short lines ("OK.", "Let me execute.", "Running.") and never makes the call. **Agent steps only** (tools offered, no call yet): every 2,000 characters of reasoning, the last 40 prose lines are checked, and if fewer than half are unique the stream is cut and the model steered to make the call (a second steer in a row is shorter). The detector is the server-side guard's mode B early trigger (`detect.reasoning_is_circular`); a cut is made only when its steer can follow. See "Qwen4-35B-A3B". |
| `requests` | When the context plugin has replaced old messages by a summary, the user's own messages from that part are added word for word right after it, in the request only (0.2.7). |
| `log` | One JSONL record per primary turn and per intervention, in `~/.local/share/opencode-quirk-guard/`. |

**opencode 2.6.5+ and empty turns (0.2.4):** opencode now continues a turn that ends `stop` with no text and no tool call
by itself, with a generic note, and fails the run (`empty-response`) on the third in a row. On top of our steer that gave
two notes and one extra model turn per empty or cut turn. A turn that shows nothing now ends as `tool_calls` (with no
call) once our steer is in, so only the steer continues it. A turn we do not steer (hidden agent, a `*_max_steers` cap
reached) keeps `stop`, and opencode's continuation takes over: a loop that survives our steers ends in that error
instead of ending quietly.

**Steering** uses `session.synthetic(..., delivery: "steer")`, which continues the running session. It is never
applied to magic-context's hidden helper agents (`skip_agents`). The `findings` reminder is not a steer.

**Failing open:** every hook does. An internal error is logged, and the original passes through.

**The leak decision rule** (v7) is calibrated on 1,797 hand-labelled reasoning→answer transitions from real agent
runs (see "Tests"): 82 of 83 labelled leaks caught and 2 harmless false positives. The idea: after a sentence that
broke off, a fresh answer starts with an uppercase or caseless letter, a digit, Markdown structure or a pictograph,
while a continuation starts with a lowercase letter, a closing delimiter or emphasis mark, a dash, a math symbol,
sentence punctuation or a backslash. It is a heuristic with a safety net: a false positive only moves a short text
into the reasoning (and an unclosed one is shown as the answer too), and a miss is bounded by the budget.

## The budget

In 482 recorded GLM-5.3-Flash agent steps, the longest normal productive step had 49,869 characters of reasoning, and
the runaways (no answer, no tool call) had 66K to 137K; a 64,000 threshold cuts none of the normal steps. Replayed
through the plugin it cuts 5 of the 482: 3 runaways and 2 steps that ran 96K and 130K characters before making a call.

**In live runs on a task that makes the model plan for a long time at the start, cut-and-steer did not shorten the
planning.** Four runs of the same task, all timed out or ended without a pass: after each cut the model, which sees its
earlier thinking in the history, planned again for another ~64K characters (84% of one run's model time went to four
such steps). So the plugin cuts a runaway only when you ask it to, and the better lever in our setup is probably the
reasoning effort. Replaying the recorded steps is the way to try other thresholds.

## DeepSeek-V4.1-Flash (branch `experimental/ds41`)

A `deepseek` family and rule move part of the server-side ds41-guard into the harness: `escape` (the 58 `<...>`
tokens of the DS41 GGUF vocabulary, plus the bare `｜DSML｜` marker; `tools/gen_escape_list_gguf.py` reads them from the
GGUF header), `leak`, `empty` and `repeat`. DS41's engine also reads the *text* `</think>` and `<｜DSML｜ calls` as
structure, which is why the escape covers them. Not moved, because they need the server: the token-level continuation
after a budget cut, the forced tool-call opener, and the sampling and seed policy. A model rule can set its own
`budget_chars` (budget stays off unless listed). Add `loop` for the announce loop ("Let me run it. Run. Executing. Run. ..." with no tool call): the guard's content detector, ported with its thresholds, cuts the stream and steers once. DS41 raw, 10 sampled seeds: 2 ran to the output limit, 4 more repeated 140-645 times before calling; replayed, it fires on all 10 and on none of 385 real answers and reports. A turn that ends inside leaked thinking is now steered once (all
families): the half-finished thought shown as the answer would otherwise end an unattended run.

Replay of the guard's 155 captured leak turns (2026-11-24 to 27) through the plugin's leak rule: in 90 of the 92
turns where the model closed its own thought, the answer matches the guard's repair; in the other 63 the turn ended
inside the leak, which the guard continued server-side and the plugin can only show and steer.

**Stray zero-width space in tool input (0.2.1).** After the unescape, every zero-width space inside a tag-shaped string (`<name>`, `</name>`, `<｜name｜>`) in a tool input is removed (`stripStrayZw`). Run 39 (2026-11-29): the model carried the "space after the first character" habit over to `</tool_call>`, which is not a DeepSeek control token, and put it after `</`, so the unescape left it in a doc file. The scrub is not part of the escape round trip (`unesc(esc(s)) === s` is unchanged) and is logged as `stray zero-width space removed from tag-like string`.

`announce` (on for DeepSeek): a turn that ends with `stop`, no tool call and a short text (300 characters or fewer) whose last sentence looks forward ("Writing the doc now.", "Now I'll write the doc, then verify it.") is steered once or twice in a row (`announce_max_steers`, reset by the next tool call) with a note to make the call. Questions, offers to the user ("say the word and I'll ...") and waiting on a helper are not announcements. In DS41 doc-writing runs 5 of 10 ended this way. Replayed on 489 recorded endings (299 run finals, 190 guard captures): it fires on 6 and all 6 are genuine announce-and-stop endings; on the other 483 it does not fire. This is not the guard's mode A (a loop, which `loop` covers): the guard does not handle it either.

Since 0.2.6 `announce` does not steer while the model has a reason to wait: a background subagent of its own still works, or
its last step started a background command. opencode wakes the model when either reports back, so "I'll read the report when
it lands" is the right end of that turn. Of the seven steers recorded until 2026-12-24, six came while such a job was
running; the other one, where the model only believed that something was running, still gets its steer. An older background
command does not count (a server never reports back), and neither does a subagent that has done nothing for `job_lost_s`
(600 seconds). A steer held back this way is logged as `announce` / `waiting`.

`findings` (0.2.5, on for DeepSeek): DS41 keeps its conclusions in its thinking. In a long session on 2026-12-23 about 98%
of its steps had no visible text, and it solved the same problem again after a context cut. The context plugin
(magic-context) folds old messages into summaries made from the visible text and the tool calls only, which was 85% of the
thinking lost over 118 cuts; the rest went to its trim of older thinking (`keep_reasoning_tokens`).

Tested on 2026-12-24 with replays of one recorded request (92 steps, about 183K tokens, unless noted):

| Where the instruction stands | DS41 replies that wrote findings |
|---|---|
| nowhere | 0 of 3 |
| `AGENTS.md` (after 12, 25, 50 and 92 steps) | 0 of 24 |
| the context plugin's own guidance | 0 of 6 |
| long reminder as the last message, none before it (50 and 92 steps) | 9 of 12 |
| the same, with three earlier reminders in the history | 3 of 8 |
| the same again, right after an ignored one | 0 of 8 |
| short reminder right after an ignored long one | 7 of 8 |
| long and short reminders in turn, three earlier rounds in the history | 1 of 8 |
| short reminder only, three earlier rounds in the history | 2 of 8 |
| long reminder, earlier ones removed from the history | 6 of 8 |
| short reminder, earlier ones removed from the history | 8 of 8 |
| the same, asking to say that a guess is not tested yet | 6 of 6; as the first reminder 5 of 6 |
| **the text in use**, with the label `UNTESTED GUESS` | 6 of 6; as the first reminder 2 of 4 |

- **Why it is not a steer:** a steer stays in the history, and DS41 stops answering reminders it has seen before. The first
  version used one, and it could also restart a session the user had just stopped.
- **Tool call:** every reply that wrote findings also made its tool call, so none ended the run early. Forbidding tools for
  that reply (`tool_choice: "none"`) also worked (4 of 4), but changes the start of the prompt: 153K tokens were read again.
- **Summaries** (Qwen4 as the summary writer): written findings survived 9 of 9, and 0 of 3 when they were only in the
  thinking. Doubt survives less well, and the label decides: in the longest level of the summary it was kept 0 of 6 with
  "FOUND (unconfirmed)", 2 of 8 with "LIKELY" and 5 of 5 with "UNTESTED GUESS". The shorter levels keep it less often (3 of
  5, 1 of 5), and the summary's fact list never did (0 of 18 over all wordings), so a guess can still end up as a "fact"
  in the project memory. Asking DS41 to add "not tested yet" to its LIKELY lines did not work (2 of 9).
- **Cost:** on the real history (6,231 calls, 51.5 h of steps) it would have come about 390 times. A reply with findings took
  about 13 s longer than one without (median 30 s against 16 s), so 2 to 4% of the time. Once the reminder is gone again,
  the next request re-reads about 2,300 tokens.
- **Not measured:** whether DS41 keeps following it over hours of live work, and whether it solves problems faster.

`requests` (0.2.7, on for all models): the context plugin (magic-context) replaces old messages by a summary, and the summary
often drops part of what the user asked for, mostly the instructions that are still open. In 17 recorded runs of tasks that
ended with "write ANSWER.md ... then stop", the summaries had lost the answer file in 6 and "then stop" in 16; a higher
reasoning effort for the summary writer did not change that. The plugin adds the user's own messages from the summarised
part word for word right after the summary (at most `requests_chars`, 6,000 characters, newest first; a message longer than
`requests_message_chars`, 3,000, keeps its start and its end).

- It changes the request only, not the session, and only once a summary is there. The text is made once per version of the
  summary, so the start of the prompt stays the same between requests and the server's prompt cache keeps working.
- Messages that other programs put into the session (instruction files, reports of background jobs) are not added. A
  subagent gets its order back in the same way. Logged as `requests` / `kept`.
- **Not proven:** that a model finishes more often with it. Of two otherwise equal long runs the one with it wrote its answer
  and stopped, the one without it did not; but in the first one the summary had kept the instruction as well.

## Qwen4-35B-A3B (llama.cpp)

The `^qwen4` rule (family `qwen`, same token list: all 33 entries are tokens of the Qwen4 GGUF) turns on `escape`, `leak`,
`empty`, `toolcall`, `repeat` and `rloop`. Before 0.2.3 `qwen4-35b-a3b-swift` matched no rule and got only `repeat` and `log`.

Its failure is the announce loop of DS41's mode A, but **inside the thinking**: on 2026-12-19 five turns ran to the output
limit with 48K to 117K characters of reasoning, no answer and no call ("Executing." 829 times, "OK." 1,692 times). The
`loop` feature does not see it (it reads the answer), and the server-side ds41-guard cannot be put in front of llama.cpp
(it continues cut turns through the DS41 engine's `/tokenize` and `/v1/completions`).

Replay of the 2,356 Qwen4 reasoning blocks in opencode's history through `StreamRepair` with `rloop` on:

| Recorded turn ended with | Blocks | Cut |
|---|---|---|
| `length` (ran to the limit) | 11 | 5 (the 5 loops: cut at 10K to 24K characters instead of 48K to 117K; the other 6 are not loops) |
| no finish (aborted) | 7 | 2 (both loops, cut at 16K and 22K of 113K and 62K) |
| `stop` (an answer) | 190 | 0 |
| `tool_calls` | 2,148 | 3 (all in one session; two are announce loops the model got out of, one repeats four long paragraphs three times) |

Not caught, correctly: a 75K-character enumeration with 278 unique lines. Not caught, wrongly: one 114K block of loop
filler mixed with real thoughts (981 unique lines), which ended in a call by itself. The phrase detector of `loop`, applied
to reasoning, would miss the loops made of longer sentences ("OK — I think I've analyzed enough. Let me write the report."
x184), which is why `rloop` uses the unique-line ratio.

**Not measured:** what Qwen4 does after the steer. This is cut-and-steer: the looped text stays in opencode's history,
and the budget experiment above found Qwen3.8 planning again after a cut. Check the log for `rloop` interventions that
are followed by another `rloop` in the same session.

## Install

```sh
mkdir -p ~/.config/opencode/plugins
cp quirk-guard.js ~/.config/opencode/plugins/
```

Restart opencode. Written for opencode v2 (tested on 2.4.1, 0.2.4 and 0.2.5 on 2.6.7); the plugin feature-checks the host API it uses.

## Config

Optional: `~/.config/opencode/quirk-guard.json`, merged over `DEFAULTS` in `quirk-guard.js`.

```json
{
  "enabled": true,
  "leak_cap_chars": 32000,
  "budget_chars": 64000,
  "models": [
    { "match": "^glm-", "family": "glm", "features": ["escape", "leak", "empty", "toolcall", "repeat", "budget", "log"] },
    { "match": ".", "features": ["repeat", "log"] }
  ]
}
```

**Model rules:** `models` is matched against the model id, and the first match wins.

**Escape lists:** `family` picks one. `glm` and `qwen` are built in, generated from the models' `tokenizer.json`
with `tools/gen_escape_list.py`; others can be added under `families`.

**Switching off:** set `"enabled": false`, or delete the file.

## Tests

`npm test` runs `node --test test/*.test.js` with Node 22 or later.

Two tests use recorded data, which is not published because it contains model output about private code. They skip
unless their environment variable points at the data:

| Variable | Data | What the test checks |
|---|---|---|
| `QUIRK_GUARD_CORPUS` | the hand-labelled transitions (JSONL) | the leak rule matches the reference implementation on every transition and misses at most one labelled leak |
| `QUIRK_GUARD_STREAMS` | real SSE streams from the servers | they pass through with their meaning unchanged |
