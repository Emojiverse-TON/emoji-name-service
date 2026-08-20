/**
 * confusability-matrix.ts — MEASUREMENT, not opinion.
 *
 * Builds the actual confusability map of the registrable emoji namespace by
 * clustering the RGI set on CLDR short-name structure, and reports which
 * clusters the project's hand-curated BLOCKED/WARN tables miss.
 *
 * The insight: emoji families are *named* systematically by Unicode. "clock face
 * two oclock" / "clock face three oclock"; "large red circle" / "large orange
 * circle"; "blue heart" / "light blue heart". Two emoji whose names differ only
 * in a colour word, a number word, or a direction word are, with very high
 * reliability, the same drawing with one attribute changed — which is exactly
 * the thing a human cannot distinguish in a 16px wallet row.
 *
 * Run: npx tsx scripts/confusability-matrix.ts
 */
import emojiData from 'unicode-emoji-json';
import { normalizeEmojiName, BLOCKED_GROUPS, WARN_CONFUSABLE_GROUPS } from '../wrappers/normalization';

type Entry = { emoji: string; name: string; group: string };

// Attribute vocabularies. Two names that are identical after removing one of
// these tokens describe the same drawing with one attribute changed.
const COLOUR = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'brown', 'black', 'white',
    'grey', 'gray', 'pink', 'light blue'];
const NUMBER = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'eleven', 'twelve', 'thirty'];
const DIRECTION = ['up', 'down', 'left', 'right', 'upper', 'lower', 'north', 'south', 'east', 'west',
    'clockwise', 'counterclockwise', 'upwards', 'downwards', 'leftwards', 'rightwards'];
const SHAPE = ['small', 'large', 'medium', 'medium-small', 'medium-large', 'heavy', 'light'];

const registrable = (s: string) => normalizeEmojiName(s).ok;

function tokens(name: string): string[] {
    return name.toLowerCase().replace(/[^a-z0-9 -]/g, ' ').split(/[\s-]+/).filter(Boolean);
}

/** Name with all tokens from `vocab` removed — the "shape skeleton". */
function stripVocab(name: string, vocab: string[]): string {
    const v = new Set(vocab.flatMap((x) => x.split(' ')));
    return tokens(name).filter((t) => !v.has(t)).join(' ');
}

function main() {
    // Index on the CANONICAL form (VS-16 stripped), because that is the string
    // the registry actually stores. Without this, ⬆️ in the CLDR data never
    // matches ⬆ in a registered name and every arrow silently reads as "no
    // confusable neighbours".
    const canon = (s: string) => s.replace(/\u{FE0F}/gu, '');
    const all: Entry[] = Object.entries(emojiData as Record<string, any>)
        .map(([emoji, meta]) => ({ emoji: canon(emoji), name: meta.name as string, group: meta.group as string }))
        .filter((e) => registrable(e.emoji));

    console.log(`registrable RGI entries with CLDR metadata: ${all.length}`);

    const blockedVariants = new Set(BLOCKED_GROUPS.flatMap((g) => g.block.map(canon)));
    const blocked = new Set(BLOCKED_GROUPS.flatMap((g) => [g.keep, ...g.block]).map(canon));
    const warned = new Set(WARN_CONFUSABLE_GROUPS.flatMap((g) => g.emoji).map(canon));

    // ---- cluster on attribute-stripped names -------------------------------
    const axes: { label: string; vocab: string[] }[] = [
        { label: 'COLOUR', vocab: COLOUR },
        { label: 'NUMBER', vocab: NUMBER },
        { label: 'DIRECTION', vocab: DIRECTION },
        { label: 'SIZE', vocab: SHAPE },
    ];

    const report: any[] = [];
    for (const axis of axes) {
        const buckets = new Map<string, Entry[]>();
        for (const e of all) {
            const skel = stripVocab(e.name, axis.vocab);
            // only count it if the attribute was actually present in the name
            if (skel === tokens(e.name).join(' ')) continue;
            if (!skel) continue;
            (buckets.get(skel) ?? buckets.set(skel, []).get(skel)!).push(e);
        }
        const classes = [...buckets.entries()]
            .filter(([, v]) => v.length >= 2)
            .sort((a, b) => b[1].length - a[1].length);

        const covered = classes.filter(([, v]) =>
            v.every((e) => blocked.has(e.emoji)) || v.every((e) => warned.has(e.emoji)));
        const uncovered = classes.filter(([, v]) =>
            !v.some((e) => blocked.has(e.emoji)) && !v.some((e) => warned.has(e.emoji)));

        console.log(`\n=== ${axis.label} axis ===`);
        console.log(`  classes found: ${classes.length}  (fully covered by BLOCKED/WARN: ${covered.length}, entirely uncovered: ${uncovered.length})`);
        console.log(`  emoji in a ${axis.label} class: ${new Set(classes.flatMap(([, v]) => v.map((e) => e.emoji))).size}`);
        console.log(`  largest uncovered classes:`);
        for (const [skel, v] of uncovered.slice(0, 8)) {
            console.log(`    ${String(v.length).padStart(2)}x  "${skel}"  ->  ${v.map((e) => e.emoji).join(' ')}`);
        }
        report.push({ axis: axis.label, classes: classes.length, uncovered: uncovered.length, uncoveredClasses: uncovered });
    }

    // ---- attack surface for a concrete valuable name ------------------------
    console.log('\n=== attack surface: strings within ONE attribute substitution ===');
    const substitutes = new Map<string, string[]>();
    for (const axis of axes) {
        const buckets = new Map<string, Entry[]>();
        for (const e of all) {
            const skel = stripVocab(e.name, axis.vocab);
            if (skel === tokens(e.name).join(' ') || !skel) continue;
            (buckets.get(skel) ?? buckets.set(skel, []).get(skel)!).push(e);
        }
        for (const v of buckets.values()) {
            if (v.length < 2) continue;
            for (const e of v) {
                const others = v.filter((x) => x.emoji !== e.emoji).map((x) => x.emoji);
                substitutes.set(e.emoji, [...(substitutes.get(e.emoji) ?? []), ...others]);
            }
        }
    }
    for (const name of ['🔴🔵', '❤️💙', '⬆️⬇️', '👍👎', '🚀🌙', '🟥🟦', '📗📘', '🍎🍏']) {
        const cps = [...normalizeEmojiName(name).canonical];
        let variants = 1;
        const per = cps.map((c) => {
            const alts = new Set(substitutes.get(c) ?? []);
            return alts.size;
        });
        for (const n of per) variants *= (n + 1);
        console.log(`  ${name.padEnd(6)} -> ${String(variants - 1).padStart(4)} confusable neighbours ` +
                    `(per-position alternatives: ${per.join(' x ')})`);
    }

    // ---- coverage summary ---------------------------------------------------
    const inAnyClass = new Set<string>();
    for (const r of report) for (const [, v] of r.uncoveredClasses) for (const e of v) inAnyClass.add(e.emoji);
    console.log('\n=== coverage summary ===');
    console.log(`  registrable set (with metadata):        ${all.length}`);
    console.log(`  variants REMOVED by BLOCKED_GROUPS:     ${blockedVariants.size} (9 classes, survivors remain)`);
    console.log(`  currently WARNED (advisory only):       ${[...warned].filter(registrable).length}`);
    console.log(`  in an UNCOVERED attribute class:        ${inAnyClass.size}  (${(100 * inAnyClass.size / all.length).toFixed(1)}% of the namespace)`);
}

main();
