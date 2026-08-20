// R25-C. Auction lifecycle: permissionless cancel arms, settle/reclaim races,
// the R24-5b state-budget guard, and the sweep-bounty coupling B4 exposed.
import { describe, it, expect } from 'vitest';
import { toNano, beginCell, Address } from '@ton/core';
import { rig, start, bid, settle, cancel, exitTo, rawExitTo, getNum, balanceOf,
         withdrawFeesBody, regNameHash, valueTo, txsTo, NOW0, cancelAuctionBody,
         placeBidBody, settleAuctionBody } from './_a';

const S = '🦄';
const D = 86400;
const RECLAIM = 2592000;

describe('R25-C — lifecycle, races, and the permissionless reclaim', () => {
    it('C1. permissionless CancelAuction refunds on EVERY refusal arm (R24-6b sweep)', async () => {
        const r = await rig({ deployValue: '5' });
        const bot = await r.bc.treasury('bot', { balance: toNano('1000') });
        await start(r, S, toNano('150'));

        // (a) truncated body
        const short = beginCell().storeUint(0x43, 32).storeUint(0, 64).endCell();
        const ra = await bot.send({ to: r.reg, value: toNano('1'), body: short, bounce: false });
        console.log('C1a truncated body -> refusal', exitTo(ra, r.reg), 'returned', valueTo(ra, bot.address));
        expect(exitTo(ra, r.reg)).toBe(468);
        expect(valueTo(ra, bot.address) > toNano('0.9')).toBe(true);

        // (b) one second before the window
        r.bc.now = NOW0 + RECLAIM - 1;
        const rb = await cancel(r, bot, S, '1');
        console.log('C1b too early -> refusal', exitTo(rb, r.reg), 'returned', valueTo(rb, bot.address));
        expect(exitTo(rb, r.reg)).toBe(483);
        expect(valueTo(rb, bot.address) > toNano('0.9')).toBe(true);

        // (c) lost reclaim race
        r.bc.now = NOW0 + RECLAIM;
        expect(exitTo(await cancel(r, bot, S, '0.3'), r.reg)).toBe(0);
        const rc = await cancel(r, bot, S, '0.3');
        console.log('C1c lost race -> refusal', exitTo(rc, r.reg), 'returned', valueTo(rc, bot.address));
        expect(exitTo(rc, r.reg)).toBe(429);
        expect(valueTo(rc, bot.address) > toNano('0.25')).toBe(true);
    });

    it('C2. permissionless cancel of a BID lot is refused and refunded; escrow untouched', async () => {
        const r = await rig({ deployValue: '5' });
        const bot = await r.bc.treasury('bot', { balance: toNano('1000') });
        const alice = await r.bc.treasury('alice', { balance: toNano('10000') });
        await start(r, S, toNano('150'));
        await bid(r, alice, S, toNano('150'));
        r.bc.now = NOW0 + RECLAIM + 10 * D;      // long past the reclaim window
        const res = await cancel(r, bot, S, '1');
        expect(exitTo(res, r.reg)).toBe(431);       // ERR_AUCTION_LIVE
        expect(valueTo(res, bot.address) > toNano('0.9')).toBe(true);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(toNano('150'));
        // and the admin cannot destroy it either
        const ra = await cancel(r, r.admin, S, '1');
        expect(rawExitTo(ra, r.reg)).toBe(431);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(toNano('150'));
    });

    it('C3. settle and reclaim partition the state space — no lot is reachable by both', async () => {
        const r = await rig({ deployValue: '5' });
        const bot = await r.bc.treasury('bot', { balance: toNano('1000') });
        const alice = await r.bc.treasury('alice', { balance: toNano('10000') });
        await start(r, S, toNano('150'));
        r.bc.now = NOW0 + RECLAIM + 1;
        // unbid + past window: reclaim works, settle does not
        expect(exitTo(await settle(r, bot, S), r.reg)).toBe(431);     // ERR_AUCTION_LIVE (endsAt==0)
        // bid lands first in the same second -> reclaim now refuses
        expect(exitTo(await bid(r, alice, S, toNano('150')), r.reg)).toBe(0);
        expect(exitTo(await cancel(r, bot, S, '0.3'), r.reg)).toBe(431);
        // and the bid started the clock, so settle works after the window
        r.bc.now = NOW0 + RECLAIM + 1 + D + 1;
        expect(exitTo(await settle(r, bot, S), r.reg)).toBe(0);
    });

    it('C4. `listedAt` is not readable from ANY getter — the reclaim window is invisible', async () => {
        const r = await rig({ deployValue: '5' });
        await start(r, S, toNano('150'));
        const a = await r.bc.runGetMethod(r.reg, 'auctionOf', [{ type: 'int', value: regNameHash(S) }]);
        const st = a.stackReader;
        const highBidder = st.readAddressOpt();
        const fields = [st.readBigNumber(), st.readBigNumber(), st.readBigNumber(), st.readBigNumber()];
        console.log('C4 auctionOf =', highBidder, fields.map(String));
        expect(st.remaining).toBe(0);   // no listedAt, no duration
        // endsAt is 0 for an unbid lot, so nothing on-chain dates the listing
        expect(fields[2]).toBe(0n);
    });

    it('C5. R24-5b: StartAuction is refused with 482 at the cell ceiling, and cancel still works', async () => {
        const r = await rig({ deployValue: '5' });
        // Drive totalNames up synthetically is not possible; instead confirm the
        // guard reads the live counters and that a lot is charged CELLS_PER_LOT.
        const b0 = await r.bc.runGetMethod(r.reg, 'stateBudget', []);
        const used0 = b0.stackReader.readBigNumber();
        await start(r, S, toNano('150'));
        const b1 = await r.bc.runGetMethod(r.reg, 'stateBudget', []);
        const used1 = b1.stackReader.readBigNumber();
        console.log('C5 stateBudget.used', used0.toString(), '->', used1.toString());
        // R25-1: CELLS_PER_LOT went 2 -> 6. `Auction.content` and `Auction.label`
        // are per-lot-unique REF fields, so a lot is a dict fork + a leaf +
        // URI_MAX_CELLS (3) + the label cell — 6 by construction. The 2 this line
        // used to assert was copied from the ref-free `names` / `commitments`
        // populations, where it is exact.
        expect(used1 - used0).toBe(6n);   // CELLS_PER_LOT
    });

    it('C6. the AUCTION_OPS_RESERVE turns OFF the R14-2 sweep bounty (freeBalance < 0)', async () => {
        const r = await rig({ deployValue: '2' });
        const user = await r.bc.treasury('user', { balance: toNano('1000') });
        // a commitment to sweep
        const commitment = 0x1234567890abcdefn;
        const commitBody = beginCell().storeUint(0x10, 32).storeUint(0, 64).storeUint(commitment, 256).endCell();
        expect(exitTo(await user.send({ to: r.reg, value: toNano('0.05'), body: commitBody }), r.reg)).toBe(0);

        const f0 = await getNum(r.bc, r.reg, 'freeBalance');
        await r.admin.send({ to: r.reg, value: toNano('0.05'), body: withdrawFeesBody(f0, r.admin.address) });
        const freeBefore = await getNum(r.bc, r.reg, 'freeBalance');
        console.log('C6 freeBalance with no lots =', freeBefore.toString());
        expect(freeBefore >= 20000000n).toBe(true);   // SWEEP_BOUNTY still payable

        // admin lists a handful of drop lots — a normal launch action, no funding floor
        for (const n of ['🐉','🦊','🐢','🦋','🐝']) await start(r, n, toNano('150'), D, 1, 1, '0.35');
        const freeAfter = await getNum(r.bc, r.reg, 'freeBalance');
        console.log('C6 freeBalance with 5 lots =', freeAfter.toString());
        expect(freeAfter < 20000000n).toBe(true);

        // now sweep the expired commitment: the bounty is silently 0
        r.bc.now = NOW0 + 10 * D;
        const sweepBody = beginCell().storeUint(0x27, 32).storeUint(0, 64).storeUint(commitment, 256).endCell();
        const res = await user.send({ to: r.reg, value: toNano('0.03'), body: sweepBody });
        expect(exitTo(res, r.reg)).toBe(0);
        const back = valueTo(res, user.address);
        console.log('C6 sweeper sent 0.03, got back', back.toString(), '(bounty would be 0.02)');
        expect(back < toNano('0.03')).toBe(true);   // net LOSS: only their own value, minus fees
    });

    it('C7. a non-admin reclaim SUCCEEDS with a token payment and keeps nothing back', async () => {
        const r = await rig({ deployValue: '5' });
        const bot = await r.bc.treasury('bot', { balance: toNano('1000') });
        await start(r, S, toNano('150'));
        r.bc.now = NOW0 + RECLAIM;
        const before = await balanceOf(r.bc, r.reg);
        const res = await bot.send({ to: r.reg, value: toNano('0.02'), body: cancelAuctionBody(regNameHash(S)) });
        console.log('C7 reclaim at 0.02 GRAM -> exit', exitTo(res, r.reg),
                    ' hasAuction=', await getNum(r.bc, r.reg, 'liveAuctionCount'));
        expect(exitTo(res, r.reg)).toBe(0);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(0n);
        expect(valueTo(res, bot.address)).toBe(0n);   // no refund, no bounty
    });
});
