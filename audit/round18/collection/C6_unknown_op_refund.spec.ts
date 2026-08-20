// R18-C6 — R17-34. The collection no longer confiscates on an unknown opcode.
//
// R13X-6 converted the registrar's `else` arm and left the other three. The
// collection is the contract a marketplace, an indexer and a mis-versioned front
// end all talk to, so it sees more wrong opcodes than any of them — and a `throw`
// only refunds when the sender set the bounce bit, which R8-12 recorded a wallet
// this project demoed with stripping.
//
// The arm is now the registrar's, verbatim in behaviour: op 0 (the wallet
// text-comment convention) stays a top-up, anything else goes home carrying
// ERR_UNKNOWN_OP = 465 in a RejectedRefund an indexer can read.
//
// F5 is the honest cost line: `exitOf` used to read 65535 here and now reads 0.
// tests/R12SixFixBlackhat.spec.ts A2 pins the OLD number and therefore fails —
// the same assertion R13X-6 had to invert for the registrar, in the same file.
import { describe, it, expect, beforeEach } from 'vitest';
import { beginCell } from '@ton/core';
import {
    deployStack, GRAM, E, N, Stack, exitOf, exitOrRefusal, rejectionReason, bal, g,
} from './_r18';

/** The item's SetRecord opcode — a real, misdirected body, exactly R13X-6's probe. */
const ITEM_SETRECORD = 0x7e5a9c02;

describe('R18-C6 — R17-34: unknown-op is a refund, not a confiscation', () => {
    let s: Stack & { admin: any };
    let alice: any;

    beforeEach(async () => {
        s = await deployStack();
        alice = await s.bc.treasury('alice');
    });

    it('F1 — a BOUNCE-STRIPPING wallet gets its money back (1 GRAM in, ~1 GRAM out)', async () => {
        const body = N.itemSetRecordBody({ category: 1n, record: beginCell().endCell() });
        const collBefore = await bal(s.bc, s.collection);
        const before = await bal(s.bc, alice.address);
        const r = await alice.send({ to: s.collection, value: GRAM('1'), body, bounce: false });
        const after = await bal(s.bc, alice.address);
        const kept = (await bal(s.bc, s.collection)) - collBefore;
        console.log(`[F1] non-bounceable unknown op at the collection: exit ${exitOf(r, s.collection)} ` +
            `(was 65535), refund reason ${rejectionReason(r, alice.address)}, ` +
            `sender net ${g(after - before)}, collection kept ${g(kept)}`);
        expect(exitOf(r, s.collection)).toBe(0);
        expect(rejectionReason(r, alice.address)).toBe(E.UNKNOWN_OP);
        expect(exitOrRefusal(r, s.collection)).toBe(E.UNKNOWN_OP);
        expect(kept).toBeLessThan(GRAM('0.01'));       // a gas fee, not the payment
        expect(before - after).toBeLessThan(GRAM('0.01'));
    });

    it('F2 — a BOUNCEABLE sender gets the same refund, through the same door', async () => {
        const body = beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell();
        const collBefore = await bal(s.bc, s.collection);
        const r = await alice.send({ to: s.collection, value: GRAM('1'), body, bounce: true });
        const kept = (await bal(s.bc, s.collection)) - collBefore;
        console.log(`[F2] bounceable unknown op 0xdeadbeef: exit ${exitOf(r, s.collection)}, ` +
            `reason ${rejectionReason(r, alice.address)}, collection kept ${g(kept)}`);
        expect(rejectionReason(r, alice.address)).toBe(E.UNKNOWN_OP);
        expect(kept).toBeLessThan(GRAM('0.01'));
    });

    it('F3 [control] — op 0 is the wallet text-comment convention and stays a TOP-UP', async () => {
        const body = beginCell().storeUint(0, 32).storeStringTail('gas for the zone').endCell();
        const collBefore = await bal(s.bc, s.collection);
        const r = await alice.send({ to: s.collection, value: GRAM('1'), body, bounce: false });
        const kept = (await bal(s.bc, s.collection)) - collBefore;
        console.log(`[F3] op 0 + text comment: exit ${exitOf(r, s.collection)}, ` +
            `refund ${rejectionReason(r, alice.address)}, collection kept ${g(kept)}`);
        expect(exitOf(r, s.collection)).toBe(0);
        expect(rejectionReason(r, alice.address)).toBeNull();
        expect(kept).toBeGreaterThan(GRAM('0.99'));
    });

    it('F4 [control] — a body under 32 bits is still a plain top-up (V7-26 untouched)', async () => {
        for (const [label, body] of [
            ['empty body', beginCell().endCell()],
            ['16 bits', beginCell().storeUint(0xabcd, 16).endCell()],
            ['0 bits + a stray ref', beginCell().storeRef(beginCell().endCell()).endCell()],
        ] as const) {
            const collBefore = await bal(s.bc, s.collection);
            const r = await alice.send({ to: s.collection, value: GRAM('1'), body, bounce: false });
            const kept = (await bal(s.bc, s.collection)) - collBefore;
            console.log(`[F4] ${label}: exit ${exitOf(r, s.collection)}, kept ${g(kept)}`);
            expect(exitOf(r, s.collection)).toBe(0);
            expect(rejectionReason(r, alice.address)).toBeNull();
            expect(kept).toBeGreaterThan(GRAM('0.99'));
        }
    });

    it('F5 — the reason code matches the registrar\'s, so one error map covers both doors', async () => {
        const body = beginCell().storeUint(ITEM_SETRECORD, 32).storeUint(0, 64).endCell();
        const rc = await alice.send({ to: s.collection, value: GRAM('0.3'), body, bounce: false });
        const rr = await alice.send({ to: s.registrar, value: GRAM('0.3'), body, bounce: false });
        console.log(`[F5] same body at the collection -> ${rejectionReason(rc, alice.address)}, ` +
            `at the registrar -> ${rejectionReason(rr, alice.address)} (both ERR_UNKNOWN_OP = 465)`);
        expect(rejectionReason(rc, alice.address)).toBe(E.UNKNOWN_OP);
        expect(rejectionReason(rr, alice.address)).toBe(E.UNKNOWN_OP);
    });

    it('F6 [control] — a KNOWN op with a bad sender still throws its own code, not 465', async () => {
        // The refund arm must not swallow authorisation failures: those are still
        // asserts, and they still carry the code an integrator maps.
        const mallory = await s.bc.treasury('mallory');
        const r = await mallory.send({ to: s.collection, value: GRAM('0.3'),
            body: N.changeAdminBody(mallory.address) });
        console.log(`[F6] ChangeAdmin from a stranger: exit ${exitOf(r, s.collection)} (401, not 465)`);
        expect(exitOf(r, s.collection)).toBe(E.NOT_ADMIN);
        expect(rejectionReason(r, mallory.address)).toBeNull();
    });
});
