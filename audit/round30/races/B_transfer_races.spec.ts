// R30/B — TRANSFER, THE FLOW WITH THE WIDEST MULTI-TRANSACTION WINDOW.
//
// THE SEQUENCE, from source:
//
//   tx1  owner  -> item        AskTransfer 0x5fcc3d14   (item commits owner HERE)
//   tx2  item   -> collection  SyncOwner   0x4d92bb13   bounceable, Only256Bits, +16
//   tx3  coll   -> registrar   OwnerSynced 0x5ea3cc24   bounceable, Only256Bits, CARRY_ALL
//   tx3' registrar -> resolvers SyncNameOwner            NoBounce, IGNORE_ERRORS
//   tx2' item   -> newOwner    OwnershipAssigned         NoBounce  (only if fwd > 0)
//   tx2'' item  -> respDest    Excesses                  NoBounce, IGNORE_ERRORS
//
// So the registry lags the NFT by TWO transactions on every single sale, and
// the contract's own design accepts that: all three bounce handlers are
// deliberate no-ops and the documented heal is the permissionless ResyncOwner.
// This file attacks that window from every side.
import { describe, it, expect } from 'vitest';
import { beginCell, toNano, Address } from '@ton/core';
import {
    rig, register, ownership, OP, log, g, verdictOf, txsTo, lastTo, GRAM, GRACE, YEAR,
    transferBody, itemSetRecordBody, resyncOwnerBody, renewV2Body, pushTermBody,
    CATEGORY_WALLET, walletRecordCell, getInt, getStack, outs, balOf, rejectionReason,
    Rig,
} from './_race';

const NAME = '🚀🌙';

/** The item's own view, straight off storage. */
async function itemView(r: Rig, item: Address) {
    const nd = await getStack(r.bc, item, 'get_name_data');
    const index = nd.readBigNumber();
    const owner = nd.readAddressOpt();
    const expiresAt = nd.readNumber();
    const emojiCount = nd.readNumber();
    const isReserved = nd.readBoolean();
    const t = await getStack(r.bc, item, 'get_tier');
    t.readNumber();
    const nonce = t.readNumber();
    const rec = await getStack(r.bc, item, 'get_records');
    const count = rec.readNumber();
    return { index, owner, expiresAt, emojiCount, isReserved, nonce, recordCount: count };
}

