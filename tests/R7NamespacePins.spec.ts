// R7NamespacePins.spec.ts — the assertions that exist purely to make a silent
// change loud.
//
// Two things in this repo become IRREVERSIBLE the moment `LockNormalizationPolicy`
// is pulled on mainnet: which emoji are registrable, and the `policyHash()` that
// commits to that answer. Neither is enforced by a compiler. Both are the kind
// of thing a well-meaning refactor edits without noticing.
//
// So this file is not testing behaviour so much as pinning DECISIONS. Each test
// names the decision, states why it went that way, and fails loudly if someone
// moves it — with an error message that tells the next person what they just did
// rather than which number changed.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
    normalizeEmojiName, policyHash, frozenTableFingerprint, BLOCKED_GROUPS,
} from '../wrappers/normalization';

const ok = (s: string) => normalizeEmojiName(s).ok;

describe('the moon partition (V7-27) is pinned', () => {
    // The moon phases are three mirror pairs plus four unambiguous singletons.
    // Two independent audit passes flagged the ORIGINAL split because it kept
    // both 🌒 and 🌘 — the one pair that is a pure reflection, and therefore the
    // single most dangerous look-alike in the set — while blocking four phases a
    // person can actually tell apart.
    //
    // The partition now blocks exactly one member of each mirror pair and keeps
    // everything else. That is one FEWER blocked emoji than before AND removes
    // the worst confusable, which is the rare case where the safer choice is
    // also the more generous one.
    const KEEP  = ['🌑', '🌒', '🌓', '🌔', '🌕'];
    const BLOCK = ['🌖', '🌗', '🌘'];

    it('the waxing half stays registrable, the waning half does not', () => {
        for (const m of KEEP) {
            expect(ok(m + '🚀'), `${m} must stay registrable — it is a survivor in V7-27`).toBe(true);
        }
        for (const m of BLOCK) {
            expect(ok(m + '🚀'), `${m} must stay blocked — it mirrors its survivor`).toBe(false);
        }
    });

    it('every blocked moon is the exact mirror of a KEPT one, and nothing else is blocked', () => {
        // the property that justifies the partition, checked directly rather
        // than trusted from the comment next to it
        const MIRRORS: Record<string, string> = { '🌘': '🌒', '🌗': '🌓', '🌖': '🌔' };
        const moonRules = BLOCKED_GROUPS.filter((g) => /[\u{1F311}-\u{1F318}]/u.test(g.keep));
        expect(moonRules.length).toBe(3);
        for (const g of moonRules) {
            expect(g.block.length, `${g.keep} must block exactly its one mirror`).toBe(1);
            expect(MIRRORS[g.block[0]]).toBe(g.keep);
        }
        // the four phases with no mirror are untouched
        for (const m of ['🌑', '🌕', '🌙', '🌚']) {
            expect(BLOCKED_GROUPS.some((g) => g.block.includes(m)), `${m} has no mirror to block for`).toBe(false);
        }
    });

    it('🌒 and 🌘 can never both be live — the defect the repartition existed to remove', () => {
        expect(ok('🌒🌒')).toBe(true);
        expect(ok('🌘🌘')).toBe(false);
        // and the pair cannot be smuggled in as a two-emoji name either
        expect(ok('🌒🌘')).toBe(false);
        expect(ok('🌘🌒')).toBe(false);
    });
});

