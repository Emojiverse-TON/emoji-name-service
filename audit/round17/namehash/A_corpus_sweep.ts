/**
 * R17 / name→hash→index→resolution — SWEEP A.
 *
 * The whole frozen corpus, driven through EVERY oracle that turns a name into a
 * hash, and every oracle that turns a hash into an address. Plain tsx (not
 * vitest) because it is 2055 names x 8 on-chain get calls.
 *
 * The question: is the byte string hashed at registration provably identical to
 * the byte string hashed at resolution, at get_nft_address_by_index, and in
 * every off-chain tool?
 */
import { beginCell, Cell, Address } from '@ton/core';
import { deployStack, nameCell, ITEM_CODE } from '../../../tests/_fixture';
import { itemAddress } from '../../../wrappers/EmojiNft';
import { regNameHash } from '../../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName, canonicalNameHash, MAX_NAME_BYTES, MAX_EMOJI_COUNT }
    from '../../../wrappers/normalization';
import { corpusUnits, sha, B, hex, bytesHex } from './_corpus';

const s = await deployStack({});
const L = (x: string | Buffer) =>
    beginCell().storeBuffer(typeof x === 'string' ? Buffer.from(x, 'utf-8') : x).endCell();

interface Ans { bits: number; addr: string | null; exit: number }
async function dnsres(at: Address, q: string | Buffer, cat = 0n): Promise<Ans> {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve',
            [{ type: 'slice', cell: L(q) } as any, { type: 'int', value: cat } as any]);
        if (r.exitCode !== 0) return { bits: -1, addr: null, exit: r.exitCode };
        const e: any = r.stack[1];
        const rec: Cell | null = e?.type === 'cell' ? e.cell : null;
        let addr: string | null = null;
        if (rec) { const p = rec.beginParse(); if (p.remainingBits >= 16) p.loadUint(16);
                   if (p.remainingBits >= 267) addr = p.loadAddress().toString(); }
        return { bits: Number((r.stack[0] as any).value), addr, exit: 0 };
    } catch (e: any) { return { bits: -1, addr: null, exit: e?.exitCode ?? -999 }; }
}
async function byIndex(idx: bigint): Promise<string> {
    const r = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
        [{ type: 'int', value: idx } as any]);
    return r.stackReader.readAddress().toString();
}
async function checkName(c: Cell, count: number): Promise<{ exit: number; units: number }> {
    const r = await s.bc.runGetMethod(s.registrar, 'checkName',
        [{ type: 'cell', cell: c } as any, { type: 'int', value: BigInt(count) } as any]);
    if (r.exitCode !== 0) return { exit: r.exitCode, units: -1 };
    return { exit: 0, units: Number((r.stack[0] as any).value) };
}
async function emojiUnitsOf(c: Cell): Promise<number> {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'emojiUnitsOf', [{ type: 'cell', cell: c } as any]);
        if (r.exitCode !== 0) return -r.exitCode;
        return Number((r.stack[0] as any).value);
    } catch (e: any) { return -(e?.exitCode ?? 999); }
}

const units = corpusUnits();
console.log(`# SWEEP A — frozen corpus, ${units.length} units`);
console.log(`# collection ${s.collection.toString()}`);

const fail: string[] = [];
const note = (t: string) => { fail.push(t); if (fail.length <= 40) console.log('  ! ' + t); };

let rejected = 0, nonRoundTrip = 0;
const t0 = Date.now();
for (let i = 0; i < units.length; i++) {
    const raw = units[i];
    const n = normalizeEmojiName(raw);
    if (!n.ok) { rejected++; note(`TABLE UNIT REJECTED BY NORMALIZER  ${hex(raw)} reason=${n.reason}`); continue; }
    if (n.canonical !== raw) nonRoundTrip++;

    const nm = n.canonical;
    const buf = Buffer.from(nm, 'utf-8');
    const c = nameCell(nm);

    // ---- 1. the four TS hash sites must agree
    const h1 = regNameHash(nm);                       // wrappers/EmojiRegistrarV4
    const h2 = canonicalNameHash(nm);                 // wrappers/normalization
    const h3 = sha(buf);                              // this file, direct
    const h4 = BigInt('0x' + c.hash().toString('hex'));   // cell hash — must DIFFER
    if (h1 !== h3 || h2 !== h3) note(`TS HASH DIVERGENCE ${hex(nm)} ${B(h1)} ${B(h2)} ${B(h3)}`);

    // ---- 2. the chain's own view of the bytes
    const chk = await checkName(c, n.emojiCount);
    if (chk.exit !== 0) { note(`checkName REFUSES a frozen unit ${hex(nm)} exit=${chk.exit}`); continue; }
    if (chk.units !== n.emojiCount) note(`unit-count divergence ${hex(nm)} ts=${n.emojiCount} chain=${chk.units}`);
    const eu = await emojiUnitsOf(c);
    if (eu !== n.emojiCount) note(`emojiUnitsOf divergence ${hex(nm)} ts=${n.emojiCount} chain=${eu}`);

    // ---- 3. index -> address, three routes
    const aIdx = await byIndex(h3);
    const aWrap = itemAddress(ITEM_CODE(), h3, s.collection).toString();
    if (aIdx !== aWrap) note(`wrapper itemAddress != get_nft_address_by_index ${hex(nm)}`);

    // ---- 4. resolution, all three client shapes a real .ton client produces
    const A = await dnsres(s.collection, '\0' + nm + '\0');           // zone-table client
    const Bq = await dnsres(s.collection, '\0emoji\0' + nm + '\0');   // root-walking client
    const C = await dnsres(s.collection, nm + '\0');                  // item-style parent
    for (const [tag, r, want] of [['A', A, 8 + buf.length * 8],
                                  ['B', Bq, 56 + buf.length * 8],
                                  ['C', C, buf.length * 8]] as [string, Ans, number][]) {
        if (r.exit !== 0) { note(`dnsresolve ${tag} THREW ${r.exit} for ${hex(nm)}`); continue; }
        if (r.bits !== want) note(`dnsresolve ${tag} bits ${r.bits} != ${want} for ${hex(nm)}`);
        if (r.addr !== aIdx) note(`RESOLUTION != INDEX (${tag}) ${hex(nm)} res=${r.addr} idx=${aIdx}`);
    }
    if (i % 250 === 0) process.stdout.write(`  ..${i} (${Date.now() - t0}ms)\n`);
}

console.log(`\n# frozen units ..................... ${units.length}`);
console.log(`# rejected by the TS normalizer ..... ${rejected}`);
console.log(`# table spelling != canonical ....... ${nonRoundTrip}`);
console.log(`# DIVERGENCES ....................... ${fail.length}`);
console.log(`# elapsed ........................... ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (fail.length > 40) console.log(`  (${fail.length - 40} more suppressed)`);
