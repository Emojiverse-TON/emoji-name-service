// R18-C — REFUSAL CORRECTNESS: C1 (short body on a known opcode), C2 (ragged
// rawName on the paid path), C3 (SettleAuction's abort refund), C4 (refundAndStop
// self-amplification), C5 (+16 BOUNCE_ON_ACTION_FAIL).
//
// The measurement that matters throughout is NOT the exit code — it is how much of
// the sender's money came back from a BOUNCE-STRIPPING wallet. Every send here is
// non-bounceable (`bounce: false`), which is what R8-12 established as the real
// wallet behaviour and what makes exit 9 a confiscation rather than a refund.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address, Dictionary } from '@ton/core';
import { internal, createShardAccount } from '@ton/sandbox';
// R24-2: the `!freeS` state is forced (see the block above C3), and the record
// shape is the one tests/_scale.ts already serialises.
import { NameRecordValue } from '../../../tests/_scale';
import {
    deployStack, Stack, GRAM, YEAR, ERR, exitOf, refusal, phaseOf, getInt, balanceOf,
    totalReceived, bounced, regNameHash, nameCell, uriSuffixCell, signAttestationV2, ATT_PURPOSE,
    sigUntil, genName, genLotName, LOT_UNITS, genSingle, readRoot,
    MIN_AUCTION_START_BID, AUCTION_SETTLE_VALUE, OP_REJECTED_REFUND,
} from './_r18r';
import {
    commitBody, commitmentHash, revealBody, renewV2Body, makePermanentBody, placeBidBody,
    settleAuctionBody, sweepCommitmentBody, startAuctionBody, setNormalizationPolicyBody,
    RegV4Op,
} from '../../../wrappers/EmojiRegistrarV4';

/** A non-bounceable send: the R8-12 wallet, the only one that makes this matter. */
async function sendNB(s: Stack, from: Address, value: bigint, body: Cell) {
    return s.bc.sendMessage(internal({ from, to: s.registrar, value, body, bounce: false }));
}

const truncate = (c: Cell, dropBits: number) => {
    const src = c.beginParse();
    const keep = src.loadBits(c.bits.length - dropBits);
    const b = beginCell().storeBits(keep);
    for (const r of c.refs) b.storeRef(r);
    return b.endCell();
};

