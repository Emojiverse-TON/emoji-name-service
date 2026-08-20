#!/usr/bin/env bash
# R21 · REGRESSION-INTEGRITY — drive one mutation and record whether its pins go red.
#   run.sh baseline            compile pristine, run every pinning file, record
#   run.sh <mutation-id>       compile the mutant, run only that mutation's pins
# Runs OUTSIDE the repo tree, in /tmp/r21int/mutrepo. Results in /tmp/r21int/out/.
set -uo pipefail
REPO=/home/claude/emojins/emoji-ns-backend
H="$REPO/audit/round21/integrity/mutate.mjs"
OUT=/tmp/r21int/out
mkdir -p "$OUT"
cd /tmp/r21int/mutrepo || exit 1

LABEL="$1"; shift || true

if [ "$LABEL" = "baseline" ]; then
  node "$H" reset > "$OUT/baseline.hashes.json" || { echo "BASELINE BUILD FAILED"; exit 2; }
  mapfile -t T < <(node "$H" alltests)
else
  META=$(node "$H" "$LABEL" 2>&1)
  case "$META" in '{'*) ;; *) echo "MUTATE-FAIL $LABEL :: $META"; exit 2;; esac
  printf '%s' "$META" > "$OUT/$LABEL.meta.json"
  if [ $# -gt 0 ]; then T=("$@"); else mapfile -t T < <(node "$H" tests "$LABEL"); fi
fi

# Group plain tests/ files into ONE vitest invocation; audit/ files each need
# their own config.
audit=(); plain=()
for t in "${T[@]}"; do case "$t" in audit/*) audit+=("$t");; *) plain+=("$t");; esac; done

run () {  # $1=config  $2=tag  rest=files
  local cfg="$1" tag="$2"; shift 2
  local log="$OUT/$LABEL.$tag.log"
  timeout 1800 npx vitest run --config "$cfg" --reporter=json --outputFile="$OUT/$LABEL.$tag.json" "$@" > "$log" 2>&1
  local rc=$?
  echo "  rc=$rc [$tag] $(grep -E '^ +Tests +' "$log" | tail -1 | tr -s ' ')"
}

echo "### $LABEL"
[ ${#plain[@]} -gt 0 ] && run vitest.config.ts plain "${plain[@]}"
for t in "${audit[@]}"; do
  run "$(dirname "$t")/vitest.config.ts" "$(basename "$t" .spec.ts)" "$t"
done
