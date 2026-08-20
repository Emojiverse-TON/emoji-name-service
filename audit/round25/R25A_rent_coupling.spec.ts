// R25-A — R25-3 and R25-4 are one finding, and the coupling runs through THREE
// consumers of `ITEM_MIN_STORAGE`, not one.
//
// The claim this round was handed:
//
//   "the assert at applyRecordWrite is on getOriginalBalance(), NOT on
//    in.valueCoins, so raising ITEM_MIN_STORAGE to 0.116 means an adopted item at
//    balance ~0.078 fails the assert at newCount = 0 and can therefore NEVER
//    write a record."
//
// Half right, and the half that is wrong decides the whole option space.
// `getOriginalBalance()` is the balance at the START of the compute phase, which
// on TON already includes the incoming message's value — so the assert is
// ALREADY `held + in.valueCoins >= floor`, and a caller with a fatter message
// clears it. What a raise really costs is not "never", it is "more than a stock
// wallet's hardcoded record-write value", which is R19/T7's harm.
//
// And the consumer nobody named is `AskTransfer`, which clamps its RAWRESERVE UP
// to the same expression — see R25A_transfer_floor.spec.ts, which is why
// `ITEM_MIN_STORAGE` was left at 0.05.
//
// WHAT SHIPPED: R25-4 fixed, by DELETING the adopt/issue funding split. R25-3's
// constants left alone. This file pins both decisions, with the pre-fix
// behaviour preserved as a compiled variant so the BEFORE column stays real.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import { stackV, wireV } from './_stackv';
import { variant } from './_variant';
import {
    register, GRAM, exitOrRefusal, balanceOf, g, conformantTransfer, recordCountOf,
} from '../round18/item/_r18';
import { itemSetRecordBody } from '../../wrappers/EmojiNft';
import {
    regNameHash, adoptItemBody, renewV2Body, ADOPT_ITEM_MIN_VALUE,
} from '../../wrappers/EmojiRegistrarV4';
import { accountState, rentPerYear, readGasParam } from '../round17/gas/_g17';

const ITEM_MIN_STORAGE   =  50_000_000n;
const RECORD_RENT_RESERVE=  35_000_000n;
const ITEM_FULL_RENT     = 480_000_000n;
const MINT_VALUE_FUNDED  = 500_000_000n;
const PUSH_TERM_GAS      =  20_000_000n;
const MAX_CATEGORIES = 8;
const MAX_TOTAL_TERM_Y = 10;
const RENT_PIN_MARGIN = 1.10;                  // R22-1's doctrine: red at 11 y, not at 10
const PESSIMISTIC = { bit: 1n, cell: 500n };
const NAME_A = '\u{1F680}\u{1F319}';

// The two hardcoded record-write values R19/T7 named, neither overridable by a user.
const MYTONWALLET_CHANGE_DNS = 15_000_000n;
const TONKEEPER_NFT_LINK     = 20_000_000n;

const SPREAD = [...Array(MAX_CATEGORIES)].map((_, i) => (BigInt(i) << 253n) | 1n);
function maxRecordChain(seed: number): Cell {
    let c = beginCell().storeUint(seed, 1023).endCell();
    for (let i = 0; i < 3; i++) c = beginCell().storeUint(seed * 4 + i + 1, 1023).storeRef(c).endCell();
    return c;
}
const horizon = (bal: bigint, freezeDue: bigint, perYear: bigint) =>
    Number(bal + freezeDue) / Number(perYear);

/** The PRE-R25-4 registrar: the adopt/issue funding split, restored from source. */
const splitRegistrar = () => variant('emoji_registrar_v4', [
    { from: '        value: MINT_VALUE_FUNDED as coins,\n        dest: collection,',
      to:   '        value: (adopt ? 80000000 : MINT_VALUE_FUNDED) as coins,\n        dest: collection,' },
    { from: 'if ((in.valueCoins as int) < MINT_VALUE_FUNDED + PUSH_TERM_GAS) {',
      to:   'if ((in.valueCoins as int) < 80000000 + PUSH_TERM_GAS) {' },
]);
/** R25-3's proposed constants, for the option that was refused. */
const raisedItem = () => variant('emoji_nft_item', [
    { from: 'const ITEM_MIN_STORAGE = 50000000;', to: 'const ITEM_MIN_STORAGE = 116000000;' },
    { from: 'const RECORD_RENT_RESERVE = 35000000;', to: 'const RECORD_RENT_RESERVE = 36000000;' },
]);