// ===========================================================================
// C1 — a short body on a KNOWN opcode
// ===========================================================================
describe('C1 — short bodies on known opcodes refund instead of confiscating (R17-7)', () => {
    it('Reveal at 703 of 704 bits: was exit 9 keeping 29.9998 of 30 GRAM, now 468 refunded', async () => {
        const s = await deployStack();
        const alice = await s.bc.treasury('c1alice');
        const name = genName(1);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const until = sigUntil(s.bc);
        const full = revealBody({
            nameHash: h, salt: 1n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar,
                                         alice.address),   // R24-1: the payer
        });
        expect(full.bits.length).toBe(704);
        expect(full.refs.length).toBe(4);

        const before = await balanceOf(s.bc, alice.address);
        const r = await sendNB(s, alice.address, GRAM('30'), truncate(full, 1));
        expect(refusal(r, s.registrar)).toBe(ERR.badBody);
        const after = await balanceOf(s.bc, alice.address);
        expect(before - after, 'buyer must not lose the payment').toBeLessThan(GRAM('0.05'));
        expect(totalReceived(r, alice.address)).toBeGreaterThan(GRAM('29.9'));
    });

    it('Reveal with 704 bits but a missing ref is also 468', async () => {
        const s = await deployStack();
        const alice = await s.bc.treasury('c1refs');
        const name = genName(2);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const until = sigUntil(s.bc);
        const full = revealBody({
            nameHash: h, salt: 1n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar,
                                         alice.address),   // R24-1: the payer
        });
        const b = beginCell().storeSlice(full.beginParse());
        // rebuild with only three refs
        const three = beginCell().storeBits(full.beginParse().loadBits(704));
        for (const r of full.refs.slice(0, 3)) three.storeRef(r);
        const r = await sendNB(s, alice.address, GRAM('30'), three.endCell());
        expect(refusal(r, s.registrar)).toBe(ERR.badBody);
    });

    it('the six other paid arms: a bare 32-bit body is 468 and fully refunded', async () => {
        const s = await deployStack();
        const who = await s.bc.treasury('c1bare');
        const ops: [string, number, bigint][] = [
            ['Commit', RegV4Op.commit, GRAM('1')],
            ['RenewName', RegV4Op.renew, GRAM('20')],
            ['MakePermanent', RegV4Op.makePermanent, GRAM('1000')],
            ['PlaceBid', RegV4Op.placeBid, GRAM('200')],
            ['SettleAuction', RegV4Op.settleAuction, GRAM('0.05')],
            ['SweepCommitment', RegV4Op.sweepCommitment, GRAM('0.02')],
        ];
        for (const [tag, op, value] of ops) {
            const body = beginCell().storeUint(op, 32).endCell();
            const before = await balanceOf(s.bc, who.address);
            const r = await sendNB(s, who.address, value, body);
            expect(refusal(r, s.registrar), tag).toBe(ERR.badBody);
            const after = await balanceOf(s.bc, who.address);
            expect(before - after, `${tag}: value confiscated`).toBeLessThan(GRAM('0.05'));
        }
    });

    it('a body 32 bits SHORT — the R16-2 version-skew shape — is 468, not exit 9', async () => {
        const s = await deployStack();
        const who = await s.bc.treasury('c1skew');
        // RenewName minus its trailing numYears:16 plus 16 more, i.e. a pre-field body
        const stale = beginCell().storeUint(RegV4Op.renew, 32).storeUint(0, 64)
            .storeUint(regNameHash(genName(4)), 256).endCell();
        expect(stale.bits.length).toBe(352);           // 368 is correct
        const r = await sendNB(s, who.address, GRAM('20'), stale);
        expect(refusal(r, s.registrar)).toBe(ERR.badBody);
    });

    it('OVER-FIX CONTROL: exact bodies are untouched — a full paid lifecycle still runs', async () => {
        const s = await deployStack();
        const alice = await s.bc.treasury('c1ok');
        const name = genName(5);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, 3n, alice.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        let until = sigUntil(s.bc);
        const reg = await alice.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
            nameHash: h, salt: 3n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar, alice.address),
        }) });
        expect(exitOf(reg, s.registrar)).toBe(0);
        const ren = await alice.send({ to: s.registrar, value: GRAM('30'),
            body: renewV2Body({ nameHash: h, numYears: 2 }) });
        expect(exitOf(ren, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]))
            .toBe(BigInt((s.bc.now as number) + 3 * YEAR));
    });
});

// ===========================================================================
// C2 — a ragged rawName on the PAID path
// ===========================================================================
describe('C2 — a ragged rawName is 457 on the paid path too (R17-7 sibling)', () => {
    it('the getter and the reveal finally agree; 120 GRAM is no longer confiscated', async () => {
        const s = await deployStack();
        const alice = await s.bc.treasury('c2alice');
        // 20 bits: not a multiple of 8. bitsHash() is SHA256U and throws on this.
        const ragged = beginCell().storeUint(0x12345, 20).endCell();

        // the getter already answered 457 (R10-3)
        let getterCode = 0;
        try {
            const g = await s.bc.runGetMethod(s.registrar, 'checkName',
                [{ type: 'cell', cell: ragged } as any, { type: 'int', value: 2n } as any]);
            getterCode = g.exitCode;
        } catch (e: any) {
            const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
            getterCode = e.exitCode ?? (m ? +m[1] : -999);
        }
        expect(getterCode).toBe(ERR.nameNotUtf8);

        // and now so does the paid path. A real commitment first, so the reveal
        // reaches the NAME check rather than stopping at 413.
        const h = regNameHash(genName(6));
        const content = uriSuffixCell(genName(6));
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, 5n, alice.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        const body = revealBody({
            nameHash: h, salt: 5n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, rawName: ragged, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar,
                                         alice.address),   // R24-1: the payer
        });
        const before = await balanceOf(s.bc, alice.address);
        const r = await sendNB(s, alice.address, GRAM('120'), body);
        expect(refusal(r, s.registrar)).toBe(ERR.nameNotUtf8);
        const after = await balanceOf(s.bc, alice.address);
        expect(before - after, '120 GRAM confiscated').toBeLessThan(GRAM('0.05'));
    });
});

