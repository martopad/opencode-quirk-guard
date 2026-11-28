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
| `budget` | **Agent steps only** (tools offered): when a step's reasoning plus visible text passes `budget_chars` (default 64,000) without a tool call, the stream is cut and the model is steered to take the next step from the thinking it already has (the thinking stays in the history). A second cut in a row gets a firmer note. Visible text counts too, so a leak the leak rule misses is caught as well. Never applied to chat-style turns, where long thinking that converges is normal. Off unless the model's `features` include it (on by default for `glm-`). |
| `empty` | A turn with no text and no tool call (while tools were offered) gets a steer to continue, at most `empty_max_steers` times in a row. |
| `toolcall` | A tool-call delta without an id gets one. One without a name is dropped, and the model steered. |
| `repeat` | The 3rd identical tool call with identical results is blocked with a note; later identical calls get a final note. |
| `log` | One JSONL record per primary turn and per intervention, in `~/.local/share/opencode-quirk-guard/`. |

**Steering** uses `session.synthetic(..., delivery: "steer")`, which continues the running session. It is never
applied to magic-context's hidden helper agents (`skip_agents`).

**Failing open:** every hook does. An internal error is logged, and the original passes through.

**The leak decision rule** (v7) is calibrated on 1,797 hand-labelled reasoning→answer transitions from real agent
runs (see "Tests"): 81 of 82 labelled leaks caught and 2 harmless false positives. The idea: after a sentence that
broke off, a fresh answer starts with an uppercase or caseless letter, a digit, Markdown structure or a pictograph,
while a continuation starts with a lowercase letter, a closing delimiter or emphasis mark, a dash, a math symbol,
sentence punctuation or a backslash. It is a heuristic with a safety net: a false positive only moves a short text
into the reasoning (and an unclosed one is shown as the answer too), and a miss is bounded by the budget.

**The budget's calibration.** In 482 recorded GLM-5.3-Flash agent steps, the longest step that was a normal
productive one had 49,869 characters of reasoning. The default of 64,000 cuts none of them, and cuts all the
runaways (66K to 137K characters).

## Install

```sh
mkdir -p ~/.config/opencode/plugins
cp quirk-guard.js ~/.config/opencode/plugins/
```

Restart opencode. Written for opencode v2 (tested on 2.4.1); the plugin feature-checks the host API it uses.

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
