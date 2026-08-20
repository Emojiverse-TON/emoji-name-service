// R25 — THE OTHER HALF OF THE RENT MODEL: THE SHAPES `ITEM_FULL_RENT` DOES NOT
// FUND.
//
// applyRecordWrite's rent assert states its own premise out loud:
//
//     "THE ITEM MUST BE ABLE TO PAY TEN YEARS OF RENT FOR THE STATE IT HOLDS"
//     ...
//     "THE ASSERT STAYS ANYWAY, and that is deliberate. It is the invariant, not
//      the payment mechanism — it still binds the two shapes the mint cannot
//      fund: an item repaired by AdoptItem from a 0.06 GRAM stranger shell, and
//      an item minted through the collection's admin door with whatever value
//      that admin attached. Those keep exactly R18's behaviour: pay the
//      increment or get 412."
//
// The increment is RECORD_RENT_RESERVE = 0.035 and the base is ITEM_MIN_STORAGE
// = 0.05. Both were derived in R17-10 against an item measuring 79 cells /
// 44,809 bits with eight records and 27,934 storage units with none. R20-6
// (3-cell percent-encoded content), R20-7 (the label cell), R21 (get_domain /
// get_full_domain / three body guards) and R23 (four more guards) have all grown
// the item since. R22-1 re-derived ITEM_FULL_RENT against that growth and left
// these two alone.
//
// So: measure what the assert actually buys.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer,
    recordCountOf, balanceOf, g, CATEGORY_WALLET, wireCollection,
} from '../round18/item/_r18';
import { itemSetRecordBody, mintBody } from '../../wrappers/EmojiNft';
import {
    regNameHash, uriSuffixCell, adoptItemBody, renewV2Body, ADOPT_ITEM_MIN_VALUE,
} from '../../wrappers/EmojiRegistrarV4';
import { accountState, rentPerYear, readParam18, readGasParam } from '../round17/gas/_g17';

const ITEM_MIN_STORAGE    =  50_000_000n;
const RECORD_RENT_RESERVE =  35_000_000n;
const ITEM_FULL_RENT      = 480_000_000n;
const MAX_CATEGORIES = 8;
const MAX_TOTAL_TERM_Y = 10;
const PESSIMISTIC = { bit: 1n, cell: 500n };   // param 18 row 0, the one every rent constant is sized against

const NAME_A = '\u{1F680}\u{1F319}';
const NAME_3FLAGS =
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
  + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'
  + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
const NAME_WORST = NAME_3FLAGS + '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';

function maxRecordChain(seed: number): Cell {
    let c = beginCell().storeUint(seed, 1023).endCell();
    for (let i = 0; i < 3; i++) c = beginCell().storeUint(seed * 4 + i + 1, 1023).storeRef(c).endCell();
    return c;
}
const SPREAD = [...Array(MAX_CATEGORIES)].map((_, i) => (BigInt(i) << 253n) | 1n);

const horizon = (bal: bigint, freezeDue: bigint, perYear: bigint) =>
    Number(bal + freezeDue) / Number(perYear);

