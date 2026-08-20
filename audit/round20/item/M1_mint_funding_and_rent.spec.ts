// R20-5 / R20-7 — DOES THE MINT ACTUALLY FUND THE ITEM, AND DOES THE FUNDED ITEM
// SURVIVE ITS OWN TERM?
//
// R20-5 moved the record-rent charge from the WRITE to the MINT so that a
// MyTonWallet `changeDns` at 0.015 GRAM can write the `wallet` record on a
// freshly bought name. The constant comment claimed `MINT_VALUE` had been raised
// to land the item on `ITEM_MIN_STORAGE + 8 * RECORD_RENT_RESERVE`; R19/T7
// printed an item balance of 0.074904 and R20 re-measured 0.078143. IT HAD NOT
// BEEN RAISED. This file is the measurement that closes the loop, on both
// issuance doors, and the R17-10 solvency check re-run against the item shape
// R20-6 and R20-7 actually produce — 3-cell percent-encoded content, a label
// cell, and eight maximum records.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer,
    recordCountOf, balanceOf, g, CATEGORY_WALLET,
    MAX_TOTAL_TERM_Y, RENT_PIN_MARGIN, rentPinFailure,
} from '../../round18/item/_r18';
import { itemSetRecordBody, mintBody } from '../../../wrappers/EmojiNft';
import {
    regNameHash, uriSuffixCell, nameCell, adminMintBody, ATT_PURPOSE, encodeUriSuffix,
} from '../../../wrappers/EmojiRegistrarV4';
import { attest, sigUntil } from '../../../tests/_fixture';
import { accountState, rentPerYear, SCHEDULES, readParam18, readGasParam, legacyFees } from '../../round17/gas/_g17';

// mirrored from contracts/emoji_nft_item.tolk
const ITEM_MIN_STORAGE = 50_000_000n;
const RECORD_RENT_RESERVE = 35_000_000n;
const ITEM_FULL_RENT = 480_000_000n;      // R22-1, was 0.36
const MAX_CATEGORIES = 8;
// mirrored from contracts/emoji_registrar_v4.tolk
const MINT_VALUE_FUNDED = 500_000_000n;   // R22-1/R22-2, was 0.366
const MINT_HOP_GAS      =  20_000_000n;   // R22-2, was 0.006 (mainnet forward fee was priced on the sandbox row)

const NAME_A = '\u{1F680}\u{1F319}';
/** Three tag-sequence flags: 84 raw bytes -> 252 encoded, TWO content cells. */
const NAME_3FLAGS =
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
  + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'
  + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
/**
 * R22-1. THE ACTUAL WORST NAME, WHICH IS NOT THE ONE R20 CALLED WORST.
 *
 * R20 took "three tag-sequence flags, 84 raw bytes -> 252 encoded" from the
 * `URI_MAX_CELLS` comment in the registrar and used it as the worst case. 252
 * bytes is TWO content cells. But the bound the chain enforces is
 * `MAX_NAME_BYTES`, every byte >= 0x80 percent-encodes 1 -> 3, so the reachable
 * ceiling is THREE cells — and it is reachable inside `MAX_EMOJI_COUNT` = 7.
 *
 * R24-3 MOVED THE CAP 111 -> 110, so the tail moved with it. It used to be a
 * couple-with-heart-and-kiss ZWJ sequence (27 B, 1 unit), landing on exactly 111
 * raw bytes — the old cap, and now 451. It is a family ZWJ sequence (25 B, 1
 * unit) instead: three flags (84 B, 3 units) + family = 109 raw bytes in 4
 * units, one under the new ceiling, `checkName` returns 0, and the encoding is
 * 327 bytes, still THREE content cells (two cells stop at 254). So the shape
 * this test exists to measure — a 3-cell suffix plus a maximal label — is
 * unchanged; only 2 raw bytes came off it.
 */
const NAME_WORST = NAME_3FLAGS + '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';

