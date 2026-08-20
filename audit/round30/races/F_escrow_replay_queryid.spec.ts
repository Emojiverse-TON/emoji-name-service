// R30/F — MARKETPLACE ESCROW, NO-EXIT STATES, REPLAY/IDEMPOTENCY, AND query_id.
//
// A marketplace sale is TWO independent flows against the item:
//
//   leg 1  seller -> item   AskTransfer(newOwner = sale contract)
//   leg 2  sale   -> item   AskTransfer(newOwner = buyer)      [or back to the seller on cancel]
//
// Between them the item is owned by a contract whose ONLY exit is leg 2. Every
// condition on which `AskTransfer` throws is therefore a potential trap door,
// and this file walks all of them:
//
//   405 owner == null            unreachable once escrowed
//   401 sender != owner          the escrow is the owner, so only it can move it
//   403 isReserved               write-once ON at first init; cannot be set mid-life
//   423 syncNonce == 0           only an ADMIN mint over a lapsed item can produce it
//   410 !isWithinGrace           <- the one a CLOCK can produce with nobody acting
//   333 non-basechain newOwner   caller's choice
//   412 under-funded             caller's choice, retryable
//   708 empty forward_payload    caller's choice, retryable
//
// Plus: replaying every op that carries a nonce/queryId/timestamp/attestation,
// and the query_id contract (echoed everywhere, load-bearing nowhere).
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address } from '@ton/core';
import {
    rig, register, ownership, OP, log, g, verdictOf, txsTo, lastTo, GRAM, GRACE, YEAR,
    transferBody, itemSetRecordBody, resyncOwnerBody, renewV2Body, pushTermBody,
    adoptItemBody, CATEGORY_WALLET, walletRecordCell, getInt, getStack, balOf,
    rejectionReason, totalReceived, outs, Rig, regNameHash, commitBody, commitmentHash,
    revealFor, registerOps, uriSuffixCell,
} from './_race';
import { sweepCommitmentBody, settleAuctionBody } from '../../../wrappers/EmojiRegistrarV4';

const NAME = '🚀🌙';
// R29 CORRECTION: was GRAM('1'), from getgems' DEPRECATED nft-fixprice-sale-v3.
// v3r3/v4r1 use min_gas_amount 0.1 and the buy leg delivers 0.098933 to our item
// (R29/GG-1, measured against hash-verified production bytecode). This file is
// about escrow/replay rather than funding, but a leg 10x too large hides funding
// failures inside a race test, so it now uses the real one.
const GG_LEG = 98933n * 1000n;  // getgems v3r3 buy leg, as delivered to the item

/** GetGems' purchase-leg body, byte for byte (identical in v3, v3r3 and v4r1). */
const ggBuy = (buyer: Address, q = 0n) => beginCell()
    .storeUint(OP.transfer, 32).storeUint(q, 64)
    .storeAddress(buyer).storeAddress(buyer)
    .storeBit(false).storeCoins(30000000n).storeBit(false).endCell();

