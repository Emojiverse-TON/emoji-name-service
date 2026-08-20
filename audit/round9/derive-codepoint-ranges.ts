/** Derive the EXACT codepoint set the legal namespace uses, then the minimal
 *  ranges covering it. The on-chain whitelist must be an over-approximation of
 *  this and nothing wider than necessary. */
import { normalizeEmojiName, emojiTableFingerprint } from '../../wrappers/normalization';
import { readFileSync, existsSync } from 'fs';

// Every accepted single unit, from the frozen table the normalizer uses.
const tablePath = ['wrappers/emoji-table.json', 'wrappers/emojiTable.json', 'data/emoji-table.json']
    .find(p => existsSync(p));
console.log('table file:', tablePath, emojiTableFingerprint());
const raw = JSON.parse(readFileSync(tablePath!, 'utf8'));
/** entries are "U+a9" or "1f170-fe0f" */
const toStr = (e: string) => String.fromCodePoint(
    ...e.replace(/U\+/gi, '').split('-').map(h => parseInt(h, 16)));
const units: string[] = [...raw.codepoints, ...raw.sequences].map(toStr);

const cps = new Set<number>();
let accepted = 0;
for (const u of units) {
    const r = normalizeEmojiName(u);
    if (!r.ok) continue;
    accepted += 1;
    for (const ch of r.canonical) cps.add(ch.codePointAt(0)!);
}
console.log(`units in table: ${units.length}, accepted by normalizer: ${accepted}`);
console.log(`distinct codepoints in the legal namespace: ${cps.size}`);

const sorted = [...cps].sort((a, b) => a - b);
const ranges: [number, number][] = [];
for (const c of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && c === last[1] + 1) last[1] = c;
    else ranges.push([c, c]);
}
const hex = (n: number) => 'U+' + n.toString(16).toUpperCase().padStart(4, '0');
console.log(`\nEXACT ranges (${ranges.length}):`);
for (const [a, b] of ranges) {
    const s = a === b ? hex(a) : `${hex(a)}..${hex(b)}`;
    console.log('  ' + s.padEnd(20) + ' ' + String.fromCodePoint(a) + (a === b ? '' : ' … ' + String.fromCodePoint(b))
        + (a < 0x80 ? '   <-- ASCII' : ''));
}

// How wide is a coarse cover? Try the obvious candidate blocks.
const COARSE: [number, number, string][] = [
    [0x0023, 0x0023, '#'], [0x002A, 0x002A, '*'], [0x0030, 0x0039, '0-9'],
    [0x00A9, 0x00A9, '(c)'], [0x00AE, 0x00AE, '(r)'],
    [0x200D, 0x200D, 'ZWJ'], [0x20E3, 0x20E3, 'keycap'],
    [0x203C, 0x3299, 'symbols/dingbats block span'],
    [0xFE0F, 0xFE0F, 'VS-16'],
    [0x1F000, 0x1FAFF, 'emoji planes'],
    [0xE0020, 0xE007F, 'tags'],
    [0x1F1E6, 0x1F1FF, 'regional indicators (inside emoji planes)'],
];
const covered = sorted.filter(c => COARSE.some(([a, b]) => c >= a && c <= b));
console.log(`\ncoarse cover: ${covered.length}/${sorted.length} codepoints`);
const missed = sorted.filter(c => !COARSE.some(([a, b]) => c >= a && c <= b));
if (missed.length) console.log('  MISSED:', missed.map(hex).join(' '));

// --- how tight can a REVIEWABLE cover be? merge ranges across gaps <= G ---
console.log('\ngap  ranges  over-accepted codepoints  worst block admitted');
for (const G of [1, 8, 32, 64, 128, 256, 512, 1024, 4096]) {
    const merged: [number, number][] = [];
    for (const [a, b] of ranges) {
        const last = merged[merged.length - 1];
        if (last && a - last[1] <= G) last[1] = Math.max(last[1], b);
        else merged.push([a, b]);
    }
    const span = merged.reduce((n, [a, b]) => n + (b - a + 1), 0);
    console.log(String(G).padStart(4), String(merged.length).padStart(6),
                String(span - sorted.length).padStart(24));
    if (G === 128 || G === 512) for (const [a, b] of merged)
        console.log('        ', hex(a) + '..' + hex(b));
}

// --- FINAL: exact below U+0100 and for tags, gap-128 merge in between ---
const low = ranges.filter(([a]) => a < 0x100);
const tag = ranges.filter(([a]) => a >= 0xE0000);
const mid = ranges.filter(([a]) => a >= 0x100 && a < 0xE0000);
const midMerged: [number, number][] = [];
for (const [a, b] of mid) {
    const last = midMerged[midMerged.length - 1];
    if (last && a - last[1] <= 24) last[1] = Math.max(last[1], b);
    else midMerged.push([a, b]);
}
const FINAL = [...low, ...midMerged, ...tag];
const span = FINAL.reduce((n, [a, b]) => n + (b - a + 1), 0);
console.log(`\nFINAL WHITELIST: ${FINAL.length} ranges, ${span} codepoints (${span - sorted.length} over)`);
for (const [a, b] of FINAL) console.log('  ' + (a === b ? hex(a) : hex(a) + '..' + hex(b)));
console.log('covers all legal:', sorted.every(c => FINAL.some(([a, b]) => c >= a && c <= b)));

// What scripts does it let through that it should not?
const PROBE: [string, number][] = [
    ['LATIN a', 0x61], ['LATIN Z', 0x5A], ['digit 7', 0x37],
    ['CYRILLIC а', 0x430], ['GREEK Α', 0x391], ['HEBREW א', 0x5D0], ['ARABIC ا', 0x627],
    ['HIRAGANA あ', 0x3042], ['KATAKANA ア', 0x30A2], ['CJK 漢', 0x6F22], ['HANGUL 가', 0xAC00],
    ['DEVANAGARI अ', 0x905], ['THAI ก', 0xE01], ['fullwidth Ａ', 0xFF21],
    ['ZWSP', 0x200B], ['ZWNJ', 0x200C], ['word joiner', 0x2060], ['BOM', 0xFEFF],
    ['LRM', 0x200E], ['RLM', 0x200F], ['LRO', 0x202D], ['RLO', 0x202E], ['LRE', 0x202A],
    ['combining enclose', 0x20E0], ['combining keycap-1', 0x20E4], ['invisible times', 0x2062],
    ['soft hyphen', 0xAD], ['Mongolian sep', 0x180E], ['tag A', 0xE0041], ['tag z', 0xE007A],
];
console.log('\nadmitted?  (anything true here is a namespace hole)');
for (const [n, c] of PROBE)
    console.log('  ' + n.padEnd(18), FINAL.some(([a, b]) => c >= a && c <= b));
