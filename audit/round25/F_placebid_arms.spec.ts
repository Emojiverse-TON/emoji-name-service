// R25-F. PlaceBid is the largest single payment in the system. Prove every
// refusal arm returns the money to a BOUNCE-STRIPPING wallet, and that the
// escrow ledger never moves on a refusal.
import { describe, it, expect } from 'vitest';
import { toNano, beginCell, Address } from '@ton/core';
import { rig, start, bid, exitTo, getNum, valueTo, regNameHash, placeBidBody,
         NOW0, balanceOf } from './_a';
import { internal } from '@ton/sandbox';

const S = '🦄';
const D = 86400;
const BIDV = toNano('150');

describe('R25-F — every PlaceBid refusal arm refunds a non-bounceable bidder', () => {
    it('F1. bad body / no auction / ended / too low — all refunded, escrow unmoved', async () => {
        const r = await rig({ deployValue: '5' });
        const alice = await r.bc.treasury('alice', { balance: toNano('100000') });
        const bob = await r.bc.treasury('bob', { balance: toNano('100000') });
        await start(r, S, toNano('150'));

        // (a) truncated body on a KNOWN opcode
        const shortBody = beginCell().storeUint(0x41, 32).storeUint(0, 64).endCell();
        const a = await bob.send({ to: r.reg, value: BIDV, body: shortBody, bounce: false });
        console.log('F1a truncated body -> ', exitTo(a, r.reg), ' returned', valueTo(a, bob.address));
        expect(exitTo(a, r.reg)).toBe(468);
        expect(valueTo(a, bob.address) > toNano('149.9')).toBe(true);

        // (b) no such auction
        const b = await bob.send({ to: r.reg, value: BIDV, body: placeBidBody(regNameHash('🐉')), bounce: false });
        console.log('F1b no auction    -> ', exitTo(b, r.reg), ' returned', valueTo(b, bob.address));
        expect(exitTo(b, r.reg)).toBe(429);
        expect(valueTo(b, bob.address) > toNano('149.9')).toBe(true);

        // (c) under the floor
        const c = await bob.send({ to: r.reg, value: toNano('149'), body: placeBidBody(regNameHash(S)), bounce: false });
        console.log('F1c below floor   -> ', exitTo(c, r.reg), ' returned', valueTo(c, bob.address));
        expect(exitTo(c, r.reg)).toBe(432);
        expect(valueTo(c, bob.address) > toNano('148.9')).toBe(true);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(0n);

        // (d) below the +5% raise after a real bid
        expect(exitTo(await bid(r, alice, S, BIDV), r.reg)).toBe(0);
        const d = await bob.send({ to: r.reg, value: toNano('157.4'), body: placeBidBody(regNameHash(S)), bounce: false });
        console.log('F1d below +5%     -> ', exitTo(d, r.reg), ' returned', valueTo(d, bob.address));
        expect(exitTo(d, r.reg)).toBe(432);
        expect(valueTo(d, bob.address) > toNano('157.3')).toBe(true);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(BIDV);

        // (e) auction already over
        r.bc.now = NOW0 + D + 1;
        const e = await bob.send({ to: r.reg, value: toNano('200'), body: placeBidBody(regNameHash(S)), bounce: false });
        console.log('F1e ended         -> ', exitTo(e, r.reg), ' returned', valueTo(e, bob.address));
        expect(exitTo(e, r.reg)).toBe(430);
        expect(valueTo(e, bob.address) > toNano('199.9')).toBe(true);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(BIDV);
    });

    it('F2. a MASTERCHAIN bidder is refused and refunded (R16V-1), escrow unmoved', async () => {
        const r = await rig({ deployValue: '5' });
        await start(r, S, toNano('150'));
        const mc = new Address(-1, Buffer.alloc(32, 9));
        const before = await balanceOf(r.bc, r.reg);
        const res = await r.bc.sendMessage(internal({
            from: mc, to: r.reg, value: BIDV, body: placeBidBody(regNameHash(S)), bounce: false }));
        console.log('F2 masterchain bid ->', exitTo(res, r.reg), ' returned', valueTo(res, mc));
        expect(exitTo(res, r.reg)).toBe(461);   // ERR_BAD_PARTNER_WC
        expect(valueTo(res, mc) > toNano('149.9')).toBe(true);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(0n);
    });

    it('F3. a CONTRACT bidder that re-bids on OutbidNotification cannot corrupt the ledger', async () => {
        // On TON a send is an ACTION, executed after the compute phase commits, so
        // the "callback" is a fresh transaction against already-saved state. Drive
        // the tightest version of it: alternating bids with no gap.
        const r = await rig({ deployValue: '5' });
        const a = await r.bc.treasury('a', { balance: toNano('10000000') });
        const b = await r.bc.treasury('b', { balance: toNano('10000000') });
        await start(r, S, toNano('150'));
        let high = toNano('150');
        await bid(r, a, S, high);
        let leader: any = a;
        for (let i = 0; i < 12; i++) {
            const next = high + high * 500n / 10000n + 1n;
            const ch = leader === a ? b : a;
            const res = await bid(r, ch, S, next);
            expect(exitTo(res, r.reg)).toBe(0);
            expect(valueTo(res, leader.address)).toBe(high);
            high = next; leader = ch;
            expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(high);
            expect(await balanceOf(r.bc, r.reg) >= high).toBe(true);
        }
        console.log('F3 after 12 alternating outbids: escrow ==', (await getNum(r.bc, r.reg, 'totalEscrowedBids')).toString());
    });
});
