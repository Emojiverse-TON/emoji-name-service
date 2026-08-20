/**
 * R31 / B — WHAT DOES THE `OP_REJECTED_REFUND` EXEMPTION ABSORB?
 *
 * The registrar prices this as "exactly one exception out of 2^32". The claim
 * has to be re-priced per contract, because the three contracts R31-2 touches do
 * not have the registrar's balance semantics:
 *
 *   registrar   WithdrawFees exists -> absorbed value is RECOVERABLE by the admin
 *   item        no withdraw op, but AskTransfer's excesses carries everything
 *               above `keep` (<= ITEM_FULL_RENT) to response_destination, so the
 *               OWNER can sweep it -> recoverable
 *   collection  no withdraw op, no RAWRESERVE, no setCode (its own SyncOwner
 *               comment says so) -> absorbed value is BURNED
 *   resolver    same question
 *
 * This measures, for each contract: what is newly absorbed, by whom, and whether
 * any op can ever get it out again.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import { probe } from '../../round30/matrix/_probe';
import {
    W, world, register, GRAM, log, banner, TAG, NAME_A, balOf, setBalance,
    OP_REJECTED_REFUND, OP_EXCESSES,
} from './_r31';
import { transferBody } from '../../../wrappers/EmojiNft';

const rrBody = (reason = 465, qid = 0n) =>
    beginCell().storeUint(OP_REJECTED_REFUND, 32).storeUint(qid, 64).storeUint(reason, 32).endCell();

describe(`R31/B — absorption [${TAG}]`, () => {
    let w: W; let item: Address; let snap: any;

    beforeAll(async () => {
        banner();
        w = await world();
        item = (await register(w, { name: NAME_A, salt: 0xb1n })).item;
        snap = w.bc.snapshot();
    }, 900_000);

    it('B1 — 0x7e3a11c5 WITH VALUE from a STRANGER, at each of the four contracts', async () => {
        log('');
        log('target       value      exit  out  back to stranger  target kept');
        for (const [name, addr] of [['item', item] as const, ['collection', w.collection] as const,
                                    ['resolver', w.resolver] as const, ['registrar', w.registrar] as const]) {
            for (const v of [GRAM('0.05'), GRAM('1'), GRAM('100')]) {
                await w.bc.loadFrom(snap);
                const r = await probe(w.bc, { from: w.mallory.address, to: addr, value: v,
                                              body: rrBody(), bounce: false });
                log(`${name.padEnd(12)} ${String(v).padStart(10)} ${String(r.exit).padStart(5)}  ${String(r.out.length).padStart(3)}  `
                  + `${String(r.valueBack).padStart(16)}  ${r.balAfter - r.balBefore}`);
            }
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('B2 — the same body BOUNCEABLE (does the sender get it back through a bounce?)', async () => {
        log('');
        log('target       exit  aborted  back to stranger');
        for (const [name, addr] of [['item', item] as const, ['collection', w.collection] as const,
                                    ['resolver', w.resolver] as const, ['registrar', w.registrar] as const]) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from: w.mallory.address, to: addr, value: GRAM('1'),
                                          body: rrBody(), bounce: true });
            log(`${name.padEnd(12)} ${String(r.exit).padStart(4)}  ${String(r.aborted).padEnd(7)}  ${r.valueBack}`);
        }
        expect(true).toBe(true);
    }, 900_000);

    it('B3 — every 32-bit body shape near the exemption, at the COLLECTION (the burn sink)', async () => {
        const shapes: [string, Cell][] = [
            ['op 0 (text comment)', beginCell().storeUint(0, 32).storeStringTail('gm').endCell()],
            ['op 0x7e3a11c4 (one below)', beginCell().storeUint(0x7e3a11c4, 32).storeUint(0, 64).endCell()],
            ['op 0x7e3a11c5 (exempt)', rrBody()],
            ['op 0x7e3a11c6 (one above)', beginCell().storeUint(0x7e3a11c6, 32).storeUint(0, 64).endCell()],
            ['op 0x7e3a11c5, 32 bits only', beginCell().storeUint(OP_REJECTED_REFUND, 32).endCell()],
            ['op 0x7e3a11c5 + 1 ref', beginCell().storeUint(OP_REJECTED_REFUND, 32).storeUint(0, 64)
                .storeUint(1, 32).storeRef(beginCell().storeUint(0xdead, 16).endCell()).endCell()],
            ['op 0xd53276db (excesses)', beginCell().storeUint(OP_EXCESSES, 32).storeUint(0, 64).endCell()],
            ['op 0xdeadbeef', beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell()],
            ['empty body', beginCell().endCell()],
            ['31 bits', beginCell().storeUint(0, 31).endCell()],
        ];
        log('');
        log('body                             exit  back        collection kept  burned?');
        for (const [label, body] of shapes) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from: w.mallory.address, to: w.collection, value: GRAM('1'),
                                          body, bounce: false });
            const kept = r.balAfter - r.balBefore;
            log(`${label.padEnd(32)} ${String(r.exit).padStart(4)}  ${String(r.valueBack).padStart(10)}  `
              + `${String(kept).padStart(15)}  ${kept > GRAM('0.5') ? 'YES' : ''}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('B4 — can the collection EVER pay it out? every op, admin sender, then the balance', async () => {
        await w.bc.loadFrom(snap);
        // fund the collection the way an absorbed rejection would
        await w.bc.sendMessage(internal({ from: w.mallory.address, to: w.collection,
            value: GRAM('50'), body: rrBody(), bounce: false }));
        const after = await balOf(w.bc, w.collection);
        log(`collection balance after absorbing 50 GRAM: ${after}`);
        // the whole ingress surface, from the admin, looking for anything that moves value out
        const ops: [string, Cell][] = [
            ['ChangeAdmin', beginCell().storeUint(0x94e81068, 32).storeUint(0, 64).storeAddress(w.admin.address).endCell()],
            ['LockHandover', beginCell().storeUint(0x61b4dd38, 32).storeUint(0, 64).endCell()],
            ['AnnounceMinter', beginCell().storeUint(0x61b4dd3d, 32).storeUint(0, 64).endCell()],
            ['AskRoyaltyParams', beginCell().storeUint(0x693d3950, 32).storeUint(0, 64).endCell()],
        ];
        for (const [n, body] of ops) {
            const b0 = await balOf(w.bc, w.collection);
            const r = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.05'), body, bounce: false });
            log(`  ${n.padEnd(18)} exit=${String(r.exit).padStart(4)} out=${r.out.length} `
              + `collection delta=${(await balOf(w.bc, w.collection)) - b0}`);
        }
        log(`collection balance at the end: ${await balOf(w.bc, w.collection)}  (50 GRAM still inside = burned)`);
        expect(true).toBe(true);
    }, 900_000);

    it('B5 — the ITEM: is absorbed value recoverable by the owner?', async () => {
        await w.bc.loadFrom(snap);
        const b0 = await balOf(w.bc, item);
        await w.bc.sendMessage(internal({ from: w.mallory.address, to: item,
            value: GRAM('10'), body: rrBody(), bounce: false }));
        const b1 = await balOf(w.bc, item);
        log(`item absorbed: ${b1 - b0} (balance now ${b1})`);
        // owner sweeps with a self-transfer naming themselves as response_destination
        const a0 = await balOf(w.bc, w.alice.address);
        const res = await w.alice.send({ to: item, value: GRAM('0.1'), sendMode: 1,
            body: transferBody({ newOwner: w.alice.address, responseDestination: w.alice.address }) });
        const a1 = await balOf(w.bc, w.alice.address);
        log(`after a self-transfer sweep: item ${await balOf(w.bc, item)}, alice delta ${a1 - a0}`);
        expect(true).toBe(true);
    }, 900_000);

    it('B6 — the RESOLVER: is absorbed value recoverable?', async () => {
        await w.bc.loadFrom(snap);
        const b0 = await balOf(w.bc, w.resolver);
        await w.bc.sendMessage(internal({ from: w.mallory.address, to: w.resolver,
            value: GRAM('10'), body: rrBody(), bounce: false }));
        log(`resolver absorbed: ${(await balOf(w.bc, w.resolver)) - b0}`);
        log(`resolver ingress ops that emit value: none in AllowedMessage (SyncNameOwner/`
          + `UpdateNameExpiry/DeleteName/SetRecord/ChangeAdmin/SetRegistrar/handover)`);
        expect(true).toBe(true);
    }, 900_000);

    it('B7 — WHO can produce the body: does any of our own code ever emit it WITH value?', async () => {
        // The exemption only costs money if a real message carrying value can be
        // built. Enumerate: which of our contracts emits 0x7e3a11c5, with what mode?
        await w.bc.loadFrom(snap);
        await setBalance(w.bc, item, GRAM('2'));
        const res = await w.alice.send({ to: item, value: GRAM('0.05'), sendMode: 1,
            body: transferBody({ newOwner: w.bob.address, responseDestination: w.collection }) });
        for (const t of res.transactions) {
            for (const o of t.outMessages.values()) {
                const s = (o.body as Cell).beginParse();
                if (s.remainingBits >= 32 && s.preloadUint(32) === OP_REJECTED_REFUND) {
                    const inf: any = o.info;
                    log(`RejectedRefund emitted: from ${t.address.toString(16).slice(0, 8)}… `
                      + `to ${inf.dest?.toString().slice(0, 12)}… value ${inf.value?.coins}`);
                }
            }
        }
        expect(true).toBe(true);
    }, 900_000);
});
