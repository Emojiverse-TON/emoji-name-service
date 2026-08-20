#!/usr/bin/env bash
# R17 · OPERABILITY — drive one mutation end to end and record whether the pins go red.
#   audit/round17/ops/run-mutations.sh <mutation-id> [extra vitest args]
# Runs OUTSIDE the repo tree, in /tmp/mutrepo.
set -uo pipefail
MUT="$1"; shift || true
REPO=/home/claude/emojins/emoji-ns-backend
OUT=/tmp/mutout
mkdir -p "$OUT"
cd /tmp/mutrepo || exit 1

META=$(node "$REPO/audit/round17/ops/mutate.mjs" "$MUT" 2>&1)
if ! echo "$META" | head -c1 | grep -q '{'; then
  echo "MUTATION-FAILED $MUT :: $META"; exit 2
fi
echo "$META" > "$OUT/$MUT.meta.json"
TESTS=$(node -e "const m=require('$REPO/audit/round17/ops/mutate.mjs'.replace(/\.mjs$/,'.mjs'));" 2>/dev/null; \
        node --input-type=module -e "import {MUTATIONS} from '$REPO/audit/round17/ops/mutate.mjs'; console.log(MUTATIONS['$MUT'].tests.join(' '))")
echo "== $MUT =="
echo "   hashes: $(echo "$META" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(Object.entries(j.hashes).filter(([k])=>/registrar|item|collection/.test(k)).map(([k,v])=>k.replace('emoji_','')+'='+v).join(' '))})")"
echo "   tests : $TESTS"

for t in $TESTS; do
  case "$t" in
    audit/*) CFG="$(dirname "$t")/vitest.config.ts" ;;
    *)       CFG="vitest.config.ts" ;;
  esac
  LOG="$OUT/$MUT.$(basename "$t").log"
  timeout 1500 npx vitest run --config "$CFG" "$t" "$@" > "$LOG" 2>&1
  RC=$?
  SUM=$(grep -E "^ +Tests +" "$LOG" | tail -1)
  echo "   [$t] rc=$RC  $SUM"
done
