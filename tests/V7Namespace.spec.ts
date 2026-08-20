// V7Namespace.spec.ts — the §5.1 namespace-integrity findings.
//
// These three are the ones that MUST be closed before LockNormalizationPolicy()
// and before the first mainnet mint: names are content-hashed, so every rule
// here is unfixable afterwards without orphaning names.
//
// V7-2  non-RGI ZWJ sequences render identically to their parts -> invisible impostors
// V7-3  the keycap branch never checked the base -> Latin letters in an emoji namespace
// V7-4  Extended_Pictographic covers RESERVED codepoints -> tofu homographs, ICU-dependent
//
// None of these can be caught by the on-chain byte scan, so the whole defence is
// this module. Every assertion states the CORRECT behaviour.

import { describe, it, expect } from 'vitest';
import { normalizeEmojiName, canonicalNameHash, BLOCKED_GROUPS, emojiTableFingerprint, policyHash }
    from '../wrappers/normalization';
import EMOJI_TABLE from 'unicode-emoji-json';

const ZWJ = '‍';
const ok = (s: string) => normalizeEmojiName(s).ok;
const count = (s: string) => normalizeEmojiName(s).emojiCount;

describe('V7-2  non-RGI ZWJ sequences are invisible impostors', () => {
    it('a ZWJ inserted between two emoji is rejected, not silently accepted as one unit', () => {
        // Renders EXACTLY like 🚀🚀🌈 in every client — fonts only ligate RGI
        // sequences — but hashed differently and priced as a different tier.
        expect(ok('\u{1F680}\u{1F680}\u{1F308}')).toBe(true);            // the real name
        expect(ok('\u{1F680}' + ZWJ + '\u{1F680}\u{1F308}')).toBe(false); // the impostor
        expect(ok('\u{1F680}\u{1F680}' + ZWJ + '\u{1F308}')).toBe(false);
        expect(ok('\u{1F525}' + ZWJ + '\u{1F40D}')).toBe(false);
    });

    it('no ZWJ insertion mask can shadow a real 7-emoji name', () => {
        const base = ['\u{1F680}', '\u{1F308}', '\u{1F525}', '\u{1F40D}',
                      '\u{1F48E}', '\u{1F31F}', '\u{1F947}'];
        const real = base.join('');
        expect(ok(real)).toBe(true);
        expect(count(real)).toBe(7);

        let impostors = 0;
        for (let mask = 1; mask < 64; mask++) {          // mask 0 is the real name
            let s = base[0];
            for (let i = 0; i < 6; i++) s += ((mask >> i) & 1 ? ZWJ : '') + base[i + 1];
            if (normalizeEmojiName(s).ok) impostors++;
        }
        // V6 accepted all 63. Every one rendered identically to `real`.
        expect(impostors).toBe(0);
    });

    it('genuine RGI ZWJ sequences still register, and still count as one emoji', () => {
        for (const [label, seq] of [
            ['family',            '\u{1F468}' + ZWJ + '\u{1F469}' + ZWJ + '\u{1F467}'],
            ['woman technologist', '\u{1F469}' + ZWJ + '\u{1F4BB}'],
            ['rainbow flag',      '\u{1F3F3}' + ZWJ + '\u{1F308}'],
            ['pirate flag',       '\u{1F3F4}' + ZWJ + '☠'],
            ['heart on fire',     '❤' + ZWJ + '\u{1F525}'],
            ['polar bear',        '\u{1F43B}' + ZWJ + '❄'],
        ] as [string, string][]) {
            const r = normalizeEmojiName(seq + '\u{1F680}');
            expect(r.ok, label).toBe(true);
            expect(r.emojiCount, label).toBe(2);   // the sequence is ONE emoji
        }
    });
});

