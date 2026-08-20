// V7AntiSpoof.spec.ts — the anti-phishing layer.
//
// This layer is ADVISORY by design: it never blocks a registration and never
// feeds policyHash(), so it can evolve after mainnet. These tests pin its
// behaviour and, just as importantly, pin the boundary — that nothing here
// leaks into the frozen §5.1 spec.

import { describe, it, expect } from 'vitest';
import {
    confusableSkeleton, areSpoofable, neighbourCount, confusableNeighbours,
    assessSpoofRisk, findImpersonations, sendTimeWarning, antiSpoofMetrics,
    confusableFamilies, ANTISPOOF_VERSION, renderSkeleton, explainRelationship,
} from '../wrappers/antispoof';
import { policyHash, normalizeEmojiName } from '../wrappers/normalization';

describe('separation of concerns — the advisory layer must stay out of the frozen spec', () => {
    it('policyHash() is unchanged by the anti-spoof layer existing', () => {
        // §5.1 is frozen one-way on chain. If the risk layer ever fed into it,
        // improving a warning would become impossible after LockNormalizationPolicy().
        expect(policyHash().toString(16))
            // RE-BASELINED for V7-21c, deliberately. policyHash() now
            // fingerprints wrappers/emoji-table.json — committed repo data —
            // instead of enumerating the host's ICU tables at call time. The old
            // value was a function of the ENVIRONMENT; this one is a function of
            // this repository. If this line ever fails again, something changed
            // the frozen namespace and that is release-blocking, not a rebase.
            //
            // RE-BASELINED AGAIN for R14-8, deliberately and for the same class of
            // reason. The payload gained a BEHAVIOURAL WITNESS — a digest over the
            // normalizer's answers on a fixed vector set — because the previous
            // payload committed only to the normalizer's INPUTS. Measured:
            // reverting `canonical = restorePresentation(input.replace(VS16, ''))`
            // to the pre-V7-25 strip-only form rewrites the canonical bytes, and
            // therefore the NAME HASH, of 206 emoji (❤ 2764-fe0f -> 2764) while
            // leaving the old payload BYTE-IDENTICAL at 6240cae9…, because the
            // accepted SET never moves. specVersion 8 -> 9.
            //   was, V7-21c: 45381edfaf5066c71d80bca440939eedee8d363583989976a30de4e06051cadd
            //   was, R25 (dead tier + short length vectors): fb9bc93607607fe169c55b2d7147505a49297cec1bb1c75b7e0ee1d33f252de8
            .toBe('402b2df3ab54a028a53fa8312b668485b8bfaa6d0a1bfc3928680e911b77dd78');
    });

    it('a high-risk name is still perfectly registrable', () => {
        // R8-4 MOVED THE CEILING. Pruning the six size-duplicate squares and the
        // grin/neutral face clusters shrank the biggest impersonation
        // neighbourhoods, and nothing in the namespace now reaches the `high`
        // band at all — the worst case is ⬆️⬇️ at 69/`elevated`, down from
        // `high`. That is the anti-spoof metric registering a real improvement
        // in the namespace, so this test tracks the TOP band rather than a
        // literal 'high' that no longer exists.
        const top = assessSpoofRisk('⬆️⬇️');
        expect(top.band).toBe('elevated');
        expect(normalizeEmojiName('⬆️⬇️').ok).toBe(true);   // risk is reported, not enforced
        // and the colour families, which R8-4 deliberately left alone because
        // hue is never a blocking reason, sit just below it
        expect(assessSpoofRisk('🔴🔵').band).toBe('elevated');
    });
});

describe('skeleton — the collision key', () => {
    it('collapses an attribute family to one representative', () => {
        expect(confusableSkeleton('🔴🔵')).toBe(confusableSkeleton('🟠🟣'));
        expect(confusableSkeleton('🟥🟦')).toBe(confusableSkeleton('🟩🟨'));
        expect(confusableSkeleton('❤️💙')).toBe(confusableSkeleton('💚💜'));
    });

    it('does not collapse unrelated objects', () => {
        expect(areSpoofable('🚀🌙', '🔴🔵')).toBe(false);
        expect(areSpoofable('🔥🐍💎', '🚀🌙🌈')).toBe(false);
    });

    it('is stable under VS-16, which canonicalisation strips', () => {
        expect(confusableSkeleton('⬆️⬇️')).toBe(confusableSkeleton('⬆⬇'));
    });
});