describe('R25-K — what ITEM_MIN_STORAGE and RECORD_RENT_RESERVE actually buy today', () => {
    it('the marginal cost of one maximal record, and the base cost of an item', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25k');
        const { item } = await register(s, NAME_WORST, 4, alice);
        const freezeDue = readGasParam(s.bc, 21).freezeDueLimit;
        const steps: { n: number; cells: number; bits: number; units: bigint; perYear: bigint }[] = [];
        for (let n = 0; n <= MAX_CATEGORIES; n++) {
            if (n > 0) {
                const r = await alice.send({ to: item, value: GRAM('0.06'),
                    body: itemSetRecordBody({ category: SPREAD[n - 1], record: maxRecordChain(n) }) });
                expect(exitOrRefusal(r, item)).toBe(0);
            }
            const st = await accountState(s.bc, item);
            const units = BigInt(st.cells) * PESSIMISTIC.cell + BigInt(st.bits) * PESSIMISTIC.bit;
            steps.push({ n, cells: st.cells, bits: st.bits, units,
                         perYear: rentPerYear(st.cells, st.bits, PESSIMISTIC) });
        }
        console.log(`\n  param-18 rows: ` + readParam18(s.bc)
            .map(r => `utime>=${r.utimeSince} bit=${r.bitPricePs} cell=${r.cellPricePs}`).join(' | '));
        console.log(`  sizing against the PESSIMISTIC row (bit 1 / cell 500), as every rent constant in the item does\n`);
        console.log(`  n   cells  bits     units    rent/yr        10y rent      the assert requires`);
        for (const st of steps) {
            const need = ITEM_MIN_STORAGE + BigInt(st.n) * RECORD_RENT_RESERVE;
            const tenY = st.perYear * 10n;
            console.log(`  ${st.n}   ${String(st.cells).padStart(4)}  ${String(st.bits).padStart(6)}  `
                + `${String(st.units).padStart(7)}  ${g(st.perYear)}  ${g(tenY)}   ${g(need)}`
                + `   ${tenY - freezeDue > need ? '<-- SHORT by ' + g(tenY - freezeDue - need) : 'ok'}`);
        }
        const marginalUnits = (steps[8].units - steps[0].units) / 8n;
        const marginalPerYear = marginalUnits * 31_536_000n / 65_536n;
        console.log(`\n  MARGINAL cost of one maximal record (4 cells / 4092 bits, spread key):`);
        console.log(`    ${marginalUnits} storage units  ->  ${g(marginalPerYear)} /yr  ->  `
            + `${g(marginalPerYear * 10n)} over MAX_TOTAL_TERM`);
        console.log(`    RECORD_RENT_RESERVE                                   ${g(RECORD_RENT_RESERVE)}`);
        console.log(`    R17-10 derived it as 7,047 units / 0.003391 per year / 0.033910 over ten years`);
        console.log(`\n  BASE cost of a bare issued item (3-cell content + label, no records):`);
        console.log(`    ${steps[0].units} storage units -> ${g(steps[0].perYear)} /yr -> `
            + `${g(steps[0].perYear * 10n)} over MAX_TOTAL_TERM`);
        console.log(`    ITEM_MIN_STORAGE                                      ${g(ITEM_MIN_STORAGE)}`);
        console.log(`    R17-10 derived it against 27,934 units / 0.013441 per year`);
        console.log(`\n  freeze horizon at the assert's OWN floor (balance == the amount it demands):`);
        console.log(`  n   floor         freeze horizon   vs MAX_TOTAL_TERM ${MAX_TOTAL_TERM_Y}y`);
        for (const st of steps) {
            const floor = ITEM_MIN_STORAGE + BigInt(st.n) * RECORD_RENT_RESERVE;
            const h = horizon(floor, freezeDue, st.perYear);
            console.log(`  ${st.n}   ${g(floor)}   ${h.toFixed(2).padStart(8)} y      `
                + `${h >= MAX_TOTAL_TERM_Y ? '+' : ''}${(h - MAX_TOTAL_TERM_Y).toFixed(2)} y`
                + `${h < MAX_TOTAL_TERM_Y ? '   <-- FREEZES INSIDE A SELLABLE TERM' : ''}`);
        }
    }, 900_000);
});

