#!/usr/bin/env python3
"""Print the escape list for a model family: every added token of its tokenizer.json that looks like markup
(starts with "<", "[" or "/"), special or not. Both servers we run (SGLang for Qwen, the strix engine for GLM)
turn each of these, written as literal text, into the control token (plugin-phase0, 2026-11-28).
    gen_escape_list.py tokenizer.json   -> a JSON array, longest first"""
import json, sys

d = json.load(open(sys.argv[1]))
toks = sorted({t["content"] for t in d.get("added_tokens", [])
               if t["content"][:1] in "<[/" and len(t["content"]) > 2 and "reserved" not in t["content"]},
              key=lambda s: (-len(s), s))
print(json.dumps(toks, ensure_ascii=False))
