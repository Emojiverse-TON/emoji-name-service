#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# repo-sync-check.sh — is the working repo on the R25 shipping tree?
#
# READ ONLY. Compares your repo against the sha256 of every file in the
# r25-prelaunch-cleanup archive (the authoritative superset; r25-elegant-fix is
# a subset of it and differs only in the audit write-up).
#
#   bash repo-sync-check.sh                       # report only
#   ARCHIVE=~/r25-cleanup bash repo-sync-check.sh # also print the cp commands
#
# Run from the root of emoji-ns-backend.
#
# WHY THIS EXISTS: preflight reported "31/31 passed, 0 FAIL, deployment is
# coherent" against a registrar carrying policyHash 0x99 — a value from an
# auction test fixture. H-9 and H-10, the two checks that would have caught it,
# were added after that checkout. A preflight that cannot see the policy is the
# R16 finding that stayed open for nine rounds, and it blessed a broken
# deployment on a live node today.
# ---------------------------------------------------------------------------
set -u
ARCHIVE="${ARCHIVE:-}"
SAME=0; DIFF=0; MISS=0

MANIFEST="
02c77c637efb56bab11f9a2c8f457c612c89de368e01bb88eff32a006d4961d4  audit/round16/offchain/deployTrust.spec.ts
7ec28166b29a31e671ce8d1a167cd11241fc37f51d6e13a2f3cb8f6f4ddb63df  audit/round25/L10_zone_vs16_agreement.spec.ts
64c36228f335fbee09eb95543733bf98dcaca08c8037caf7749cf125ba64fba4  audit/round25/L8_policy_binding.spec.ts
c4639f4f0491957ec214e092584c50980defdb38b8778cdb941699a873a3053a  docs/FRONTEND_TOUCHPOINTS.md
7b6e112a7ef64d6eccdd91aa37946f0731c41de6c8114e84e395ad643acf269a  integration/emojiZone.ts
17c54b72a01430281f6331548a120624da78f04cbedcd00c705abdb644ef7bd7  scripts/localnet-name.ts
c0a881c06c74774571925ebeaa2c080b19cafea8340e449a17902bc56d4efc19  scripts/preflightCore.ts
1902f2c3cac6bf50f72de4c030d502d3e2511128b71679bdff7cb3d3a58a9102  scripts/r16-auction-checks.ts
89c49b1967858c945e6271cd994969d8a6eebae969453858840a7544ad3e582b  scripts/r16-localnet-checks.ts
305f48c3c6c3594b03945c8557e607e0457c157b1fd4ff9daa8ffc0fdbc02933  scripts/r16-nft-checks.ts
79f1c6f0a1aece8155e41b411361e22d7e032d82e2a1349849a0edbe0dccefbc  scripts/r16-records-checks.ts
3ddba029b634168335a7789192dd303857ddbf9924fedea6115ce650295ab334  scripts/r16-renewal-checks.ts
3770a4ac76860508fca87e347d5dd2d83b4de1d30ee5d791181237bb38448085  scripts/r16-revenue-checks.ts
e2f0d0da259f68340cda125d2ce2f2108c4fd62ff0601927a5cb9d830a078d68  tests/IntegrationDescriptor.spec.ts
a4b4c1ca73235af977f224f87b6370e029d6d8071e2e946b57ec7b72fda7767c  tests/R13LocalnetRehearsal.spec.ts
6e295d6271f613f5ac372ed802dea1f7dfc8acc6bfbbfd35b56c61a113f9d244  wrappers/EmojiNft.ts
ff0383a047f79fc61ba5a3eff0387cfdb7f28cfc5462cdf6dee8e3f4f53ccb0c  wrappers/EmojiRegistrarV4.ts
"

printf '\n\033[1m── R25 shipping tree vs this repo\033[0m\n\n'
TOFIX=""
while read -r WANT PATHF; do
  [ -z "${WANT:-}" ] && continue
  if [ ! -f "$PATHF" ]; then
    printf '  \033[31m✗ MISSING \033[0m %s\n' "$PATHF"; MISS=$((MISS+1)); TOFIX="$TOFIX $PATHF"; continue
  fi
  GOT=$(sha256sum "$PATHF" | cut -d' ' -f1)
  if [ "$GOT" = "$WANT" ]; then
    printf '  \033[32m✓ current \033[0m %s\n' "$PATHF"; SAME=$((SAME+1))
  else
    printf '  \033[31m✗ STALE   \033[0m %-52s repo %s…\n' "$PATHF" "${GOT:0:12}"
    DIFF=$((DIFF+1)); TOFIX="$TOFIX $PATHF"
  fi
done <<< "$MANIFEST"

printf '\n  %d current · %d stale · %d missing\n' "$SAME" "$DIFF" "$MISS"

# the decisive one, checked directly rather than by hash
printf '\n\033[1m── the check that matters most\033[0m\n\n'
if [ -f scripts/preflightCore.ts ] && grep -q "'H-9'" scripts/preflightCore.ts 2>/dev/null; then
  printf '  \033[32m✓\033[0m preflight has H-9 (policy comparison)\n'
  grep -q "'H-10'" scripts/preflightCore.ts && printf '  \033[32m✓\033[0m preflight has H-10 (locked at a hash this build cannot use)\n'
else
  printf '  \033[31m✗ preflightCore.ts has NO H-9.\033[0m\n\n'
  printf '     Your preflight cannot see the normalization policy. It will report\n'
  printf '     31/31 green and "deployment is coherent" against a registrar that has\n'
  printf '     published nothing, or published the wrong digest — in which case EVERY\n'
  printf '     Reveal fails 402 with compute exit 0 and refunds, silently.\n\n'
  printf '     Do not preflight a mainnet deploy with this file.\n'
fi

if [ -n "${TOFIX// /}" ] && [ -n "$ARCHIVE" ]; then
  printf '\n\033[1m── to fix\033[0m\n\n'
  for f in $TOFIX; do
    if [ -f "$ARCHIVE/$f" ]; then
      printf '  mkdir -p %s && cp %s %s\n' "$(dirname "$f")" "$ARCHIVE/$f" "$f"
    else
      printf '  \033[33m!\033[0m %s not found under %s\n' "$f" "$ARCHIVE"
    fi
  done
  printf '\n  then:  npm run build && npm run verify:hashes && npx tsx scripts/preflight-check.ts\n\n'
elif [ -n "${TOFIX// /}" ]; then
  printf '\n  Extract r25-prelaunch-cleanup_tar.gz and re-run with ARCHIVE=<that dir>\n'
  printf '  to get the exact cp commands.\n\n'
fi
