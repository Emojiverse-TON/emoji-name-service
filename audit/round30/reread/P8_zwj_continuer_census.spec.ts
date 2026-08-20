// R30-reread P8. Census of the ZWJ-followed-by-a-continuer family, and the
// over-fix control R26-1b / R14B1-6 / R17-29 were each held to.
//
// P7 found `<name> ZWJ VS16` accepted by `checkName` and refused by the
// normalizer — R26-2's harm ("the oracle lies to a paying user"), by R26-2's own
// mechanism, on R26-2's own witness name. R26-2 closed a ZWJ at the very END; it
// did not close a ZWJ followed by anything that is not a BASE, and VS-16 makes
// the ZWJ non-final without making it meaningful.
//
// Two questions:
//   1. How large is the family? (insert 1..3 continuers at every position of
//      several live names, compare `checkName` with `normalizeEmojiName`.)
//   2. Would the mirror rule — "a ZWJ must be followed by a codepoint that OPENS
//      a unit" — break any of the 2,055 frozen units?
import { describe, it, beforeAll, expect } from 'vitest';
import { deployStack, Stack, nameCell } from '../../../tests/_fixture';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { readFileSync } from 'node:fs';

const CONT = [0x200D, 0xFE0F, 0x20E3, 0xE0067, 0xE007F, 0x1F3FB];
const cpc = (n: number) => String.fromCodePoint(n);

const BASES: [string, number][] = [
    ['\u{1F680}\u{1F319}', 2],                    // 🚀🌙
    ['\u{1F680}', 1],                             // 🚀
    ['\u{2764}\u{FE0F}', 1],                      // ❤️  (already carries VS-16)
    ['\u{1F1FA}\u{1F1F8}', 1],                    // 🇺🇸 flag pair
    ['\u{0031}\u{FE0F}\u{20E3}', 1],              // 1️⃣ keycap
    ['\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}', 1],  // ZWJ family
];

describe('R30 P8 — ZWJ/continuer census and the frozen-table over-fix control', () => {
    let s: Stack;
    beforeAll(async () => { s = await deployStack({ withCollection: false, withResolver: false }); });

    async function chainOk(str: string, count: number) {
        try {
            const r = await s.bc.runGetMethod(s.registrar, 'checkName',
                [{ type: 'cell', cell: nameCell(str) } as any, { type: 'int', value: BigInt(count) } as any]);
            return r.exitCode === 0;
        } catch { return false; }
    }

    it('1) how many single- and double-continuer insertions does the chain accept but the normalizer refuse?', async () => {
        const hits: string[] = [];
        let tried = 0;
        for (const [base, units] of BASES) {
            const chars = [...base];
            for (let pos = 0; pos <= chars.length; pos++) {
                for (const c1 of CONT) {
                    const cands = [[c1], ...CONT.map(c2 => [c1, c2])];
                    for (const ins of cands) {
                        const str = [...chars.slice(0, pos), ...ins.map(cpc), ...chars.slice(pos)].join('');
                        if (Buffer.byteLength(str, 'utf8') > 110) continue;
                        tried++;
                        const ok = await chainOk(str, units);
                        if (!ok) continue;
                        const n = normalizeEmojiName(str);
                        const normAccepts = n.ok && n.canonical === str && n.emojiCount === units;
                        if (!normAccepts) {
                            hits.push(`${[...str].map(x => x.codePointAt(0)!.toString(16)).join(' ')}` +
                                      `   base=${[...base].map(x => x.codePointAt(0)!.toString(16)).join(' ')}` +
                                      `   normalizer=${n.ok ? 'canonicalises away' : n.reason}`);
                        }
                    }
                }
            }
        }
        console.log(`\ntried ${tried} insertions; ${hits.length} accepted by checkName and NOT by the normalizer:`);
        for (const h of hits) console.log('  ' + h);
    }, 600_000);

    it('2) OVER-FIX CONTROL: does "a ZWJ must be followed by a unit-opening codepoint" break any frozen unit?', () => {
        const table = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        const units: number[][] = [
            ...(table.codepoints as string[]).map((h: string) => [parseInt(h, 16)]),
            ...(table.sequences as string[]).map((s: string) => s.split('-').map(h => parseInt(h, 16))),
        ];
        console.log('frozen units:', units.length,
                    '(codepoints', table.codepoints.length, '+ sequences', table.sequences.length, ')');
        expect(units.length).toBe(2055);
        const isCont = (n: number) => n === 0x200D || n === 0xFE0F || n === 0x20E3
            || (n >= 0xE0020 && n <= 0xE007F) || (n >= 0x1F3FB && n <= 0x1F3FF);
        let withZwj = 0; const broken: string[] = [];
        for (const pts of units) {
            let has = false;
            for (let i = 0; i < pts.length; i++) {
                if (pts[i] !== 0x200D) continue;
                has = true;
                if (i + 1 >= pts.length || isCont(pts[i + 1])) {
                    broken.push(pts.map(p => p.toString(16)).join('-') +
                        (i + 1 >= pts.length ? ' (ends on ZWJ)' : ` (ZWJ -> ${pts[i + 1].toString(16)})`));
                }
            }
            if (has) withZwj++;
        }
        console.log(`units containing ZWJ: ${withZwj}`);
        console.log(`units the proposed rule would BREAK: ${broken.length}`);
        for (const b of broken.slice(0, 20)) console.log('  ' + b);
        expect(broken.length).toBe(0);
    });
});
