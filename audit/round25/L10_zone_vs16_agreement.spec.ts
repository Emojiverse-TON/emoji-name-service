// R25-10 — THE TWO SHIPPED ZONE HELPERS DISAGREED ON VS-16.
//
// `integration/emojiZone.ts` and `integration/tonapi/emojiNames.ts` go out in
// the same integrator kit. A wallet team wires whichever one matches the shape
// of their config. Until this round they produced DIFFERENT labels for the same
// typed name — and a different label is a different nameHash, a different item
// address, and (because the collection router resolves ANY label) a
// well-formed address that is not a wallet rather than an honest "not found".
//
// This file is the regression. It compares the two across the ENTIRE frozen
// table, not a hand-picked sample, so a future divergence fails here.
import { describe, it, expect } from 'vitest';
import { matchEmojiZone, canonicalLabel, BASE_FORMAT } from '../../integration/emojiZone';
import { normalizeEmojiName, frozenTableFingerprint } from '../../wrappers/normalization';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const hex = (s: string) => [...s].map(c => c.codePointAt(0)!.toString(16)).join(' ');

/** Every canonical unit the frozen table publishes. */
function frozenUnits(): string[] {
    const path = fileURLToPath(new URL('../../wrappers/emoji-table.json', import.meta.url));
    const t = JSON.parse(readFileSync(path, 'utf8')) as {
        codepoints: string[];      // "U+a9", "U+203c", …
        sequences: string[];       // "1f170-fe0f", "1f1e6-1f1e8", …
    };
    const fromCp  = t.codepoints.map(s => String.fromCodePoint(parseInt(s.replace(/^U\+/i, ''), 16)));
    const fromSeq = t.sequences.map(s =>
        s.split('-').map(h => String.fromCodePoint(parseInt(h, 16))).join(''));
    return [...fromCp, ...fromSeq];
}

describe('R25-10 — emojiZone and emojiNames agree on the label, across the frozen table', () => {

    it('L10-0 — the table is the one this build fingerprints', () => {
        const f = frozenTableFingerprint();
        const units = frozenUnits();
        console.log(`\n  emoji-table.json  sha256 ${f.sha256.slice(0, 16)}…  ` +
                    `codepoints=${f.codepoints} sequences=${f.sequences}`);
        console.log(`  units extracted for this comparison: ${units.length}`);
        expect(units.length).toBeGreaterThan(100);
    });

    it('L10-1 — THE FINDING: the typed form and the canonical form differ for many units', () => {
        // The population that mattered: emoji a user types WITHOUT U+FE0F whose
        // canonical spelling HAS it. Before the fix `matchEmojiZone` returned the
        // former and the chain stored the latter.
        const units = frozenUnits();
        const affected = units.filter(u => {
            const typed = u.replace(/\u{FE0F}/gu, '');
            return typed.length > 0 && canonicalLabel(typed) !== typed;
        });
        console.log(`\n  units whose canonical form differs from the typed form: ` +
                    `${affected.length} / ${units.length}`);
        for (const u of affected.slice(0, 6))
            console.log(`    typed [${hex(u.replace(/\u{FE0F}/gu, ''))}]  ` +
                        `-> canonical [${hex(canonicalLabel(u.replace(/\u{FE0F}/gu, '')))}]`);
        console.log(`  Each of these was a wrong nameHash, and therefore a wrong item address,`);
        console.log(`  for any wallet that hashed matchEmojiZone().base.`);
        expect(affected.length).toBeGreaterThan(0);
    });

    it('L10-2 — matchEmojiZone().label now equals normalizeEmojiName().canonical, table-wide', () => {
        const units = frozenUnits();
        const mismatches: string[] = [];
        let compared = 0;
        for (const unit of units) {
            const typed = unit.replace(/\u{FE0F}/gu, '');       // what a user types
            if (!BASE_FORMAT.test(typed)) continue;             // the pre-filter's own scope
            const n = normalizeEmojiName(typed);
            if (!n.ok) continue;                                // not a registrable name; out of scope
            const m = matchEmojiZone(`${typed}.emoji`);
            compared++;
            if (!m) { mismatches.push(`no match: [${hex(typed)}]`); continue; }
            if (m.label !== n.canonical)
                mismatches.push(`[${hex(typed)}]  zone=[${hex(m.label)}]  names=[${hex(n.canonical)}]`);
        }
        console.log(`\n  compared ${compared} units;  mismatches ${mismatches.length}`);
        for (const s of mismatches.slice(0, 10)) console.log(`    ${s}`);
        expect(mismatches).toEqual([]);
        expect(compared).toBeGreaterThan(100);
    });

    it('L10-3 — and `base` still returns the TYPED form, so the user sees what they wrote', () => {
        const m = matchEmojiZone('❤.emoji')!;
        console.log(`\n  typed "❤.emoji"`);
        console.log(`    base  [${hex(m.base)}]   <- echo this back to the user`);
        console.log(`    label [${hex(m.label)}]  <- hash THIS`);
        expect(hex(m.base)).toBe('2764');
        expect(hex(m.label)).toBe('2764 fe0f');
        expect(m.suffix).toBe('emoji');
        // and the pair is what the chain would store
        expect(m.label).toBe(normalizeEmojiName('❤').canonical);
    });

    it('L10-4 — the fold is idempotent, so a canonical label survives a second pass', () => {
        for (const s of ['❤️', '🚀🌙', '☺️', '1️⃣', '🏴󠁧󠁢󠁳󠁣󠁴', '🇬🇧']) {
            const once = canonicalLabel(s);
            expect(canonicalLabel(once)).toBe(once);
        }
        console.log('\n  canonicalLabel(canonicalLabel(x)) === canonicalLabel(x) for every probe');
    });

    it('L10-5 — emojiZone.ts still has ZERO imports (it is a drop-in, not a package)', () => {
        const path = fileURLToPath(new URL('../../integration/emojiZone.ts', import.meta.url));
        const src = readFileSync(path, 'utf8');
        const imports = src.split('\n').filter(l => /^\s*import\s/.test(l));
        console.log(`\n  import lines in integration/emojiZone.ts: ${imports.length}`);
        console.log('  The fix uses \\p{Emoji} and \\p{Emoji_Presentation}, which the regex engine');
        console.log('  already carries — so the file stays pasteable into a wallet config.');
        expect(imports).toEqual([]);
    });
});
