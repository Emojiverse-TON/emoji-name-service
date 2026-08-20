// R30/I — THE `lazy`-UNION SHORT-BODY CLASS, ON THE ARMS ONLY A PEER CONTRACT
//         CAN REACH.
//
// Tolk emits ONE eager load block at the first field access of a `lazy` union
// arm, and it does not assert the body was fully consumed. Five bugs of this
// shape have been found in this codebase (R17-7, R21-2, R23-4, R26-3, R26-5),
// every one on an arm a WALLET can address. The arms nobody has been able to
// test are the six INTERNAL legs, because each is gated on `in.senderAddress`
// and only the peer contract can pass that gate:
//
//   registrar   OwnerSynced      sender == cfg.nftCollection   -> reads msg.nameHash
//   collection  SyncOwner        651-bit guard, THEN sender     -> reads msg.index
//   collection  Mint             sender == minter||admin        -> reads msg.expiresAt
//   collection  UpdateExpiryReq  sender == minter               -> reads msg.newExpiresAt
//   item        InitOrReassign   sender == collection           -> reads msg.adopt
//   item        UpdateExpiry     sender == collection           -> reads msg.newExpiresAt
//
// The R30 stepper can reach them: intercept the pending message while it is in
// the queue, REPLACE ITS BODY with a short one, and let it execute. `info.src`
// is untouched, so the sender check passes and the eager load runs on a body it
// cannot parse — which is exactly what a version-skewed peer, a future
// migration, or a mis-built relay would produce.
//
// This is a WHAT-IF, not a live exploit: with the shipped four-contract set the
// peers always build full bodies. It is worth measuring because these contracts
// are immutable and one of them (the collection's `Mint`) has a SECOND sender —
// the admin — who builds the body by hand.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    rig, register, ownership, OP, log, g, verdictOf, txsTo, lastTo, GRAM, GRACE, YEAR,
    transferBody, renewV2Body, getInt, getStack, balOf, Rig, regNameHash, uriSuffixCell,
    commitBody, commitmentHash, revealFor, registerOps,
} from './_race';
import { mintBody } from '../../../wrappers/EmojiNft';

const NAME = '🚀🌙';

/** op + queryId only — the shape that underflows on the first real field. */
const stub = (op: number) => beginCell().storeUint(op, 32).storeUint(1n, 64).endCell();
/** op only. */
const stub32 = (op: number) => beginCell().storeUint(op, 32).endCell();

/**
 * Step until a message with `op` is pending, swap its body for `body`, run it,
 * and report what the receiving contract did.
 */
async function interceptAndRun(r: Rig, op: number, body: Cell, dest?: Address) {
    for (let i = 0; i < 40; i++) {
        const k = r.st.findOp(op, dest);
        if (k >= 0) {
            const m = r.st.queue[k] as any;
            const dest = m.info.dest as Address;
            const value = m.info.value.coins as bigint;
            const balBefore = await balOf(r.bc, dest);
            m.body = body;
            r.st.reorder(k, 0);
            const t = await r.st.step();
            const rest = await r.st.drain();
            const v = verdictOf(t);
            return {
                dest, value, v,
                out: t!.outMessages.size,
                absorbed: (await balOf(r.bc, dest)) - balBefore,
                rest,
            };
        }
        if (!(await r.st.step())) break;
    }
    throw new Error(`op 0x${op.toString(16)} never appeared in the queue`);
}

