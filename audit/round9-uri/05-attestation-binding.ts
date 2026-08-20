// R9-URI audit 05 — IS `content` BOUND TO THE NAME ANYWHERE ON CHAIN?
//
// attestationHash() covers (nameHash, emojiCount, contentHash, sigValidUntil,
// policyHash, registrar). So a signature cannot be REPLAYED from name A onto
// name B. The separate question is whether the chain ever checks that `content`
// spells the name the rest of the message is about. assertCanonicalName parses
// rawName byte by byte; assertUriSuffix parses content byte by byte; nothing
// compares them.
//
// Consequence to test: one signer call for (A, encodeUriSuffix(B)) mints A's NFT
// carrying B's metadata URI, permanently and undetectably from chain state.
//
// Run:  npx tsx audit/round9-uri/05-attestation-binding.ts
import { beginCell, Cell } from '@ton/core';
import { deployStack, GRAM, ITEM_CODE } from '../../tests/_fixture';
import {
    regNameHash, adminMintBody, signAttestationV2, setNftCollectionBody, uriSuffixCell,
} from '../../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../../wrappers/EmojiNft';

const BASE = 'https://api.emojiverse.xyz/item/';
const s = await deployStack();
const alice = await s.bc.treasury('alice');
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });

let q = 0;
async function adminMint(name: string, emojiCount: number, content: Cell) {
    const h = regNameHash(name);
    const res = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: adminMintBody({
        queryId: BigInt(++q), nameHash: h, emojiCount, numYears: 1, owner: alice.address, name, content,
        signature: signAttestationV2(h, emojiCount, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
    const tx = res.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === s.registrar.toString() && !t.inMessage?.info?.bounced);
    return { exit: (tx!.description as any).computePhase.exitCode, nameHash: h };
}
async function uriOf(nameHash: bigint) {
    const item = itemAddress(ITEM_CODE(), nameHash, s.collection);
    const d = await s.bc.runGetMethod(item, 'get_nft_data', []);
    const c = (d.stack[4] as any).cell as Cell;
    const p = c.beginParse();
    return { index: (d.stack[1] as any).value as bigint, uri: BASE + p.loadBuffer(p.remainingBits / 8).toString('utf8') };
}

const A = '🚀🌙';      // the name being minted
const B = '💎🙌';      // an unrelated, also-registrable name

console.log('--- 1. mint A with A\'s own suffix (the honest case) ---');
const r0 = await adminMint(A, 2, uriSuffixCell(A));
console.log('   exit', r0.exit, ' ->', (await uriOf(r0.nameHash)).uri);

console.log('\n--- 2. mint a DIFFERENT name carrying B\'s suffix ---');
const C = '🔥🌙';
const r1 = await adminMint(C, 2, uriSuffixCell(B));
const got = await uriOf(r1.nameHash);
console.log('   exit', r1.exit);
console.log('   registry key (nameHash of', C + ')  =', '0x' + r1.nameHash.toString(16).slice(0, 16) + '...');
console.log('   NFT item index                      = 0x' + got.index.toString(16).slice(0, 16) + '...');
console.log('   NFT metadata URI                    =', got.uri);
console.log('   -> every marketplace renders this item as', JSON.stringify(B),
            'while the registrar says the owner holds', JSON.stringify(C));

console.log('\n--- 3. and B itself can still be minted, with the same suffix ---');
const r2 = await adminMint(B, 2, uriSuffixCell(B));
const gotB = await uriOf(r2.nameHash);
console.log('   exit', r2.exit, ' ->', gotB.uri);
console.log('   two distinct NFTs, one metadata URI, identical name/image forever:',
            gotB.uri === got.uri);

console.log('\n--- 4. can chain state alone detect the lie? ---');
console.log('   get_nft_data returns (init, index=nameHash, collection, owner, content).');
console.log('   nameHash is sha256(name) — one-way. `content` is the ONLY on-chain');
console.log('   record of the human-readable name, and it is the field that lied.');
const pre = regNameHash(B);
console.log('   sha256 check a verifier COULD do: regNameHash(decoded content) == index?',
            `${pre === got.index}  (for the honest mint: ${regNameHash(A) === (await uriOf(r0.nameHash)).index})`);

console.log('\n--- 5. what a chain-side binding would have cost ---');
console.log('   assertCanonicalName already walks rawName; assertUriSuffix already walks content.');
console.log('   `content == encodeUriSuffix(rawName)` is one comparison loop over bytes already loaded.');
console.log('   It would break exactly one documented use: reserved lots whose content is a note');
console.log('   (docs/VERCEL_NFT_PIPELINE.md §3), which is the isReserved / StartAuction path.');
