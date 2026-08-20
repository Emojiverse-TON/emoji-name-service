#!/usr/bin/env bash
# run-driven.sh -- TSA round 21: re-run of the round-8 method on the CURRENT bytecode.
#
# Round 8 (docs/TSA_ROUND8.md, 2026-07-30) analysed:
#     registrar 02D581789F2B2251  collection 94C259AAB7939635
#     item      CE3DE1F68A52A34A  resolver   80F5745235B51CAD
# Three of those four have since moved:
#     registrar DF6B8A11047069C7  collection FAFF3635BB85F94E
#     item      9E9F0B3791770749  resolver   80F5745235B51CAD (unchanged)
# so every round-8 number except the resolver's is stale.
#
# Method is deliberately identical to scripts/tsa-round8.sh so the numbers are
# comparable: DRIVEN c4 from scripts/tsa-state.ts, --timeout 300, --solver-timeout 3.
# Modes E and F are new -- round 8 ran receivers only.
#
#   npx tsx scripts/tsa-state.ts /tmp/tsa/state21     # driven c4, current build
#   bash audit/round21/tsa/run-driven.sh [D E F]
#
# D  receivers, driven c4                (directly comparable to round 8)
# E  + get-methods (--analyze-all-methods)          NEW
# F  bounced inputs (--analyze-bounced-messages)    NEW

set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
JAR="${TSA_JAR:-/tmp/tsa/tsa-cli.jar}"
STATE="${TSA_STATE:-/tmp/tsa/state21}"
TMO="${TSA_TIMEOUT:-300}"
TIMINGS="$HERE/logs/timings-driven.tsv"
mkdir -p "$HERE/sarif" "$HERE/logs"

declare -A FLAGS=([D]="" [E]="--analyze-all-methods" [F]="--analyze-bounced-messages")

MODES=("$@"); [ ${#MODES[@]} -eq 0 ] && MODES=(D E F)
[ -f "$TIMINGS" ] || printf "mode\tcontract\twall_s\texit\tresults\tcell_underflow\tuser_error\tother\n" > "$TIMINGS"

for mode in "${MODES[@]}"; do
  for pair in "emoji_registrar_v4:registrar" "emoji_nft_collection:collection" \
              "emoji_nft_item:item" "emoji_resolver_v2:resolver"; do
    code="${pair%%:*}"; state="${pair##*:}"
    c4="$STATE/$state-real.boc"
    [ -f "$c4" ] || { echo "!! no driven c4 for $state -- run scripts/tsa-state.ts"; continue; }
    out="$HERE/sarif/$code.$mode.sarif"; log="$HERE/logs/${code}.${mode}.log"
    [ -s "$out" ] && { echo "have  $mode/$code"; continue; }

    DATA=$(od -An -tx1 -v "$c4" | tr -d ' \n')
    echo ">>> $mode $code  (driven c4 ${#DATA} hex chars, timeout ${TMO}s)"
    s=$(date +%s)
    # shellcheck disable=SC2086
    timeout $((TMO+300)) java -Xmx4g -jar "$JAR" boc -i "$HERE/boc/$code.boc" -d "$DATA" -o "$out" \
        --timeout "$TMO" --solver-timeout 3 --continue-on-contract-exception ${FLAGS[$mode]} \
        > "$log" 2>&1
    rc=$?; e=$(( $(date +%s) - s ))
    read -r n cu ue ot < <(python3 - "$out" <<'PY'
import json,sys,collections
try:
    d=json.load(open(sys.argv[1])); rs=d["runs"][0].get("results",[])
except Exception:
    print("ERR ERR ERR ERR"); raise SystemExit
c=collections.Counter(r.get("ruleId","?") for r in rs)
print(len(rs), c.get("cell-underflow",0), c.get("user-defined-error",0),
      sum(v for k,v in c.items() if k not in ("cell-underflow","user-defined-error")))
PY
)
    printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n" "$mode" "$code" "$e" "$rc" "$n" "$cu" "$ue" "$ot" >> "$TIMINGS"
    echo "    ${e}s rc=$rc  results=$n {cell-underflow:$cu, user-defined-error:$ue, other:$ot}"
  done
done
echo "DRIVEN DONE"
