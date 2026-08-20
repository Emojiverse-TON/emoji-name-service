// R25 — RENT AND STORAGE SOLVENCY, RE-DERIVED FROM SCRATCH AGAINST THE BUILD
// THAT IS SHIPPING ON MONDAY.
//
// R22-1 derived ITEM_FULL_RENT = 0.48 against "93 cells / 55,637 bits". That
// measurement was taken on the R22 item code (41 cells / 16,357 bits). R23 then
// changed the item (hash 729F31EA377ECF1A -> 4C003EEAD3783C52) by adding FOUR
// guards to it — R23-2 ref-blindness, R23-4 two body-shape guards, R23-5 nonce
// gating, R23-9 MIN_RECORD_BITS. Code cells are the exact quantity the R22-1
// comment says erodes this constant ("one cell of this contract's growth has
// cost 475 bits on average ... 0.48 absorbs 18.9 CELLS"). Nothing in R23 or R24
// re-ran the derivation.
//
// So: measure the item code as built, drive the true worst case, and recompute
// the freeze horizon from the config the chain actually publishes.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer,
    recordCountOf, balanceOf, g, CATEGORY_WALLET,
} from '../round18/item/_r18';
import { itemSetRecordBody } from '../../wrappers/EmojiNft';
import { encodeUriSuffix } from '../../wrappers/EmojiRegistrarV4';
import { accountState, rentPerYear, SCHEDULES, readParam18, readGasParam, treeStats }
    from '../round17/gas/_g17';
import { ITEM_CODE } from '../../tests/_fixture';

const ITEM_MIN_STORAGE  =  50_000_000n;
const RECORD_RENT_RESERVE = 35_000_000n;
const ITEM_FULL_RENT    = 480_000_000n;
const MAX_CATEGORIES    = 8;
const MAX_TOTAL_TERM_Y  = 10;

/** R22-1's worst name, re-checked: 3 tag-sequence flags + a family ZWJ. */
const NAME_3FLAGS =
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
  + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'
  + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
const NAME_WORST = NAME_3FLAGS + '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';

/** 4 cells / 4092 bits — exactly what ERR_RECORD_TOO_BIG allows. */
function maxRecordChain(seed: number): Cell {
    let c = beginCell().storeUint(seed, 1023).endCell();
    for (let i = 0; i < 3; i++) c = beginCell().storeUint(seed * 4 + i + 1, 1023).storeRef(c).endCell();
    return c;
}
/** 4 cells / 4092 bits as a STAR: root + 3 refs, i.e. a different tree shape. */
function maxRecordStar(seed: number): Cell {
    const leaf = (i: number) => beginCell().storeUint(BigInt(seed) * 10000n + BigInt(i), 1023).endCell();
    return beginCell().storeUint(BigInt(seed) * 77n, 1023)
        .storeRef(leaf(1)).storeRef(leaf(2)).storeRef(leaf(3)).endCell();
}

/** Top-3-bit spread: a perfectly balanced 8-leaf Patricia trie, 253-bit leaf labels. */
const SPREAD_CATEGORIES = [...Array(MAX_CATEGORIES)].map((_, i) => (BigInt(i) << 253n) | 1n);
/** Sequential: R18's fixture, 245-bit shared prefix. */
const SEQ_CATEGORIES = [...Array(MAX_CATEGORIES)].map((_, i) => BigInt(0x3000 + i));
/** A caterpillar: keys designed so the trie is maximally unbalanced. */
const CATERPILLAR = [...Array(MAX_CATEGORIES)].map((_, i) =>
    (i === MAX_CATEGORIES - 1
        ? ((1n << BigInt(MAX_CATEGORIES - 1)) - 1n) << BigInt(256 - (MAX_CATEGORIES - 1))
        : (((1n << BigInt(i)) - 1n) << 1n) << BigInt(256 - i - 1)) | 1n);

const fmt = (n: bigint) => (Number(n) / 1e9).toFixed(9);

describe('R25-A — the item code, measured, against the number R22-1 derived against', () => {
    it('prints the code size of the SHIPPING item', async () => {
        const code = ITEM_CODE();
        const s = treeStats(code);
        console.log(`\n  item code AS BUILT : ${s.cells} cells / ${s.bits} bits`);
        console.log(`  R22-1 derived 0.48 against : 41 cells / 16,357 bits`);
        console.log(`  delta since R22-1  : ${s.cells - 41} cells / ${s.bits - 16357} bits`);
        expect(s.cells).toBeGreaterThan(0);
    });
});