// ===========================================================================
// C3 — SettleAuction's abort refund
// ===========================================================================
// R24-2 REMOVED THE IN-BAND TRIGGER FOR THIS BRANCH; THE EVIDENCE IS KEPT BY
// FORCING THE STATE THE BRANCH GUARDS AGAINST.
//
// `abortableLot` reached `SettleAuction`'s abort by ROLLING THE NORMALIZATION
// POLICY, because the branch was `if (!freeS || !okPolicyS)`. R24-2 deleted
// `okPolicyS`: settle is unreachable with `endsAt == 0`, `endsAt` stays 0 until
// the FIRST BID, so that arm only ever fired once a bidder's money was already
// custodied — and `SetNormalizationPolicy` has no timelock and no per-lot
// targeting, so one admin message voided EVERY live lot after its clearing price
// was public. See the R24-2 note in the handler.
//
// `!freeS` — a LIVE `names` record under a name that also holds a lot — is now
// unreachable from any message sequence: `assertAvailableForIssue` refuses every
// issuance on a name holding a lot, `RenewName` refuses past `expiresAt + GRACE`
// and a lot can only be listed past grace, and `MakePermanent` needs a live
// owner. So R17-13's guard is defence in depth on a state the contract cannot
// enter — which is a REDUCTION in reachable surface, and exactly the reason the
// evidence has to be produced by forcing the state rather than by driving it.
//
// This file already forces the SHORT-FLOAT half of the same finding ("Setting
// the balance directly is how R17 measured it too, and it is the ONLY way to
// reach the branch in a test"), so the same instrument is used for the other
// half. The branch itself is real code on the real build.
describe('C3 — the abort refund refuses to under-pay (R17-13)', () => {
    /**
     * Force a live `names` record under `h` while its lot is still open — the
     * `!freeS` state. Rebuilds the c4 root from `readRoot`'s parse, so a storage
     * layout change throws there rather than being silently mis-written here.
     */
    async function makeUnmintable(s: any, h: bigint, owner: Address) {
        const c = await s.bc.getContract(s.registrar);
        const st: any = (c.accountState as any).state;
        // Re-serialise the root VERBATIM except for `names`. The auctions dict is
        // carried as its raw Maybe^Cell — `readRoot`'s parser is read-only by
        // design, and copying the cell is what keeps this a surgical edit rather
        // than a re-encode that could drift from the struct.
        const sl = st.data.beginParse();
        const head = sl.loadBits(267 + 2 + 32 * 4);        // admin .. pendingTimelockAt
        const config = sl.loadRef();
        const auctionsRaw = sl.loadMaybeRef();
        const aux = sl.loadRef();
        const mid = sl.loadBits(32 + 128 + 32 + 32 + 64 + 32);  // totals + R17-6 counters
        sl.loadMaybeRef();                                  // the old `names`
        if (sl.remainingBits !== 0 || sl.remainingRefs !== 0)
            throw new Error('c4 root not fully consumed — the storage layout moved');

        const names = Dictionary.empty(Dictionary.Keys.BigUint(256), NameRecordValue);
        names.set(h, { owner, expiresAt: s.bc.now! + 10 * 365 * 86400,
                       emojiCount: LOT_UNITS, isPermanent: false, syncNonce: 1 });
        const c4 = beginCell()
            .storeBits(head)
            .storeRef(config)
            .storeMaybeRef(auctionsRaw)
            .storeRef(aux)
            .storeBits(mid)
            .storeDict(names)
            .endCell();
        await s.bc.setShardAccount(s.registrar, createShardAccount({
            address: s.registrar, code: st.code, data: c4,
            balance: c.balance, workchain: 0,
        }));
    }

    /** A lot with a winner, and a live record that makes it unmintable. */
    let squatter: Address;
    async function abortableLot(fund: string) {
        const s = await deployStack({ fund });
        const name = genLotName(1);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        let until = sigUntil(s.bc);
        const start = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
            nameHash: h, emojiCount: LOT_UNITS, numYears: 1, startBid: MIN_AUCTION_START_BID,
            duration: 21600, sigValidUntil: until, name, content,
            signature: signAttestationV2(h, LOT_UNITS, content, s.signer.secretKey, until, s.registrar,
                                         s.admin.address, 0n, ATT_PURPOSE.startAuction),
        }) });
        expect(exitOf(start, s.registrar)).toBe(0);
        const winner = await s.bc.treasury('c3winner');
        await winner.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(h) });
        // R24-2: the policy roll no longer abandons a lot, so the F-1b state is
        // forced instead — a live `names` record under the lot's own hash.
        const endsAt = Number(await getInt(s.bc, s.registrar, 'auctionEndsAt', [{ type: 'int', value: h } as any]));
        s.bc.now = endsAt + 1;
        squatter = (await s.bc.treasury('c3squatter')).address;
        await makeUnmintable(s, h, squatter);
        return { s, h, winner };
    }

    it('a healthy float still refunds the winner IN FULL and drops the lot (over-fix control)', async () => {
        const { s, h, winner } = await abortableLot('5000');
        const before = await balanceOf(s.bc, winner.address);
        const r = await winner.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        expect(exitOf(r, s.registrar)).toBe(0);
        const ph = phaseOf(r, s.registrar)!;
        expect(ph.skipped).toBe(0);
        expect(totalReceived(r, winner.address)).toBe(GRAM('150'));
        const after = await balanceOf(s.bc, winner.address);
        expect(after - before).toBeGreaterThan(GRAM('149.9'));
        // the lot is gone and the counters moved with it
        const root = await readRoot(s.bc, s.registrar);
        expect(root.liveLots).toBe(0);
        expect(root.escrowedTotal).toBe(0n);
        // The lot is ABANDONED, not minted: the record under `h` is still the
        // squatter's, never the winner's. (`isRegistered` is -1 because the
        // forced record is what made the lot unmintable in the first place — the
        // property is WHOSE it is.)
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddress();
        expect(owner.toString(), 'the winner was refunded, not issued the name')
            .toBe(squatter.toString());
    });

    it('a SHORT float rolls the whole thing back: 469, lot and escrow survive, re-settle works', async () => {
        const { s, h, winner } = await abortableLot('5');
        // The deficit R17-13 describes is `balance < escrow`, which no single
        // message can create — it accumulates one outbid forwarding fee at a time
        // (0.012 GRAM against a 150 GRAM bid, so ~12,500 cycles). Setting the
        // balance directly is how R17 measured it too, and it is the ONLY way to
        // reach the branch in a test; the branch itself is real code on the real
        // build. `implant` is the same shape tests/_scale.ts uses.
        const c = await s.bc.getContract(s.registrar);
        c.balance = GRAM('100');                      // owed 150, holding 100
        const beforeLot = await readRoot(s.bc, s.registrar);
        expect(beforeLot.liveLots).toBe(1);
        expect(beforeLot.escrowedTotal).toBe(GRAM('150'));

        const r = await winner.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE,
                                      body: settleAuctionBody(h) });
        expect(exitOf(r, s.registrar)).toBe(ERR.abortRefundShort);
        // NO ESCROW WAS PAID, and nothing was lost: the lot and the escrow survive.
        // Pre-R16-1 this paid 0 with skipped=1; post-R16-1 it paid 100 of 150 with
        // skipped=0 and looked identical to a full payment. What the winner DOES
        // receive here is their own settle message bouncing back — the compute
        // throw is what makes the settler whole, and it is strictly less than the
        // 0.05 GRAM they staked, never the 100 GRAM part-payment.
        expect(totalReceived(r, winner.address)).toBeLessThan(AUCTION_SETTLE_VALUE);
        expect(bounced(r, winner.address)).toBe(true);
        const root = await readRoot(s.bc, s.registrar);
        expect(root.liveLots).toBe(1);
        expect(root.escrowedTotal).toBe(GRAM('150'));
        expect(await getInt(s.bc, s.registrar, 'auctionEndsAt', [{ type: 'int', value: h } as any]))
            .toBeGreaterThan(0n);

        // anyone can top the contract up and re-settle — nothing is stranded
        const rescuer = await s.bc.treasury('c3rescue');
        await rescuer.send({ to: s.registrar, value: GRAM('200'), body: beginCell().endCell() });
        const again = await winner.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE,
                                          body: settleAuctionBody(h) });
        expect(exitOf(again, s.registrar)).toBe(0);
        expect(totalReceived(again, winner.address)).toBe(GRAM('150'));
        const root2 = await readRoot(s.bc, s.registrar);
        expect(root2.liveLots).toBe(0);
        expect(root2.escrowedTotal).toBe(0n);
    });
});

