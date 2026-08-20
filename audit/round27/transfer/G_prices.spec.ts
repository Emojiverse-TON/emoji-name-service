// R27-G · the numbers the report quotes for the rescue cost of a name.
import { describe, it } from 'vitest';
import { rig, getInt, g, log } from './_t27';

describe('R27-G · what rescuing a name costs', () => {
    it('G1 · the register / renew schedule, per tier', async () => {
        const R = await rig();
        log('  tier (emoji)   register 1y      renew 1y        renew 5y');
        for (const u of [1, 2, 3, 4, 5, 6, 7]) {
            const reg = await getInt(R.bc, R.registrar, 'priceRegister', [BigInt(u), 1n]);
            const r1 = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(u), 1n]);
            const r5 = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(u), 5n]);
            log(`  ${u}              ${g(reg).padEnd(16)} ${g(r1).padEnd(15)} ${g(r5)}`);
        }
        log('  (+ 0.078 ops on every renewal, unpublished — see D1)');
    }, 600_000);
});
