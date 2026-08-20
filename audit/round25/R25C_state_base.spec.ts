// R25-C — `STATE_BASE_CELLS = 1024` folds in `referrerRates`, which
// `SetReferrerRate` grows without limit (R25-8).
//
// The question the finding leaves open is a PRODUCT question, not a contract
// one: how many individually-negotiated KOL referrer overrides is this registry
// realistically going to carry, and is the reserve's headroom proportionate to
// that? So measure the two numbers that decide it — the real wired base, and the
// marginal cost of one override — and read the answer off them.
import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { stackV } from './_stackv';
import { GRAM, exitOrRefusal, register } from '../round18/item/_r18';
import { setReferrerRateBody, removeReferrerRateBody } from '../../wrappers/EmojiRegistrarV4';
import { accountState } from '../round17/gas/_g17';
import { randomBytes } from 'crypto';

const STATE_BASE_CELLS = 1024;
const STATE_CELL_CEILING = 61440;
const MAX_ACC_STATE_CELLS = 65536;

const kol = (i: number) =>
    new Address(0, Buffer.concat([Buffer.from([i >> 8, i & 0xff]), randomBytes(30)]));

describe('R25-C — how much of the 1,024-cell reserve an unbounded referrerRates can eat', () => {
    it('the wired base, and the marginal cost of one KOL override', async () => {
        const s = await stackV();
        const base = await accountState(s.bc, s.registrar);
        const marks: { n: number; cells: number }[] = [{ n: 0, cells: base.cells }];
        const addrs: Address[] = [];
        for (let i = 1; i <= 120; i++) {
            const a = kol(i); addrs.push(a);
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                body: setReferrerRateBody(a, 1000) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            if (i % 20 === 0) marks.push({ n: i, cells: (await accountState(s.bc, s.registrar)).cells });
        }
        const last = marks[marks.length - 1];
        const perEntry = (last.cells - base.cells) / last.n;
        console.log(`\n  registrar account state, wired + empty : ${base.cells} cells / ${base.bits} bits`);
        console.log(`  STATE_BASE_CELLS reserve               : ${STATE_BASE_CELLS}`);
        console.log(`  spare inside the reserve               : ${STATE_BASE_CELLS - base.cells} cells\n`);
        for (const m of marks) console.log(`    ${String(m.n).padStart(3)} KOL overrides -> ${m.cells} cells`
            + `  (+${m.cells - base.cells})`);
        console.log(`\n  marginal cost of one override: ${perEntry.toFixed(3)} cells`);
        console.log(`  overrides that fit inside the reserve: `
            + `${Math.floor((STATE_BASE_CELLS - base.cells) / perEntry)}`);
        console.log(`  ...after which estimatedStateCells UNDER-reports by ${perEntry.toFixed(3)} cells each,`);
        console.log(`     against a ${MAX_ACC_STATE_CELLS - STATE_CELL_CEILING}-cell gap between the`);
        console.log(`     refusal ceiling (${STATE_CELL_CEILING}) and the config-43 wall (${MAX_ACC_STATE_CELLS}).`);
        const overshoot = 1000;
        console.log(`\n  at ${overshoot} overrides the estimate is short by `
            + `${Math.round((overshoot - (STATE_BASE_CELLS - base.cells) / perEntry) * perEntry)} cells`
            + ` = ${(((overshoot - (STATE_BASE_CELLS - base.cells) / perEntry) * perEntry)
                     / (MAX_ACC_STATE_CELLS - STATE_CELL_CEILING) * 100).toFixed(1)}% of that gap`);
        expect(base.cells).toBeLessThan(STATE_BASE_CELLS);
    }, 900_000);

    it('RemoveReferrerRate really gives the cells back — the growth is reversible', async () => {
        const s = await stackV();
        const before = (await accountState(s.bc, s.registrar)).cells;
        const addrs = [...Array(40)].map((_, i) => kol(500 + i));
        for (const a of addrs)
            await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setReferrerRateBody(a, 1000) });
        const peak = (await accountState(s.bc, s.registrar)).cells;
        for (const a of addrs)
            await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: removeReferrerRateBody(a) });
        const after = (await accountState(s.bc, s.registrar)).cells;
        console.log(`\n  ${before} -> ${peak} (40 overrides) -> ${after} (all removed)`);
        expect(after).toBe(before);
    }, 900_000);

    it('the reserve is not the binding constraint anyway: stateBudget() at 120 overrides', async () => {
        const s = await stackV();
        for (let i = 1; i <= 120; i++)
            await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setReferrerRateBody(kol(900 + i), 900) });
        const r = await s.bc.runGetMethod(s.registrar, 'stateBudget', []);
        const used = r.stackReader.readNumber();
        const ceiling = r.stackReader.readNumber();
        const wall = r.stackReader.readNumber();
        const real = (await accountState(s.bc, s.registrar)).cells;
        console.log(`\n  stateBudget(): used ${used} / ceiling ${ceiling} / wall ${wall}`);
        console.log(`  REAL account cells: ${real}   estimate - real = ${used - real}`
            + `   (the estimate is still ${used > real ? 'HIGH, as the doctrine requires' : 'LOW'})`);
        expect(used).toBeGreaterThan(real);
    }, 900_000);
});
