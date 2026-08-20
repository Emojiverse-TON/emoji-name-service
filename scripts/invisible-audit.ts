/**
 * invisible-audit.ts — EXHAUSTIVE sweep for invisible characters.
 *
 * An invisible character in a name is the purest spoofing primitive there is:
 * two names that differ only by something with no glyph are, by definition,
 * pixel-identical. This walks the ENTIRE Unicode range and proves none can
 * survive into a registrable name.
 *
 * Run: npx tsx scripts/invisible-audit.ts
 */
import { normalizeEmojiName } from '../wrappers/normalization';

const CARRIER = '\u{1F680}';   // a plain rocket to carry the probe character

/** Categories of "renders as nothing, or as no distinguishing mark". */
const CLASSES: { label: string; test: (cp: number, ch: string) => boolean }[] = [
    { label: 'Default_Ignorable_Code_Point', test: (_c, ch) => /\p{Default_Ignorable_Code_Point}/u.test(ch) },
    { label: 'Cf format',                    test: (_c, ch) => /\p{Cf}/u.test(ch) },
    { label: 'Cc control',                   test: (_c, ch) => /\p{Cc}/u.test(ch) },
    { label: 'Co private use',               test: (_c, ch) => /\p{Co}/u.test(ch) },
    { label: 'Cn unassigned',                test: (_c, ch) => !/\p{Assigned}/u.test(ch) },
    { label: 'Zs/Zl/Zp separator',           test: (_c, ch) => /\p{Z}/u.test(ch) },
    { label: 'Mn nonspacing mark',           test: (_c, ch) => /\p{Mn}/u.test(ch) },
    { label: 'Me enclosing mark',            test: (_c, ch) => /\p{Me}/u.test(ch) },
    { label: 'Variation selectors',          test: (c) => (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0xe0100 && c <= 0xe01ef) },
    { label: 'Tag characters',               test: (c) => c >= 0xe0000 && c <= 0xe007f },
];

interface Leak { cp: number; classes: string[]; position: string; stored: boolean }

function main() {
    const leaks: Leak[] = [];
    const counts = new Map<string, { total: number; leaked: number }>();
    for (const c of CLASSES) counts.set(c.label, { total: 0, leaked: 0 });

    let scanned = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;       // lone surrogates are not valid strings
        const ch = String.fromCodePoint(cp);
        const hits = CLASSES.filter((c) => c.test(cp, ch)).map((c) => c.label);
        if (hits.length === 0) continue;
        scanned++;
        for (const h of hits) counts.get(h)!.total++;

        // try the probe in every position a character could occupy
        const probes: [string, string][] = [
            ['leading', ch + CARRIER + CARRIER],
            ['middle', CARRIER + ch + CARRIER],
            ['trailing', CARRIER + CARRIER + ch],
        ];
        for (const [position, s] of probes) {
            const r = normalizeEmojiName(s);
            if (!r.ok) continue;
            // Accepted. The only benign outcome is that the character was
            // CANONICALISED AWAY, so it cannot distinguish two stored names.
            const stored = r.canonical.includes(ch);
            leaks.push({ cp, classes: hits, position, stored });
            for (const h of hits) counts.get(h)!.leaked++;
            break;
        }
    }

    console.log(`scanned ${scanned} codepoints across ${CLASSES.length} invisible/markless classes\n`);
    console.log('class                            candidates   accepted');
    for (const [label, v] of counts) {
        console.log(`  ${label.padEnd(30)} ${String(v.total).padStart(8)} ${String(v.leaked).padStart(10)}`);
    }

    const stored = leaks.filter((l) => l.stored);
    const stripped = leaks.filter((l) => !l.stored);

    console.log(`\nACCEPTED but CANONICALISED AWAY (cannot distinguish two names): ${stripped.length}`);
    for (const l of stripped) {
        console.log(`  U+${l.cp.toString(16).toUpperCase().padStart(4, '0')}  [${l.classes.join(', ')}]  (${l.position})`);
    }

    console.log(`\nACCEPTED and STORED — these WOULD be spoofing primitives: ${stored.length}`);
    for (const l of stored) {
        console.log(`  U+${l.cp.toString(16).toUpperCase().padStart(4, '0')}  [${l.classes.join(', ')}]  (${l.position})`);
    }

    // ZWJ is a special case: banned standalone, permitted only INSIDE an RGI
    // sequence, where it produces a genuinely different single glyph.
    console.log('\nZWJ (U+200D) handling:');
    const zwjCases: [string, string][] = [
        ['bare ZWJ between unrelated emoji', '\u{1F680}‍\u{1F680}'],
        ['leading ZWJ', '‍\u{1F680}\u{1F680}'],
        ['trailing ZWJ', '\u{1F680}\u{1F680}‍'],
        ['double ZWJ', '\u{1F680}‍‍\u{1F680}'],
        ['RGI family sequence', '\u{1F468}‍\u{1F469}‍\u{1F467}\u{1F680}'],
    ];
    for (const [label, s] of zwjCases) {
        const r = normalizeEmojiName(s);
        console.log(`  ${label.padEnd(36)} ok=${String(r.ok).padEnd(6)} ${r.ok ? 'count=' + r.emojiCount : 'reason=' + r.reason}`);
    }

    console.log(`\nRESULT: ${stored.length === 0
        ? 'PASS — no invisible character can be stored in a name.'
        : 'FAIL — ' + stored.length + ' invisible character(s) reach storage.'}`);
}

main();