describe('impersonation surface — the number to show a buyer', () => {
    it('an unrelated-object name has none', () => {
        expect(neighbourCount('🚀🌙')).toBe(0);
        expect(neighbourCount('🔥🐍💎')).toBe(0);
        expect(assessSpoofRisk('🚀🌙').band).toBe('clean');
    });

    it('colour and direction families have large ones', () => {
        expect(neighbourCount('🔴🔵')).toBeGreaterThan(50);
        expect(neighbourCount('❤️💙')).toBeGreaterThan(50);
        expect(neighbourCount('⬆️⬇️')).toBeGreaterThan(50);
        expect(neighbourCount('🟥🟦')).toBeGreaterThan(70);   // 80 after R8-4 pruned the size duplicates
    });

    it('enumerated neighbours are real, registrable, and distinct from the name', () => {
        const n = confusableNeighbours('🔴🔵', 40);
        expect(n.length).toBeGreaterThan(10);
        for (const v of n) {
            expect(v).not.toBe('🔴🔵');
            expect(normalizeEmojiName(v).ok, v).toBe(true);
            expect(areSpoofable(v, '🔴🔵'), v).toBe(true);
        }
    });

    it('risk scales monotonically with the neighbourhood', () => {
        const clean = assessSpoofRisk('🚀🌙');
        const low = assessSpoofRisk('📗📘');
        const high = assessSpoofRisk('⬆️⬇️');
        expect(clean.score).toBeLessThan(low.score);
        expect(low.score).toBeLessThan(high.score);
        expect(clean.band).toBe('clean');
        expect(high.band).toBe('elevated');   // R8-4 dropped the ceiling a band
    });

    it('explains itself in language a wallet can show verbatim', () => {
        const r = assessSpoofRisk('❤️💙').reasons;
        expect(r.length).toBeGreaterThan(1);
        expect(r[0]).toMatch(/could be mistaken/);
        expect(r.some((x) => /family/.test(x))).toBe(true);
    });
});

describe('registry-aware detection — the cheapest real protection', () => {
    const registry = ['🔴🔵', '🚀🌙', '🔥🐍💎', '⬆️⬇️'];

    it('flags a new name that collides with something already registered', () => {
        const hits = findImpersonations('🟠🟣', registry);
        expect(hits.length).toBe(1);
        expect(hits[0].registered).toBe('🔴🔵');
    });

    it('does not flag a name that merely shares a character', () => {
        expect(findImpersonations('🚀🌈', registry)).toEqual([]);
    });

    it('never flags a name against itself', () => {
        expect(findImpersonations('🔴🔵', registry)).toEqual([]);
    });
});