/** A four-cell record with 3,117 bits — R20's fixture shape, kept for the
 *  wallet-floor tests, which are about the WALLET's value and not about size. */
function maxRecord(seed: number): Cell {
    const leaf = (i: number) => beginCell().storeUint(BigInt(seed) * 1000n + BigInt(i), 1023).endCell();
    return beginCell().storeUint(0x9fd3, 16).storeUint(seed, 32)
        .storeRef(leaf(1)).storeRef(leaf(2)).storeRef(leaf(3)).endCell();
}

/**
 * R22-1. THE RECORD SHAPE `ERR_RECORD_TOO_BIG` ACTUALLY ALLOWS: four cells of
 * 1023 bits each, as a chain. `maxRecord` above is 4 cells but only 3,117 bits —
 * 975 bits per record short of the bound, 7,800 bits over eight records, and
 * those 7,800 bits are worth 0.0038 GRAM/yr of rent on the pessimistic row. A
 * "maximum record" fixture that is not maximal is a solvency measurement that
 * reads high.
 */
function maxRecordChain(seed: number): Cell {
    let c = beginCell().storeUint(seed, 1023).endCell();
    for (let i = 0; i < 3; i++) c = beginCell().storeUint(seed * 4 + i + 1, 1023).storeRef(c).endCell();
    return c;
}

/**
 * R22-1. AND THE CATEGORY KEYS. `records` is `dict uint256 -> ref`, so how much
 * of each key survives as an uncompressed hashmap label depends on how the keys
 * are SPREAD. Eight sequential keys (0x1000+i, R18's fixture) share a 245-bit
 * prefix that is stored once; eight keys that differ in their top bits — which
 * is what real sha256 TEP-81 category IDs are — cost 1,826 bits more for the
 * same eight records. The owner picks the categories, so the spread case is
 * both reachable and ordinary.
 */
const SPREAD_CATEGORIES = [...Array(MAX_CATEGORIES)].map((_, i) => (BigInt(i) << 253n) | 1n);

