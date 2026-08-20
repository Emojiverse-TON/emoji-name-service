#!/usr/bin/env bash
# R9-BID mutation harness. Rewrites MIN_AUCTION_START_BID in the contract
# (and optionally the wrapper), rebuilds, runs vitest, restores originals.
#
#   ./mutate.sh <nanotons> [--wrapper] [vitest args...]
#
# Always restores from git even on failure.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1

VAL="$1"; shift
WRAP=0
if [ "${1:-}" = "--wrapper" ]; then WRAP=1; shift; fi

C=contracts/emoji_registrar_v4.tolk
W=wrappers/EmojiRegistrarV4.ts
cp "$C" /tmp/_r9bid_c.bak
cp "$W" /tmp/_r9bid_w.bak
restore() { cp /tmp/_r9bid_c.bak "$C"; cp /tmp/_r9bid_w.bak "$W"; node build.mjs >/dev/null; }
trap restore EXIT

perl -pi -e "s/^const MIN_AUCTION_START_BID: int = \d+;/const MIN_AUCTION_START_BID: int = $VAL;/" "$C"
if [ "$WRAP" = "1" ]; then
  perl -pi -e "s/^export const MIN_AUCTION_START_BID = \d+n;/export const MIN_AUCTION_START_BID = ${VAL}n;/" "$W"
fi

echo "--- mutant: contract=$(grep -o 'MIN_AUCTION_START_BID: int = [0-9]*' $C) wrapper=$(grep -o 'MIN_AUCTION_START_BID = [0-9]*n' $W)"
node build.mjs >/dev/null || { echo "BUILD FAILED"; exit 1; }
npx vitest run --reporter=basic "$@" 2>&1 | grep -E "^ (✓|❯|×)|✕|Test Files|Tests  |FAIL" | grep -vE "warning|vite"
