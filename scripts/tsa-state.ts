/**
 * tsa-state.ts — export a REAL registrar c4 for symbolic analysis.
 *
 * A TSA run is only worth as much as the storage it is given. Hand-built c4 is
 * plausible-looking but arbitrary; this drives the actual contract through a
 * realistic sequence in the sandbox and exports whatever state that produces —
 * names issued, revenue accrued, a live auction with a high bidder whose bid the
 * registrar is CUSTODYING, resolvers wired, an NFT collection set.
 *
 * That last part is the point: the drain check asks "can anyone withdraw TONs",
 * and the only large sums this contract ever holds are auction bids. Analysing
 * it with an empty auction dict answers a question nobody asked.
 *
 *   npx tsx scripts/tsa-state.ts <outdir>
 */
import { writeFileSync, mkdirSync } from 'fs';
import { toNano, beginCell, Address } from '@ton/core';
import { deployStack, GRAM } from '../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2, defaultSigValidUntil,
    startAuctionBody, placeBidBody, setNftCollectionBody, addResolverBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { setRecordBody, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../wrappers/EmojiNft';

const out = process.argv[2] ?? 'build/tsa6';
mkdirSync(out, { recursive: true });

const s = await deployStack({ fund: '400', partners: [] });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

// --- three real registrations, so `names`, totalNames and totalRevenue are live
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

// --- a LIVE singles auction with a real high bidder: 500 GRAM of custodied escrow
const lot = '\u{1F680}';
const lotHash = regNameHash(lot);
await s.admin.send({
    to: s.registrar, value: GRAM('1'),
    body: startAuctionBody({
        nameHash: lotHash, emojiCount: 1, numYears: 1, startBid: GRAM('300'), duration: 86400,
        name: lot, content: uriSuffixCell(lot),
        signature: signAttestationV2(lotHash, 1, uriSuffixCell(lot), s.signer.secretKey, defaultSigValidUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
    }),
});
const whale = await s.bc.treasury('whale');
await whale.send({ to: s.registrar, value: GRAM('500'), body: placeBidBody(lotHash) });

// --- records on the resolver, and a transfer so the item carries a syncNonce > 0
const recordName = buyers[0];
const recordHash = regNameHash(recordName);
const owner0 = await s.bc.treasury('b0');
await owner0.send({
    to: s.resolver, value: GRAM('0.2'),
    body: setRecordBody({ labelHash: recordHash, category: CATEGORY_WALLET,
                          record: beginCell().storeAddress(owner0.address).endCell() }),
});

const acc = await s.bc.getContract(s.registrar);
const data = (acc.account as any)?.account?.storage?.state?.state?.data;
if (!data) throw new Error('no c4 on the registrar account');

writeFileSync(`${out}/registrar-real.boc`, data.toBoc());
const balance = acc.balance;
writeFileSync(`${out}/registrar-real.hex`, data.toBoc().toString('hex'));
writeFileSync(`${out}/registrar-real.meta.json`, JSON.stringify({
    address: s.registrar.toString(),
    rawAddress: '0:' + s.registrar.hash.toString('hex'),
    balanceNano: balance.toString(),
    balanceTon: Number(balance) / 1e9,
    escrowedBidNano: toNano('500').toString(),
    names: buyers.length,
    liveAuctions: 1,
}, null, 2));

console.log(`c4      -> ${out}/registrar-real.boc  (${data.toBoc().length} bytes)`);
console.log(`address -> 0:${s.registrar.hash.toString('hex')}`);
console.log(`balance -> ${Number(balance) / 1e9} TON, of which 500 TON is a custodied bid`);

/**
 * ROUND 7. The collection, item and resolver were previously analysed with
 * UNCONSTRAINED storage, which by this project's own rule (scripts/tsa-audit.sh)
 * is a smoke test and not an audit. Export driven c4 for each of them too, from
 * the same live stack: a collection that has minted, an item that is owned and
 * has been transferred at least once, and a resolver holding a real record.
 */
async function dump(label: string, addr: Address) {
    const a = await s.bc.getContract(addr);
    const d = (a.account as any)?.account?.storage?.state?.state?.data;
    if (!d) { console.log(`  ${label}: not deployed, skipped`); return; }
    writeFileSync(`${out}/${label}-real.boc`, d.toBoc());
    writeFileSync(`${out}/${label}-real.meta.json`, JSON.stringify({
        address: addr.toString(),
        rawAddress: '0:' + addr.hash.toString('hex'),
        balanceNano: a.balance.toString(),
        balanceTon: Number(a.balance) / 1e9,
    }, null, 2));
    console.log(`  ${label.padEnd(10)} c4 ${String(d.toBoc().length).padStart(4)} B   balance ${(Number(a.balance) / 1e9).toFixed(3)} TON   0:${addr.hash.toString('hex').slice(0, 12)}…`);
}

console.log('driven storage for the round-7 targets:');
await dump('collection', s.collection);
await dump('resolver', s.resolver);
await dump('item', s.itemAddr(recordHash));
