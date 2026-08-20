#!/usr/bin/env bash
# run.sh <checkerboc> <name> <contractboc> <c4boc|-> <balance> <addr> [timeout] [extra...]
set -u
JAR="${TSA_JAR:-/root/.tsa/tsa-cli-v0.5.3.jar}"
CK=$1; NAME=$2; C=$3; D=$4; B=$5; A=$6; T=${7:-120}; shift 7 || true
java -Xmx3g -jar "$JAR" custom-checker-compiled --checker "$CK" -c "$C" -d "$D" -b "$B" -a "$A" \
  -o "audit/r25-tsa/sarif/$NAME.sarif" -e "audit/r25-tsa/inputs/$NAME" \
  --timeout "$T" --solver-timeout 3 --continue-on-contract-exception "$@" \
  > "audit/r25-tsa/logs/$NAME.log" 2>&1
echo "  exit=$?  $(node -e "
try{const s=JSON.parse(require('fs').readFileSync('audit/r25-tsa/sarif/$NAME.sarif','utf8'));
const rs=(s.runs||[]).flatMap(r=>r.results||[]);const b={};for(const x of rs)b[x.ruleId||'?']=(b[x.ruleId||'?']||0)+1;
process.stdout.write(rs.length+' results '+JSON.stringify(b));}catch(e){process.stdout.write('NO SARIF');}")"
grep -E '\|W\||\|E\|' "audit/r25-tsa/logs/$NAME.log" | sed 's/^/    LOG: /' | sort | uniq -c | head -8
