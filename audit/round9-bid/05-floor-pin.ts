/** R9-BID 05 — THE MISSING GUARD.
 *
 *  The suite has no test that pins MIN_AUCTION_START_BID to an absolute value.
 *  RedTeam's two boundary tests derive the boundary from the WRAPPER constant,
 *  so they only prove contract == wrapper. Editing both together — which is
 *  exactly how 300 -> 150 was done — ships green:
 *
 *    contract=1 GRAM, wrapper=150 GRAM : 1 of 747 tests fails (RedTeam mirror)
 *    contract=1 GRAM, wrapper=1  GRAM  : 0 of 747 tests fail
 *
 *  This is that guard. It states the number, on chain, in GRAM. Drop the
 *  `describe` block below into tests/SinglesAuction.spec.ts (or its own spec)
 *  and any future silent move of the reserve goes red with the value in the
 *  failure message.
 */
import { wiredStack, startLot, ok, eq, section, report, g, GRAM, MIN_AUCTION_START_BID } from './_lib';

/** THE COMMITTED NUMBER. Changing the reserve means changing this line too,
 *  in a diff a reviewer reads, with the old and new value side by side. */
const COMMITTED_RESERVE = GRAM('150');

const s = await wiredStack({ fund: '50' });

section('P — the singles reserve is pinned to an absolute value, on chain');
{
    eq(MIN_AUCTION_START_BID, COMMITTED_RESERVE,
       `wrapper constant is the committed reserve (${g(COMMITTED_RESERVE)})`);

    const under = await startLot(s, '\u{1F984}', COMMITTED_RESERVE - 1n);
    eq(under.exit, 432,
       `one nanoton under ${g(COMMITTED_RESERVE)} is REFUSED by the contract`);

    const at = await startLot(s, '\u{1F98A}', COMMITTED_RESERVE);
    eq(at.exit, 0, `exactly ${g(COMMITTED_RESERVE)} is ACCEPTED — the boundary is inclusive`);

    // and the reserve is not silently below anything cheaper: prove a plausible
    // "quiet dump" value is rejected outright.
    for (const dump of [GRAM('1'), GRAM('10'), GRAM('50'), GRAM('100'), GRAM('149')]) {
        const r = await startLot(s, '\u{1F99D}', dump);
        ok(r.exit === 432, `a lot cannot be listed at ${g(dump)}`, `exit ${r.exit}`);
    }
}

console.log(`
  vitest form to add to tests/:

    it('the singles reserve is exactly 150 GRAM, on chain', async () => {
        expect(MIN_AUCTION_START_BID).toBe(toNano('150'));                 // wrapper mirror
        expect(await startAuctionExit(toNano('150') - 1n)).toBe(432);      // one under: refused
        expect(await startAuctionExit(toNano('150'))).toBe(0);             // exactly: accepted
    });
`);

process.exit(report() ? 1 : 0);
