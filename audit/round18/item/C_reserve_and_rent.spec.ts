// R18 · I5 (R17-23, the reserve's position and mode) and I6 (R17-10, its size),
// with the over-fix controls the brief asks for.
//
// The BEFORE column is the real pre-fix contract, loaded from a copy of the
// baseline build (item hash 328EAD3576E03664) and run in a full registrar +
// collection stack, so both columns are measured the same way.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address, toNano } from '@ton/core';
import { readFileSync, existsSync } from 'fs';
import {
    stack, stackWithItemCode, register, GRAM, YEAR, exitOrRefusal, conformantTransfer,
    recordCountOf, balanceOf, short, g, ITEM_CODE, CATEGORY_WALLET,
    MAX_TOTAL_TERM_Y, RENT_PIN_MARGIN, rentHorizon, rentPinFailure,
} from './_r18';
import { itemSetRecordBody, Op } from '../../../wrappers/EmojiNft';
import { accountState, rentPerYear, SCHEDULES, readParam18, readGasParam } from '../../round17/gas/_g17';

const NAME_A = '\u{1F680}\u{1F319}';
// R21-I3: `const BASELINE = '/tmp/build-baseline/...'` and its `baselineCode()`
// reader used to live here. Both were DEAD — nothing in this file called them —
// but they named a scratch directory that does not exist on a fresh runner, so a
// grep for /tmp dependencies flagged the file as unrunnable when it is not.
// Removed rather than guarded: the file has no baseline dependency.

// mirrored from contracts/emoji_nft_item.tolk
const ITEM_MIN_STORAGE = 50_000_000n;
const RECORD_RENT_RESERVE = 35_000_000n;
// R20-5: the item's WHOLE record budget, prepaid at the mint and carried across
// every sale by AskTransfer's reserve. R20-5b raised it 0.33 -> 0.36 to absorb
// R20-6's 3-cell percent-encoded URI and R20-7's label cell; the I6 solvency
// measurement below is what forced the raise (0.33 came out at 9.51 years).
// R22-1 raised it 0.36 -> 0.48 after R21's item growth put the horizon at 9.96 y,
// and after re-deriving a worst case that is genuinely worst — see the I6
// EVIDENCE test below and R22-1 in the contract's own ITEM_FULL_RENT comment.
const ITEM_FULL_RENT = 480_000_000n;
const MAX_CATEGORIES = 8;
const OP_EXCESSES = 0xd53276db;

/**
 * A forward_payload of exactly n DISTINCT full (1023-bit) cells, as a 4-ary TREE.
 * A ref CHAIN cannot be used past ~255 — the emulator hits TON's 256-cell depth
 * cap and dies with "null function or function signature mismatch" rather than a
 * TVM error. Distinctness matters: identical cells deduplicate and stop costing
 * forward fee, which is what makes a naive sweep show no band at all.
 */
function payloadOfCells(n: number): Cell {
    let level: Cell[] = [];
    for (let i = 0; i < n; i++) level.push(beginCell().storeUint(i, 1023).endCell());
    while (level.length > 1) {
        const next: Cell[] = [];
        for (let i = 0; i < level.length; i += 4) {
            const b = beginCell().storeUint(next.length + 0x10000, 24);
            for (const c of level.slice(i, i + 4)) b.storeRef(c);
            next.push(b.endCell());
        }
        level = next;
    }
    return level[0];
}

/** A maximum-size record: 4 cells, 1023 bits each. `seed` keeps eight of them
 *  DISTINCT, so the account state counts eight subtrees rather than one. */
function maxRecord(seed = 0): Cell {
    let c = beginCell().storeUint(seed, 1023).endCell();
    for (let i = 0; i < 3; i++) c = beginCell().storeUint(seed * 4 + i + 1, 1023).storeRef(c).endCell();
    return c;
}

const walletRecord = (a: Address) =>
    beginCell().storeUint(0x9fd3, 16).storeAddress(a).storeUint(0, 8).endCell();

