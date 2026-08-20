/**
 * R9 NFT audit · 06 — follow-ups on the leads from 03/05.
 *
 *  1. self-delegation: SetResolver(collection) — does a walking client loop?
 *  2. addr_none on every collection address setter (uncatalogued exit 9?)
 *  3. item owner in an unreachable workchain
 *  4. SetContent has NO byte-alignment check — what a real snake decoder does
 *  5. R9-3: encode/decode round trip vs what an HTTP origin actually receives
 *
 * Run:  npx tsx audit/round9-nft/06-followups.ts
 */
import { beginCell, Cell, Address } from '@ton/core';
import { internal } from '@ton/sandbox';
import { deployStack, GRAM, exitOf } from '../../tests/_fixture';
import {
    setResolverBody, changeAdminBody, setMinterBody, setContentBody,
    uriPrefixCell, offchainContentCell, mintBody, transferBody, Op,
} from '../../wrappers/EmojiNft';
import { uriSuffixCell, encodeUriSuffix, decodeUriSuffix } from '../../wrappers/EmojiRegistrarV4';

const s = await deployStack({ fund: '200' });
const alice = await s.bc.treasury('alice');
const sliceOf = (b: Buffer) => beginCell().storeBuffer(b).endCell();
const Z = Buffer.from([0]);
const EM = Buffer.from('emoji', 'ascii');

// ---------------------------------------------------------------- 1
console.log('=== 1. SetResolver(collection itself) — walk termination ===');
console.log('  SetResolver(self) exit',
    exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setResolverBody(s.collection) }), s.collection));
async function walkLoop(query: Buffer, maxHops = 12) {
    let cur = s.collection, q = query, hops = 0;
    const trail: string[] = [];
    while (hops++ < maxHops) {
        let bits: number, rec: Cell | null;
        try {
            const r = await s.bc.runGetMethod(cur, 'dnsresolve', [
                { type: 'slice', cell: sliceOf(q) } as any, { type: 'int', value: 0n } as any]);
            bits = Number(r.stackReader.readBigNumber()); rec = r.stackReader.readCellOpt();
        } catch (e: any) { trail.push('THROW ' + String(e.message).slice(-20)); break; }
        trail.push(`h${hops}:${bits}/${q.length * 8}${rec ? '' : ' null'}`);
        if (bits === 0) { trail.push('NOT FOUND'); break; }
        if (!rec) { trail.push('terminal'); break; }
        const sl = rec.beginParse();
        if (sl.preloadUint(16) !== 0xba93) { trail.push('record'); break; }
        sl.loadUint(16); cur = sl.loadAddress();
        if (bits >= q.length * 8) { trail.push('NOTHING LEFT (client-dependent)'); break; }
        q = q.subarray(bits / 8);
    }
    return trail.join(' -> ') + (hops > maxHops ? '  *** DID NOT TERMINATE ***' : '');
}
console.log('  model B "\\0emoji\\0x\\0" :', await walkLoop(Buffer.concat([Z, EM, Z, Buffer.from('x'), Z])));
console.log('  model A "\\0x\\0"        :', await walkLoop(Buffer.concat([Z, Buffer.from('x'), Z])));
console.log('  "\\0emoji\\0"            :', await walkLoop(Buffer.concat([Z, EM, Z])));

// ---------------------------------------------------------------- 2
console.log('\n=== 2. addr_none on the collection address setters ===');
for (const [name, op] of [['ChangeAdmin', 0x94e81068], ['SetMinter', 0x61b4dd35], ['SetResolver', 0x61b4dd3a]] as [string, number][]) {
    const r = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
        body: beginCell().storeUint(op, 32).storeUint(0n, 64).storeAddress(null).endCell() });
    const zr = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
        body: beginCell().storeUint(op, 32).storeUint(0n, 64)
            .storeAddress(new Address(0, Buffer.alloc(32, 0))).endCell() });
    console.log(`  ${name.padEnd(12)} addr_none -> exit ${exitOf(r, s.collection)}   zero-hash -> exit ${exitOf(zr, s.collection)} (410 = ERR_ZERO_ADDRESS)`);
}

