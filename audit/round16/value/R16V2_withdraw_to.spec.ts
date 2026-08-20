// R16/value — FINDING R16V-2 (informational): WithdrawFees carries a `to`
// address on the wire and in the wrapper, and the handler never reads it.
//   struct (0x00000004) WithdrawFees { queryId; amount: coins; to: address }
//   ... dest: st.cfg().feeDestination
// Every test in the suite passes `admin.address` for `to`, which is also the
// fixture's feeDestination, so the divergence has never been observable.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import { rig, exitTo, sentFromTo, getInt, g } from './_lib';
import { withdrawFeesBody, setFeeDestinationBody } from '../../../wrappers/EmojiRegistrarV4';

describe('R16V-2 — WithdrawFees.to is decoded and discarded', () => {
    it('the money goes to feeDestination, never to `to`', async () => {
        const r = await rig({ fund: '20' });
        const treasury = await r.bc.treasury('cold');
        const payout = await r.bc.treasury('payout');
        // operator rotates the payout target, as SetFeeDestination is for
        expect(exitTo(await r.admin.send({ to: r.reg, value: toNano('0.2'),
            body: setFeeDestinationBody(payout.address) }), r.reg)).toBe(0);

        const free = await getInt(r.bc, r.reg, 'freeBalance');
        const amount = free - 10_000_000n;   // O-10 headroom
        // operator asks for the money to go to a cold wallet
        const res = await r.admin.send({ to: r.reg, value: toNano('0.2'),
            body: withdrawFeesBody(amount, treasury.address) });
        const toCold = sentFromTo(res, r.reg, treasury.address);
        const toPayout = sentFromTo(res, r.reg, payout.address);
        console.log(`[R16V-2] WithdrawFees(${g(amount)}, cold) -> exit ${exitTo(res, r.reg)}; `
            + `cold wallet received ${g(toCold)}, feeDestination received ${g(toPayout)}`);
        expect(exitTo(res, r.reg)).toBe(0);
        expect(toCold).toBe(0n);          // the named destination gets nothing
        // it all goes to feeDestination, less the forward fee (V7_FINDINGS: the
        // send is IGNORE_ERRORS only, so the fwd fee is the admin's own cost)
        expect(toPayout).toBeGreaterThan(amount - 1_000_000n);
        expect(toPayout).toBeLessThanOrEqual(amount);
    });
});
