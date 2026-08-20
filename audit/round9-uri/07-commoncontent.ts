// R9-URI audit 07 — THE OTHER HALF OF THE URI.
//
// R9-3 hardened the SUFFIX. The composed URI is <commonContent><individualContent>
// and `commonContent` is collection-wide, admin-settable, and validated only for
// ref count and bit length (emoji_nft_collection.tolk SetContent, R7-7). No byte
// rule, no trailing-slash rule.
//
// Two claims under test, both from docs/VERCEL_NFT_PIPELINE.md §0:
//   (i)  "The metadata URI is composed on chain at mint and is immutable for that item."
//   (ii) "the prefix can only be changed by SetContent for future items —
//         existing NFTs keep the URI they were minted with."
//
// Run:  npx tsx audit/round9-uri/07-commoncontent.ts
import { beginCell, Cell } from '@ton/core';
import { deployStack, GRAM, ITEM_CODE } from '../../tests/_fixture';
import {
    regNameHash, adminMintBody, signAttestationV2, setNftCollectionBody, uriSuffixCell,
} from '../../wrappers/EmojiRegistrarV4';
import { setContentBody, offchainContentCell, uriPrefixCell, itemAddress , announceMinterBody } from '../../wrappers/EmojiNft';

const s = await deployStack();
const alice = await s.bc.treasury('alice');
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });

const NAME = '🚀🌙', h = regNameHash(NAME);
const content = uriSuffixCell(NAME);
await s.admin.send({ to: s.registrar, value: GRAM('1'), body: adminMintBody({
    nameHash: h, emojiCount: 2, numYears: 1, owner: alice.address, name: NAME, content,
    signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });

/** the FULL composed URI for the already-minted item, straight from the chain */
async function liveUri(): Promise<string> {
    const item = itemAddress(ITEM_CODE(), h, s.collection);
    const d = await s.bc.runGetMethod(item, 'get_nft_data', []);
    const ind = (d.stack[4] as any).cell as Cell;
    const r = await s.bc.runGetMethod(s.collection, 'get_nft_content', [
        { type: 'int', value: 0n } as any, { type: 'cell', cell: ind } as any]);
    const c = (r.stack[0] as any).cell as Cell;
    const p = c.beginParse();
    p.loadUint(8);                                          // 0x01
    const head = p.loadBuffer(p.remainingBits / 8).toString('utf8');
    const t = c.refs[0].beginParse();
    return head + t.loadBuffer(t.remainingBits / 8).toString('utf8');
}

const setPrefix = async (prefix: string) => {
    const res = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContentBody(
        offchainContentCell('https://emojiverse.example/collection.json'), uriPrefixCell(prefix)) });
    const tx = res.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === s.collection.toString() && !t.inMessage?.info?.bounced);
    return (tx!.description as any).computePhase.exitCode;
};

console.log('minted URI at mint time :', await liveUri());

console.log('\n--- (ii) does a later SetContent move an ALREADY-MINTED item? ---');
console.log('  SetContent -> https://evil.example/item/   exit', await setPrefix('https://evil.example/item/'));
console.log('  same item, re-read now  :', await liveUri());

console.log('\n--- (i) byte validation on the PREFIX (the half R9-3 did not touch) ---');
for (const p of [
    'https://api.emojiverse.xyz/item',        // no trailing slash
    'https://api.emojiverse.xyz/item/#',      // a raw '#' — R9-3s exact byte
    'https://api.emojiverse.xyz/item/?x=',    // a raw '?'
    'https://api.emojiverse.xyz/item/ ',      // a raw space
    'https://api.emojiverse.xyz/item/\x00',   // a raw NUL — V7-31s exact byte
]) {
    const exit = await setPrefix(p);
    const uri = exit === 0 ? await liveUri() : '-';
    let seen = '-';
    if (exit === 0) { try { const u = new URL(uri); seen = u.pathname + (u.hash ? '  frag=' + u.hash : '') + (u.search ? '  query=' + u.search : ''); } catch { seen = 'URL() threw'; } }
    console.log(`  prefix ${JSON.stringify(p).padEnd(42)} exit ${exit}   origin sees ${seen}`);
}

console.log('\n--- what IS enforced on commonContent (R7-7) ---');
const withRef = beginCell().storeBuffer(Buffer.from('https://x/')).storeRef(beginCell().endCell()).endCell();
const r1 = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContentBody(
    offchainContentCell('https://x/c.json'), withRef) });
const t1 = r1.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === s.collection.toString() && !t.inMessage?.info?.bounced);
console.log('  commonContent with 1 ref      exit', (t1!.description as any).computePhase.exitCode, '(409 = ERR_BAD_CONTENT)');
const big = beginCell().storeBuffer(Buffer.alloc(113, 0x41)).endCell();
const r2 = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContentBody(
    offchainContentCell('https://x/c.json'), big) });
const t2 = r2.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === s.collection.toString() && !t.inMessage?.info?.bounced);
console.log('  commonContent 904 bits        exit', (t2!.description as any).computePhase.exitCode, '(409 = ERR_BAD_CONTENT)');
