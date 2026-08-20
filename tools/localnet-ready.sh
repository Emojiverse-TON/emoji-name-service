#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# localnet-ready.sh — is MyLocalTon actually usable, or just running?
#
# READ ONLY. Both failures this checks for present as CONTRACT failures:
# contracts that deploy fine and then answer exit 6 on every get-method, and
# account queries that return "Wrong constructor found". Neither is in
# MyLocalTon's README. Both cost a debugging session in R25.
#
#   bash localnet-ready.sh                 # run from ~/mylocalton
#   REPO=~/emj/emoji-ns-backend bash localnet-ready.sh
# ---------------------------------------------------------------------------
set -u
API="${TON_ENDPOINT:-http://127.0.0.1:8082/api/v2}"
REPO="${REPO:-$HOME/emj/emoji-ns-backend}"

P=0; F=0; W=0
ok()   { printf '  \033[32m✓\033[0m %-44s %s\n' "$1" "${2-}"; P=$((P+1)); }
no()   { printf '  \033[31m✗\033[0m %-44s %s\n' "$1" "${2-}"; F=$((F+1)); }
warn() { printf '  \033[33m!\033[0m %-44s %s\n' "$1" "${2-}"; W=$((W+1)); }
hdr()  { printf '\n\033[1m── %s\033[0m\n' "$1"; }

hdr "1 · containers"
if command -v docker >/dev/null 2>&1; then
  ok "docker" "$(docker --version | head -c 34)"
  echo
  docker compose ps 2>/dev/null | sed 's/^/     /' || \
    warn "docker compose ps failed" "are you in ~/mylocalton?"
  echo
  UPN=$(docker compose ps -q 2>/dev/null | wc -l)
  [ "$UPN" -gt 0 ] && ok "containers up" "$UPN" || no "no containers up" "docker compose up -d"
else
  no "docker not found" "on Windows this must run INSIDE WSL2, not PowerShell"
fi

hdr "2 · the node answers  ($API)"
MC=$(curl -s --max-time 8 "$API/getMasterchainInfo" 2>/dev/null)
if echo "$MC" | grep -q '"ok":true'; then
  SEQ=$(echo "$MC" | grep -o '"seqno":[0-9]*' | head -1 | cut -d: -f2)
  ok "getMasterchainInfo" "seqno $SEQ"
  [ "${SEQ:-0}" -gt 2 ] 2>/dev/null && ok "chain is producing blocks" \
    || warn "seqno very low" "give it 2-3 min from cold start"
else
  no "getMasterchainInfo" "wrong port? Docker stack is 8082, desktop is 8123"
fi

hdr "3 · R25 precondition · ton-http-api can read ACCOUNT state"
# v2.1.7 answers getMasterchainInfo fine and fails every account query.
ELECTOR='-1:5555555555555555555555555555555555555555555555555555555555555555'
AI=$(curl -s --max-time 8 "$API/getAddressInformation?address=$ELECTOR" 2>/dev/null)
if echo "$AI" | grep -q '"ok":true'; then
  ok "getAddressInformation" "account state readable"
elif echo "$AI" | grep -qi 'wrong constructor'; then
  no "getAddressInformation" "THE v2.1.7 BUG — pin ton-http-api-cpp:v2.1.13"
else
  no "getAddressInformation" "$(echo "$AI" | head -c 90)"
fi

hdr "4 · R25 precondition · config param 8 version >= 12"
# version 8..11 -> every get-method returns exit 6. capabilities are NOT the gate.
for f in docker-compose.yaml docker-compose.yml .env; do
  [ -f "$f" ] || continue
  if grep -qiE '^[[:space:]]*-?[[:space:]]*VERSION[=:]' "$f"; then
    V=$(grep -iE '^[[:space:]]*-?[[:space:]]*VERSION[=:]' "$f" | head -1 | grep -oE '[0-9]+' | head -1)
    if [ -n "${V:-}" ] && [ "$V" -ge 12 ] 2>/dev/null; then ok "$f VERSION" "$V"
    else no "$f VERSION" "${V:-unset} — needs >= 12 AT GENESIS, or every get-method is exit 6"; fi
  fi
  if grep -qi 'ton-http-api' "$f"; then
    TAG=$(grep -i 'ton-http-api' "$f" | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+' | head -1)
    case "$TAG" in
      v2.1.13|v2.1.1[4-9]|v2.[2-9]*) ok "ton-http-api image" "$TAG" ;;
      v2.1.7) no "ton-http-api image" "v2.1.7 — cannot read account state, use v2.1.13" ;;
      "") warn "ton-http-api image" "tag not parsed, check by hand" ;;
      *) warn "ton-http-api image" "$TAG — R25 verified v2.1.13" ;;
    esac
  fi
done
[ -f docker-compose.yaml ] || [ -f docker-compose.yml ] || \
  warn "no compose file here" "run this from ~/mylocalton to check the pins"

hdr "5 · yesterday's deployment"
FOUND=0
for f in "$REPO/deploy-localnet.json" "$REPO/localnet-state.json" ./deploy-localnet.json; do
  [ -f "$f" ] || continue
  FOUND=1
  ok "$(basename "$f")" "$f"
  for k in registrar collection resolver endpoint; do
    V=$(grep -oE "\"$k\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$f" | head -1 | cut -d'"' -f4)
    [ -n "${V:-}" ] && printf '       %-12s %s\n' "$k" "$V"
  done
done
if [ "$FOUND" = 0 ]; then
  warn "no deploy-localnet.json found" "if you ran 'docker compose down -v', the chain AND this are gone"
  echo "       -> you can still run check-signer.ts against ANY registrar address;"
  echo "          the signer binds the address, it does not need it to be live."
fi

hdr "summary"
printf '  %d pass · %d fail · %d warn\n\n' "$P" "$F" "$W"
[ "$F" -gt 0 ] && printf '  \033[31mFix the ✗ rows — both known failures look like contract bugs.\033[0m\n\n' \
              || printf '  \033[32mNode is usable.\033[0m\n\n'
