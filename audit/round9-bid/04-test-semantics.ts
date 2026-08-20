/** R9-BID 04 — which existing assertions changed MEANING when the floor moved.
 *
 *  Each block reproduces the exact shape of an assertion that lives in the repo
 *  and reports what it is really exercising now, at floor = 150.
 *
 *  Companion evidence (mutation, see mutate.sh):
 *    contract floor -> 1 GRAM, wrapper unchanged : 1 of 747 tests fails
 *    contract floor -> 1 GRAM, wrapper too       : 0 of 747 tests fail
 */
import {
    wiredStack, startLot, bid, num, ok, eq, section, report, g, GRAM,
    NEW_FLOOR, OLD_FLOOR, MIN_AUCTION_START_BID, regNameHash, exitTo,
} from './_lib';

const s = await wiredStack({ fund: '200' });
const alice = await s.bc.treasury('alice', { balance: GRAM('9000') });
const bob   = await s.bc.treasury('bob',   { balance: GRAM('9000') });

section('S1 — tests/SinglesAuction.spec.ts P6: "below start rejected" (299 vs a 300 lot)');
{
    // The lot is started at a HARDCODED 300, which used to BE the floor. The 299
    // probe therefore used to sit one GRAM under the floor. It now sits 149 GRAM
    // OVER the floor and only tests the lot's own start bid.
    const N = '\u{1F984}';
    await startLot(s, N, OLD_FLOOR);            // literally toNano('300')
    const low = await bid(s, alice, N, GRAM('299'));
    eq(low.reject || low.exit, 432, 'P6 still goes green: 299 < the lot start bid of 300');
    ok(GRAM('299') > NEW_FLOOR,
       'BUT 299 is now 149 GRAM ABOVE the contract floor — P6 no longer touches the floor at all',
       `299 vs floor ${g(NEW_FLOOR)}`);
    // proof: the same 299 against a lot started AT the floor is now accepted
    const N2 = '\u{1F98A}';
    await startLot(s, N2, NEW_FLOOR);
    const same = await bid(s, alice, N2, GRAM('299'));
    eq(same.exit, 0, 'the identical 299 GRAM bid on a floor-priced lot is now ACCEPTED');
    eq(await num(s, 'totalEscrowedBids'), GRAM('299'), '...and escrowed');
}

section('S2 — tests/R7UserJourneys.spec.ts J4: comment says "below the reserve is refused" at 250');
{
    // tests/R7UserJourneys.spec.ts:302  // below the reserve is refused
    //                             :303  value: GRAM('250') ... .toBe(432)
    const N = '\u{1F99D}';
    await startLot(s, N, OLD_FLOOR);            // that test starts its lot at GRAM('300')
    const r = await bid(s, bob, N, GRAM('250'));
    eq(r.reject || r.exit, 432, 'J4 still goes green');
    ok(GRAM('250') > NEW_FLOOR,
       'FALSE CLAIM: 250 is 100 GRAM ABOVE the reserve — the comment is now wrong',
       `reserve is ${g(NEW_FLOOR)}`);
    const N2 = '\u{1F994}';
    await startLot(s, N2, NEW_FLOOR);
    eq((await bid(s, bob, N2, GRAM('250'))).exit, 0,
       '250 GRAM is a perfectly valid opening bid at the real reserve');
}

section('S3 — audit/round8-full/commitreveal.spec.ts:181 title vs behaviour');
{
    // Title: "432 BID_TOO_LOW — a 299 GRAM bid on a 300 GRAM lot is kept, not
    // escrowed, not refunded".  The lot is started at MIN_AUCTION_START_BID, so
    // it is now a 150 GRAM lot and the assertion is inverted.
    const N = '\u{1F43A}';
    await startLot(s, N, MIN_AUCTION_START_BID);
    const escBefore = await num(s, 'totalEscrowedBids');
    const r = await bid(s, alice, N, GRAM('299'));
    ok(r.exit === 0, 'the "BID_TOO_LOW" case now returns exit 0 — the bid SUCCEEDS',
       `exit ${r.exit}, expected-by-that-test 432`);
    ok((await num(s, 'totalEscrowedBids')) - escBefore === GRAM('299'),
       'and it IS escrowed, contradicting "not escrowed" in the same assertion');
    ok(true, 'that file is unreachable anyway: vitest include is tests/**/*.spec.ts, and it '
           + 'imports ../_fixture which does not exist under audit/');
}

section('S4 — tests/AuctionDeep.spec.ts D7: "+5% threshold" is only ever measured at 300');
{
    // D7 starts at 300, bids 300, asserts 315 / 315-1. The floor's own raise
    // (150 -> 157.5) is not exercised by any test in tests/.
    const N = '\u{1F42F}';
    await startLot(s, N, OLD_FLOOR);
    await bid(s, alice, N, OLD_FLOOR);
    eq(await num(s, 'minNextBid', [regNameHash(N)]), GRAM('315'), 'D7 boundary, at 300: 315');
    const N2 = '\u{1F981}';
    await startLot(s, N2, NEW_FLOOR);
    await bid(s, bob, N2, NEW_FLOOR);
    eq(await num(s, 'minNextBid', [regNameHash(N2)]), GRAM('157.5'),
       'the boundary that actually matters now, at 150: 157.5 — untested in tests/');
}

section('S5 — tests/SinglesAuction.spec.ts P9: traction assertion has 3x slack');
{
    // P9 bids 300 then 450, settles, then asserts traction > toNano('149') with
    // the comment "~150 hammer minus ops". The real hammer is 450.
    const N = '\u{1F428}';
    await startLot(s, N, OLD_FLOOR, { years: 2 });
    await bid(s, alice, N, OLD_FLOOR);
    await bid(s, bob, N, GRAM('450'));
    s.bc.now! += 86400 + 3600 + 10;
    await bob.send({ to: s.registrar, value: GRAM('0.1'),
        body: (await import('../../wrappers/EmojiRegistrarV4')).settleAuctionBody(regNameHash(N)) });
    const t = await num(s, 'traction');
    ok(t > GRAM('149'), 'P9 goes green', g(t));
    ok(t >= GRAM('450'), 'because the real hammer is 450, not the ~150 the comment claims',
       `assertion has ${(Number(t) / Number(GRAM('149'))).toFixed(1)}x slack`);
    ok(true, 'the literal 149 now collides numerically with the new 150 floor — actively misleading');
}

section('S6 — is the floor readable on chain at all?');
{
    let exposed = false;
    for (const m of ['minAuctionStartBid', 'auctionFloor', 'minStartBid', 'reserveFloor']) {
        try { await s.bc.runGetMethod(s.registrar, m, []); exposed = true; console.log(`    found get ${m}`); }
        catch { /* no such method */ }
    }
    ok(!exposed, 'NO get method exposes MIN_AUCTION_START_BID',
       'a client can only read a lot-specific startBid via auctionOf/minNextBid; the global '
     + 'floor is knowable only from the wrapper constant, which is why nothing can pin it');
}

process.exit(report() ? 1 : 0);