describe('send-time gate — the moment that actually protects funds', () => {
    const registry = ['🔴🔵', '🚀🌙'];

    it('warns when the name impersonates a registered one', () => {
        // R26-N5. WAS `block`. 🟠🟣 vs 🔴🔵 differ ONLY BY COLOUR, and a user can
        // see that. This module's own doc says "a binary safe/unsafe flag trains
        // users to ignore it", and with an ordinary 20-name registry the old rule
        // blocked 6 of 20 sends — including ❤ vs 💙 and ⬆ vs ⬇. `block` is now
        // reserved for the cases a user genuinely cannot tell apart (skeleton
        // collision, or the mirror / ornament / glyph axes); pure colour and
        // direction differences are `warn`. Measured over the complete 1,467-pair
        // single-unit collision population: block 1186 -> 979, warn 156 -> 413,
        // zero regressions, and all 15 shape/exact cases still block.
        const w = sendTimeWarning('🟠🟣', { registeredNames: registry });
        expect(w?.level).toBe('warn');
        expect(w?.message).toContain('🔴🔵');
    });

    it('R26-N4: a declared high-risk FLAG pair now reaches the send-time gate', () => {
        // The gate keyed on CHAR_TO_FAMILY, in which regional indicators appear
        // nowhere — so assessSpoofRisk('🇹🇩') returned band `clean`, 0 neighbours,
        // and sendTimeWarning returned null, while normalization.ts separately
        // declares 🇹🇩/🇷🇴 `high` under the comment "Flags are the highest
        // real-world risk". 57 of the 175 declared pairs were invisible to the
        // gate, including all ten it ranks `high`. Every one of the ten was a flag.
        const w = sendTimeWarning('🇷🇴', { registeredNames: ['🇹🇩'] });
        expect(w).not.toBeNull();
        expect(['warn', 'block']).toContain(w!.level);
        expect(w!.message).toContain('🇹🇩');
    });

    it('stays quiet for a clean name', () => {
        expect(sendTimeWarning('🚀🌙', { registeredNames: registry })).toBeNull();
    });

    it('warns on a recently-registered name in a dense neighbourhood', () => {
        const w = sendTimeWarning('❤️💙', { firstSeenDaysAgo: 3 });
        expect(w?.level).toBe('warn');
    });

    it('downgrades to a notice once the name is established', () => {
        const w = sendTimeWarning('❤️💙', { firstSeenDaysAgo: 400 });
        expect(w?.level).toBe('notice');
    });

    it('a verified name short-circuits everything', () => {
        expect(sendTimeWarning('🟠🟣', { registeredNames: registry, verified: true })).toBeNull();
    });
});

describe('metrics are computed, not asserted by hand', () => {
    it('reports the namespace and its confusable share', () => {
        const m = antiSpoofMetrics();
        expect(m.namespaceSize).toBeGreaterThan(1800);
        expect(m.familyCount).toBeGreaterThan(20);
        expect(m.charsInAFamily).toBeGreaterThan(50);
        expect(m.cleanCharacters).toBe(m.namespaceSize - m.charsInAFamily);
        // V7 canonicalisation admits exactly one encoding per rendered name
        for (const k of [2, 3, 4, 5, 6, 7]) expect(m.homographMultiplicity[k]).toBe(1);
    });

    it('every derived family has at least two members and a named axis', () => {
        // R21-I6 TRIP-COUNT GUARD. `confusableFamilies()` is DERIVED AT RUNTIME from
        // the frozen table, so "every family" is a claim about a list this test does
        // not control. If the derivation ever returns [] — a renamed axis, a table
        // reshuffle, an early `return` — the loop below runs zero times and this test
        // passes having checked nothing, while its name still promises coverage.
        // That is the vacuous-fuzz shape R21-I5 found in R7Invariants, in miniature.
        const families = confusableFamilies();
        expect(families.length, 'confusableFamilies() derived NOTHING — this test would '
            + 'otherwise pass vacuously').toBeGreaterThanOrEqual(20);
        let checked = 0;
        for (const f of families) {
            expect(f.members.length, f.key).toBeGreaterThanOrEqual(2);
            expect(f.axes.length, f.key).toBeGreaterThan(0);
            checked++;
        }
        expect(checked, 'the loop did not visit every derived family').toBe(families.length);
    });

    it('is versioned so the classification can evolve after mainnet', () => {
        expect(ANTISPOOF_VERSION).toBeGreaterThanOrEqual(1);
    });
});

