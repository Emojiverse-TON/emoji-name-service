// P7 — the door itself. `!okPolicyS` WAS the only way into the abort branch
// (P5.A/P6.3 closed `!freeS`). Who can open it, and is it still open after the
// launch checklist's one-way lock (LAUNCH_READINESS.md step 5, NORMALIZATION_SPEC
// step 4: "LockNormalizationPolicy() — before public registration opens")?
//
// R24-2 ANSWERED THE QUESTION BY DELETING THE DOOR. `okPolicyS` is gone: settle
// is unreachable with `endsAt == 0` and `endsAt` stays 0 until the FIRST BID, so
// the arm could only ever fire when a bidder's money was already custodied, and
// `SetNormalizationPolicy` is a plain admin op with no timelock and no per-lot
// targeting — one message voided EVERY live lot, including lots whose clearing
// price was already public. This file's finding was "the door is open unless the
// operator remembers to pull a one-way lock"; the answer shipped is that the
// door does not exist, which is strictly better than a checklist item.
//
// P7.1 and P7.2 are unchanged in SUBJECT and still worth running — they pin that
// the LIVE policy hash is immovable under a live lot. P7.3 is inverted in place.
//
// R24-7 ADDENDUM. The sentence above used to end "...which is what the LOT'S
// SNAPSHOT now relies on", and every reference here to `auctionPolicyHash(LOTH)`
// is gone with the field it read. Once R24-2 deleted the settle-time compare the
// snapshot was 256 inline bits nothing consumed — and `Auction` is a DICT VALUE
// whose leaf must fit 1023 bits, so those bits are exactly what overflowed a lot
// listed at a large `startBid` the moment a bid landed (exit 8, after `PlaceBid`
// had accepted the money). The reads below are re-pointed at
// `normalizationPolicy()` — the live value, which is what P7.1/P7.2 were ever
// really about — rather than deleted.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import { deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE, exitOrRefusal } from '../../../tests/_fixture';
import {
    signAttestationV2, startAuctionBody, placeBidBody, settleAuctionBody,
    setNormalizationPolicyBody, lockNormalizationPolicyBody, setFirstYearPriceBody,
    setPartnerBody, setPermanentPriceBody, setReferralBpsBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from './_rig';

const H24 = 86400;
const LOT = '\u{1F984}';
const LOTH = regNameHash(LOT);

async function rigWithLot() {
    const s = await deployStack({ fund: '50', withResolver: false });
    legacyFees(s.bc);
    await s.admin.send({ to: s.registrar, value: toNano('0.1'), body: setNormalizationPolicyBody(0xAAAAn) });
    const r0 = await s.admin.send({ to: s.registrar, value: toNano('0.5'), body: startAuctionBody({
        nameHash: LOTH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
        name: LOT, content: uriSuffixCell(LOT),
        signature: signAttestationV2(LOTH, 1, uriSuffixCell(LOT), s.signer.secretKey,
                                     sigUntil(s.bc), s.registrar, s.admin.address, 0xAAAAn, ATT_PURPOSE.startAuction) }) });
    expect(phases(r0, s.registrar).exit, 'list').toBe(0);
    const bidder = await s.bc.treasury('p7bid', { balance: toNano('100000') });
    await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(LOTH) });
    return { s, bidder };
}

