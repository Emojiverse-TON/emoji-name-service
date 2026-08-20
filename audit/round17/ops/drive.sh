#!/usr/bin/env bash
# R17 · OPERABILITY — background driver for the mutation campaign.
#   drive.sh baseline           run every pinning file on the PRISTINE mirror
#   drive.sh <mutation-id>...   apply each mutation in turn and run its pins
# Results land in /tmp/mutout/RESULTS.tsv as: id  testfile  rc  summary
set -uo pipefail
REPO=/home/claude/emojins/emoji-ns-backend
OUT=/tmp/mutout
mkdir -p "$OUT"
cd /tmp/mutrepo || exit 1
RES="$OUT/RESULTS.tsv"

runpins () {   # $1 = label, rest = test files
  local label="$1"; shift
  local files=("$@")
  local audit=() plain=()
  for t in "${files[@]}"; do
    case "$t" in audit/*) audit+=("$t");; *) plain+=("$t");; esac
  done
  if [ ${#plain[@]} -gt 0 ]; then
    local log="$OUT/$label.plain.log"
    timeout 2400 npx vitest run --config vitest.config.ts "${plain[@]}" > "$log" 2>&1
    local rc=$?
    printf '%s\t%s\t%s\t%s\n' "$label" "${plain[*]}" "$rc" \
      "$(grep -E '^ +Tests +' "$log" | tail -1 | tr -s ' ')" >> "$RES"
  fi
  for t in "${audit[@]}"; do
    local log="$OUT/$label.$(basename "$t").log"
    timeout 2400 npx vitest run --config "$(dirname "$t")/vitest.config.ts" "$t" > "$log" 2>&1
    local rc=$?
    printf '%s\t%s\t%s\t%s\n' "$label" "$t" "$rc" \
      "$(grep -E '^ +Tests +' "$log" | tail -1 | tr -s ' ')" >> "$RES"
  done
}

if [ "${1:-}" = "baseline" ]; then
  node "$REPO/audit/round17/ops/mutate.mjs" reset > /dev/null 2>&1
  mapfile -t ALL < <(node --input-type=module -e "import {MUTATIONS} from '$REPO/audit/round17/ops/mutate.mjs'; const s=new Set(); for(const m of Object.values(MUTATIONS)) m.tests.forEach(t=>s.add(t)); console.log([...s].join('\n'))")
  runpins BASELINE "${ALL[@]}"
  exit 0
fi

for MUT in "$@"; do
  META=$(node "$REPO/audit/round17/ops/mutate.mjs" "$MUT" 2>&1)
  if ! printf '%s' "$META" | head -c1 | grep -q '{'; then
    printf '%s\t-\tMUTATE-FAIL\t%s\n' "$MUT" "$META" >> "$RES"; continue
  fi
  printf '%s' "$META" > "$OUT/$MUT.meta.json"
  mapfile -t T < <(node --input-type=module -e "import {MUTATIONS} from '$REPO/audit/round17/ops/mutate.mjs'; console.log(MUTATIONS['$MUT'].tests.join('\n'))")
  runpins "$MUT" "${T[@]}"
done
node "$REPO/audit/round17/ops/mutate.mjs" reset > /dev/null 2>&1
