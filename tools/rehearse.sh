#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# rehearse.sh — the whole localnet rehearsal, with NOTHING to hand-copy.
#
#   bash rehearse.sh
#
# Every value that has gone wrong today — the mnemonic, the signer seed, the
# vanity salt, the registrar address — is CAPTURED from the tool that printed
# it, never retyped. Placeholders cannot be pasted because there are none.
#
# Writes ~/emj/localnet-env.sh. Source it in any other terminal:
#     source ~/emj/localnet-env.sh
# ---------------------------------------------------------------------------
set -euo pipefail

REPO="${REPO:-$HOME/emj/emoji-ns-backend}"
ENVF="$HOME/emj/localnet-env.sh"
export TON_ENDPOINT="${TON_ENDPOINT:-http://127.0.0.1:8082/api/v2}"

say() { printf '\n\033[1m── %s\033[0m\n' "$1"; }
die() { printf '\n\033[31m✗ %s\033[0m\n\n' "$1"; exit 1; }

cd "$REPO" || die "no repo at $REPO"

# --- 0 · is this actually a fresh chain? -----------------------------------
say "0 · chain"
SEQ=$(curl -s --max-time 8 "$TON_ENDPOINT/getMasterchainInfo" | grep -o '"seqno":[0-9]*' | head -1 | cut -d: -f2 || true)
[ -n "${SEQ:-}" ] || die "node unreachable at $TON_ENDPOINT"
echo "  masterchain seqno $SEQ"
if [ "$SEQ" -gt 3000 ]; then
  printf '\n  \033[33m! seqno %s is high for a fresh chain.\033[0m\n' "$SEQ"
  printf '    A wipe that did not take leaves an old registrar behind and the\n'
  printf '    deploy refuses at wiring (V7-18b). Continue anyway? [y/N] '
  read -r a; [ "$a" = y ] || die "stopped"
fi

# --- 1 · a genuinely new wallet --------------------------------------------
say "1 · deployer wallet"
unset MNEMONIC || true          # else localnet-wallet.ts only INSPECTS
W=$(npx tsx scripts/localnet-wallet.ts)
echo "$W" | grep -q "GENERATED" || die "expected a NEW wallet; unset MNEMONIC and retry"
MNEMONIC=$(echo "$W" | grep -oP 'export MNEMONIC="\K[^"]+')
ADMIN=$(echo "$W"    | grep -oP '^\s+EQ\s+\K\S+')
DEPLOYER_UQ=$(echo "$W" | grep -oP '^\s+UQ\s+\K\S+')
[ -n "$MNEMONIC" ] && [ -n "$ADMIN" ] && [ -n "$DEPLOYER_UQ" ] || die "could not parse the wallet output"
echo "  admin  $ADMIN"
export MNEMONIC ADMIN DEPLOYER_UQ

# --- 2 · fund the UQ form ---------------------------------------------------
say "2 · funding"
npx tsx scripts/fund-localnet.ts "$DEPLOYER_UQ" 500 >/dev/null
BAL=$(curl -s "$TON_ENDPOINT/getAddressBalance?address=$DEPLOYER_UQ" | grep -o '"result":"[0-9]*"' | cut -d'"' -f4)
echo "  balance $((BAL/1000000000)) TON"
[ "$BAL" -gt 30000000000 ] || die "under-funded; the deploy needs >= 28.6"