/**
 * The R17-1 / R14-3 adopt cohort, end to end: the name is sold while the
 * registrar is not yet pointed at the collection, so the mint never lands; the
 * collection is wired afterwards and a stranger pays for `AdoptItem`.
 * 10 years of term (5 bought + 5 renewed) — MAX_TOTAL_TERM.
 */
async function adoptCohort(opts: { itemCode?: Cell; regCode?: Cell; adoptValue?: bigint } = {}) {
    const s = await stackV({ itemCode: opts.itemCode, regCode: opts.regCode, wire: false });
    const alice = await s.bc.treasury('r25a-alice');
    const healer = await s.bc.treasury('r25a-healer');
    const { h, item } = await register(s as any, NAME_A, 2, alice, 5);
    const price5 = (await s.bc.runGetMethod(s.registrar, 'priceRenew',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 5n } as any])).stackReader.readBigNumber();
    await alice.send({ to: s.registrar, value: price5 + GRAM('1'), body: renewV2Body({ nameHash: h, numYears: 5 }) });
    await wireV(s);
    const before = await balanceOf(s.bc, healer.address);
    const r = await healer.send({ to: s.registrar,
        value: opts.adoptValue ?? (ADOPT_ITEM_MIN_VALUE + GRAM('0.01')), body: adoptItemBody(h) });
    const after = await balanceOf(s.bc, healer.address);
    // the item is only active if the adopt actually landed — a refused adopt
    // never deploys it, which is itself part of what this file asserts
    let termY = 0;
    try {
        const nr = await s.bc.runGetMethod(item, 'get_name_record', []);
        termY = (nr.stackReader.readNumber() - (s.bc.now as number)) / 31_536_000;
    } catch { /* not deployed */ }
    return { s, alice, healer, h, item, r, healerCost: before - after, termY };
}

async function itemHealth(s: any, item: any) {
    const bal = await balanceOf(s.bc, item);
    const st = await accountState(s.bc, item);
    const perYear = rentPerYear(st.cells, st.bits, PESSIMISTIC);
    const freezeDue = readGasParam(s.bc, 21).freezeDueLimit;
    return { bal, st, perYear, h: horizon(bal, freezeDue, perYear) };
}