describe('R30/B transfer races', () => {
    // -----------------------------------------------------------------------
    it('B1 double-tap: two AskTransfers from the same owner, both in flight', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        // Both pushed BEFORE either runs — the "user clicked send twice" shape.
        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 2n, newOwner: r.carol.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        const txs = await r.st.drain();

        const atItem = txsTo(txs, item);
        log(`item txs: ${atItem.map(t => verdictOf(t).exit).join(', ')}`);
        expect(verdictOf(atItem[0]).exit).toBe(0);
        expect(verdictOf(atItem[1]).exit).toBe(401);        // ERR_NOT_OWNER

        const o = await ownership(r, nameHash, item);
        log(`item=${o.itemOwner?.toString().slice(-6)} reg=${o.regOwner?.toString().slice(-6)} agree=${o.agree}`);
        expect(o.itemOwner!.equals(r.bob.address)).toBe(true);
        expect(o.agree).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('B2 second transfer lands INSIDE the first flow, before SyncOwner reaches the registrar',
       async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.step();                                  // tx1: item commits owner=bob
        log('after tx1, pending: ' + JSON.stringify(r.st.describe()));

        // Bob now sells on, while SyncOwner#1 is still queued.
        await r.st.pushInternal({ from: r.bob.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 2n, newOwner: r.carol.address,
                                 responseDestination: r.bob.address, forwardTonAmount: 1n }) });
        const txs = await r.st.drain();

        const o = await ownership(r, nameHash, item);
        log(`item=${o.itemOwner?.toString().slice(-6)} reg=${o.regOwner?.toString().slice(-6)} agree=${o.agree}`);
        expect(o.itemOwner!.equals(r.carol.address)).toBe(true);
        expect(o.regOwner!.equals(r.carol.address)).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('B3 200 CHAIN-LEGAL permutations of a two-sale flow all converge on the same owner',
       async () => {
        // `permuteLegal` keeps the relative order of every (src -> dst) pair and
        // interleaves the pairs at random — i.e. it generates exactly the set of
        // orderings TON is allowed to produce, and all of them.
        let seed = 0x2f6f2b79;
        const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
                             return ((seed >>> 0) % 100000) / 100000; };
        let worst = '';
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        const base = r.bc.snapshot();       // NB: this does NOT snapshot the queue
        for (let trial = 0; trial < 200; trial++) {
            await r.bc.loadFrom(base);
            r.st.queue.length = 0;
            await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
                body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                     responseDestination: r.alice.address, forwardTonAmount: 1n }) });
            await r.st.step();
            await r.st.pushInternal({ from: r.bob.address, to: item, value: GRAM('0.25'),
                body: transferBody({ queryId: 2n, newOwner: r.carol.address,
                                     responseDestination: r.bob.address, forwardTonAmount: 1n }) });
            let n = 0;
            for (;;) { r.st.permuteLegal(rand); const t = await r.st.step(); if (!t) break;
                       if (++n > 200) throw new Error('runaway'); }
            const o = await ownership(r, nameHash, item);
            if (!(o.itemOwner!.equals(r.carol.address) && o.regOwner!.equals(r.carol.address))) {
                worst = `trial ${trial}: item=${o.itemOwner?.toString().slice(-6)} ` +
                        `reg=${o.regOwner?.toString().slice(-6)}`;
                break;
            }
        }
        log(worst === '' ? '200/200 chain-legal permutations: item and registry both on Carol'
                         : `DIVERGENCE under a legal permutation -> ${worst}`);
        expect(worst).toBe('');
    });

    // -----------------------------------------------------------------------
    it('B3b ...but an UNRESTRICTED permutation rolls the registry BACK (out of model)',
       async () => {
        // The same flow with the queue rotated blindly at every step, which
        // reorders the two `OwnerSynced` messages ON THE SAME collection ->
        // registrar EDGE. Mainnet forbids that; it is run to show what the
        // relay's own contents do and do NOT protect against, because the
        // answer is "nothing": a transfer does not move `syncNonce`, so the two
        // relays are indistinguishable to the F-12 guard. See G7.
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.step();
        await r.st.pushInternal({ from: r.bob.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 2n, newOwner: r.carol.address,
                                 responseDestination: r.bob.address, forwardTonAmount: 1n }) });
        let n = 0;
        for (;;) {
            if (r.st.queue.length > 1) r.st.reorder(0, r.st.queue.length - 1);
            const t = await r.st.step(); if (!t) break; if (++n > 200) throw new Error('runaway');
        }
        const o = await ownership(r, nameHash, item);
        log(`OUT OF MODEL (same-edge reorder): item=${o.itemOwner?.toString().slice(-6)} ` +
            `reg=${o.regOwner?.toString().slice(-6)} agree=${o.agree}`);
        expect(o.itemOwner!.equals(r.carol.address)).toBe(true);
        expect(o.agree).toBe(false);                      // registry rolled back to Bob
        // and the documented, permissionless heal still closes it
        await r.mallory.send({ to: item, value: GRAM('0.2'), body: resyncOwnerBody(3n) });
        const h = await ownership(r, nameHash, item);
        log(`  ResyncOwner heals: reg=${h.regOwner?.toString().slice(-6)} agree=${h.agree}`);
        expect(h.agree).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('B4 SyncOwner never lands (relay dropped) -> registry lags; ResyncOwner heals', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.step();
        const i = r.st.findOp(OP.syncOwner);
        expect(i).toBeGreaterThanOrEqual(0);
        r.st.drop(i);                                        // the relay never arrives
        await r.st.drain();

        let o = await ownership(r, nameHash, item);
        log(`after dropped relay: item=${o.itemOwner?.toString().slice(-6)} ` +
            `reg=${o.regOwner?.toString().slice(-6)} agree=${o.agree}`);
        expect(o.itemOwner!.equals(r.bob.address)).toBe(true);
        expect(o.regOwner!.equals(r.alice.address)).toBe(true);      // registry lags

        // permissionless heal, paid by a stranger
        await r.carol.send({ to: item, value: GRAM('0.2'), body: resyncOwnerBody(9n) });
        o = await ownership(r, nameHash, item);
        log(`after ResyncOwner: agree=${o.agree}`);
        expect(o.agree).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('B5 duplicated SyncOwner / OwnerSynced is idempotent', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.step();
        const i = r.st.findOp(OP.syncOwner);
        r.st.duplicate(i);                                   // the relay lands TWICE
        const txs = await r.st.drain();

        const o = await ownership(r, nameHash, item);
        log(`dup relay: item=${o.itemOwner?.toString().slice(-6)} ` +
            `reg=${o.regOwner?.toString().slice(-6)} nonce ${o.itemNonce}/${o.regNonce}`);
        expect(o.agree).toBe(true);
        expect(o.itemNonce).toBe(o.regNonce);
    });

    // -----------------------------------------------------------------------
    it('B6 records-write racing a transfer, BOTH orders', async () => {
        for (const recordFirst of [true, false]) {
            const r = await rig();
            const { nameHash, item } = await register(r, { name: NAME, units: 2 });

            const rec = itemSetRecordBody({ queryId: 7n, category: CATEGORY_WALLET,
                                            record: walletRecordCell(r.alice.address) });
            const xfer = transferBody({ queryId: 8n, newOwner: r.bob.address,
                                        responseDestination: r.alice.address, forwardTonAmount: 1n });
            if (recordFirst) {
                await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.05'), body: rec });
                await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'), body: xfer });
            } else {
                await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'), body: xfer });
                await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.05'), body: rec });
            }
            const txs = await r.st.drain();
            const at = txsTo(txs, item);
            const v = await itemView(r, item);
            log(`recordFirst=${recordFirst}: exits=[${at.map(t => verdictOf(t).exit).join(',')}] ` +
                `owner=${v.owner?.toString().slice(-6)} recordCount=${v.recordCount}`);
            expect(v.owner!.equals(r.bob.address)).toBe(true);
            // Either order must leave the BUYER with a clean record set.
            expect(v.recordCount).toBe(0);
        }
    });

    // -----------------------------------------------------------------------
    it('B7 renewal racing a transfer, BOTH orders — term and owner both land', async () => {
        for (const renewFirst of [true, false]) {
            const r = await rig();
            const { nameHash, item } = await register(r, { name: NAME, units: 2 });
            const before = (await itemView(r, item)).expiresAt;

            const renewCost = await getInt(r.bc, r.registrar, 'priceRenew', [2n, 1n]);
            const renewMsg = renewV2Body({ queryId: 3n, nameHash, numYears: 1 });
            const xfer = transferBody({ queryId: 4n, newOwner: r.bob.address,
                                        responseDestination: r.alice.address, forwardTonAmount: 1n });
            if (renewFirst) {
                await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
                    value: renewCost + GRAM('0.5'), body: renewMsg });
                await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'), body: xfer });
            } else {
                await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'), body: xfer });
                await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
                    value: renewCost + GRAM('0.5'), body: renewMsg });
            }
            const txs = await r.st.drain();
            const v = await itemView(r, item);
            const o = await ownership(r, nameHash, item);
            log(`renewFirst=${renewFirst}: owner=${v.owner?.toString().slice(-6)} agree=${o.agree} ` +
                `itemExpiry=${v.expiresAt} regExpiry=${o.regExpiry} (was ${before})`);
            expect(v.owner!.equals(r.bob.address)).toBe(true);
            expect(o.agree).toBe(true);
            expect(v.expiresAt).toBe(o.regExpiry);           // both sides see the extension
            expect(v.expiresAt).toBeGreaterThan(before);
        }
    });

    // -----------------------------------------------------------------------
    it('B8 transfer racing a re-registration after grace (the F-12 stale-relay case)', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        // let the term and the grace elapse
        r.bc.now! += YEAR + GRACE + 10;

        // Alice tries to sell the lapsed item WHILE Bob re-registers it.
        const xfer = transferBody({ queryId: 5n, newOwner: r.mallory.address,
                                    responseDestination: r.alice.address, forwardTonAmount: 1n });
        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'), body: xfer });
        const txs = await r.st.drain();
        const at = lastTo(txs, item);
        log(`lapsed transfer exit=${verdictOf(at).exit}`);
        expect(verdictOf(at).exit).toBe(410);                // ERR_EXPIRED — no sale of a dead name
    });
});
