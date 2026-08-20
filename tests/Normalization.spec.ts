// §5.1 normalization policy — the decision that gates the reserved 33 and Drop 1.
// Proves skin-tone rejection, VS-16 collapse (anti-homograph), ZWJ preservation,
// and the pricing-tier counts the signer will attest.

import { describe, it, expect } from 'vitest';
import { normalizeEmojiName, canonicalNameHash, stripSkinTones,
    skeletonOf, areConfusable, lookalikeWarnings, spoofRisk,
    BLOCKED_CONFUSABLE_GROUPS } from '../wrappers/normalization';

describe('Normalization §5.1 — canonical emoji-name policy', () => {

    // ---- rule 1: skin tones rejected (only default yellow registrable) ----
    it('X1. every skin-tone modifier is REJECTED; the base form is accepted', async () => {
        expect(normalizeEmojiName('👍').ok).toBe(true);
        for (const tone of ['\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}']) {
            const r = normalizeEmojiName('👍' + tone);
            expect(r.ok).toBe(false);
            expect(r.reason).toBe('skin_tone');
        }
    });

    it('X2. a skin tone ANYWHERE in a multi-emoji name rejects the whole name', async () => {
        expect(normalizeEmojiName('🚀👍🏽🌙').reason).toBe('skin_tone');
        expect(normalizeEmojiName('👋🏻🚀').reason).toBe('skin_tone');
    });

    it('X3. ANTI-SPOOF: no toned variant can be registered to impersonate the base', async () => {
        // the whole point — 👍🏿 must never become a name that looks like 👍
        expect(normalizeEmojiName('👍\u{1F3FF}').ok).toBe(false);
        expect(normalizeEmojiName('👍').ok).toBe(true);
        // the mini-app can suggest the base form instead of erroring at the user
        expect(stripSkinTones('👍\u{1F3FD}')).toBe('👍');
    });

    // ---- rule 2: VS-16 collapse (invisible-character spoof defense) ----
    it('X4. VS-16 is STRIPPED so ⚡ and ⚡️ are the SAME name (same hash)', async () => {
        const plain = '\u26A1';              // ⚡
        const withVs16 = '\u26A1\uFE0F';     // ⚡️ — renders identically
        const a = normalizeEmojiName(plain);
        const b = normalizeEmojiName(withVs16);
        expect(a.ok && b.ok).toBe(true);
        expect(a.canonical).toBe(b.canonical);
        expect(canonicalNameHash(plain)).toBe(canonicalNameHash(withVs16));
    });

    it('X5. VS-15 (text presentation) is rejected', async () => {
        expect(normalizeEmojiName('\u26A1\uFE0E').reason).toBe('text_presentation');
    });

    // ---- rule 4/5: ZWJ sequences and flags stay distinct, count as ONE ----
    it('X6. a ZWJ family sequence is ONE emoji and distinct from its parts', async () => {
        const family = '👨‍👩‍👧';
        const r = normalizeEmojiName(family);
        expect(r.ok).toBe(true);
        expect(r.emojiCount).toBe(1);
        // distinct from the concatenation of its components
        expect(canonicalNameHash(family)).not.toBe(canonicalNameHash('👨👩👧'));
        expect(normalizeEmojiName('👨👩👧').emojiCount).toBe(3);
    });

    it('X7. a flag (regional-indicator pair) is ONE emoji', async () => {
        const r = normalizeEmojiName('🇯🇵');
        expect(r.ok).toBe(true);
        expect(r.emojiCount).toBe(1);
    });

    // ---- rule 6/7: invisible and non-emoji input rejected ----
    it('X8. zero-width and format characters are rejected (injection defense)', async () => {
        expect(normalizeEmojiName('🚀\u200B🌙').reason).toBe('invisible_char');
        expect(normalizeEmojiName('🚀\uFEFF').reason).toBe('invisible_char');
        expect(normalizeEmojiName('🚀\u2060🌙').reason).toBe('invisible_char');
    });

    it('X9. letters, digits, punctuation and spaces are rejected', async () => {
        for (const bad of ['abc', '🚀a', 'a🚀', '🚀 🌙', '🚀-🌙', '123', '🚀!']) {
            expect(normalizeEmojiName(bad).ok).toBe(false);
        }
    });

    // ---- emoji counts drive pricing tiers ----
    it('X10. emojiCount matches the pricing tiers the registrar will charge', async () => {
        expect(normalizeEmojiName('🦄').emojiCount).toBe(1);          // auction/AdminMint only
        expect(normalizeEmojiName('🌈✨').emojiCount).toBe(2);        // 12 GRAM
        expect(normalizeEmojiName('🔥🐍💎').emojiCount).toBe(3);       // 6 GRAM
        expect(normalizeEmojiName('🎮🎯🎲🎪').emojiCount).toBe(4);     // 4 GRAM
        expect(normalizeEmojiName('⭐🌙☀️🌊🍀').emojiCount).toBe(5);   // 3.3 GRAM (VS-16 stripped)
    });

    it('X11. a 6-emoji string normalizes fine — the LENGTH CAP is enforced on-chain, not here', async () => {
        // normalization says "valid, 6 emoji"; the registrar rejects it at the
        // current cap of 5 (ERR_TOO_MANY_EMOJI). Separation of concerns.
        const r = normalizeEmojiName('⭐🌙☀️🌊🍀🔮');
        expect(r.ok).toBe(true);
        expect(r.emojiCount).toBe(6);
    });

    // ---- canonical hashing is stable ----
    it('X12. canonical hashing is deterministic and order-sensitive', async () => {
        expect(canonicalNameHash('🌈✨')).toBe(canonicalNameHash('🌈✨'));
        expect(canonicalNameHash('🌈✨')).not.toBe(canonicalNameHash('✨🌈'));
    });

    it('X13. rejected input throws rather than silently hashing something wrong', async () => {
        expect(() => canonicalNameHash('👍🏽')).toThrow();
        expect(() => canonicalNameHash('abc')).toThrow();
    });

    // ================= two-tier confusables ==================================
    it('C1. BLOCKED tier: only the designated form is registrable; variants rejected', async () => {
        expect(normalizeEmojiName('🕐').ok).toBe(true);          // the keeper
        const r = normalizeEmojiName('🕔');                       // a variant
        expect(r.ok).toBe(false);
        expect(r.reason).toBe('confusable_variant');
        expect(r.suggestion).toBe('🕐');                          // front end offers this
    });

    it('C1b. NOT first-come: an obscure variant can never deny the popular form', async () => {
        // 😕 is the keeper; 🙁 ☹ 😟 are permanently unavailable to everyone
        expect(normalizeEmojiName('😕').ok).toBe(true);
        for (const v of ['🙁', '☹', '😟']) {
            const x = normalizeEmojiName(v);
            expect(x.ok).toBe(false);
            expect(x.suggestion).toBe('😕');
        }
    });

    it('C2. BLOCKED tier stays TINY — only mechanical, meaning-free classes', async () => {
        const total = BLOCKED_CONFUSABLE_GROUPS.reduce((n, g) => n + g.length - 1, 0);  // members, not survivors
        // The bound exists to stop the tier creeping by taste — every entry
        // costs real namespace. It has moved twice, both times with evidence:
        // R8-3 (the pair dns.ton.org names by hand) and R8-4 (a 16px, 4-vendor
        // render measurement applied under one uniform rule — block under
        // d=0.10, or under d=0.145 for a top-100 emoji where the difference is
        // not hue, or for pure size duplicates).
        //
        // 63 blocked out of a ~2000-member namespace is ~3%. Any FURTHER
        // increase needs measurement of the same kind, not an opinion.
        expect(total).toBeLessThan(70);      // 63 after R8-4
    });

    it('C3. WARN tier is fully REGISTRABLE — 😁 and 😆 are different names', async () => {
        // R8-4 blocked 😀 😃 😄 (survivor 😆), so the still-warned pair is 😁/😆.
        expect(areConfusable('😁', '😆')).toBe(false);
        expect(skeletonOf('😁')).not.toBe(skeletonOf('😆'));
        expect(areConfusable('⭐', '🌟')).toBe(false);
        expect(areConfusable('✅', '☑')).toBe(false);
        // promoted after the render audit: these ARE now blocked
        // blocked variants are not valid names at all, so confusability is moot
        expect(normalizeEmojiName('🙁').ok).toBe(false);
        expect(normalizeEmojiName('😲').ok).toBe(false);
    });

    it('C4. lookalikeWarnings drives the front-end badge', async () => {
        // R8-4 blocked 😀 😃 😄 (survivor 😆), so the WARN fixture moved to the
        // pair that is still registrable-but-similar.
        const w = lookalikeWarnings('😁');
        expect(w.length).toBe(1);
        expect(w[0].lookalikes).toContain('😆');
        expect(spoofRisk('😁')).toBe('medium');
    });

    it('C5. near-identical FLAGS warn at HIGH severity but remain registrable', async () => {
        expect(areConfusable('🇹🇩', '🇷🇴')).toBe(false);   // both sellable
        expect(spoofRisk('🇹🇩')).toBe('high');
        expect(lookalikeWarnings('🇷🇴')[0].lookalikes).toContain('🇹🇩');
    });

    it('C6. a name with no look-alikes reports no risk', async () => {
        expect(spoofRisk('🦄')).toBe('none');
        expect(lookalikeWarnings('🦄')).toEqual([]);
    });

    it('C7. warnings report POSITION so the UI can highlight the exact emoji', async () => {
        const w = lookalikeWarnings('🦄😁🔥');
        expect(w.length).toBe(1);
        expect(w[0].index).toBe(1);
        expect(w[0].emoji).toBe('😁');
    });

    it('C8. multi-emoji names escalate to the highest severity present', async () => {
        expect(spoofRisk('😁🇹🇩')).toBe('high');
    });

});