describe('invisible characters — exhaustive, because one is enough', () => {
    const CARRIER = '\u{1F680}';
    const accepts = (ch: string) => {
        for (const s of [ch + CARRIER + CARRIER, CARRIER + ch + CARRIER, CARRIER + CARRIER + ch]) {
            const r = normalizeEmojiName(s);
            if (r.ok) return { ok: true, stored: r.canonical.includes(ch) };
        }
        return { ok: false, stored: false };
    };

    /** Sweep every codepoint in a range and return those STORED in a name. */
    const storedIn = (from: number, to: number, pred: (ch: string, cp: number) => boolean) => {
        const leaks: string[] = [];
        for (let cp = from; cp <= to; cp++) {
            if (cp >= 0xd800 && cp <= 0xdfff) continue;
            const ch = String.fromCodePoint(cp);
            if (!pred(ch, cp)) continue;
            if (accepts(ch).stored) leaks.push('U+' + cp.toString(16).toUpperCase());
        }
        return leaks;
    };

    it('no format, control, separator or enclosing-mark character reaches storage', () => {
        expect(storedIn(0, 0x10ffff, (ch) => /\p{Cf}|\p{Cc}|\p{Z}|\p{Me}/u.test(ch))).toEqual([]);
    });

    it('no default-ignorable character reaches storage', () => {
        expect(storedIn(0, 0x10ffff, (ch) => /\p{Default_Ignorable_Code_Point}/u.test(ch))).toEqual([]);
    });

    it('no variation selector or tag character reaches storage', () => {
        expect(storedIn(0xfe00, 0xfe0f, () => true)).toEqual([]);
        expect(storedIn(0xe0000, 0xe01ef, () => true)).toEqual([]);
    });

    it('VS-16 is the only invisible character ACCEPTED, and it is stripped, not stored', () => {
        // Stripping beats banning here: RGI requires VS-16 on text-presentation
        // emoji (❤ and ✔ are both designated confusable survivors), and every
        // emoji keyboard emits it. Banning would reject the form users type
        // while the bare form stayed valid. Stripping maps both spellings to ONE
        // stored name — the same multiplicity-1 guarantee, without the cliff.
        const withVS = accepts('\u{FE0F}');
        expect(withVS.ok).toBe(true);
        expect(withVS.stored).toBe(false);
        expect(normalizeEmojiName('❤️🚀').canonical).toBe(normalizeEmojiName('❤🚀').canonical);
    });

    it('ZWJ is rejected everywhere except inside a genuine RGI sequence', () => {
        const Z = '\u{200D}';
        for (const bad of [`${CARRIER}${Z}${CARRIER}`, `${Z}${CARRIER}${CARRIER}`,
                           `${CARRIER}${CARRIER}${Z}`, `${CARRIER}${Z}${Z}${CARRIER}`]) {
            expect(normalizeEmojiName(bad).ok, JSON.stringify(bad)).toBe(false);
        }
        // inside RGI it produces a genuinely different single glyph, not an
        // invisible difference — 👨‍👩‍👧 is one family, not three people
        const fam = normalizeEmojiName('\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}' + CARRIER);
        expect(fam.ok).toBe(true);
        expect(fam.emojiCount).toBe(2);
    });

    it('unassigned codepoints (which render as identical tofu) reach storage nowhere', () => {
        const leaks: string[] = [];
        for (let cp = 0x1000; cp <= 0x3ffff; cp += 7) {          // sampled sweep
            const ch = String.fromCodePoint(cp);
            if (/\p{Assigned}/u.test(ch)) continue;
            if (accepts(ch).stored) leaks.push('U+' + cp.toString(16));
        }
        expect(leaks).toEqual([]);
    });
});

