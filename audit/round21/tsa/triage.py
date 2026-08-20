#!/usr/bin/env python3
"""Aggregate TSA SARIF output into unique defect sites.

TSA emits one SARIF result per *failing execution path*, so a single bad
instruction shows up hundreds of times with different concrete inputs.
Dedupe by (method, exit code, instruction, cellHash+offset) to get the
real count of distinct defect sites, keeping one witness input each.

Usage: python3 triage.py [sarif/*.sarif]
"""
import json, sys, glob, os, re
from collections import defaultdict

def load(path):
    with open(path) as f:
        return json.load(f)

def key_of(res):
    loc = (res.get("locations") or [{}])[0]
    ll = (loc.get("logicalLocations") or [{}])[0]
    props = ll.get("properties", {}) or {}
    pos = props.get("position", {}) or {}
    return (
        ll.get("decoratedName", "?"),                 # method id
        props.get("inst", "?"),                       # TVM instruction
        pos.get("cellHashHex", "?")[:16],             # code cell
        pos.get("offset", -1),                        # bit offset in cell
    )

EXIT_RE = re.compile(r"exit=(.*?), exit code: (-?\d+), type=(\w+), phase=(\w+)")
# user-defined errors carry no type= field:
#   TvmFailure(exit=TVM user defined error with exit code 401, phase=TvmComputePhase)
USER_RE = re.compile(r"exit=TVM user defined error with exit code (-?\d+), phase=(\w+)")

def parse_msg(res):
    t = (res.get("message") or {}).get("text", "")
    m = EXIT_RE.search(t)
    if m:
        return m.group(1), int(m.group(2)), m.group(3), m.group(4)
    m = USER_RE.search(t)
    if m:
        return "user defined error", int(m.group(1)), "UserDefinedError", m.group(2)
    return t, None, "?", "?"

def main(paths):
    grand = {}
    for p in sorted(paths):
        try:
            d = load(p)
        except Exception as e:
            print(f"!! {p}: {e}")
            continue
        results = d["runs"][0].get("results", [])
        sites = defaultdict(lambda: {"n": 0, "witness": None})
        for r in results:
            exitname, code, typ, phase = parse_msg(r)
            k = key_of(r) + (code, exitname, typ, phase, r.get("level"))
            s = sites[k]
            s["n"] += 1
            if s["witness"] is None:
                s["witness"] = (r.get("properties") or {}).get("usedParameters")
        name = os.path.basename(p)
        grand[name] = (len(results), sites)

        print(f"\n{'='*100}\n{name}: {len(results)} raw results -> {len(sites)} unique sites")
        # group by exit code for the summary
        bycode = defaultdict(lambda: {"sites": 0, "paths": 0, "insts": set(), "methods": set()})
        for k, v in sites.items():
            meth, inst, cell, off, code, exitname, typ, phase, level = k
            b = bycode[(code, exitname, typ, phase, level)]
            b["sites"] += 1; b["paths"] += v["n"]
            b["insts"].add(inst); b["methods"].add(meth)
        for (code, exitname, typ, phase, level), b in sorted(bycode.items(), key=lambda x: -x[1]["sites"]):
            print(f"  exit {str(code):>4} {exitname:<34} {typ:<18} {level:<7} "
                  f"sites={b['sites']:<4} paths={b['paths']:<6} methods={sorted(b['methods'])} "
                  f"insts={sorted(b['insts'])}")
    return grand

if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        here = os.path.dirname(os.path.abspath(__file__))
        args = glob.glob(os.path.join(here, "sarif", "*.sarif"))
    main(args)
