/**
 * R9 NFT audit · 02 — get_nft_content CELL BUDGET, exactly.
 *
 * root = storeUint(0x01,8) . storeSlice(commonContent) . storeRef(individual)
 *   bits = 8 + |commonContent|        ceiling 1023
 *   refs = refs(commonContent) + 1    ceiling 4
 *
 * Measures:
 *  - the real overflow point vs MAX_COMMON_CONTENT_BITS = 900
 *  - the SetContent bound at 899/900/901 and with refs
 *  - byte-ALIGNMENT: SetContent never checks it, and the composed URI is a
 *    snake string that every decoder reads byte-wise
 *  - what a maximal individualContent (127 bytes, the registrar's own ceiling)
 *    does to the total
 *
 * Run:  npx tsx audit/round9-nft/02-nft-content-bits.ts
 */
import { beginCell, Cell, contractAddress, Address } from '@ton/core';
import { internal } from '@ton/sandbox';
import { deployStack, GRAM, exitOf, COL_CODE, ITEM_CODE } from '../../tests/_fixture';
import { setContentBody, offchainContentCell, uriPrefixCell, mintBody } from '../../wrappers/EmojiNft';
import { uriSuffixCell, encodeUriSuffix } from '../../wrappers/EmojiRegistrarV4';

const s = await deployStack({ fund: '200' });
const ERR_BAD_CONTENT = 409;

/** raw cell with exactly n bits (n<=1023), no refs */
const bitsCell = (n: number) => {
    const b = beginCell();
    for (let i = 0; i < n; i++) b.storeBit(i % 7 === 0);
    return b.endCell();
};

async function trySetContent(cc: Cell) {
    const r = await s.admin.send({
        to: s.collection, value: GRAM('0.3'),
        body: setContentBody(offchainContentCell('https://x/c.json'), cc),
    });
    return exitOf(r, s.collection);
}

async function nftContent(individual: Cell) {
    try {
        const r = await s.bc.runGetMethod(s.collection, 'get_nft_content', [
            { type: 'int', value: 1n } as any,
            { type: 'cell', cell: individual } as any,
        ]);
        const c = r.stackReader.readCell();
        return { ok: true, exit: r.exitCode, bits: c.bits.length, refs: c.refs.length, cell: c };
    } catch (e: any) {
        return { ok: false, err: String(e.message ?? e) };
    }
}

console.log('=== A. SetContent bound (MAX_COMMON_CONTENT_BITS = 900) ===');
for (const n of [0, 8, 896, 899, 900, 901, 904, 1015, 1016, 1023]) {
    console.log(`  ${String(n).padStart(4)} bits -> exit ${await trySetContent(bitsCell(n))}`);
}
console.log('  1 ref, 8 bits ->  exit',
    await trySetContent(beginCell().storeUint(0, 8).storeRef(beginCell().endCell()).endCell()));

console.log('\n=== B. get_nft_content at the accepted maximum (900 bits) ===');
console.log('  SetContent(900) exit:', await trySetContent(bitsCell(900)));
const maxSuffix = uriSuffixCell('#'.repeat(42));            // 42*3 = 126 bytes = 1008 bits
console.log('  maximal individualContent bits:', maxSuffix.bits.length, 'refs:', maxSuffix.refs.length);
console.log('  get_nft_content ->', JSON.stringify(await nftContent(maxSuffix), (k, v) => k === 'cell' ? undefined : v));
console.log('  expected root bits = 8 + 900 =', 8 + 900, ' ceiling 1023');

