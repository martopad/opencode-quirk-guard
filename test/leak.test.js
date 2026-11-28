import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { I } from "./helpers.js";

const { leakRule, closesThinking } = I;

// shapes of real cases from the calibration review (2026-11-28)
const CASES = [
  ["the README contains `", "` markers — I must avoid writing that", true, "closing backtick (GLM R2)"],
  ["reasoning + `", "`. The continuation request has", true, "closing backtick + period"],
  ["Let me look at this.", "`ssh` is fully blocked in this environment", false, "opening code span"],
  ["it.", "§68§ `policy.up` doesn't exist", false, "tag + opening code span"],
  ["I wrote `", "§43§`, but where did that come from?", true, "tag + closing backtick (Qwen)"],
  ["a literal `", "§65§ ` tags in my new code", true, "tag, space, closing backtick (Qwen)"],
  ["I wrote \"", "§69§\" again — I keep doing this", true, "tag + closing quote"],
  ["Use a code block.", "```html\n<p>&lt;/div&gt;</p>", false, "fence after a finished sentence"],
  ["The forced block opens a calls block right after", "— so the model continues", true, "em dash after a broken sentence"],
  ["The format appears to be: `assistant:", "<thinking>\n...", true, "< after a broken sentence"],
  ["the cut thinking before", ", for the GPQA spill-over", true, "comma"],
  ["the string '", "'.\n\nLet me look at this string", true, "closing single quote"],
  ["before\n", "§42§ in the\n    continuation", true, "tag + lowercase after a broken sentence"],
  ["Done.", "Here is the answer.", false, "fresh capital"],
  ["Done.", "§5§ \"Alpha\" is the name", false, "tag + opening quote"],
  ["…", "§4", null, "partial tag: wait"],
  ["…", "`", null, "lone backtick: wait"],
  ["…", "  ", null, "whitespace: wait"],
  ["removes `<think>...", "` blocks from model output", true, "ellipsis is no sentence end"],
  // v3 misses found in a validation run (2026-11-28), caught by v4
  ["is appended:\n\n```\nreasoning\nConsidering the limited time.\n", "```\n\nProbably: `reasoning + text`", true, "fence closing the reasoning's open block"],
  ["the model produces nothing after `", "`). In that case, we should also", true, "closing backtick + a punctuation run"],
  ["Done.", "`.ssh` is outside my allowed directories", false, "opening span that starts with a dot"],
  // v6/v7: shapes found in a validation run, after v4 (2026-11-28)
  ["escape_think_tags changes length (", "→ </ think>: +1 char each). Minor.", true, "arrow after a broken-off sentence"],
  ["close with a bare ", "+ the calls opener\n self.assertEqual(x)", true, "plus sign after a broken-off sentence"],
  ["the class contains a literal ", "** — matches the style of prompt.py.", true, "closing bold marker"],
  ["Use **bold** for it, like ", "**this** one", false, "opening bold marker is followed by a letter"],
  ["the line.endswith('|\\n", "')` got broken). But grep tells", true, "closing quote, bracket and backtick"],
  ["matching the natural \"sentence", "\\n\" transition that the splitter expects", true, "leading backslash"],
  ["Update the test:\n", "- one existing test now scripts a bare stop", false, "markdown bullet after a colon"],
  ["Run the checks:\n", "> Note: the suite passes", false, "markdown quote after a colon"],
  ["Now I'll check the file:\n", "✓ the file is fine", false, "a pictograph starts afresh"],
  ["设置超时时间。", "好的，我来修改配置。", false, "caseless letters after a CJK full stop start afresh"],
  ["设置超时时间", "，然后重启服务。", true, "a comma continues"],
  ["Done.", "→ Next, the tests.", false, "after a finished sentence, anything is a fresh start"],
  ["Run:\n```\nls\n```\n", "[answer]", false, "a closed fence is not mid-sentence"],
];

test("leak rule on the real-case shapes", () => {
  for (const [r, t, want, why] of CASES) assert.equal(leakRule(r, t), want, why);
});

test("closesThinking", () => {
  assert.equal(closesThinking("I'll refer to it as the claim.", "§76§ Review complete."), true);
  assert.equal(closesThinking("done now.", "\n\nAll tests pass"), true);
  assert.equal(closesThinking("the tag `", "` ends it"), false);
  assert.equal(closesThinking("ends with `...", " x"), false);
  assert.equal(closesThinking("Fine.", ""), null);
  assert.equal(closesThinking("Fine.", "the rest"), false);
  assert.equal(closesThinking("Let me apply these.\n", "\n\nAll done"), true);  // Qwen's own close
  assert.equal(closesThinking("the tag is\n", "\n\nx"), false);
});

// Optional: the hand-labelled corpus of real reasoning->answer transitions (JSONL: reasoning_tail, fences_odd,
// text_head, leak, v7). It is not published (it holds model output about private code); point QUIRK_GUARD_CORPUS at a copy.
const CORPUS = process.env.QUIRK_GUARD_CORPUS;
test("the recorded transitions: same decisions as the reference rule v7; at most 1 labelled leak missed",
  { skip: !(CORPUS && existsSync(CORPUS)) && "set QUIRK_GUARD_CORPUS to run" }, () => {
    const recs = readFileSync(CORPUS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    let caught = 0, leaks = 0, fp = 0;
    for (const r of recs) {
      // only the last 300 characters of each reasoning were kept: restore the code-fence parity of the whole
      const tail = r.reasoning_tail;
      const reasoning = (tail.split("```").length - 1) % 2 === r.fences_odd ? tail : "```" + tail;
      const js = leakRule(reasoning, r.text_head);
      assert.equal(js, r.v7, `${r.key}: JS ${js} vs reference ${r.v7}`);
      if (r.leak) { leaks++; if (js) caught++; } else if (js) fp++;
    }
    assert.ok(leaks > 70, `labelled leaks: ${leaks}`);
    assert.ok(leaks - caught <= 1, `caught ${caught} of ${leaks} labelled leaks`);
    assert.ok(fp <= 3, `false positives: ${fp}`);
  });