describe('R30/F escrow, replay, query_id', () => {
    // -----------------------------------------------------------------------
    it('F1 the escrow trap: item listed, name lapses, leg 2 throws — and what can rescue it',
       async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        // leg 1: list
        await r.alice.send({ to: item, value: GG_LEG,
            body: transferBody({ queryId: 1n, newOwner: r.sale.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        let o = await ownership(r, nameHash, item);
        log(`listed: item=${o.itemOwner?.toString().slice(-6)} sale=${r.sale.address.toString().slice(-6)} agree=${o.agree}`);
        expect(o.itemOwner!.equals(r.sale.address)).toBe(true);

        const expiresAt = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));

        // --- (a) INSIDE grace: the item is STILL transferable. `isWithinGrace()` is
        //     `now < expiresAt + GRACE`, so the 90-day grace is a full release
        //     window for an escrow, not a trap. Measured, not assumed.
        {
            const snap = r.bc.snapshot();
            r.bc.now = expiresAt + GRACE - 1;                 // last second of grace
            let leg2 = await r.sale.send({ to: item, value: GG_LEG, body: ggBuy(r.bob.address, 2n) });
            o = await ownership(r, nameHash, item);
            log(`  last second of grace, leg 2: exit=` +
                `${verdictOf(lastTo(leg2.transactions, item)).exit} owner=` +
                `${o.itemOwner?.toString().slice(-6)} agree=${o.agree}`);
            expect(verdictOf(lastTo(leg2.transactions, item)).exit).toBe(0);
            expect(o.itemOwner!.equals(r.bob.address)).toBe(true);
            await r.bc.loadFrom(snap);
        }

        // --- (a2) and a STRANGER can renew inside grace, re-opening the window
        {
            const snap = r.bc.snapshot();
            r.bc.now = expiresAt + GRACE - 1;
            const cost = await getInt(r.bc, r.registrar, 'priceRenew', [2n, 1n]);
            await r.carol.send({ to: r.registrar, value: cost + GRAM('0.5'),
                body: renewV2Body({ queryId: 3n, nameHash, numYears: 1 }) });
            r.bc.now = expiresAt + GRACE + 86400;             // a day PAST the old boundary
            const leg2 = await r.sale.send({ to: item, value: GG_LEG, body: ggBuy(r.bob.address, 4n) });
            o = await ownership(r, nameHash, item);
            log(`  a stranger renewed at grace-1, leg 2 a day later: exit=` +
                `${verdictOf(lastTo(leg2.transactions, item)).exit} owner=` +
                `${o.itemOwner?.toString().slice(-6)} agree=${o.agree}`);
            expect(o.itemOwner!.equals(r.bob.address)).toBe(true);
            expect(o.agree).toBe(true);
            await r.bc.loadFrom(snap);
        }

        // --- (b) PAST grace: leg 2 throws and NOTHING can restore the escrow's title
        {
            r.bc.now = expiresAt + GRACE + 1;
            const leg2 = await r.sale.send({ to: item, value: GG_LEG, body: ggBuy(r.bob.address, 5n) });
            log(`  past grace, leg 2: exit=${verdictOf(lastTo(leg2.transactions, item)).exit}`);
            expect(verdictOf(lastTo(leg2.transactions, item)).exit).toBe(410);
            const cost = await getInt(r.bc, r.registrar, 'priceRenew', [2n, 1n]);
            const rn = await r.carol.send({ to: r.registrar, value: cost + GRAM('0.5'),
                body: renewV2Body({ queryId: 6n, nameHash, numYears: 1 }) });
            log(`  renewal past grace: code=${rejectionReason(rn as any, r.carol.address)} (408 expected)`);
            expect(rejectionReason(rn as any, r.carol.address)).toBe(408);
            const pt = await r.carol.send({ to: r.registrar, value: GRAM('0.2'),
                body: pushTermBody(nameHash, 7n) });
            log(`  PushTerm past grace: item exit=${verdictOf(lastTo(pt.transactions, item)).exit} ` +
                `(414: extend-only refuses a term that did not move)`);
            const ad = await r.carol.send({ to: r.registrar, value: GRAM('0.7'),
                body: adoptItemBody(nameHash, 8n) });
            log(`  AdoptItem past grace: item exit=${verdictOf(lastTo(ad.transactions, item)).exit} ` +
                `(421: in sync, nothing to reconcile)`);
            // the ONLY exit is a fresh registration, which takes the item AWAY
            const salt = 0xf00dn;
            await r.bob.send({ to: r.registrar, value: GRAM('0.15'),
                body: commitBody(commitmentHash(nameHash, salt, r.bob.address)) });
            r.bc.now! += 120;
            const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
            const ops = await registerOps(r.bc, r.registrar, NAME);
            const rv = revealFor(r, { name: NAME, units: 2, salt,
                                      owner: r.bob.address, payer: r.bob.address });
            await r.bob.send({ to: r.registrar, value: price + ops, body: rv.body });
            o = await ownership(r, nameHash, item);
            log(`  after re-registration: item=${o.itemOwner?.toString().slice(-6)} ` +
                `(bob=${r.bob.address.toString().slice(-6)}) nonce ${o.itemNonce}/${o.regNonce} agree=${o.agree}`);
            expect(o.itemOwner!.equals(r.bob.address)).toBe(true);
            expect(o.agree).toBe(true);
        }
    });

    // -----------------------------------------------------------------------
    it('F2 transfer to a SYSTEM contract or to the item itself: reachable dead ends', async () => {
        const r = await rig();
        const names = ['🚀🌙', '🌙🚀', '🔥🚀'];
        let k = 0;
        for (const [label, target] of [
            ['the collection', 'collection'], ['the registrar', 'registrar'],
            ['the ITEM ITSELF', 'self'],
        ] as [string, string][]) {
            const nm = names[k++];
            const { nameHash, item } = await register(r, { name: nm, units: 2, salt: BigInt(k) });
            const to = target === 'collection' ? r.collection
                     : target === 'registrar' ? r.registrar : item;
            const res = await r.alice.send({ to: item, value: GRAM('0.3'),
                body: transferBody({ queryId: 1n, newOwner: to,
                                     responseDestination: r.alice.address, forwardTonAmount: 1n }) });
            const exit = verdictOf(txsTo(res.transactions, item)[0]).exit;
            const nTx = res.transactions.length;
            const o = await ownership(r, nameHash, item);
            log(`  transfer to ${label.padEnd(18)}: exit=${exit} txs=${nTx} itemOwner=` +
                `${o.itemOwner?.toString().slice(-6)} regOwner=${o.regOwner?.toString().slice(-6)} ` +
                `agree=${o.agree}`);
            // No guard exists (TEP-62's reference item has none either) — record it.
            expect(exit).toBe(0);
            expect(o.itemOwner!.equals(to)).toBe(true);
            // and nothing at the destination can ever move it again
            const back = await r.admin.send({ to: item, value: GRAM('0.3'),
                body: transferBody({ queryId: 2n, newOwner: r.alice.address,
                                     responseDestination: r.admin.address, forwardTonAmount: 1n }) });
            log(`    admin attempt to reclaim: exit=${verdictOf(txsTo(back.transactions, item)[0]).exit} ` +
                `(401 — the item obeys its owner and nobody else)`);
            expect(verdictOf(txsTo(back.transactions, item)[0]).exit).toBe(401);
            r.bc.now! += 1;
        }
    });

    // -----------------------------------------------------------------------
    it('F3 replay every op that carries a nonce, query id, timestamp or attestation', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        // --- Commit, replayed verbatim
        const salt2 = 0xbeefn;
        const h2 = regNameHash('🌙🚀');
        const c1 = await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h2, salt2, r.alice.address)) });
        const c2 = await r.alice.send({ to: r.registrar, value: GRAM('0.15'), bounce: false,
            body: commitBody(commitmentHash(h2, salt2, r.alice.address)) });
        const c2code = rejectionReason(c2 as any, r.alice.address);
        const c2back = totalReceived(c2 as any, r.alice.address);
        log(`Commit replay: code=${c2code} returned=${g(c2back)} of 0.15 [NON-bounceable]`);
        expect(c2code).toBe(417);
        expect(c2back).toBeGreaterThan(GRAM('0.14'));
        const b = await getStack(r.bc, r.registrar, 'stateBudget');
        b.readNumber(); b.readNumber(); b.readNumber(); b.readNumber();
        const liveCommits = b.readNumber();
        log(`  liveCommitments after the duplicate = ${liveCommits} (must be 1, not 2)`);
        expect(liveCommits).toBe(1);

        // --- Reveal, replayed verbatim (same attestation, same salt)
        r.bc.now! += 120;
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, '🌙🚀');
        const rv = revealFor(r, { name: '🌙🚀', units: 2, salt: salt2,
                                  owner: r.alice.address, payer: r.alice.address });
        await r.alice.send({ to: r.registrar, value: price + ops, body: rv.body });
        const rep = await r.alice.send({ to: r.registrar, value: price + ops, bounce: false,
                                         body: rv.body });
        log(`Reveal replay (identical bytes): code=${rejectionReason(rep as any, r.alice.address)} ` +
            `returned=${g(totalReceived(rep as any, r.alice.address))} of ${g(price + ops)}`);
        expect(rejectionReason(rep as any, r.alice.address)).toBe(413);   // ERR_NO_COMMITMENT
        expect(totalReceived(rep as any, r.alice.address)).toBeGreaterThan(price);

        // --- Reveal replay AFTER an intervening state change (fresh commitment,
        //     same signature, name now taken)
        await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h2, 0xcafen, r.alice.address)) });
        r.bc.now! += 120;
        const rv2 = revealFor(r, { name: '🌙🚀', units: 2, salt: 0xcafen,
                                   owner: r.mallory.address, payer: r.alice.address });
        const rep2 = await r.alice.send({ to: r.registrar, value: price + ops, bounce: false,
                                          body: rv2.body });
        log(`Reveal, fresh commitment + reused signature, name taken: ` +
            `code=${rejectionReason(rep2 as any, r.alice.address)} (405 ERR_NAME_TAKEN)`);
        expect(rejectionReason(rep2 as any, r.alice.address)).toBe(405);

        // --- PushTerm, replayed
        const p1 = await r.carol.send({ to: r.registrar, value: GRAM('0.2'),
            body: pushTermBody(nameHash, 1n) });
        const p2 = await r.carol.send({ to: r.registrar, value: GRAM('0.2'),
            body: pushTermBody(nameHash, 1n) });
        log(`PushTerm x2: item exits ${verdictOf(lastTo(p1.transactions, item)).exit} / ` +
            `${verdictOf(lastTo(p2.transactions, item)).exit} (extend-only: equal term is accepted)`);

        // --- ResyncOwner, replayed
        const before = await ownership(r, nameHash, item);
        await r.carol.send({ to: item, value: GRAM('0.2'), body: resyncOwnerBody(1n) });
        await r.carol.send({ to: item, value: GRAM('0.2'), body: resyncOwnerBody(1n) });
        const after = await ownership(r, nameHash, item);
        log(`ResyncOwner x2: owner ${before.regOwner?.toString().slice(-6)} -> ` +
            `${after.regOwner?.toString().slice(-6)} nonce ${before.regNonce} -> ${after.regNonce}`);
        expect(after.regOwner!.equals(before.regOwner!)).toBe(true);
        expect(after.regNonce).toBe(before.regNonce);

        // --- AdoptItem, replayed on an in-sync item
        const a1 = await r.carol.send({ to: r.registrar, value: GRAM('0.7'),
            body: adoptItemBody(nameHash, 1n) });
        log(`AdoptItem on an in-sync item: item exit=` +
            `${verdictOf(lastTo(a1.transactions, item)).exit} (421)`);
        expect(verdictOf(lastTo(a1.transactions, item)).exit).toBe(421);

        // --- SettleAuction on a nonexistent lot (the racing-settler loser)
        const s1 = await r.carol.send({ to: r.registrar, value: GRAM('0.2'), bounce: false,
            body: settleAuctionBody(nameHash, 1n) });
        log(`SettleAuction with no lot: code=${rejectionReason(s1 as any, r.carol.address)} ` +
            `returned=${g(totalReceived(s1 as any, r.carol.address))} of 0.2`);
        expect(totalReceived(s1 as any, r.carol.address)).toBeGreaterThan(GRAM('0.19'));

        // --- SetRecord, replayed verbatim
        const rec = itemSetRecordBody({ queryId: 5n, category: CATEGORY_WALLET,
                                        record: walletRecordCell(r.alice.address) });
        await r.alice.send({ to: item, value: GRAM('0.05'), body: rec });
        await r.alice.send({ to: item, value: GRAM('0.05'), body: rec });
        const rc = (await getStack(r.bc, item, 'get_records')).readNumber();
        log(`SetRecord x2 (identical): recordCount=${rc} (must be 1)`);
        expect(rc).toBe(1);
    });

    // -----------------------------------------------------------------------
    it('F4 query_id: echoed in every response, load-bearing in none', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        const Q = 0xdeadbeefcafe1234n;

        const res = await r.alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: Q, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: GRAM('0.01') }) });
        const seen: Record<string, bigint | null> = {};
        for (const m of outs(res.transactions)) {
            const s = m.body.beginParse();
            if (s.remainingBits < 96) { seen[`0x${m.op.toString(16)}`] = null; continue; }
            s.loadUint(32);
            seen[`0x${m.op.toString(16)}`] = s.loadUintBig(64);
        }
        log(`queryId ${Q} echoed by: ${JSON.stringify(Object.fromEntries(
            Object.entries(seen).map(([k, v]) => [k, v === null ? 'no-queryId' : '0x' + v.toString(16)])))}`);
        for (const [op, q] of Object.entries(seen)) {
            if (q === null) continue;
            expect(q, `${op} must echo the request query_id`).toBe(Q);
        }

        // Two flows sharing query_id 0 (the wallet default) must not collide.
        const { nameHash: h2, item: i2 } = await register(r, { name: '🌙🚀', units: 2, salt: 0x11n });
        const { nameHash: h3, item: i3 } = await register(r, { name: '🔥🚀', units: 2,
                                                               salt: 0x12n, buyer: r.bob });
        await r.st.pushInternal({ from: r.alice.address, to: i2, value: GRAM('0.3'),
            body: transferBody({ queryId: 0n, newOwner: r.carol.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.pushInternal({ from: r.bob.address, to: i3, value: GRAM('0.3'),
            body: transferBody({ queryId: 0n, newOwner: r.mallory.address,
                                 responseDestination: r.bob.address, forwardTonAmount: 1n }) });
        // interleave hard
        let n = 0;
        for (;;) { const t = await r.st.step(); if (!t) break; n++;
                   if (r.st.queue.length > 1) r.st.reorder(0, r.st.queue.length - 1); }
        const o2 = await ownership(r, h2, i2), o3 = await ownership(r, h3, i3);
        log(`two queryId-0 sales interleaved over ${n} txs: ` +
            `A -> ${o2.itemOwner?.toString().slice(-6)} (agree=${o2.agree}), ` +
            `B -> ${o3.itemOwner?.toString().slice(-6)} (agree=${o3.agree})`);
        expect(o2.itemOwner!.equals(r.carol.address)).toBe(true);
        expect(o3.itemOwner!.equals(r.mallory.address)).toBe(true);
        expect(o2.agree && o3.agree).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('F5 the escrow is not exposed to a records-write or a resync from the seller', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        await r.alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ queryId: 1n, category: CATEGORY_WALLET,
                                      record: walletRecordCell(r.alice.address) }) });
        // list
        await r.alice.send({ to: item, value: GG_LEG,
            body: transferBody({ queryId: 2n, newOwner: r.sale.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        expect((await getStack(r.bc, item, 'get_records')).readNumber()).toBe(0);

        // the seller tries to write a record on the escrowed item
        const w = await r.alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ queryId: 3n, category: CATEGORY_WALLET,
                                      record: walletRecordCell(r.mallory.address) }) });
        log(`seller SetRecord while escrowed: exit=${verdictOf(lastTo(w.transactions, item)).exit} (401)`);
        expect(verdictOf(lastTo(w.transactions, item)).exit).toBe(401);

        // and a permissionless ResyncOwner cannot roll the registry back to the seller
        await r.mallory.send({ to: item, value: GRAM('0.2'), body: resyncOwnerBody(4n) });
        const o = await ownership(r, nameHash, item);
        log(`after a stranger's ResyncOwner: item=${o.itemOwner?.toString().slice(-6)} ` +
            `reg=${o.regOwner?.toString().slice(-6)} agree=${o.agree}`);
        expect(o.itemOwner!.equals(r.sale.address)).toBe(true);
        expect(o.agree).toBe(true);
    });
});
