/**
 * tsa-state-r25.ts — R25 addition to scripts/tsa-state.ts.
 *
 * The R21 driven state has ONE lot and it holds a bid, so it cannot exercise
 * R24-6's new permissionless reclaim arm at all (that arm only runs on a lot
 * with `highBidder == null`). This exports a c4 with BOTH shapes live:
 *
 *   lot A  sha256("🚀")   500 GRAM bid, clock running   -> untouchable
 *   lot B  sha256("🌙")   listed, NEVER bid             -> reclaimable
 *
 * so one CancelAuction checker covers both arms of R24-6.
 *
 *   npx tsx scripts/tsa-state-r25.ts <outdir>
 */
import { writeFileSync, mkdirSync } from 'fs';
import { toNano, beginCell } from '@ton/core';
import { deployStack, GRAM } from '../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    defaultSigValidUntil, startAuctionBody, placeBidBody, setNftCollectionBody, addResolverBody,
    ATT_PURPOSE } from '../wrappers/EmojiRegistrarV4';
import { announceMinterBody } from '../wrappers/EmojiNft';

const out = process.argv[2] ?? '/tmp/tsa25/state-2lot';
mkdirSync(out, { recursive: true });

const s = await deployStack({ fund: '400', partners: [] });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

const buyers = ['\u{1F680}\u{1F319}', '\u{1F525}\u{1F40D}', '\u{1F48E}\u{1F31F}'];
for (let i = 0; i < buyers.length; i++) {
    const name = buyers[i];
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const buyer = await s.bc.treasury('b' + i);
    const salt = BigInt(1000 + i);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    await buyer.send({
        to: s.registrar, value: GRAM('60'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, defaultSigValidUntil(), s.registrar, buyer.address),
        }),
    });
}

async function list(lot: string) {
    const lotHash = regNameHash(lot);
    await s.admin.send({
        to: s.registrar, value: GRAM('1'),
        body: startAuctionBody({
            nameHash: lotHash, emojiCount: 1, numYears: 1, startBid: GRAM('300'), duration: 86400,
            name: lot, content: uriSuffixCell(lot),
            signature: signAttestationV2(lotHash, 1, uriSuffixCell(lot), s.signer.secretKey,
                defaultSigValidUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
        }),
    });
    return lotHash;
}

const lotA = await list('\u{1F680}');            // will receive a bid
const lotB = await list('\u{1F319}');            // stays UNBID  -> R24-6 reclaim arm

const whale = await s.bc.treasury('whale');
await whale.send({ to: s.registrar, value: GRAM('500'), body: placeBidBody(lotA) });

const acc = await s.bc.getContract(s.registrar);
const data = (acc.account as any)?.account?.storage?.state?.state?.data;
if (!data) throw new Error('no c4');
writeFileSync(`${out}/registrar-real.boc`, data.toBoc());
writeFileSync(`${out}/registrar-real.meta.json`, JSON.stringify({
    rawAddress: '0:' + s.registrar.hash.toString('hex'),
    balanceNano: acc.balance.toString(),
    lotA: '0x' + lotA.toString(16).padStart(64, '0'),
    lotB: '0x' + lotB.toString(16).padStart(64, '0'),
    escrowedBidNano: toNano('500').toString(),
    liveAuctions: 2,
    nowAtExport: s.bc.now,
}, null, 2));
console.log(`c4      -> ${out}/registrar-real.boc (${data.toBoc().length} B)`);
console.log(`address -> 0:${s.registrar.hash.toString('hex')}`);
console.log(`balance -> ${acc.balance}`);
console.log(`lotA(bid)   0x${lotA.toString(16).padStart(64, '0')}`);
console.log(`lotB(unbid) 0x${lotB.toString(16).padStart(64, '0')}`);
console.log(`now         ${s.bc.now}`);
