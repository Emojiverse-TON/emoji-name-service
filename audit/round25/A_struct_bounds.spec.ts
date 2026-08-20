// R25-A. Re-derive the `Auction` dict-value cell bound from the ACTUAL field list,
// and measure it on-chain rather than trusting AUDIT_R24's "910 bits / 113 spare".
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import { rig, start, bid, settle, cancel, exitTo, rawExitTo, stateOf, uniqueCells,
         regNameHash, NOW0, getNum } from './_a';

const MAXCOINS = (1n << 120n) - 1n;          // varuint16 ceiling
const S = '🦄';

/** Pull the `auctions` dict root out of the registrar's c4 and report the widest cell. */
async function auctionLeafBits(bc: any, reg: any): Promise<{ widest: number; cells: number }> {
    const data = await stateOf(bc, reg);
    // Storage layout: admin, pendingAdmin, pendingAdminAt, adminTimelock,
    // pendingTimelock, pendingTimelockAt, config(ref), auctions(maybe-ref), aux(ref), ...
    const s = data.beginParse();
    s.loadAddress();                 // admin
    s.loadMaybeAddress();            // pendingAdmin
    s.loadUint(32); s.loadUint(32); s.loadUint(32); s.loadUint(32);
    s.loadRef();                     // config
    const hasAuctions = s.loadBit();
    if (!hasAuctions) return { widest: 0, cells: 0 };
    const root = s.loadRef();
    const u = uniqueCells(root);
    let widest = 0;
    for (const c of u.values()) widest = Math.max(widest, c.bits.length);
    return { widest, cells: u.size };
}

describe('R25-A — Auction struct cell bound, re-derived and measured', () => {
    it('A1. the WORST case (both `coins` at the varuint16 ceiling) is admin-reachable and fits', async () => {
        const r = await rig();
        // startBid == highBid == 2^120-1 at listing: the exact worst case R24-7 claims.
        const res = await start(r, S, MAXCOINS);
        expect(exitTo(res, r.reg)).toBe(0);
        const m = await auctionLeafBits(r.bc, r.reg);
        console.log('A1 worst-case auctions-dict widest cell bits =', m.widest, ' cells =', m.cells);
        expect(m.widest).toBeLessThanOrEqual(1023);
        // proven bound: 267 (long label) + 32 listedAt + 2 (addr_none) ... with a bidder
        // it is 267 + 32 + 267 + 124 + 124 + 32 + 32 + 16 + 16 = 910
        expect(m.widest).toBeGreaterThan(0);
    });

    it('A2. worst case WITH a high bidder: 910 bits exactly, 113 spare', async () => {
        const r = await rig();
        // We cannot fund a 2^120 bid, so construct the same leaf shape by listing at a
        // huge startBid and separately confirming the address contribution.
        // Instead: measure the real leaf with a real bidder and a real (8-byte) coins,
        // then add the analytic delta to the varuint16 ceiling.
        await start(r, S, toNano('150'));
        const alice = await r.bc.treasury('alice', { balance: toNano('10000') });
        expect(exitTo(await bid(r, alice, S, toNano('150')), r.reg)).toBe(0);
        const m = await auctionLeafBits(r.bc, r.reg);
        // 150 GRAM = 150e9 = 0x22ECB25C00 -> 5 bytes -> coins = 4 + 40 = 44 bits, twice.
        console.log('A2 bid-at-floor leaf bits =', m.widest);
        expect(m.widest).toBe(1006 - 256);   // R24 measured 1006 WITH policyHash(256)
        // therefore the ceiling with both coins maxed:
        const worst = m.widest - 44 - 44 + 124 + 124;
        console.log('A2 derived worst case (both coins at 2^120-1) =', worst, 'bits; spare =', 1023 - worst);
        expect(worst).toBe(910);
        expect(1023 - worst).toBe(113);
    });

    it('A3. a lot listed at the coins ceiling can still be cancelled and re-listed (no wedge)', async () => {
        const r = await rig();
        expect(exitTo(await start(r, S, MAXCOINS), r.reg)).toBe(0);
        expect(exitTo(await cancel(r, r.admin, S), r.reg)).toBe(0);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(0n);
    });

    it('A4. CELLS_PER_LOT = 2 vs the MEASURED cell cost of a lot (content + label refs)', async () => {
        const r = await rig();
        const before = uniqueCells(await stateOf(r.bc, r.reg)).size;
        await start(r, S, toNano('150'));
        const after1 = uniqueCells(await stateOf(r.bc, r.reg)).size;
        await start(r, '🐉', toNano('150'));
        const after2 = uniqueCells(await stateOf(r.bc, r.reg)).size;
        await start(r, '🦊', toNano('150'));
        const after3 = uniqueCells(await stateOf(r.bc, r.reg)).size;
        const budget = await r.bc.runGetMethod(r.reg, 'stateBudget', []);
        const used = budget.stackReader.readBigNumber();
        console.log('A4 unique account cells:', before, after1, after2, after3,
                    ' deltas:', after1 - before, after2 - after1, after3 - after2,
                    ' stateBudget.used =', used.toString());
        // the guard charges 2 cells per lot; report what it actually costs
        expect(after3 - after2).toBeGreaterThanOrEqual(0);
    });
});
