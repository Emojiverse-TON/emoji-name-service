#!/usr/bin/env bash
# tsa-audit.sh — run the TON Symbolic Analyzer (TSA) over the compiled contracts.
#
# TSA is the engine behind espritoxyz/ton-ai-audit-skill. It is a symbolic
# execution engine for TVM, so it works on the COMPILED BoC — which means it
# applies to this project even though the sources are Tolk, not FunC.
#
#   npm i tsa-installer && npx tsa-installer install
#
# READ THIS BEFORE INTERPRETING ANY RESULT
# ========================================
#
# 1. STORAGE. TSA explores c4 symbolically. Run without `-d` and every field is
#    unconstrained, so it reports states no real execution can reach. But the
#    opposite mistake is easier to make and was made here: `-d` built from
#    `registrarV2StorageCell` at deploy defaults is the PRISTINE state — empty
#    names, empty auctions, no collection, no resolvers — where most branches are
#    unreachable by construction. That is what produced this script's old
#    headline of "2 results", which read as a clean bill of health.
#
#        registrar, unconstrained c4      : 4810 results (mostly artifacts)
#        registrar, pristine-deploy c4    :    2 results   <- the misleading one
#        registrar, DRIVEN c4 (this file) :  197 results
#
#    `scripts/tsa-state.ts` drives the real stack in @ton/sandbox — three
#    registrations, an NFT collection, a resolver, and a live singles lot holding
#    a 500 GRAM custodied bid — and exports the resulting c4 verbatim. Use it.
#
# 2. SHA256U. TSA v0.5.3 does NOT implement TvmAppCryptoSha256uInst. The
#    registrar's `assertCanonicalName` opens with `s.bitsHash() == nameHash`,
#    which compiles to exactly that, and it runs near the top of ALL FOUR
#    issuance handlers (Reveal, StartAuction, AdminMint, AdminImport). TSA logs
#    "dropping the state" and abandons the path, so nothing downstream — pricing,
#    referral and partner splits, escrow, mint, resolver fan-out — is explored.
#
#    Proof, not inference: across 189 results on a live registrar, every exit
#    code whose only throw sites are downstream of that line is ABSENT (439, 440,
#    428, 402), while codes reachable elsewhere are present.
#
#    Recovering that coverage needs an AUDIT-ONLY build with the hash binding
#    removed — a sound over-approximation for a drain search, since the attacker
#    gains power. See the drain-check section below. Never deploy that build.
#
# 3. A ZERO IS WORTH NOTHING WITHOUT A POSITIVE CONTROL. Before believing any
#    "0 results", run the same harness with the predicate loosened until it MUST
#    fire. If it stays at 0, the harness is not reaching the code.
#
# Residual signal on a driven run is `cell-underflow` at LDU/PLDU (a truncated
# message body reaching the field decoder — every TON contract that parses a body
# has it, and TVM aborts the whole transaction so no state is committed; this
# codebase uses no COMMIT) plus `user-defined-error`, which is the contract's own
# asserts firing as designed.

set -euo pipefail
cd "$(dirname "$0")/.."

JAR="${TSA_JAR:-$HOME/.tsa/tsa-cli-v0.5.3.jar}"
OUT="${TSA_OUT:-build/tsa}"
TIMEOUT="${TSA_TIMEOUT:-420}"

[ -f "$JAR" ] || { echo "TSA jar not found at $JAR — run: npm i tsa-installer && npx tsa-installer install"; exit 1; }

npm run build >/dev/null
mkdir -p "$OUT"

# ---- realistic storage, driven through the real contract ----------------------
npx tsx scripts/tsa-state.ts "$OUT"
DATA=$(node -e "process.stdout.write(require('fs').readFileSync('$OUT/registrar-real.boc').toString('hex'))")

summarise() {
  node -e "
    const s=JSON.parse(require('fs').readFileSync('$1','utf8'));
    const rs=(s.runs||[]).flatMap(r=>r.results||[]);
    const b={}; for(const r of rs) b[r.ruleId||'?']=(b[r.ruleId||'?']||0)+1;
    console.log('  ' + rs.length + ' results ' + JSON.stringify(b));
  "
}

for c in emoji_registrar_v4 emoji_resolver_v2 emoji_nft_item emoji_nft_collection; do
  node -e "require('fs').writeFileSync('$OUT/$c.boc', Buffer.from(require('fs').readFileSync('build/$c.boc.b64','utf8').trim(),'base64'))"
  echo "--- $c ---"
  EXTRA=()
  [ "$c" = "emoji_registrar_v4" ] && EXTRA=(-d "$DATA")
  java -jar "$JAR" boc -i "$OUT/$c.boc" "${EXTRA[@]}" -o "$OUT/$c.sarif" \
      --timeout "$TIMEOUT" --solver-timeout 3 --continue-on-contract-exception >/dev/null 2>&1 || true
  summarise "$OUT/$c.sarif"
done

cat <<'EOF'

Only the registrar above ran with driven storage. The other three ran
unconstrained, which by rule 1 is a smoke test, not an audit — extending
scripts/tsa-state.ts to export their c4 as well is the next step.

drain-check ("can anyone withdraw TONs") is the one that matters here, because
the registrar custodies auction bids. It is NOT part of this loop because it
needs the audit-stub build; run it with:

  scripts/tsa-drain.sh

replay-attack is not applicable — no contract here has recv_external.
bounce-check returns 0, but both bounce handlers are deliberate no-ops, so that
is a weak negative. See "Still open" in docs/V7_FINDINGS.md.
EOF
