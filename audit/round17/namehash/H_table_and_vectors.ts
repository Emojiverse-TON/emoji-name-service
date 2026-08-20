/**
 * R17 / SWEEP H — the two artifacts a third party is told to trust:
 *   wrappers/emoji-table.json (policyHash commits to it)
 *   conformance-vectors.json  (published so a client can prove equivalence)
 * measured against the chain's own answer and against the canonical hash.
 * Plus the legacy shared resolver's copy of the same seam.
 */
import { beginCell, Cell, Address } from '@ton/core';
import { deployStack, GRAM, nameCell, ITEM_CODE, uriSuffixCell, attest, ATT_PURPOSE,
         sigUntil, exitOf } from '../../../tests/_fixture';
import { adminMintBody, setNftCollectionBody, addResolverBody } from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../../../wrappers/EmojiNft';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { corpusUnits, frozen, fromHexSeq, conformanceVectors, sha, hex } from './_corpus';

const s = await deployStack({ fund: '400' });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
const holder = await s.bc.treasury('holder');
const L = (x: string) => beginCell().storeBuffer(Buffer.from(x, 'utf-8')).endCell();

async function dnsres(at: Address, q: string, cat = 0n) {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve',
            [{ type: 'slice', cell: L(q) } as any, { type: 'int', value: cat } as any]);
        if (r.exitCode !== 0) return { bits: -1, addr: null as string | null, exit: r.exitCode };
        const e: any = r.stack[1];
        const rec: Cell | null = e?.type === 'cell' ? e.cell : null;
        let addr: string | null = null;
        if (rec) { const p = rec.beginParse(); if (p.remainingBits >= 16) p.loadUint(16);
                   if (p.remainingBits >= 267) addr = p.loadAddress().toString(); }
        return { bits: Number((r.stack[0] as any).value), addr, exit: 0 };
    } catch (e: any) { return { bits: -1, addr: null as string | null, exit: e?.exitCode ?? -999 }; }
}
async function chk(nm: string, c: number) {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName',
            [{ type: 'cell', cell: nameCell(nm) } as any, { type: 'int', value: BigInt(c) } as any]);
        return r.exitCode;
    } catch (e: any) { return e?.exitCode ?? -999; }
}

// ---------------------------------------------------- 1. the frozen table's spellings
const t = frozen();
const entries = [...t.codepoints, ...t.sequences];
let differ = 0; const ex: string[] = [];
for (const e of entries) {
    const raw = fromHexSeq(e);
    const n = normalizeEmojiName(raw);
    if (n.ok && n.canonical !== raw) {
        differ++;
        if (ex.length < 8) ex.push(`${e}  table[${hex(raw)}] -> canonical[${hex(n.canonical)}]`);
    }
}
console.log(`# 1. wrappers/emoji-table.json entries whose LITERAL spelling is NOT the canonical name`);
console.log(`     ${differ} of ${entries.length}`);
for (const l of ex) console.log('     ' + l);
console.log(`     A client that enumerates the table and hashes the entry verbatim derives ${differ}`);
console.log(`     wrong indexes. canonicalNameHash(entry) is the only correct route.\n`);

// verify: the literal spelling is ALSO chain-admitted (so it silently resolves to a ghost)
let literalAdmitted = 0;
for (const e of entries) {
    const raw = fromHexSeq(e);
    const n = normalizeEmojiName(raw);
    if (!n.ok || n.canonical === raw) continue;
    if (await chk(raw, n.emojiCount) === 0) literalAdmitted++;
}
console.log(`     of those ${differ}, checkName ACCEPTS the literal spelling for ${literalAdmitted}`);
console.log(`     (i.e. each is a second, chain-registrable name that renders the same)\n`);

// ------------------------------------------------- 2. conformance-vectors.json
const vecs = conformanceVectors();
let vecOk = 0, vecBad = 0; const vecEx: string[] = [];
for (const v of vecs) {
    const r = normalizeEmojiName(v.input);
    const agree = r.ok === !!v.ok && (!v.ok || (r.canonical === (v.canonical ?? r.canonical)
                                                && r.emojiCount === (v.emojiCount ?? r.emojiCount)));
    if (!agree) { vecBad++; if (vecEx.length < 6) vecEx.push(`${JSON.stringify(v.input)} vector=${v.ok} lib=${r.ok}/${r.reason ?? ''}`); }
    else vecOk++;
    // and the chain's verdict on the canonical form
    if (r.ok) {
        const e = await chk(r.canonical, r.emojiCount);
        if ((e === 0) !== !!v.ok) { vecBad++; vecEx.push(`CHAIN ${JSON.stringify(v.input)} exit=${e} vector.ok=${v.ok}`); }
    }
}
console.log(`# 2. conformance-vectors.json: ${vecs.length} vectors, ${vecOk} agree with the shipped`);
console.log(`     normalizer AND the chain, ${vecBad} disagree`);
for (const l of vecEx) console.log('     ' + l);

// -------------------------------- 3. the legacy shared resolver: same label -> same key?
console.log(`\n# 3. emoji_resolver_v2 (still wired via AddResolver) — same label, same key?`);
const probes = ['\u{1F680}\u{1F319}', '❤️\u{1F680}', '1️⃣\u{1F680}', '🇺🇸\u{1F680}'];
let resOk = 0;
for (const nm of probes) {
    const n = normalizeEmojiName(nm);
    const h = sha(nm);
    const content = uriSuffixCell(nm);
    const su = sigUntil(s.bc);
    const sig = attest(h, n.emojiCount, content, s.signer.secretKey, su, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('3'), sendMode: 1,
        body: adminMintBody({ nameHash: h, emojiCount: n.emojiCount, numYears: 1, sigValidUntil: su,
                              owner: holder.address, rawName: nameCell(nm), content, signature: sig }) });
    const viaCollection = await dnsres(s.collection, '\0' + nm + '\0');
    const viaResolver = await dnsres(s.resolver, '\0' + nm + '\0');
    const item = itemAddress(ITEM_CODE(), h, s.collection).toString();
    const agree = viaCollection.addr === item && viaResolver.bits > 0;
    if (agree) resOk++;
    console.log(`   [${hex(nm)}] mint=${exitOf(r, s.registrar)}` +
                ` collection->${viaCollection.addr === item ? 'item' : viaCollection.addr}` +
                ` resolver bits=${viaResolver.bits} (name known there = ${viaResolver.bits > 0})`);
}
console.log(`   ${resOk}/${probes.length} agree on the key derived from the same label bytes`);
