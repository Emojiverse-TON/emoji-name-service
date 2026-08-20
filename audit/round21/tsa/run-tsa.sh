#!/usr/bin/env bash
# TSA (TON Symbolic Analyzer) v0.5.3 run matrix for emoji-ns-backend
# Reproducible driver. Writes SARIF to sarif/, logs to logs/, timings to logs/timings.tsv
#
#   TSA:  https://github.com/espritoxyz/tsa/releases/download/v0.5.3/tsa-cli.jar  (sha256 in logs/env.txt)
#   JDK:  system java (see logs/env.txt)
#
# Usage: bash run-tsa.sh [mode ...]        modes: A B C OPC   (default: all)

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
JAR=/tmp/tsa/tsa-cli.jar
JAVA_OPTS="-Xmx4g"
TIMINGS="$HERE/logs/timings.tsv"
mkdir -p "$HERE/sarif" "$HERE/logs" "$HERE/opcodes"

# contract -> analysis timeout (seconds)
declare -A TMO=(
  [emoji_registrar_v4]=600
  [emoji_nft_collection]=300
  [emoji_nft_item]=300
  [emoji_resolver_v2]=240
  [dns_parent]=120
  [dns_probe]=120
  [mock_registrar]=120
)
ORDER=(emoji_resolver_v2 emoji_nft_item emoji_nft_collection emoji_registrar_v4 dns_parent dns_probe mock_registrar)

# mode -> extra CLI flags
declare -A FLAGS=(
  [A]=""                                  # default: recv_internal + recv_external
  [B]="--analyze-all-methods"             # + get-methods
  [C]="--analyze-bounced-messages"        # bounced inputs
)

MODES=("$@")
[ ${#MODES[@]} -eq 0 ] && MODES=(A B C OPC)

[ -f "$TIMINGS" ] || printf "mode\tcontract\twall_s\texit\tsarif_results\tout\n" > "$TIMINGS"

for mode in "${MODES[@]}"; do
  for c in "${ORDER[@]}"; do
    boc="$HERE/boc/$c.boc"
    [ -f "$boc" ] || { echo "skip (no boc): $c"; continue; }

    if [ "$mode" = "OPC" ]; then
      out="$HERE/opcodes/$c.opcodes.txt"; log="$HERE/logs/${c}.OPC.log"
      [ -s "$out" ] && { echo "have  OPC/$c"; continue; }
      echo ">>> OPC $c"
      s=$(date +%s)
      java $JAVA_OPTS -jar "$JAR" opcodes -i "$boc" -o "$out" -t "${TMO[$c]}" \
        > "$log" 2>&1
      rc=$?; e=$(( $(date +%s) - s ))
      printf "OPC\t%s\t%s\t%s\t-\t%s\n" "$c" "$e" "$rc" "$out" >> "$TIMINGS"
      continue
    fi

    out="$HERE/sarif/$c.$mode.sarif"; log="$HERE/logs/${c}.${mode}.log"
    [ -s "$out" ] && { echo "have  $mode/$c"; continue; }
    echo ">>> $mode $c (timeout ${TMO[$c]}s)"
    s=$(date +%s)
    # shellcheck disable=SC2086
    java $JAVA_OPTS -jar "$JAR" boc -i "$boc" -o "$out" \
         --timeout "${TMO[$c]}" --continue-on-contract-exception ${FLAGS[$mode]} \
      > "$log" 2>&1
    rc=$?; e=$(( $(date +%s) - s ))
    n=$(python3 -c "import json,sys;print(len(json.load(open('$out'))['runs'][0].get('results',[])))" 2>/dev/null || echo ERR)
    printf "%s\t%s\t%s\t%s\t%s\t%s\n" "$mode" "$c" "$e" "$rc" "$n" "$out" >> "$TIMINGS"
    echo "    ${e}s rc=$rc results=$n"
  done
done
echo "ALL DONE"
