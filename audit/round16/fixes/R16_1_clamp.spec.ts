import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R16-1 · REGRESSION PIN — the SettleAuction policy-abort refund never silently
// short-changes the winner.
//
// ###########################################################################
// R21-I2 · THIS FILE WAS 2/5 RED ON A CLEAN TREE AND NOBODY HAD SEEN IT.
//
// R17-13 replaced R16-1's silent CLAMP with a throwing guard:
//
//     val spareS = (contract.getOriginalBalance() as int) - MIN_STORAGE;
//     assert(spareS >= (auc.highBid as int)) throw ERR_ABORT_REFUND_SHORT;   // 469
//
// because the clamp bounded the loss by the FLOAT DEFICIT — one lot's bid
// against the whole contract's balance — which is unbounded above, and it did it
// with `exit 0, skipped=0, actionPhase.success=true`, i.e. byte-identical in the
// transaction record to a fully-paid winner. The clamp had deleted the one alarm
// (`skippedActions=1`) an operator could have watched.
//
// A1 and A2 below still asserted the CLAMPED behaviour. A1 failed with
// `expected 469 to be +0`; A2 failed on the same cause. They have been red since
// R17-13 landed — through rounds 18, 19 and 20 — and NOBODY SAW IT, because the
// root vitest config includes tests/** only and no CI step has ever run audit/**.
//
// R16 already recorded a near-miss of exactly this shape: a fix silently
// disarming another finding's pins while the tree stayed green. **This is that
// near-miss recurring a round later and worse** — the pins here did not go quiet,
// they went RED, and the redness was still invisible for three rounds. That is
// the finding, and it is why R21-I1 wires audit/** into `npm run ci`.
//
// A1/A2 are re-pointed at R17-13's actual behaviour, not weakened: the settle
// REFUSES (469), the whole compute phase rolls back so the lot and the escrow
// SURVIVE, the settler's bounceable message bounces, and a top-up-and-re-settle
// pays the winner IN FULL. A3 and B1/B2 were and remain correct.
// ###########################################################################
//
// The finding, restated so the pins below are legible:
//
//   `SettleAuction`'s `if (!freeS || !okPolicyS)` branch abandons the lot and
//   refunds the winner. The send carries IGNORE_ERRORS and fires AFTER
//   `st.auctions.delete(...)`, so on a registrar whose float is short by even a
//   fraction of a GRAM the send is not a FAILED refund — it is a SILENTLY
//   SKIPPED action. Measured before the fix, on the state this file rebuilds:
//   a winner owed 1,720.109967782 GRAM received 0.000000000, with compute exit
//   0, aborted=false, actionPhase.success=true and skippedActions=1. The lot
//   was gone, `totalEscrowedBids()` dropped to zero, and the escrow became
//   indistinguishable from revenue — `freeBalance()` jumped by the whole
//   hammer and `WithdrawFees` paid it out to the admin.
//
//   R16-1's fix clamped the refund to `getOriginalBalance() - MIN_STORAGE`, the
//   same shape F-1 already used on the outbid refund ~100 lines above. R17-13
//   then turned that clamp into an assert (see the R21-I2 block above): a short
//   float now REFUSES the settle rather than paying part of a bid.
//
// Every message below is one the contract accepts from a real, funded wallet.
// No setBalance / setShardAccount / forged sender anywhere in this file: the
// deficit is built in-band by an ordinary masterchain bidding war at the
// mainnet fee schedule, exactly as audit/round16/refute-high/P3_drop.spec.ts
// does. `_rig.ts` is IMPORTED from that harness, not copied.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { Address, toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE, exitOrRefusal,
    registerOps, attest,
} from '../../../tests/_fixture';
import {
    signAttestationV2, startAuctionBody, placeBidBody, settleAuctionBody, withdrawFeesBody,
    setNormalizationPolicyBody, lockNormalizationPolicyBody, commitBody, commitmentHash,
    revealBody, setNftCollectionBody, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from '../refute-high/_rig';

const H24 = 86400;
const LOT = '\u{1F984}';                    // 🦄, a single — auction-only
const LOTH = regNameHash(LOT);
const TARGET_SLACK = -toNano('0.30');       // stop the war once the float is short
/** The documented settle floor: MIGRATION_RUNBOOK / the ops scripts send 0.05. */
const FLOOR = toNano('0.05');

/** balance minus live bidder escrow — negative means the float cannot cover a
 *  full escrow release, which is the precondition the drop needed. */
const slackOf = async (s: any) =>
    (await bal(s.bc, s.registrar)) - (await getInt(s.bc, s.registrar, 'totalEscrowedBids'));

/** `received()` from the rig counts EVERY message landing on an address, and a
 *  thrown admin op bounces the admin's own value straight back. That bounce is
 *  not a payout, so a "did the till open" assertion has to exclude it. */
function receivedNotBounced(res: any, who: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            const info: any = m.info;
            if (info?.dest?.toString() !== who.toString()) continue;
            if (info?.bounced) continue;
            sum += info?.value?.coins ?? 0n;
        }
    }
    return sum;
}

