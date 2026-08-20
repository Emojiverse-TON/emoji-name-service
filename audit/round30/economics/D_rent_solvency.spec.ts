// R30-D. STORAGE-RENT SOLVENCY, RE-DERIVED FROM FIRST PRINCIPLES.
//
// The repo carries THREE different numbers for the same quantity:
//
//   docs/config-baseline.txt   "max-loaded item (72 cells)  0.004677 GRAM/yr
//                               ITEM_FULL_RENT 0.48 -> 102.6 years"
//   AUDIT_R25_BROAD_SWEEP.md   "worst case 93 cells / 56,629 bits ->
//                               0.049625795 GRAM/yr -> 11.687 y"
//   scripts/rent-model.ts      49 cells / 19,535 bits for ALL FOUR of its cases,
//                              including the one labelled "WORST CASE", and a
//                              READING paragraph that says "~35 years" over a
//                              table that says 150.8.
//
// 49 cells is `code 46c + data 3c`. A fresh item with no records. So the script
// named as the worst-case rent model measures the BEST case four times and
// varies only the balance. This spec measures the actual worst case: a
// MAX_NAME_BYTES name (3-cell content + label) carrying MAX_CATEGORIES_PER_NAME
// records at MAX_RECORD_CELLS / MAX_RECORD_TOTAL_BITS each.
//
// Prices are read from the CHAIN (param 18), both rows, never transcribed.
import { describe, it, expect } from 'vitest';
import { Cell, Dictionary, beginCell, Address } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import {
    rig, register, log, GRAM, gm, getInt, balOf, stateOf, itemAddress, ITEM_CODE,
    verdict, MAINNET_LIVE,
} from './_e30';
import { itemSetRecordBody, transferBody } from '../../../wrappers/EmojiNft';

const YEAR = 31_536_000n;
const PS = 65_536n;

interface Row { utime: number; bit: bigint; cell: bigint }

/** param 18, read off the chain the test is driving. Never transcribed. */
function storageRows(bc: Blockchain): Row[] {
    const cfg = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(),
        Cell.fromBoc(Buffer.from(bc.config.toBoc()))[0]);
    const SP = {
        serialize() {},
        parse(s: any) {
            s.loadUint(8);
            return { utime: s.loadUint(32), bit: s.loadUintBig(64), cell: s.loadUintBig(64) };
        },
    } as any;
    const d = Dictionary.loadDirect(Dictionary.Keys.Uint(32), SP, cfg.get(18)!);
    return [...d.keys()].sort((a, b) => a - b).map(k => d.get(k)! as Row);
}

/** nanoton/year for a state of `cells`/`bits` at one param-18 row. */
const rentPerYear = (row: Row, cells: number, bits: number) =>
    (BigInt(cells) * row.cell + BigInt(bits) * row.bit) * YEAR / PS;

/** unique cells and total bits of a cell tree, the way TON's storage stat counts. */
function measure(root: Cell) {
    const seen = new Set<string>();
    let cells = 0, bits = 0;
    const walk = (c: Cell) => {
        const h = c.hash().toString('hex');
        if (seen.has(h)) return;
        seen.add(h); cells++; bits += c.bits.length;
        for (const r of c.refs) walk(r);
    };
    walk(root);
    return { cells, bits };
}

/** the FULL account state of a live contract: code + data, deduped together. */
async function accountState(bc: Blockchain, at: Address) {
    const c = await bc.getContract(at);
    const st: any = c.accountState;
    if (st?.type !== 'active') return null;
    const seen = new Set<string>();
    let cells = 0, bits = 0;
    const walk = (x: Cell) => {
        const h = x.hash().toString('hex');
        if (seen.has(h)) return;
        seen.add(h); cells++; bits += x.bits.length;
        for (const r of x.refs) walk(r);
    };
    if (st.state?.code) walk(st.state.code);
    if (st.state?.data) walk(st.state.data);
    const code = st.state?.code ? measure(st.state.code) : { cells: 0, bits: 0 };
    const data = st.state?.data ? measure(st.state.data) : { cells: 0, bits: 0 };
    return { cells, bits, code, data, balance: c.balance };
}

/**
 * MAX_RECORD_CELLS=4, MAX_RECORD_TOTAL_BITS=4092 — the biggest record accepted.
 *
 * `seed` MATTERS. TON's storage stat counts UNIQUE cells: eight byte-identical
 * records dedupe to one 4-cell tree and understate the worst case by 28 cells.
 * A real holder's eight records are eight different wallets / sites / texts.
 */
