// R30-reread P7. THE INVISIBLE-CONTINUER FAMILY, RE-ENUMERATED FROM SCRATCH.
//
// R14B1-6 (U+20E3), R17-29 (U+FE0F), R26-1/R26-1b (tag characters) and R26-2
// (a DANGLING U+200D) each closed one member of the same family: a codepoint the
// segmenter treats as a CONTINUER — it opens no unit, changes no tier and, for
// four of the five, renders as nothing — so it moves only the bytes, and therefore
// only the nameHash.
//
// Each of those rounds enumerated the family from the codepoint it was looking at.
// This enumerates it from the SEGMENTER'S OWN CONTINUER SET, which is
//
//     0x200D  ZWJ            0xFE0F  VS-16          0x20E3  combining keycap
//     0xE0020..0xE007F  tag characters              0x1F3FB..0x1F3FF skin tones
//
// and asks, for every ordered PAIR of them appended to or woven into a live name:
// does `checkName` (the oracle this project tells integrators to trust) agree with
// `normalizeEmojiName` (the signer's own policy)?
import { describe, it, beforeAll, expect } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import { deployStack, Stack, nameCell } from '../../../tests/_fixture';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const cp = (n: number) => String.fromCodePoint(n);
const ZWJ = cp(0x200D), VS16 = cp(0xFE0F), KEYCAP = cp(0x20E3), TAG_G = cp(0xE0067),
      TAG_END = cp(0xE007F), TONE = cp(0x1F3FB);

const BASE2 = '\u{1F680}\u{1F319}';        // 🚀🌙, 2 units — the R26 witness name
const BASE1 = '\u{1F680}';                 // 🚀,   1 unit

interface Row { label: string; s: string; want: number }

function build(): Row[] {
    const rows: Row[] = [];
    const conts: [string, string][] = [
        ['ZWJ', ZWJ], ['VS16', VS16], ['KEYCAP', KEYCAP],
        ['TAG_g', TAG_G], ['TAG_END', TAG_END], ['TONE', TONE],
    ];
    // single continuer appended
    for (const [n, c] of conts) rows.push({ label: `${BASE2} + ${n}`, s: BASE2 + c, want: 2 });
    // ORDERED PAIRS appended
    for (const [n1, c1] of conts) for (const [n2, c2] of conts)
        rows.push({ label: `${BASE2} + ${n1}+${n2}`, s: BASE2 + c1 + c2, want: 2 });
    // pairs woven BETWEEN the two units
    for (const [n1, c1] of conts) for (const [n2, c2] of conts)
        rows.push({ label: `🚀 +${n1}+${n2}+ 🌙`, s: '\u{1F680}' + c1 + c2 + '\u{1F319}', want: 2 });
    // on the single (Mythic) tier
    for (const [n1, c1] of conts) for (const [n2, c2] of conts)
        rows.push({ label: `${BASE1} + ${n1}+${n2}`, s: BASE1 + c1 + c2, want: 1 });
    return rows;
}

describe('R30 P7 — invisible continuers: chain oracle vs signer policy', () => {
    let s: Stack;
    beforeAll(async () => { s = await deployStack({ withCollection: false, withResolver: false }); });

    async function chainSays(str: string, count: number): Promise<number | string> {
        try {
            const r = await s.bc.runGetMethod(s.registrar, 'checkName',
                [{ type: 'cell', cell: nameCell(str) } as any, { type: 'int', value: BigInt(count) } as any]);
            return r.exitCode === 0 ? 0 : r.exitCode;
        } catch (e: any) { return 'THREW ' + (e.exitCode ?? e.message); }
    }

    it('controls: the plain names and R26-2s own witness', async () => {
        expect(await chainSays(BASE2, 2)).toBe(0);
        expect(await chainSays(BASE1, 1)).toBe(0);
        expect(normalizeEmojiName(BASE2).ok).toBe(true);
        // R26-2's fixed case
        console.log('R26-2 witness 🚀🌙+ZWJ  chain=', await chainSays(BASE2 + ZWJ, 2),
                    ' normalizer=', normalizeEmojiName(BASE2 + ZWJ).reason ?? 'OK');
        // R26-1's fixed case
        console.log('R26-1 witness 🚀🌙+TAGEND chain=', await chainSays(BASE2 + TAG_END, 2),
                    ' normalizer=', normalizeEmojiName(BASE2 + TAG_END).reason ?? 'OK');
    });

    it('sweeps the continuer pairs and reports every chain/normalizer DISAGREEMENT', async () => {
        const rows = build();
        const divergent: { label: string; hex: string; chain: any; norm: string }[] = [];
        for (const r of rows) {
            const chain = await chainSays(r.s, r.want);
            const n = normalizeEmojiName(r.s);
            const normOk = n.ok && n.canonical === r.s && n.emojiCount === r.want;
            if (chain === 0 && !normOk) {
                divergent.push({
                    label: r.label,
                    hex: [...r.s].map(c => c.codePointAt(0)!.toString(16)).join(' '),
                    chain,
                    norm: n.ok ? `ok but canonical=${[...n.canonical].map(c => c.codePointAt(0)!.toString(16)).join(' ')} count=${n.emojiCount}` : (n.reason ?? 'not ok'),
                });
            }
        }
        console.log(`\n${divergent.length} of ${rows.length} shapes: CHAIN ACCEPTS, NORMALIZER DOES NOT`);
        for (const d of divergent) console.log(`  ${d.label.padEnd(34)} [${d.hex}]  normalizer: ${d.norm}`);
        // Report, do not assert — the point is the census.
    });

    it('the four shapes that matter most, spelled out', async () => {
        const cases: [string, string][] = [
            ['🚀🌙 + ZWJ + VS16',      BASE2 + ZWJ + VS16],
            ['🚀 + ZWJ + VS16 + 🌙',   '\u{1F680}' + ZWJ + VS16 + '\u{1F319}'],
            ['🚀🌙 + VS16 + ZWJ + VS16', BASE2 + VS16 + ZWJ + VS16],
            ['🚀 + ZWJ + VS16 (1 unit)', BASE1 + ZWJ + VS16],
        ];
        for (const [label, str] of cases) {
            const want = label.includes('1 unit') ? 1 : 2;
            const chain = await chainSays(str, want);
            const n = normalizeEmojiName(str);
            const hex = [...str].map(c => c.codePointAt(0)!.toString(16)).join(' ');
            console.log(`${label.padEnd(28)} [${hex}]  chain=${chain}  normalizer=${n.ok ? 'OK' : n.reason}`);
        }
    });
});
