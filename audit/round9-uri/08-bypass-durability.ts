// R9-URI audit 08 — HOW DURABLE IS THE COLLECTION-ADMIN Mint BYPASS?
//
// 03 proved emoji_nft_collection `Mint` accepts arbitrary content from
// storage.admin, with no assertUriSuffix. This file asks the honest follow-up:
// does a later, legitimate registrar issuance overwrite it (R7-10 authoritative
// + "Fix #3: always overwrite content on (re)assign"), and for which items does
// the bad content actually stick?
//
// Run:  npx tsx audit/round9-uri/08-bypass-durability.ts
import { beginCell, Cell } from '@ton/core';
import { deployStack, GRAM, ITEM_CODE } from '../../tests/_fixture';
import {
    regNameHash, adminMintBody, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, uriSuffixCell,
} from '../../wrappers/EmojiRegistrarV4';
import { mintBody, itemAddress , announceMinterBody } from '../../wrappers/EmojiNft';

const raw = (x: string) => beginCell().storeBuffer(Buffer.from(x, 'utf8')).endCell();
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
async function itemContent(h: bigint) {
    const d = await s.bc.runGetMethod(itemAddress(ITEM_CODE(), h, s.collection), 'get_nft_data', []);
    const c = (d.stack[4] as any).cell as Cell;
    const p = c.beginParse();
    return { content: p.loadBuffer(p.remainingBits / 8).toString('utf8'), reserved: null };
}

console.log('--- A. admin pre-mints a SELLABLE name with hostile content, then a user buys it ---');
{
    const NAME = '🚀🌙', h = regNameHash(NAME);
    console.log('  admin Mint(../../collection.json) exit',
        exitOf(await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
            nameHash: h, owner: s.admin.address, expiresAt: s.bc.now! + 86400, isReserved: false,
            emojiCount: 2, syncNonce: 1, individualContent: raw('../../collection.json') }) }), s.collection.toString()));
    console.log('  item content now                 :', JSON.stringify((await itemContent(h)).content));

    s.bc.now! += 86400 * 200;                                  // let the fake term lapse
    const salt = 5n, content = uriSuffixCell(NAME);
    await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
    s.bc.now! += 120;
    const r = await alice.send({ to: s.registrar, value: GRAM('200'), body: revealBody({
        nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME, content,
        signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    console.log('  user Reveal exit', exitOf(r, s.registrar.toString()));
    console.log('  item content after the real sale  :', JSON.stringify((await itemContent(h)).content),
                ' <-- healed by the authoritative mint');
}

console.log('\n--- B. a RESERVED item (never issued by the registrar) ---');
{
    const NAME = '💎', h = regNameHash(NAME);
    console.log('  admin Mint(reserved, "." ) exit',
        exitOf(await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
            nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true,
            emojiCount: 1, syncNonce: 1, individualContent: raw('.') }) }), s.collection.toString()));
    const c = (await itemContent(h)).content;
    console.log('  item content                :', JSON.stringify(c));
    const u = new URL('https://api.emojiverse.xyz/item/' + c);
    console.log('  composed URI origin path    :', u.pathname, '  <-- /item/ with nothing after it');
    console.log('  the reserved-lot note path (docs §3) is exactly where the bypass is NOT healed,');
    console.log('  because no registrar issuance ever overwrites a reserved single that is never sold.');
}

console.log('\n--- C. can the admin Mint over a LIVE, user-owned item? ---');
{
    const NAME = '🔥🌙', h = regNameHash(NAME), salt = 9n, content = uriSuffixCell(NAME);
    await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
    s.bc.now! += 120;
    await alice.send({ to: s.registrar, value: GRAM('200'), body: revealBody({
        nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME, content,
        signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    console.log('  live item content           :', JSON.stringify((await itemContent(h)).content));
    const res = await s.admin.send({ to: s.collection, value: GRAM('1'), body: mintBody({
        nameHash: h, owner: s.admin.address, expiresAt: s.bc.now! + 86400 * 365, isReserved: false,
        emojiCount: 2, syncNonce: 99, individualContent: raw('../../evil') }) });
    const itemAddr = itemAddress(ITEM_CODE(), h, s.collection).toString();
    const itx = res.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === itemAddr);
    console.log('  admin Mint over it -> item exit', (itx!.description as any).computePhase.exitCode, '(411 = ERR_STILL_VALID)');
    console.log('  content after attempt       :', JSON.stringify((await itemContent(h)).content));
}
