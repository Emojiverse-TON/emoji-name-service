// R18 · I9 (R17-34) — the item stops confiscating on an unknown op, and the
// three things that must still work: a bare top-up, a top-up with a stray ref,
// and op 0 (the wallet text-comment convention).
import { describe, it, expect } from 'vitest';
import { beginCell, Address } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer, balanceOf, g, ITEM_CODE,
} from './_r18';
import { itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { rejectionReason, OP_REJECTED_REFUND } from '../../../tests/_fixture';

const NAME_A = '\u{1F680}\u{1F319}';
const ONE = GRAM('1');

/** Everything the item sent back to `who`, summed. */
function returnedTo(r: any, who: Address): bigint {
    let total = 0n;
    for (const tx of r.transactions) {
        const info = tx.inMessage?.info;
        if (info?.dest?.equals?.(who) && info?.type === 'internal') total += info.value.coins as bigint;
    }
    return total;
}

describe('I9 — unknown-op no longer confiscates (R17-34)', () => {

    it('EVIDENCE — 1 GRAM on an unknown opcode: kept before, returned now, with the reason', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        const before = await balanceOf(s.bc, item);

        // the exact shape R8-12 documents: a wallet that strips the bounce bit.
        const r = await s.bc.sendMessage(internal({
            from: alice.address, to: item, value: ONE, bounce: false,
            body: beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell(),
        }));
        const after = await balanceOf(s.bc, item);
        const back = returnedTo(r, alice.address);
        const reason = rejectionReason(r, alice.address);
        console.log(`\n  NON-BOUNCEABLE 1 GRAM at op 0xdeadbeef`);
        console.log(`  item balance ${g(before)} -> ${g(after)}   (was: +1 GRAM, kept, throw 0xffff)`);
        console.log(`  returned to the sender : ${g(back)}`);
        console.log(`  RejectedRefund reason  : ${reason} (465 ERR_UNKNOWN_OP, the registrar's own number)`);
        expect(back).toBeGreaterThan(GRAM('0.9'));
        expect(reason).toBe(465);
        expect(after - before).toBeLessThan(GRAM('0.01'));
    });

    it('EVIDENCE — the resolver\'s own SetRecord body aimed at an item goes home instead of vanishing', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        // R12-3's half-migrated front end: the RESOLVER opcode, item address.
        const body = beginCell().storeUint(0xd4255c7a, 32).storeUint(0, 64)
            .storeUint(123n, 256).storeUint(456n, 256).storeMaybeRef(null).endCell();
        const r = await s.bc.sendMessage(internal({
            from: alice.address, to: item, value: ONE, bounce: false, body }));
        console.log(`\n  resolver SetRecord (0xd4255c7a) aimed at the item: ` +
            `returned ${g(returnedTo(r, alice.address))}, reason ${rejectionReason(r, alice.address)}`);
        expect(rejectionReason(r, alice.address)).toBe(465);
        expect(returnedTo(r, alice.address)).toBeGreaterThan(GRAM('0.9'));
    });

    it('CTRL — a bare top-up still tops up, and so does one carrying a stray ref (V7-26)', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        await alice.send({ to: item, value: GRAM('1'), body: conformantTransfer(alice.address, alice.address) });
        const base = await balanceOf(s.bc, item);

        await s.bc.sendMessage(internal({ from: alice.address, to: item, value: GRAM('0.5'),
            body: beginCell().endCell() }));
        const afterBare = await balanceOf(s.bc, item);

        // V7-26: zero data bits but a stray REF. Must still be a top-up.
        await s.bc.sendMessage(internal({ from: alice.address, to: item, value: GRAM('0.5'),
            body: beginCell().storeRef(beginCell().storeUint(1, 8).endCell()).endCell() }));
        const afterRef = await balanceOf(s.bc, item);

        console.log(`\n  item ${g(base)} -> bare top-up ${g(afterBare)} -> top-up with a stray ref ${g(afterRef)}`);
        expect(afterBare).toBeGreaterThan(base + GRAM('0.49'));
        expect(afterRef).toBeGreaterThan(afterBare + GRAM('0.49'));
    });

    it('CTRL — op 0 (the wallet text-comment convention) stays a top-up, not a refund', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        await alice.send({ to: item, value: GRAM('1'), body: conformantTransfer(alice.address, alice.address) });
        const base = await balanceOf(s.bc, item);
        const r = await s.bc.sendMessage(internal({ from: alice.address, to: item, value: GRAM('0.5'),
            body: beginCell().storeUint(0, 32).storeStringTail('gm').endCell() }));
        const after = await balanceOf(s.bc, item);
        console.log(`\n  op 0 + "gm": item ${g(base)} -> ${g(after)}, refunds sent ${returnedTo(r, alice.address) > 0n}`);
        expect(after).toBeGreaterThan(base + GRAM('0.49'));
        expect(rejectionReason(r, alice.address)).toBe(null);
    });

    it('CTRL — the KNOWN ops are unaffected: a real SetRecord is not mistaken for an unknown one', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        const good = await alice.send({ to: item, value: GRAM('0.1'),
            body: itemSetRecordBody({ category: 0x77n,
                record: beginCell().storeUint(0x9fd3, 16).storeAddress(alice.address).storeUint(0, 8).endCell() }) });
        // and a KNOWN opcode with a wrong-length body still throws its own code (418),
        // rather than falling into the new refund arm.
        const shortBody = beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64).storeUint(1n, 200).endCell();
        const bad = await alice.send({ to: item, value: GRAM('0.1'), body: shortBody });
        console.log(`\n  a real SetRecord              : exit ${exitOrRefusal(good, item)}`);
        console.log(`  SetRecord with a 296-bit body : exit ${exitOrRefusal(bad, item)} ` +
            `(418 ERR_BAD_RECORD_BODY — R12-3-GAP still owns this, not the unknown-op arm)`);
        expect(exitOrRefusal(good, item)).toBe(0);
        expect(exitOrRefusal(bad, item)).toBe(418);
    });
});
