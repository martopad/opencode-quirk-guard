#!/usr/bin/env python3
"""Escape list from a GGUF file's tokenizer (for models that ship no tokenizer.json, like DS41 on the strix engine).
Reads only the header. Prints every token that looks like markup (<...>), without the
numbered placeholders, plus the bare DSML marker. Longest first.
    gen_escape_list_gguf.py model.gguf   -> a JSON array"""
import json, struct, sys

f = open(sys.argv[1], "rb")
def r(fmt): return struct.unpack(fmt, f.read(struct.calcsize(fmt)))
def s():
    n, = r("<Q"); return f.read(n).decode("utf8", "replace")
SCALAR = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}
def val(t):
    if t == 8: return s()
    if t == 9:
        et, = r("<I"); n, = r("<Q"); return [val(et) for _ in range(n)]
    return r(SCALAR[t])[0]
assert f.read(4) == b"GGUF"
r("<I"); r("<Q"); nkv, = r("<Q")
toks = None
for _ in range(nkv):
    k = s(); t, = r("<I"); v = val(t)
    if k == "tokenizer.ggml.tokens": toks = v; break
out = sorted({t for t in toks if (t[:1] == "<" and t[-1:] == ">" or t == "｜DSML｜") and len(t) > 2 and "place" not in t and "▁holder" not in t},
             key=lambda x: (-len(x), x))
print(json.dumps(out, ensure_ascii=False))