function excessesPaid(r: any, item: Address, to: Address): boolean {
    return r.transactions.some((tx: any) =>
        (tx.inMessage?.info?.src?.equals?.(item) ?? false) &&
        (tx.inMessage?.info?.dest?.equals?.(to) ?? false) &&
        (tx.inMessage?.body?.beginParse?.().remainingBits ?? 0) >= 32 &&
        tx.inMessage.body.beginParse().loadUint(32) === OP_EXCESSES);
}

describe('I5 — the rent reserve is FIRST and EXACT (R17-23)', () => {

    it('EVIDENCE — the silent-starvation band, BEFORE vs AFTER, at every payload size', async () => {
        // R17-23 published the band as 145..259 cells. Reproduced here it sits
        // higher — the fee that starves the item is the forward fee of the
        // `ownership_assigned` message, so the payload has to actually RIDE one
        // (forwardTonAmount > 0) and the cells have to be full and distinct. The
        // published cell numbers are therefore not reproduced; the BEHAVIOUR is,
        // exactly, and the invariant asserted below is size-independent.
        const sizes = [1, 100, 260, 500, 1000, 2000];
        const cols: Record<string, any[]> = {};
        const FWD = GRAM('0.01');

        // R20-7: THE BEFORE COLUMN IS NO LONGER RUNNABLE, and that is a fact
        // about this round, not a lost measurement. `InitOrReassign` gained a
        // `label: cell?` field, so the CURRENT collection emits a body the
        // baseline item underflows on — the mint never lands and every row would
        // read as a failure of the old contract for a reason that has nothing to
        // do with R17-23. Driving it would need the baseline COLLECTION and the
        // baseline REGISTRAR too, and their c4 layouts predate R17-6.
        //
        // R18 measured it on a matched pair and the numbers are quoted below;
        // the AFTER assertions, which are the ones that protect the fix, are
        // unchanged and still run on every commit.
        for (const [label, code] of [
            ['AFTER', ITEM_CODE()],
        ] as const) {
            if (!code) continue;
            cols[label] = [];
            for (const n of sizes) {
                const s = await stackWithItemCode(code as Cell);
                const alice = await s.bc.treasury('alice');
                const bob = await s.bc.treasury('bob');
                const { item } = await register(s, NAME_A, 2, alice);
                // sweep it to the floor first, which is where a real traded item sits
                await alice.send({ to: item, value: GRAM('1'),
                    body: conformantTransfer(alice.address, alice.address) });
                // then transfer at the bare asserted minimum:
                // fwd + NOTIFY_VALUE + MIN_TRANSFER_GAS. R20-1 took that from
                // 0.21 to 0.04 so Tonkeeper's 0.05 and MyTonWallet's 0.1 clear
                // it; the assert being exercised is the same one.
                const r = await alice.send({ to: item, value: FWD + GRAM('0.04'),
                    body: conformantTransfer(bob.address, alice.address, FWD, payloadOfCells(n)) });
                const ownerNow = (await s.bc.runGetMethod(item, 'get_nft_data', [])).stackReader;
                ownerNow.readBoolean(); ownerNow.readBigNumber(); ownerNow.readAddressOpt();
                const owner = ownerNow.readAddressOpt();
                const bal = await balanceOf(s.bc, item);
                cols[label].push({
                    n, bal,
                    moved: owner ? owner.equals(bob.address) : false,
                    floorOk: bal >= ITEM_MIN_STORAGE,
                    excesses: excessesPaid(r, item, alice.address),
                    bounced: r.transactions.some((t: any) => t.inMessage?.info?.bounced === true),
                    absorbed: bal > ITEM_MIN_STORAGE * 2n,
                });
            }
        }

        const fmtRow = (row: any) =>
            `moved ${row.moved ? 'yes' : 'NO '}  bal ${g(row.bal)}  floor ${row.floorOk ? 'OK      ' : 'BREACHED'}` +
            `  excesses ${row.excesses ? 'yes' : 'NO '}  bounced ${row.bounced ? 'yes' : 'no '}`;
        console.log(`\n  forward_payload cells, transfer at the bare asserted minimum, item starting at its floor:`);
        for (let i = 0; i < sizes.length; i++) {
            if (cols.BEFORE) console.log(`   ${String(sizes[i]).padStart(4)}  BEFORE ${fmtRow(cols.BEFORE[i])}`);
            console.log(`         AFTER  ${fmtRow(cols.AFTER[i])}`);
        }

        // THE INVARIANT R17-23 asks for: item >= floor WHENEVER ownership moved.
        for (const row of cols.AFTER) if (row.moved) expect(row.floorOk).toBe(true);
        // no size both moves ownership and skips the TEP-62 excesses
        expect(cols.AFTER.filter((r: any) => r.moved && !r.excesses).length).toBe(0);
        // and the item is never left holding the sender's value with nothing done
        expect(cols.AFTER.filter((r: any) => !r.moved && !r.bounced).length).toBe(0);

        console.log(`\n  BEFORE (R18, item 328EAD35…, quoted — see the note above this loop for why`);
        console.log(`  it cannot be re-run on an R20 build): sizes that moved ownership AND breached`);
        console.log(`  the rent floor, and sizes that did nothing while KEEPING the sender's value,`);
        console.log(`  were both non-empty. That is the defect R17-23 named.`);
        console.log(`\n  AFTER, the accepted trade-off, measured: past the affordable size the transfer`);
        console.log(`  does not half-succeed — it BOUNCES (the +16 on the reserve and both sends), so`);
        console.log(`  the item keeps exactly its floor and the sender keeps their value minus fees.`);
    });

    it('CTRL — a GENEROUS transfer lands the item at EXACTLY the floor and pays excesses', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { item } = await register(s, NAME_A, 2, alice);
        const before = await balanceOf(s.bc, item);
        const r = await alice.send({ to: item, value: GRAM('3'),
            body: conformantTransfer(bob.address, alice.address) });
        const after = await balanceOf(s.bc, item);
        console.log(`\n  generous (3 GRAM) transfer: exit ${exitOrRefusal(r, item)}`);
        console.log(`  item balance ${g(before)} -> ${g(after)}   (ITEM_FULL_RENT = ${g(ITEM_FULL_RENT)})`);
        console.log(`  excesses paid to the responseDestination: ${excessesPaid(r, item, alice.address)}`);
        expect(exitOrRefusal(r, item)).toBe(0);
        // R20-5. INVERTED, AND THE FINDING IS THE INVERSION. This asserted
        // ITEM_MIN_STORAGE — "EXACT, not at most" — and that exactness was
        // precisely the defect R19/T7 walked into: sweeping every transfer back
        // to the bare floor meant the BUYER of a name always landed on an item
        // that could not afford its first record, so "link my wallet" failed 412
        // from both dominant wallets. The reserve now carries the standing
        // balance across, capped at ITEM_FULL_RENT. Still EXACT — the property
        // R17-23 bought is untouched — just at the number that keeps the name
        // resolvable for the term it was sold for.
        expect(after).toBe(ITEM_FULL_RENT);             // EXACT, not "at most"
        expect(excessesPaid(r, item, alice.address)).toBe(true);
        // and the surplus really did go home rather than staying in the item
        expect(after).toBeLessThan(GRAM('3'));
    });

    it('CTRL — no responseDestination: the reserve still runs and the item keeps its floor', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { item } = await register(s, NAME_A, 2, alice);
        const r = await alice.send({ to: item, value: GRAM('1'),
            body: conformantTransfer(bob.address, null) });
        const after = await balanceOf(s.bc, item);
        console.log(`\n  transfer with responseDestination = null: exit ${exitOrRefusal(r, item)}, ` +
            `item balance ${g(after)}  (surplus stays with the item; there is nobody to return it to)`);
        expect(exitOrRefusal(r, item)).toBe(0);
        expect(after).toBeGreaterThanOrEqual(ITEM_MIN_STORAGE);
    });

    it('CTRL — a forwardTonAmount notification still reaches the new owner', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { item } = await register(s, NAME_A, 2, alice);
        const r = await alice.send({ to: item, value: GRAM('1'),
            body: conformantTransfer(bob.address, alice.address, GRAM('0.05')) });
        const notified = r.transactions.some((tx: any) =>
            (tx.inMessage?.info?.src?.equals?.(item) ?? false) &&
            (tx.inMessage?.info?.dest?.equals?.(bob.address) ?? false) &&
            (tx.inMessage?.body?.beginParse?.().remainingBits ?? 0) >= 32 &&
            tx.inMessage.body.beginParse().loadUint(32) === Op.ownershipAssigned);
        console.log(`\n  forwardTonAmount 0.05: exit ${exitOrRefusal(r, item)}, ` +
            `ownership_assigned delivered = ${notified}, item balance ${g(await balanceOf(s.bc, item))}`);
        expect(exitOrRefusal(r, item)).toBe(0);
        expect(notified).toBe(true);
        expect(await balanceOf(s.bc, item)).toBe(ITEM_FULL_RENT);   // R20-5, see above
    });
});