describe('R25-A1 — R25-4: what AdoptItem lands the repaired item on', () => {
    it('BEFORE (the split, compiled from source): 0.078 and a 9.41 y horizon vs a 10 y term', async () => {
        const regCode = (await splitRegistrar()).code;
        const c = await adoptCohort({ regCode, adoptValue: GRAM('0.11') });
        expect(exitOrRefusal(c.r, c.s.registrar)).toBe(0);
        const hh = await itemHealth(c.s, c.item);
        console.log(`\n  BEFORE  healer paid ${g(c.healerCost)} -> item ${g(hh.bal)}`);
        console.log(`          ${hh.st.cells} cells / ${hh.st.bits} bits, ${g(hh.perYear)}/yr (pessimistic row)`);
        console.log(`          FREEZE HORIZON ${hh.h.toFixed(2)} y   vs a ${c.termY.toFixed(2)} y term  <-- R25-4`);
        expect(hh.bal).toBeLessThan(GRAM('0.08'));
        expect(hh.h).toBeLessThan(MAX_TOTAL_TERM_Y);
    }, 900_000);

    it('AFTER: a repaired item is funded exactly like a purchased one', async () => {
        const c = await adoptCohort();
        expect(exitOrRefusal(c.r, c.s.registrar)).toBe(0);
        const hh = await itemHealth(c.s, c.item);
        console.log(`\n  AFTER   healer paid ${g(c.healerCost)} -> item ${g(hh.bal)}`);
        console.log(`          FREEZE HORIZON ${hh.h.toFixed(2)} y   vs a ${c.termY.toFixed(2)} y term`);
        console.log(`          pin: >= MAX_TOTAL_TERM * RENT_PIN_MARGIN = ${MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN} y`);
        expect(hh.bal).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
        expect(hh.h).toBeGreaterThanOrEqual(MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN);
    }, 900_000);

    it('AFTER: the repaired item carries its full 8-record allowance on gas alone', async () => {
        const c = await adoptCohort();
        let wrote = 0;
        for (let i = 0; i < MAX_CATEGORIES; i++) {
            const r = await c.alice.send({ to: c.item, value: MYTONWALLET_CHANGE_DNS,
                body: itemSetRecordBody({ category: SPREAD[i], record: maxRecordChain(i + 1) }) });
            if (exitOrRefusal(r, c.item) === 0) wrote++;
        }
        const hh = await itemHealth(c.s, c.item);
        console.log(`\n  AFTER   ${wrote}/8 maximal records at MyTonWallet's 0.015, no top-up`);
        console.log(`          ${hh.st.cells} cells / ${hh.st.bits} bits, balance ${g(hh.bal)},`
            + ` horizon ${hh.h.toFixed(2)} y`);
        expect(wrote).toBe(MAX_CATEGORIES);
        expect(await recordCountOf(c.s.bc, c.item)).toBe(MAX_CATEGORIES);
        expect(hh.h).toBeGreaterThanOrEqual(MAX_TOTAL_TERM_Y);
        // and it still sells at a wallet's standard NFT transfer value
        const bob = await c.s.bc.treasury('r25a-bob');
        const t = await c.alice.send({ to: c.item, value: GRAM('0.05'),
            body: conformantTransfer(bob.address, c.alice.address) });
        console.log(`          AskTransfer 0.05 -> exit ${exitOrRefusal(t, c.item)},`
            + ` item now ${g(await balanceOf(c.s.bc, c.item))}`);
        expect(exitOrRefusal(t, c.item)).toBe(0);
    }, 900_000);

    it('AFTER: the 5.2x price rise is a REFUND, not a burn — and the wrapper agrees with the chain', async () => {
        expect(ADOPT_ITEM_MIN_VALUE).toBe(MINT_VALUE_FUNDED + PUSH_TERM_GAS);
        // one nanoton under the floor
        const c = await adoptCohort({ adoptValue: ADOPT_ITEM_MIN_VALUE - 1n });
        const exit = exitOrRefusal(c.r, c.s.registrar);
        console.log(`\n  AFTER   adopt at ${g(ADOPT_ITEM_MIN_VALUE - 1n)} -> exit ${exit}`
            + ` (406 ERR_INSUFFICIENT_PAYMENT, refunded), healer net cost ${g(c.healerCost)}`);
        expect(exit).toBe(406);
        expect(c.healerCost).toBeLessThan(GRAM('0.02'));       // fees only, the value came back
        const st = await c.s.bc.getContract(c.item);
        console.log(`          item account: ${st.accountState?.type ?? 'none'} (nothing was written)`);
        // ...and exactly at the floor it heals
        const ok = await adoptCohort({ adoptValue: ADOPT_ITEM_MIN_VALUE });
        console.log(`  AFTER   adopt at exactly ${g(ADOPT_ITEM_MIN_VALUE)} -> exit `
            + `${exitOrRefusal(ok.r, ok.s.registrar)}, item ${g(await balanceOf(ok.s.bc, ok.item))}`);
        expect(exitOrRefusal(ok.r, ok.s.registrar)).toBe(0);
        expect(await balanceOf(ok.s.bc, ok.item)).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
    }, 900_000);

    it('the item accepts a plain-GRAM top-up from anyone — the cheap repair R25-4 did NOT remove', async () => {
        const c = await adoptCohort();
        const stranger = await c.s.bc.treasury('r25a-stranger');
        const before = await balanceOf(c.s.bc, c.item);
        const r = await stranger.send({ to: c.item, value: GRAM('0.5'), body: beginCell().endCell() });
        const after = await balanceOf(c.s.bc, c.item);
        console.log(`\n  plain-GRAM top-up (the remainingBitsCount() < 32 arm): ${g(before)} -> ${g(after)}`
            + `  exit ${exitOrRefusal(r, c.item)}`);
        expect(exitOrRefusal(r, c.item)).toBe(0);
        expect(after).toBeGreaterThan(before + GRAM('0.49'));
        // V7-26: a stray ref with zero data bits is still a top-up, not an exit 9
        const r2 = await stranger.send({ to: c.item, value: GRAM('0.1'),
            body: beginCell().storeRef(beginCell().endCell()).endCell() });
        expect(exitOrRefusal(r2, c.item)).toBe(0);
        expect(await balanceOf(c.s.bc, c.item)).toBeGreaterThan(after + GRAM('0.09'));
    }, 900_000);

    it('overpaying AdoptItem still does NOT fund the item further — documented, not fixed', async () => {
        const a = await adoptCohort();
        const b = await adoptCohort({ adoptValue: GRAM('5') });
        const balA = await balanceOf(a.s.bc, a.item);
        const balB = await balanceOf(b.s.bc, b.item);
        console.log(`\n  healer sends ${g(ADOPT_ITEM_MIN_VALUE + GRAM('0.01'))} -> item ${g(balA)}`
            + `   (out ${g(a.healerCost)})`);
        console.log(`  healer sends 5.000000000 -> item ${g(balB)}   (out ${g(b.healerCost)})`);
        console.log(`  the surplus is kept by the REGISTRAR; the way to add rent to an item is to`);
        console.log(`  send the ITEM a plain GRAM transfer, which anyone may do at any amount.`);
        expect(balB).toBe(balA);
    }, 900_000);
});

