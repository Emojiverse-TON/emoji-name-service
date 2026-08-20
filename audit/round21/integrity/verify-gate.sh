#!/usr/bin/env bash
# R21-I9 · DOES THE NEW CI GATE CATCH THE MUTATIONS THE OLD ONE MISSED?
#
# The R21 regression-integrity meta-audit found six mutations the `tests/**`-only
# gate did not catch. Five of them WERE caught by pins under `audit/`, which no CI
# step ran; one (M2, SetNftCollection admin-only) was caught by nothing anywhere.
# This script is the acceptance check for R21-I: re-drive those mutations against
# the CI gate as it now stands.
#
# It is deliberately NOT `npm run ci` per mutation — that is ~55 minutes each.
# It runs, for each mutation, the files that should catch it, USING THE GATE'S OWN
# CONFIGS, and separately asserts that each of those files is actually inside the
# gate (i.e. not in audit/quarantine.json). "Caught in CI" is the conjunction of
# those two facts, and both are checked.
#
#   bash audit/round21/integrity/verify-gate.sh            # all of them
#   bash audit/round21/integrity/verify-gate.sh M2 M5      # a subset
#
# Output: /tmp/r21ci/gate/VERDICT.tsv  plus per-run logs.
set -uo pipefail
REPO=/home/claude/emojins/emoji-ns-backend
MIRROR=/tmp/r21ci/gate/mutrepo
PRISTINE=/tmp/r21ci/gate/pristine
OUT=/tmp/r21ci/gate
mkdir -p "$OUT"

# --------------------------------------------------------------- catch sets
# file[:name-filter]  — the -t filter keeps a 13-minute file down to the test
# that actually pins the property, and is applied to the baseline identically.
declare -A CATCH=(
  [M2-authz-setnftcollection]="tests/RedTeam.spec.ts:every privileged op"
  [M5-r17-13-abort-clamp]="audit/round16/fixes/R16_1_clamp.spec.ts:A1 policy roll audit/round17/econ/D_escrowfuzz.spec.ts"
  [M6b-r17-3-nonce0-transfer]="audit/round18/item/A_adopt_and_nonce.spec.ts"
  [M14-r17-1-adopt-firstinit]="audit/round18/item/A_adopt_and_nonce.spec.ts tests/R11Operability.spec.ts:C6 operator mistake"
  [M15-r20-3-dns-alias]="audit/round19/conformance/T3_tep81_dns.spec.ts audit/round20/wallets/W1_acceptance.spec.ts"
  [M16-r20-1-transfer-floor]="audit/round20/wallets/W1_acceptance.spec.ts audit/round20/item/M1_mint_funding_and_rent.spec.ts"
  [M17-addr-none]="audit/round19/conformance/T5_null_getters.spec.ts audit/round18/item/B_tonapi_stack_and_dns.spec.ts"
  # P4 is not one of the six; it is the probe that proved R7Invariants was vacuous.
  # Re-driven here because R21-I5 rewrote that file's reachability guard.
  [P4-reveal-always-refused]="tests/R7Invariants.spec.ts"
)

