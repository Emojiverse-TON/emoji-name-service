import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R16V-1 · REGRESSION PIN — `PlaceBid` REFUSES A NON-BASECHAIN BIDDER, and the
// refusal is a full refund rather than a throw.
//
// The finding, restated so the pins below are legible:
//
//   Every payout whose forward fee the CONTRACT covers is basechain-only. F-11
//   established the rule on the referrer, R7-17 applied it to `payPartner`, and
//   R16-3 (the sibling spec next to this one) closed `AddResolver`. The auction
//   was the member nobody checked: BOTH escrow releases — the outbid refund in
//   `PlaceBid` and the policy-abort refund in `SettleAuction` — send with
//   `SEND_MODE_PAY_FEES_SEPARATELY` to `auc.highBidder`, and `auc.highBidder` is
//   simply whoever bid. A masterchain wallet could take the lead, and then every
//   subsequent outbid billed the registrar's own float at the masterchain rate.
//
//   Measured before the fix, on MyLocalTon: one outbid cycle cost
//   12,059,031 nanoton (0.012059031 GRAM) with a BASECHAIN leader against
//   21,059,044 nanoton (0.021059044 GRAM) with a MASTERCHAIN one. That is 1.75x
//   on that node's own forward prices, which are ~2.5x mainnet's; projected onto
//   mainnet params 24/25 the ratio is ~3.0x (2.99x measured, against the audit's
//   3.10x estimate). `AUCTION_OPS_RESERVE` is 0.5 GRAM per LIVE lot and was
//   sized as "~100 outbid cycles" against the BASECHAIN figure — at the
//   masterchain figure the same 0.5 GRAM buys ~35. The reserve is one shared
//   pool across all live lots, so a single masterchain participant in ONE lot
//   eats headroom every other lot depends on. That deficit is exactly the
//   precondition R16-1's dropped settle refund needed, which is why this file
//   and R16_1_clamp.spec.ts are two halves of the same repair.
//
//   THE GUARD IS ON THE BID, NOT ON THE TWO SENDS, and that choice is load
//   bearing in three ways:
//     - it preserves the invariant "an accepted bid is always refundable at
//       basechain cost", so R16-1's clamp never has to absorb a masterchain
//       forward fee and the two fixes stay independent;
//     - guarding the SENDS instead would break F-3, which exists precisely so
//       that being outbid costs the bidder nothing — a send-side guard would
//       have to either drop the refund or bill it to the outbid bidder;
//     - one guard replaces two, and it sits FIRST in the handler, so a
//       masterchain bidder pays one dict read LESS than any other refusal
//       (R10-2). Test A2 pins that ordering by measurement, not by reading.
//
//   `refundAndStop`, not `throw`: `PlaceBid` is a permissionless PAID path and a
//   bid is the largest single payment in the system (>= 150 GRAM), so R8-12 /
//   R10-1 apply — the money must come back even from a wallet that strips the
//   bounce flag, which real wallets do.
//
// Every message below is one the contract accepts from a real, funded wallet at
// the MAINNET fee schedule. No setBalance / setShardAccount / forged sender
// anywhere in this file; `_rig.ts` is IMPORTED from audit/round16/refute-high,
// not copied.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE, exitOrRefusal,
    rejectionReason,
} from '../../../tests/_fixture';
import {
    signAttestationV2, startAuctionBody, placeBidBody, setNftCollectionBody,
    MIN_AUCTION_START_BID,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from '../refute-high/_rig';

const H24 = 86400;                          // the standard listing window
const ERR_BAD_PARTNER_WC = 461;             // the basechain-payout family's code
const ERR_NO_AUCTION = 429;                 // what A2 must NOT see
const LOT = '\u{1F984}';                    // 🦄, a single — singles are auction-only
const LOTH = regNameHash(LOT);
const LOT2 = '\u{1F31F}';                   // 🌟, the untouched-happy-path lot
const LOT2H = regNameHash(LOT2);
/** A name that is never listed. Its hash is never validated by the contract —
 *  `PlaceBid` only ever uses it as a dict key — which is the whole point of A2. */
const NOLOT = regNameHash('\u{1F47B}');     // 👻
const START = MIN_AUCTION_START_BID;        // 150 GRAM, the floor StartAuction enforces
/** Mirror of AUCTION_OPS_RESERVE in contracts/emoji_registrar_v4.tolk — the
 *  0.5 GRAM/lot pool whose "~100 outbid cycles" sizing this finding is about. */
const AUCTION_OPS_RESERVE = 500000000n;

/** Everything `PlaceBid` is allowed to touch, read in one shot, so an "unchanged"
 *  assertion can be made against the WHOLE lot rather than one field of it. */
async function lotState(s: any, h: bigint) {
    const r = await s.bc.runGetMethod(s.registrar, 'auctionOf', [{ type: 'int', value: h } as any]);
    const highBidder = r.stackReader.readAddressOpt();
    const highBid = r.stackReader.readBigNumber();
    const startBid = r.stackReader.readBigNumber();
    const endsAt = r.stackReader.readBigNumber();
    const numYears = r.stackReader.readBigNumber();
    return {
        highBidder, highBid, startBid, endsAt, numYears,
        escrow: await getInt(s.bc, s.registrar, 'totalEscrowedBids'),
        has: (await getInt(s.bc, s.registrar, 'hasAuction', [h])) !== 0n,
        minNext: await getInt(s.bc, s.registrar, 'minNextBid', [h]),
    };
}
const lotLine = (l: Awaited<ReturnType<typeof lotState>>) =>
    `has=${l.has} highBidder=${l.highBidder?.toString() ?? 'NOBODY'} high=${g(l.highBid)} `
    + `endsAt=${l.endsAt} minNext=${g(l.minNext)} escrow=${g(l.escrow)}`;

/** List `name` as a 1-year single at `START`, the way the repo's ops scripts do. */
async function listLot(s: any, name: string, h: bigint) {
    const content = uriSuffixCell(name);
    const r = await s.admin.send({ to: s.registrar, value: toNano('0.5'), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: 1, startBid: START, duration: H24,
        name, content,
        signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(s.bc),
                                     s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    expect(exitOrRefusal(r, s.registrar), `list ${name}`).toBe(0);
}

async function freshStack(fund = '50') {
    const s = await deployStack({ fund, withResolver: false });
    legacyFees(s.bc);          // every nanoton figure printed below is a MAINNET figure
    await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
    return s;
}

// ===========================================================================
// A · the vulnerability pins — a masterchain bidder is refused, refunded, and
//     can never appear in `auc.highBidder`
// ===========================================================================
describe('R16V-1 · a MASTERCHAIN bidder is refused, refunded, and never leads', () => {
    let S: any, SNAP: any;

    beforeAll(async () => {
        S = await freshStack();
        await listLot(S, LOT, LOTH);
        SNAP = S.bc.snapshot();
    }, 900000);

    it('A1 a masterchain bid at a live lot: 461, refunded IN FULL, lot completely unchanged', async () => {
        await S.bc.loadFrom(SNAP);
        // an ordinary masterchain wallet — same TreasuryContract code as every
        // other bidder in this suite, only the workchain differs.
        const mc = await S.bc.treasury('mcBidderA1', { workchain: -1, balance: toNano('100000') });
        const before = await lotState(S, LOTH);
        const walletBefore: bigint = await mc.getBalance();
        const regBefore = await bal(S.bc, S.registrar);

        const res = await mc.send({ to: S.registrar, value: START, body: placeBidBody(LOTH) });

        const ph = phases(res, S.registrar);
        const code = exitOrRefusal(res, S.registrar);
        const reason = rejectionReason(res, mc.address);
        const back = received(res, mc.address);
        const walletAfter: bigint = await mc.getBalance();
        const walletDelta = walletAfter - walletBefore;
        const after = await lotState(S, LOTH);

        console.log(`\n[A1] masterchain bid of ${g(START)} GRAM -> compute exit ${ph.exit},`
                  + ` refusal code ${code} (RejectedRefund.reason ${reason})`);
        console.log(`     refunded ${g(back)} GRAM of ${g(START)}`
                  + `  (withheld ${(START - back).toString()} nanoton = ${g(START - back)} GRAM)`);
        console.log(`     bidder wallet delta ${walletDelta.toString()} nanoton (${g(walletDelta)} GRAM)`);
        console.log(`     registrar balance ${g(regBefore)} -> ${g(await bal(S.bc, S.registrar))}`);
        console.log(`     lot before -> ${lotLine(before)}`);
        console.log(`     lot after  -> ${lotLine(after)}`);

        // THE FINDING, INVERTED. If this were 0 the masterchain wallet is the
        // leader and every later outbid bills the float at the masterchain rate.
        expect(code, 'the bid is refused with the basechain-payout code').toBe(ERR_BAD_PARTNER_WC);
        // Read off the RejectedRefund BODY, not the exit code: if this were null
        // the refusal was a throw, and R8-12/R10-1 say a throw keeps the 150 GRAM
        // whenever the sending wallet stripped the bounce flag.
        expect(reason, 'the refusal is a RejectedRefund, not a throw').toBe(ERR_BAD_PARTNER_WC);
        // A guard that ABORTS instead of refunding would show a non-zero compute
        // exit here and the money would ride on a bounce that may never be sent.
        expect(ph.exit, 'the transaction itself succeeds — this is a refund path').toBe(0);
        expect(ph.aborted, 'nothing aborts').toBe(false);
        expect(ph.skipped, 'and the refund is not a silently skipped action').toBe(0);

        // FULLY REFUNDED. `refundAndStop` carries all remaining message value, so
        // the only deduction is the gas the refusal itself burned — the 150 GRAM
        // principal must come back whole. A larger gap means the guard is eating
        // a bidder's money for a rule they cannot see from outside.
        expect(back, 'the principal comes back').toBeGreaterThan(START - toNano('0.05'));
        expect(back, 'and the contract does not overpay itself out of the float').toBeLessThan(START);
        // the wallet-side view of the same fact: the round trip costs the bidder
        // gas, not principal.
        expect(walletDelta, 'the bidder is out gas only').toBeGreaterThan(-toNano('0.1'));
        expect(walletDelta, 'and is not somehow paid to bid').toBeLessThan(0n);
        // AND THE FLOAT PAYS NOTHING FOR THE REFUSAL. `refundAndStop` uses
        // CARRY_ALL_REMAINING_MESSAGE_VALUE, not PAY_FEES_SEPARATELY, so the
        // masterchain forward fee on the refund comes out of the masterchain
        // bidder's own attachment. This is the structural difference between the
        // refusal and the escrow release the finding is about — and it is why the
        // guard cannot itself become a new drain. Anything but exact equality here
        // means a masterchain wallet can bill the registrar just by bidding.
        expect(await bal(S.bc, S.registrar), 'the registrar balance is EXACTLY unmoved')
            .toBe(regBefore);

        // THE LOT IS COMPLETELY UNCHANGED. Any of these moving means the refusal
        // wrote state before returning — a half-applied bid, which is worse than
        // an accepted one because the escrow accounting would then disagree with
        // the money actually held.
        expect(after.has, 'the lot still exists').toBe(true);
        expect(after.highBidder, 'NO highBidder — the masterchain wallet did not lead').toBeNull();
        expect(after.highBid, 'the high bid is untouched').toBe(before.highBid);
        expect(after.startBid, 'the start bid is untouched').toBe(before.startBid);
        expect(after.endsAt, 'the clock never started — a refused bid must not open the window').toBe(0n);
        expect(after.minNext, 'the next bidder still owes exactly the start bid').toBe(START);
        // The single most important read: escrow is what `freeBalance()` subtracts,
        // so if a refused bid moved it the admin's withdrawable float is wrong.
        expect(after.escrow, 'totalEscrowedBids() is unmoved').toBe(before.escrow);
        expect(after.escrow, 'and is still zero — nothing is held for this lot').toBe(0n);
    }, 900000);

    it('A2 the guard fires BEFORE the auction lookup: 461 on a hash with no lot, not 429', async () => {
        await S.bc.loadFrom(SNAP);
        // Same message, same value, same nameHash — only the sender's workchain
        // differs. Two senders, two codes, and the code tells you which guard ran
        // first. This is the ordering argument, measured rather than read.
        // Each arm runs from the SAME snapshot, so neither can influence the
        // other's gas through dict shape or storage-fee accrual.
        const mc = await S.bc.treasury('mcBidderA2', { workchain: -1, balance: toNano('100000') });
        const mcRes = await mc.send({ to: S.registrar, value: START, body: placeBidBody(NOLOT) });
        const mcCode = exitOrRefusal(mcRes, S.registrar);
        const mcGas = phases(mcRes, S.registrar).gasUsed!;
        const mcBack = received(mcRes, mc.address);

        await S.bc.loadFrom(SNAP);
        const bc0 = await S.bc.treasury('bcBidderA2', { balance: toNano('100000') });
        const bcRes = await bc0.send({ to: S.registrar, value: START, body: placeBidBody(NOLOT) });
        const bcCode = exitOrRefusal(bcRes, S.registrar);
        const bcGas = phases(bcRes, S.registrar).gasUsed!;
        const bcBack = received(bcRes, bc0.address);

        console.log(`\n[A2] bid at a nameHash with NO LOT (0x${NOLOT.toString(16).slice(0, 16)}...):`);
        console.log(`     masterchain sender -> ${mcCode} (461 = workchain), gasUsed ${mcGas},`
                  + ` refunded ${g(mcBack)} GRAM`);
        console.log(`     basechain   sender -> ${bcCode} (429 = no auction), gasUsed ${bcGas},`
                  + ` refunded ${g(bcBack)} GRAM`);
        console.log(`     >>> the workchain guard is ${(bcGas - mcGas).toString()} gas CHEAPER`
                  + ` than the cheapest other refusal — one dict read it never performs`);
        console.log(`     value withheld by the refund itself: masterchain`
                  + ` ${(START - mcBack).toString()} nanoton vs basechain ${(START - bcBack).toString()}`
                  + ` — the ~4x masterchain forward fee, billed to the masterchain bidder, not the float`);

        // THE ORDERING PIN. If the workchain check moved below the `st.auctions`
        // lookup this would report 429: the masterchain sender would be told "no
        // such auction", and — worse — on a hash that DOES have a lot it would
        // have paid for the lookup, the liveness check and the raise arithmetic
        // before being turned away. The guard is first precisely so it does not.
        expect(mcCode, 'a masterchain bidder is refused on the WORKCHAIN, before the lot is looked up')
            .toBe(ERR_BAD_PARTNER_WC);
        expect(mcCode, 'and specifically not on the missing lot').not.toBe(ERR_NO_AUCTION);
        // The negative control that makes the line above mean something: the same
        // message from a BASECHAIN wallet does reach the lookup and does report
        // 429. Without this, 461 could just be "PlaceBid refuses everything".
        expect(bcCode, 'a basechain bidder still gets the ordinary no-auction answer')
            .toBe(ERR_NO_AUCTION);
        // The gas argument for putting it first, as a measurement. If the guard
        // were relocated below the lookup this inequality flips.
        expect(mcGas, 'the workchain refusal does strictly less work than the no-lot refusal')
            .toBeLessThan(bcGas);
        // Both refusals are still refunds — 429 was always one (R8-12) and 461
        // must not be a cheaper-but-lossier answer.
        expect(mcBack, 'the masterchain sender is refunded').toBeGreaterThan(START - toNano('0.05'));
        expect(bcBack, 'and so is the basechain one').toBeGreaterThan(START - toNano('0.05'));
    }, 900000);

    it('A3 racing: two basechain bids then a masterchain one at a VALID minNextBid — still refused', async () => {
        await S.bc.loadFrom(SNAP);
        const alice = await S.bc.treasury('aliceA3', { balance: toNano('100000') });
        const bob = await S.bc.treasury('bobA3', { balance: toNano('100000') });
        const mc = await S.bc.treasury('mcBidderA3', { workchain: -1, balance: toNano('100000') });

        // an ordinary two-round basechain war first, so the lot is LIVE, has a
        // leader, has a started clock and holds real escrow
        expect(phases(await alice.send({ to: S.registrar, value: START, body: placeBidBody(LOTH) }),
                      S.registrar).exit, 'alice opens').toBe(0);
        const need2 = await getInt(S.bc, S.registrar, 'minNextBid', [LOTH]);
        expect(phases(await bob.send({ to: S.registrar, value: need2, body: placeBidBody(LOTH) }),
                      S.registrar).exit, 'bob takes the lead').toBe(0);

        const before = await lotState(S, LOTH);
        expect(before.highBidder!.toString(), 'bob leads going in').toBe(bob.address.toString());

        // the masterchain wallet now bids EXACTLY what the contract asks for. This
        // is not an underfunded bid being refused for value: `minNextBid` is the
        // contract's own quote, read one line above.
        const need3 = await getInt(S.bc, S.registrar, 'minNextBid', [LOTH]);
        const walletBefore: bigint = await mc.getBalance();
        const res = await mc.send({ to: S.registrar, value: need3, body: placeBidBody(LOTH) });
        const code = exitOrRefusal(res, S.registrar);
        const back = received(res, mc.address);
        const toBob = received(res, bob.address);
        const after = await lotState(S, LOTH);
        const mcAfter: bigint = await mc.getBalance();

        console.log(`\n[A3] two basechain rounds: alice ${g(START)} -> bob ${g(need2)} GRAM`);
        console.log(`     masterchain wallet then bids the quoted minNextBid ${g(need3)} GRAM`
                  + `  -> refusal ${code}`);
        console.log(`     refunded ${g(back)} to the masterchain wallet`
                  + ` (wallet delta ${(mcAfter - walletBefore).toString()} nanoton);`
                  + ` paid to bob ${g(toBob)}`);
        console.log(`     lot before -> ${lotLine(before)}`);
        console.log(`     lot after  -> ${lotLine(after)}`);

        expect(code, 'a fully-funded masterchain bid is refused on workchain alone')
            .toBe(ERR_BAD_PARTNER_WC);
        // THE POINT OF THIS TEST. `auc.highBidder` is the address the two
        // PAY_FEES_SEPARATELY escrow releases target; if a masterchain address can
        // ever land in it, the whole reserve argument collapses.
        expect(after.highBidder!.toString(), 'bob is STILL the leader')
            .toBe(bob.address.toString());
        expect(after.highBid, 'and his bid is untouched').toBe(before.highBid);
        expect(after.endsAt, 'the soft-close clock is not extended by a refused bid')
            .toBe(before.endsAt);
        expect(after.minNext, 'the ladder does not move').toBe(before.minNext);
        expect(after.escrow, 'escrow still holds exactly bob\'s bid').toBe(before.escrow);
        expect(after.escrow, 'which is the live high bid').toBe(need2);
        // The refused bidder must not trigger the F-3 outbid refund either: bob
        // is not outbid, so he must be paid nothing. A refund to bob here would
        // mean the lot released escrow it still owes him.
        expect(toBob, 'the standing leader is NOT refunded by a refused bid').toBe(0n);
        expect(back, 'the masterchain bidder gets their money back').toBeGreaterThan(need3 - toNano('0.05'));
    }, 900000);
});

// ===========================================================================
// B · the no-over-fix controls. A guard that is too broad breaks the ENTIRE
//     auction, so the happy path is proved in full, at the same fee schedule.
// ===========================================================================
describe('R16V-1 · the basechain auction is untouched (no over-fix)', () => {
    let S: any, SNAP: any;

    beforeAll(async () => {
        // deliberately the SAME mainnet fee schedule as block A, so the only
        // difference between the two describes is the bidders' workchain.
        S = await freshStack();
        await listLot(S, LOT2, LOT2H);
        SNAP = S.bc.snapshot();
    }, 900000);

    it('B1 a basechain first bid at exactly startBid is ACCEPTED and escrowed', async () => {
        await S.bc.loadFrom(SNAP);
        const alice = await S.bc.treasury('aliceB1', { balance: toNano('100000') });
        const before = await lotState(S, LOT2H);
        const res = await alice.send({ to: S.registrar, value: START, body: placeBidBody(LOT2H) });
        const ph = phases(res, S.registrar);
        const after = await lotState(S, LOT2H);

        console.log(`\n[B1] basechain first bid at the start bid ${g(START)} GRAM -> exit ${ph.exit},`
                  + ` gasUsed ${ph.gasUsed}`);
        console.log(`     lot before -> ${lotLine(before)}`);
        console.log(`     lot after  -> ${lotLine(after)}`);

        // If the workchain guard were written as anything other than
        // `wc != BASECHAIN` — an inverted comparison, or a check against the
        // registrar's own workchain field — this is the assertion that catches it,
        // and it catches it as "the auction no longer functions at all".
        expect(exitOrRefusal(res, S.registrar), 'an ordinary basechain bid is accepted').toBe(0);
        expect(after.highBidder!.toString(), 'alice leads').toBe(alice.address.toString());
        expect(after.highBid, 'at exactly the start bid — no raise is owed on the first bid').toBe(START);
        // F-4: the first bid starts the competitive window. A guard that returned
        // early on the happy path would leave this at 0 and the lot unsettleable.
        expect(after.endsAt, 'the clock starts').toBeGreaterThan(0n);
        expect(after.minNext, 'and the next bidder owes +5%').toBe(START + START * 500n / 10000n);
        expect(after.escrow, 'totalEscrowedBids() now holds the bid').toBe(START);
        await S.bc.loadFrom(SNAP);
    }, 900000);

    it('B2 F-3: an outbid basechain leader is refunded IN FULL', async () => {
        await S.bc.loadFrom(SNAP);
        const alice = await S.bc.treasury('aliceB2', { balance: toNano('100000') });
        const bob = await S.bc.treasury('bobB2', { balance: toNano('100000') });
        expect(exitOrRefusal(await alice.send({ to: S.registrar, value: START, body: placeBidBody(LOT2H) }),
                             S.registrar), 'alice opens').toBe(0);

        const need = await getInt(S.bc, S.registrar, 'minNextBid', [LOT2H]);
        const aliceBefore: bigint = await alice.getBalance();
        const res = await bob.send({ to: S.registrar, value: need, body: placeBidBody(LOT2H) });
        const paid = received(res, alice.address);
        const aliceAfter: bigint = await alice.getBalance();
        const aliceDelta = aliceAfter - aliceBefore;
        const after = await lotState(S, LOT2H);

        console.log(`\n[B2] bob outbids alice: ${g(START)} -> ${g(need)} GRAM`);
        console.log(`     alice refunded ${g(paid)} of ${g(START)}`
                  + `  (shortfall ${(START - paid).toString()} nanoton)`);
        console.log(`     alice wallet delta ${aliceDelta.toString()} nanoton (${g(aliceDelta)} GRAM)`);
        console.log(`     lot after -> ${lotLine(after)}`);

        expect(exitOrRefusal(res, S.registrar), 'the outbid is accepted').toBe(0);
        // F-3 IS THE REASON THE GUARD IS ON THE BID. A send-side workchain check
        // would have had to bill this forward fee to alice or drop her refund;
        // guarding the bid keeps this exact — being outbid costs nothing.
        expect(paid, 'the outbid leader is made WHOLE, to the nanoton').toBe(START);
        // the wallet-side view: alice pays only her own wallet's fee on receiving
        // nothing, because the refund is PAY_FEES_SEPARATELY.
        expect(aliceDelta, 'and it lands in her wallet').toBeGreaterThan(START - toNano('0.01'));
        expect(aliceDelta, 'without the registrar overpaying her').toBeLessThanOrEqual(START);
        expect(after.highBidder!.toString(), 'bob leads now').toBe(bob.address.toString());
        // escrow is the LIVE high bid, not the running total — if the refund had
        // been skipped this would be START + need and freeBalance() would be wrong
        // in the safe direction while the money was actually gone.
        expect(after.escrow, 'escrow tracks the live high bid only').toBe(need);
        await S.bc.loadFrom(SNAP);
    }, 900000);

    it('B3 a self-outbid — the leader raising their OWN bid — still works', async () => {
        await S.bc.loadFrom(SNAP);
        const alice = await S.bc.treasury('aliceB3', { balance: toNano('100000') });
        expect(exitOrRefusal(await alice.send({ to: S.registrar, value: START, body: placeBidBody(LOT2H) }),
                             S.registrar), 'alice opens').toBe(0);
        const first = await lotState(S, LOT2H);

        const need = await getInt(S.bc, S.registrar, 'minNextBid', [LOT2H]);
        const walletBefore: bigint = await alice.getBalance();
        const res = await alice.send({ to: S.registrar, value: need, body: placeBidBody(LOT2H) });
        const paid = received(res, alice.address);
        const walletAfter2: bigint = await alice.getBalance();
        const walletDelta = walletAfter2 - walletBefore;
        const after = await lotState(S, LOT2H);

        console.log(`\n[B3] alice raises her OWN bid ${g(START)} -> ${g(need)} GRAM -> exit`
                  + ` ${phases(res, S.registrar).exit}`);
        console.log(`     her own escrow refunded back to her: ${g(paid)} GRAM;`
                  + ` net wallet delta ${walletDelta.toString()} nanoton (${g(walletDelta)} GRAM,`
                  + ` ~ the ${g(need - START)} raise)`);
        console.log(`     lot after -> ${lotLine(after)}`);

        expect(exitOrRefusal(res, S.registrar), 'a self-outbid is an ordinary bid').toBe(0);
        // The sender and `auc.highBidder` are the SAME address here, so this is the
        // one path where a workchain guard written against the wrong operand (the
        // leader instead of the sender, say) still looks correct in B1/B2 and only
        // shows up here. It also proves F-3 refunds the previous escrow even when
        // the two parties coincide.
        expect(paid, 'her previous escrow comes back in full').toBe(START);
        expect(after.highBidder!.toString(), 'she still leads').toBe(alice.address.toString());
        expect(after.highBid, 'at the raised price').toBe(need);
        // she is out only the RAISE, not the whole new bid — the classic
        // double-charge bug this arrangement exists to avoid.
        expect(walletDelta, 'she paid the raise, not the bid').toBeLessThan(-(need - START) + toNano('0.01'));
        expect(walletDelta, 'and not much more than the raise').toBeGreaterThan(-(need - START) - toNano('0.05'));
        expect(after.escrow, 'escrow is the new high bid, counted once').toBe(need);
        await S.bc.loadFrom(SNAP);
    }, 900000);

    it('B4 a six-round basechain ladder: every leader is made whole and escrow never drifts', async () => {
        await S.bc.loadFrom(SNAP);
        const alice = await S.bc.treasury('aliceB4', { balance: toNano('100000') });
        const bob = await S.bc.treasury('bobB4', { balance: toNano('100000') });
        const wallets = [alice, bob];
        const regBefore = await bal(S.bc, S.registrar);
        let prevBid = 0n, prevWho: any = null;
        const rows: string[] = [];

        for (let i = 0; i < 6; i++) {
            const who = wallets[i % 2];
            const need = await getInt(S.bc, S.registrar, 'minNextBid', [LOT2H]);
            const res = await who.send({ to: S.registrar, value: need, body: placeBidBody(LOT2H) });
            const st = await lotState(S, LOT2H);
            const refund = prevWho ? received(res, prevWho.address) : 0n;

            rows.push(`  round ${i}: ${i % 2 ? 'bob  ' : 'alice'} bids ${g(need)}`
                    + ` -> exit ${phases(res, S.registrar).exit}, prior leader refunded ${g(refund)}`
                    + ` (owed ${g(prevBid)}), escrow ${g(st.escrow)}`);

            expect(exitOrRefusal(res, S.registrar), `round ${i} accepted`).toBe(0);
            expect(st.highBidder!.toString(), `round ${i} leader`).toBe(who.address.toString());
            expect(st.highBid, `round ${i} high bid`).toBe(need);
            // F-3 on every rung, not just the first: a clamp or a fee change that
            // bit only at higher values would show up here and nowhere else.
            if (prevWho) expect(refund, `round ${i}: the outbid leader is made whole`).toBe(prevBid);
            // THE INVARIANT `freeBalance()` DEPENDS ON. escrow must equal the one
            // live high bid at every step — never the running sum (money the
            // contract does not owe) and never less (money it owes but has
            // already spent).
            expect(st.escrow, `round ${i}: escrow == the single live high bid`).toBe(need);
            prevBid = need; prevWho = who;
        }

        const regAfter = await bal(S.bc, S.registrar);
        const drift = regAfter - regBefore - prevBid;
        const perCycle = -drift / 5n;                       // 5 outbid cycles in 6 bids
        const cycles = Number(AUCTION_OPS_RESERVE) / Number(perCycle);
        console.log(`\n[B4] six-round basechain ladder at the mainnet fee schedule:`);
        for (const r of rows) console.log(r);
        console.log(`     registrar balance ${g(regBefore)} -> ${g(regAfter)};`
                  + ` holding escrow ${g(prevBid)}`);
        console.log(`     >>> float drift over 5 outbid cycles: ${drift.toString()} nanoton`
                  + ` (${g(drift)} GRAM) = ${perCycle.toString()} nanoton/cycle (${g(perCycle)} GRAM)`);
        console.log(`     >>> AUCTION_OPS_RESERVE ${g(AUCTION_OPS_RESERVE)} GRAM/lot buys`
                  + ` ${cycles.toFixed(1)} BASECHAIN outbid cycles`
                  + `  (the reserve was sized as "~100"; at the finding's ~3.0x masterchain`
                  + ` ratio the same reserve buys ~${(cycles / 3).toFixed(0)})`);

        // The reserve argument, closed as a measurement: five BASECHAIN outbid
        // cycles cost the float a small fraction of AUCTION_OPS_RESERVE. This is
        // the "~100 cycles" side of the 3.0x ratio in the header — the side the
        // reserve was sized against, and the side the guard now guarantees.
        expect(drift, 'basechain cycles do not eat the reserve').toBeGreaterThan(-AUCTION_OPS_RESERVE);
        // If this drops toward ~35 the reserve's own comment is false and R16-1's
        // deficit is reachable again — which is precisely what a masterchain
        // leader did before the guard.
        expect(cycles, 'the reserve still buys the ~100 cycles it claims to')
            .toBeGreaterThan(60);
        expect(await getInt(S.bc, S.registrar, 'totalEscrowedBids'), 'escrow ends holding the winner\'s bid')
            .toBe(prevBid);
        await S.bc.loadFrom(SNAP);
    }, 900000);
});
