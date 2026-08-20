// R31 S2 — REPRODUCE ROUND 30's OWN CORPUS, BEFORE AND AFTER.
//
// audit/round30/reread/P8 measured "41 of 882 accepted by checkName and NOT by
// the normalizer" on the pre-patch build. Same 882 shapes, same predicate, run
// against BOTH compiled builds so the delta is a measurement and not a claim.
import { writeFileSync } from 'fs';
import { deployRegistrar, SHIPPED, PREPATCH, callCheckName, callUnits, hex, Reg } from './_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const CONT = [0x200D, 0xFE0F, 0x20E3, 0xE0067, 0xE007F, 0x1F3FB];
const cpc = (n: number) => String.fromCodePoint(n);
const BASES: [string, number][] = [
    ['\u{1F680}\u{1F319}', 2],
    ['\u{1F680}', 1],
    ['\u{2764}\u{FE0F}', 1],
    ['\u{1F1FA}\u{1F1F8}', 1],
    ['\u{0031}\u{FE0F}\u{20E3}', 1],
    ['\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}', 1],
];

function corpus(): { s: string; units: number; base: string }[] {
    const rows: { s: string; units: number; base: string }[] = [];
    for (const [base, units] of BASES) {
        const chars = [...base];
        for (let pos = 0; pos <= chars.length; pos++) {
            for (const c1 of CONT) {
                const cands = [[c1], ...CONT.map(c2 => [c1, c2])];
                for (const ins of cands) {
                    const s = [...chars.slice(0, pos), ...ins.map(cpc), ...chars.slice(pos)].join('');
                    if (Buffer.byteLength(s, 'utf8') > 110) continue;
                    rows.push({ s, units, base });
                }
            }
        }
    }
    return rows;
}

async function measure(label: string, r: Reg, rows: ReturnType<typeof corpus>) {
    const hits: any[] = [];
    for (const row of rows) {
        const a = await callCheckName(r, row.s, row.units);
        if (a.exit !== 0) continue;
        const n = normalizeEmojiName(row.s);
        const normAccepts = n.ok && n.canonical === row.s && n.emojiCount === row.units;
        if (!normAccepts) {
            hits.push({ hex: hex(row.s), base: hex(row.base), units: row.units,
                        norm: n.ok ? `canonicalises to ${hex(n.canonical)} count=${n.emojiCount}` : n.reason });
        }
    }
    console.log(`[${label}] ${hits.length} of ${rows.length} shapes: checkName says 0, normalizer refuses`);
    return hits;
}

async function main() {
    const rows = corpus();
    console.log('round-30 P8 corpus size:', rows.length, '(round 30 reported 882)');
    const A = await deployRegistrar(SHIPPED());
    const B = await deployRegistrar(PREPATCH());
    const before = await measure('PREPATCH', B, rows);
    const after = await measure('SHIPPED ', A, rows);

    const afterSet = new Set(after.map(h => h.hex));
    const closed = before.filter(h => !afterSet.has(h.hex));
    const beforeSet = new Set(before.map(h => h.hex));
    const opened = after.filter(h => !beforeSet.has(h.hex));

    console.log(`\nCLOSED by R30-1: ${closed.length}`);
    console.log(`STILL OPEN after R30-1: ${after.length}`);
    console.log(`NEWLY OPENED (must be 0): ${opened.length}`);
    console.log('\n--- the residual, every one of them ---');
    for (const h of after) console.log(`  [${h.hex}]  base=[${h.base}] units=${h.units}  normalizer: ${h.norm}`);

    // and the other direction: normalizer OK, chain refuses
    const falseNeg: any[] = [];
    for (const row of rows) {
        const n = normalizeEmojiName(row.s);
        if (!n.ok) continue;
        const cnt = n.emojiCount;
        const a = await callCheckName(A, n.canonical, cnt);
        if (a.exit !== 0) {
            const b = await callCheckName(B, n.canonical, cnt);
            falseNeg.push({ input: hex(row.s), canonical: hex(n.canonical), count: cnt,
                            shipped: a.exit, prepatch: b.exit });
        }
    }
    console.log(`\nNORMALIZER-ACCEPTS-CHAIN-REFUSES (on the canonical form): ${falseNeg.length}`);
    for (const f of falseNeg.slice(0, 30)) console.log('   ', JSON.stringify(f));

    // gas on the residual + on the base names
    writeFileSync('audit/round31/adversarial-registrar/_out_S2.json',
        JSON.stringify({ corpus: rows.length, before: before.length, after: after.length,
                         closed: closed.length, opened, residual: after, falseNeg }, null, 2));
    console.log('\nwrote _out_S2.json');
}
main();
