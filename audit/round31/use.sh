#!/bin/bash
# R31 A/B harness: swap build/ between the PRE-R31 and POST-R31 bytecode.
#   audit/round31/use.sh pre|post
# The repo's build/ is a generated artifact; `node build.mjs` restores post.
set -e
cd "$(dirname "$0")/../.."
case "$1" in
  pre)  cp audit/round31/boc/pre/*.boc.b64  build/ ;;
  post) cp audit/round31/boc/post/*.boc.b64 build/ ;;
  *) echo "usage: use.sh pre|post" >&2; exit 2 ;;
esac
node -e '
const {Cell}=require("@ton/core");const fs=require("fs");
for(const n of ["emoji_nft_item","emoji_nft_collection","emoji_resolver_v2","emoji_registrar_v4"])
  console.log("  build/"+n, Cell.fromBase64(fs.readFileSync("build/"+n+".boc.b64","utf8")).hash().toString("hex").slice(0,16).toUpperCase());
'