describe('R30/I internal reply shapes', () => {
    it('I1 registrar OwnerSynced with a truncated body, from the real collection', async () => {
        for (const [label, body] of [['op only (32 bits)', stub32(OP.ownerSynced)],
                                     ['op+queryId (96 bits)', stub(OP.ownerSynced)]] as
                                    [string, Cell][]) {
            const r = await rig();
            const { item } = await register(r, { name: NAME, units: 2 });
            await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.3'),
                body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                     responseDestination: r.alice.address, forwardTonAmount: 1n }) });
            const res = await interceptAndRun(r, OP.ownerSynced, body);
            log(`  OwnerSynced ${label.padEnd(22)} -> exit=${res.v.exit} aborted=${res.v.aborted} ` +
                `out=${res.out} registrarAbsorbed=${g(res.absorbed)} of ${g(res.value)}`);
        }
    });

    it('I2 collection SyncOwner with a truncated body, from the real item', async () => {
        for (const [label, body] of [['op only (32 bits)', stub32(OP.syncOwner)],
                                     ['op+queryId (96 bits)', stub(OP.syncOwner)]] as
                                    [string, Cell][]) {
            const r = await rig();
            const { item } = await register(r, { name: NAME, units: 2 });
            await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.3'),
                body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                     responseDestination: r.alice.address, forwardTonAmount: 1n }) });
            const res = await interceptAndRun(r, OP.syncOwner, body);
            log(`  SyncOwner   ${label.padEnd(22)} -> exit=${res.v.exit} aborted=${res.v.aborted} ` +
                `out=${res.out} collectionAbsorbed=${g(res.absorbed)} of ${g(res.value)}`);
            // R26-5 gave this arm a 651-bit guard BEFORE the sender check.
            expect(res.v.exit).toBe(0);
            expect(res.out).toBe(1);                        // a legible RejectedRefund
        }
    });

    it('I3 item InitOrReassign with a truncated body, from the real collection', async () => {
        for (const [label, body] of [['op only (32 bits)', stub32(OP.initOrReassign)],
                                     ['op+queryId (96 bits)', stub(OP.initOrReassign)]] as
                                    [string, Cell][]) {
            const r = await rig();
            const h = regNameHash(NAME);
            const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
            const ops = await registerOps(r.bc, r.registrar, NAME);
            await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
                body: commitBody(commitmentHash(h, 1n, r.alice.address)) });
            r.bc.now! += 120;
            const rv = revealFor(r, { name: NAME, units: 2, salt: 1n,
                                      owner: r.alice.address, payer: r.alice.address });
            await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
                                      value: price + ops, body: rv.body });
            const res = await interceptAndRun(r, OP.initOrReassign, body);
            const o = await ownership(r, h);
            log(`  InitOrReassign ${label.padEnd(20)} -> exit=${res.v.exit} aborted=${res.v.aborted} ` +
                `out=${res.out} itemAbsorbed=${g(res.absorbed)} of ${g(res.value)} ` +
                `itemInit=${o.itemInit} registryOwner=${o.regOwner?.toString().slice(-6)}`);
        }
    });

    it('I4 item UpdateExpiry with a truncated body, from the real collection', async () => {
        for (const [label, body] of [['op only (32 bits)', stub32(OP.updateExpiry)],
                                     ['op+queryId (96 bits)', stub(OP.updateExpiry)]] as
                                    [string, Cell][]) {
            const r = await rig();
            const { nameHash, item } = await register(r, { name: NAME, units: 2 });
            const cost = await getInt(r.bc, r.registrar, 'priceRenew', [2n, 1n]);
            await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
                value: cost + GRAM('0.5'), body: renewV2Body({ queryId: 1n, nameHash, numYears: 1 }) });
            // 0x3c81aa02 is on BOTH legs (registrar->collection and
            // collection->item), so target the item explicitly.
            const res = await interceptAndRun(r, OP.updateExpiry, body, item);
            const nr = await getStack(r.bc, item, 'get_name_record');
            const itemExp = nr.readNumber();
            const regExp = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
            log(`  UpdateExpiry(item) ${label.padEnd(22)} exit=${res.v.exit} ` +
                `aborted=${res.v.aborted} out=${res.out} itemAbsorbed=${g(res.absorbed)} ` +
                `of ${g(res.value)} | itemExpiry=${itemExp} regExpiry=${regExp} ` +
                `(paid renewal, term diverged)`);
        }
    });

    it('I5 collection Mint with a truncated body — from the MINTER and from the ADMIN', async () => {
        // The admin door is the one a human builds by hand, so a short body here
        // is not hypothetical the way the minter's is.
        const r = await rig();
        const h = regNameHash(NAME);
        for (const [who, sender] of [['minter (registrar)', r.registrar],
                                     ['admin', r.admin.address]] as [string, Address][]) {
            for (const [label, body] of [['op only (32 bits)', stub32(OP.mint)],
                                         ['op+queryId (96 bits)', stub(OP.mint)]] as
                                        [string, Cell][]) {
                const before = await balOf(r.bc, r.collection);
                const res = await r.bc.sendMessage(internal({
                    from: sender, to: r.collection, value: GRAM('0.5'), body, bounce: false }));
                const t = lastTo(res.transactions, r.collection);
                const v = verdictOf(t);
                const absorbed = (await balOf(r.bc, r.collection)) - before;
                log(`  Mint from ${who.padEnd(20)} ${label.padEnd(22)} -> exit=${v.exit} ` +
                    `out=${t.outMessages.size} collectionAbsorbed=${g(absorbed)} of 0.500000 ` +
                    `[NON-bounceable]`);
            }
        }
    });

    it('I6 registrar MintFwd truncated in flight (the collection-side leg)', async () => {
        for (const [label, body] of [['MintFwd op only', stub32(OP.mint)],
                                     ['MintFwd op+queryId', stub(OP.mint)]] as [string, Cell][]) {
            const r = await rig();
            const h = regNameHash(NAME);
            const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
            const ops = await registerOps(r.bc, r.registrar, NAME);
            await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
                body: commitBody(commitmentHash(h, 1n, r.alice.address)) });
            r.bc.now! += 120;
            const rv = revealFor(r, { name: NAME, units: 2, salt: 1n,
                                      owner: r.alice.address, payer: r.alice.address });
            await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
                                      value: price + ops, body: rv.body });
            const res = await interceptAndRun(r, OP.mint, body);
            const o = await ownership(r, h);
            log(`  ${label.padEnd(22)} -> exit=${res.v.exit} out=${res.out} ` +
                `collectionAbsorbed=${g(res.absorbed)} of ${g(res.value)} ` +
                `registryOwner=${o.regOwner?.toString().slice(-6)} itemInit=${o.itemInit}`);
        }
    });
});
