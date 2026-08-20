// Compile the audit-only patched copy of emoji_nft_item.tolk (Candidate-1 fix).
// Writes audit/round17/refute-high/_patched_item.boc.b64. Touches nothing else.
import { runTolkCompiler } from '@ton/tolk-js';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

const res = await runTolkCompiler({
    entrypointFileName: 'audit/round17/refute-high/_patched_item.tolk',
    fsReadCallback: (path) => {
        const p = path.startsWith('@stdlib/')
            ? join('node_modules/@ton/tolk-js/dist/tolk-stdlib', path.slice(8) + (path.endsWith('.tolk') ? '' : '.tolk'))
            : path;
        return readFileSync(p, 'utf-8');
    },
});
if (res.status !== 'ok') { console.error('FAIL:', res.message); process.exit(1); }
writeFileSync('audit/round17/refute-high/_patched_item.boc.b64', res.codeBoc64);
console.log('ok  patched item  hash=' + res.codeHashHex.slice(0, 16));
