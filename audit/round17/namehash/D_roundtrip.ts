/**
 * R17 / SWEEP D — THE WHOLE CORPUS, REGISTERED AND THEN RESOLVED.
 *
 * Not a sample. Every one of the 1855 canonical names is minted through a real
 * issuance path, and then resolved through the collection's own `dnsresolve`
 * with the label bytes a real `.ton` client sends. Any name where registration
 * succeeds and resolution misses is a finding.
 *
 * Two issuance paths are driven:
 *   - AdminMint for all 1855 (one message per name, admin-funded)
 *   - the paid Commit/Reveal path for a stratified sample, to prove the paid
 *     door hashes the same bytes as the admin door.
 */
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, ITEM_CODE, nameCell, attest, ATT_PURPOSE, sigUntil, uriSuffixCell,
    exitOf, registerOps, regNameHash,
} from '../../../tests/_fixture';
import {
    adminMintBody, setNftCollectionBody, commitBody, commitmentHash, revealBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../../../wrappers/EmojiNft';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { corpusUnits, sha, hex } from './_corpus';

const s = await deployStack({ fund: '5000' });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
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

const names = [...new Set(corpusUnits().map(u => normalizeEmojiName(u)).filter(r => r.ok).map(r => r.canonical))];
console.log(`# SWEEP D — ${names.length} canonical names, register then resolve\n`);

let minted = 0, mintFail = 0, resolveMiss = 0, itemDead = 0, itemNotResolving = 0, idxMismatch = 0;
const bad: string[] = [];
const t0 = Date.now();

for (let i = 0; i < names.length; i++) {
    const nm = names[i];
    const cnt = normalizeEmojiName(nm).emojiCount;
    const h = sha(nm);
    const content = uriSuffixCell(nm);
    const su = sigUntil(s.bc);
    const sig = attest(h, cnt, content, s.signer.secretKey, su, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
    const r = await s.admin.send({
        to: s.registrar, value: GRAM('3'), sendMode: 1,
        body: adminMintBody({ nameHash: h, emojiCount: cnt, numYears: 1, sigValidUntil: su,
                              owner: holder.address, rawName: nameCell(nm), content, signature: sig }),
    });
    const e = exitOf(r, s.registrar);
    if (e !== 0) { mintFail++; if (bad.length < 20) bad.push(`MINT FAIL exit=${e} [${hex(nm)}]`); continue; }
    minted++;

    const want = itemAddress(ITEM_CODE(), h, s.collection);
    const acct = await s.bc.getContract(want);
    if (acct.accountState?.type !== 'active') { itemDead++; if (bad.length < 20) bad.push(`ITEM NOT DEPLOYED [${hex(nm)}]`); continue; }

    // resolve exactly as a wallet does: strip the suffix, send "\0<label>\0"
    const a = await dnsres(s.collection, '\0' + nm + '\0');
    if (a.addr !== want.toString()) { resolveMiss++; if (bad.length < 20) bad.push(`ROUTER MISS [${hex(nm)}] ${a.addr} != ${want}`); continue; }
    // and the root-walking shape
    const b = await dnsres(s.collection, '\0emoji\0' + nm + '\0');
    if (b.addr !== want.toString()) { resolveMiss++; if (bad.length < 20) bad.push(`ROUTER MISS(B) [${hex(nm)}]`); continue; }
    // second hop: the item must answer the trailing self byte as RESOLVED
    const c = await dnsres(want, '\0');
    if (c.bits !== 8) { itemNotResolving++; if (bad.length < 20) bad.push(`ITEM NOT RESOLVING [${hex(nm)}] bits=${c.bits} exit=${c.exit}`); continue; }
    // and its index is the hash of exactly those bytes
    const nd = await s.bc.runGetMethod(want, 'get_nft_data');
    const rd = nd.stackReader; rd.readNumber();
    if (rd.readBigNumber() !== h) { idxMismatch++; if (bad.length < 20) bad.push(`INDEX != sha256(name) [${hex(nm)}]`); }

    if (i % 200 === 0) process.stdout.write(`  ..${i}/${names.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)\n`);
}

console.log(`\n# names ................................ ${names.length}`);
console.log(`# minted (AdminMint, exit 0) ........... ${minted}`);
console.log(`# mint failures ........................ ${mintFail}`);
console.log(`# item not deployed .................... ${itemDead}`);
console.log(`# router resolved to the WRONG item .... ${resolveMiss}`);
console.log(`# item did not answer "\\0" as resolved . ${itemNotResolving}`);
console.log(`# item index != sha256(name bytes) ..... ${idxMismatch}`);
console.log(`# elapsed .............................. ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (bad.length) console.log('\n' + bad.join('\n'));

// -------------------------------------------------- the PAID door, sampled
console.log('\n# paid Commit/Reveal door — stratified sample');
const sample: string[] = [];
for (let k = 0; k < names.length; k += Math.floor(names.length / 24)) sample.push(names[k]);
let paidOk = 0, paidBad = 0;
for (let i = 0; i + 1 < sample.length; i += 2) {
    const nm = sample[i] + sample[i + 1];
    const nr = normalizeEmojiName(nm);
    if (!nr.ok || nr.canonical !== nm) continue;
    const h = regNameHash(nm);
    const content = uriSuffixCell(nm);
    const salt = BigInt(i + 1);
    await holder.send({ to: s.registrar, value: GRAM('0.1'), sendMode: 1,
        body: commitBody(commitmentHash(h, salt, holder.address)) });
    s.bc.now! += 120;
    const su = sigUntil(s.bc);
    const sig = attest(h, nr.emojiCount, content, s.signer.secretKey, su, s.registrar, holder.address, 0n, ATT_PURPOSE.reveal);
    const ops = await registerOps(s.bc, s.registrar, nm);
    const r = await holder.send({
        to: s.registrar, value: GRAM('120') + ops, sendMode: 1,
        body: revealBody({ nameHash: h, salt, emojiCount: nr.emojiCount, numYears: 1,
                           sigValidUntil: su, newOwner: holder.address,
                           rawName: nameCell(nm), content, signature: sig }),
    });
    const want = itemAddress(ITEM_CODE(), h, s.collection);
    const a = await dnsres(s.collection, '\0' + nm + '\0');
    const alive = (await s.bc.getContract(want)).accountState?.type === 'active';
    if (exitOf(r, s.registrar) === 0 && alive && a.addr === want.toString()) paidOk++;
    else { paidBad++; console.log(`  ! [${hex(nm)}] exit=${exitOf(r, s.registrar)} alive=${alive} res=${a.addr}`); }
}
console.log(`  paid reveals that registered AND resolved to the same item: ${paidOk} / ${paidOk + paidBad}`);