describe('R25-A2 — R25-3: why the floor was NOT raised, driven on a real variant build', () => {
    it('the variant compiles and moves the item hash', async () => {
        const v = await raisedItem();
        console.log(`\n  variant item code hash ${v.hash}`);
        expect(v.hash).toBeTruthy();
    }, 900_000);

    it('"can NEVER write a record" is false — the assert already reads held + value', async () => {
        const itemCode = (await raisedItem()).code;
        // a stock-wallet value: R19/T7's regression comes back on a thin item...
        const thinRegCode = (await splitRegistrar()).code;   // keep the item thin, pre-R25-4
        for (const [label, v] of [['MyTonWallet', MYTONWALLET_CHANGE_DNS],
                                  ['Tonkeeper', TONKEEPER_NFT_LINK]] as [string, bigint][]) {
            const c = await adoptCohort({ itemCode, regCode: thinRegCode, adoptValue: GRAM('0.11') });
            const bal = await balanceOf(c.s.bc, c.item);
            const r = await c.alice.send({ to: c.item, value: v,
                body: itemSetRecordBody({ category: SPREAD[0], record: maxRecordChain(1) }) });
            console.log(`\n  RAISED floor, thin item ${g(bal)}, ${label} (${g(v)}) -> exit `
                + `${exitOrRefusal(r, c.item)}   need 0.152000000, have ${g(bal + v)}`);
            expect(exitOrRefusal(r, c.item)).toBe(412);
        }
        // ...but the SAME item and the SAME message with enough value attached writes.
        const c = await adoptCohort({ itemCode, regCode: thinRegCode, adoptValue: GRAM('0.11') });
        const bal = await balanceOf(c.s.bc, c.item);
        const pay = 152_000_000n - bal + GRAM('0.01');
        const r = await c.alice.send({ to: c.item, value: pay,
            body: itemSetRecordBody({ category: SPREAD[0], record: maxRecordChain(1) }) });
        console.log(`\n  RAISED floor, same item ${g(bal)}, SetRecord carrying ${g(pay)} -> exit `
            + `${exitOrRefusal(r, c.item)}`);
        console.log(`  => getOriginalBalance() ALREADY INCLUDES in.valueCoins.`);
        console.log(`     "can never write a record" is FALSE; "not from a stock wallet" is TRUE.`);
        expect(exitOrRefusal(r, c.item)).toBe(0);
        expect(await recordCountOf(c.s.bc, c.item)).toBe(1);
    }, 900_000);

    it('and with R25-4 shipped, the raise would have no cohort left to protect anyway', async () => {
        // The only shapes that could sit under 0.116 were the adopt repair and a
        // thin admin mint. The first is gone. What remains is the collection's
        // admin door, where the value is in the admin's own message.
        const c = await adoptCohort();
        const bal = await balanceOf(c.s.bc, c.item);
        console.log(`\n  post-R25-4 repaired item balance ${g(bal)} vs a proposed 0.116 floor`
            + ` -> ${bal >= 116_000_000n ? 'ABOVE, the raise binds nothing' : 'below'}`);
        expect(bal).toBeGreaterThan(116_000_000n);
    }, 900_000);
});