describe('V7-3  the namespace is emoji-only', () => {
    it('a combining keycap does not turn an arbitrary character into an emoji', () => {
        for (const base of ['A', 'Z', 'a', '$', '.', ' ', '\u{1F680}']) {
            expect(ok(base + '\u{20E3}' + 'B\u{20E3}'), `base ${JSON.stringify(base)}`).toBe(false);
        }
    });

    it('brand squatting via keycapped letters is refused', () => {
        const brand = [...'ADIDAS'].map((c) => c + '\u{20E3}').join('');
        expect(ok(brand)).toBe(false);
        expect(() => canonicalNameHash(brand)).toThrow();
    });

    it('real digit keycaps still register', () => {
        expect(ok('1\u{20E3}2\u{20E3}')).toBe(true);
        expect(count('1\u{20E3}2\u{20E3}')).toBe(2);
        expect(ok('#\u{20E3}*\u{20E3}')).toBe(true);
    });
});

describe('V7-4  only assigned, RGI codepoints are registrable', () => {
    it('no unassigned Extended_Pictographic codepoint is accepted', () => {
        const unassigned: number[] = [];
        for (let cp = 0x1f000; cp <= 0x1fbff; cp++) {
            const ch = String.fromCodePoint(cp);
            if (/\p{Extended_Pictographic}/u.test(ch) && !/\p{Assigned}/u.test(ch)) unassigned.push(cp);
        }
        expect(unassigned.length).toBeGreaterThan(100);   // there really are hundreds

        const leaked = unassigned.filter((cp) =>
            normalizeEmojiName(String.fromCodePoint(cp) + '\u{1F680}').ok);
        // Every one of these renders as the same tofu box, so any pair is a
        // perfect homograph of any other pair.
        expect(leaked).toEqual([]);
    });

    it('every designated confusable survivor still registers', () => {
        for (const g of BLOCKED_GROUPS) {
            const r = normalizeEmojiName(g.keep + '\u{1F680}');
            expect(r.ok, `survivor ${g.keep}`).toBe(true);
            expect(r.emojiCount, `survivor ${g.keep}`).toBe(2);
        }
    });

    it('every blocked confusable variant is still rejected off-chain', () => {
        for (const g of BLOCKED_GROUPS) {
            for (const v of g.block) {
                expect(normalizeEmojiName(v + '\u{1F680}').ok, `blocked ${v}`).toBe(false);
            }
        }
    });

    it('ordinary names, flags and tag sequences are untouched', () => {
        for (const n of ['\u{1F680}\u{1F308}', '\u{1F1EF}\u{1F1F5}\u{1F1EE}\u{1F1F9}',
                         '\u{1F525}\u{1F40D}\u{1F48E}',
                         '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}\u{1F680}']) {
            expect(ok(n), n).toBe(true);
        }
    });

    it('the accepted codepoint set is pinned, so an ICU upgrade cannot move it silently', () => {
        const fp = emojiTableFingerprint();
        console.log(`      V7-4 accepted single codepoints: ${fp.count}  sha256=${fp.sha256.slice(0, 16)}…`);
        // RGI is supplied by the runtime's Unicode tables. §5.1 is meant to be
        // FROZEN and names are content-hashed, so a shift here after the first
        // mainnet mint orphans names. Pin the number; a change is a
        // release-blocking event, not a dependency bump.
        expect(fp.count).toBe(1400);
        // V7-21b: the SEQUENCE half — ZWJ sequences, flag pairs, keycaps, tag
        // sequences. The first version of this pin enumerated single codepoints
        // only, so a rule change that dropped every ZWJ sequence left it
        // byte-identical. Now it moves.
        expect(fp.sequences).toBe(742);
        // V7-23: the count alone is not a pin — an ICU bump that adds two emoji
        // and drops two leaves it at 1400. Assert the set itself.
        // Produced on node v22.x / ICU 78.2 / Unicode 17.0.
        expect(fp.sha256).toBe('321e932763d55153e2756423bb4f63433d630d673f81f01d8f87d6755a28c84d');
    });
});

