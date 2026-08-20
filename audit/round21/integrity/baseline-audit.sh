#!/usr/bin/env bash
# R21 · baseline the audit/ pinning files ONE AT A TIME, so a slow outlier does
# not block the rest. audit/round17/authz/A_registrar_matrix.spec.ts is excluded:
# it costs ~10 min a run (38 opcodes x 10 principals over a rich state) and is
# driven by hand for M2 only.
set -uo pipefail
REPO=/home/claude/emojins/emoji-ns-backend
H="$REPO/audit/round21/integrity/mutate.mjs"
OUT=/tmp/r21int/out
cd /tmp/r21int/mutrepo || exit 1
node "$H" reset > /dev/null 2>&1
for t in $(node "$H" alltests | grep '^audit/'); do
  tag=$(basename "$t" .spec.ts)
  [ -f "$OUT/baseline.$tag.json" ] && { echo "skip $tag (have it)"; continue; }
  s=$(date +%s)
  timeout 900 npx vitest run --config "$(dirname "$t")/vitest.config.ts" \
    --reporter=json --outputFile="$OUT/baseline.$tag.json" "$t" > "$OUT/baseline.$tag.log" 2>&1
  rc=$?
  echo "rc=$rc $(( $(date +%s) - s ))s  $tag  $(grep -E '^ +Tests +' "$OUT/baseline.$tag.log" | tail -1 | tr -s ' ')"
done
echo "AUDIT BASELINE DONE"
