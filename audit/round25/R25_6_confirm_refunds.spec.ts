// R25-6 — regression pin: `ConfirmNftCollection` refuses, it does not confiscate.
//
// R24-4 made this handler permissionless (only the staged address is ACCEPTED,
// but anyone may send it, and the wrappers document driving the handshake by
// hand). R24-6b re-applied the six-round "every permissionless paid handler
// refunds" sweep to `CancelAuction` and missed this sibling, added in the same
// round. Both surviving `assert`s confiscated the whole message value against a
// bounce-stripping wallet — measured before the fix at 0.9998 of 1 GRAM kept, on
// both 481 (nothing staged) and 411 (wrong sender).
//
// This file pins all three properties the fix has to hold at once:
//   1. both arms answer with a RejectedRefund carrying the right reason code;
//   2. the sender gets its money back (the confiscation is gone);
//   3. NOTHING IS WRITTEN on either arm — `refundAndStop`'s stated precondition.
//      `pendingNftCollection` and `nftCollection` are read back after each
//      refusal and the handshake still completes afterwards, which is the
//      property that makes an early return safe here.
import { describe, it, expect } from 'vitest';
import { toNano, beginCell, Address } from '@ton/core';
import { rig, refusalFrom, valueTo, balanceOf } from './_a';
import { setNftCollectionBody, confirmNftCollectionBody } from '../../wrappers/EmojiRegistrarV4';

async function pendingCollection(bc: any, reg: Address): Promise<Address | null> {
    const s = (await bc.runGetMethod(reg, 'pendingNftCollection', [])).stackReader;
    return s.readAddressOpt();
}
async function liveCollection(bc: any, reg: Address): Promise<Address | null> {
    const s = (await bc.runGetMethod(reg, 'nftCollection', [])).stackReader;
    return s.readAddressOpt();
}

