#!/usr/bin/env python3
"""Map TVM method ids back to get-method names, and break arithmetic findings down by method.

TON derives a get-method id as (crc16_xmodem(name) & 0xffff) | 0x10000.
`--analyze-all-methods` reports findings against numeric ids, so without this the
output is unreadable.

Usage: python3 methods.py <sarif> [contract.tolk ...]
"""
import json, sys, os, re, collections
from triage import parse_msg, key_of

def crc16_xmodem(data: bytes) -> int:
    crc = 0
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc

def method_id(name: str) -> int:
    return (crc16_xmodem(name.encode()) & 0xFFFF) | 0x10000

BUILTIN = {0: "recv_internal", -1: "recv_external", -2: "run_ticktock",
           65535: "(main)", 85143: "seqno", 78748: "get_public_key",
           106029: "get_data", 107145: "get_meaningful_data"}

def build_map(tolk_paths):
    m = dict(BUILTIN)
    pat = re.compile(r"^\s*get\s+fun\s+(\w+)\s*\(", re.M)
    pat2 = re.compile(r"^\s*get\s+(\w+)\s*\(", re.M)
    for p in tolk_paths:
        src = open(p).read()
        for mm in list(pat.finditer(src)) + list(pat2.finditer(src)):
            n = mm.group(1)
            m.setdefault(method_id(n), n)
    return m

def main():
    sarif = sys.argv[1]
    tolks = sys.argv[2:]
    if not tolks:
        here = os.path.dirname(os.path.abspath(__file__))
        cdir = os.path.abspath(os.path.join(here, "..", "..", "..", "contracts"))
        tolks = [os.path.join(cdir, f) for f in os.listdir(cdir) if f.endswith(".tolk")]
    names = build_map(tolks)

    d = json.load(open(sarif))
    rs = d["runs"][0].get("results", [])
    per = collections.defaultdict(lambda: collections.defaultdict(
        lambda: {"paths": 0, "sites": set(), "insts": collections.Counter()}))
    for r in rs:
        _, code, _, _ = parse_msg(r)
        k = key_of(r)
        meth, inst, cell, off = k
        try:
            mid = int(meth)
        except ValueError:
            mid = None
        rid = r.get("ruleId", "?")
        e = per[mid][rid]
        e["paths"] += 1
        e["sites"].add((cell, off, inst))
        e["insts"][inst] += 1

    print(f"{os.path.basename(sarif)}: {len(rs)} results\n")
    ARITH = ("integer-overflow", "integer-out-of-range", "cell-overflow")
    for mid in sorted(per, key=lambda x: (x is None, x)):
        nm = names.get(mid, f"?id={mid}")
        buckets = per[mid]
        tot = sum(b["paths"] for b in buckets.values())
        flag = "  <-- ARITHMETIC" if any(r in buckets for r in ARITH) else ""
        print(f"method {str(mid):>8}  {nm:<28} paths={tot}{flag}")
        for rid, b in sorted(buckets.items(), key=lambda x: -x[1]["paths"]):
            mark = "*" if rid in ARITH else " "
            print(f"   {mark} {rid:<24} paths={b['paths']:<5} sites={len(b['sites']):<4} "
                  f"insts={dict(b['insts'].most_common(6))}")
        print()

if __name__ == "__main__":
    main()