// ===========================================================================
// A · the deficit registrar
// ===========================================================================
describe('R16-1 · a SHORT float: the refund is clamped, never skipped', () => {
    let S: any, SNAP: any, WINNER: Address, HAMMER = 0n, CYCLES = 0;

    beforeAll(async () => {
        const s = await deployStack({ fund: '50', withResolver: false });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });

        // three ordinary public registrations, so the registrar looks like a live one
        const buyer = await s.bc.treasury('buyer1', { balance: toNano('100000') });
        const names = ['\u{1F680}\u{1F319}', '\u{1F419}\u{1F344}', '\u{1F383}\u{1F311}'];
        for (let i = 0; i < names.length; i++) {
            const nm = names[i], h = regNameHash(nm), ct = uriSuffixCell(nm);
            await buyer.send({ to: s.registrar, value: toNano('0.05'),
                body: commitBody(commitmentHash(h, BigInt(i), buyer.address)) });
            s.bc.now! += 120;
            const ops = await registerOps(s.bc, s.registrar, nm);
            const r = await buyer.send({ to: s.registrar, value: DEFAULT_PRICES.p2 + ops + toNano('1'),
                body: revealBody({ nameHash: h, salt: BigInt(i), emojiCount: 2, numYears: 1,
                    newOwner: buyer.address, name: nm, content: ct,
                    signature: attest(h, 2, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
            expect(exitOrRefusal(r, s.registrar), `sale ${i}`).toBe(0);
        }

        // MIGRATION_RUNBOOK step 4 — the operator withdraws exactly freeBalance()
        const free0 = await getInt(s.bc, s.registrar, 'freeBalance');
        const w = await s.admin.send({ to: s.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(free0, s.admin.address) });
        expect(exitOrRefusal(w, s.registrar), 'runbook withdrawal').toBe(0);

        // list the lot the way the repo's own ops scripts do
        const r0 = await s.admin.send({ to: s.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: LOTH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: LOT, content: uriSuffixCell(LOT),
            signature: signAttestationV2(LOTH, 1, uriSuffixCell(LOT), s.signer.secretKey,
                                         sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(phases(r0, s.registrar).exit, 'list').toBe(0);

        // The war: two real wallets alternating. Each outbid refund is
        // PAY_FEES_SEPARATELY, so the registrar's float pays the forward fee.
        //
        // R16V-1 UPDATE — THESE USED TO BE MASTERCHAIN, AND THAT IS NOW REFUSED.
        //
        // The masterchain route cost the float 0.021059044 GRAM per cycle against
        // basechain's 0.012059031, so it reached a deficit ~3x faster. PlaceBid
        // now refuses a non-basechain bidder outright (R16V_1_bid_workchain.spec.ts),
        // which removes that accelerant.
        //
        // It does NOT remove the deficit, and that distinction is the whole reason
        // this spec still exists: an ordinary BASECHAIN bidding war still drains
        // the float, just slower — AUCTION_OPS_RESERVE buys ~94 basechain cycles
        // rather than ~35 masterchain ones. So R16-1's clamp is still the thing
        // standing between a short float and a destroyed bid, and fixing R16V-1
        // must not be read as making R16-1 unreachable.
        //
        // Left as a warning: when these were still masterchain, every bid in this
        // loop was silently refused by the new guard while the loop's own
        // `expect(exit).toBe(0)` stayed green — refundAndStop returns compute
        // exit 0 — so 200 iterations ran as no-ops, no deficit formed, and R16-1's
        // three vulnerability pins stopped executing without any test going red.
        // An assertion on the exit code alone does not prove a bid was ACCEPTED.
        const a = await s.bc.treasury('bcA1', { balance: toNano('50000000') });
        const b = await s.bc.treasury('bcB1', { balance: toNano('50000000') });
        while (CYCLES < 400) {
            const need = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
            const bidder = CYCLES % 2 === 0 ? a : b;
            const r = await bidder.send({ to: s.registrar, value: need, body: placeBidBody(LOTH) });
            expect(phases(r, s.registrar).exit, `bid ${CYCLES}`).toBe(0);
            // R16V-1: prove the bid was ACCEPTED, not refunded. Without this the
            // loop cannot tell a working bidding war from 400 refused messages.
            expect(await getInt(s.bc, s.registrar, 'totalEscrowedBids'),
                   `bid ${CYCLES} must have taken the lead`).toBe(need);
            CYCLES++;
            if ((await slackOf(s)) < TARGET_SLACK) break;
        }
        // an HONEST outside bidder, an ordinary basechain wallet, takes the lot
        const winner = await s.bc.treasury('honest1', { balance: toNano('50000000') });
        HAMMER = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
        expect(phases(await winner.send({ to: s.registrar, value: HAMMER, body: placeBidBody(LOTH) }),
                      s.registrar).exit, 'hammer bid').toBe(0);
        WINNER = winner.address;
        s.bc.now! += H24 + 10;                          // the lot ends
        S = s; SNAP = s.bc.snapshot();

        console.log(`\n[A setup] ${CYCLES} BASECHAIN outbid cycles + 1 honest bid; hammer ${g(HAMMER)} GRAM;`
                  + ` slack ${g(await slackOf(s))}; balance ${g(await bal(s.bc, s.registrar))};`
                  + ` escrow ${g(await getInt(s.bc, s.registrar, 'totalEscrowedBids'))};`
                  + ` freeBalance() ${g(await getInt(s.bc, s.registrar, 'freeBalance'))}`);
        // the precondition the drop needed, stated as a measurement
        expect(await slackOf(s), 'the float really is short').toBeLessThan(0n);
    }, 900000);

    /** roll the normalization policy so the lot's snapshot no longer matches */
    async function rollPolicy() {
        const r = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
            body: setNormalizationPolicyBody(0xC0FFEEn) });
        expect(phases(r, S.registrar).exit, 'SetNormalizationPolicy').toBe(0);
    }

    // ###################################################################
    // R24-2 REMOVED THE TRIGGER THIS PAIR WAS DRIVEN BY, AND A1/A2 ARE
    // RE-POINTED IN PLACE FOR THE SECOND TIME.
    //
    // A1/A2 reached `SettleAuction`'s abort branch by ROLLING THE NORMALIZATION
    // POLICY under a won lot, because the branch condition was
    // `if (!freeS || !okPolicyS)`. R24-2 deleted `okPolicyS`: settle is
    // unreachable with `endsAt == 0` and `endsAt` stays 0 until the FIRST BID,
    // so that arm could only ever fire when a bidder's money was already
    // custodied — and `SetNormalizationPolicy` is a plain admin op with no
    // timelock and no per-lot targeting, so one message voided EVERY live lot,
    // including lots whose clearing price was already public. It was a free
    // option on every bid, exercisable after the outcome was known, and a second
    // unguarded door to the exact outcome `CancelAuction` refuses (a lot holding
    // a bid must never be destroyed).
    //
    // WHAT THAT DOES TO THE ABORT BRANCH, STATED PLAINLY. `!freeS` alone is now
    // UNREACHABLE IN BAND: it needs a live `names` record under a name that also
    // holds a lot, and every writer of `st.names` is closed against that state —
    // `Reveal`, `AdminMint` and `AdminImport` all go through
    // `assertAvailableForIssue`, whose first line is
    // `assert(!st.auctions.get(nameHash).isFound) throw ERR_AUCTION_EXISTS`;
    // `RenewName` refuses past `expiresAt + GRACE` (429/408) and a lot can only
    // be LISTED past grace; `MakePermanent` needs a live owner. So R17-13's
    // ERR_ABORT_REFUND_SHORT (469) is a defence-in-depth guard on a branch no
    // message sequence can enter. That is a REDUCTION in reachable surface, not
    // a lost property — but it does mean R16-1's and R17-13's evidence can no
    // longer be produced from a real message sequence, and pretending otherwise
    // by forging state would be the opposite of what this file is for
    // ("No setBalance / setShardAccount / forged sender anywhere in this file").
    //
    // So A1/A2 are re-pointed at the property that REPLACED the one they pinned,
    // on the same short-float rig, which is the part that was always valuable:
    // a policy roll under a won lot now changes NOTHING — the winner gets the
    // name, not a refund — and the hammer still never becomes admin-withdrawable
    // float. The 469 guard itself stays pinned STRUCTURALLY in A1b.
    // ###################################################################
    it('A1 R24-2: a policy roll under a won lot changes NOTHING — the settle mints, on a SHORT float',
       async () => {
        await S.bc.loadFrom(SNAP);
        const escrowBefore = await getInt(S.bc, S.registrar, 'totalEscrowedBids');
        expect(escrowBefore, 'the hammer really is escrowed').toBe(HAMMER);
        await rollPolicy();
        const policyNow = await getInt(S.bc, S.registrar, 'normalizationPolicy');
        expect(policyNow, 'the live policy really moved').toBe(0xC0FFEEn);
        // was: `auctionPolicyHash(LOTH) === 0n` ("the LOT still carries the
        // snapshot it was listed under"). R24-7 deleted that field — R24-2 had
        // already orphaned it, and its 256 inline bits are what pushed the dict
        // leaf past 1023 on a large-`startBid` lot. The claim this test needs is
        // that the LOT survives the roll untouched, which its own escrow proves.
        expect(await getInt(S.bc, S.registrar, 'hasAuction', [LOTH]),
               'and the LOT is untouched by the roll').toBe(-1n);
        expect(await getInt(S.bc, S.registrar, 'totalEscrowedBids'),
               'with the hammer still escrowed').toBe(escrowBefore);

        const slackAtSettle = await slackOf(S);
        const settler = await S.bc.treasury('settlerA1', { balance: toNano('1000') });
        const res = await settler.send({ to: S.registrar, value: FLOOR, body: settleAuctionBody(LOTH) });
        const ph = phases(res, S.registrar);
        const back = received(res, WINNER);
        const owner = (await S.bc.runGetMethod(S.registrar, 'ownerOf',
            [{ type: 'int', value: LOTH } as any])).stackReader.readAddressOpt();

        console.log(`\n[A1] slack immediately before settle ${g(slackAtSettle)} GRAM (SHORT)`);
        console.log(`     policy rolled 0 -> 0xC0FFEE; lot snapshot still 0`);
        console.log(`     settle at the ${g(FLOOR)} floor: exit=${ph.exit} aborted=${ph.aborted}`
                  + ` actionSuccess=${ph.actionSuccess} skippedActions=${ph.skipped}`);
        console.log(`     winner refunded ${g(back)} of a ${g(HAMMER)} hammer;`
                  + ` owner=${owner?.equals(WINNER) ? 'THE WINNER' : owner?.toString()}`);
        console.log(`     >>> R24-2: the admin no longer holds a free option on a settled bid.`);

        // was: exit 469, back 0, lot survives, no name issued.
        expect(ph.exit, 'the settle runs').toBe(0);
        expect(ph.aborted, 'and is not aborted').toBe(false);
        expect(ph.skipped, 'NO action may be silently skipped').toBe(0);
        expect(back, 'the winner is NOT refunded: they won').toBe(0n);
        expect(await getInt(S.bc, S.registrar, 'isRegistered', [LOTH]), 'the name IS issued').toBe(-1n);
        expect(owner!.toString(), 'to the winner').toBe(WINNER.toString());
        expect(await getInt(S.bc, S.registrar, 'hasAuction', [LOTH]), 'the lot is consumed').toBe(0n);
        expect(await getInt(S.bc, S.registrar, 'totalEscrowedBids'),
               'and the escrow with it').toBe(0n);
    }, 900000);

    it('A1b R17-13 structurally: the abort branch survives, and nothing in band can enter it', () => {
        // The 469 guard is not deleted — it is unreachable, which is a different
        // and better thing. Asserted against the SOURCE, because the whole point
        // is that no message sequence can produce the state that reaches it.
        const src = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf-8');
        expect(src, 'R17-13 still refuses to under-pay a winner')
            .toContain('throw ERR_ABORT_REFUND_SHORT');
        expect(src, 'and the policy compare that used to reach it is gone')
            .not.toContain('okPolicyS');
        // the branch now has exactly one condition, and it is the F-1b one
        expect(/if \(!freeS\) \{/.test(src), 'the abort branch is `if (!freeS)` alone').toBe(true);
        // ...and `assertAvailableForIssue` is what makes `!freeS` unreachable
        // while a lot exists: it refuses ANY issuance on a name holding one.
        expect(src).toContain('assert(!st.auctions.get(nameHash).isFound) throw ERR_AUCTION_EXISTS');
        console.log('\n[A1b] 469 ERR_ABORT_REFUND_SHORT is defence in depth on an in-band-unreachable branch');
    });

    it('A2 the escrow is NOT reclassified as admin-withdrawable float — before and after the settle',
       async () => {
        // R24-2 re-point (see the block above A1). The finding A2 exists to close
        // — "the abandoned escrow becomes admin-withdrawable revenue" — is
        // measured on the path that now exists: the hammer is consumed by the
        // MINT, and at no point is it visible to `freeBalance()` / `WithdrawFees`.
        await S.bc.loadFrom(SNAP);
        await rollPolicy();
        const freeBefore = await getInt(S.bc, S.registrar, 'freeBalance');
        const balBefore = await bal(S.bc, S.registrar);

        // BEFORE: the lot is live, the hammer is escrow, and the admin cannot touch it.
        console.log(`\n[A2] before the settle: freeBalance() ${g(freeBefore)};`
                  + ` escrow ${g(await getInt(S.bc, S.registrar, 'totalEscrowedBids'))},`
                  + ` hammer ${g(HAMMER)}, balance ${g(balBefore)}`);
        expect(freeBefore, 'freeBalance() must not absorb the hammer').toBeLessThan(toNano('1'));
        const wr0 = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(HAMMER, S.admin.address) });
        console.log(`     WithdrawFees(${g(HAMMER)}) while the lot is LIVE ->`
                  + ` ${exitOrRefusal(wr0, S.registrar)}`);
        expect(exitOrRefusal(wr0, S.registrar), 'the admin cannot sweep a live escrow').toBe(449);
        expect(receivedNotBounced(wr0, S.admin.address), 'no payout').toBe(0n);

        // AFTER: the settle mints, and the hammer becomes REVENUE — legitimately,
        // because the lot was WON and the name was issued for it. That is the
        // distinction R16-1's finding turns on and it is worth stating exactly:
        // an ABANDONED escrow becoming withdrawable is theft of a bidder's money;
        // a SETTLED hammer becoming withdrawable is the sale proceeds. R24-2
        // removed the only in-band path to the first, so what is pinned here is
        // that the reclassification happens if and only if the winner was paid in
        // NAME rather than in coin.
        const settler = await S.bc.treasury('settlerA2', { balance: toNano('1000') });
        const r1 = await settler.send({ to: S.registrar, value: FLOOR, body: settleAuctionBody(LOTH) });
        expect(phases(r1, S.registrar).exit, 'settle mints, as A1 pins').toBe(0);
        expect(received(r1, WINNER), 'and pays the winner nothing').toBe(0n);

        const freeAfter = await getInt(S.bc, S.registrar, 'freeBalance');
        const balAfter = await bal(S.bc, S.registrar);
        console.log(`     after the settle: freeBalance() ${g(freeBefore)} -> ${g(freeAfter)};`
                  + ` escrow ${g(await getInt(S.bc, S.registrar, 'totalEscrowedBids'))};`
                  + ` balance ${g(balBefore)} -> ${g(balAfter)}`);
        expect(await getInt(S.bc, S.registrar, 'totalEscrowedBids'), 'the escrow is consumed').toBe(0n);
        expect(await getInt(S.bc, S.registrar, 'isRegistered', [LOTH]),
               'because the name was ISSUED, which is what makes it revenue').toBe(-1n);
        // The whole hammer, less the issuance's ops, is now free — and it must be
        // NO MORE than the hammer, which is the bound that would have caught the
        // original finding just as well (there, freeBalance() jumped by a hammer
        // the winner was simultaneously being refunded).
        expect(freeAfter, 'the sale proceeds are free now').toBeGreaterThan(0n);
        expect(freeAfter, 'and never MORE than the hammer').toBeLessThanOrEqual(HAMMER);
        expect(freeAfter, 'the ops the issuance spent came out of it')
            .toBeLessThan(HAMMER);

        const wr = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(freeAfter - toNano('1'), S.admin.address) });
        const payout = receivedNotBounced(wr, S.admin.address);
        console.log(`     WithdrawFees(freeBalance-1) -> ${exitOrRefusal(wr, S.registrar)};`
                  + ` payout to feeDestination ${g(payout)} GRAM`);
        expect(exitOrRefusal(wr, S.registrar), 'a SETTLED hammer is ordinary revenue').toBe(0);
        expect(payout, 'and it pays out').toBeGreaterThan(0n);
        // ...and the ceiling still binds: one nanoton over `freeBalance()` is 449.
        const wrOver = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(HAMMER, S.admin.address) });
        console.log(`     WithdrawFees(${g(HAMMER)}) -> ${exitOrRefusal(wrOver, S.registrar)} (449)`);
        expect(exitOrRefusal(wrOver, S.registrar), 'over free balance is still refused').toBe(449);
        expect(receivedNotBounced(wrOver, S.admin.address)).toBe(0n);
    }, 900000);

    it('A3 control: with the SAME deficit and NO policy roll, settle still mints to the winner', async () => {
        await S.bc.loadFrom(SNAP);
        const settler = await S.bc.treasury('settlerA3', { balance: toNano('1000') });
        const res = await settler.send({ to: S.registrar, value: FLOOR, body: settleAuctionBody(LOTH) });
        const ph = phases(res, S.registrar);
        const owner = (await S.bc.runGetMethod(S.registrar, 'ownerOf',
            [{ type: 'int', value: LOTH } as any])).stackReader.readAddressOpt();
        console.log(`\n[A3] no policy roll: exit=${ph.exit} skipped=${ph.skipped}`
                  + ` isRegistered=${await getInt(S.bc, S.registrar, 'isRegistered', [LOTH])}`
                  + ` owner=${owner?.equals(WINNER) ? 'THE WINNER' : owner?.toString()}`
                  + ` refundToWinner=${g(received(res, WINNER))}`);
        expect(ph.exit).toBe(0);
        expect(ph.skipped, 'the ordinary path skips nothing either').toBe(0);
        expect(await getInt(S.bc, S.registrar, 'isRegistered', [LOTH]), 'the name IS issued').toBe(-1n);
        expect(owner!.toString(), 'to the winner').toBe(WINNER.toString());
    }, 900000);
});