describe('P7 · who can arm the abort branch', () => {
    it('P7.1 after LockNormalizationPolicy the policy hash cannot move, so the branch is dead', async () => {
        const { s } = await rigWithLot();
        const lockR = await s.admin.send({ to: s.registrar, value: toNano('0.1'), body: lockNormalizationPolicyBody() });
        expect(phases(lockR, s.registrar).exit, 'lock').toBe(0);
        const r = await s.admin.send({ to: s.registrar, value: toNano('0.1'), body: setNormalizationPolicyBody(0xBBBBn) });
        console.log(`\n[P7.1] SetNormalizationPolicy after the one-way lock -> exit=${phases(r, s.registrar).exit}`
                  + ` (466 = ERR_POLICY_LOCKED);`
                  + ` live policy=${await getInt(s.bc, s.registrar, 'normalizationPolicy')}`);
        expect(phases(r, s.registrar).exit).not.toBe(0);
        // was: `auctionPolicyHash(LOTH) === normalizationPolicy()`. R24-7 removed
        // the per-lot snapshot; the property that still matters — and the one the
        // lock exists for — is that the LIVE policy did not move past the refusal.
        expect(await getInt(s.bc, s.registrar, 'normalizationPolicy')).toBe(0xAAAAn);
    }, 300000);

    it('P7.2 no OTHER config setter moves the policy hash out from under a live lot', async () => {
        const { s } = await rigWithLot();
        const before = await getInt(s.bc, s.registrar, 'normalizationPolicy');
        const ops: [string, any][] = [
            ['SetFirstYearPrice(2)', setFirstYearPriceBody(2, toNano('30'))],
            ['SetPermanentPrice', setPermanentPriceBody(toNano('1200'))],
            ['SetReferralBps', setReferralBpsBody(300)],
            ['SetPartner', setPartnerBody(s.admin.address, 100)],
        ];
        for (const [label, body] of ops) {
            const r = await s.admin.send({ to: s.registrar, value: toNano('0.1'), body });
            const now = await getInt(s.bc, s.registrar, 'normalizationPolicy');
            console.log(`[P7.2] ${label.padEnd(22)} exit=${String(phases(r, s.registrar).exit).padStart(4)}`
                      + `  normalizationPolicy ${before} -> ${now}`);
            expect(now, `${label} moved the policy hash`).toBe(before);
        }
    }, 300000);

    // R24-2: inverted in place. It read 'P7.3 the door open: unlocked policy +
    // live bidded lot = abort branch armed' and measured the winner being
    // refunded 150 of 150 — the abort — with the note "this is the DESIGNED
    // behaviour". It is not the designed behaviour any more: an admin holding a
    // free option on a settled bid is what R24-2 removed. The rig is untouched
    // (unlocked policy, live bidded lot, healthy float) and the outcome flips.
    it('P7.3 R24-2: the door is GONE — an unlocked policy roll cannot void a bidded lot', async () => {
        const { s, bidder } = await rigWithLot();
        const roll = await s.admin.send({ to: s.registrar, value: toNano('0.1'),
            body: setNormalizationPolicyBody(0xBBBBn) });
        expect(phases(roll, s.registrar).exit, 'the policy really is unlocked and really moves').toBe(0);
        expect(await getInt(s.bc, s.registrar, 'normalizationPolicy')).toBe(0xBBBBn);
        // was: read `auctionPolicyHash(LOTH)` before and after and assert the LOT
        // kept its snapshot. R24-7 removed the field; what survives the roll is
        // the LOT ITSELF, which is the stronger statement and the one this test
        // is named for — so assert the lot is still there, untouched, with its
        // bid intact.
        expect(await getInt(s.bc, s.registrar, 'hasAuction', [LOTH]),
               'and the LOT itself is untouched by the roll').toBe(-1n);
        expect(await getInt(s.bc, s.registrar, 'totalEscrowedBids'),
               'with the bidder\'s 150 still escrowed').toBe(toNano('150'));
        s.bc.now! += H24 + 10;
        const settler = await s.bc.treasury('p7set', { balance: toNano('100') });
        const res = await settler.send({ to: s.registrar, value: toNano('0.05'), body: settleAuctionBody(LOTH) });
        const ph = phases(res, s.registrar);
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: LOTH } as any])).stackReader.readAddressOpt();
        console.log(`\n[P7.3] healthy float, policy rolled 0xAAAA -> 0xBBBB: exit=${ph.exit} skipped=${ph.skipped}`
                  + ` winner refunded ${g(received(res, bidder.address))} / 150;`
                  + ` owner=${owner?.equals(bidder.address) ? 'THE WINNER' : owner?.toString()}`);
        // was: `expect(received(res, bidder.address)).toBe(toNano('150'))`
        expect(exitOrRefusal(res, s.registrar), 'the settle runs').toBe(0);
        expect(received(res, bidder.address), 'the winner is NOT refunded: they won').toBe(0n);
        expect(await getInt(s.bc, s.registrar, 'isRegistered', [LOTH]), 'the name IS issued').toBe(-1n);
        expect(owner!.toString(), 'to the winner').toBe(bidder.address.toString());
        // ...and the lock the checklist asks for is now belt-and-braces rather
        // than the thing standing between a bidder and an admin's second thoughts.
    }, 300000);
});
