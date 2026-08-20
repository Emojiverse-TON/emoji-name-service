/**
 * R31 / D — IS THE PING-PONG ACTUALLY CLOSED?
 *
 * R30/M6+M7 measured the reachable loop: one ordinary TEP-62 transfer whose
 * `response_destination` is a peer with no `excesses` arm burns the item's whole
 * above-reserve balance (123 / 1,647 / 4,696 transactions at 0.5 / 1.0 / 2.0).
 *
 * This re-runs those exact scenarios and then goes looking for the loops the
 * patch did NOT enumerate: `new_owner` = a peer (the ownership_assigned door),
 * item -> item, collection -> resolver, resolver -> collection, item ->
 * registrar, and the three-contract cycles.
 *
 * TEP-62 §1.3 is checked separately: the remainder is owed to
 * `response_destination`, and "the loop no longer runs" is not the same claim as
 * "the money arrived".
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    W, world, register, GRAM, log, banner, TAG, NAME_A, NAME_B, setBalance, balOf, feesOf,
    OP_REJECTED_REFUND, OP_EXCESSES, OP_OWNERSHIP_ASSIGNED,
} from './_r31';
import { transferBody, resyncOwnerBody, getStaticDataBody, announceMinterBody } from '../../../wrappers/EmojiNft';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';

/** how much value ARRIVED at `who` across the whole result */
function receivedBy(res: any, who: Address): bigint {
    let v = 0n;
    for (const t of res.transactions) {
        if (t.address.toString(16).padStart(64, '0') !== who.hash.toString('hex')) continue;
        const inf: any = (t.inMessage as any)?.info;
        if (inf?.type === 'internal') v += inf.value.coins as bigint;
    }
    return v;
}
/** injection value for D5/D6. The pre-R31 build loops until the fees eat it, so
 *  the PRE run is driven at a small value to keep the run bounded; the POST run
 *  is measured at both. */
const INJ = BigInt(process.env.R31_INJ ?? '1000000000');
const INJ_LBL = `${Number(INJ) / 1e9} GRAM`;

const opsSeen = (res: any) => {
    const m = new Map<string, number>();
    for (const t of res.transactions)
        for (const o of t.outMessages.values()) {
            const b = o.body as Cell; const s = b.beginParse();
            const op = s.remainingBits >= 32 ? '0x' + s.preloadUint(32).toString(16) : 'empty';
            m.set(op, (m.get(op) ?? 0) + 1);
        }
    return [...m.entries()].map(([k, v]) => `${k}x${v}`).join(' ');
};