// ---------------------------------------------------------------- 3
console.log('\n=== 3. item owner in an unreachable workchain ===');
{
    const h = 0xaa01n;
    await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
        nameHash: h, owner: alice.address, expiresAt: s.bc.now! + 100000, isReserved: false,
        emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell('W') }) });
    // hand-built addr_std with workchain 5 (no such workchain)
    const wc5 = beginCell().storeUint(Op.transfer, 32).storeUint(0n, 64)
        .storeUint(0b100, 3).storeInt(5, 8).storeBuffer(alice.address.hash)  // addr_std, wc=5
        .storeAddress(alice.address).storeBit(false).storeCoins(0n).storeBit(false).endCell();
    const r = await alice.send({ to: s.itemAddr(h), value: GRAM('0.5'), body: wc5 });
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data')).stackReader;
    st.readBigNumber(); st.readBigNumber(); st.readAddress();
    console.log('  transfer to workchain 5 exit', exitOf(r, s.itemAddr(h)), ' owner now', st.readAddressOpt()?.toString());
}

// ---------------------------------------------------------------- 4
console.log('\n=== 4. SetContent has no byte-alignment check ===');
{
    const BASE = 'https://api.emojiverse.xyz/item/';
    for (const extra of [0, 1, 4, 7]) {
        const b = beginCell().storeBuffer(Buffer.from(BASE, 'ascii'));
        for (let i = 0; i < extra; i++) b.storeBit(false);
        const cc = b.endCell();
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: setContentBody(offchainContentCell('https://x/c.json'), cc) });
        const g = await s.bc.runGetMethod(s.collection, 'get_nft_content', [
            { type: 'int', value: 1n } as any,
            { type: 'cell', cell: uriSuffixCell('\u{1F680}') } as any]);
        const root = g.stackReader.readCell();
        // what @ton/core's own string reader does with the concatenated snake
        let decoded: string;
        try { decoded = root.beginParse().skip(8).loadStringTail(); }
        catch (e: any) { decoded = 'DECODER THROWS: ' + e.message; }
        console.log(`  commonContent = ${cc.bits.length} bits (+${extra})  SetContent exit ${exitOf(r, s.collection)}` +
                    `  rootBits ${root.bits.length}  loadStringTail -> ${JSON.stringify(decoded)}`);
    }
}

// ---------------------------------------------------------------- 5
console.log('\n=== 5. R9-3 encode/decode round trip ===');
{
    const names = ['\u{1F680}', '#️⃣', '\u{1F680}#️⃣', '*️⃣', '1️⃣'];
    for (const n of names) {
        const enc = encodeUriSuffix(n).toString('utf-8');
        const dec = decodeUriSuffix(enc);
        // what a server sees: the client percent-encodes the non-ASCII, the server
        // decodes ONCE, then the route calls decodeUriSuffix on the result.
        const overWire = encodeURI('https://h/item/' + enc);
        const serverPath = decodeURIComponent(new URL(overWire).pathname).replace(/^\/item\//, '');
        console.log(`  name=${JSON.stringify(n)}`);
        console.log(`     onchain=${JSON.stringify(enc)}  decodeUriSuffix(onchain)===name: ${dec === n}`);
        console.log(`     wire=${overWire}`);
        console.log(`     server after ONE url-decode = ${JSON.stringify(serverPath)}` +
                    `  then decodeUriSuffix -> ${JSON.stringify(decodeUriSuffix(serverPath))}` +
                    `  === name: ${decodeUriSuffix(serverPath) === n}` +
                    `  | WITHOUT decodeUriSuffix: ${serverPath === n}`);
    }
    // a signer-supplied note that is not a name: does % survive?
    for (const raw of ['%23', 'a%3Fb', '../../admin', 'x/y']) {
        console.log(`  raw content ${JSON.stringify(raw)} -> registrar assertUriSuffix would ACCEPT` +
                    ` (all bytes >=0x21, no # or ?)  decodeUriSuffix -> ${JSON.stringify(decodeUriSuffix(raw))}`);
    }
}
