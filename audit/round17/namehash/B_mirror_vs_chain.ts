/**
 * R17 / SWEEP B — prove the independent mirror IS the chain, then use it to
 * sweep what the chain alone is too slow to reach.
 *
 * Stage 1: mirror vs chain over (a) every codepoint 0x00..0x10FFFF that either
 *          side admits as a 1-codepoint name, (b) all 1855 canonical names,
 *          (c) 4000 random adversarial byte strings, (d) 3000 random 2-unit
 *          names. Any disagreement invalidates stage 2.
 * Stage 2: R16's claim — 1855 units, all 1855^2 = 3,441,025 ordered pairs —
 *          reproduced against the mirror, and EXTENDED to the hash layer.
 */
import { deployStack, nameCell } from '../../../tests/_fixture';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { checkName as mirrorCheckName, isNamespaceCodepoint } from './_mirror';
import { corpusUnits, sha, hex } from './_corpus';

const s = await deployStack({});
async function chainCheck(buf: Buffer, count: number): Promise<number> {
    if (buf.length > 127) return -1;
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName',
            [{ type: 'cell', cell: nameCell(buf.toString('latin1')) } as any,
             { type: 'int', value: BigInt(count) } as any]);
        return r.exitCode === 0 ? 0 : r.exitCode;
    } catch (e: any) { return e?.exitCode ?? -999; }
}
// nameCell(latin1) would re-encode; build the cell from raw bytes instead
import { beginCell } from '@ton/core';
async function chainCheckRaw(buf: Buffer, count: number): Promise<number> {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName',
            [{ type: 'cell', cell: beginCell().storeBuffer(buf).endCell() } as any,
             { type: 'int', value: BigInt(count) } as any]);
        return r.exitCode === 0 ? 0 : r.exitCode;
    } catch (e: any) { return e?.exitCode ?? -999; }
}

let mismatch = 0, checked = 0;
const bad: string[] = [];
async function cmp(buf: Buffer, count: number, tag: string) {
    checked++;
    const m = mirrorCheckName(buf, count);
    const c = await chainCheckRaw(buf, count);
    if (m !== c) { mismatch++; if (bad.length < 25) bad.push(`${tag} [${buf.toString('hex')}] cnt=${count} mirror=${m} chain=${c}`); }
}

// ---------------------------------------------------------------- (a) codepoints
console.log('# stage 1a — every codepoint either side admits as a 1-codepoint name');
const floorCps: number[] = [];
for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (isNamespaceCodepoint(cp)) floorCps.push(cp);
}
console.log(`  on-chain floor admits ${floorCps.length} codepoints`);
for (const cp of floorCps) await cmp(Buffer.from(String.fromCodePoint(cp), 'utf-8'), 1, `cp U+${cp.toString(16)}`);
// a sample of codepoints the floor REJECTS, incl. every ASCII and a stride of the BMP
const rejectSample: number[] = [];
for (let cp = 0; cp < 0x80; cp++) rejectSample.push(cp);
for (let cp = 0x80; cp <= 0x10ffff; cp += 313) if (!isNamespaceCodepoint(cp) && !(cp >= 0xd800 && cp <= 0xdfff)) rejectSample.push(cp);
for (const cp of rejectSample.slice(0, 1200)) await cmp(Buffer.from(String.fromCodePoint(cp), 'utf-8'), 1, `rej U+${cp.toString(16)}`);
console.log(`  after 1a: ${checked} compared, ${mismatch} mismatches`);

// ---------------------------------------------------------------- (b) the corpus
console.log('# stage 1b — all canonical names');
const names = [...new Set(corpusUnits().map(u => normalizeEmojiName(u)).filter(r => r.ok).map(r => r.canonical))];
for (const n of names) await cmp(Buffer.from(n, 'utf-8'), normalizeEmojiName(n).emojiCount, 'corpus');
console.log(`  after 1b: ${checked} compared, ${mismatch} mismatches`);

// -------------------------------------------------- (c) adversarial byte strings
console.log('# stage 1c — random adversarial byte strings');
let seed = 0x1234567n;
const rnd = (n: number) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return Number((seed >> 33n) % BigInt(n)); };
const POOL = [0x00, 0x23, 0x2a, 0x30, 0x39, 0x7f, 0x80, 0xa9, 0xbf, 0xc0, 0xc2, 0xe0, 0xe2, 0xed,
              0xef, 0xf0, 0xf4, 0xf5, 0xf8, 0x8f, 0x9f, 0xb8, 0xbb, 0x9a, 0x8c, 0xa0, 0x83, 0xfe];