describe('R25-C — the real measurement', () => {
    it('worst name + 8 maximal records, three key spreads and two record shapes', async () => {
        const results: any[] = [];
        for (const [keyLabel, keys] of [
            ['spread (top-3-bit)', SPREAD_CATEGORIES],
            ['sequential', SEQ_CATEGORIES],
            ['caterpillar', CATERPILLAR],
        ] as const) {
            for (const [shapeLabel, mk] of [
                ['chain 4x1023', maxRecordChain],
                ['star  4x1023', maxRecordStar],
            ] as const) {
                const s = await stack();
                const alice = await s.bc.treasury('r25a');
                const { item } = await register(s, NAME_WORST, 4, alice);
                const empty = await accountState(s.bc, item);
                for (let i = 0; i < MAX_CATEGORIES; i++) {
                    const r = await alice.send({ to: item, value: GRAM('0.06'),
                        body: itemSetRecordBody({ category: keys[i], record: mk(i + 1) }) });
                    expect(exitOrRefusal(r, item), `${keyLabel}/${shapeLabel} record ${i + 1}`).toBe(0);
                }
                expect(await recordCountOf(s.bc, item)).toBe(MAX_CATEGORIES);
                // cap the balance back to ITEM_FULL_RENT the way a sale does, so the
                // horizon is computed off the STANDING balance and not off leftovers
                const selfR = await alice.send({ to: item, value: GRAM('1'),
                    body: conformantTransfer(alice.address, alice.address) });
                expect(exitOrRefusal(selfR, item)).toBe(0);
                const held = await balanceOf(s.bc, item);
                const full = await accountState(s.bc, item);
                const freezeDue = readGasParam(s.bc, 21).freezeDueLimit;
                results.push({ keyLabel, shapeLabel, empty, full, held, freezeDue,
                               p18: readParam18(s.bc) });
            }
        }

        const freezeDue = results[0].freezeDue as bigint;
        console.log(`\n  param-18 rows on this chain: `
            + (results[0].p18 as any[]).map(r =>
                `utime>=${r.utimeSince} bit=${r.bitPricePs} cell=${r.cellPricePs}`).join(' | '));
        console.log(`  freeze_due_limit (config 21) : ${fmt(freezeDue)}`);
        console.log(`  name: ${Buffer.byteLength(NAME_WORST, 'utf8')} raw bytes -> `
            + `${encodeUriSuffix(NAME_WORST).length} encoded`);
        // R30-C1. BOTH HORIZONS, LABELLED. This table used to print ONE column
        // headed "horizon @0.48" computed as (0.48 + freezeDue)/rent — the FREEZE
        // horizon — and AUDIT_R25_BROAD_SWEEP then quoted it as the number a
        // 10-year term has to fit inside, which is the DRY horizon, 0.48/rent.
        // They differ by ~2 years here and the framing flips: dry is 9.47 y (INSIDE
        // the term), freeze is 11.44 y (outside it). Print both or neither.
        console.log(`\n  keys                shape          bare        full state          `
            + `rent/yr (bit1/cell500)   DRY @0.48   FREEZE @0.48`);
        let worst = results[0];
        for (const r of results) {
            const perYear = rentPerYear(r.full.cells, r.full.bits, { bit: 1n, cell: 500n });
            const dry = Number(ITEM_FULL_RENT) / Number(perYear);
            const y = Number(ITEM_FULL_RENT + freezeDue) / Number(perYear);
            if (rentPerYear(worst.full.cells, worst.full.bits, { bit: 1n, cell: 500n }) < perYear) worst = r;
            console.log(`  ${r.keyLabel.padEnd(19)} ${r.shapeLabel.padEnd(14)} `
                + `${String(r.empty.cells).padStart(3)}c/${String(r.empty.bits).padStart(6)}b  `
                + `${String(r.full.cells).padStart(3)} cells / ${String(r.full.bits).padStart(6)} bits   `
                + `${fmt(perYear).padStart(13)}     ${dry.toFixed(2).padStart(6)} y     ${y.toFixed(2).padStart(6)} y`);
        }
        const perYear = rentPerYear(worst.full.cells, worst.full.bits, { bit: 1n, cell: 500n });
        const dryHorizon = Number(ITEM_FULL_RENT) / Number(perYear);
        const horizon = Number(ITEM_FULL_RENT + freezeDue) / Number(perYear);
        console.log(`\n  ============================================================`);
        console.log(`  WORST : ${worst.keyLabel} / ${worst.shapeLabel}`);
        console.log(`  state : ${worst.full.cells} cells / ${worst.full.bits} bits`);
        console.log(`  R22-1 : 93 cells / 55,637 bits  ->  0.049148444 GRAM/yr  ->  11.80 y (FREEZE)`);
        console.log(`  now   : ${fmt(perYear)} GRAM/yr`);
        console.log(`          DRY    at ${dryHorizon.toFixed(3)} y   (balance / rent)`);
        console.log(`          FREEZE at ${horizon.toFixed(3)} y   ((balance + freeze_due_limit) / rent)`);
        console.log(`  vs MAX_TOTAL_TERM ${MAX_TOTAL_TERM_Y} y : `
            + `DRY ${dryHorizon >= MAX_TOTAL_TERM_Y ? '+' : ''}${(dryHorizon - MAX_TOTAL_TERM_Y).toFixed(3)} y `
            + `(${(((dryHorizon / MAX_TOTAL_TERM_Y) - 1) * 100).toFixed(1)}%), `
            + `FREEZE ${horizon >= MAX_TOTAL_TERM_Y ? '+' : ''}${(horizon - MAX_TOTAL_TERM_Y).toFixed(3)} y `
            + `(${(((horizon / MAX_TOTAL_TERM_Y) - 1) * 100).toFixed(1)}%)`);
        console.log(`  R30-C1: the DRY figure is the one a 10-year term must fit inside, and it`);
        console.log(`          is NEGATIVE on this pessimistic row. The item survives anyway —`);
        console.log(`          a dry account keeps its state and freezes only past freeze_due —`);
        console.log(`          but "+14.4% over the term" was the freeze number wearing the dry`);
        console.log(`          number's label. See AUDIT_R25_BROAD_SWEEP's corrected bullet.`);
        console.log(`  ten-year break-even reserve = 10*rent - freezeDue = `
            + `${fmt(BigInt(Math.ceil(Number(perYear) * 10)) - freezeDue)}`);
        console.log(`  standing balance held by the item after a sale: ${fmt(worst.held)}`);
        console.log(`  ============================================================\n`);
        expect(worst.full.cells).toBeGreaterThan(0);
    }, 600_000);
});