describe('V7-21  policyHash() commits to the rules that decide which names exist', () => {
    it('covers the segmentation rule and the emoji table, not just the confusable tables', () => {
        const payloadCoversRules = policyHash();
        expect(typeof payloadCoversRules).toBe('bigint');
        // The V6 payload was {version, blocked, warn}. It was byte-identical
        // before and after the V7 rewrite that changed which names are valid,
        // so a signer reverted to the old segmentation still verified against a
        // LOCKED on-chain hash. Pin the current value: any change to a normative
        // rule must move it, and must be a deliberate, reviewed event.
        expect(policyHash().toString(16))
            // RE-BASELINED for V7-21c, deliberately. policyHash() now
            // fingerprints wrappers/emoji-table.json — committed repo data —
            // instead of enumerating the host's ICU tables at call time. The old
            // value was a function of the ENVIRONMENT; this one is a function of
            // this repository. If this line ever fails again, something changed
            // the frozen namespace and that is release-blocking, not a rebase.
            //
            // RE-BASELINED AGAIN for R14-8, deliberately. The payload gained a
            // BEHAVIOURAL WITNESS — a digest over the normalizer's ANSWERS on a
            // fixed vector set — because everything it committed to before was an
            // INPUT to the normalizer rather than its output. Measured: reverting
            // `canonical = restorePresentation(input.replace(VS16, ''))` to the
            // pre-V7-25 strip-only form rewrites the canonical bytes, and so the
            // NAME HASH, of 206 emoji (❤ 2764-fe0f -> 2764) and left this payload
            // BYTE-IDENTICAL at 6240cae9…, because the accepted SET never moves.
            // That is the same defect this test was written to catch, one layer
            // down. specVersion 8 -> 9.
            //   was, V7-21c: 45381edfaf5066c71d80bca440939eedee8d363583989976a30de4e06051cadd
            //   was, R25 (dead tier + short length vectors): fb9bc93607607fe169c55b2d7147505a49297cec1bb1c75b7e0ee1d33f252de8
            .toBe('402b2df3ab54a028a53fa8312b668485b8bfaa6d0a1bfc3928680e911b77dd78');
    });

    it('moves when a normative rule changes, and the emoji table is part of it', () => {
        const fp = emojiTableFingerprint();
        // the fingerprint is inside the payload, so a namespace shift moves the
        // policy hash — which is the property the on-chain lock needs
        expect(policyHash().toString(16)).not.toBe(fp.sha256);
        expect(fp.count).toBeGreaterThan(1000);
    });
});

describe('V7-25  VS-16 canonicalisation pins a name to its own appearance', () => {
    it('every spelling of a name collapses to ONE canonical form', () => {
        // this is the property that stops ⚡ and ⚡️ being two names; the V7-25
        // change is about WHICH form, not whether there is one
        expect(canonicalNameHash('❤🚀')).toBe(canonicalNameHash('❤️🚀'));
        expect(canonicalNameHash('✔🌙')).toBe(canonicalNameHash('✔️🌙'));
        expect(normalizeEmojiName('1⃣2⃣').canonical).toBe(normalizeEmojiName('1️⃣2️⃣').canonical);
    });

    it('the canonical form CARRIES the selector, so the name pins its rendering', () => {
        // before V7-25 these stored bare bases and let the viewer's font decide
        // between the emoji and the monochrome text presentation
        for (const n of ['❤🚀', '✔🚀', '🏳‍🌈🚀', '1⃣🚀']) {
            expect(normalizeEmojiName(n).canonical, n).toContain('\u{FE0F}');
        }
        // emoji that are already Emoji_Presentation must NOT gain a selector
        for (const n of ['🚀🌙', '👨‍👩‍👧🚀', '🇮🇹🚀']) {
            expect(normalizeEmojiName(n).canonical, n).not.toContain('\u{FE0F}');
        }
    });

    it('is idempotent — canonicalising a canonical name is a no-op', () => {
        for (const n of ['❤🚀', '1⃣2⃣', '🏳‍🌈🚀', '🚀🌙', '👩‍💻🔥']) {
            const once = normalizeEmojiName(n).canonical;
            expect(normalizeEmojiName(once).canonical, n).toBe(once);
        }
    });

    it('confusable blocking survives the change', () => {
        // BLOCKED_GROUPS is written in bare form; clusters now carry VS-16. If
        // the lookup were not selector-insensitive, ♥ ☹ and every other
        // text-presentation variant would silently stop being blocked.
        for (const g of BLOCKED_GROUPS) {
            for (const v of g.block) expect(normalizeEmojiName(v + '🚀').ok, `blocked ${v}`).toBe(false);
            expect(normalizeEmojiName(g.keep + '🚀').ok, `survivor ${g.keep}`).toBe(true);
        }
    });

    it('the byte budget still holds at the worst realistic name', () => {
        const B = (s: string) => Buffer.from(s, 'utf-8').length;
        for (const n of ['❤'.repeat(7), '1⃣'.repeat(7), '👨‍👩‍👧‍👦'.repeat(4), '🏳‍🌈'.repeat(4)]) {
            const r = normalizeEmojiName(n);
            expect(r.ok, n).toBe(true);
            expect(B(r.canonical), n).toBeLessThanOrEqual(111);   // MAX_NAME_BYTES
        }
    });

    it('the rule change MOVED the policy hash — which is the point of the pin', () => {
        // the pre-V7-25 payload hashed to 7d84bbc2…; a rule that changes which
        // bytes a name is made of MUST move the on-chain commitment
        expect(policyHash().toString(16)).not.toBe('7d84bbc2bcab42e0afea44aacc0d7b7a8739b93bf8aa40d48e400a269696873a');
    });
});

