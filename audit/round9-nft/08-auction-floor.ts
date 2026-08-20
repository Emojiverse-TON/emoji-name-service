import { announceMinterBody } from '../../wrappers/EmojiNft';
/**
 * R9 audit · 08 — OUT OF THE DECLARED NFT SCOPE, found by running the suite.
 *
 * contracts/emoji_registrar_v4.tolk:109
 *     const MIN_AUCTION_START_BID: int = 1000000000;   // 150 GRAM
 *
 * 1_000_000_000 nanograms is ONE GRAM, not 150. HEAD has 300000000000 (300
 * GRAM); the working tree meant to move the floor to 150 GRAM and moved it to 1.
 * wrappers/EmojiRegistrarV4.ts still exports 150000000000n, and the constant has
 * no setter — "the floor is immutable, so no future admin can quietly dump the
 * singles inventory."
 *
 * Run:  npx tsx audit/round9-nft/08-auction-floor.ts
 */
import { deployStack, GRAM, exitOf } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, startAuctionBody, placeBidBody, settleAuctionBody,
    signAttestationV2, setNftCollectionBody, MIN_AUCTION_START_BID, RENEWAL_PRICES,
    DEFAULT_PERMANENT_PRICE,
} from '../../wrappers/EmojiRegistrarV4';

const s = await deployStack({ fund: '2000' });
await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
// R24-4: staging is only half the wiring — the collection must acknowledge.
await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
const alice = await s.bc.treasury('alice');
const ERR_BID_TOO_LOW = 432;

console.log('wrappers/EmojiRegistrarV4.ts MIN_AUCTION_START_BID =', MIN_AUCTION_START_BID.toString(),
            'nanograms =', Number(MIN_AUCTION_START_BID) / 1e9, 'GRAM');
console.log('docs/PRICING.md says "auction, 150 reserve"; README.md says "300 GRAM reserve floor"');

async function start(name: string, startBid: bigint) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: 1, startBid, duration: 86400, name, content,
        signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
    return { h, exit: exitOf(r, s.registrar) };
}

console.log('\n=== binary search for the real on-chain floor ===');
const probes: [string, bigint][] = [
    ['\u{1F98A}', GRAM('0.5')],
    ['\u{1F994}', GRAM('0.999999999')],
    ['\u{1F43C}', GRAM('1')],
    ['\u{1F428}', GRAM('1.000000001')],
    ['\u{1F42F}', GRAM('149.999999999')],
    ['\u{1F981}', GRAM('150')],
    ['\u{1F42E}', GRAM('299.999999999')],
    ['\u{1F437}', GRAM('300')],
];
for (const [name, bid] of probes) {
    const r = await start(name, bid);
    console.log(`  startBid ${(Number(bid) / 1e9).toFixed(9).padStart(14)} GRAM -> exit ${String(r.exit).padStart(3)}` +
                ` ${r.exit === 0 ? 'AUCTION OPENED' : r.exit === ERR_BID_TOO_LOW ? 'refused (432)' : ''}`);
}

console.log('\n=== what a 1 GRAM floor actually sells ===');
console.log('  tier-1 (Mythic single) renewal price :', Number(RENEWAL_PRICES[1]) / 1e9, 'GRAM / year');
console.log('  permanent upgrade price              :', Number(DEFAULT_PERMANENT_PRICE) / 1e9, 'GRAM');
console.log('  wrapper-advertised auction reserve   :', Number(MIN_AUCTION_START_BID) / 1e9, 'GRAM');
console.log('  actual on-chain reserve              : 1 GRAM  (see probes above)');

console.log('\n=== end to end: buy a Mythic single for 1 GRAM ===');
const won = await start('\u{1F419}', GRAM('1'));
console.log('  startAuction exit', won.exit);
const bid = await alice.send({ to: s.registrar, value: GRAM('1.1'), body: placeBidBody(won.h) });
console.log('  alice bids 1.1 GRAM, exit', exitOf(bid, s.registrar));
s.bc.now! += 86400 + 3600 + 10;
const settle = await alice.send({ to: s.registrar, value: GRAM('0.5'), body: settleAuctionBody(won.h) });
console.log('  settle exit', exitOf(settle, s.registrar));
const ow = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: won.h } as any]))
    .stackReader.readAddressOpt();
console.log('  owner of the single-emoji name now alice:', ow?.toString() === alice.address.toString());