// ===========================================================================
// B · the no-over-fix controls, on a HEALTHY registrar
// ===========================================================================
describe('R16-1 · a HEALTHY float: the clamp changes nothing', () => {
    let s: any, alice: any, bob: any;
    const LOT2 = '\u{1F31F}';                       // 🌟, mirrors R14Batch2Fixes E1/E2
    const H2 = regNameHash(LOT2);
    const START = toNano('300');

    beforeAll(async () => {
        // deliberately the SAME (harsher) mainnet fee schedule as the deficit rig,
        // so the only difference between the two describes is the float.
        s = await deployStack({ fund: '50', withResolver: false });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
        alice = await s.bc.treasury('aliceB', { balance: toNano('100000') });
        bob = await s.bc.treasury('bobB', { balance: toNano('100000') });
    }, 900000);

    /** list 🌟 under `policy` and let alice take it at the start bid */
    async function listAndBid(policy: bigint = 0n) {
        const sig = signAttestationV2(H2, 1, uriSuffixCell(LOT2), s.signer.secretKey,
                                      sigUntil(s.bc), s.registrar, s.admin.address, policy, ATT_PURPOSE.startAuction);
        const r = await s.admin.send({ to: s.registrar, value: toNano('0.5'), body: startAuctionBody({
            nameHash: H2, emojiCount: 1, numYears: 1, startBid: START, duration: H24,
            name: LOT2, content: uriSuffixCell(LOT2), signature: sig }) });
        expect(exitOrRefusal(r, s.registrar), 'list').toBe(0);
        expect(phases(await alice.send({ to: s.registrar, value: START, body: placeBidBody(H2) }),
                      s.registrar).exit, 'bid').toBe(0);
        expect(await slackOf(s), 'this registrar is NOT short').toBeGreaterThan(0n);
    }

    // R24-2: inverted in place, mirroring tests/R14Batch2Fixes.spec.ts E2, which
    // this test was explicitly written as the healthy-float mirror of. The policy
    // compare is gone, so there is no abort to be "not over-fixed" — the property
    // is now that the lot settles and the winner gets the name.
    //
    // R24-7: "under its SNAPSHOT" is no longer the right phrasing — the snapshot
    // field itself is gone (see A1 above), so the lot's own liveness is read
    // instead of a hash nothing enforced.
    it('B1 R24-2: a policy roll does not void a won lot on a HEALTHY float either', async () => {
        const snap = s.bc.snapshot();
        await listAndBid();
        expect(await getInt(s.bc, s.registrar, 'hasAuction', [H2]), 'the lot is live and bidded').toBe(-1n);

        await s.admin.send({ to: s.registrar, value: toNano('0.1'),
            body: setNormalizationPolicyBody(0x1234n) });
        await s.admin.send({ to: s.registrar, value: toNano('0.1'),
            body: lockNormalizationPolicyBody() });
        s.bc.now! += H24 + 10;

        const walletBefore: bigint = await alice.getBalance();
        const slackAtSettle = await slackOf(s);
        const res = await bob.send({ to: s.registrar, value: toNano('0.5'), body: settleAuctionBody(H2) });
        const ph = phases(res, s.registrar);
        const paid = received(res, alice.address);
        const walletAfter: bigint = await alice.getBalance();
        const walletDelta = walletAfter - walletBefore;

        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: H2 } as any])).stackReader.readAddressOpt();
        console.log(`\n[B1] healthy slack at settle ${g(slackAtSettle)}: exit=${ph.exit} skipped=${ph.skipped};`
                  + ` winner refunded ${g(paid)} of a ${g(START)} hammer (wallet delta ${g(walletDelta)});`
                  + ` owner=${owner?.equals(alice.address) ? 'ALICE (the winner)' : owner?.toString()}`);
        expect(exitOrRefusal(res, s.registrar), 'settle runs').toBe(0);
        expect(ph.skipped, 'nothing skipped').toBe(0);
        // was: `paid === START` and `no name issued` — the abort refunded the
        // hammer and dropped the lot. R24-2: the winner keeps their money's worth.
        expect(paid, 'the winner is NOT refunded: they won').toBe(0n);
        expect(walletDelta, 'and nothing lands in their wallet').toBeLessThan(toNano('0.01'));
        expect(await getInt(s.bc, s.registrar, 'isRegistered', [H2]), 'the name IS issued').toBe(-1n);
        expect(owner!.toString(), 'to the winner').toBe(alice.address.toString());
        expect(await getInt(s.bc, s.registrar, 'hasAuction', [H2]), 'the lot is consumed').toBe(0n);
        await s.bc.loadFrom(snap);
    }, 900000);

    it('B2 no over-fix: the ordinary settle still mints the name to the winner', async () => {
        const snap = s.bc.snapshot();
        await listAndBid();
        s.bc.now! += H24 + 10;
        const res = await bob.send({ to: s.registrar, value: toNano('0.5'), body: settleAuctionBody(H2) });
        const ph = phases(res, s.registrar);
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: H2 } as any])).stackReader.readAddressOpt();
        console.log(`\n[B2] ordinary settle: exit=${ph.exit} skipped=${ph.skipped}`
                  + ` isRegistered=${await getInt(s.bc, s.registrar, 'isRegistered', [H2])}`
                  + ` owner=${owner?.equals(alice.address) ? 'ALICE (the winner)' : owner?.toString()}`
                  + ` refundToWinner=${g(received(res, alice.address))}`);
        expect(exitOrRefusal(res, s.registrar), 'settle').toBe(0);
        expect(ph.skipped).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'isRegistered', [H2])).toBe(-1n);
        expect(owner!.toString()).toBe(alice.address.toString());
        expect(received(res, alice.address), 'a mint is not a refund').toBe(0n);
        await s.bc.loadFrom(snap);
    }, 900000);
});