describe('V7-21b  the fingerprint sees the SEQUENCE half of the rule', () => {
    it('covers ZWJ sequences, flag pairs and keycaps, not just single codepoints', () => {
        const fp = emojiTableFingerprint();
        expect(fp.count).toBe(1400);        // single codepoints
        expect(fp.sequences).toBeGreaterThan(700);
        // the four kinds must all be in there
        expect(normalizeEmojiName('👨‍👩‍👧🚀').ok).toBe(true);   // ZWJ
        expect(normalizeEmojiName('🇮🇹🚀').ok).toBe(true);       // flag pair
        expect(normalizeEmojiName('1⃣🚀').ok).toBe(true);        // keycap
    });
});

describe('V7-27  the moon block is partitioned on mirror pairs', () => {
    it('keeps one moon per lit-area level', () => {
        for (const m of ['🌑', '🌒', '🌓', '🌔', '🌕']) {
            expect(normalizeEmojiName(m + '🚀').ok, m).toBe(true);
        }
    });

    it('blocks the mirrored waning half — and only that', () => {
        for (const m of ['🌖', '🌗', '🌘']) {
            expect(normalizeEmojiName(m + '🚀').ok, m).toBe(false);
        }
    });

    it('no surviving moon is the mirror of another surviving moon', () => {
        // the old partition kept BOTH crescents (🌒 and 🌘), which are pure
        // reflections — the exact collision the block existed to prevent
        const survivors = ['🌑', '🌒', '🌓', '🌔', '🌕'];
        const mirrors: Record<string, string> = { '🌒': '🌘', '🌓': '🌗', '🌔': '🌖' };
        for (const s of survivors) {
            const m = mirrors[s];
            if (m) expect(survivors.includes(m), `${s} and its mirror ${m}`).toBe(false);
        }
    });

    it('the blocked tier is exactly what we say it is', () => {
        // V7-27 left this at 37 across 9 groups. R8-3 added ONE group — the
        // kissing faces 😗 😙 😚, survivor 😘 — because dns.ton.org names that
        // pair by hand as the reason emoji domains do not exist, and an argument
        // that our zone polices its own names is worth nothing if their published
        // example is not already refused. Both numbers move together or the
        // change was not deliberate.
        expect(BLOCKED_GROUPS.flatMap((g) => g.block).length).toBe(63);   // 40 + R8-4's 23
        expect(BLOCKED_GROUPS.length).toBe(23);                          // 9 -> 10 (V7-27) -> 11 (R8-3) -> 23 (R8-4)
    });
});

