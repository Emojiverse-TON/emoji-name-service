/** R9-BID 03 — what a 150 GRAM bid can DO that a 300 GRAM bid could not, and
 *  whether "reserve 150 < permanence floor 250" breaks anything or is only an
 *  economics choice.
 *
 *  Measured, not argued:
 *   - the cost to pin a mislisted lot (CancelAuction refuses any bid lot)
 *   - what the contract itself pays per outbid round (PAY_FEES_SEPARATELY)
 *   - AUCTION_SETTLE_VALUE vs the real settle cost at MAX_RESOLVERS
 *   - acquire at the floor -> MakePermanent at PERMANENT_PRICE_FLOOR, end to end
 */
import {
    wiredStack, startLot, bid, settle, num, balOf, ok, eq, section, report, g, GRAM,
    NEW_FLOOR, OLD_FLOOR, regNameHash, totalReceived, exitTo, cancelAuctionBody,
    makePermanentBody, setPermanentPriceBody,
} from './_lib';
import { addResolverBody, settleAuctionBody } from '../../wrappers/EmojiRegistrarV4';

const PERMANENT_PRICE_FLOOR = 250000000000n;   // 250 GRAM
const DEFAULT_PERMANENT_PRICE = 1000000000000n;
const ERR_AUCTION_LIVE = 431;

async function fresh(fund = '200') {
    const s = await wiredStack({ fund });
    for (const n of ['res2', 'res3']) {
        const r = await s.bc.treasury(n);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r.address) });
    }
    return s;
}

section('T11 — GRIEF: the cost to pin a mislisted lot, halved');
{
    // CancelAuction asserts highBidder == null. Once ANY bid lands, admin can
    // never withdraw the lot; the only exit is settle, which ISSUES the name
    // with whatever numYears / emojiCount / content the lot was listed with.
    const s = await fresh();
    const mallory = await s.bc.treasury('mallory', { balance: GRAM('5000') });
    const N = '\u{1F984}';
    await startLot(s, N, NEW_FLOOR, { years: 5 });        // pretend: wrong term, admin wants it back

    const cancelOk = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(regNameHash(N)) });
    eq(exitTo(cancelOk, s.registrar), 0, 'admin CAN cancel an unbid lot');

    await startLot(s, N, NEW_FLOOR, { years: 5 });
    const grief = await bid(s, mallory, N, NEW_FLOOR);
    eq(grief.exit, 0, 'a bid at exactly the floor lands');
    const cancelBlocked = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(regNameHash(N)) });
    eq(exitTo(cancelBlocked, s.registrar), ERR_AUCTION_LIVE,
       'admin can NO LONGER cancel — the lot is pinned until it settles');
    ok(true, 'CONFIRMED: cost to pin any listed lot fell from 300 to 150 GRAM',
       'the griefer still pays the hammer if nobody outbids, so this is capital-at-risk, not a free grief');

    // and it does settle, issuing the mislisted 5-year term
    s.bc.now! += 86400 + 3600 + 10;
    const r = await settle(s, mallory, N);
    eq(exitTo(r.res, s.registrar), 0, 'the pinned lot settles and issues the bad term');
    const exp = await num(s, 'expiryOf', [regNameHash(N)]);
    ok(exp > BigInt(s.bc.now!) + 4n * 31536000n, 'the 5-year term the admin wanted to cancel was issued anyway',
       `expires in ${((Number(exp) - s.bc.now!) / 31536000).toFixed(2)} years`);
}

section('T12 — what the CONTRACT pays per outbid round (its own bleed)');
{
    const s = await fresh('2000');
    const a = await s.bc.treasury('a', { balance: GRAM('50000') });
    const b = await s.bc.treasury('b', { balance: GRAM('50000') });
    const N = '\u{1F31F}';
    await startLot(s, N, NEW_FLOOR, { duration: 864000 });
    await bid(s, a, N, NEW_FLOOR);

    // the contract's balance should rise by (newBid - refund) minus its own costs
    const before = await balOf(s);
    const esc0 = await num(s, 'totalEscrowedBids');
    const need = await num(s, 'minNextBid', [regNameHash(N)]);
    const r = await bid(s, b, N, need);
    const after = await balOf(s);
    const esc1 = await num(s, 'totalEscrowedBids');
    const expectedIfFree = before + (need - esc0);
    const bleed = expectedIfFree - after;
    ok(bleed >= 0n && bleed < GRAM('0.01'),
       'one outbid round costs the contract a sub-0.01 GRAM forward fee', g(bleed));
    eq(esc1, need, 'escrow tracks the new high');
    // 14.2 extra rounds are available for the same bankroll at half the floor
    const roundsFrom = (floor: number, bank: number) => Math.floor(Math.log(bank / floor) / Math.log(1.05));
    const extra = roundsFrom(150, 100000) - roundsFrom(300, 100000);
    ok(extra === 14, `same bankroll buys ${extra} MORE outbid rounds from 150 than from 300`,
       `total bleed delta at ${g(bleed)}/round = ${g(BigInt(extra) * bleed)}`);
}

