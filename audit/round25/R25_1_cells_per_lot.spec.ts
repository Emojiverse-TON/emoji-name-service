// R25-1 — regression pin for `CELLS_PER_LOT` 2 -> 6.
//
// The finding: `Auction.content` (up to `URI_MAX_CELLS` = 3) and `Auction.label`
// are REF fields and are per-lot unique, so a lot is NOT the 2 cells a `names` or
// `commitments` entry is. R24-5's guard therefore erred LOW on the only one of
// its three populations that carries refs — the exact opposite of the
// "deliberately an OVER-estimate" doctrine written next to the constant.
//
// What this file pins, in order:
//   1. the constant is 6, as reported by `stateBudget()` (the getter is the only
//      published surface, so pinning it there also pins the wrapper contract);
//   2. 6 is an over-estimate at BOTH ends of the reachable range — a 1-emoji lot
//      and the longest legal 7-unit lot — measured against the real unique-cell
//      count of the account state, which is what config 43 actually bounds;
//   3. THE PUBLIC NAME CAP DOES NOT MOVE. 30,207 at zero lots is the number the
//      business plan rests on; this fix must not touch it.
import { describe, it, expect } from 'vitest';
import { rig, start, stateOf, uniqueCells, getNum, toNano, exitTo } from './_a';

const D = 86400;
const FLAG = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const FLAG2 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const FLAG3 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
const LONG = FLAG + FLAG2 + FLAG3 + '🦄🐉🦊🐢';   // 100 raw bytes, 7 units

/** `stateBudget()` -> (used, ceiling, hardWall, names, commitments, lots) */
async function budget(bc: any, reg: any) {
    const s = (await bc.runGetMethod(reg, 'stateBudget', [])).stackReader;
    return {
        used: s.readBigNumber(), ceiling: s.readBigNumber(), hardWall: s.readBigNumber(),
        names: s.readBigNumber(), commitments: s.readBigNumber(), lots: s.readBigNumber(),
    };
}

describe('R25-1 — CELLS_PER_LOT = 6', () => {

    it('charges 6 cells per lot and 6 is an over-estimate at both ends of the range', async () => {
        const r = await rig({ deployValue: '50' });
        const cells = async () => uniqueCells(await stateOf(r.bc, r.reg)).size;

        // --- shortest lot: 1 emoji, 4 raw bytes, a 1-cell URI suffix ---
        const c0 = await cells(); const b0 = await budget(r.bc, r.reg);
        expect(exitTo(await start(r, '🦄', toNano('150')), r.reg)).toBe(0);
        const c1 = await cells(); const b1 = await budget(r.bc, r.reg);
        const shortReal = c1 - c0;
        expect(b1.lots - b0.lots).toBe(1n);
        expect(b1.used - b0.used).toBe(6n);              // what the guard now charges
        console.log(`R25-1 1-emoji lot: real +${shortReal} cells, stateBudget +${b1.used - b0.used}`);
        expect(6).toBeGreaterThanOrEqual(shortReal);     // over-estimate, not under

        // --- longest lot: 7 units, 100 raw bytes, a 3-cell percent-encoded URI ---
        expect(exitTo(await start(r, LONG, toNano('150'), D, 1, 7, '2'), r.reg)).toBe(0);
        const c2 = await cells(); const b2 = await budget(r.bc, r.reg);
        const longReal = c2 - c1;
        expect(b2.used - b1.used).toBe(6n);
        console.log(`R25-1 longest-name lot: real +${longReal} cells, stateBudget +${b2.used - b1.used}`);
        expect(6).toBeGreaterThanOrEqual(longReal);      // THE fix: 2 was below this

        // The old constant was demonstrably below the real cost of the long lot.
        expect(longReal).toBeGreaterThan(2);
    });

    it('the public name cap is UNCHANGED at 30,207 with zero lots', async () => {
        const r = await rig({ deployValue: '50' });
        const b = await budget(r.bc, r.reg);
        expect(b.names).toBe(0n); expect(b.commitments).toBe(0n); expect(b.lots).toBe(0n);
        // `hasStateHeadroom` is `used + CELLS_PER_NAME <= ceiling`. The largest N
        // that still has headroom therefore satisfies base + 2N + 2 <= ceiling,
        // i.e. N = (ceiling - base - 2) / 2 with `base` the empty-registry `used`.
        const cap = (b.ceiling - b.used - 2n) / 2n;
        console.log(`R25-1 binding point at 0 lots: base ${b.used}, ceiling ${b.ceiling} -> ${cap} names`);
        expect(cap).toBe(30207n);
        expect(b.used + 2n * 30207n + 2n).toBe(b.ceiling);   // 1,024 + 60,414 + 2 = 61,440 exactly
    });

    it('a lot now costs three name-slots of headroom, and only three', async () => {
        const r = await rig({ deployValue: '50' });
        const b0 = await budget(r.bc, r.reg);
        const capAt = (b: { ceiling: bigint; used: bigint }) => (b.ceiling - b.used - 2n) / 2n;
        const cap0 = capAt(b0);
        for (const n of ['🐉', '🦊', '🐢']) {
            expect(exitTo(await start(r, n, toNano('150')), r.reg)).toBe(0);
        }
        const b3 = await budget(r.bc, r.reg);
        expect(b3.lots).toBe(3n);
        console.log(`R25-1 cap at 0 lots ${cap0}, at 3 lots ${capAt(b3)} (-${cap0 - capAt(b3)})`);
        expect(cap0 - capAt(b3)).toBe(9n);               // 3 lots * 6 cells / 2 cells per name
    });
});
