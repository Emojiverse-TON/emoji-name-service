#!/usr/bin/env bash
# tsa-drain.sh — the check that matters: "can anyone withdraw TONs".
#
# Three runs, and the third is the one that makes the first two mean anything:
#
#   1. drain-check vs the PRODUCTION BoC.   Truncated at SHA256U (see
#      scripts/tsa-audit.sh rule 2), so a 0 here covers the auction/escrow paths
#      but not the issuance paths.
#   2. drain-check vs the AUDIT-STUB BoC.   The hash binding is removed, which
#      gives the attacker strictly MORE power (any bytes for any nameHash), so
#      no-drain on the stub implies no-drain on the shipped contract. No states
#      are dropped, so the issuance paths are covered too. NEVER DEPLOY THIS BUILD.
#   3. CONTROL vs the same stub, predicate loosened from `value > initial_value`
#      to `value > 0`. This MUST report 1. If it reports 0 the harness is not
#      reaching the code and runs 1 and 2 are worthless.
#
# Last measured, on the final V7 tree:
#      production   0 results   (3 states dropped at SHA256U)
#      audit stub   0 results   (0 dropped)
#      control      1 result    <- harness confirmed live
#
# Prerequisites: build/tsa6/ populated by scripts/tsa-state.ts and the checkers
# compiled from the ton-ai-audit-skill sources with @ton-community/func-js
# (already a transitive dependency — func/fift are NOT needed).
set -uo pipefail
cd "$(dirname "$0")/.."
J="${TSA_JAR:-$HOME/.tsa/tsa-cli-v0.5.3.jar}"
OUT="${TSA_OUT:-build/tsa6}"

META="$OUT/registrar-real.meta.json"
[ -f "$META" ] || { echo "run: npx tsx scripts/tsa-state.ts $OUT"; exit 1; }
ADDR=$(node -e "process.stdout.write(require('./$META').rawAddress)")
BAL=$(node -e "process.stdout.write(require('./$META').balanceNano)")

run() {
  local n=$1 ch=$2 c=$3
  timeout 1200 java -jar "$J" custom-checker-compiled --checker "$ch" -c "$c" \
    -d "$OUT/registrar-real.boc" -b "$BAL" -a "$ADDR" \
    -o "$OUT/$n.sarif" --timeout 600 --solver-timeout 3 --continue-on-contract-exception \
    --stop-when-exit-codes-found 1000 > "$OUT/$n.log" 2>&1
  node -e "
    const s=JSON.parse(require('fs').readFileSync('$OUT/$n.sarif','utf8'));
    const rs=(s.runs||[]).flatMap(r=>r.results||[]);
    const b={}; for(const r of rs) b[r.ruleId||'?']=(b[r.ruleId||'?']||0)+1;
    const drops=require('child_process').execSync(\"grep -c 'dropping the state' $OUT/$n.log || true\").toString().trim();
    console.log('$n:'.padEnd(22), rs.length, 'results', JSON.stringify(b), ' states dropped:', drops);
  "
}

run drain-production "$OUT/drain-check.boc" "$OUT/registrar.boc"
run drain-auditstub  "$OUT/drain-check.boc" "$OUT/registrar-stub.boc"
run control-auditstub "$OUT/drain-any.boc"  "$OUT/registrar-stub.boc"

echo
echo "The control line MUST be non-zero. If it is 0, ignore the other two."
