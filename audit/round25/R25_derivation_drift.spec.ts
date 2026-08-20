// R25 — the in-code derivations, re-checked against arithmetic rather than trust.
//
// Every constant in these contracts carries its derivation in the comment beside
// it. Three of those derivations had gone stale, and each went stale the same
// way: a later round changed an INPUT and nobody re-ran the sum.
//
//   * `ITEM_FULL_RENT`'s block quoted R22-1's 55,637 bits / 0.049148444 GRAM/yr
//     / 11.80 y. R23 then added four body-shape guards to the item — 1,056 bits
//     of code, which the account is charged rent on — and the block was not
//     re-measured. Re-measured worst case: 93 cells / 56,629 bits.
//   * `get_full_domain`'s block quoted `15 + 111 + 1 = 127 bytes = 1016 bits`.
//     R24-3 moved `MAX_NAME_BYTES` 111 -> 110, so it is 126 bytes = 1008 bits and
//     the old text described a name the registrar can no longer issue.
//   * `SWEEP_BOUNTY` and `PUSH_TERM_GAS` both said "the sandbox runs at 1/6 of
//     mainnet's 400 nanoton/gas". R23 established the opposite on both halves:
//     live basechain is 66.667 nanoton/gas since 2026-04-29, and it is this
//     repo's HARNESS that pins 400.
//
// A comment cannot be typechecked, so this file does the next best thing: it
// asserts the refreshed text is present, the retired text is gone, and — for the
// rent block — recomputes the whole chain from the two measured inputs and
// compares it to the digits actually written in the file. The digits and the
// derivation therefore cannot drift apart silently again.
//
// The measured inputs themselves are pinned elsewhere and are not re-measured
// here (2-core box): 93 cells / 56,629 bits by
// audit/round20/item/M1_mint_funding_and_rent.spec.ts, and get_full_domain's
// 1008-bit ceiling by audit/round25/R25_conformance.spec.ts.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const ITEM = readFileSync('contracts/emoji_nft_item.tolk', 'utf8');
const REG = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8');