// ===========================================================================
// C4 — refundAndStop must not answer this contract
// ===========================================================================
describe('C4 — no self-amplification on the unknown-op arm (R17-36)', () => {
    it('a message from the registrar to itself is answered with silence, not a refund', async () => {
        const s = await deployStack();
        const r = await s.bc.sendMessage(internal({
            from: s.registrar, to: s.registrar, value: GRAM('1'),
            body: beginCell().storeUint(OP_REJECTED_REFUND, 32).storeUint(0, 64).storeUint(465, 32).endCell(),
            bounce: false,
        }));
        // exactly ONE transaction: the loop is not entered
        expect(r.transactions.length).toBe(1);
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(totalReceived(r, s.registrar)).toBe(0n);
    });

    it('the collection is not answered either (the real ping-pong partner)', async () => {
        const s = await deployStack();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: (await import('../../../wrappers/EmojiRegistrarV4')).setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: (await import('../../../wrappers/EmojiNft')).announceMinterBody() });
        const r = await s.bc.sendMessage(internal({
            from: s.collection, to: s.registrar, value: GRAM('0.5'),
            body: beginCell().storeUint(OP_REJECTED_REFUND, 32).storeUint(0, 64).storeUint(465, 32).endCell(),
            bounce: false,
        }));
        expect(r.transactions.length).toBe(1);
        expect(totalReceived(r, s.collection)).toBe(0n);
    });

    it('OVER-FIX CONTROL: a STRANGER with an unknown op is still refunded in full (R13X-6)', async () => {
        const s = await deployStack();
        const stranger = await s.bc.treasury('c4stranger');
        const before = await balanceOf(s.bc, stranger.address);
        const r = await sendNB(s, stranger.address, GRAM('1'),
            beginCell().storeUint(0xdeadbeef, 32).endCell());
        expect(refusal(r, s.registrar)).toBe(ERR.unknownOp);
        const after = await balanceOf(s.bc, stranger.address);
        expect(before - after).toBeLessThan(GRAM('0.02'));
        // and a stranger sending one of the OUTBOUND opcodes is refunded too
        const r2 = await sendNB(s, stranger.address, GRAM('1'),
            beginCell().storeUint(0x557cea20, 32).storeUint(0, 64).endCell());   // OutbidNotification
        expect(refusal(r2, s.registrar)).toBe(ERR.unknownOp);
        expect(totalReceived(r2, stranger.address)).toBeGreaterThan(GRAM('0.98'));
        const r3 = await sendNB(s, stranger.address, GRAM('1'),
            beginCell().storeUint(0x5be3a077, 32).storeUint(0, 64).endCell());   // SweepBounty
        expect(refusal(r3, s.registrar)).toBe(ERR.unknownOp);
        expect(totalReceived(r3, stranger.address)).toBeGreaterThan(GRAM('0.98'));
    });

    // R25-6b. THE ONE DELIBERATE EXCEPTION TO R13X-6, AND IT IS PRICED.
    //
    // The `else` arm now declines to answer an incoming `RejectedRefund`, whoever
    // sent it, because answering a refusal with a refusal IS the ping-pong. That
    // was the only predicate available: R25-6 converted `ConfirmNftCollection`'s
    // two asserts to refunds, the collection relays that op from its own address,
    // and on BOTH of those arms the address-shaped peer guard above is blind (on
    // 481 there is no staged pointer to match; the 411 arm only fires when the
    // match has already failed). Measured before the close: 389 and 388
    // transactions at 0.2 GRAM, terminating at exit -14 with the operator's value
    // burned. Measured after: 5 transactions and the value in the registrar's own
    // free balance.
    //
    // So this ONE opcode out of 2^32 is now kept rather than refunded. It is
    // emit-only in all four contracts, it is not a TEP opcode, and no wallet,
    // front end or indexer produces it — the only senders are peers telling this
    // contract they are refusing a payment, which is not a payment to hand back.
    it('R25-6b: an incoming RejectedRefund is the ONE opcode that is kept, not refunded', async () => {
        const s = await deployStack();
        const stranger = await s.bc.treasury('c4rr');
        const before = await balanceOf(s.bc, s.registrar);
        const r = await sendNB(s, stranger.address, GRAM('1'),
            beginCell().storeUint(OP_REJECTED_REFUND, 32).storeUint(0, 64).storeUint(465, 32).endCell());
        // no answer is emitted at all — the exchange cannot continue
        expect(r.transactions.length).toBe(1);
        expect(totalReceived(r, stranger.address)).toBe(0n);
        expect(await balanceOf(s.bc, s.registrar) - before).toBeGreaterThan(GRAM('0.98'));
    });

    it('OVER-FIX CONTROL: a bare top-up (op 0 / empty body) is still a top-up', async () => {
        const s = await deployStack();
        const donor = await s.bc.treasury('c4donor');
        const before = await balanceOf(s.bc, s.registrar);
        await sendNB(s, donor.address, GRAM('5'), beginCell().endCell());
        expect(await balanceOf(s.bc, s.registrar)).toBeGreaterThan(before + GRAM('4.9'));
    });
});

