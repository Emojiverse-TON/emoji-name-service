#!/usr/bin/env python3
"""Map TSA SARIF findings to the contract message handler they exercise.

TSA's `properties.usedParameters.msgBody.data` is a raw bit string ('0'/'1' chars).
For these contracts the first 32 bits are the TL-B opcode, so decoding it tells us
which handler arm a finding lives in -- which is what makes triage tractable.

Usage: python3 witness.py <sarif> [--op 0xXXXXXXXX] [--code N] [--full]
"""
import json, sys, os, re
from collections import defaultdict
from triage import key_of, parse_msg

# opcode -> (contract, struct name) harvested from contracts/*.tolk `struct (0x...)`
OPS = {}

def load_ops(contracts_dir):
    pat = re.compile(r"struct\s*\(\s*(0x[0-9a-fA-F]+)\s*\)\s*(\w+)")
    for fn in os.listdir(contracts_dir):
        if not fn.endswith(".tolk"):
            continue
        with open(os.path.join(contracts_dir, fn)) as f:
            for line in f:
                m = pat.search(line)
                if m:
                    OPS.setdefault(int(m.group(1), 16), []).append((fn[:-5], m.group(2)))

def bits_to_int(b):
    return int(b, 2) if b else None

def witness_op(w):
    if not w:
        return None, None
    body = (w.get("msgBody") or {})
    data = body.get("data") or ""
    if len(data) < 32:
        return None, len(data)
    return bits_to_int(data[:32]), len(data)

def opname(op):
    if op is None:
        return "(body <32 bits)"
    hits = OPS.get(op)
    tag = f"0x{op:08x}"
    if hits:
        return f"{tag} {'/'.join(n for _, n in hits)}"
    if op == 0:
        return f"{tag} (text comment / empty op)"
    return f"{tag} (unknown op)"

def main():
    path = sys.argv[1]
    want_op = None
    want_code = None
    full = "--full" in sys.argv
    if "--op" in sys.argv:
        want_op = int(sys.argv[sys.argv.index("--op") + 1], 16)
    if "--code" in sys.argv:
        want_code = int(sys.argv[sys.argv.index("--code") + 1])

    here = os.path.dirname(os.path.abspath(__file__))
    load_ops(os.path.join(here, "..", "..", "..", "contracts"))

    d = json.load(open(path))
    results = d["runs"][0].get("results", [])

    sites = {}
    for r in results:
        exitname, code, typ, phase = parse_msg(r)
        w = (r.get("properties") or {}).get("usedParameters")
        op, blen = witness_op(w)
        k = key_of(r) + (code,)
        if k not in sites:
            sites[k] = {"n": 0, "ops": defaultdict(int), "blens": set(),
                        "exitname": exitname, "typ": typ, "phase": phase, "w": w}
        s = sites[k]
        s["n"] += 1
        s["ops"][op] += 1
        s["blens"].add(blen)

    # group by (opcode, exit code)
    groups = defaultdict(list)
    for k, s in sites.items():
        primary = max(s["ops"].items(), key=lambda x: x[1])[0]
        groups[(primary, k[4])].append((k, s))

    print(f"{os.path.basename(path)}: {len(results)} raw, {len(sites)} unique sites, "
          f"{len(groups)} (op,exit) groups\n")
    for (op, code), lst in sorted(groups.items(), key=lambda x: (-len(x[1]))):
        if want_op is not None and op != want_op:
            continue
        if want_code is not None and code != want_code:
            continue
        ex = lst[0][1]["exitname"]
        blens = sorted({b for _, s in lst for b in s["blens"] if b is not None})
        print(f"### op={opname(op):<46} exit={code:<6} {ex[:40]:<40} "
              f"sites={len(lst):<4} bodybits={blens[:6]}{'...' if len(blens) > 6 else ''}")
        for k, s in sorted(lst, key=lambda x: (x[0][2], x[0][3])):
            meth, inst, cell, off, _ = k
            print(f"      m{meth:<3} {inst:<16} cell={cell} off={off:<6} paths={s['n']}")
        if full:
            w = lst[0][1]["w"]
            print("      witness:", json.dumps({kk: vv for kk, vv in (w or {}).items()
                                                if kk not in ("msgBody", "srcAddress")}, indent=1)[:600])
            print("      body bits:", ((w or {}).get("msgBody") or {}).get("data", "")[:200])
        print()

if __name__ == "__main__":
    main()
