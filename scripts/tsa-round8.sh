#!/usr/bin/env bash
# tsa-round8.sh — TON Symbolic Analyzer over the ROUND-8 bytecode.
#
# Round 8 moved three of the four contracts:
#   emoji_registrar_v4    R8-3/R8-4 confusable byte ranges, R8-7 renewal push
#   emoji_nft_collection  R8-1 dnsresolve stub + DNS pointer, R8-6 handover clear
#   emoji_resolver_v2     R8-2 dead-entry drop
# so every prior TSA result is stale. This re-runs it.
#
#   npx tsx scripts/tsa-state.ts build/tsa8    # driven c4 from the CURRENT build
#   scripts/tsa-round8.sh
#
# TSA is the engine behind espritoxyz/ton-ai-audit-skill (tonsec.dev). It is
# symbolic execution over the COMPILED BoC, so it applies to a Tolk project.
#
# THE TWO RULES THAT DECIDE WHETHER A RESULT MEANS ANYTHING
# ---------------------------------------------------------
# 1. STORAGE. Run without `-d` and c4 is unconstrained: TSA reports states no
#    real execution can reach. Run with PRISTINE deploy c4 and most branches are
#    unreachable by construction — that is what produced round 6's misleading
#    "2 results". Use DRIVEN c4 from scripts/tsa-state.ts, which exports the
#    state of a real stack: names issued, revenue accrued, resolvers wired, and a
#    live singles lot holding a 500 GRAM custodied bid.
#
# 2. CONTROLS. A drain check that reports 0 is worthless unless a harness that
#    CAN report non-zero does. Every drain line below is paired with a positive
#    control on the same contract and the same state. If a control reads 0, throw
#    the line above it away.
#
# Deliberately does NOT run `npm run build`, so it is safe to run while other
# work reads build/*.boc.b64.
set -uo pipefail
cd "$(dirname "$0")/.."

J="${TSA_JAR:-$HOME/.tsa/tsa-cli-v0.5.3.jar}"
OUT="${TSA_OUT:-build/tsa8}"
TMO="${TSA_TIMEOUT:-300}"
[ -f "$J" ] || { echo "TSA jar not found at $J — npm i tsa-installer && npx tsa-installer install"; exit 1; }
[ -f "$OUT/registrar-real.boc" ] || { echo "no driven c4 — run: npx tsx scripts/tsa-state.ts $OUT"; exit 1; }

for c in emoji_registrar_v4 emoji_nft_collection emoji_nft_item emoji_resolver_v2; do
  node -e "require('fs').writeFileSync('$OUT/$c.boc', Buffer.from(require('fs').readFileSync('build/$c.boc.b64','utf8').trim(),'base64'))"
done

summarise() {
  node -e "
    const fs=require('fs');
    if(!fs.existsSync('$1')){console.log('   (no sarif — timed out or crashed)');process.exit(0)}
    const s=JSON.parse(fs.readFileSync('$1','utf8'));
    const rs=(s.runs||[]).flatMap(r=>r.results||[]);
    const b={}; for(const r of rs) b[r.ruleId||'?']=(b[r.ruleId||'?']||0)+1;
    console.log('   ' + String(rs.length).padStart(4) + ' results ' + JSON.stringify(b));
  "
}

echo "=== standard analysis, DRIVEN storage (timeout ${TMO}s each) ==="
for pair in "emoji_registrar_v4:registrar" "emoji_nft_collection:collection" \
            "emoji_nft_item:item" "emoji_resolver_v2:resolver"; do
  code="${pair%%:*}"; state="${pair##*:}"
  DATA=$(node -e "process.stdout.write(require('fs').readFileSync('$OUT/$state-real.boc').toString('hex'))")
  echo "--- $code"
  timeout $((TMO+120)) java -jar "$J" boc -i "$OUT/$code.boc" -d "$DATA" -o "$OUT/boc-$state.sarif" \
      --timeout "$TMO" --solver-timeout 3 --continue-on-contract-exception >/dev/null 2>&1
  summarise "$OUT/boc-$state.sarif"
done

echo
echo "=== drain-check + positive control ==="
for f in drain-check.boc drain-any.boc; do
  [ -f "$OUT/$f" ] || cp "build/tsa7/$f" "$OUT/$f" 2>/dev/null || cp "build/tsa6/$f" "$OUT/$f" 2>/dev/null
done
[ -f "$OUT/drain-check.boc" ] || { echo "  checkers missing — copy build/tsa6/drain-*.boc"; exit 0; }

drain() { # label checker contract state
  local label=$1 ch=$2 code=$3 state=$4
  local addr bal
  addr=$(node -e "process.stdout.write(require('./$OUT/$state-real.meta.json').rawAddress)")
  bal=$(node -e "process.stdout.write(require('./$OUT/$state-real.meta.json').balanceNano)")
  timeout $((TMO+120)) java -jar "$J" custom-checker-compiled --checker "$ch" -c "$OUT/$code.boc" \
      -d "$OUT/$state-real.boc" -b "$bal" -a "$addr" -o "$OUT/$label.sarif" \
      --timeout "$TMO" --solver-timeout 3 --continue-on-contract-exception \
      --stop-when-exit-codes-found 1000 > "$OUT/$label.log" 2>&1
  printf '%-26s' "$label"
  summarise "$OUT/$label.sarif"
}

drain drain-registrar    "$OUT/drain-check.boc" emoji_registrar_v4   registrar
drain control-registrar  "$OUT/drain-any.boc"   emoji_registrar_v4   registrar
drain drain-collection   "$OUT/drain-check.boc" emoji_nft_collection collection
drain control-collection "$OUT/drain-any.boc"   emoji_nft_collection collection
drain drain-resolver     "$OUT/drain-check.boc" emoji_resolver_v2    resolver
drain control-resolver   "$OUT/drain-any.boc"   emoji_resolver_v2    resolver

cat <<'EOF'

READING THIS
  A control line MUST be non-zero. A zero from a harness that cannot produce a
  one means nothing.
  TSA v0.5.3 does not implement TvmAppCryptoSha256uInst, so paths behind the
  registrar's `s.bitsHash() == nameHash` check are cut short — the issuance path
  is UNDER-covered here and its coverage comes from the sandbox suite instead.
EOF