describe('the four attack classes the attribute skeleton alone does not catch', () => {
    // Round 3 measured 6/6 of these getting through the first implementation.
    // Each is a distinct relationship, and each needed its own detector.
    const registry = ['🚀🌙', '❗❗🚀', '👨‍👩‍👧🚀', '🔥🐍💎', '🔴🔵'];
    const rel = (s: string) => findImpersonations(s, registry)[0]?.relationship;

    it('TRANSPOSITION — same emoji, different order', () => {
        expect(rel('🌙🚀')).toBe('transposition');
        expect(sendTimeWarning('🌙🚀', { registeredNames: registry })?.level).toBe('block');
    });

    it('LIGATURE TWIN — ‼ is one emoji that draws as two', () => {
        // ‼🚀 is a 2-emoji Legendary (20 GRAM) that renders as ❗❗🚀, a 3-emoji Epic
        expect(normalizeEmojiName('‼🚀').emojiCount).toBe(2);
        expect(renderSkeleton('‼🚀')).toBe(renderSkeleton('❗❗🚀'));
        expect(rel('‼🚀')).toBe('render-collision');
    });

    it('ZWJ FALLBACK TWIN — the cheap twin of every RGI sequence', () => {
        // one priced unit vs its components: Legendary 20 GRAM vs Rare 5 GRAM,
        // identical on any font without the family ligature
        expect(normalizeEmojiName('👨‍👩‍👧🚀').emojiCount).toBe(2);
        expect(normalizeEmojiName('👨👩👧🚀').emojiCount).toBe(4);
        expect(renderSkeleton('👨👩👧🚀')).toBe(renderSkeleton('👨‍👩‍👧🚀'));
        expect(rel('👨👩👧🚀')).toBe('render-collision');
    });

    it('PADDING — the tier ladder makes this the cheapest impersonation', () => {
        // 2 emoji = 20 GRAM, 5 emoji = 3 GRAM: appending junk is a discount
        expect(rel('🚀🌙✨')).toBe('prefix');
        expect(rel('✨🚀🌙')).toBe('suffix');
        expect(rel('🚀🌙▪▫▪')).toBe('prefix');
        // weaker evidence than a pixel collision, so it warns rather than blocks
        expect(sendTimeWarning('🚀🌙✨', { registeredNames: registry })?.level).toBe('warn');
    });

    it('all seven attack shapes are caught, and an unrelated name is not', () => {
        const attacks = ['🟠🟣', '🌙🚀', '🚀🌙✨', '✨🚀🌙', '‼🚀', '👨👩👧🚀', '🚀🌙▪▫▪'];
        for (const a of attacks) expect(findImpersonations(a, registry).length, a).toBeGreaterThan(0);
        expect(findImpersonations('🍎🍊', registry)).toEqual([]);
        expect(sendTimeWarning('🍎🍊', { registeredNames: registry })).toBeNull();
    });

    it('every relationship explains itself in plain language', () => {
        for (const a of ['🟠🟣', '🌙🚀', '🚀🌙✨', '‼🚀']) {
            const hit = findImpersonations(a, registry)[0];
            const msg = explainRelationship(hit);
            expect(msg.length, a).toBeGreaterThan(20);
            expect(msg, a).not.toMatch(/undefined/);
        }
    });
});

describe('classes the CLDR derivation cannot reach, curated in the evolvable layer', () => {
    const same = (a: string, b: string) => renderSkeleton(a) === renderSkeleton(b);

    it('tag-sequence flags collapse to the bare black flag they fall back to', () => {
        const eng = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}🚀';
        const sct = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}🚀';
        expect(same(eng, '🏴🚀')).toBe(true);
        expect(same(eng, sct)).toBe(true);      // and to each other
    });

    it('gender/role ZWJ triads collapse, but different roles stay distinct', () => {
        expect(same('🧑‍⚕️🚀', '👨‍⚕️🚀')).toBe(true);
        expect(same('👩‍⚕️🚀', '👨‍⚕️🚀')).toBe(true);
        expect(same('🧑‍⚕️🚀', '🧑‍🚒🚀')).toBe(false);   // the role is the meaning
    });

    it('squared buttons, zodiac signs and prohibition circles are covered', () => {
        expect(same('🆗🚀', '🆖🚀')).toBe(true);
        expect(same('♈🚀', '♉🚀')).toBe(true);
        expect(same('🚫🚀', '🚭🚀')).toBe(true);
    });

    it('pure mirror pairs are covered', () => {
        for (const [a, b] of [['🌛', '🌜'], ['🔍', '🔎'], ['🔃', '🔄'], ['⏭', '⏮']]) {
            expect(same(a + '🚀', b + '🚀'), `${a}/${b}`).toBe(true);
        }
    });

    it('does not over-cluster — unrelated names stay distinct', () => {
        for (const [a, b] of [['🚀🌙', '🔥🐍'], ['🍎🍊', '🚗🚕'], ['⚽🏀', '🎾🏐'],
                              ['🧑‍⚕️🚀', '🧑‍🚀🚀'], ['🆗🚀', '♈🚀']]) {
            expect(findImpersonations(a, [b]), `${a} vs ${b}`).toEqual([]);
        }
    });

    it('coverage grew substantially over the derivation alone', () => {
        const m = antiSpoofMetrics();
        expect(m.familyCount).toBeGreaterThan(100);       // 27 with CLDR derivation only
        expect(m.charsInAFamily).toBeGreaterThan(350);    // 99 with CLDR derivation only
        expect(m.charsInAFamilyPct).toBeGreaterThan(15);  // 5.27% before
    });
});