// ===========================================================================
// C5 — +16 on the three (four) sends that can fail in the action phase
// ===========================================================================
describe('C5 — BOUNCE_ON_ACTION_FAIL is present where it is load-bearing (R17-35)', () => {
    it('the compiled code uses send mode 17 (PAY_FEES_SEPARATELY|BOUNCE_ON_ACTION_FAIL)', async () => {
        // A behavioural probe would need to force an action-phase failure on a
        // funded mint, which the reserve makes unreachable by construction — that
        // is the point of the flag. So the evidence is the source-level one: the
        // contract must contain the constant, which it did NOT anywhere before.
        const src = (await import('fs')).readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8');
        const uses = src.split('SEND_MODE_BOUNCE_ON_ACTION_FAIL').length - 1;
        expect(uses, 'R17-35 measured ZERO uses in all seven contracts').toBeGreaterThanOrEqual(4);
        // and it must never be paired with IGNORE_ERRORS, where it is a no-op
        for (const line of src.split('\n')) {
            if (line.includes('SEND_MODE_BOUNCE_ON_ACTION_FAIL')) {
                expect(line.includes('SEND_MODE_IGNORE_ERRORS'),
                       `+16 is a no-op next to +2: ${line.trim()}`).toBe(false);
            }
        }
    });

    it('OVER-FIX CONTROL: the happy path is unchanged — mint, renew, permanent all still land', async () => {
        const s = await deployStack();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: (await import('../../../wrappers/EmojiRegistrarV4')).setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: (await import('../../../wrappers/EmojiNft')).announceMinterBody() });
        const alice = await s.bc.treasury('c5alice');

        // an ordinary 2-emoji registration
        const name = genName(7);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, 11n, alice.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        let until = sigUntil(s.bc);
        const reg = await alice.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
            nameHash: h, salt: 11n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar, alice.address),
        }) });
        expect(exitOf(reg, s.registrar)).toBe(0);
        expect((await s.bc.getContract(s.itemAddr(h))).accountState?.type).toBe('active');

        // renewal pushes the term to the item
        const ren = await alice.send({ to: s.registrar, value: GRAM('30'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        expect(exitOf(ren, s.registrar)).toBe(0);

        // and a single made permanent
        const single = genSingle(7);
        const sh = regNameHash(single);
        const sc = uriSuffixCell(single);
        until = sigUntil(s.bc);
        // R20-5b: the AdminMint floor is `opsBudgetRegister + ADMIN_COMPUTE_BUDGET`,
        // and opsBudgetRegister now quotes MINT_VALUE_FUNDED (0.5 since R22-1/R22-2) rather than
        // MINT_VALUE (0.08) because an issuance prepays the item's ten years of
        // record rent. 0.5 no longer covers it — 406, refunded, not confiscated.
        // Quoted from the contract's own getter rather than restated, which is
        // the rule R13-1 exists to enforce.
        const opsQ = await getInt(s.bc, s.registrar, 'registerOpsBudget',
                                  [{ type: 'int', value: BigInt(Buffer.byteLength(single, 'utf8')) } as any]);
        const mint = await s.admin.send({ to: s.registrar, value: opsQ + GRAM('0.5'),
            body: (await import('../../../wrappers/EmojiRegistrarV4')).adminMintBody({
                nameHash: sh, emojiCount: 1, numYears: 1, sigValidUntil: until, owner: alice.address,
                name: single, content: sc,
                signature: signAttestationV2(sh, 1, sc, s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
            }) });
        expect(exitOf(mint, s.registrar)).toBe(0);
        const price = await getInt(s.bc, s.registrar, 'permanentPrice');
        const perm = await alice.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: makePermanentBody(sh) });
        expect(exitOf(perm, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'isPermanent', [{ type: 'int', value: sh } as any])).toBe(-1n);
    });
});
