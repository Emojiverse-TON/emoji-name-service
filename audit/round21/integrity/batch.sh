#!/usr/bin/env bash
# R21 · REGRESSION-INTEGRITY — run a list of mutations back to back, unattended.
#   batch.sh M1-escrow-outbid-short M4-wipe-on-transfer ...
# Appends a one-line verdict per mutation to /tmp/r21int/out/BATCH.tsv and leaves
# per-file JSON for diff-results.mjs. Always resets the mirror at the end.
set -uo pipefail
REPO=/home/claude/emojins/emoji-ns-backend
D="$REPO/audit/round21/integrity"
OUT=/tmp/r21int/out
mkdir -p "$OUT"

for MUT in "$@"; do
  echo "=== $(date -u +%H:%M:%S) $MUT" >> "$OUT/BATCH.log"
  rm -f "$OUT/$MUT.meta.json"
  bash "$D/run.sh" "$MUT" >> "$OUT/BATCH.log" 2>&1
  # A mutation that did not APPLY or did not COMPILE writes no meta.json. Without
  # this guard it lands in the table as "0 newly red", i.e. indistinguishable
  # from a suite that failed to catch a real break — which is how M17's
  # non-compiling first draft was nearly reported as a finding.
  if [ ! -f "$OUT/$MUT.meta.json" ]; then
    printf '%s\t*** MUTATE-FAIL — no build, result INVALID ***\n' "$MUT" >> "$OUT/BATCH.tsv"
    echo "--- $MUT MUTATE-FAIL" >> "$OUT/BATCH.log"
    continue
  fi
  # tags = basename of each audit test + 'plain' if any tests/ file is present
  mapfile -t T < <(node "$D/mutate.mjs" tests "$MUT")
  tags=()
  for t in "${T[@]}"; do
    case "$t" in
      audit/*) tags+=("$(basename "$t" .spec.ts)") ;;
      *) tags+=("plain") ;;
    esac
  done
  # dedupe
  mapfile -t tags < <(printf '%s\n' "${tags[@]}" | awk '!x[$0]++')
  V=$(node "$D/diff-results.mjs" "$MUT" "${tags[@]}" 2>&1)
  echo "$V" > "$OUT/$MUT.verdict.txt"
  printf '%s\t%s\n' "$MUT" "$(printf '%s' "$V" | tail -2 | tr '\n' ' ' | tr -s ' ')" >> "$OUT/BATCH.tsv"
  echo "--- $MUT done" >> "$OUT/BATCH.log"
done
node "$D/mutate.mjs" reset > /dev/null 2>&1
echo "BATCH COMPLETE $(date -u +%H:%M:%S)" >> "$OUT/BATCH.log"
