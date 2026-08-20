/**
 * R30/M6 — (1) IS THE REFUND LOOP REACHABLE WITHOUT FORGING A SENDER, and
 *          (2) the auction ops across every auction state x every sender class.
 *
 * M5/B measured a 1,525-transaction ping-pong between the item and the
 * collection, but it got there by forging `from` — which no chain permits. This
 * asks the only question that matters: can an ORDINARY MESSAGE FROM AN ORDINARY
 * WALLET put two of these contracts into that loop?
 *
 * It could, and the door is TEP-62's own `response_destination`. The item answers
 * a successful transfer with `Excesses` (0xd53276db) addressed to whatever the
 * sender named, at `SEND_MODE_CARRY_ALL_BALANCE`. Name a peer that does not know
 * that opcode — the collection, the resolver, or ANOTHER ITEM — and the peer
 * answered `RejectedRefund` (0x7e3a11c5), which the item did not know either.
 * Neither side had the registrar's `opU != OP_REJECTED_REFUND` guard (R25-6b gave
 * it to the registrar alone).
 *
 * FIXED IN R31-2, AND L1/L2 BELOW ARE NOW ITS PIN. The item, the collection and
 * the resolver all decline an incoming 0x7e3a11c5, and `rejectAndRefund`
 * additionally early-returns when `to` is the contract's own address. Measured
 * loop lengths on this exact scenario:
 *
 *     response_destination        pre-R31 (item 61C10A364B38EF07)   shipped
 *     the collection              123 / 1,647 / 4,696 txs @0.5/1/2      6
 *     a sibling item              6,179 txs                            6
 *     the resolver / registrar    (same class)                         6
 *
 * and the item's whole above-reserve balance used to burn with it. L1 and L2
 * asserted only `transactions.length > 0`, which the pre-R31 build satisfied
 * too; they assert the BOUND now, so a regression is loud. R31's own
 * audit/round31/adversarial-item/D_loops.spec.ts re-walks the same doors but is
 * report-only (`expect(true).toBe(true)`), so this is where the bound lives.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { probe } from './_probe';
import {
    World, baseWorld, register, warp, GRAM, YEAR, GRACE, NAME, NAME2, SINGLE, setBalance,
} from './_world';
import { transferBody, itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, catId } from '../../../wrappers/EmojiResolverV2';
import {
    regNameHash, uriSuffixCell, startAuctionBody, placeBidBody, settleAuctionBody,
    cancelAuctionBody, MIN_AUCTION_START_BID,
} from '../../../wrappers/EmojiRegistrarV4';
import { attest, sigUntil, ATT_PURPOSE, ADMIN_PATH_VALUE } from '../../../tests/_fixture';

const log = (s = '') => console.log('  ' + s);

function hopChain(res: any, names: [string, Address][]): string[] {
    return res.transactions.map((t: any) => {
        const a = t.address.toString(16).padStart(64, '0');
        const n = names.find(([, ad]) => ad.hash.toString('hex') === a);
        return `${n ? n[0] : 'ext'}:${(t.description as any)?.computePhase?.exitCode ?? '-'}`;
    });
}

describe('R30/M6 — reachable refund loops, and the auction state axis', () => {
    let w: World;
    let snap: any;
    let itemA: Address;
    let itemB: Address;

    beforeAll(async () => {
        w = await baseWorld();
        const a = await register(w, { name: NAME, salt: 11n });
        itemA = a.item;
        const b = await register(w, { name: NAME2, salt: 12n, buyer: w.bob });
        itemB = b.item;
        snap = w.bc.snapshot();
    }, 900_000);

    it('L1 — a normal transfer whose response_destination is the COLLECTION', async () => {
        await w.bc.loadFrom(snap);
        const body = transferBody({ newOwner: w.bob.address, responseDestination: w.collection });
        const res = await w.alice.send({ to: itemA, value: GRAM('0.1'), body, sendMode: 1 });
        const chain = hopChain(res, [['item', itemA], ['coll', w.collection], ['alice', w.alice.address]]);
        const fees = res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);
        log(`transactions: ${res.transactions.length}, total fees burned: ${fees}`);
        log(`chain: ${chain.slice(0, 20).join(' -> ')}${chain.length > 20 ? ' ...' : ''}`);
        const itemBal = (await w.bc.getContract(itemA)).balance;
        const collBal = (await w.bc.getContract(w.collection)).balance;
        log(`item balance after: ${itemBal}  collection balance after: ${collBal}`);
        // the transfer itself must still have happened
        const nd = await w.bc.runGetMethod(itemA, 'get_nft_data', []);
        nd.stackReader.readNumber(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
        const owner = nd.stackReader.readAddressOpt();
        log(`owner now: ${owner?.equals(w.bob.address) ? 'bob (transfer succeeded)' : 'unchanged'}`);
        log(`LOOP LENGTH (response_destination = collection): ${res.transactions.length}`
          + `   (pre-R31: 123 / 1,647 / 4,696 at 0.5 / 1.0 / 2.0 GRAM)`);
        // R31-2: bounded. wallet -> item -> collection -> (declined) and the
        // transfer's own hops, and stop.
        expect(res.transactions.length).toBeLessThanOrEqual(8);
        expect(owner?.equals(w.bob.address), 'and the transfer itself still lands').toBe(true);
    }, 900_000);

    it('L2 — a normal transfer whose response_destination is ANOTHER ITEM', async () => {
        await w.bc.loadFrom(snap);
        const body = transferBody({ newOwner: w.bob.address, responseDestination: itemB });
        const res = await w.alice.send({ to: itemA, value: GRAM('0.1'), body, sendMode: 1 });
        const chain = hopChain(res, [['A', itemA], ['B', itemB], ['coll', w.collection]]);
        const fees = res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);
        log(`transactions: ${res.transactions.length}, total fees burned: ${fees}`);
        log(`chain: ${chain.slice(0, 20).join(' -> ')}${chain.length > 20 ? ' ...' : ''}`);
        log(`LOOP LENGTH (response_destination = sibling item): ${res.transactions.length}`
          + `   (pre-R31: 6,179)`);
        expect(res.transactions.length).toBeLessThanOrEqual(8);
    }, 900_000);

    it('L3 — a normal transfer whose response_destination is the RESOLVER / the REGISTRAR', async () => {
        for (const [n, dest] of [['resolver', w.resolver] as const, ['registrar', w.registrar] as const]) {
            await w.bc.loadFrom(snap);
            const res = await w.alice.send({ to: itemA, value: GRAM('0.1'), sendMode: 1,
                body: transferBody({ newOwner: w.bob.address, responseDestination: dest }) });
            const fees = res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);
            log(`response_destination = ${n}: ${res.transactions.length} transactions, fees ${fees}`);
        }
        expect(true).toBe(true);
    }, 900_000);

    it('L4 — transfer TO the collection with a forward amount (ownership_assigned loop)', async () => {
        await w.bc.loadFrom(snap);
        const res = await w.alice.send({ to: itemA, value: GRAM('0.3'), sendMode: 1,
            body: transferBody({ newOwner: w.collection, responseDestination: w.alice.address,
                                 forwardTonAmount: GRAM('0.05') }) });
        const fees = res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);
        log(`transfer to the collection with fwd 0.05: ${res.transactions.length} transactions, fees ${fees}`);
        log(`chain: ${hopChain(res, [['item', itemA], ['coll', w.collection]]).slice(0, 16).join(' -> ')}`);
        expect(true).toBe(true);
    }, 900_000);

    // -----------------------------------------------------------------------
    // the auction state axis
    // -----------------------------------------------------------------------
    it('AU — auction ops x auction state x sender class', async () => {
        await w.bc.loadFrom(snap);
        const h = regNameHash(SINGLE);
        const c = uriSuffixCell(SINGLE);
        await w.admin.send({ to: w.registrar, value: ADMIN_PATH_VALUE, body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
            duration: 86400, name: SINGLE, content: c,
            signature: attest(h, 1, c, w.signer.secretKey, sigUntil(w.bc), w.registrar,
                              w.admin.address, 0n, ATT_PURPOSE.startAuction),
        }) });
        const unbid = w.bc.snapshot();
        await w.bob.send({ to: w.registrar, value: MIN_AUCTION_START_BID + GRAM('1'), body: placeBidBody(h) });
        const bid1 = w.bc.snapshot();
        warp(w, 86400 + 7200);
        const ended = w.bc.snapshot();
        await w.bc.loadFrom(unbid);
        warp(w, 2592000 + 10);        // UNBID_RECLAIM_WINDOW
        const stale = w.bc.snapshot();

        const states: [string, any][] = [
            ['unbid', unbid], ['bid', bid1], ['ended-unsettled', ended], ['unbid-stale', stale],
        ];
        const cases: [string, Cell, bigint][] = [
            ['PlaceBid (at start)', placeBidBody(h), MIN_AUCTION_START_BID + GRAM('1')],
            ['PlaceBid (too low)', placeBidBody(h), GRAM('1')],
            ['SettleAuction', settleAuctionBody(h), GRAM('0.6')],
            ['CancelAuction', cancelAuctionBody(h), GRAM('0.3')],
        ];
        for (const [sn, base] of states) {
            log(''); log(`### auction ${sn}`);
            for (const [cn, body, val] of cases) {
                for (const [who, from] of [
                    ['admin', w.admin.address] as const,
                    ['high bidder', w.bob.address] as const,
                    ['stranger', w.mallory.address] as const,
                ]) {
                    await w.bc.loadFrom(base);
                    const r = await probe(w.bc, { from, to: w.registrar, value: val, body, bounce: false });
                    const esc = (await w.bc.runGetMethod(w.registrar, 'totalEscrowedBids', []))
                        .stackReader.readBigNumber();
                    const lots = (await w.bc.runGetMethod(w.registrar, 'liveAuctionCount', []))
                        .stackReader.readBigNumber();
                    log(`  ${cn.padEnd(22)} ${who.padEnd(12)} exit=${String(r.exit).padStart(5)} `
                        + `refund=${String(r.refundReason ?? '-').padStart(4)} back=${r.valueBack} `
                        + `escrow=${esc} lots=${lots}${r.stateChanged ? ' STATE' : ''}`);
                }
            }
        }
        expect(true).toBe(true);
    }, 1_800_000);

    // -----------------------------------------------------------------------
    // R28/A control: the reserve-floor abort, re-measured rather than assumed
    // -----------------------------------------------------------------------
    it('RF — the self-transfer reserve floor at N records and a real wallet value', async () => {
        for (const n of [0, 2, 4, 8]) {
            await w.bc.loadFrom(snap);
            for (let i = 0; i < n; i++) {
                await w.alice.send({ to: itemA, value: GRAM('0.05'),
                    body: itemSetRecordBody({ category: catId('rf-' + i),
                                              record: walletRecordCell(w.alice.address) }) });
            }
            // decay the item to just the floor it would hold late in its term
            await setBalance(w.bc, itemA, 60_000_000n);         // 0.06
            const r = await probe(w.bc, { from: w.alice.address, to: itemA, value: GRAM('0.05'),
                body: transferBody({ newOwner: w.alice.address, responseDestination: w.alice.address }),
                bounce: false });
            log(`self-transfer, ${n} records, item at 0.06, wallet value 0.05: `
                + `exit=${r.exit} action=${r.action} aborted=${r.aborted} state=${r.stateChanged}`);
        }
        expect(true).toBe(true);
    }, 900_000);
});