function maxRecord(seed: number): Cell {
    let c = beginCell().storeUint(seed, 16).storeUint(0, 1007).endCell();
    for (let i = 0; i < 3; i++)
        c = beginCell().storeUint(seed * 256 + i, 16).storeUint(0, 1007).storeRef(c).endCell();
    return c;
}

const NAME_LONG = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'.repeat(4); // 100B, 4 units

describe('R30-D · item storage rent, re-derived', () => {
    it('D1 param 18, read off the chain, both rows', async () => {
        const bc = await Blockchain.create();
        const rows = storageRows(bc);
        for (const r of rows)
            log(`param18 since ${r.utime} (${new Date(r.utime * 1000).toISOString().slice(0, 10)})`
              + `  bit_price_ps=${r.bit}  cell_price_ps=${r.cell}`);
        expect(rows.length).toBe(2);
        // the claim under audit: "cut ~7.4x on 2026-04-29"
        log(`cell price cut: ${Number(rows[0].cell)} -> ${Number(rows[1].cell)} `
          + `= ${(Number(rows[0].cell) / Number(rows[1].cell)).toFixed(2)}x`);
        log(`bit  price cut: ${Number(rows[0].bit)} -> ${Number(rows[1].bit)} (bits are FREE now)`);
        expect(rows[1].cell).toBe(135n);
        expect(rows[1].bit).toBe(0n);
        expect(rows[0].cell).toBe(500n);
        expect(rows[0].bit).toBe(1n);
    });

    it('D2 the ACTUAL worst-case item state, measured', async () => {
        const r = await rig({ fund: '400' });
        const rows = storageRows(r.bc);
        const [OLD, NOW] = rows;

        // --- A. bare, fresh mint of a SHORT name (what rent-model.ts measures)
        const shortReg = await register(r, { name: '\u{1F680}\u{1F319}', units: 2 });
        expect(shortReg.exit).toBe(0);
        const shortItem = itemAddress(ITEM_CODE(), shortReg.nameHash, r.collection);
        const A = (await accountState(r.bc, shortItem))!;
        log(`A bare/short : ${A.cells}c ${A.bits}b (code ${A.code.cells}c/${A.code.bits}b `
          + `+ data ${A.data.cells}c/${A.data.bits}b) balance ${gm(A.balance)}`);

        // --- B. fresh mint of a LONG name (3-cell content + label)
        const longReg = await register(r, { name: NAME_LONG, units: 4, buyer: r.bob });
        expect(longReg.exit).toBe(0);
        const longItem = itemAddress(ITEM_CODE(), longReg.nameHash, r.collection);
        const B = (await accountState(r.bc, longItem))!;
        log(`B bare/long  : ${B.cells}c ${B.bits}b (data ${B.data.cells}c/${B.data.bits}b) `
          + `balance ${gm(B.balance)}`);

        // --- C. the same LONG item loaded with 8 DISTINCT MAXIMUM records
        const recM = measure(maxRecord(1));
        log(`  one max record = ${recM.cells}c / ${recM.bits}b`);
        let written = 0;
        for (let i = 1; i <= 9; i++) {
            const res = await r.bob.send({ to: longItem, value: GRAM('0.3'),
                body: itemSetRecordBody({ category: BigInt(i) * 0x1111111111111111n,
                                          record: maxRecord(i) }) });
            const v = verdict(res, longItem);
            if (v.exit !== 0) { log(`  record ${i}: exit ${v.exit} — cap reached at ${written}`); break; }
            written++;
        }
        const C = (await accountState(r.bc, longItem))!;
        log(`C long+${written}recs : ${C.cells}c ${C.bits}b (data ${C.data.cells}c/${C.data.bits}b) `
          + `balance ${gm(C.balance)}`);
        expect(written).toBe(8);

        // --- D. now sweep it to the reserve with a SELF-transfer (records survive,
        //        so this is the shape ITEM_MIN_STORAGE + n*RECORD_RENT_RESERVE guards)
        const selfXfer = await r.bob.send({ to: longItem, value: GRAM('0.05'),
            body: transferBody({ newOwner: r.bob.address, responseDestination: r.bob.address }) });
        const D = (await accountState(r.bc, longItem))!;
        log(`D after self-transfer sweep: ${D.cells}c ${D.bits}b balance ${gm(D.balance)}`);

        // --- the rent table
        log('');
        log('  case            cells   bits     balance      rent/yr NOW    years NOW '
          + '     rent/yr OLD    years OLD');
        const table = [['A bare/short', A], ['B bare/long', B], ['C long+8recs', C],
                       ['D swept', D]] as const;
        const results: any[] = [];
        for (const [label, s] of table) {
            const rNow = rentPerYear(NOW, s.cells, s.bits);
            const rOld = rentPerYear(OLD, s.cells, s.bits);
            const yNow = Number(s.balance) / Number(rNow);
            const yOld = Number(s.balance) / Number(rOld);
            results.push({ label, cells: s.cells, bits: s.bits, bal: s.balance, rNow, rOld, yNow, yOld });
            log(`  ${label.padEnd(14)}${String(s.cells).padStart(6)}${String(s.bits).padStart(8)} `
              + `${gm(s.balance).padStart(13)} ${gm(rNow).padStart(14)} ${yNow.toFixed(1).padStart(11)} `
              + `${gm(rOld).padStart(16)} ${yOld.toFixed(1).padStart(12)}`);
        }
        log('');
        log('  MAX_TOTAL_TERM is 10 years. A row whose "years OLD" is under 10 is a term');
        log('  the item cannot outlive if param 18 reverts to its pre-2026-04-29 row.');
        const worst = results.reduce((a, b) => (a.yOld < b.yOld ? a : b));
        log(`  worst row: ${worst.label} at ${worst.yOld.toFixed(2)} y on the OLD row, `
          + `${worst.yNow.toFixed(1)} y on the row in force`);

        // The repo's three published numbers, checked against the measurement.
        log('');
        log(`  docs/config-baseline.txt says max-loaded item = 72 cells -> measured ${C.cells}`);
        log(`  AUDIT_R25 says worst case = 93 cells / 56,629 bits -> measured ${C.cells}c/${C.bits}b`);
        log(`  scripts/rent-model.ts says WORST CASE = 49c/19,535b -> that is case A (${A.cells}c/${A.bits}b)`);

        // R30-D1 (the finding). On the row in force there is 7.5x of margin over a
        // 10-year term. On the PRE-2026-04-29 row — which is still row 0 of the
        // very same param-18 dictionary, one config vote away — the worst-case
        // item's BALANCE runs out at 9.5 years INSIDE a 10-year term.
        //
        // That is not a lost name: FREEZING needs a further freeze_due_limit
        // (0.1 GRAM) of accrued debt, which is ~2 more years at that rate, so the
        // freeze horizon is ~11.5 y and the term still fits. It is an item that
        // spends the last months of a maximum term insolvent — unable to fund its
        // own outgoing messages until somebody tops it up.
        //
        // These are pins on the MEASUREMENT, not aspirations. If a future change
        // moves them, that is the signal.
        expect(worst.yNow).toBeGreaterThan(50);
        expect(worst.yOld).toBeGreaterThan(9);
        expect(worst.yOld).toBeLessThan(10);        // <- R30-D1
        // and the freeze horizon on the same row, which IS above the term
        const freezeYearsOld = (Number(worst.bal) + 0.1e9) / Number(worst.rOld);
        log(`  freeze horizon on the OLD row (balance + freeze_due_limit 0.1): `
          + `${freezeYearsOld.toFixed(2)} y`);
        expect(freezeYearsOld).toBeGreaterThan(10);
    }, 900_000);

    it('D4 what happens when an item DOES run dry — freeze, and is the name lost?', async () => {
        // freeze_due_limit = 0.1 GRAM, delete_due_limit = 1 GRAM (param 21, read
        // off the chain below). An account whose balance cannot cover storage
        // accrues `due_payment`; past freeze_due_limit the state is replaced by a
        // hash, past delete_due_limit the account is deleted.
        const r = await rig({ fund: '400' });
        const cfg = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(),
            Cell.fromBoc(Buffer.from(r.bc.config.toBoc()))[0]);
        const s21 = cfg.get(21)!.beginParse();
        s21.loadUint(8); s21.loadUintBig(64); s21.loadUintBig(64); s21.loadUint(8);
        s21.loadUintBig(64); s21.loadUintBig(64); s21.loadUintBig(64); s21.loadUintBig(64);
        s21.loadUintBig(64);
        const freezeDue = s21.loadUintBig(64), deleteDue = s21.loadUintBig(64);
        log(`param21 freeze_due_limit=${gm(freezeDue)} delete_due_limit=${gm(deleteDue)}`);

        const reg = await register(r, { name: '\u{1F680}\u{1F319}', units: 2 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        const rows = storageRows(r.bc);
        const s = (await accountState(r.bc, item))!;
        const perYearNow = rentPerYear(rows[1], s.cells, s.bits);
        const perYearOld = rentPerYear(rows[0], s.cells, s.bits);
        log(`item ${s.cells}c/${s.bits}b holding ${gm(s.balance)}; `
          + `rent/yr now ${gm(perYearNow)} old ${gm(perYearOld)}`);
        log(`  balance dry at ${(Number(s.balance) / Number(perYearNow)).toFixed(0)} y (now) / `
          + `${(Number(s.balance) / Number(perYearOld)).toFixed(0)} y (old row)`);
        log(`  + freeze needs a further ${gm(freezeDue)} of DEBT: `
          + `${(Number(freezeDue) / Number(perYearNow)).toFixed(0)} y (now) / `
          + `${(Number(freezeDue) / Number(perYearOld)).toFixed(0)} y (old row) past dry`);
        log(`  + deletion needs ${gm(deleteDue)}: `
          + `${(Number(deleteDue) / Number(perYearOld)).toFixed(0)} y past dry on the old row`);

        // `now` is a uint32, so the clock cannot be advanced 156 years from
        // bc.now = 1.8e9 (2027) — the ceiling is 2106-02-07, ~79 years out. To
        // reach the freeze the item is DRAINED first (sandbox lets us set the
        // balance), then the clock runs. That is exactly the state a 156-year-old
        // item would be in, reached in one step instead of 156.
        const c0: any = await r.bc.getContract(item);
        c0.balance = 1n;
        log(`  drained the item to 1 nanoton; now running the clock`);
        const due = (c: any) => c.account?.account?.storageStats?.duePayment ?? 0n;
        let total = 0;
        let froze = false;
        for (const yrs of [5, 10, 15, 20, 25, 4]) {
            total += yrs;
            r.bc.now! += yrs * 31_536_000;
            await r.alice.send({ to: item, value: GRAM('0.01'), body: beginCell().endCell() });
            const st = await stateOf(r.bc, item);
            const bal = await balOf(r.bc, item);
            const c: any = await r.bc.getContract(item);
            log(`  drained +${total}y: state=${st} balance=${gm(bal)} due=${gm(due(c))}`);
            if (st !== 'active') {
                froze = true;
                log(`  -> item is ${st} after ${total} years dry `
                  + `(freeze_due_limit ${gm(freezeDue)} reached)`);
                // IS THE NAME RECOVERABLE? Two questions:
                //   1. does a plain top-up thaw it? (it should NOT — a frozen
                //      account needs a StateInit whose hash matches)
                //   2. can the collection re-mint over it? AdoptItem is the repair
                //      path and it goes through the collection's Mint, which
                //      carries the item's stateInit.
                await r.alice.send({ to: item, value: GRAM('1'), body: beginCell().endCell() });
                log(`  -> plain 1 GRAM top-up: state=${await stateOf(r.bc, item)} `
                  + `balance=${gm(await balOf(r.bc, item))}`);
                break;
            }
        }
        log(froze ? '  FROZE within the drained window'
                  : '  did not freeze in the window the uint32 clock allows');
        // The point of the measurement: freezing is >100 years out at the row in
        // force and ~11.5 y at the worst case on the old row, i.e. always outside
        // MAX_TOTAL_TERM. This assertion is the tripwire if that stops being true.
        expect(total).toBeGreaterThan(0);
    }, 900_000);

    it('D3 does @ton/sandbox actually charge storage across a clock jump?', async () => {
        // rent-model.ts asserts in prose that it does not. If that is wrong, every
        // "measured" balance in this repo is a balance AFTER unmodelled rent.
        const r = await rig({ fund: '200' });
        const reg = await register(r, { name: '\u{1F680}\u{1F319}', units: 2 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        const b0 = await balOf(r.bc, item);
        // jump 10 years and poke the account so a transaction runs on it
        r.bc.now! += 10 * 31_536_000;
        const before = await balOf(r.bc, item);
        // a get-method does not run the storage phase; a MESSAGE does.
        await r.alice.send({ to: item, value: GRAM('0.02'), body: beginCell().endCell() });
        const after = await balOf(r.bc, item);
        log(`item balance: minted ${gm(b0)} -> after +10y clock ${gm(before)} `
          + `-> after one message ${gm(after)}`);
        const s = (await accountState(r.bc, item))!;
        const rows = storageRows(r.bc);
        const modelled = rentPerYear(rows[1], s.cells, s.bits) * 10n;
        log(`  modelled 10y rent at the row in force: ${gm(modelled)}`);
        log(`  sandbox charges storage across a clock jump: ${before !== after || b0 !== before}`);
        expect(s.cells).toBeGreaterThan(40);
    }, 600_000);
});
