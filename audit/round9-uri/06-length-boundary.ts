import { announceMinterBody } from '../../wrappers/EmojiNft';
// R9-URI audit 06 — HOW MUCH CELL HEADROOM DOES THE ENCODING ACTUALLY LEAVE?
//
// The claim in docs/VERCEL_NFT_PIPELINE.md and in tests/R9UriIntegrity.spec.ts is
// "the worst case in the namespace, #️⃣ x7, goes 49 -> 63 bytes, against a
// 127-byte cell", and the test asserts `enc.length <= 111` as a MAX_NAME_BYTES
// budget. Both are statements about GROWTH on a short name. The quantity that
// matters is the largest ENCODED length any registrable name can reach, because
// beginCell().storeBuffer() throws at 128 bytes and MAX_NAME_BYTES (111) bounds
// only the RAW form.
//
// This file searches the real namespace for the maximum, and mints it.
//
// Run:  npx tsx audit/round9-uri/06-length-boundary.ts
import { readFileSync } from 'fs';
import { beginCell, Cell } from '@ton/core';
import { deployStack, GRAM, ITEM_CODE } from '../../tests/_fixture';
import {
    regNameHash, adminMintBody, signAttestationV2, setNftCollectionBody,
    uriSuffixCell, encodeUriSuffix,
} from '../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName, MAX_NAME_BYTES, MAX_EMOJI_COUNT } from '../../wrappers/normalization';

const toStr = (e: string) =>
    String.fromCodePoint(...e.replace(/U\+/gi, '').split('-').map(h => parseInt(h, 16)));
const tbl = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
const UNITS: string[] = [...tbl.codepoints, ...tbl.sequences].map(toStr);
const b = (x: string) => Buffer.from(x, 'utf8').length;

console.log(`MAX_NAME_BYTES=${MAX_NAME_BYTES}  MAX_EMOJI_COUNT=${MAX_EMOJI_COUNT}  cell=127 bytes\n`);

// the widest single units in the frozen namespace
const widest = [...UNITS].sort((x, y) => b(y) - b(x)).slice(0, 6);
console.log('widest units:', widest.map(u => `${u} (${b(u)}B)`).join('  '));

// greedy search: k keycaps (7B, +2 each after encoding) + the widest fillers,
// maximising ENCODED length subject to raw <= 111 and units <= 7
const KEY = '#️⃣';
let best = { name: '', raw: 0, enc: 0 };
for (let k = 0; k <= MAX_EMOJI_COUNT; k++) {
    for (const fill of widest) {
        for (let f = 0; f + k <= MAX_EMOJI_COUNT; f++) {
            const name = KEY.repeat(k) + fill.repeat(f);
            const raw = b(name);
            if (raw > MAX_NAME_BYTES) continue;
            const n = normalizeEmojiName(name);
            if (!n.ok || n.canonical !== name || n.emojiCount !== k + f) continue;
            const enc = encodeUriSuffix(name).length;
            if (enc > best.enc) best = { name, raw, enc };
        }
    }
}
// also mixed fillers, to squeeze the last bytes out
for (let k = 0; k <= MAX_EMOJI_COUNT; k++) {
    for (const f1 of widest) for (const f2 of widest) {
        for (let a = 0; a + k <= MAX_EMOJI_COUNT; a++) for (let c = 0; a + c + k <= MAX_EMOJI_COUNT; c++) {
            const name = KEY.repeat(k) + f1.repeat(a) + f2.repeat(c);
            const raw = b(name);
            if (raw > MAX_NAME_BYTES) continue;
            const n = normalizeEmojiName(name);
            if (!n.ok || n.canonical !== name || n.emojiCount !== k + a + c) continue;
            const enc = encodeUriSuffix(name).length;
            if (enc > best.enc) best = { name, raw, enc };
        }
    }
}

console.log(`\nworst registrable name found:`);
console.log(`  name        ${best.name}`);
console.log(`  units       ${normalizeEmojiName(best.name).emojiCount}`);
console.log(`  raw bytes   ${best.raw}   (limit ${MAX_NAME_BYTES})`);
console.log(`  encoded     ${best.enc} bytes = ${best.enc * 8} bits  (cell ceiling 1023 bits = 127 bytes)`);
console.log(`  HEADROOM    ${127 - best.enc} bytes`);
console.log(`  doc/test claim "worst case 63 bytes, enc.length <= 111": ${best.enc <= 111 ? 'holds' : 'FALSE for this name'}`);

// theoretical ceiling if MAX_NAME_BYTES were ever raised
console.log(`\n  theoretical max encoded = MAX_NAME_BYTES + 2*MAX_EMOJI_COUNT = ${MAX_NAME_BYTES + 2 * MAX_EMOJI_COUNT} bytes`);
console.log(`  storeBuffer() throws at 128 bytes, so the margin on the CONSTANTS is ${127 - (MAX_NAME_BYTES + 2 * MAX_EMOJI_COUNT)} bytes.`);

// does it actually mint?
const s = await deployStack();
const alice = await s.bc.treasury('alice');
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
const content = uriSuffixCell(best.name);
const h = regNameHash(best.name);
const cnt = normalizeEmojiName(best.name).emojiCount!;
const res = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: adminMintBody({
    nameHash: h, emojiCount: cnt, numYears: 1, owner: alice.address, name: best.name, content,
    signature: signAttestationV2(h, cnt, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
const tx = res.transactions.find((t: any) =>
    t.inMessage?.info?.dest?.toString() === s.registrar.toString() && !t.inMessage?.info?.bounced);
console.log(`\n  on-chain mint of the worst case: exit ${(tx!.description as any).computePhase.exitCode}, content cell ${content.bits.length} bits`);

// and the hard boundary: what does the wrapper do at 128 bytes?
console.log('\n  wrapper behaviour past the ceiling:');
for (const n of [126, 127, 128]) {
    try { const c = beginCell().storeBuffer(Buffer.alloc(n, 0x41)).endCell(); console.log(`    ${n} bytes -> ok (${c.bits.length} bits)`); }
    catch (e: any) { console.log(`    ${n} bytes -> THROWS: ${e.message}`); }
}