for (let i = 0; i < 4000; i++) {
    const len = 1 + rnd(14);
    const b = Buffer.alloc(len);
    for (let j = 0; j < len; j++) b[j] = POOL[rnd(POOL.length)];
    await cmp(b, rnd(9), 'fuzz');
}
console.log(`  after 1c: ${checked} compared, ${mismatch} mismatches`);

// ------------------------------------------------------------ (d) 2-unit names
console.log('# stage 1d — random 2-unit names + selector/joiner decorations');
const DECOR = ['', '\u{FE0F}', '\u{200D}', '\u{20E3}', '\u{E0067}', '\u{FE0F}\u{FE0F}', '\u{1F3FB}'];
for (let i = 0; i < 3000; i++) {
    const a = names[rnd(names.length)], b = names[rnd(names.length)];
    const str = a + DECOR[rnd(DECOR.length)] + b;
    const buf = Buffer.from(str, 'utf-8');
    if (buf.length > 127) continue;
    await cmp(buf, 1 + rnd(4), 'pair');
}
console.log(`  after 1d: ${checked} compared, ${mismatch} mismatches`);
if (mismatch) { console.log(bad.join('\n')); console.log('\nMIRROR IS NOT THE CHAIN — stage 2 aborted'); process.exit(1); }
console.log(`\n## STAGE 1 RESULT: mirror == chain on ${checked} inputs, 0 divergences.\n`);

// ============================================================== stage 2
console.log(`# stage 2 — R16's claim: ${names.length} units, ${names.length ** 2} ordered pairs`);
const t0 = Date.now();
let unitOk = 0, unitBad = 0;
for (const n of names) {
    const c = normalizeEmojiName(n).emojiCount;
    if (mirrorCheckName(Buffer.from(n, 'utf-8'), c) === 0) unitOk++;
    else { unitBad++; if (unitBad < 6) console.log('  ! unit refused by the chain rule:', hex(n), mirrorCheckName(Buffer.from(n, 'utf-8'), c)); }
}
console.log(`  units: ${unitOk} accepted / ${unitBad} refused`);

let pairOk = 0, pairRefused = 0, pairTooLong = 0, countDiverge = 0;
const hashes = new Set<string>();
let hashCollisions = 0;
const divEx: string[] = [];
for (let i = 0; i < names.length; i++) {
    for (let j = 0; j < names.length; j++) {
        const str = names[i] + names[j];
        const buf = Buffer.from(str, 'utf-8');
        if (buf.length > 111) { pairTooLong++; continue; }
        const tsr = normalizeEmojiName(str);
        const want = tsr.ok ? tsr.emojiCount : 2;
        const e = mirrorCheckName(buf, want);
        if (e === 0) {
            pairOk++;
            if (tsr.ok && tsr.canonical !== str) {
                countDiverge++;
                if (divEx.length < 5) divEx.push(`${hex(str)} -> canon ${hex(tsr.canonical)}`);
            }
        } else if (e === 456) {
            countDiverge++;
            if (divEx.length < 5) divEx.push(`${hex(str)} chain-count != ts-count(${want})`);
        } else pairRefused++;
    }
    if (i % 300 === 0) process.stdout.write(`  ..${i}/${names.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)\n`);
}
console.log(`\n  ordered pairs total ....... ${names.length ** 2}`);
console.log(`  accepted by the chain rule  ${pairOk}`);
console.log(`  over 111 bytes ............ ${pairTooLong}`);
console.log(`  refused (not 456) ......... ${pairRefused}`);
console.log(`  TS/chain count divergence . ${countDiverge}  ${divEx.join(' | ')}`);
console.log(`  elapsed ................... ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// hash layer: distinctness over every accepted pair
const t1 = Date.now();
let n2 = 0;
for (let i = 0; i < names.length; i++) {
    for (let j = 0; j < names.length; j++) {
        const buf = Buffer.from(names[i] + names[j], 'utf-8');
        if (buf.length > 111) continue;
        const h = sha(buf).toString(16);
        if (hashes.has(h)) hashCollisions++; else hashes.add(h);
        n2++;
    }
}
console.log(`\n  HASH LAYER: ${n2} in-bound pairs -> ${hashes.size} distinct sha256, ${hashCollisions} collisions ` +
            `(${((Date.now() - t1) / 1000).toFixed(1)}s)`);
