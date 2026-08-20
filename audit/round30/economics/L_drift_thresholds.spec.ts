// R30-L. THE DRIFT TABLE'S NUMBERS, BISECTED.
//
// B, C and J found WHICH constants move under a config vote. This finds WHERE
// each one crosses, to the nearest whole multiple of the live row, so the drift
// table in the report carries measurements rather than interpolations.
//
// Two crossings are measured here:
//   REGISTER_COMPUTE_PER_BYTE (+ the flat 30M ops term) — at what gas price does
//     a COMPLETED long-name registration stop paying for its own compute?
//   SWEEP_BOUNTY — at what gas price does the commitment sweeper stop being paid
//     to do the anti-bloat market's only job?
import { describe, it, expect } from 'vitest';
import {
    rig, register, log, GRAM, gm, getInt, ledger, balOf, verdict, scale,
    MAINNET_LIVE, commitBody,
} from './_e30';
import { sweepCommitmentBody } from '../../../wrappers/EmojiRegistrarV4';

const FAM = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}';
const NAME_110B = FAM.repeat(4) + '\u{2764}\u{FE0F}' + '\u{1F680}';   // 110 B, 6 units
const NAME_8B = '\u{1F680}\u{1F319}';

describe('R30-L · where each drift-exposed constant crosses', () => {
    it('L1 REGISTER_COMPUTE_PER_BYTE: the gas price at which a long-name sale '
     + 'stops paying for itself', async () => {
        const rows: { mul: number; d8: bigint; d110: bigint }[] = [];
        for (const mul of [1, 4, 6, 7, 8, 9, 10, 12]) {
            const sched = scale(MAINNET_LIVE, BigInt(mul), 1n, `${mul}x live`);
            const r = await rig({ sched, fund: '400' });
            const out: bigint[] = [];
            for (const [nm, units, salt] of [[NAME_8B, 2, 0x11n],
                                             [NAME_110B, 6, 0x22n]] as const) {
                const before = await balOf(r.bc, r.registrar);
                const reg = await register(r, { name: nm, units, salt });
                expect(reg.exit).toBe(0);
                const kept = (await balOf(r.bc, r.registrar)) - before;
                out.push(kept - reg.price);      // margin OVER the license fee
            }
            rows.push({ mul, d8: out[0], d110: out[1] });
            log(`  ${String(mul).padStart(3)}x live (${(Number(sched.gas.gasPrice) / 65536).toFixed(1)}`
              + ` ng/gas):  8B margin ${gm(out[0]).padStart(13)}   `
              + `110B margin ${gm(out[1]).padStart(13)}`);
        }
        const firstNeg = rows.find(x => x.d110 <= 0n);
        const lastPos = [...rows].reverse().find(x => x.d110 > 0n);
        log('');
        log(`  the 110-byte registration is self-funding up to ${lastPos?.mul}x live `
          + `and net-negative from ${firstNeg?.mul ?? '>12'}x`);
        log(`  (${((firstNeg?.mul ?? 12) / 6).toFixed(2)}x the pre-2026-04-29 row, which is `
          + `the pessimistic schedule this repo sizes against)`);
        log(`  the harm is a slow operator bleed, not a failure: the registration `
          + `COMPLETES either way.`);
        // the two shipped rows must both be self-funding
        expect(rows.find(x => x.mul === 1)!.d110).toBeGreaterThan(0n);
        expect(rows.find(x => x.mul === 6)!.d110).toBeGreaterThan(0n);
    }, 1_800_000);

    it('L2 SWEEP_BOUNTY: the gas price at which nobody is paid to clear commitments',
       async () => {
        const rows: { mul: number; net: bigint }[] = [];
        for (const mul of [1, 6, 12, 14, 16, 18, 20, 30]) {
            const sched = scale(MAINNET_LIVE, BigInt(mul), 1n, `${mul}x live`);
            const r = await rig({ sched, fund: '400' });
            const c = 0x2222n;
            await r.mallory.send({ to: r.registrar, value: GRAM('0.05'), body: commitBody(c) });
            r.bc.now! += 700000;
            const before = await r.bob.getBalance();
            const sw = await r.bob.send({ to: r.registrar, value: GRAM('0.05'),
                body: sweepCommitmentBody(c) });
            const net = (await r.bob.getBalance()) - before;
            const swept = Number(await getInt(r.bc, r.registrar, 'commitmentAt', [c])) === 0;
            rows.push({ mul, net });
            log(`  ${String(mul).padStart(3)}x live: sweeper net ${gm(net).padStart(13)} `
              + `swept=${swept} exit=${verdict(sw, r.registrar).exit}`);
        }
        const firstNeg = rows.find(x => x.net <= 0n);
        log('');
        log(`  SWEEP_BOUNTY (0.02) pays the sweeper up to `
          + `${[...rows].reverse().find(x => x.net > 0n)?.mul}x live and stops at `
          + `${firstNeg?.mul ?? '>30'}x`);
        log(`  past that the anti-bloat market has no keeper: expired commitments`);
        log(`  accumulate against STATE_CELL_CEILING until the OPERATOR sweeps at a loss.`);
        expect(rows.find(x => x.mul === 1)!.net).toBeGreaterThan(0n);
        expect(rows.find(x => x.mul === 6)!.net).toBeGreaterThan(0n);
    }, 1_800_000);
});