describe('R25-L — the two shapes the mint does not fund, driven end to end', () => {
    it('an AdoptItem-repaired orphan carrying a full-length registrar term', async () => {
        // the R17-1 / R14-3 cohort: the name is sold before SetNftCollection is
        // wired, so the mint never lands; AdoptItem repairs it afterwards with
        // MINT_VALUE (0.08), not MINT_VALUE_FUNDED (0.5).
        //
        // R25-4 CLOSED THAT: the split is deleted, the adopt leg forwards
        // MINT_VALUE_FUNDED, and ADOPT_ITEM_MIN_VALUE is 0.52. This test kept its
        // shape and now records the AFTER column — the BEFORE column is preserved
        // against a variant registrar in R25A_rent_coupling.spec.ts. The other
        // half of the finding (ITEM_MIN_STORAGE 0.05) was deliberately NOT
        // raised; the reasoning is on the constant.
        const s = await stack(false);                    // registrar NOT pointed at the collection
        const alice = await s.bc.treasury('r25l');
        const { h, item } = await register(s, NAME_A, 2, alice, 5);   // MAX_YEARS
        // MAX_YEARS is 5 per purchase; MAX_TOTAL_TERM is 10 and renewals reach it.
        const price5 = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 5n } as any])).stackReader.readBigNumber();
        const rn = await alice.send({ to: s.registrar, value: price5 + GRAM('1'),
            body: renewV2Body({ nameHash: h, numYears: 5 }) });
        console.log(`\n  registered 5y + renewed 5y (renew exit ${exitOrRefusal(rn, s.registrar)}) `
            + `with the collection unwired`);
        const preState = await s.bc.getContract(item);
        console.log(`  item account after the sale: ${preState.accountState?.type ?? 'none'}`);
        await wireCollection(s);
        const r = await alice.send({ to: s.registrar,
            value: ADOPT_ITEM_MIN_VALUE + GRAM('0.02'), body: adoptItemBody(h) });
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        const bal = await balanceOf(s.bc, item);
        const st = await accountState(s.bc, item);
        const freezeDue = readGasParam(s.bc, 21).freezeDueLimit;
        const perYear = rentPerYear(st.cells, st.bits, PESSIMISTIC);
        const nr = await s.bc.runGetMethod(item, 'get_name_record', []);
        const expiresAt = nr.stackReader.readNumber();
        const termY = (expiresAt - (s.bc.now as number)) / 31_536_000;
        console.log(`  repaired item: ${st.cells} cells / ${st.bits} bits, balance ${g(bal)}`);
        console.log(`  term it carries: ${termY.toFixed(2)} years  (registrar record, not attacker-chosen)`);
        console.log(`  rent ${g(perYear)}/yr on the pessimistic row`);
        console.log(`  FREEZE HORIZON: ${horizon(bal, freezeDue, perYear).toFixed(2)} y`
            + `   vs the ${termY.toFixed(2)} y term the holder paid for`);
        // and now the holder writes their eight records, paying only the increments
        let wrote = 0;
        for (let i = 0; i < MAX_CATEGORIES; i++) {
            const need = ITEM_MIN_STORAGE + BigInt(i + 1) * RECORD_RENT_RESERVE;
            const cur = await balanceOf(s.bc, item);
            const top = need > cur ? need - cur + GRAM('0.02') : GRAM('0.02');
            const w = await alice.send({ to: item, value: top,
                body: itemSetRecordBody({ category: SPREAD[i], record: maxRecordChain(i + 1) }) });
            if (exitOrRefusal(w, item) === 0) wrote++;
        }
        const bal2 = await balanceOf(s.bc, item);
        const st2 = await accountState(s.bc, item);
        const perYear2 = rentPerYear(st2.cells, st2.bits, PESSIMISTIC);
        console.log(`\n  after ${wrote} maximal records paid at the assert's own increment:`);
        console.log(`  ${st2.cells} cells / ${st2.bits} bits, balance ${g(bal2)}, rent ${g(perYear2)}/yr`);
        console.log(`  FREEZE HORIZON: ${horizon(bal2, freezeDue, perYear2).toFixed(2)} y`
            + `   vs the ${termY.toFixed(2)} y term`);
        console.log(`  (ITEM_FULL_RENT would have bought `
            + `${horizon(ITEM_FULL_RENT, freezeDue, perYear2).toFixed(2)} y)`);
    }, 900_000);

    it('a thin admin Mint carrying a ten-year term, then eight records at the increment', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25l2');
        const name = '\u{1F451}';
        const h = regNameHash(name);
        const tenY = (s.bc.now as number) + 315_360_000;
        await s.admin.send({ to: s.collection, value: GRAM('0.09'),
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: tenY, isReserved: false,
                             emojiCount: 1, syncNonce: 0, individualContent: uriSuffixCell(name) }) });
        const item = s.itemAddr(h);
        const freezeDue = readGasParam(s.bc, 21).freezeDueLimit;
        let wrote = 0;
        for (let i = 0; i < MAX_CATEGORIES; i++) {
            const need = ITEM_MIN_STORAGE + BigInt(i + 1) * RECORD_RENT_RESERVE;
            const cur = await balanceOf(s.bc, item);
            const top = need > cur ? need - cur + GRAM('0.02') : GRAM('0.02');
            const w = await alice.send({ to: item, value: top,
                body: itemSetRecordBody({ category: SPREAD[i], record: maxRecordChain(i + 1) }) });
            if (exitOrRefusal(w, item) === 0) wrote++;
        }
        const bal = await balanceOf(s.bc, item);
        const st = await accountState(s.bc, item);
        const perYear = rentPerYear(st.cells, st.bits, PESSIMISTIC);
        console.log(`\n  thin admin Mint (0.09), ten-year term, ${wrote} maximal records at the increment`);
        console.log(`  ${st.cells} cells / ${st.bits} bits, balance ${g(bal)}, rent ${g(perYear)}/yr`);
        console.log(`  FREEZE HORIZON: ${horizon(bal, freezeDue, perYear).toFixed(2)} y vs a 10 y term`);
        expect(wrote).toBe(MAX_CATEGORIES);
    }, 900_000);
});