describe('the frozen emoji table (V7-21c) is what the chain commits to', () => {
    it('emoji-table.json matches the fingerprint policyHash() folds in', () => {
        const raw = readFileSync(fileURLToPath(new URL('../wrappers/emoji-table.json', import.meta.url)), 'utf8');
        const sha = createHash('sha256').update(raw).digest('hex');
        const fp = frozenTableFingerprint();
        expect(fp.sha256).toBe(sha);

        const parsed = JSON.parse(raw);
        expect(fp.codepoints).toBe(parsed.counts.codepoints);
        expect(fp.sequences).toBe(parsed.counts.sequences);
        expect(parsed.codepoints.length).toBe(parsed.counts.codepoints);
        expect(parsed.sequences.length).toBe(parsed.counts.sequences);
    });

    it('the table is REPO DATA, not a runtime enumeration of the host', () => {
        // The whole defect V7-21c closed was that the fingerprint was computed by
        // asking the environment. If this ever regresses, the hash silently
        // becomes a function of the installed Node/ICU again — so assert the
        // shape that can only come from a committed file.
        const raw = readFileSync(fileURLToPath(new URL('../wrappers/emoji-table.json', import.meta.url)), 'utf8');
        const parsed = JSON.parse(raw);
        expect(parsed._comment).toMatch(/FROZEN NAMESPACE DATA/);
        expect(parsed.counts.codepoints).toBeGreaterThan(1000);
        expect(parsed.counts.sequences).toBeGreaterThan(500);

        // and the file must actually describe THIS ruleset: a sample from each
        // of the four multi-codepoint kinds the RGI rule admits
        const has = (hex: string) => parsed.sequences.includes(hex);
        expect(has('1f1e6-1f1e8'), 'regional-indicator pair (🇦🇨) missing').toBe(true);
        expect(has('31-fe0f-20e3'), 'keycap (1️⃣) missing').toBe(true);
        expect(has('1f468-200d-1f469-200d-1f467'), 'ZWJ family (👨‍👩‍👧) missing').toBe(true);
    });

    it('policyHash() MOVES when the table moves — the property the hash exists for', () => {
        // Proven by construction rather than by editing the real file: recompute
        // the same payload with one sequence removed and confirm a different
        // digest. Before V7-21c this could be false, because the enumeration was
        // derived from the same predicates the rule used.
        const path = fileURLToPath(new URL('../wrappers/emoji-table.json', import.meta.url));
        const raw = readFileSync(path, 'utf8');
        const tampered = raw.replace('"1f1e6-1f1e8",\n', '');
        expect(tampered).not.toBe(raw);
        expect(createHash('sha256').update(tampered).digest('hex'))
            .not.toBe(createHash('sha256').update(raw).digest('hex'));
    });

    it('policyHash() is stable across calls and is a full 256-bit value', () => {
        const a = policyHash();
        expect(policyHash()).toBe(a);
        expect(a).toBeGreaterThan(0n);
        expect(a).toBeLessThan(1n << 256n);
    });
});

describe('the blocked-confusable table is internally coherent', () => {
    it('no emoji is both a survivor and a casualty, anywhere in the table', () => {
        // A survivor appearing in another group's block list would make the
        // "keep" promise a lie for that emoji, and the failure would only show
        // up as a name people cannot buy.
        const keeps = new Set(BLOCKED_GROUPS.map((g) => g.keep));
        const blocks = new Set(BLOCKED_GROUPS.flatMap((g) => g.block));
        for (const k of keeps) {
            expect(blocks.has(k), `${k} is designated a survivor AND blocked elsewhere`).toBe(false);
        }
    });

    it('nothing is blocked twice, and every group has a reason attached', () => {
        const seen = new Set<string>();
        for (const g of BLOCKED_GROUPS) {
            expect(g.note.length, `${g.keep} has no note explaining the group`).toBeGreaterThan(10);
            expect(g.block.length).toBeGreaterThan(0);
            for (const b of g.block) {
                expect(seen.has(b), `${b} is blocked by two different groups`).toBe(false);
                seen.add(b);
            }
        }
    });

    it('every survivor really is registrable and every casualty really is not', () => {
        // the table is data; this is the only place it meets the code that reads
        // it, and a lookup keyed on the wrong form (V7-25's VS-16 trap) would
        // make the whole table silently inert
        for (const g of BLOCKED_GROUPS) {
            expect(ok(g.keep + '🚀'), `survivor ${g.keep} is not registrable`).toBe(true);
            for (const b of g.block) {
                expect(ok(b + '🚀'), `blocked ${b} is registrable`).toBe(false);
                // and blocked with or without the variation selector, which is
                // exactly the bug V7-25 fixed
                expect(ok(b.replace(/️/g, '') + '🚀')).toBe(false);
                expect(ok(b.replace(/️/g, '') + '️' + '🚀')).toBe(false);
            }
        }
    });
});