describe('R25-6 — ConfirmNftCollection refunds rather than confiscates', () => {

    it('nothing staged: 481, refunded, nothing written', async () => {
        const r = await rig({ deployValue: '5' });
        const bot = await r.bc.treasury('bot', { balance: toNano('100') });
        const before = await balanceOf(r.bc, r.reg);

        // non-bounceable: the wallet model every real wallet uses, and the one
        // that made the old `throw` a total loss for the sender.
        const res = await bot.send({ to: r.reg, value: toNano('1'), bounce: false,
                                     body: confirmNftCollectionBody(7n) });

        expect(refusalFrom(res, r.reg)).toBe(481);              // ERR_NO_PENDING_COLLECTION
        const back = valueTo(res, bot.address);
        console.log(`R25-6 nothing staged: reason 481, returned ${back} of 1000000000`);
        expect(back).toBeGreaterThan(toNano('0.99'));           // was 0 before the fix
        // the registrar kept only its own fees, not the payment
        expect(await balanceOf(r.bc, r.reg) - before).toBeLessThan(toNano('0.01'));
        // nothing written
        expect(await pendingCollection(r.bc, r.reg)).toBeNull();
        expect(await liveCollection(r.bc, r.reg)).toBeNull();
    });

    it('wrong sender: 411, refunded, the staged pointer survives and still promotes', async () => {
        const r = await rig({ deployValue: '5' });
        const collection = await r.bc.treasury('collection', { balance: toNano('100') });
        const stranger = await r.bc.treasury('stranger', { balance: toNano('100') });

        await r.admin.send({ to: r.reg, value: toNano('0.1'),
                             body: setNftCollectionBody(collection.address) });
        const staged = await pendingCollection(r.bc, r.reg);
        expect(staged!.equals(collection.address)).toBe(true);

        const before = await balanceOf(r.bc, r.reg);
        const res = await stranger.send({ to: r.reg, value: toNano('1'), bounce: false,
                                          body: confirmNftCollectionBody(9n) });

        expect(refusalFrom(res, r.reg)).toBe(411);              // ERR_NOT_COLLECTION
        const back = valueTo(res, stranger.address);
        console.log(`R25-6 wrong sender: reason 411, returned ${back} of 1000000000`);
        expect(back).toBeGreaterThan(toNano('0.99'));
        expect(await balanceOf(r.bc, r.reg) - before).toBeLessThan(toNano('0.01'));

        // NOTHING WRITTEN — the whole reason `refundAndStop` is legal here.
        expect((await pendingCollection(r.bc, r.reg))!.equals(collection.address)).toBe(true);
        expect(await liveCollection(r.bc, r.reg)).toBeNull();

        // ... and the real handshake still lands afterwards, unaffected.
        await collection.send({ to: r.reg, value: toNano('0.1'),
                                body: confirmNftCollectionBody(9n) });
        expect((await liveCollection(r.bc, r.reg))!.equals(collection.address)).toBe(true);
        expect(await pendingCollection(r.bc, r.reg)).toBeNull();
    });

    // ------------------------------------------------------------------
    // R25-6b — THE PING-PONG R25-6 INTRODUCED, AND ITS CLOSE, BOTH MEASURED.
    //
    // The collection is the one sender that reaches these arms as a CONTRACT
    // (`AnnounceMinter` relays from the collection's own address), and it has an
    // unknown-op refund arm of its own — so a refund here started the R17-36
    // RejectedRefund ping-pong. The registrar's `else` arm declined to refund the
    // collection to prevent exactly this, but its predicate was "is the sender the
    // live or staged pointer": on the 481 arm both are null by definition, and the
    // 411 arm only fires when that match has already failed. So NEITHER arm was
    // covered, and both looped.
    //
    // Measured on the build that shipped R25-6 without its close:
    //   481 arm (stage -> cancel -> announce) @0.05/0.2/0.5 -> 99 / 389 / 969 txs
    //   411 arm (decoy staged, real collection announces) @0.2 -> 388 txs
    // both terminating at exit -14 with the operator's whole value consumed.
    //
    // R25-6b makes an incoming `RejectedRefund` itself the peer-loop predicate.
    // These two tests pin the closed behaviour on BOTH arms.
    //
    // ------------------------------------------------------------------
    // R31-2 MOVED WHERE THE VALUE COMES TO REST. READ THIS BEFORE RE-PINNING.
    // ------------------------------------------------------------------
    // R25-6b closed the loop on ONE side only — the registrar declined to answer
    // an incoming 0x7e3a11c5, the collection still answered one. So the exchange
    // ran wallet -> collection -> registrar -> collection -> registrar and STOPPED
    // AT THE REGISTRAR, which is why the two tests below were written asserting
    // `regDelta > 0.19` with the note "it lands in the registrar's free balance,
    // where WithdrawFees can recover it".
    //
    // R31-2 gave the collection (and the item, and the resolver) the same rule.
    // The exchange is now wallet -> collection -> registrar -> collection and
    // STOPS AT THE COLLECTION. Measured on 5906AEC77F285718:
    //     481 arm  4 txs, registrar +0, collection +199,054,330
    //     411 arm  4 txs, registrar +0, collection +199,047,263
    // (pre-R31, both arms: ~5-6 txs, registrar +~199,000,000, collection +0.)
    //
    // THE LOOP IS STILL CLOSED — that is the property R25-6b exists for and it is
    // asserted below. But the R25-6b comment's *second* claim, that the stranded
    // value is recoverable, is NO LONGER TRUE on this path: the collection has no
    // withdraw op, no RAWRESERVE and no setCode (its own source says so at
    // emoji_nft_collection.tolk:912, "a one-way value sink ... what it absorbs is
    // burned rather than merely misplaced"), so ~0.199 GRAM per mis-sequenced
    // AnnounceMinter is now stranded there for good.
    //
    // Scope, so this is not over-read: `AnnounceMinter` is admin-only
    // (emoji_nft_collection.tolk:1169), the loss is bounded by the value the
    // operator attaches to one message, and it only happens on a mis-sequenced
    // launch step (announce with nothing staged, or with a superseded pointer).
    // It is a fair trade for what R31-2 bought — an ordinary TEP-62 transfer
    // naming a peer as `response_destination` used to burn an ITEM's whole
    // above-reserve balance over 123-6,179 transactions — but it IS a
    // regression against R25-6b's stated recoverability property and it is
    // pinned as such here rather than quietly re-baselined.
    // ------------------------------------------------------------------
    it('R25-6b 481 arm: the collection relay does not ping-pong (R31-2: the value now rests in the COLLECTION)', async () => {
        const { deployStack, GRAM } = await import('../../tests/_fixture');
        const { setNftCollectionBody, cancelNftCollectionBody } = await import('../../wrappers/EmojiRegistrarV4');
        const { announceMinterBody } = await import('../../wrappers/EmojiNft');

        const s = await deployStack({ fund: '200' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: cancelNftCollectionBody() });

        const regBefore = (await s.bc.getContract(s.registrar)).balance;
        const colBefore = (await s.bc.getContract(s.collection)).balance;
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const regDelta = (await s.bc.getContract(s.registrar)).balance - regBefore;
        const colDelta = (await s.bc.getContract(s.collection)).balance - colBefore;
        console.log(`R25-6b 481 arm: announce-after-cancel @0.2 GRAM -> ${r.transactions.length} txs, `
            + `registrar ${regDelta}, collection ${colDelta}  (pre-R25-6b 389 txs; `
            + `pre-R31-2 ~5 txs with registrar +~0.199 and collection +0)`);

        // ONE exchange, not an exchange per nanoton: wallet -> collection ->
        // registrar -> collection and stop.
        expect(r.transactions.length).toBeLessThanOrEqual(6);
        // THE VALUE IS NOT BURNED IN GAS — it comes to rest whole in one of the
        // two contracts. R31-2 moved WHICH one: it used to stop at the registrar
        // (recoverable with WithdrawFees), it now stops at the collection (NOT
        // recoverable — see the block above). Assert conservation, and assert
        // where it landed, so a future move of this boundary is loud.
        expect(regDelta + colDelta, 'the operator loses fees only, not the payment')
            .toBeGreaterThan(GRAM('0.19'));
        expect(colDelta, 'R31-2: the collection is the terminus now').toBeGreaterThan(GRAM('0.19'));
        expect(regDelta, 'and the registrar keeps nothing').toBe(0n);
        // the staged state is still clean, so the real retry still works
        expect(await pendingCollection(s.bc, s.registrar)).toBeNull();
        expect(await liveCollection(s.bc, s.registrar)).toBeNull();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect((await liveCollection(s.bc, s.registrar))!.equals(s.collection)).toBe(true);
    }, 300_000);

    it('R25-6b 411 arm: a superseded pointer does not ping-pong either', async () => {
        const { deployStack, GRAM } = await import('../../tests/_fixture');
        const { setNftCollectionBody } = await import('../../wrappers/EmojiRegistrarV4');
        const { announceMinterBody } = await import('../../wrappers/EmojiNft');

        const s = await deployStack({ fund: '200' });
        const decoy = await s.bc.treasury('r256bdecoy');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(decoy.address) });

        const regBefore = (await s.bc.getContract(s.registrar)).balance;
        const colBefore = (await s.bc.getContract(s.collection)).balance;
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const regDelta = (await s.bc.getContract(s.registrar)).balance - regBefore;
        const colDelta = (await s.bc.getContract(s.collection)).balance - colBefore;
        console.log(`R25-6b 411 arm: superseded-pointer announce @0.2 GRAM -> ${r.transactions.length} txs, `
            + `registrar ${regDelta}, collection ${colDelta}  (pre-R25-6b 388 txs; `
            + `pre-R31-2 registrar +~0.199 and collection +0)`);

        expect(r.transactions.length).toBeLessThanOrEqual(6);
        // same terminus change as the 481 arm — see the note above it.
        expect(regDelta + colDelta).toBeGreaterThan(GRAM('0.19'));
        expect(colDelta, 'R31-2: the collection is the terminus now').toBeGreaterThan(GRAM('0.19'));
        expect(regDelta).toBe(0n);
        // the staged decoy is untouched — nothing is written on the 411 arm
        expect((await pendingCollection(s.bc, s.registrar))!.equals(decoy.address)).toBe(true);
        expect(await liveCollection(s.bc, s.registrar)).toBeNull();
    }, 300_000);

    // The priced regression, kept honest: R13X-6's "a stranger's wrong opcode is
    // refunded in full" now has exactly one exception out of 2^32, and it is the
    // opcode that MEANS "I am refusing your money".
    it('R25-6b residual: a bare RejectedRefund from a stranger is kept, not answered', async () => {
        const r = await rig({ deployValue: '5' });
        const stranger = await r.bc.treasury('rrstranger', { balance: toNano('100') });
        const regBefore = await balanceOf(r.bc, r.reg);
        const res = await stranger.send({ to: r.reg, value: toNano('1'), bounce: false,
            body: beginCell().storeUint(0x7e3a11c5, 32).storeUint(0, 64).storeUint(499, 32).endCell() });
        const regDelta = await balanceOf(r.bc, r.reg) - regBefore;
        console.log(`R25-6b residual: stranger RejectedRefund @1 GRAM -> ${res.transactions.length} txs, `
            + `registrar ${regDelta} (was: refunded, 3 txs)`);
        expect(res.transactions.length).toBe(2);            // no answer is emitted
        expect(regDelta).toBeGreaterThan(toNano('0.99'));   // the value is kept
        // ...and EVERY other unknown opcode is still refunded in full (R13X-6).
        const before2 = await balanceOf(r.bc, r.reg);
        const res2 = await stranger.send({ to: r.reg, value: toNano('1'), bounce: false,
            body: beginCell().storeUint(0x7e3a11c6, 32).storeUint(0, 64).endCell() });
        expect(await balanceOf(r.bc, r.reg) - before2).toBeLessThan(toNano('0.01'));
        expect(valueTo(res2, stranger.address)).toBeGreaterThan(toNano('0.99'));
        // ...and op 0 is still a plain top-up.
        const before3 = await balanceOf(r.bc, r.reg);
        await stranger.send({ to: r.reg, value: toNano('1'), bounce: false,
            body: beginCell().storeUint(0, 32).storeStringTail('gm').endCell() });
        expect(await balanceOf(r.bc, r.reg) - before3).toBeGreaterThan(toNano('0.99'));
    }, 300_000);

    it('the R17-7 body-shape arm still refunds (unchanged, pinned alongside)', async () => {
        const r = await rig({ deployValue: '5' });
        const bot = await r.bc.treasury('bot2', { balance: toNano('100') });
        const res = await bot.send({ to: r.reg, value: toNano('1'), bounce: false,
            body: beginCell().storeUint(0x2a, 32).endCell() });   // op only, no queryId
        expect(refusalFrom(res, r.reg)).toBe(468);                // ERR_BAD_BODY
        expect(valueTo(res, bot.address)).toBeGreaterThan(toNano('0.99'));
    });
});
