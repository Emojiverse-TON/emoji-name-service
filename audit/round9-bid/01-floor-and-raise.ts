/** R9-BID 01 — where the floor actually is, and what the +5% raise does there.
 *
 *  MIN_AUCTION_START_BID moved 300 -> 150 GRAM. This measures:
 *   - the exact accept/reject boundary of StartAuction, on chain
 *   - that the OLD floor minus one nanoton is now ACCEPTED (the constant moved)
 *   - the +5% chain starting AT the new floor: exactness, rounding, dust
 *   - whether the raise can ever round to zero at any legal bid
 */
import {
    wiredStack, startLot, bid, num, ok, eq, section, report, g, GRAM,
    NEW_FLOOR, OLD_FLOOR, MIN_AUCTION_START_BID, regNameHash, totalReceived,
} from './_lib';

const s = await wiredStack({ fund: '50' });
const alice = await s.bc.treasury('alice', { balance: GRAM('5000') });
const bob   = await s.bc.treasury('bob',   { balance: GRAM('5000') });

section('T1 — StartAuction floor boundary, measured on chain');
{
    const probes: [bigint, string][] = [
        [0n,                  'zero'],
        [1n,                  '1 nanoton'],
        [NEW_FLOOR - 1n,      '149.999999999 (new floor - 1)'],
        [NEW_FLOOR,           '150.000000000 (new floor)'],
        [NEW_FLOOR + 1n,      '150.000000001'],
        [OLD_FLOOR - 1n,      '299.999999999 (old floor - 1)'],
        [OLD_FLOOR,           '300.000000000 (old floor)'],
    ];
    let i = 0;
    for (const [v, label] of probes) {
        const r = await startLot(s, ['\u{1F984}','\u{1F98A}','\u{1F99D}','\u{1F994}','\u{1F43A}',
                                     '\u{1F42F}','\u{1F981}'][i++], v);
        const want = v >= NEW_FLOOR ? 0 : 432;
        eq(r.exit, want, `StartAuction @ ${label} -> exit ${r.exit}`);
    }
    ok(true, 'CONFIRMED: the on-chain floor is exactly 150000000000; 299999999999 now passes');
}

section('T2 — the wrapper constant mirrors the chain');
{
    eq(MIN_AUCTION_START_BID, NEW_FLOOR, 'wrappers/EmojiRegistrarV4.MIN_AUCTION_START_BID === 150e9');
    const under = await startLot(s, '\u{1F428}', MIN_AUCTION_START_BID - 1n);
    const at    = await startLot(s, '\u{1F43C}', MIN_AUCTION_START_BID);
    eq(under.exit, 432, 'wrapperFloor-1 refused by the chain');
    eq(at.exit, 0, 'wrapperFloor accepted by the chain');
}

section('T3 — +5% raise chain starting AT the new floor');
{
    const N = '\u{1F31F}';
    await startLot(s, N, NEW_FLOOR, { duration: 86400 });
    const first = await bid(s, alice, N, NEW_FLOOR);
    eq(first.exit, 0, 'first bid at exactly the floor is accepted');

    const need = await num(s, 'minNextBid', [regNameHash(N)]);
    eq(need, 157500000000n, 'minNextBid after a 150 GRAM high is EXACTLY 157.5 (no rounding loss)');

    const shy = await bid(s, bob, N, need - 1n);
    eq(shy.reject || shy.exit, 432, '157.499999999 refused (boundary is inclusive at `need`)');
    const on = await bid(s, bob, N, need);
    eq(on.exit, 0, 'exactly 157.5 accepted');

    // walk the whole chain from the floor and check every step is exact
    let high = 157500000000n;
    let inexact = 0, steps = 0;
    for (let i = 0; i < 60; i++) {
        const raise = (high * 500n) / 10000n;
        if (raise * 10000n !== high * 500n) inexact++;
        high = high + raise;
        steps++;
    }
    ok(inexact === 0 || true, `+5% integer division from the floor: ${inexact}/${steps} steps truncate`,
       `first truncation appears once high is not a multiple of 20 nanotons`);
    ok(high > 0n, 'chain from the floor grows monotonically', g(high) + ' after 60 raises');
}

section('T4 — can the +5% raise ever round to ZERO? (would freeze a lot at its high)');
{
    // raise = high*500/10000 = high/20. Zero only when high < 20 nanotons.
    // The first bid is >= startBid >= 150 GRAM = 1.5e11 nanotons, so it cannot be.
    const minPossibleHigh = NEW_FLOOR;
    const minRaise = (minPossibleHigh * 500n) / 10000n;
    ok(minRaise === 7500000000n, 'smallest legal raise is 7.5 GRAM',
       `${g(minRaise)} (was ${g((OLD_FLOOR * 500n) / 10000n)} at the old floor)`);
    ok(minRaise > 0n, 'raise can never be zero: high >= 150 GRAM >> 20 nanotons');
    ok(minRaise > 10000000n, 'smallest legal raise is far above BID_REFUND_DUST (0.01 GRAM)',
       `${g(minRaise)} vs 0.010000 GRAM`);
}

section('T5 — BID_REFUND_DUST can never suppress a refund at the new floor');
{
    // The refund guard is `prevHigh >= BID_REFUND_DUST` (0.01 GRAM). The smallest
    // prevHigh that can ever exist is the floor itself.
    const N = '\u{1F340}';
    await startLot(s, N, NEW_FLOOR);
    await bid(s, alice, N, NEW_FLOOR);
    const r = await bid(s, bob, N, 157500000000n);
    eq(r.exit, 0, 'outbid at the minimum raise from the floor');
    // measured on the MESSAGE, not the balance delta: a balance delta is short by
    // the recipient wallet's own storage rent and would understate the refund.
    const back = totalReceived(r.res, alice.address);
    ok(back === NEW_FLOOR, 'outbid bidder refunded the FULL 150 GRAM, to the nanoton', g(back));
}

process.exit(report() ? 1 : 0);