describe('M1 — the mint funds the item', () => {
    it('a PAID Reveal lands the item on ITEM_FULL_RENT', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('m1alice');
        const { item } = await register(s, NAME_A, 2, alice);
        const bal = await balanceOf(s.bc, item);
        console.log(`\n  MINT_VALUE_FUNDED sent by the registrar : ${g(MINT_VALUE_FUNDED)}`);
        console.log(`  item balance after both hops           : ${g(bal)}`);
        console.log(`  ITEM_FULL_RENT the item reserves        : ${g(ITEM_FULL_RENT)}`);
        console.log(`  hop overhead consumed                  : ${g(MINT_VALUE_FUNDED - bal)}`);
        console.log(`  (sandbox gas is 1/6 of mainnet's 400 nanoton/gas; the constant is sized`);
        console.log(`   against the MAINNET schedule — see MINT_HOP_GAS in the registrar)`);
        expect(bal).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
    });

    it('the WORST-CASE name — 3-cell content plus a label — still lands on ITEM_FULL_RENT', async () => {
        // R20-6 tripled the content cell and R20-7 added a label cell, so the two
        // hops now forward a materially bigger message. The forward fee is
        // per-cell and per-bit, so the funding has to survive the biggest one.
        //
        // R22-1: and the biggest one is 109 raw bytes / 327 encoded / THREE (R24-3)
        // content cells, not the 84 / 252 / two this test used to drive. Both are
        // measured, because the two-cell name is the biggest one in the frozen
        // table's own flag block and the three-cell name is the bound.
        const s = await stack();
        const alice = await s.bc.treasury('m1worst');
        for (const [name, units] of [[NAME_3FLAGS, 3], [NAME_WORST, 4]] as const) {
            const { item } = await register(s, name, units, alice);
            const bal = await balanceOf(s.bc, item);
            const enc = encodeUriSuffix(name).length;
            console.log(`\n  ${Buffer.byteLength(name, 'utf8')} raw bytes -> ${enc} encoded `
                      + `(${Math.ceil(enc / 127)} content cells), ${units} units`);
            console.log(`  item balance: ${g(bal)}  (need ${g(ITEM_FULL_RENT)}, `
                      + `hops ate ${g(MINT_VALUE_FUNDED - bal)})`);
            expect(bal, `${units}-unit name did not arrive funded`).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
        }
    });

    it('an AdminMint lands the item on ITEM_FULL_RENT too', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('m1admin');
        const name = '\u{1F4AB}';
        const h = regNameHash(name), content = uriSuffixCell(name);
        await s.admin.send({
            to: s.registrar, value: GRAM('3'),
            body: adminMintBody({
                nameHash: h, emojiCount: 1, numYears: 0, owner: alice.address, name, content,
                signature: attest(h, 1, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                  s.admin.address, 0n, ATT_PURPOSE.adminMint),
            }),
        });
        const bal = await balanceOf(s.bc, s.itemAddr(h));
        console.log(`\n  AdminMint item balance: ${g(bal)}  (need ${g(ITEM_FULL_RENT)})`);
        expect(bal).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
    });

    // =======================================================================
    // R22-2. THE ARRIVAL WAS ONLY EVER ASSERTED IN THE SANDBOX, AND THE SANDBOX
    // IS 6x TOO KIND — ON BOTH HALVES OF THE FEE SCHEDULE.
    //
    // Every assertion above runs on @ton/sandbox's zerostate config: ~66.67
    // nanoton/gas against mainnet's 400 (ConfigParam 21), and a message-forward
    // row (ConfigParam 25) that is likewise ~6x cheaper than basechain's lump
    // 400,000 + 40,000/cell + 400/bit. `MINT_HOP_GAS` is the constant that is
    // supposed to cover the difference, and its comment claimed to be sized on
    // "the MAINNET schedule". It was sized on mainnet GAS and SANDBOX FORWARD
    // FEES — and the forward fee is the term that scales with R20-6's 3-cell
    // suffix and R20-7's label cell. Measured at 0.006:
    //
    //   sandbox            hops ate 0.002381   item arrived 0.483619   OK
    //   mainnet gas only   hops ate 0.005401   item arrived 0.480599   OK
    //   mainnet gas + fwd  hops ate 0.014287   item arrived 0.471713   SHORT
    //
    // R22-2 took MINT_HOP_GAS to 0.02 (1.40x the mainnet worst case) and this
    // test is the pin that makes the claim falsifiable. It uses the SAME
    // mainnet patch the rest of the repo measures gas with
    // (audit/round17/gas/_g17.ts, itself copied from tests/R11Operability §E),
    // so it cannot drift from the schedule the other budgets are sized against.
    // =======================================================================
    it('R22-2 — the item arrives funded at the MAINNET fee schedule too, not just the sandbox', async () => {
        for (const [tag, name, units] of [['2-emoji ', NAME_A, 2],
                                          ['109-byte', NAME_WORST, 4]] as const) {
            const s = await stack();
            legacyFees(s.bc);                       // ConfigParam 21 AND 25
            const alice = await s.bc.treasury('m1mainnet');
            const { item } = await register(s, name, units, alice);
            const bal = await balanceOf(s.bc, item);
            const ate = MINT_VALUE_FUNDED - bal;
            console.log(`\n  ${tag} at mainnet gas+fwd: arrived ${g(bal)} (need ${g(ITEM_FULL_RENT)}), `
                      + `hops ate ${g(ate)} of MINT_HOP_GAS ${g(MINT_HOP_GAS)} `
                      + `= ${((Number(ate) / Number(MINT_HOP_GAS)) * 100).toFixed(1)}%`);
            expect(bal, `${tag}: the item arrived SHORT at the mainnet schedule — MINT_HOP_GAS `
                      + `(${g(MINT_HOP_GAS)}) no longer covers the two hops (${g(ate)}). `
                      + `The mint message grew: re-measure and raise MINT_HOP_GAS.`)
                .toBeGreaterThanOrEqual(ITEM_FULL_RENT);
            // and the budget keeps a stated margin rather than merely clearing
            expect(ate, `MINT_HOP_GAS has less than the stated 1.25x margin at mainnet fees`)
                .toBeLessThanOrEqual(MINT_HOP_GAS * 100n / 125n);
        }
    });

    it('R22-2 — an AdminMint arrives funded at the MAINNET fee schedule too', async () => {
        const s = await stack();
        legacyFees(s.bc);
        const alice = await s.bc.treasury('m1mainadmin');
        const name = '\u{1F4AB}';
        const h = regNameHash(name), content = uriSuffixCell(name);
        await s.admin.send({
            to: s.registrar, value: GRAM('3'),
            body: adminMintBody({
                nameHash: h, emojiCount: 1, numYears: 0, owner: alice.address, name, content,
                signature: attest(h, 1, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                  s.admin.address, 0n, ATT_PURPOSE.adminMint),
            }),
        });
        const bal = await balanceOf(s.bc, s.itemAddr(h));
        console.log(`\n  AdminMint at mainnet gas+fwd: ${g(bal)}  (need ${g(ITEM_FULL_RENT)})`);
        expect(bal).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
    });

    it('the funded item takes all EIGHT records at MyTonWallet\'s 0.015, with no top-up', async () => {
        // The whole point of R20-5. Before it, the FIRST record on a floor-funded
        // item needed 0.05 + 0.035 in the balance and both dominant wallets send
        // less, so "link my wallet" — the entire reason to own a name — failed 412.
        const s = await stack();
        const alice = await s.bc.treasury('m1eight');
        const { item } = await register(s, NAME_A, 2, alice);
        for (let i = 0; i < MAX_CATEGORIES; i++) {
            const r = await alice.send({ to: item, value: 15_000_000n,        // TON_GAS.changeDns
                body: itemSetRecordBody({ category: BigInt(0x3000 + i), record: maxRecord(i + 1) }) });
            expect(exitOrRefusal(r, item), `record ${i + 1} at 0.015`).toBe(0);
        }
        expect(await recordCountOf(s.bc, item)).toBe(MAX_CATEGORIES);
        console.log(`\n  8/8 maximum records written at 0.015 GRAM each; `
                  + `item balance ${g(await balanceOf(s.bc, item))}`);
        // and the NINTH is still refused — MAX_CATEGORIES_PER_NAME is the bound,
        // and prepaying the rent must not buy it off. 407 ERR_TOO_MANY_RECORDS,
        // not 412: the item has the money, it does not have the slot.
        const over = await alice.send({ to: item, value: 15_000_000n,
            body: itemSetRecordBody({ category: 0x3999n, record: maxRecord(99) }) });
        expect(exitOrRefusal(over, item)).toBe(407);
    });

    it('an UNFUNDED item keeps R18 behaviour: pay the increment or get 412', async () => {
        // The assert is the invariant, not the payment mechanism. An item the mint
        // did not fund — a stranger-deployed shell, an admin Mint at a thin value
        // — must still refuse to take on rent it cannot pay.
        const s = await stack();
        const alice = await s.bc.treasury('m1thin');
        const name = '\u{1F451}';
        const h = regNameHash(name);
        await s.admin.send({
            to: s.collection, value: GRAM('0.07'),           // barely a deploy
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: 0, isReserved: false,
                             emojiCount: 1, syncNonce: 0, individualContent: uriSuffixCell(name) }),
        });
        const item = s.itemAddr(h);
        console.log(`\n  thin admin Mint item balance: ${g(await balanceOf(s.bc, item))}`);
        const cheap = await alice.send({ to: item, value: 15_000_000n,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: maxRecord(1) }) });
        expect(exitOrRefusal(cheap, item)).toBe(412);
        const paid = await alice.send({ to: item, value: RECORD_RENT_RESERVE + GRAM('0.02'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: maxRecord(1) }) });
        expect(exitOrRefusal(paid, item)).toBe(0);
        console.log(`  ...and pays for itself at 0.055: exit 0, recordCount `
                  + `${await recordCountOf(s.bc, item)}`);
    });

    it('a SALE carries the prepaid budget to the buyer instead of returning it to the seller', async () => {
        // R20-5's second precondition. Without it the first transfer sweeps the
        // whole budget back to the seller in the excesses and the buyer lands
        // exactly where R19/T7 found them.
        const s = await stack();
        const alice = await s.bc.treasury('m1seller');
        const bob = await s.bc.treasury('m1buyer');
        const { item } = await register(s, NAME_A, 2, alice);
        const before = await balanceOf(s.bc, item);
        const sale = await alice.send({ to: item, value: GRAM('0.05'),      // Tonkeeper's amount
            body: conformantTransfer(bob.address, alice.address) });
        const after = await balanceOf(s.bc, item);
        console.log(`\n  before sale ${g(before)} -> after ${g(after)} (cap ${g(ITEM_FULL_RENT)})`);
        expect(exitOrRefusal(sale, item)).toBe(0);
        expect(after).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
        // and the BUYER can now write their wallet record at 0.015
        const w = await bob.send({ to: item, value: 15_000_000n,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: maxRecord(1) }) });
        expect(exitOrRefusal(w, item)).toBe(0);
        console.log(`  the buyer's first record at MyTonWallet's 0.015: exit 0`);
    });

    it('a 5-GRAM overpayment is NOT locked in the item — the cap returns the surplus', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('m1rich');
        const { item } = await register(s, NAME_A, 2, alice);
        const r = await alice.send({ to: item, value: GRAM('5'),
            body: conformantTransfer(alice.address, alice.address) });
        expect(exitOrRefusal(r, item)).toBe(0);
        const bal = await balanceOf(s.bc, item);
        console.log(`\n  5 GRAM self-transfer leaves ${g(bal)} in the item, not 5`);
        expect(bal).toBe(ITEM_FULL_RENT);
    });
});