describe('R25 — in-code derivations match their arithmetic', () => {

    it('ITEM_FULL_RENT: the block recomputes from 93 cells / 56,629 bits', async () => {
        const CELLS = 93, BITS = 56629;
        const CELL_PRICE = 500, BIT_PRICE = 1;        // param 18, pessimistic row
        const YEAR = 31_536_000, SCALE = 65_536;
        const FREEZE_DUE = 0.1;                       // config 21
        const RESERVE = 0.48;

        const units = CELLS * CELL_PRICE + BITS * BIT_PRICE;
        const perYear = units * YEAR / SCALE / 1e9;
        const horizon = (RESERVE + FREEZE_DUE) / perYear;
        const breakEven = 10 * perYear - FREEZE_DUE;
        console.log(`R25 rent: ${units} units -> ${perYear} GRAM/yr -> horizon ${horizon} y`);

        /**
         * Pull the number the COMMENT states and compare it to the number the
         * arithmetic gives, to the precision the comment prints. Deliberately not
         * a string compare on a rounded literal: this block is hand-written and
         * truncates in some places and rounds in others, and pinning the
         * rounding convention would make the pin fire on a cosmetic edit while
         * still missing a real drift. One displayed ulp of slack, no more.
         */
        // Scope every match to the R22-1/R25 derivation block itself — the item
        // quotes other GRAM/yr figures elsewhere and a loose regex would silently
        // pin the wrong one.
        const BLOCK = ITEM.slice(
            ITEM.indexOf('R22-1. "THE MARGIN IS DELIBERATELY THIN"'),
            ITEM.indexOf('// ---- exit codes ----'));
        expect(BLOCK.length).toBeGreaterThan(2000);

        function stated(re: RegExp, expected: number, what: string) {
            const m = BLOCK.match(re);
            expect(m, `derivation line not found: ${what}`).toBeTruthy();
            const written = Number(m![1]);
            const decimals = (m![1].split('.')[1] ?? '').length;
            const slack = Math.pow(10, -decimals);
            console.log(`  ${what}: comment says ${written}, arithmetic gives ${expected}`);
            expect(Math.abs(written - expected)).toBeLessThanOrEqual(slack);
        }

        // the inputs, which are measured by audit/round20/item/M1_*.spec.ts
        expect(ITEM).toContain('93 cells / 56,629 bits');
        expect(ITEM).toContain('(93*500 + 56,629) * 31,536,000 / 65,536');
        expect(ITEM).toContain(`= ${units.toLocaleString('en-US')} units`);        // 103,129

        // ... and every figure derived from them
        stated(/= ([\d.]+) GRAM\/yr/, perYear, 'rent per year');
        stated(/ten-year break-even.*= ([\d.]+)\n/, breakEven, 'ten-year break-even');
        stated(/freeze horizon.*= ([\d.]+) y/, horizon, 'freeze horizon');
        stated(/vs MAX_TOTAL_TERM \(10 y\)\s*= \+([\d.]+) y/, horizon - 10, 'horizon margin');
        stated(/\+([\d.]+)%\n/, (horizon / 10 - 1) * 100, 'horizon margin %');
        stated(/worst-case item, ([\d.]+) y vs a 10 y term/, horizon, 'the constant\'s own trailing comment');

        // the growth budget, which is the line that actually has to be watched
        const perCell = 0.000469;                     // 475 bits/cell average, R20+R21
        stated(/\/ 0\.000469 = ([\d.]+) CELLS/, ((RESERVE + FREEZE_DUE) / 10 - perYear) / perCell, 'cells to the 10 y edge');
        stated(/([\d.]+) further cells/, ((RESERVE + FREEZE_DUE) / 11 - perYear) / perCell, 'cells to the 11 y CI pin');

        // and the retired figures are gone as ASSERTIONS
        for (const stale of ['102,137 units', '0.049148444 GRAM/yr', '= 11.80 y', '= 18.9 CELLS']) {
            expect(ITEM, `retired figure still stated: ${stale}`).not.toContain(stale);
        }
        // ... surviving only in the one sentence that records what they WERE, so a
        // reader carrying the old numbers finds them retracted rather than vanished
        expect(ITEM.split('55,637').length - 1).toBe(1);
        expect(ITEM).toContain('stating 55,637 bits / 0.049148444 / 11.80 y');
    });

    it('get_full_domain: 15 + 110 + 1 = 126 bytes = 1008 bits, after R24-3', () => {
        expect(15 + 110 + 1).toBe(126);
        expect(126 * 8).toBe(1008);
        expect(1023 - 1008).toBe(15);
        expect(ITEM).toContain('15 + 110 + 1 = 126 bytes = 1008 bits');
        expect(ITEM).toContain('the margin is 15 bits, not 7');
        expect(ITEM).not.toContain('15 + 111 + 1 =');
        expect(ITEM).not.toContain('127 bytes = 1016 bits');
    });

    it('SWEEP_BOUNTY and PUSH_TERM_GAS no longer claim the sandbox is the cheap 1/6', () => {
        // The wrong story is no longer ASSERTED anywhere. Both phrases survive
        // exactly once each, inside the correction that quotes them — deliberately,
        // because a reader who has the old text in their head needs to find it and
        // see it retracted rather than silently disappear.
        for (const [phrase, quotedAs] of [
            ["1/6 of mainnet's 400 nanoton/gas", 'It read "the sandbox'],
            ['6x the sandbox default', 'this said "MAINNET gas'],
        ] as const) {
            const hits = REG.split(phrase).length - 1;
            console.log(`R25 gas-row: "${phrase}" appears ${hits}x (expect 1, quoted)`);
            expect(hits).toBe(1);
            expect(REG).toContain(quotedAs);
        }

        // the corrected one: live row, cut date, and which side is actually pinned
        const corrections = REG.match(/66\.667 nanoton\/gas/g) ?? [];
        expect(corrections.length).toBeGreaterThanOrEqual(2);
        expect(REG.match(/2026-04-29/g)?.length ?? 0).toBeGreaterThanOrEqual(2);

        // and the explicit statement that SIZING did not move, which is the point
        expect(REG).toContain('SIZING IS UNAFFECTED');
        expect(REG).toContain('Sizing unaffected; only the provenance was wrong.');

        // the two constants themselves are untouched
        expect(REG).toContain('const SWEEP_BOUNTY: int = 20000000;');
        expect(REG).toContain('const PUSH_TERM_GAS: int   = 20000000;');
    });

    it('the three R25 code changes are the ones in the file, and no others crept in', () => {
        expect(REG).toContain('const CELLS_PER_LOT: int        = 6;');
        expect(REG).toContain('const CELLS_PER_NAME: int       = 2;');
        expect(REG).toContain('const CELLS_PER_COMMITMENT: int = 2;');
        expect(REG).toContain('const STATE_BASE_CELLS: int     = 1024;');
        expect(REG).toContain('const STATE_CELL_CEILING: int   = 61440;');
        // R25-7: the floor, and its placement relative to the name walk
        const sa = REG.slice(REG.indexOf('StartAuction => {'));
        const floorAt = sa.indexOf('assert(in.valueCoins >= ADMIN_COMPUTE_BUDGET) throw ERR_INSUFFICIENT_PAYMENT;');
        const adminAt = sa.indexOf('assert(in.senderAddress == st.admin) throw ERR_NOT_ADMIN;');
        const walkAt = sa.indexOf('assertCanonicalName(');
        expect(adminAt).toBeGreaterThanOrEqual(0);
        expect(floorAt).toBeGreaterThan(adminAt);      // after the admin check
        expect(floorAt).toBeLessThan(walkAt);          // and before the byte walk
        // R25-6: both arms refund, and the V7-18b arm deliberately does not
        const cc = REG.slice(REG.indexOf('ConfirmNftCollection => {'));
        const body = cc.slice(0, cc.indexOf('AddResolver =>'));
        expect(body).toContain('refundAndStop(in.senderAddress, msg.queryId, ERR_NO_PENDING_COLLECTION);');
        expect(body).toContain('refundAndStop(in.senderAddress, msg.queryId, ERR_NOT_COLLECTION);');
        expect(body).toContain('throw ERR_NAME_TAKEN;');
        expect(body).not.toContain('throw ERR_NO_PENDING_COLLECTION;');
        expect(body).not.toContain('throw ERR_NOT_COLLECTION;');
    });
});
