// A — the complete send-mode / reserve-mode census, machine-checked.
//
// Parsed out of contracts/*.tolk rather than typed by hand, so the table in the
// report cannot drift from the source. Also pins the *absence* of the primitives
// the corpus warns about (mode 32 DESTROY, raw SENDRAWMSG, SETCODE, a second
// RAWRESERVE).
import { describe, it, expect } from 'vitest';
import { censusSends, censusReserves, censusRawPrimitives, decompose } from './_sm';

describe('A · send-mode and reserve-mode census', () => {
    it('A.1 every .send() site, with its decomposed mode', () => {
        const sites = censusSends();
        console.log(`\n[A.1] ${sites.length} send sites\n`);
        console.log('| file:line | mode | flags |');
        console.log('|---|---|---|');
        for (const s of sites) {
            console.log(`| ${s.file}:${s.line} | ${s.mode} | ${decompose(s.mode)} |`);
        }
        // no DESTROY anywhere
        const destroy = sites.filter(s => s.mode & 32);
        console.log(`\n[A.1] mode-32 DESTROY sites: ${destroy.length}`);
        expect(destroy.length).toBe(0);

        // +16 is never used, so "+2 +16 are two independent protections" is not a
        // claim this codebase can make anywhere.
        const b16 = sites.filter(s => s.mode & 16);
        console.log(`[A.1] mode-16 BOUNCE_ON_ACTION_FAIL sites: ${b16.length}`);
        expect(b16.length).toBe(0);

        const ign = sites.filter(s => s.mode & 2);
        console.log(`[A.1] IGNORE_ERRORS (+2) sites: ${ign.length} of ${sites.length}`);
        for (const s of ign) console.log(`        +2  ${s.file}:${s.line}  mode ${s.mode}`);

        const c128 = sites.filter(s => s.mode & 128);
        console.log(`[A.1] CARRY_ALL_BALANCE (128) sites: ${c128.length}`);
        for (const s of c128) console.log(`        128 ${s.file}:${s.line}  mode ${s.mode}`);

        const c64 = sites.filter(s => s.mode & 64);
        console.log(`[A.1] CARRY_ALL_REMAINING_MESSAGE_VALUE (64) sites: ${c64.length}`);
        for (const s of c64) console.log(`        64  ${s.file}:${s.line}  mode ${s.mode}`);

        const pfs = sites.filter(s => s.mode & 1);
        console.log(`[A.1] PAY_FEES_SEPARATELY (+1) sites: ${pfs.length}`);
        for (const s of pfs) console.log(`        +1  ${s.file}:${s.line}  mode ${s.mode}`);
        expect(sites.length).toBe(24);
    });

    it('A.2 every reserve site', () => {
        const rs = censusReserves();
        console.log(`\n[A.2] ${rs.length} reserveGramsOnBalance site(s)`);
        for (const r of rs) console.log(`        ${r.file}:${r.line}  args(${r.expr})  mode ${r.mode} [${r.flags.join('|')}]`);
        // exactly one reserve in the whole system, and it is AT_MOST (clamping),
        // not EXACT (guaranteeing).
        expect(rs.length).toBe(1);
        expect(rs[0].mode).toBe(2);          // RESERVE_MODE_AT_MOST
        expect(rs[0].mode & 16).toBe(0);     // no bounce-on-reserve-fail
    });

    it('A.3 no raw action primitives / SETCODE / second reserve family', () => {
        const raw = censusRawPrimitives();
        console.log(`\n[A.3] raw-primitive hits: ${raw.length}`);
        for (const r of raw) console.log(`        ${r.file}:${r.line}  ${r.text}`);
        expect(raw.length).toBe(0);
    });

    it('A.4 the registrar declares an ops reserve it never RAWRESERVEs', () => {
        // opsReserveWithCount / freeBalanceOf are ARITHMETIC. They gate exactly two
        // handlers (WithdrawFees, SweepCommitment). No action-phase reserve backs
        // them, so no other handler is prevented from spending below that line.
        const rs = censusReserves().filter(r => r.file.includes('registrar'));
        console.log(`\n[A.4] registrar action-phase reserves: ${rs.length}`);
        expect(rs.length).toBe(0);
    });
});