describe(`R31/D — loops [${TAG}]`, () => {
    let w: W; let itemA: Address; let itemB: Address; let snap: any;

    beforeAll(async () => {
        banner();
        w = await world();
        applyFeeSchedule(w.bc, MAINNET_LIVE);
        itemA = (await register(w, { name: NAME_A, salt: 0xd1n })).item;
        itemB = (await register(w, { name: NAME_B, salt: 0xd2n, buyer: w.bob })).item;
        snap = w.bc.snapshot();
    }, 900_000);

    it('D1 — R30 baseline: response_destination = the COLLECTION at 0.5 / 1.0 / 2.0 GRAM', async () => {
        log('');
        log('item bal  txs     fees(burned)  item after     collection after  reached-dest');
        for (const bal of [500_000_000n, 1_000_000_000n, 2_000_000_000n]) {
            await w.bc.loadFrom(snap);
            await setBalance(w.bc, itemA, bal);
            const c0 = await balOf(w.bc, w.collection);
            const res = await w.alice.send({ to: itemA, value: GRAM('0.05'), sendMode: 1,
                body: transferBody({ newOwner: w.bob.address, responseDestination: w.collection }) });
            const c1 = await balOf(w.bc, w.collection);
            log(`${String(bal).padStart(10)} ${String(res.transactions.length).padStart(5)} `
              + `${String(feesOf(res)).padStart(12)}  ${String(await balOf(w.bc, itemA)).padStart(12)}  `
              + `${String(c1).padStart(16)}  net-to-dest ${c1 - c0}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('D2 — every response_destination class', async () => {
        const dests: [string, () => Address][] = [
            ['the collection', () => w.collection],
            ['the resolver', () => w.resolver],
            ['the registrar', () => w.registrar],
            ['a sibling item', () => itemB],
            ['the item ITSELF', () => itemA],
            ['the sender (control)', () => w.alice.address],
            ['an uninit address', () => new Address(0, Buffer.alloc(32, 0xab))],
        ];
        log('');
        log('response_destination   txs   fees        item after      net to dest   ops emitted');
        for (const [name, f] of dests) {
            await w.bc.loadFrom(snap);
            await setBalance(w.bc, itemA, 1_000_000_000n);
            const dest = f();
            const d0 = await balOf(w.bc, dest);
            const res = await w.alice.send({ to: itemA, value: GRAM('0.05'), sendMode: 1,
                body: transferBody({ newOwner: w.bob.address, responseDestination: dest }) });
            const d1 = await balOf(w.bc, dest);
            log(`${name.padEnd(22)} ${String(res.transactions.length).padStart(4)}  `
              + `${String(feesOf(res)).padStart(10)}  ${String(await balOf(w.bc, itemA)).padStart(13)}  `
              + `${String(d1 - d0).padStart(12)}   ${opsSeen(res)}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('D3 — new_owner = a peer: the ownership_assigned door', async () => {
        const owners: [string, () => Address][] = [
            ['the collection', () => w.collection],
            ['the resolver', () => w.resolver],
            ['the registrar', () => w.registrar],
            ['a sibling item', () => itemB],
            ['the item ITSELF', () => itemA],
        ];
        log('');
        log('new_owner              txs   fees        item after      ops emitted');
        for (const [name, f] of owners) {
            await w.bc.loadFrom(snap);
            await setBalance(w.bc, itemA, 1_000_000_000n);
            const res = await w.alice.send({ to: itemA, value: GRAM('0.3'), sendMode: 1,
                body: transferBody({ newOwner: f(), responseDestination: w.alice.address,
                                     forwardTonAmount: GRAM('0.05') }) });
            log(`${name.padEnd(22)} ${String(res.transactions.length).padStart(4)}  `
              + `${String(feesOf(res)).padStart(10)}  ${String(await balOf(w.bc, itemA)).padStart(13)}   ${opsSeen(res)}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('D4 — new_owner AND response_destination both peers (the two doors at once)', async () => {
        const combos: [string, () => Address, () => Address][] = [
            ['owner=coll, resp=coll', () => w.collection, () => w.collection],
            ['owner=itemB, resp=itemB', () => itemB, () => itemB],
            ['owner=coll, resp=resolver', () => w.collection, () => w.resolver],
            ['owner=resolver, resp=coll', () => w.resolver, () => w.collection],
            ['owner=itemA(self), resp=itemA', () => itemA, () => itemA],
            ['owner=registrar, resp=coll', () => w.registrar, () => w.collection],
        ];
        log('');
        log('combo                      txs   fees        item after      ops emitted');
        for (const [name, o, d] of combos) {
            await w.bc.loadFrom(snap);
            await setBalance(w.bc, itemA, 2_000_000_000n);
            const res = await w.alice.send({ to: itemA, value: GRAM('0.3'), sendMode: 1,
                body: transferBody({ newOwner: o(), responseDestination: d(), forwardTonAmount: GRAM('0.05') }) });
            log(`${name.padEnd(26)} ${String(res.transactions.length).padStart(4)}  `
              + `${String(feesOf(res)).padStart(10)}  ${String(await balOf(w.bc, itemA)).padStart(13)}   ${opsSeen(res)}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('D5 — a RejectedRefund injected straight at each contract, from each peer', async () => {
        const rr = beginCell().storeUint(OP_REJECTED_REFUND, 32).storeUint(0, 64).storeUint(465, 32).endCell();
        const targets: [string, () => Address][] = [
            ['item', () => itemA], ['collection', () => w.collection],
            ['resolver', () => w.resolver], ['registrar', () => w.registrar],
        ];
        const senders: [string, () => Address][] = [
            ['stranger', () => w.mallory.address], ['item', () => itemA],
            ['collection', () => w.collection], ['resolver', () => w.resolver],
            ['registrar', () => w.registrar],
        ];
        log('');
        log(`injection value: ${INJ_LBL}`);
        log('target      sender      txs  target-bal-delta  sender-refunded');
        for (const [tn, tf] of targets) {
            for (const [sn, sf] of senders) {
                await w.bc.loadFrom(snap);
                const to = tf(); const from = sf();
                if (to.equals(from)) continue;
                const b0 = await balOf(w.bc, to);
                const res = await w.bc.sendMessage(internal({
                    from, to, value: INJ, body: rr, bounce: false }));
                const b1 = await balOf(w.bc, to);
                log(`${tn.padEnd(11)} ${sn.padEnd(11)} ${String(res.transactions.length).padStart(3)}  `
                  + `${String(b1 - b0).padStart(16)}  ${receivedBy(res, from)}`);
            }
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('D6 — an EXCESSES injected straight at each contract (the real loop seed)', async () => {
        const exc = beginCell().storeUint(OP_EXCESSES, 32).storeUint(0, 64).endCell();
        const pairs: [string, () => Address, () => Address][] = [
            ['item -> collection', () => itemA, () => w.collection],
            ['collection -> item', () => w.collection, () => itemA],
            ['item -> resolver', () => itemA, () => w.resolver],
            ['resolver -> item', () => w.resolver, () => itemA],
            ['collection -> resolver', () => w.collection, () => w.resolver],
            ['resolver -> collection', () => w.resolver, () => w.collection],
            ['item -> registrar', () => itemA, () => w.registrar],
            ['registrar -> item', () => w.registrar, () => itemA],
            ['collection -> registrar', () => w.collection, () => w.registrar],
            ['registrar -> collection', () => w.registrar, () => w.collection],
            ['resolver -> registrar', () => w.resolver, () => w.registrar],
            ['registrar -> resolver', () => w.registrar, () => w.resolver],
            ['itemA -> itemB', () => itemA, () => itemB],
        ];
        log('');
        log(`injection value: ${INJ_LBL}`);
        log('seed                       txs   fees        src delta        dst delta');
        for (const [name, sf, df] of pairs) {
            await w.bc.loadFrom(snap);
            const src = sf(); const dst = df();
            const s0 = await balOf(w.bc, src); const d0 = await balOf(w.bc, dst);
            const res = await w.bc.sendMessage(internal({
                from: src, to: dst, value: INJ, body: exc, bounce: false }));
            log(`${name.padEnd(26)} ${String(res.transactions.length).padStart(4)}  `
              + `${String(feesOf(res)).padStart(10)}  ${String((await balOf(w.bc, src)) - s0).padStart(14)}  `
              + `${String((await balOf(w.bc, dst)) - d0).padStart(14)}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('D7 — TEP-62 §1.3: does the remainder actually REACH response_destination?', async () => {
        log('');
        log('response_destination   item bal before  remainder emitted  remainder KEPT by dest');
        for (const [name, f] of [['the collection', () => w.collection] as const,
                                 ['the resolver', () => w.resolver] as const,
                                 ['a sibling item', () => itemB] as const,
                                 ['the registrar', () => w.registrar] as const,
                                 ['alice (control)', () => w.alice.address] as const]) {
            await w.bc.loadFrom(snap);
            await setBalance(w.bc, itemA, 1_000_000_000n);
            const dest = f();
            const d0 = await balOf(w.bc, dest);
            const res = await w.alice.send({ to: itemA, value: GRAM('0.05'), sendMode: 1,
                body: transferBody({ newOwner: w.bob.address, responseDestination: dest }) });
            // the excesses message the item emitted
            let emitted = 0n;
            for (const t of res.transactions) {
                if (t.address.toString(16).padStart(64, '0') !== itemA.hash.toString('hex')) continue;
                for (const o of t.outMessages.values()) {
                    const s = (o.body as Cell).beginParse();
                    if (s.remainingBits >= 32 && s.preloadUint(32) === OP_EXCESSES)
                        emitted += ((o.info as any).value?.coins ?? 0n);
                }
            }
            log(`${name.padEnd(22)} ${String(1_000_000_000n).padStart(15)}  ${String(emitted).padStart(17)}  `
              + `${(await balOf(w.bc, dest)) - d0}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);
});
