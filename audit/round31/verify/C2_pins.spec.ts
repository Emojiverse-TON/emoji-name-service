/**
 * R31 VERIFY / C2 — THE FAST PINS.
 *
 * `C2_equivalence.ts` and `C2_gas_ceiling.ts` are the full measurements (38,646
 * verdict comparisons and a 1,744-name gas ladder, ~50 minutes). This file is the
 * subset a gate can afford: the two facts the narrowing rests on, and the one
 * residual regression it did not remove.
 *
 * FACT 1 — a skin tone after a ZWJ never reaches the rule. The byte scan
 *          (`b1==F0 b2==9F b3==8F b in BB..BF`) runs at the TOP of the same loop
 *          iteration in which the skin tone's 4th byte arrives, so it answers 440
 *          first, for every prefix, in every position.
 * FACT 2 — a tag character after a ZWJ never reaches it either. `tagOpen` is
 *          reassigned `cp == 0x1F3F4` on every NON-tag codepoint, and U+200D is a
 *          non-tag codepoint, so `tagOpen` is FALSE immediately after any ZWJ and
 *          R26-1b answers 462.
 * Both are measured against three compiled builds (no rule / wide / narrow), not
 * argued from the source.
 *
 * FACT 3 — the three clauses that were KEPT are live: ZWJ, U+FE0F and U+20E3
 *          after a ZWJ each change a verdict from 0 to 462.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { reg, callCheckName, hashOf, cps, S, Reg } from './_v';

const ZWJ = 0x200d;
const log = (s = '') => console.log('  ' + s);

describe('R31/C2 — the two dropped clauses are dead, the three kept ones are live', () => {
    let base: Reg, eager: Reg, narrow: Reg;
    beforeAll(async () => {
        log(`base ${hashOf('base')}  eager-wide ${hashOf('eager')}  narrow ${hashOf('narrow')}`);
        base = await reg('base'); eager = await reg('eager'); narrow = await reg('narrow');
    }, 900_000);

    const IN_FLOOR_TAGS = [0xe0062, 0xe0063, 0xe0065, 0xe0067, 0xe006c, 0xe006e,
                           0xe0073, 0xe0074, 0xe0077, 0xe007f];
    const OUT_OF_FLOOR_TAGS = [0xe0020, 0xe0041, 0xe0061, 0xe007e];
    const SKINS = [0x1f3fb, 0x1f3fc, 0x1f3fd, 0x1f3fe, 0x1f3ff];
    /** prefixes that leave the machine with prevWasZwj = true, one per reachable state */
    const PREFIXES: [string, number[]][] = [
        ['ZWJ',                 [ZWJ]],
        ['emoji ZWJ',           [0x1f680, ZWJ]],
        ['ascii-base ZWJ',      [0x30, ZWJ]],
        ['RI ZWJ',              [0x1f1fa, ZWJ]],
        ['tag-base ZWJ',        [0x1f3f4, ZWJ]],
        ['closed-tag-flag ZWJ', [0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f, ZWJ]],
        ['VS16 ZWJ',            [0x2764, 0xfe0f, ZWJ]],
    ];

    it('C2-1 a SKIN TONE after a ZWJ is 440 on all three builds — the byte scan gets there first',
       async () => {
        log();
        for (const [name, p] of PREFIXES) {
            for (const c of SKINS) {
                const s = S(...p, c);
                const [b, e, n] = await Promise.all([callCheckName(base, s, 1), callCheckName(eager, s, 1),
                                                     callCheckName(narrow, s, 1)]);
                expect([b.exit, e.exit, n.exit], `${name} + ${c.toString(16)}`).toEqual([440, 440, 440]);
            }
            log(`${name.padEnd(20)} + each of the 5 skin tones -> 440 / 440 / 440`);
        }
    }, 900_000);

    it('C2-2 a TAG CHARACTER after a ZWJ is 462 on all three builds — tagOpen is always false there',
       async () => {
        log();
        for (const [name, p] of PREFIXES) {
            for (const c of [...IN_FLOOR_TAGS, ...OUT_OF_FLOOR_TAGS]) {
                const s = S(...p, c);
                const [b, e, n] = await Promise.all([callCheckName(base, s, 1), callCheckName(eager, s, 1),
                                                     callCheckName(narrow, s, 1)]);
                expect([b.exit, e.exit, n.exit], `${name} + ${c.toString(16)}`).toEqual([462, 462, 462]);
            }
            log(`${name.padEnd(20)} + each of the 14 tag characters -> 462 / 462 / 462`);
        }
    }, 900_000);

    it('C2-3 the three KEPT clauses are live: base accepts, both patched builds refuse 462', async () => {
        const rows: [string, string][] = [
            ['ZWJ  after ZWJ', S(0x1f680, ZWJ, ZWJ, 0x1f319)],
            ['FE0F after ZWJ', S(0x2600, ZWJ, 0xfe0f)],
            ['20E3 after ZWJ', S(0x23, ZWJ, 0x20e3)],
            ['FE0F after ZWJ (flag)', S(0x1f1f8, ZWJ, 0xfe0f)],
        ];
        log();
        for (const [name, s] of rows) {
            let b = -1, e = -1, n = -1;
            for (let k = 1; k <= 3; k++) {
                const r = await callCheckName(base, s, k); if (r.exit === 0 || b === -1) b = r.exit; if (r.exit === 0) break;
            }
            e = (await callCheckName(eager, s, 1)).exit;
            n = (await callCheckName(narrow, s, 1)).exit;
            log(`${name.padEnd(24)} [${cps(s)}]  base=${b} eager=${e} narrow=${n}`);
            expect(e, name).toBe(462);
            expect(n, name).toBe(462);
        }
    }, 900_000);

    it('C2-4 the frozen table survives: a sample of the ZWJ-heavy units, and the RGI witnesses',
       async () => {
        const witnesses = [
            S(0x1f468, ZWJ, 0x1f469, ZWJ, 0x1f467, ZWJ, 0x1f466),   // family
            S(0x1f469, ZWJ, 0x1f4bb),                                // woman technologist
            S(0x1f3f3, 0xfe0f, ZWJ, 0x1f308),                        // rainbow flag
            S(0x1f441, 0xfe0f, ZWJ, 0x1f5e8, 0xfe0f),                // eye in speech bubble
            S(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f),  // Scotland
            S(0x1f468, ZWJ, 0x2764, 0xfe0f, ZWJ, 0x1f48b, ZWJ, 0x1f468),       // kiss
        ];
        log();
        for (const w of witnesses) {
            const n = await callCheckName(narrow, w, 1);
            log(`[${cps(w)}] -> exit ${n.exit} units ${n.value}`);
            expect(n.exit).toBe(0);
            expect(n.value).toBe(1);
        }
    }, 900_000);

    it('C2-5 the one legal name the narrow rule still pushes over the 300k liteserver ceiling',
       async () => {
        // 5 x rainbow flag: 70 B, 20 codepoints. base 296,324 -> narrow 300,674.
        const s = S(0x1f3f3, 0xfe0f, ZWJ, 0x1f308).repeat(5);
        const b = await callCheckName(base, s, 5);
        const n = await callCheckName(narrow, s, 5);
        const e = await callCheckName(eager, s, 5);
        log();
        log(`5 x rainbow flag (70 B, 20 cp): base=${b.gas} eager=${e.gas} narrow=${n.gas}  (ceiling 300000)`);
        expect(b.exit).toBe(0); expect(n.exit).toBe(0);
        expect(Number(b.gas)).toBeLessThan(300_000);
        expect(Number(n.gas)).toBeGreaterThan(300_000);   // <- the residual regression
        expect(Number(n.gas)).toBeLessThan(Number(e.gas));
    }, 900_000);
});