// ---------------------------------------------------------------------------
// V7-32 — the signer's module now enforces the bounds the chain enforces.
//
// normalizeEmojiName() had no length bound of any kind while the registrar has
// two immutable ones, so the "single source of truth" could attest names the
// chain refuses with 451 — after the buyer had already paid for a commit. The
// binding case is created by V7-25 itself: canonicalising TO the VS-16 form adds
// 3 bytes per non-Emoji_Presentation codepoint, which pushes eight ordinary
// emoji over the budget at the 7-emoji tier.
//
// The old regression test asserted a 4-name hand-picked sample and capped two of
// them at 4 emoji rather than the tier maximum. That is why it passed. This one
// is exhaustive over the accepted set.
// ---------------------------------------------------------------------------
describe('V7-32  the byte budget is enforced where the signer can see it', () => {
    const MAX_NAME_BYTES = 111;
    const MAX_EMOJI_COUNT = 7;
    const B = (s: string) => Buffer.byteLength(s, 'utf8');

    it('the eight emoji that bust the budget at tier 7 are refused, with a reason', () => {
        const busts = ['\u{1F441}\u{FE0F}\u{200D}\u{1F5E8}\u{FE0F}',      // 👁️‍🗨️
                       '\u{1F575}\u{FE0F}\u{200D}\u{2642}\u{FE0F}',       // 🕵️‍♂️
                       '\u{1F575}\u{FE0F}\u{200D}\u{2640}\u{FE0F}',       // 🕵️‍♀️
                       '\u{1F3CC}\u{FE0F}\u{200D}\u{2642}\u{FE0F}',       // 🏌️‍♂️
                       '\u{1F3CC}\u{FE0F}\u{200D}\u{2640}\u{FE0F}',       // 🏌️‍♀️
                       '\u{1F3CB}\u{FE0F}\u{200D}\u{2642}\u{FE0F}',       // 🏋️‍♂️
                       '\u{1F3CB}\u{FE0F}\u{200D}\u{2640}\u{FE0F}',       // 🏋️‍♀️
                       '\u{1F3F3}\u{FE0F}\u{200D}\u{26A7}\u{FE0F}'];      // 🏳️‍⚧️
        for (const e of busts) {
            const one = normalizeEmojiName(e);
            expect(one.ok, e).toBe(true);                    // fine on its own
            expect(one.emojiCount).toBe(1);
            const seven = normalizeEmojiName(e.repeat(7));
            expect(B(one.canonical) * 7, e).toBeGreaterThan(MAX_NAME_BYTES);
            expect(seven.ok, e).toBe(false);                 // was ok:true, 119 bytes
            expect(seven.reason, e).toBe('too_long');
        }
    });

    it('EXHAUSTIVE: for every accepted emoji, the tier-7 name is either inside the budget or refused', () => {
        // the bound is proven, not sampled
        let checked = 0;
        let refused = 0;
        const candidates: string[] = [];
        for (let cp = 0; cp <= 0x10ffff; cp++) {
            if (cp >= 0xd800 && cp <= 0xdfff) continue;
            candidates.push(String.fromCodePoint(cp));
        }
        for (let a = 0x1f1e6; a <= 0x1f1ff; a++)
            for (let b = 0x1f1e6; b <= 0x1f1ff; b++) candidates.push(String.fromCodePoint(a, b));
        for (const base of [...'0123456789#*']) candidates.push(base + '\u{20E3}', base + '\u{FE0F}\u{20E3}');
        for (const raw of Object.keys(EMOJI_TABLE as Record<string, unknown>)) candidates.push(raw);

        for (const cand of candidates) {
            const r = normalizeEmojiName(cand);
            if (!r.ok || r.emojiCount !== 1) continue;
            checked++;
            const seven = normalizeEmojiName(r.canonical.repeat(MAX_EMOJI_COUNT));
            if (B(r.canonical) * MAX_EMOJI_COUNT <= MAX_NAME_BYTES) {
                expect(seven.ok, r.canonical).toBe(true);
                expect(B(seven.canonical)).toBeLessThanOrEqual(MAX_NAME_BYTES);
            } else {
                expect(seven.ok, r.canonical).toBe(false);
                refused++;
            }
        }
        expect(checked).toBeGreaterThan(3000);
        expect(refused).toBeGreaterThan(0);   // the rule actually bites
    });

    it('a name over the emoji cap is refused with its own reason, not silently priced', () => {
        const eight = '\u{1F680}\u{1F319}\u{1F525}\u{1F40D}\u{1F48E}\u{1F31F}\u{1F947}\u{1F308}';
        const r = normalizeEmojiName(eight);
        expect(r.ok).toBe(false);
        expect(r.reason).toBe('too_many_emoji');
        expect(normalizeEmojiName(eight.slice(0, -2)).ok).toBe(true);   // 7 is fine
    });
});