# --- 3 · a fresh signer key, generated here ---------------------------------
say "3 · signer key"
SIGNER_SEED=$(openssl rand -hex 32)
export SIGNER_SEED
SIGNER_PUBKEY=$(node -e "
const {keyPairFromSeed}=require('@ton/crypto');
console.log(keyPairFromSeed(Buffer.from(process.env.SIGNER_SEED,'hex')).publicKey.toString('hex'));")
echo "  public key $SIGNER_PUBKEY"
echo "  (seed is in $ENVF — localnet throwaway, never reuse on mainnet)"

# --- 4 · mine, which FREEZES the whole deploy config into a file ------------
#
# R31-F8. The salt is no longer captured out of the console and re-exported: the
# miner writes every input to `$DEPLOY_CONFIG` and the deploy script reads THAT
# and refuses `VANITY_SALT` (and every other address-affecting env var) outright.
# This step used to `export VANITY_SALT` and hope the deploy read the same
# COLLECTION_URI, ROYALTY_DEST and price table — it did not, and the mined
# address was therefore not the deployed one.
#
# ADMIN is deliberately NOT passed. The miner derives it from MNEMONIC through the
# same function the deploy script asserts against, so mining against an admin the
# deploy cannot use is no longer expressible (R30/D1-d).
say "4 · vanity salt + frozen deploy config"
export DEPLOY_CONFIG="${DEPLOY_CONFIG:-$REPO/deploy-config.json}"
unset ADMIN || true
M=$(SUFFIX="${SUFFIX:-Emj}" ALLOW_PLACEHOLDER_CONFIG=yes npx tsx scripts/mine-vanity-address.ts)
echo "$M" | tail -30
VANITY_SALT=$(echo "$M" | grep -oP 'vanitySalt\s*:\s*\K[0-9]+')
MINED=$(echo "$M" | grep -oP '^\s+COLLECTION\s+\K\S+')
[ -n "$VANITY_SALT" ] && [ -n "$MINED" ] || die "could not parse the miner output"
ADMIN=$(echo "$M" | grep -oP '^\s+admin\s+\K\S+')
export ADMIN
echo "  salt    $VANITY_SALT"
echo "  mined   $MINED"
echo "  config  $DEPLOY_CONFIG"

# --- 5 · deploy, and CHECK the address matches ------------------------------
# The deploy script now proves this itself — it re-derives the collection address
# from $DEPLOY_CONFIG and aborts before sending if it differs. The comparison
# below is kept because a rehearsal that cannot see the gate working is not a
# rehearsal of it.
say "5 · deploy"
D=$(npx tsx scripts/deploy-localnet.ts) || { echo "$D"; die "deploy failed"; }
echo "$D"
DEPLOYED=$(echo "$D" | grep -oP 'collection\s+\K(EQ|UQ)\S+' | head -1)
if [ "$DEPLOYED" != "$MINED" ]; then
  die "deployed collection $DEPLOYED != mined $MINED — the salt did not reach the deploy"
fi
printf '\n  \033[32m✓ deployed collection matches the mined address\033[0m\n'
REGISTRAR=$(echo "$D" | grep -oP 'registrar\s+\K(EQ|UQ)\S+' | head -1)

# --- 6 · publish the policy -------------------------------------------------
say "6 · normalization policy"
npx tsx scripts/set-policy.ts

# --- 7 · preflight ----------------------------------------------------------
say "7 · preflight"
npx tsx scripts/preflight-check.ts || true

# --- write the env ----------------------------------------------------------
cat > "$ENVF" <<EOF
# localnet rehearsal — $(date -Iseconds). THROWAWAY KEYS, private chain only.
export TON_ENDPOINT="$TON_ENDPOINT"
export MNEMONIC="$MNEMONIC"
export ADMIN="$ADMIN"
export DEPLOYER_UQ="$DEPLOYER_UQ"
export SIGNER_SEED="$SIGNER_SEED"
export SIGNER_PUBKEY="$SIGNER_PUBKEY"
export DEPLOY_CONFIG="$DEPLOY_CONFIG"
export REGISTRAR="$REGISTRAR"
export COLLECTION="$DEPLOYED"
# R31-F8: VANITY_SALT is deliberately NOT exported. The salt lives in
# \$DEPLOY_CONFIG together with the other 21 inputs it was mined against, and
# scripts/deploy-localnet.ts REFUSES to run with VANITY_SALT set — a sourced env
# that still carried it would be the second config path this round removed.
# For the record, this rehearsal mined salt $VANITY_SALT.
EOF
chmod 600 "$ENVF"

printf '\n\033[1m── done\033[0m\n\n'
echo "  registrar   $REGISTRAR"
echo "  collection  $DEPLOYED"
echo "  env saved   $ENVF"
echo
echo "  start the signer against it, in another terminal:"
echo
echo "    source $ENVF"
echo "    cd ~/emj/emojiverse-signer && npx tsx src/server.ts"
echo
