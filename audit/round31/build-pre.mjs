// Compile the reverted (pre-R31) sources into audit/round31/boc/pre/.
import { runTolkCompiler } from '@ton/tolk-js';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';

const SRC = 'audit/round31/prepatch/contracts';
const OUT = 'audit/round31/boc/pre';
const targets = ['emoji_registrar_v4','emoji_resolver_v2','emoji_nft_collection','emoji_nft_item','mock_registrar','dns_probe','dns_parent'];
mkdirSync(OUT, { recursive: true });
for (const t of targets) {
  const res = await runTolkCompiler({
    entrypointFileName: `${SRC}/${t}.tolk`,
    fsReadCallback: (path) => {
      const p = path.startsWith('@stdlib/')
        ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', path.slice(8) + (path.endsWith('.tolk')?'':'.tolk'))
        : path;
      return readFileSync(p, 'utf-8');
    },
  });
  if (res.status !== 'ok') { console.error(`FAIL ${t}:`, res.message); process.exit(1); }
  writeFileSync(`${OUT}/${t}.boc.b64`, res.codeBoc64);
  console.log(`ok  ${t}  hash=${res.codeHashHex.slice(0,16)}`);
}
