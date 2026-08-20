// R25-B. Escrow solvency: can the admin reach bidder money, and can the ledger drift?
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import { rig, start, bid, settle, cancel, exitTo, rawExitTo, getNum, balanceOf,
         withdrawFeesBody, regNameHash, valueTo, NOW0 } from './_a';

const S = '🦄';
const D = 86400;

async function snap(r: any) {
    return {
        bal: await balanceOf(r.bc, r.reg),
        escrow: await getNum(r.bc, r.reg, 'totalEscrowedBids'),
        lots: await getNum(r.bc, r.reg, 'liveAuctionCount'),
        free: await getNum(r.bc, r.reg, 'freeBalance'),
    };
}

describe('R25-B — escrow solvency and the withdrawal reserve', () => {
    it('B1. WithdrawFees can never reach escrowed bid money (drained at every step)', async () => {
        const r = await rig({ deployValue: '5' });
        const alice = await r.bc.treasury('alice', { balance: toNano('100000') });
        const bob = await r.bc.treasury('bob', { balance: toNano('100000') });

        const drain = async (tag: string) => {
            const free = await getNum(r.bc, r.reg, 'freeBalance');
            if (free > 0n) {
                const res = await r.admin.send({ to: r.reg, value: toNano('0.05'),
                    body: withdrawFeesBody(free, r.admin.address) });
                expect(exitTo(res, r.reg)).toBe(0);
            }
            const s = await snap(r);
            console.log(`B1 ${tag}: bal=${s.bal} escrow=${s.escrow} lots=${s.lots} free=${s.free}`);
            // SOLVENCY INVARIANT: the contract must always hold at least the escrow
            expect(s.bal >= s.escrow).toBe(true);
            return s;
        };

        await drain('deploy');
        await start(r, S, toNano('150'));
        await drain('listed');
        await bid(r, alice, S, toNano('150'));
        await drain('bid1');
        await bid(r, bob, S, toNano('160'));
        await drain('bid2 (alice outbid)');
        await bid(r, alice, S, toNano('200'));
        await drain('bid3 (bob outbid)');
        r.bc.now = NOW0 + D + 1;
        expect(exitTo(await settle(r, bob, S), r.reg)).toBe(0);
        const s = await drain('settled');
        expect(s.escrow).toBe(0n);
        expect(s.lots).toBe(0n);
    });

    it('B2. R13-3 regression: outbid refunds stay WHOLE with the float stripped each round', async () => {
        const r = await rig({ deployValue: '5' });
        const alice = await r.bc.treasury('alice', { balance: toNano('10000000') });
        const bob = await r.bc.treasury('bob', { balance: toNano('10000000') });
        await start(r, S, toNano('150'));
        // strip everything the admin is allowed to take
        const free0 = await getNum(r.bc, r.reg, 'freeBalance');
        if (free0 > 0n) await r.admin.send({ to: r.reg, value: toNano('0.05'), body: withdrawFeesBody(free0, r.admin.address) });

        let high = toNano('150');
        let owed = 0n;
        await bid(r, alice, S, high);
        let leader: any = alice;
        for (let i = 0; i < 45; i++) {
            const next = high + (high * 500n / 10000n) + 1n;
            const challenger = leader === alice ? bob : alice;
            const res = await bid(r, challenger, S, next);
            expect(exitTo(res, r.reg)).toBe(0);
            const got = valueTo(res, leader.address);
            if (got < high) {
                console.log(`B2 SHORT REFUND at cycle ${i}: owed ${high} got ${got}`);
            }
            expect(got).toBe(high);     // F-3: made whole, PAY_FEES_SEPARATELY
            high = next; leader = challenger;
            // and strip the float again every round
            const f = await getNum(r.bc, r.reg, 'freeBalance');
            if (f > 0n) await r.admin.send({ to: r.reg, value: toNano('0.05'), body: withdrawFeesBody(f, r.admin.address) });
            const bal = await balanceOf(r.bc, r.reg);
            const esc = await getNum(r.bc, r.reg, 'totalEscrowedBids');
            expect(bal >= esc).toBe(true);
        }
        const bal = await balanceOf(r.bc, r.reg);
        const esc = await getNum(r.bc, r.reg, 'totalEscrowedBids');
        console.log(`B2 after 45 outbid cycles: bal=${bal} escrow=${esc} surplus=${bal - esc}`);
    });

    it('B3. escrowedTotal equals the sum of live high bids after a randomised lifecycle', async () => {
        const r = await rig({ deployValue: '5' });
        const names = ['🦄', '🐉', '🦊', '🐢', '🦋'];
        const who = [await r.bc.treasury('a', { balance: toNano('1000000') }),
                     await r.bc.treasury('b', { balance: toNano('1000000') })];
        const expected: Record<string, bigint> = {};
        for (const n of names) { await start(r, n, toNano('150')); }
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(5n);
        // bid on 3 of them
        for (let i = 0; i < 3; i++) {
            await bid(r, who[i % 2], names[i], toNano(String(150 + i * 10)));
            expected[names[i]] = toNano(String(150 + i * 10));
        }
        let sum = Object.values(expected).reduce((a, b) => a + b, 0n);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(sum);
        // outbid one
        await bid(r, who[1], names[0], toNano('200'));
        sum = sum - expected[names[0]] + toNano('200'); expected[names[0]] = toNano('200');
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(sum);
        // cancel an unbid one (admin)
        expect(exitTo(await cancel(r, r.admin, names[4]), r.reg)).toBe(0);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(sum);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(4n);
        // settle one
        r.bc.now = NOW0 + D + 1;
        expect(exitTo(await settle(r, who[0], names[1]), r.reg)).toBe(0);
        sum -= expected[names[1]];
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(sum);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(3n);
    });

    it('B4. StartAuction has NO funding floor — what does that do to freeBalance?', async () => {
        const r = await rig({ deployValue: '1' });
        console.log('B4 free before:', (await getNum(r.bc, r.reg, 'freeBalance')).toString());
        // list 12 lots at the cheapest value the admin can send
        const names = ['🦄','🐉','🦊','🐢','🦋','🐝','🐙','🦜','🐬','🦩','🐿','🦔'];
        for (const n of names) {
            const res = await start(r, n, toNano('150'), D, 1, 1, '0.35');
            expect(exitTo(res, r.reg)).toBe(0);
        }
        const free = await getNum(r.bc, r.reg, 'freeBalance');
        const bal = await balanceOf(r.bc, r.reg);
        console.log('B4 after 12 lots: bal =', bal.toString(), ' free =', free.toString(),
                    ' reserve demanded =', (12n * 500000000n).toString());
        // the 0.5 GRAM/lot reserve is notional: nothing made the admin fund it
        expect(free < 0n).toBe(true);
    });
});
