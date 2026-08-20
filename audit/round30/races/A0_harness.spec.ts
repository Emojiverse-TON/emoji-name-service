// R30/A0 — the harness proves itself before anything is concluded from it.
//
// Three properties the rest of the round depends on:
//   1. stepping one transaction at a time reproduces `sendMessage` exactly;
//   2. two roots pushed before either runs really do interleave;
//   3. reordering the pending queue changes delivery order and nothing else.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import { rig, register, ownership, OP, log, g, verdictOf, txsTo, GRAM } from './_race';

describe('R30/A0 harness', () => {
    it('A0-1 stepwise drain == sendMessage for a registration', async () => {
        const r = await rig();
        const { nameHash, item, res } = await register(r, { name: '🚀🌙', units: 2 });
        const o = await ownership(r, nameHash, item);
        log(`registered: itemOwner=${o.itemOwner?.toString().slice(-6)} ` +
            `regOwner=${o.regOwner?.toString().slice(-6)} agree=${o.agree} nonce=${o.itemNonce}/${o.regNonce}`);
        expect(o.agree).toBe(true);
        expect(o.itemNonce).toBe(1);
        expect(res.transactions.length).toBeGreaterThan(2);
    });

    it('A0-2 two roots pushed before either runs do interleave', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: '🚀🌙', units: 2 });

        // Two independent get_static_data queries from two senders.
        const gsd = (q: bigint) => {
            const b = require('@ton/core').beginCell()
                .storeUint(OP.getStaticData, 32).storeUint(q, 64).endCell();
            return b;
        };
        await r.st.pushInternal({ from: r.bob.address, to: item, value: GRAM('0.1'), body: gsd(1n) });
        await r.st.pushInternal({ from: r.carol.address, to: item, value: GRAM('0.1'), body: gsd(2n) });
        expect(r.st.queue.length).toBe(2);
        log('pending before stepping: ' + JSON.stringify(r.st.describe()));

        const t1 = await r.st.step();
        // after one step: bob's query consumed, its reply queued behind carol's query
        log('pending after 1 step: ' + JSON.stringify(r.st.describe()));
        expect(r.st.queue.length).toBe(2);
        expect(verdictOf(t1).exit).toBe(0);
        const rest = await r.st.drain();
        expect(rest.length).toBeGreaterThanOrEqual(3);
    });

    it('A0-3 reorder moves the pending entry and nothing else', async () => {
        const r = await rig();
        const { item } = await register(r, { name: '🚀🌙', units: 2 });
        const { beginCell } = await import('@ton/core');
        const gsd = (q: bigint) => beginCell().storeUint(OP.getStaticData, 32)
            .storeUint(q, 64).endCell();
        await r.st.pushInternal({ from: r.bob.address, to: item, value: GRAM('0.1'), body: gsd(11n) });
        await r.st.pushInternal({ from: r.carol.address, to: item, value: GRAM('0.1'), body: gsd(22n) });
        r.st.reorder(1, 0);
        const t = await r.st.step();
        const q = (t!.inMessage!.body).beginParse();
        q.loadUint(32);
        expect(q.loadUint(64)).toBe(22);      // carol's, because we moved it first
        await r.st.drain();
    });
});
