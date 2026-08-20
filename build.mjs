import { runTolkCompiler } from '@ton/tolk-js';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';

const targets = ['emoji_registrar_v4','emoji_resolver_v2','emoji_nft_collection','emoji_nft_item','mock_registrar','dns_probe','dns_parent'];
mkdirSync('build', { recursive: true });
for (const t of targets) {
  const res = await runTolkCompiler({
    entrypointFileName: `contracts/${t}.tolk`,
    fsReadCallback: (path) => {
      const p = path.startsWith('@stdlib/')
        ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', path.slice(8) + (path.endsWith('.tolk')?'':'.tolk'))
        : path;
      return readFileSync(p, 'utf-8');
    },
  });
  if (res.status !== 'ok') { console.error(`FAIL ${t}:`, res.message); process.exit(1); }
  writeFileSync(`build/${t}.boc.b64`, res.codeBoc64);
  console.log(`ok  ${t}  hash=${res.codeHashHex.slice(0,16)}`);
}
