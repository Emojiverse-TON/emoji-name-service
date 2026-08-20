// R9-URI audit 03 — IS assertUriSuffix ON EVERY ISSUANCE PATH?
//
// Four registrar paths carry `content`: Reveal, StartAuction, AdminMint,
// AdminImport (auction settlement re-uses the cell StartAuction validated).
// This file fires a raw `#` at all four AND at the one path that does not go
// through the registrar at all: the collection's own `Mint`, which
// emoji_nft_collection.tolk accepts from `storage.minter` OR `storage.admin`.
//
// Run:  npx tsx audit/round9-uri/03-issuance-paths.ts
import { beginCell, Cell } from '@ton/core';
import { deployStack, GRAM } from '../../tests/_fixture';
import {
    regNameHash, revealBody, commitBody, commitmentHash, adminMintBody, adminImportBody,
    startAuctionBody, signAttestationV2, setNftCollectionBody, uriSuffixCell,
} from '../../wrappers/EmojiRegistrarV4';
import { mintBody, itemAddress , announceMinterBody } from '../../wrappers/EmojiNft';
import { ITEM_CODE } from '../../tests/_fixture';

const BASE = 'https://api.emojiverse.xyz/item/';
const raw = (s: string) => beginCell().storeBuffer(
    Buffer.from(s, [...s].some(c => c.codePointAt(0)! > 0xff) ? 'utf8' : 'binary')).endCell();
const BAD = raw('🚀#🌙');                 // a raw '#', the R9-3 byte

const s = await deployStack();
const alice = await s.bc.treasury('alice');
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });

const exitOf = (res: any, dest: string) => {
    const tx = res.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === dest && !t.inMessage?.info?.bounced);
    return (tx!.description as any).computePhase.exitCode;
};
// R24-1: the attestation binds the PAYER, so the caller says who sends.
const att = (h: bigint, c: number, content: Cell, sender: Address) =>
    signAttestationV2(h, c, content, s.signer.secretKey, 4102444800, s.registrar, sender);

console.log('--- registrar paths, raw "#" in content (expect 460 on all four) ---');

// 1. Reveal
{
    const NAME = '🚀🌙', h = regNameHash(NAME), salt = 7n;
    await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
    s.bc.now! += 120;
    const r = await alice.send({ to: s.registrar, value: GRAM('200'), body: revealBody({
        nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME,
        content: BAD, signature: att(h, 2, BAD, alice.address) }) });
    console.log('  Reveal        exit', exitOf(r, s.registrar.toString()));
}
// 2. AdminMint
{
    const NAME = '🌙🚀', h = regNameHash(NAME);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: adminMintBody({
        nameHash: h, emojiCount: 2, numYears: 1, owner: alice.address, name: NAME,
        content: BAD, signature: att(h, 2, BAD, s.admin.address) }) });
    console.log('  AdminMint     exit', exitOf(r, s.registrar.toString()));
}
// 3. AdminImport
{
    const NAME = '🔥🚀', h = regNameHash(NAME);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: adminImportBody({
        nameHash: h, emojiCount: 2, expiresAt: s.bc.now! + 86400 * 30, owner: alice.address, name: NAME,
        content: BAD, signature: att(h, 2, BAD, s.admin.address) }) });
    console.log('  AdminImport   exit', exitOf(r, s.registrar.toString()));
}
// 4. StartAuction
{
    const NAME = '🔥', h = regNameHash(NAME);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: 1, startBid: GRAM('200'), duration: 86400, name: NAME,
        content: BAD, signature: att(h, 1, BAD, s.admin.address) }) });
    console.log('  StartAuction  exit', exitOf(r, s.registrar.toString()));
}

console.log('\n--- the fifth path: emoji_nft_collection Mint, accepted from storage.admin ---');
{
    const NAME = '🎉🚀', h = regNameHash(NAME);
    const r = await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
        nameHash: h, owner: alice.address, expiresAt: s.bc.now! + 86400 * 365, isReserved: false,
        emojiCount: 2, syncNonce: 1, individualContent: BAD }) });
    console.log('  collection Mint(raw #)  exit', exitOf(r, s.collection.toString()));

    const item = itemAddress(ITEM_CODE(), h, s.collection);
    const d = await s.bc.runGetMethod(item, 'get_nft_data', []);
    const stored = (d.stack[4] as any).cell as Cell;
    const p = stored.beginParse();
    const sfx = p.loadBuffer(p.remainingBits / 8).toString('utf8');
    console.log('  item individualContent  =', JSON.stringify(sfx));
    const u = new URL(BASE + sfx);
    console.log('  composed URI            =', BASE + sfx);
    console.log('  origin receives         =', u.pathname, u.hash ? '(fragment ' + u.hash + ')' : '');
    console.log('  -> aliases onto         =', decodeURIComponent(u.pathname).replace(/^\/item\//, ''));
}
{   // and the V7-31 byte, for completeness
    const NAME = '🎉🌙', h = regNameHash(NAME);
    const r = await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
        nameHash: h, owner: alice.address, expiresAt: s.bc.now! + 86400 * 365, isReserved: false,
        emojiCount: 2, syncNonce: 1, individualContent: raw('\x00https://x/y') }) });
    console.log('  collection Mint(NUL)    exit', exitOf(r, s.collection.toString()));
}
{   // and a multi-cell / ref-bearing content, which assertUriSuffix also refuses
    const NAME = '🎉🔥', h = regNameHash(NAME);
    const withRef = beginCell().storeBuffer(Buffer.from('abc')).storeRef(beginCell().storeBuffer(Buffer.from('def')).endCell()).endCell();
    const r = await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
        nameHash: h, owner: alice.address, expiresAt: s.bc.now! + 86400 * 365, isReserved: false,
        emojiCount: 2, syncNonce: 1, individualContent: withRef }) });
    console.log('  collection Mint(ref)    exit', exitOf(r, s.collection.toString()));
}