// ===========================================================================
// R22-1. THIS IS THE WORST-CASE SOLVENCY PIN, AND UNTIL R22 IT WAS NOT WORST.
//
// Three inputs decide the item's account state, and R20 held exactly one of
// them at its bound:
//
//   the NAME           R20 drove 84 raw bytes -> 252 encoded -> 2 content cells.
//                      MAX_NAME_BYTES is 110 (R24-3) and percent-encoding is 1 -> 3, so
//                      the bound is 333 encoded -> 3 cells, and it is reachable
//                      (NAME_WORST above; `checkName` returns 0).
//   the RECORD SHAPE   R20 drove 4 cells / 3,117 bits. ERR_RECORD_TOO_BIG allows
//                      4 cells / 4,092 bits — 7,800 more bits over eight records.
//   the CATEGORY KEYS  R20 drove eight SEQUENTIAL keys, which share a 245-bit
//                      hashmap prefix stored once. Spread keys — i.e. the sha256
//                      category IDs TEP-81 actually uses — cost 1,826 bits more.
//
// All three at their bound: 93 cells / 55,637 bits, against the 92 / 45,147 this
// test used to report. That is 0.049148444 GRAM/yr instead of 0.043860043 — a
// 12% understatement of the rent the worst item really owes, which is most of
// why 0.36 read as safe in R20 and was not.
//
// The assertion is the R22-1 margin pin (see rentPinFailure in
// audit/round18/item/_r18.ts), not the bare term. Red here means THE ITEM GREW.
// ===========================================================================
describe('M2 — R17-10 solvency, on the item shape the CONTRACTS actually allow', () => {
    it('the WORST item — 109-byte name (R24-3 cap 110), 3-cell content, label, 8 maximal records on spread keys', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('m2alice');
        const { item } = await register(s, NAME_WORST, 4, alice);
        const empty = await accountState(s.bc, item);
        // the mint funds the item, so the writes need gas only — MyTonWallet's
        // 0.015 does not cover the FORWARD FEE of a 4,092-bit record, which the
        // SENDER pays, so this drives the write at a value that does.
        for (let i = 0; i < MAX_CATEGORIES; i++) {
            const r = await alice.send({ to: item, value: GRAM('0.045'),
                body: itemSetRecordBody({ category: SPREAD_CATEGORIES[i], record: maxRecordChain(i + 1) }) });
            expect(exitOrRefusal(r, item), `record ${i + 1}`).toBe(0);
        }
        expect(await recordCountOf(s.bc, item)).toBe(MAX_CATEGORIES);
        const full = await accountState(s.bc, item);
        const freezeDue = readGasParam(s.bc, 21).freezeDueLimit;
        console.log(`\n  name: ${Buffer.byteLength(NAME_WORST, 'utf8')} raw bytes -> `
            + `${encodeUriSuffix(NAME_WORST).length} encoded (3 content cells) + a 888-bit label`);
        console.log(`  item state: ${empty.cells} cells / ${empty.bits} bits  ->  `
            + `${full.cells} cells / ${full.bits} bits with 8 maximal records on spread keys`);
        console.log(`  (R17-10 saw 79 / 44,809 · R20 saw 92 / 45,147 with a smaller record and`);
        console.log(`   sequential keys · R21-I10 saw 91 / 50,515 on the R18 shape)`);
        console.log(`  param-18 rows: `
            + readParam18(s.bc).map(r => `utime>=${r.utimeSince} bit=${r.bitPricePs} cell=${r.cellPricePs}`).join(' | '));
        console.log(`  freeze_due_limit ${g(freezeDue)}`);
        console.log(`\n  row                                  rent/yr        FROZEN at 0.05   FROZEN at ITEM_FULL_RENT`);
        for (const sch of SCHEDULES) {
            const perYear = rentPerYear(full.cells, full.bits, sch);
            const oldY = Number(ITEM_MIN_STORAGE + freezeDue) / Number(perYear);
            const newY = Number(ITEM_FULL_RENT + freezeDue) / Number(perYear);
            console.log(`  ${sch.label.padEnd(36)} ${(Number(perYear) / 1e9).toFixed(9)}`
                + `   ${oldY.toFixed(2).padStart(9)} y     ${newY.toFixed(2).padStart(9)} y`);
            if (sch.cell === 500n) {
                // THE R17-10 ACCEPTANCE CRITERION, on the pessimistic row...
                expect(oldY).toBeLessThan(MAX_TOTAL_TERM_Y);
                // ...raised to the R22-1 MARGIN, so it reports the erosion and
                // not just the breach. Fix by raising ITEM_FULL_RENT, never by
                // lowering RENT_PIN_MARGIN.
                expect(newY, rentPinFailure({
                    shape: 'R22 worst: 109-byte name (R24-3), spread keys, 8 x (4 cells / 4092 bits)',
                    cells: full.cells, bits: full.bits, perYear, freezeDue, reserve: ITEM_FULL_RENT,
                })).toBeGreaterThanOrEqual(MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN);
            }
        }
        // and the reserve really does leave the item holding that much: a
        // self-transfer of the FULL item caps the balance back to ITEM_FULL_RENT,
        // which is the standing balance the horizon above is computed from.
        const selfR = await alice.send({ to: item, value: GRAM('1'),
            body: conformantTransfer(alice.address, alice.address) });
        expect(exitOrRefusal(selfR, item)).toBe(0);
        const held = await balanceOf(s.bc, item);
        console.log(`\n  after a self-transfer the worst item holds exactly ${g(held)} `
            + `with ${await recordCountOf(s.bc, item)} records — the horizon above is the real one`);
        expect(held).toBe(ITEM_FULL_RENT);
    });
});