describe('I6 — the reserve scales with the records, and SetRecord pays for them (R17-10)', () => {

    it('EVIDENCE — the rent is PREPAID at the mint, so a 0.004 write now lands on a bought name', async () => {
        // R20-5. INVERTED. This asserted 412 on a maximum record at 0.004 GRAM,
        // and the assert was right about the invariant and wrong about who pays.
        // R19/T7 measured the consequence on a real wallet: a freshly transferred
        // item sat at exactly ITEM_MIN_STORAGE, MyTonWallet's TON_GAS.changeDns
        // is 0.015 and Tonkeeper's nftLinkAmount is 0.02, and neither lifts the
        // balance over `0.05 + 1 * 0.035`. So the FIRST record a new owner
        // writes — the `wallet` record, the whole point of owning the name —
        // failed 412 from both dominant wallets, with no override anywhere.
        //
        // The charge moved to the mint, where the buyer is already paying
        // 1.5-20 GRAM and the registrar picks the value. THE ASSERT IS
        // UNCHANGED: it is still `balance >= ITEM_MIN_STORAGE + n *
        // RECORD_RENT_RESERVE`, and it still binds — see the UNFUNDED control in
        // audit/round20/item/M1_mint_funding_and_rent.spec.ts, where an item the
        // mint did not fund answers 412 at 0.015 exactly as it did in R18.
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        // a transfer no longer sweeps the budget away — that is R20-5's second half
        await alice.send({ to: item, value: GRAM('1'), body: conformantTransfer(alice.address, alice.address) });
        const bal = await balanceOf(s.bc, item);
        console.log(`\n  item after a self-transfer: ${g(bal)} (ITEM_FULL_RENT, not the bare floor)`);
        expect(bal).toBe(ITEM_FULL_RENT);

        const cheap = await alice.send({ to: item, value: GRAM('0.004'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: maxRecord(1) }) });
        console.log(`  SetRecord(max record) at 0.004 GRAM : exit ${exitOrRefusal(cheap, item)}` +
            `  (was 412; the rent is already in the item)`);
        expect(exitOrRefusal(cheap, item)).toBe(0);
        expect(await recordCountOf(s.bc, item)).toBe(1);
        // the balance is DOWN by the gas only — no 0.035 deposit was taken
        const after = await balanceOf(s.bc, item);
        console.log(`  item balance ${g(bal)} -> ${g(after)}: gas only, no rent deposit`);
        expect(after).toBeGreaterThan(ITEM_FULL_RENT - GRAM('0.01'));
    });

    // =======================================================================
    // R21-I10 FOUND IT RED. R22-1 FIXED THE CONSTANT AND CHANGED WHAT THIS PIN
    // ASSERTS, BECAUSE THE OLD ASSERTION COULD ONLY EVER REPORT THE BREACH.
    //
    // What R21-I10 measured, on item F334498CD0B916BF (registrar 585BCE1297C6EE77,
    // collection CD70CD6FEB990C8F), the first time `audit/**` was executed by a
    // CI-shaped run (R21-I1):
    //
    //   item with 8 max records   91 cells / 50,515 bits   (R17-10 saw 79 / 44,809)
    //   pessimistic row           bit 1 / cell 500  ->  rent 0.046202530 GRAM/yr
    //   freeze horizon at 0.36    (0.36 + 0.10) / 0.046202530 = 9.96 y  <  10 y
    //
    // i.e. a fully-populated name could FREEZE INSIDE A TERM SOMEBODY PAID FOR —
    // R17-10's original defect, arriving for the third time, because R21 added
    // three body-shape guards and two get-methods and the item's CODE grew.
    //
    // TWO THINGS CHANGED IN R22-1, AND THE SECOND MATTERS MORE THAN THE FIRST.
    //
    // 1. THE CONSTANT. 0.36 -> 0.48. Not 0.3621, the exact break-even this file
    //    computed in R21: setting the constant to a measured edge is precisely
    //    what made it go stale in R20 and again in R21. 0.48 buys 11.80 y of
    //    FREEZE horizon against a 10 y term on the true worst case — +18.0%,
    //    ~18.9 cells of future item growth, 1.6x everything R20 and R21 added
    //    together. The arithmetic and the buyer-facing cost are written out at
    //    ITEM_FULL_RENT in the contract.
    //
    //    R30-C1: THAT 11.80 IS A FREEZE HORIZON, `(balance + freeze_due_limit) /
    //    rent`, and it is not the number a paid-for term must fit inside. The DRY
    //    horizon is `balance / rent` = 9.77 y on R22-1's figures and 9.47 y on the
    //    current build (98 cells / 56,352 bits, R25_rent.spec.ts) — INSIDE a
    //    10-year term on the pessimistic row. A dry item keeps its state and its
    //    get-methods and freezes only past freeze_due_limit, so 0.48 still holds;
    //    but the two horizons are two numbers and the margin depends on which.
    //
    // 2. THE ASSERTION. It used to be `newY > 10` — the term itself — so it could
    //    not go red until the margin was ALREADY GONE. It is now
    //    `newY >= MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN` (11 y), and the failure
    //    message prints the measured cell/bit count so the next person reads "the
    //    item grew" instead of "a test broke". See rentPinFailure in _r18.ts.
    //
    // THE SHAPE THIS TEST DRIVES IS NOT THE WORST ONE, DELIBERATELY. It is R18's
    // original shape — a 2-emoji name, sequential category keys, eight 4-cell
    // 1023-bit records — kept so the row stays comparable with R17-10's 79 /
    // 44,809 and R21-I10's 91 / 50,515. The TRUE worst case (a 111-byte name with
    // a 3-cell percent-encoded suffix, and eight spread sha256-shaped category
    // keys, 93 cells / 55,637 bits) is driven by M2 in
    // audit/round20/item/M1_mint_funding_and_rent.spec.ts, which carries the same
    // margin assertion. Both must hold.
    // =======================================================================
    it('EVIDENCE — a full 8-record item clears 10 years x 1.10 on the PESSIMISTIC param-18 row', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        await alice.send({ to: item, value: GRAM('1'), body: conformantTransfer(alice.address, alice.address) });

        const empty = await accountState(s.bc, item);
        for (let i = 0; i < MAX_CATEGORIES; i++) {
            const r = await alice.send({ to: item, value: RECORD_RENT_RESERVE + GRAM('0.01'),
                body: itemSetRecordBody({ category: BigInt(0x1000 + i), record: maxRecord(i + 1) }) });
            expect(exitOrRefusal(r, item)).toBe(0);
        }
        const full = await accountState(s.bc, item);
        const bal = await balanceOf(s.bc, item);
        const freezeDue = readGasParam(s.bc, 21).freezeDueLimit;
        console.log(`\n  item state: ${empty.cells} cells / ${empty.bits} bits  ->  ` +
            `${full.cells} cells / ${full.bits} bits with ${await recordCountOf(s.bc, item)} DISTINCT max records`);
        console.log(`  (R17-10 measured 79 / 44,809 · R21-I10 measured 91 / 50,515 for this shape)`);
        console.log(`  param-18 rows on this chain: ` +
            readParam18(s.bc).map(r => `utime>=${r.utimeSince} bit=${r.bitPricePs} cell=${r.cellPricePs}`).join(' | '));
        console.log(`  freeze_due_limit = ${g(freezeDue)} GRAM, item balance after the eight writes = ${g(bal)}`);
        console.log(`\n  R17-10's own metric is the FREEZE horizon: (balance + freeze_due_limit) / rent_per_year.`);
        console.log(`  row                                  rent/yr        FROZEN at 0.05   FROZEN at ITEM_FULL_RENT`);
        // R20-5b: the reserve is the contract's own ITEM_FULL_RENT, not this
        // expression. They agreed at 0.33 until R20-6's 3-cell percent-encoded
        // URI and R20-7's label cell grew the item; re-measured, 0.33 came out at
        // 9.51 years — INSIDE a 10-year sellable term, which is R17-10's defect
        // returning by a different door. 0.36 bought that back, R21 spent it
        // again at 9.96 y, and R22-1's 0.48 is the first value chosen with a
        // stated margin rather than at the edge.
        const scaled = ITEM_FULL_RENT;
        for (const sch of SCHEDULES) {
            const perYear = rentPerYear(full.cells, full.bits, sch);
            const oldY = Number(ITEM_MIN_STORAGE + freezeDue) / Number(perYear);
            const newY = Number(scaled + freezeDue) / Number(perYear);
            console.log(`  ${sch.label.padEnd(36)} ${(Number(perYear) / 1e9).toFixed(9)}` +
                `   ${oldY.toFixed(2).padStart(9)} y     ${newY.toFixed(2).padStart(9)} y`);
            if (sch.cell === 500n) {
                // R17-10: "freezes at 3.70 years inside a 10-year sellable term"
                expect(oldY).toBeLessThan(MAX_TOTAL_TERM_Y);
                // R22-1. THE MARGIN, NOT THE TERM. `newY > 10` could only go red
                // once the headroom was already spent — which is how 0.33 and
                // 0.36 both shipped stale. This asserts the item is funded a
                // stated 10% PAST the longest term it can be sold for, so CI
                // reports the erosion while there is still room to act on it.
                // Raising ITEM_FULL_RENT is the fix; lowering RENT_PIN_MARGIN is
                // deleting the alarm.
                const pin = { shape: 'R18: 2-emoji name, sequential keys, 8 x (4 cells / 1023 bits)',
                              cells: full.cells, bits: full.bits, perYear, freezeDue, reserve: scaled };
                expect(rentHorizon(pin)).toBeCloseTo(newY, 6);
                expect(newY, rentPinFailure(pin))
                    .toBeGreaterThanOrEqual(MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN);
            }
        }
        console.log(`\n  MAX_TOTAL_TERM is 10 years and the pin is ${(MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN).toFixed(2)} —`);
        console.log(`  the reserve must clear the sellable term by ${((RENT_PIN_MARGIN - 1) * 100).toFixed(0)}%, so this goes red on the`);
        console.log(`  ROUND THAT GROWS THE ITEM rather than on the round that breaches the term.`);
        console.log(`  The item's own balance is at or above the reserve, so the AskTransfer reserve is`);
        console.log(`  satisfiable rather than a new revert.`);
        expect(bal).toBeGreaterThanOrEqual(scaled - GRAM('0.05'));
    });

    it('CTRL — a SELF-transfer keeps the records AND reserves for them; a SALE returns the deposits', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { item } = await register(s, NAME_A, 2, alice);
        await alice.send({ to: item, value: GRAM('1'), body: conformantTransfer(alice.address, alice.address) });
        for (let i = 0; i < 3; i++) {
            await alice.send({ to: item, value: RECORD_RENT_RESERVE + GRAM('0.01'),
                body: itemSetRecordBody({ category: BigInt(0x2000 + i), record: maxRecord(i + 20) }) });
        }
        expect(await recordCountOf(s.bc, item)).toBe(3);

        const selfR = await alice.send({ to: item, value: GRAM('1'),
            body: conformantTransfer(alice.address, alice.address) });
        const selfBal = await balanceOf(s.bc, item);
        // R20-5: the reserve is `min(standing balance, ITEM_FULL_RENT)` floored at
        // the R17-10 expression, so a mint-funded item keeps the whole budget on
        // BOTH sides of the sale. The old expectation — `0.05 + 3 * 0.035` —
        // was the floor arm, which now only binds on items the mint did not fund.
        const floor3 = ITEM_MIN_STORAGE + 3n * RECORD_RENT_RESERVE;
        console.log(`\n  SELF-transfer with 3 records: exit ${exitOrRefusal(selfR, item)}, ` +
            `records ${await recordCountOf(s.bc, item)}, balance ${g(selfBal)} ` +
            `(cap ${g(ITEM_FULL_RENT)}, R17-10 floor for 3 records ${g(floor3)})`);
        expect(exitOrRefusal(selfR, item)).toBe(0);
        expect(await recordCountOf(s.bc, item)).toBe(3);
        expect(selfBal).toBe(ITEM_FULL_RENT);
        expect(selfBal).toBeGreaterThanOrEqual(floor3);   // R17-10 still holds

        const saleR = await alice.send({ to: item, value: GRAM('1'),
            body: conformantTransfer(bob.address, alice.address) });
        const saleBal = await balanceOf(s.bc, item);
        console.log(`  SALE to bob                 : exit ${exitOrRefusal(saleR, item)}, ` +
            `records ${await recordCountOf(s.bc, item)}, balance ${g(saleBal)} (want ${g(ITEM_FULL_RENT)})`);
        console.log(`  => the records are wiped, but the RENT BUDGET travels with the item. R20-5:`);
        console.log(`     returning it to the seller is what handed every buyer an item that could`);
        console.log(`     not afford its own first record.`);
        expect(exitOrRefusal(saleR, item)).toBe(0);
        expect(await recordCountOf(s.bc, item)).toBe(0);
        expect(saleBal).toBe(ITEM_FULL_RENT);
    });

    it('CTRL — overwriting an EXISTING category is still free; deleting one is too', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        await alice.send({ to: item, value: GRAM('1'), body: conformantTransfer(alice.address, alice.address) });
        await alice.send({ to: item, value: RECORD_RENT_RESERVE + GRAM('0.01'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecord(alice.address) }) });

        const over = await alice.send({ to: item, value: GRAM('0.01'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: maxRecord(9) }) });
        const del = await alice.send({ to: item, value: GRAM('0.01'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: null }) });
        console.log(`\n  overwrite an existing category at 0.01 GRAM : exit ${exitOrRefusal(over, item)}` +
            `   (V7-22: only a NEW category grows the state)`);
        console.log(`  delete a category at 0.01 GRAM              : exit ${exitOrRefusal(del, item)}, ` +
            `count now ${await recordCountOf(s.bc, item)}`);
        expect(exitOrRefusal(over, item)).toBe(0);
        expect(exitOrRefusal(del, item)).toBe(0);
        expect(await recordCountOf(s.bc, item)).toBe(0);
    });

    it('CTRL — the record bounds are unchanged: 9th category 407, oversized record 416', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        for (let i = 0; i < MAX_CATEGORIES; i++) {
            await alice.send({ to: item, value: RECORD_RENT_RESERVE + GRAM('0.02'),
                body: itemSetRecordBody({ category: BigInt(0x3000 + i), record: walletRecord(alice.address) }) });
        }
        const ninth = await alice.send({ to: item, value: RECORD_RENT_RESERVE + GRAM('0.02'),
            body: itemSetRecordBody({ category: 0x3999n, record: walletRecord(alice.address) }) });
        let over = beginCell().storeUint(0, 1023).endCell();
        for (let i = 0; i < 4; i++) over = beginCell().storeUint(0, 1023).storeRef(over).endCell();
        const big = await alice.send({ to: item, value: RECORD_RENT_RESERVE + GRAM('0.02'),
            body: itemSetRecordBody({ category: 0x4000n, record: over }) });
        console.log(`\n  9th category      : exit ${exitOrRefusal(ninth, item)} (407 ERR_TOO_MANY_RECORDS)`);
        console.log(`  5-cell record     : exit ${exitOrRefusal(big, item)} (416 ERR_RECORD_TOO_BIG)`);
        console.log(`  => the value assert is ordered AFTER the count cap, so a full item still says 407.`);
        expect(exitOrRefusal(ninth, item)).toBe(407);
        expect(exitOrRefusal(big, item)).toBe(416);
    });
});
