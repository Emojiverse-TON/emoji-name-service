// R31 S3b — stratify the floor-sweep residual.
//
// A raw "chain says 0, normalizer does not accept these bytes" count is not
// actionable: most of it is the DOCUMENTED floor over-approximation (the floor
// admits 2,077 codepoints, 668 of which are not \p{Emoji} at all, so inserting
// one produces a name that RENDERS DIFFERENTLY and is refused off-chain for a
// perfectly good reason). The dangerous class is the one R26-1/R26-2/R30-1 are
// about: bytes that render IDENTICALLY to a live name and hash differently.
import { readFileSync, writeFileSync } from 'fs';

const files = [0, 1].map(i => `audit/round31/adversarial-registrar/_out_S3_${i}.json`);
const parts = files.map(f => JSON.parse(readFileSync(f, 'utf8')));
const lies = parts.flatMap(p => p.oracleLies as any[]);
const fn = parts.flatMap(p => p.falseNeg as any[]);
const mm = parts.flatMap(p => p.modelMismatch as any[]);
const total = parts[0].total;

const BASES: Record<string, string> = {
    rocket: '1f680', 'rocket-moon': '1f680 1f319', heart: '2764 fe0f', 'us-flag': '1f1fa 1f1f8',
    'keycap-1': '31 fe0f 20e3', 'gb-eng': '1f3f4 e0067 e0062 e0065 e006e e0067 e007f',
    family: '1f468 200d 1f469 200d 1f467 200d 1f466', rainbow: '1f3f3 fe0f 200d 1f308',
};
const INVISIBLE = new Set([0x200d, 0xfe0f, 0x20e3, 0x1f3fb, 0x1f3fc, 0x1f3fd, 0x1f3fe, 0x1f3ff,
    0xe0062, 0xe0063, 0xe0065, 0xe0067, 0xe006c, 0xe006e, 0xe0073, 0xe0074, 0xe0077, 0xe007f]);

// which codepoint was inserted? diff the hex against the base
function inserted(baseHex: string, hex: string): number | null {
    const b = baseHex.split(' '), s = hex.split(' ');
    if (s.length !== b.length + 1) return null;
    for (let i = 0; i < s.length; i++) {
        const rest = [...s.slice(0, i), ...s.slice(i + 1)];
        if (rest.join(' ') === b.join(' ')) return parseInt(s[i], 16);
    }
    return null;
}

console.log(`floor sweep: ${total} candidates over 8 base names × every position × all 2,077 floor codepoints`);
console.log(`  model-vs-compiled-bytecode mismatches: ${mm.length}`);
console.log(`  FALSE NEGATIVES (normalizer accepts verbatim, chain refuses): ${fn.length}`);
for (const f of fn.slice(0, 20)) console.log('    ', JSON.stringify(f));
console.log(`  ORACLE-LIES (chain exit 0, bytes are not the canonical spelling): ${lies.length}`);

const byClass: Record<string, any[]> = { invisible: [], visible: [] };
const unknown: any[] = [];
for (const l of lies) {
    const cp = inserted(BASES[l.base], l.hex);
    if (cp === null) { unknown.push(l); continue; }
    (INVISIBLE.has(cp) ? byClass.invisible : byClass.visible).push({ ...l, cp });
}
console.log(`    of which the inserted codepoint is INVISIBLE (one of the 18 continuers): ${byClass.invisible.length}`);
console.log(`    of which it is a VISIBLE symbol the floor over-approximates:            ${byClass.visible.length}`);
console.log(`    unclassifiable: ${unknown.length}`);

// the invisible class is the one that renders identically — break it down
const perCp: Record<string, number> = {};
for (const l of byClass.invisible) perCp[l.cp.toString(16)] = (perCp[l.cp.toString(16)] ?? 0) + 1;
console.log('\n  INVISIBLE residual by inserted codepoint:');
for (const [k, v] of Object.entries(perCp).sort((a, b) => b[1] - a[1])) console.log(`    U+${k.toUpperCase()}  ${v}`);
const perBase: Record<string, number> = {};
for (const l of byClass.invisible) perBase[l.base] = (perBase[l.base] ?? 0) + 1;
console.log('  INVISIBLE residual by base name:', JSON.stringify(perBase));
console.log('\n  every invisible-class residual string:');
for (const l of byClass.invisible) console.log(`    [${l.hex}] base=${l.base} units=${l.units} norm=${l.norm}`);

// the visible class: is the inserted codepoint \p{Emoji}?
const visCp = new Set(byClass.visible.map(l => l.cp));
console.log(`\n  the visible class involves ${visCp.size} distinct inserted codepoints ` +
            `(the floor admits 2,077; ${668} are not \\p{Emoji} at all)`);

writeFileSync('audit/round31/adversarial-registrar/_out_S3_summary.json', JSON.stringify({
    total, mismatches: mm.length, falseNegatives: fn, lies: lies.length,
    invisible: byClass.invisible, visibleCount: byClass.visible.length, perCp, perBase,
}, null, 2));
