// R27/resolve · E — THE LABEL YOU HASH, ACROSS THE WHOLE NAMESPACE.
//
// A wallet wired from `emojiZone.ts` and a bot wired from `emojiNames.ts` must
// derive the SAME bytes as `normalizeEmojiName` did at registration. A single
// divergence is not "not found" — the router resolves any label, so the user is
// handed a well-formed address that is not a wallet. This drives all three over
// every unit in the frozen table, in both the typed (no VS-16) and canonical
// spellings a real keyboard produces.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { matchEmojiZone, canonicalLabel } from '../../../integration/emojiZone';
import { tryParseEmojiName, foldVs16 } from '../../../integration/tonapi/emojiNames';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { regNameHash } from '../../../wrappers/EmojiRegistrarV4';

function frozenCanonicalUnits(): string[] {
    const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8')) as any;
    const unit = (h: string) => h.replace(/U\+/g, '').split('-')
        .map((x: string) => String.fromCodePoint(parseInt(x, 16))).join('');
    const out = new Set<string>();
    for (const c of [...t.codepoints, ...t.sequences]) {
        const n = normalizeEmojiName(unit(c));
        if (n.ok) out.add(n.canonical);
    }
    return [...out];
}

const UNITS = frozenCanonicalUnits();
const stripVs16 = (s: string) => s.replace(/\u{FE0F}/gu, '');
const hexOf = (s: string) => Buffer.from(s, 'utf8').toString('hex');

describe('E · all three label derivations over the frozen table', () => {
    it('canonical spelling: emojiZone == emojiNames == the chain, for all 1855 units', () => {
        const bad: string[] = [];
        for (const u of UNITS) {
            const z = matchEmojiZone(`${u}.emj`);
            const k = tryParseEmojiName(`${u}.emj`);
            if (!z || !k.ok || z.label !== u || k.value.label !== u) {
                bad.push(`${hexOf(u)}  zone=${z ? hexOf(z.label) : 'undefined'}`
                    + `  names=${k.ok ? hexOf(k.value.label) : 'ERR ' + k.error.code}`);
            }
        }
        console.log(`  units ${UNITS.length}  divergent ${bad.length}`);
        bad.slice(0, 10).forEach(b => console.log(`    ${b}`));
        expect(bad).toEqual([]);
    });

    it('TYPED spelling (VS-16 stripped, what a keyboard emits): both fold back to the chain form', () => {
        const needsVs16 = UNITS.filter(u => u.includes('\u{FE0F}'));
        const bad: string[] = [];
        for (const u of needsVs16) {
            const typed = stripVs16(u);
            if (typed.length === 0) continue;              // a bare VS-16 unit; not a name
            const z = matchEmojiZone(`${typed}.emj`);
            const k = tryParseEmojiName(`${typed}.emj`);
            const zl = z?.label, kl = k.ok ? k.value.label : undefined;
            if (zl !== u || kl !== u) {
                bad.push(`typed=${hexOf(typed)}  chain=${hexOf(u)}`
                    + `  zone=${zl ? hexOf(zl) : String(zl)}  names=${kl ? hexOf(kl) : (k.ok ? '?' : 'ERR ' + k.error.code)}`);
            }
        }
        console.log(`  units needing VS-16: ${needsVs16.length}  divergent when typed WITHOUT it: ${bad.length}`);
        bad.slice(0, 12).forEach(b => console.log(`    ${b}`));
        expect(bad).toEqual([]);
    });

    it('the derived index equals the registrar nameHash for every unit', () => {
        const bad: string[] = [];
        for (const u of UNITS) {
            const kit = BigInt('0x' + createHash('sha256').update(Buffer.from(
                matchEmojiZone(`${u}.emj`)!.label, 'utf8')).digest('hex'));
            if (kit !== regNameHash(u)) bad.push(hexOf(u));
        }
        console.log(`  sha256(kit label) == regNameHash for ${UNITS.length - bad.length}/${UNITS.length}`);
        expect(bad).toEqual([]);
    });

    it('MULTI-UNIT names, typed the way a phone emits them', () => {
        // a realistic set of 2-3 unit names built from units that need VS-16
        const withVs = UNITS.filter(u => u.includes('\u{FE0F}')).slice(0, 40);
        const plain = UNITS.filter(u => !u.includes('\u{FE0F}')).slice(0, 40);
        let checked = 0;
        const bad: string[] = [];
        for (let i = 0; i < 40; i++) {
            const name = withVs[i] + plain[i] + withVs[(i + 7) % 40];
            const n = normalizeEmojiName(name);
            if (!n.ok) continue;
            checked++;
            const typed = stripVs16(name);
            for (const [who, got] of [
                ['zone ', matchEmojiZone(`${typed}.emj`)?.label],
                ['names', (() => { const r = tryParseEmojiName(`${typed}.emj`); return r.ok ? r.value.label : undefined; })()],
            ] as const) {
                if (got !== n.canonical) bad.push(`${who} ${hexOf(typed)} -> ${got ? hexOf(got) : String(got)} want ${hexOf(n.canonical)}`);
            }
        }
        console.log(`  multi-unit names checked: ${checked}  divergent: ${bad.length}`);
        bad.slice(0, 8).forEach(b => console.log(`    ${b}`));
        expect(bad).toEqual([]);
    });

    it('canonicalLabel and foldVs16 are the same function over the whole table', () => {
        const bad = UNITS.filter(u => canonicalLabel(stripVs16(u)) !== foldVs16(stripVs16(u)));
        console.log(`  canonicalLabel != foldVs16 on ${bad.length} of ${UNITS.length}`);
        expect(bad).toEqual([]);
    });
});
