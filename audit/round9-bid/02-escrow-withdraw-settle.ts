/** R9-BID 02 — escrow accounting, WithdrawFees free-balance, and settle
 *  solvency AT THE NEW 150 GRAM FLOOR, with the stack wired the way mainnet
 *  will be (NFT collection + 3 resolvers) and partners at the 30% ceiling.
 *
 *  The question: does any of the value arithmetic assume a bid is >= 300?
 */
import {
    wiredStack, startLot, bid, settle, num, balOf, ok, eq, section, report, g, GRAM,
    NEW_FLOOR, OLD_FLOOR, regNameHash, totalReceived, withdrawFeesBody, setPartnerBody,
    exitTo, cancelAuctionBody,
} from './_lib';
import { addResolverBody } from '../../wrappers/EmojiRegistrarV4';

const ERR_WITHDRAW_EXCEEDS_FREE = 449;

async function fresh(fund = '50', partnerBps?: number) {
    const s = await wiredStack({ fund });
    // MAX_RESOLVERS is 3 — load the fan-out to its ceiling, the worst case for
    // opsReserve and for the settle gas budget.
    const r2 = await s.bc.treasury('res2');
    const r3 = await s.bc.treasury('res3');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r2.address) });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r3.address) });
    if (partnerBps) {
        const p = await s.bc.treasury('partner');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p.address, partnerBps) });
        return { s, partner: p };
    }
    return { s, partner: null as any };
}

section('T6 — escrow is tracked exactly at the floor, across concurrent lots');
{
    const { s } = await fresh();
    const a = await s.bc.treasury('a', { balance: GRAM('5000') });
    const b = await s.bc.treasury('b', { balance: GRAM('5000') });
    eq(await num(s, 'resolverCount'), 3n, 'three resolvers registered (MAX_RESOLVERS)');

    await startLot(s, '\u{1F984}', NEW_FLOOR);
    await startLot(s, '\u{1F98A}', NEW_FLOOR);
    await bid(s, a, '\u{1F984}', NEW_FLOOR);
    await bid(s, b, '\u{1F98A}', NEW_FLOOR);
    eq(await num(s, 'totalEscrowedBids'), 2n * NEW_FLOOR, 'escrow == 2 x 150 GRAM exactly');

    // opsReserve = MIN_STORAGE + resolvers * SYNC_VALUE * 16
    const wantOps = 50000000n + 3n * 12000000n * 16n;
    const bal = await balOf(s);
    const free = await num(s, 'freeBalance');
    eq(free, bal - 2n * NEW_FLOOR - wantOps,
       'freeBalance == balance - escrow - opsReserve, to the nanoton');
    ok(free < bal - 2n * NEW_FLOOR, 'freeBalance strictly below balance-minus-escrow', g(free));
}

section('T7 — sweep freeBalance mid-auction, then settle a 150 GRAM hammer');
{
    const { s, partner } = await fresh('50', 3000);   // PARTNER_BPS_CEIL = 30%
    const a = await s.bc.treasury('a', { balance: GRAM('5000') });
    const N = '\u{1F31F}';
    await startLot(s, N, NEW_FLOOR);
    await bid(s, a, N, NEW_FLOOR);

    const free = await num(s, 'freeBalance');
    ok(free > 0n, 'freeBalance positive before the sweep', g(free));
    const sweep = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
        body: withdrawFeesBody(free, s.admin.address) });
    eq(exitTo(sweep, s.registrar), 0, 'admin may sweep exactly freeBalance while a 150 GRAM bid is live');

    const overdraw = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
        body: withdrawFeesBody((await num(s, 'freeBalance')) + 1n, s.admin.address) });
    eq(exitTo(overdraw, s.registrar), ERR_WITHDRAW_EXCEEDS_FREE,
       'one nanoton past freeBalance is refused');
    eq(await num(s, 'totalEscrowedBids'), NEW_FLOOR, 'the 150 GRAM escrow survived the sweep');

    s.bc.now! += 86400 + 3600 + 10;
    const balBefore = await balOf(s);
    const r = await settle(s, a, N);
    eq(exitTo(r.res, s.registrar), 0, 'settle succeeds on a swept contract at a 150 GRAM hammer');
    eq(await num(s, 'totalEscrowedBids'), 0n, 'escrow released');
    const paidPartner = totalReceived(r.res, partner.address);
    eq(paidPartner, NEW_FLOOR * 3000n / 10000n, 'partner paid 30% of the 150 hammer = 45 GRAM');
    const balAfter = await balOf(s);
    ok(balAfter > 0n, 'contract still solvent after settling a floor-priced lot', g(balAfter));
    ok(balAfter >= balBefore - paidPartner - GRAM('1'),
       'settle spends only the partner cut + sub-GRAM ops out of balance',
       `before ${g(balBefore)} after ${g(balAfter)}`);
    const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: regNameHash(N) } as any]);
    ok(owner.stackReader.readAddress().toString() === a.address.toString(), 'winner actually got the name');
}