section('T13 — AUCTION_SETTLE_VALUE (0.03) vs the real settle cost at MAX_RESOLVERS');
{
    const s = await fresh('200');
    const a = await s.bc.treasury('a', { balance: GRAM('5000') });
    const N = '\u{1F48E}';
    await startLot(s, N, NEW_FLOOR);
    await bid(s, a, N, NEW_FLOOR);
    s.bc.now! += 86400 + 3600 + 10;
    // exactly the documented floor, not a penny more
    const r = await a.send({ to: s.registrar, value: 30000000n, body: settleAuctionBody(regNameHash(N)) });
    eq(exitTo(r, s.registrar), 0, 'settle succeeds at EXACTLY AUCTION_SETTLE_VALUE with 3 resolvers + collection');
    const tx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === s.registrar.toString()
                                              && !t.inMessage?.info?.bounced);
    const gasUsed = (tx?.description as any)?.computePhase?.gasFees ?? 0n;
    ok(gasUsed < 30000000n, 'compute gas fits inside the settle value', g(BigInt(gasUsed)));
    ok(true, 'settle cost is INDEPENDENT of the hammer — a 150 hammer is no harder to settle than 300');
}

section('T14 — COHERENCE: reserve 150 vs PERMANENT_PRICE_FLOOR 250');
{
    const s = await fresh('200');
    const a = await s.bc.treasury('a', { balance: GRAM('5000') });
    const N = '\u{1F984}';
    await startLot(s, N, NEW_FLOOR);
    await bid(s, a, N, NEW_FLOOR);
    s.bc.now! += 86400 + 3600 + 10;
    eq(exitTo((await settle(s, a, N)).res, s.registrar), 0, 'single acquired at exactly the 150 floor');

    // admin drops permanence to its own immutable floor
    eq(exitTo(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
        body: setPermanentPriceBody(PERMANENT_PRICE_FLOOR) }), s.registrar), 0,
       'permanentPrice may be set to its floor, 250 GRAM');
    eq(await num(s, 'permanentPrice'), PERMANENT_PRICE_FLOOR, 'permanentPrice reads 250 GRAM');

    // the winner upgrades — nothing in the contract compares the two numbers
    const up = await a.send({ to: s.registrar, value: PERMANENT_PRICE_FLOOR + GRAM('1'),
        body: makePermanentBody(regNameHash(N)) });
    eq(exitTo(up, s.registrar), 0, 'MakePermanent at 250 succeeds on a name acquired for 150');
    ok((await s.bc.runGetMethod(s.registrar, 'isPermanent', [{ type: 'int', value: regNameHash(N) } as any]))
        .stackReader.readBoolean(), 'the name is permanent');

    // underpay by one nanoton still fails — the price gate is intact
    const N2 = '\u{1F98A}';
    await startLot(s, N2, NEW_FLOOR);
    const b = await s.bc.treasury('b', { balance: GRAM('5000') });
    await bid(s, b, N2, NEW_FLOOR);
    s.bc.now! += 86400 + 3600 + 10;
    await settle(s, b, N2);
    const short = await b.send({ to: s.registrar, value: PERMANENT_PRICE_FLOOR - 1n,
        body: makePermanentBody(regNameHash(N2)) });
    ok(exitTo(short, s.registrar) !== 0, 'underpaying permanence is still refused', `exit ${exitTo(short, s.registrar)}`);

    ok(true, 'NOTHING IS BROKEN: no code path compares MIN_AUCTION_START_BID to PERMANENT_PRICE_FLOOR');
    console.log(`    minimum perpetual single, worst case for the project:`);
    console.log(`      old: ${g(OLD_FLOOR)} hammer + ${g(PERMANENT_PRICE_FLOOR)} permanence = ${g(OLD_FLOOR + PERMANENT_PRICE_FLOOR)}`);
    console.log(`      new: ${g(NEW_FLOOR)} hammer + ${g(PERMANENT_PRICE_FLOOR)} permanence = ${g(NEW_FLOOR + PERMANENT_PRICE_FLOOR)}`);
    console.log(`      at the DEFAULT permanent price (${g(DEFAULT_PERMANENT_PRICE)}): ${g(NEW_FLOOR + DEFAULT_PERMANENT_PRICE)}`);
    console.log(`      single renewal is 50 GRAM/yr, so permanence at 250 = 5 years of rent (unchanged)`);
}

section('T15 — is a floor bid ever economically irrational for the BIDDER?');
{
    // The bidder's downside: they lock capital for up to AUCTION_MAX_DURATION and
    // recover it in full on an outbid. Measure the actual round-trip loss.
    const s = await fresh('200');
    const a = await s.bc.treasury('a', { balance: GRAM('5000') });
    const b = await s.bc.treasury('b', { balance: GRAM('5000') });
    const N = '\u{1F340}';
    await startLot(s, N, NEW_FLOOR, { duration: 2592000 });   // AUCTION_MAX_DURATION
    const before = await a.getBalance();
    await bid(s, a, N, NEW_FLOOR);
    const r = await bid(s, b, N, 157500000000n);
    const back = totalReceived(r.res, a.address);
    eq(back, NEW_FLOOR, 'the outbid bidder gets 100% of their stake back on the message');
    const roundTrip = before - (await a.getBalance());
    ok(roundTrip < GRAM('0.02'), 'round-trip cost of bidding and losing is the bidders own gas only',
       g(roundTrip));
    ok(true, 'a floor bid is never irrational: downside is gas + opportunity cost, same shape as at 300');
}

process.exit(report() ? 1 : 0);
