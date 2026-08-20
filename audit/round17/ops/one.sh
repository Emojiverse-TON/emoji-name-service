#!/usr/bin/env bash
# R17 · run ONE mutation and report whether its pins went red.
#   one.sh <mutation-id>  [override test files...]
set -uo pipefail
REPO=/home/claude/emojins/emoji-ns-backend
OUT=/tmp/mutout; mkdir -p "$OUT"
cd /tmp/mutrepo || exit 1
MUT="$1"; shift
META=$(node "$REPO/audit/round17/ops/mutate.mjs" "$MUT" 2>&1)
case "$META" in '{'*) ;; *) echo "MUTATE-FAIL $MUT :: $META"; exit 2;; esac
HASH=$(printf '%s' "$META" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('reg='+j.hashes.emoji_registrar_v4+' col='+j.hashes.emoji_nft_collection+' item='+j.hashes.emoji_nft_item)})")
if [ $# -gt 0 ]; then T=("$@"); else
  mapfile -t T < <(node --input-type=module -e "import {MUTATIONS} from '$REPO/audit/round17/ops/mutate.mjs'; console.log(MUTATIONS['$MUT'].tests.join('\n'))")
fi
echo "### $MUT   $HASH"
audit=(); plain=()
for t in "${T[@]}"; do case "$t" in audit/*) audit+=("$t");; *) plain+=("$t");; esac; done
if [ ${#plain[@]} -gt 0 ]; then
  timeout 540 npx vitest run --config vitest.config.ts "${plain[@]}" > "$OUT/$MUT.plain.log" 2>&1
  echo "  rc=$? [tests/] $(grep -E '^ +Tests +' "$OUT/$MUT.plain.log" | tail -1 | tr -s ' ')"
  grep -E "^ +× " "$OUT/$MUT.plain.log" | head -12 | sed 's/^/     RED /'
fi
for t in "${audit[@]}"; do
  timeout 540 npx vitest run --config "$(dirname "$t")/vitest.config.ts" "$t" > "$OUT/$MUT.$(basename "$t").log" 2>&1
  echo "  rc=$? [$t] $(grep -E '^ +Tests +' "$OUT/$MUT.$(basename "$t").log" | tail -1 | tr -s ' ')"
  grep -E "^ +× " "$OUT/$MUT.$(basename "$t").log" | head -12 | sed 's/^/     RED /'
done