describe('block-grade classes from the round-3 measurement', () => {
    const same = (a: string, b: string) => renderSkeleton(a + '🚀') === renderSkeleton(b + '🚀');
    const covered = (members: string[]) => members.slice(1).every((m) => same(members[0], m));

    // Each of these is one silhouette whose differentiator is below the ~14px
    // glyph budget of a wallet row — a warning cannot help, so detection must.
    it.each([
        // 💞 left this list in R8-4 — it is now BLOCKED (survivor 💕, d=0.137,
        // and 💕 is rank 7 with hearts the most-registered emoji class). A
        // blocked emoji cannot be registered, so it needs no detection layer.
        ['decorative hearts', [...'💓💗💖💕💘💝❣💟']],
        ['radial starbursts', [...'✳✴❇❄🔯✡💠']],
        ['letter marks', [...'™®©ℹⓂ〽']],
        ['medals', [...'🥇🥈🥉🎖🏅']],
        ['speaker volume', [...'🔈🔉🔊🔇']],
        ['mailbox state', [...'📪📫📬📭']],
        ['globes', [...'🌍🌎🌏']],
        ['chick stages', [...'🐣🐤🐥']],
        ['see-hear-speak monkeys', [...'🙈🙉🙊']],
        ['media buttons', [...'⏩⏪▶◀']],
    ])('%s collapse to one skeleton', (_label, members) => {
        expect(covered(members as string[])).toBe(true);
    });

    it('V7-27 moved the moon mirror pairs from DETECTION to the TVM BLOCK', () => {
        // 🌒/🌘 used to be two survivors of the blocked moon class — a pure mirror
        // pair, detected here because nothing stopped them. V7-27 repartitioned
        // the block onto the mirror pairs, so the collision is now prevented
        // rather than reported, and the detection entry is correctly redundant.
        expect(normalizeEmojiName('🌒🚀').ok).toBe(true);
        expect(normalizeEmojiName('🌘🚀').ok).toBe(false);
        expect(normalizeEmojiName('🌗🚀').ok).toBe(false);
        expect(normalizeEmojiName('🌖🚀').ok).toBe(false);
        // and the surviving phases are all mutually distinguishable
        for (const a of ['🌑', '🌒', '🌓', '🌔', '🌕']) {
            for (const b of ['🌑', '🌒', '🌓', '🌔', '🌕']) {
                if (a !== b) expect(same(a, b), `${a} vs ${b}`).toBe(false);
            }
        }
    });

    it('ZWJ hair variants collapse — the swatch is ~4px of a head', () => {
        expect(covered(['👨‍🦰', '👨‍🦱', '👨‍🦳', '👨‍🦲'])).toBe(true);
    });

    it('gendered role triads collapse, INCLUDING the bare form', () => {
        for (const base of ['🏃', '🏄', '🙅', '🤷']) {
            expect(same(base, base + '\u{200D}\u{2642}\u{FE0F}'), base).toBe(true);
            expect(same(base, base + '\u{200D}\u{2640}\u{FE0F}'), base).toBe(true);
        }
    });

    it('does not over-collapse — different activities stay distinct', () => {
        for (const [a, b] of [['🏃', '🏊'], ['🚶', '🏃'], ['🙅', '🙆'],
                              ['💓', '🌟'], ['🥇', '🔈'], ['🌍', '🌑']]) {
            expect(same(a, b), `${a} vs ${b}`).toBe(false);
        }
    });

    it('coverage reached a quarter of the namespace', () => {
        const m = antiSpoofMetrics();
        expect(m.familyCount).toBeGreaterThanOrEqual(130);
        expect(m.charsInAFamily).toBeGreaterThanOrEqual(460);
        expect(m.charsInAFamilyPct).toBeGreaterThan(24);
    });
});