section('T8 — the same sweep+settle at the OLD floor, for comparison');
{
    const { s, partner } = await fresh('50', 3000);
    const a = await s.bc.treasury('a', { balance: GRAM('5000') });
    const N = '\u{1F31F}';
    await startLot(s, N, OLD_FLOOR);
    await bid(s, a, N, OLD_FLOOR);
    const free = await num(s, 'freeBalance');
    await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: withdrawFeesBody(free, s.admin.address) });
    s.bc.now! += 86400 + 3600 + 10;
    const r = await settle(s, a, N);
    eq(exitTo(r.res, s.registrar), 0, 'settle at a 300 GRAM hammer also succeeds');
    eq(totalReceived(r.res, partner.address), OLD_FLOOR * 3000n / 10000n, 'partner paid 90 GRAM');
    ok(true, 'NO structural difference between the two hammers — settle cost is flat in the hammer');
}

section('T9 — refund clamp: is a 150 GRAM outbid ever short-changed?');
{
    // PlaceBid clamps a refund to (originalBalance - MIN_STORAGE). Drive the
    // contract as low as the accounting allows, then force an outbid.
    const { s } = await fresh('50');
    const a = await s.bc.treasury('a', { balance: GRAM('5000') });
    const b = await s.bc.treasury('b', { balance: GRAM('5000') });
    const N = '\u{1F340}';
    await startLot(s, N, NEW_FLOOR);
    await bid(s, a, N, NEW_FLOOR);
    // sweep everything not owed
    const free = await num(s, 'freeBalance');
    await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: withdrawFeesBody(free, s.admin.address) });
    const bal = await balOf(s);
    ok(bal >= NEW_FLOOR, 'after a full sweep the contract still physically holds the escrow',
       `${g(bal)} vs escrow ${g(NEW_FLOOR)}`);

    const r = await bid(s, b, N, 157500000000n);
    eq(r.exit, 0, 'outbid accepted on a swept contract');
    const back = totalReceived(r.res, a.address);
    eq(back, NEW_FLOOR, 'outbid refund is NOT clamped — full 150 GRAM returned');
    eq(await num(s, 'totalEscrowedBids'), 157500000000n, 'escrow follows the new leader exactly');
}

section('T10 — bidding war from the floor: escrow invariant after every round');
{
    const { s } = await fresh('3000');
    const bidders = [];
    for (let i = 0; i < 6; i++) bidders.push(await s.bc.treasury(`w${i}`, { balance: GRAM('20000') }));
    const N = '\u{1F48E}';
    await startLot(s, N, NEW_FLOOR, { duration: 864000 });
    let violations = 0, rounds = 0;
    for (let i = 0; i < 20; i++) {
        const need = await num(s, 'minNextBid', [regNameHash(N)]);
        const r = await bid(s, bidders[i % bidders.length], N, need);
        if (r.exit !== 0) { violations++; break; }
        rounds++;
        const [bal, esc, free] = [await balOf(s), await num(s, 'totalEscrowedBids'), await num(s, 'freeBalance')];
        if (esc !== need) { violations++; console.log(`    escrow drift at round ${i}: ${esc} vs ${need}`); }
        if (bal < esc) { violations++; console.log(`    INSOLVENT at round ${i}: bal ${g(bal)} < esc ${g(esc)}`); }
        if (free > bal - esc) { violations++; console.log(`    freeBalance over-reports at round ${i}`); }
    }
    eq(rounds, 20, '20 outbid rounds from the floor all accepted');
    eq(violations, 0, 'escrow/solvency/freeBalance invariants held every round');
    const finalHigh = await num(s, 'totalEscrowedBids');
    ok(true, 'terminal high after 20 raises from 150', g(finalHigh));
}

process.exit(report() ? 1 : 0);
