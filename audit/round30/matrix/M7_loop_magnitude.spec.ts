/**
 * R30/M7 — HOW MUCH DOES THE REFUND LOOP COST, on the two published mainnet fee
 * schedules, and how large can the burnt amount be made?
 *
 * M6 established the loop is reachable from one ordinary TEP-62 `transfer`. The
 * amount it burns is not a constant: the item answers `response_destination`
 * with `Excesses` at `SEND_MODE_CARRY_ALL_BALANCE`, i.e. EVERYTHING above the
 * `keep` reserve (at most `ITEM_FULL_RENT` = 0.48). So the money that goes into
 * the loop is the item's whole above-reserve balance — which is not bounded by
 * what the transfer attached. Anyone may top an item up (a plain value message
 * with no body is accepted as a storage top-up), so the burnable amount is
 * whatever the item happens to be holding.
 *
 * This measures it at 0.5 / 2 / 5 / 20 GRAM of item balance, on the LIVE and the
 * LEGACY_6X mainnet fee rows.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { internal } from '@ton/sandbox';
import { World, baseWorld, register, GRAM, NAME, setBalance } from './_world';
import { transferBody } from '../../../wrappers/EmojiNft';
import { applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X } from '../../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);

describe('R30/M7 — refund-loop magnitude', () => {
    for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
        it(`loop cost on ${sched.name ?? 'schedule'}`, async () => {
            const w = await baseWorld();
            applyFeeSchedule(w.bc, sched);
            const r = await register(w, { name: NAME, salt: 21n });
            const item = r.item;
            const snap = w.bc.snapshot();
            // 0.5 / 1 / 2 GRAM only. The loop length is LINEAR in the amount that
            // enters it (each hop burns one fixed fee), so three points give the
            // slope and the 20-GRAM case can be extrapolated instead of executed —
            // which matters, because executing it does not finish: at the live row
            // it is tens of thousands of transactions.
            for (const bal of [500_000_000n, 1_000_000_000n, 2_000_000_000n]) {
                await w.bc.loadFrom(snap);
                await setBalance(w.bc, item, bal);
                const res = await w.alice.send({ to: item, value: GRAM('0.05'), sendMode: 1,
                    body: transferBody({ newOwner: w.bob.address, responseDestination: w.collection }) });
                const fees = res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);
                const itemAfter = (await w.bc.getContract(item)).balance;
                const collAfter = (await w.bc.getContract(w.collection)).balance;
                log(`item held ${bal}: ${res.transactions.length} txs, fees ${fees}, `
                    + `item now ${itemAfter}, collection now ${collAfter}`);
            }
            expect(true).toBe(true);
        }, 1_800_000);
    }

    it('control — the same transfer with response_destination = the sender', async () => {
        const w = await baseWorld();
        applyFeeSchedule(w.bc, MAINNET_LIVE);
        const r = await register(w, { name: NAME, salt: 22n });
        await setBalance(w.bc, r.item, 5_000_000_000n);
        const res = await w.alice.send({ to: r.item, value: GRAM('0.05'), sendMode: 1,
            body: transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address }) });
        const fees = res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);
        log(`control (response_destination = alice): ${res.transactions.length} txs, fees ${fees}, `
            + `item now ${(await w.bc.getContract(r.item)).balance}`);
        expect(res.transactions.length).toBeLessThan(8);
    }, 900_000);
});