console.log('\n=== C. the REAL overflow point, reached by deploying past the setter ===');
// R7-15 territory: the constructor reads storage verbatim, the wrapper's
// assertDeployableCollection is the only gate and it is off-chain.
async function deployWithCommon(cc: Cell) {
    const dns = beginCell().storeAddress(s.admin.address).storeAddress(null).storeUint(0, 32).endCell();
    const ops = beginCell()
        .storeUint(5, 16).storeUint(100, 16).storeAddress(s.admin.address)
        .storeRef(dns).storeBit(false)
        .storeAddress(null).storeUint(0, 32)
        .storeAddress(null).storeUint(0, 32).endCell();
    const data = beginCell()
        .storeUint(BigInt(cc.bits.length), 64)      // vanitySalt: unique address per case
        .storeAddress(s.admin.address).storeAddress(s.admin.address)
        .storeRef(ITEM_CODE()).storeRef(offchainContentCell('https://x/c.json'))
        .storeRef(cc).storeRef(ops).endCell();
    const addr = contractAddress(0, { code: COL_CODE(), data });
    await s.bc.sendMessage(internal({
        from: s.admin.address, to: addr, value: GRAM('2'),
        body: beginCell().endCell(), stateInit: { code: COL_CODE(), data },
    }));
    return addr;
}
for (const n of [1008, 1014, 1015, 1016, 1023]) {
    const addr = await deployWithCommon(bitsCell(n));
    try {
        const r = await s.bc.runGetMethod(addr, 'get_nft_content', [
            { type: 'int', value: 1n } as any,
            { type: 'cell', cell: uriSuffixCell('A') } as any]);
        const c = r.stackReader.readCell();
        console.log(`  common=${String(n).padStart(4)} -> OK   root bits=${c.bits.length} refs=${c.refs.length} (exit ${r.exitCode})`);
    } catch (e: any) {
        console.log(`  common=${String(n).padStart(4)} -> THROW ${String(e.message ?? e).slice(0, 90)}`);
    }
}

console.log('\n=== D. BYTE ALIGNMENT — SetContent never checks it ===');
// restore a sane, ALIGNED base URI first and prove the happy path decodes
const BASE = 'https://api.emojiverse.xyz/item/';
console.log('  SetContent(aligned base URI) exit:', await trySetContent(uriPrefixCell(BASE)));
function decodeOffchain(root: Cell): string {
    // TEP-64 offchain#01 + snake string: tag, root bits, then follow ref[0]
    const sl = root.beginParse();
    const tag = sl.loadUint(8);
    if (tag !== 0x01) throw new Error('tag ' + tag);
    let out = Buffer.alloc(0);
    let cur = sl;
    for (;;) {
        const whole = Math.floor(cur.remainingBits / 8);
        const rem = cur.remainingBits % 8;
        out = Buffer.concat([out, cur.loadBuffer(whole)]);
        if (rem) { cur.loadBits(rem); out = Buffer.concat([out, Buffer.from(`<${rem} STRAY BITS>`)]); }
        if (cur.remainingRefs === 0) break;
        cur = cur.loadRef().beginParse();
    }
    return out.toString('utf-8');
}
{
    const r = await nftContent(uriSuffixCell('\u{1F680}\u{1F319}'));
    console.log('  aligned  ->', JSON.stringify(decodeOffchain(r.cell!)));
}
// now a base URI that is 1 bit short of byte-aligned. Accepted by SetContent.
const skew = beginCell().storeBuffer(Buffer.from(BASE, 'ascii')).storeBit(false).endCell();
console.log('  SetContent(base URI + 1 stray bit, %d bits) exit: %s', skew.bits.length, await trySetContent(skew));
{
    const r = await nftContent(uriSuffixCell('\u{1F680}\u{1F319}'));
    console.log('  misaligned root bits=%d -> %s', r.cell!.bits.length, JSON.stringify(decodeOffchain(r.cell!)));
}

console.log('\n=== E. R9-3 percent-encoding round trip through get_nft_content ===');
console.log('  SetContent(restore) exit:', await trySetContent(uriPrefixCell(BASE)));
for (const name of ['\u{1F680}\u{1F319}', '#️⃣', '\u{1F680}#️⃣', '#️⃣'.repeat(7)]) {
    const suf = uriSuffixCell(name);
    const r = await nftContent(suf);
    const uri = decodeOffchain(r.cell!);
    console.log('  name=%s  suffixBytes=%d  rootBits=%d  uri=%s',
        JSON.stringify(name), encodeUriSuffix(name).length, r.cell!.bits.length, JSON.stringify(uri));
    // what an origin actually receives for the path
    try {
        const u = new URL(uri);
        console.log('      new URL().pathname =', JSON.stringify(decodeURIComponent(u.pathname)),
                    ' hash=', JSON.stringify(u.hash), ' search=', JSON.stringify(u.search));
    } catch (e: any) { console.log('      new URL() THROWS', e.message); }
}