MUTS=("$@")
[ ${#MUTS[@]} -eq 0 ] && MUTS=(M2-authz-setnftcollection M5-r17-13-abort-clamp \
  M6b-r17-3-nonce0-transfer M14-r17-1-adopt-firstinit M15-r20-3-dns-alias \
  M16-r20-1-transfer-floor M17-addr-none P4-reveal-always-refused)

# --------------------------------------------------------------- mirror
if [ ! -d "$MIRROR/node_modules" ]; then
  echo ">>> building the mirror at $MIRROR (this runs OUTSIDE the repo tree)"
  rm -rf "$MIRROR" "$PRISTINE"; mkdir -p "$MIRROR"
  tar -C "$REPO" --exclude=node_modules --exclude=.git -cf - . | tar -C "$MIRROR" -xf -
  ln -s "$REPO/node_modules" "$MIRROR/node_modules"
  cp -r "$REPO/contracts" "$PRISTINE"
fi

run_set () {           # $1 = label   rest = "file[:filter]" entries
  local label="$1"; shift
  for entry in "$@"; do
    local file="${entry%%:*}" filt="" tag
    [[ "$entry" == *:* ]] && filt="${entry#*:}"
    tag=$(basename "$file" .spec.ts)
    local cfg=vitest.config.ts
    [[ "$file" == audit/* ]] && cfg=vitest.audit.config.ts
    local args=(run --config "$cfg" --reporter=json --outputFile="$OUT/$label.$tag.json" "$file")
    [ -n "$filt" ] && args+=(-t "$filt")
    ( cd "$MIRROR" && timeout 2400 npx vitest "${args[@]}" ) > "$OUT/$label.$tag.log" 2>&1
    echo "    [$tag] rc=$? $(grep -E '^ +Tests +' "$OUT/$label.$tag.log" | tail -1 | tr -s ' ')"
  done
}

# --------------------------------------------------------------- baseline
BASE_SET=$(for m in "${MUTS[@]}"; do echo "${CATCH[$m]}"; done | tr ' ' '\n' | grep . | sort -u)
# NOTE the entries carry ':filter' with spaces, so re-derive them per mutation
echo ">>> PRISTINE baseline"
( cd "$MIRROR" && MUT_ROOT="$MIRROR" MUT_PRISTINE="$PRISTINE" node "$REPO/audit/round21/integrity/mutate.mjs" reset ) \
  > "$OUT/baseline.hashes.json" 2>&1 || { echo "BASELINE BUILD FAILED"; cat "$OUT/baseline.hashes.json"; exit 2; }
cat "$OUT/baseline.hashes.json"
declare -A DONE=()
for m in "${MUTS[@]}"; do
  read -r -a ENTRIES <<< "${CATCH[$m]}"
  # re-join entries that were split on the space inside a -t filter
  joined=(); cur=""
  for e in "${ENTRIES[@]}"; do
    if [[ "$e" == *.spec.ts* ]]; then [ -n "$cur" ] && joined+=("$cur"); cur="$e"; else cur="$cur $e"; fi
  done
  [ -n "$cur" ] && joined+=("$cur")
  for e in "${joined[@]}"; do
    key=$(basename "${e%%:*}" .spec.ts)
    [ -n "${DONE[$key]:-}" ] && continue
    DONE[$key]=1
    run_set baseline "$e"
  done
done

# --------------------------------------------------------------- mutants
printf 'mutation\tnewly_red\tverdict\tin_gate\n' > "$OUT/VERDICT.tsv"
for m in "${MUTS[@]}"; do
  echo ">>> $m"
  ( cd "$MIRROR" && MUT_ROOT="$MIRROR" MUT_PRISTINE="$PRISTINE" \
    node "$REPO/audit/round21/integrity/mutate.mjs" "$m" ) > "$OUT/$m.meta.json" 2>&1
  if ! head -c1 "$OUT/$m.meta.json" | grep -q '{'; then
    printf '%s\t-\t*** MUTATE/COMPILE FAILED — result INVALID ***\t-\n' "$m" >> "$OUT/VERDICT.tsv"
    cat "$OUT/$m.meta.json"; continue
  fi
  read -r -a ENTRIES <<< "${CATCH[$m]}"
  joined=(); cur=""
  for e in "${ENTRIES[@]}"; do
    if [[ "$e" == *.spec.ts* ]]; then [ -n "$cur" ] && joined+=("$cur"); cur="$e"; else cur="$cur $e"; fi
  done
  [ -n "$cur" ] && joined+=("$cur")
  tags=()
  for e in "${joined[@]}"; do run_set "$m" "$e"; tags+=("$(basename "${e%%:*}" .spec.ts)"); done

  # is every catching file actually INSIDE the gate?
  gate=IN
  for e in "${joined[@]}"; do
    f="${e%%:*}"
    if [[ "$f" == audit/* ]] && node -e "
      const q=require('$REPO/audit/quarantine.json');
      process.exit(q.files['$f'] ? 0 : 1);"; then gate="QUARANTINED:$f"; fi
  done

  V=$(OUT_DIR="$OUT" node "$REPO/audit/round21/integrity/diff-gate.mjs" "$m" "${tags[@]}")
  echo "$V" | tee "$OUT/$m.verdict.txt"
  red=$(printf '%s' "$V" | grep -oP 'TOTAL newly-red \K[0-9]+' | tail -1)
  verdict=$([ "${red:-0}" -gt 0 ] && echo "CAUGHT" || echo "*** NOT CAUGHT ***")
  printf '%s\t%s\t%s\t%s\n' "$m" "${red:-0}" "$verdict" "$gate" >> "$OUT/VERDICT.tsv"
done

( cd "$MIRROR" && MUT_ROOT="$MIRROR" MUT_PRISTINE="$PRISTINE" \
  node "$REPO/audit/round21/integrity/mutate.mjs" reset ) > /dev/null 2>&1
echo; column -t -s$'\t' "$OUT/VERDICT.tsv"
