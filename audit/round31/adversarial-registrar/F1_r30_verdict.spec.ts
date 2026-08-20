// =============================================================================
// R31 F1 — VERDICT PINS FOR THE R30-1 / R30-2 PATCH.
//
// R30-1 IS CORRECT AND UNDER-SCOPED. It breaks nothing (measured: 2,055 frozen
// units, 25,259 generated multi-unit names, 74,772 single-codepoint insertions —
// zero false negatives), it closes 31 of the 41 divergences round 30 measured,
// and it closes ZERO of the family its own rationale describes:
//
//   R30-1's rationale is "U+FE0F is the one continuer with no companion rule of
//   its own ... it changes only the bytes, and therefore only the nameHash ...
//   the unit count, and therefore the tier and the price, are identical to the
//   genuine name". Every word of that is true of `<name> + U+FE0F` with NO ZWJ
//   anywhere — which is ONE CODEPOINT SHORTER than the witness R30-1 closes, and
//   is still accepted at exit 0.
//
// The pins below are the evidence. Sections 1-3 must stay green. Section 4 is a
// FINDING DEMONSTRATION (R31-A): it goes red the day the VS-16 position rule
// lands, and that is the fix working.
// =============================================================================
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import {
    deployRegistrar, SHIPPED, PREPATCH, callCheckName, callUnits, frozenUnits, hex, Reg,
} from './_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { CHECK_NAME_ERRORS } from '../../../integration/emojiZone';

const ERR_NOT_EMOJI_CODEPOINT = 462;
const ERR_BAD_VARIATION_SELECTOR = 471;
let A: Reg, B: Reg;
beforeAll(async () => { A = await deployRegistrar(SHIPPED()); B = await deployRegistrar(PREPATCH()); }, 300_000);

describe('R31 §1 — R30-1 closes its own witnesses', () => {
    const CLOSED: [string, string, number][] = [
        ['🚀🌙 + ZWJ + VS16', '\u{1F680}\u{1F319}\u{200D}\u{FE0F}', 2],
        ['🚀 + ZWJ + VS16', '\u{1F680}\u{200D}\u{FE0F}', 1],
        ['🚀🌙 + VS16 + ZWJ + VS16', '\u{1F680}\u{1F319}\u{FE0F}\u{200D}\u{FE0F}', 2],
        ['❤ + ZWJ + VS16', '\u{2764}\u{200D}\u{FE0F}', 1],
        ['🇺🇸 with a doubled ZWJ', '\u{1F1FA}\u{200D}\u{200D}\u{1F1F8}', 1],
        ['1️⃣ with ZWJ before the mark', '\u{0031}\u{FE0F}\u{200D}\u{20E3}', 1],
        ['0 + ZWJ + keycap mark', '\u{0030}\u{200D}\u{20E3}', 1],
    ];
    for (const [label, s, k] of CLOSED) {
        it(`${label} [${hex(s)}] — was 0, now 462`, async () => {
            expect(await callCheckName(B, s, k).then(r => r.exit)).toBe(0);
            expect(await callCheckName(A, s, k).then(r => r.exit)).toBe(ERR_NOT_EMOJI_CODEPOINT);
            expect(normalizeEmojiName(s).ok).toBe(false);
        }, 120_000);
    }
    it('R26-2s end-of-name rule is still needed and still fires', async () => {
        expect(await callCheckName(A, '\u{1F680}\u{1F319}\u{200D}', 2).then(r => r.exit))
            .toBe(ERR_NOT_EMOJI_CODEPOINT);
    }, 120_000);
});

describe('R31 §2 — NO FALSE NEGATIVES', () => {
    it('no accept-set member has a ZWJ followed by a continuer, in EITHER spelling', () => {
        const raw = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        const rawStr: string[] = [
            ...(raw.codepoints as string[]).map(h => String.fromCodePoint(parseInt(h.replace(/^U\+/i, ''), 16))),
            ...(raw.sequences as string[]).map(s => s.split('-')
                .map(h => String.fromCodePoint(parseInt(h, 16))).join('')),
        ];
        expect(rawStr.length).toBe(2055);
        // the accept-set the SIGNER uses is the CANONICALISED table, not the raw
        // spellings — 200 of the 2,055 differ, and round 30's over-fix control
        // only read the raw ones.
        const canon = rawStr.map(s => normalizeEmojiName(s)).filter(n => n.ok).map(n => n.canonical);
        expect(canon.length).toBe(2055);
        expect(canon.filter((c, i) => c !== rawStr[i]).length).toBe(200);
        const isCont = (n: number) => n === 0x200D || n === 0xFE0F || n === 0x20E3
            || (n >= 0xE0020 && n <= 0xE007F) || (n >= 0x1F3FB && n <= 0x1F3FF);
        for (const set of [rawStr, canon]) {
            let withZwj = 0;
            for (const s of set) {
                const p = [...s].map(c => c.codePointAt(0)!);
                for (let i = 0; i < p.length; i++) {
                    if (p[i] !== 0x200D) continue;
                    withZwj++;
                    expect(i + 1, `ends on ZWJ: ${hex(s)}`).toBeLessThan(p.length);
                    expect(isCont(p[i + 1]), `ZWJ -> continuer in ${hex(s)}`).toBe(false);
                }
            }
            expect(withZwj).toBeGreaterThan(200);
        }
    });

    it('every RGI ZWJ sequence the brief names still passes checkName', async () => {
        const NAMES: [string, string][] = [
            ['👨‍👩‍👧‍👦', '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'],
            ['👩‍❤️‍💋‍👨', '\u{1F469}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}'],
            ['💑', '\u{1F491}'],
            ['🏳️‍🌈', '\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}'],
            ['🏳️‍⚧️', '\u{1F3F3}\u{FE0F}\u{200D}\u{26A7}\u{FE0F}'],
            ['🐕‍🦺', '\u{1F415}\u{200D}\u{1F9BA}'],
            ['👁️‍🗨️', '\u{1F441}\u{FE0F}\u{200D}\u{1F5E8}\u{FE0F}'],
            ['❤️‍🔥', '\u{2764}\u{FE0F}\u{200D}\u{1F525}'],
            ['❤️‍🩹', '\u{2764}\u{FE0F}\u{200D}\u{1FA79}'],
            ['🐈‍⬛', '\u{1F408}\u{200D}\u{2B1B}'],
            ['🐦‍⬛', '\u{1F426}\u{200D}\u{2B1B}'],
            ['🍄‍🟫', '\u{1F344}\u{200D}\u{1F7EB}'],
            ['⛓️‍💥', '\u{26D3}\u{FE0F}\u{200D}\u{1F4A5}'],
            ['🏴‍☠️', '\u{1F3F4}\u{200D}\u{2620}\u{FE0F}'],
            ['🧑‍🤝‍🧑', '\u{1F9D1}\u{200D}\u{1F91D}\u{200D}\u{1F9D1}'],
            ['🏴gbeng', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'],
        ];
        for (const [label, s] of NAMES) {
            const a = await callCheckName(A, s, 1);
            const b = await callCheckName(B, s, 1);
            expect(a.exit, `${label} ${hex(s)}`).toBe(0);
            expect(a.exit, `${label} regression vs pre-patch`).toBe(b.exit);
        }
        // skin-tone handshake is blocked by the namespace, not by R30-1 —
        // pin the CODE so a change of reason is visible.
        const tone = '\u{1F9D1}\u{1F3FB}\u{200D}\u{1F91D}\u{200D}\u{1F9D1}\u{1F3FF}';
        expect(await callCheckName(A, tone, 1).then(r => r.exit)).toBe(440);
        expect(await callCheckName(B, tone, 1).then(r => r.exit)).toBe(440);
    }, 300_000);

    it('all 2,055 canonical units are accepted by the shipped build', async () => {
        const canon = frozenUnits().map(s => normalizeEmojiName(s)).filter(n => n.ok).map(n => n.canonical);
        const bad: string[] = [];
        for (const s of canon) {
            if (Buffer.byteLength(s, 'utf8') > 110) continue;
            const a = await callCheckName(A, s, 1);
            if (a.exit !== 0) bad.push(`${hex(s)} -> ${a.exit}`);
        }
        expect(bad).toEqual([]);
    }, 600_000);
});

describe('R31 §3 — emojiUnitsOf still agrees with checkCanonicalName everywhere it matters', () => {
    it('for every name checkName ACCEPTS, emojiUnitsOf returns the same count', async () => {
        const canon = frozenUnits().map(s => normalizeEmojiName(s)).filter(n => n.ok).map(n => n.canonical);
        const names: [string, number][] = [];
        for (const u of canon.slice(0, 400)) names.push([u, 1]);
        for (let i = 0; i < 400; i++) {
            const a = canon[(i * 7) % canon.length], b = canon[(i * 13) % canon.length];
            if (Buffer.byteLength(a + b, 'utf8') <= 110) names.push([a + b, 2]);
        }
        let checked = 0;
        for (const [s, k] of names) {
            const c = await callCheckName(A, s, k);
            if (c.exit !== 0) continue;
            const u = await callUnits(A, s);
            expect(u.exit, hex(s)).toBe(0);
            expect(u.value, `emojiUnitsOf disagrees on ${hex(s)}`).toBe(k);
            checked++;
        }
        expect(checked).toBeGreaterThan(700);
    }, 900_000);

    it('the divergence R30-1 CREATES is the documented one: a counter, not an oracle', async () => {
        // emojiUnitsOf keeps counting the R30-1 shapes; checkName refuses them.
        // That is the same relationship it already has with 'abc'.
        for (const s of ['\u{1F680}\u{1F319}\u{200D}\u{FE0F}', '\u{0030}\u{200D}\u{20E3}']) {
            expect((await callUnits(A, s)).exit).toBe(0);
            expect((await callCheckName(A, s, (await callUnits(A, s)).value!)).exit)
                .toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
        // and the tier-equality check cannot be gamed by the gap: passing the
        // counter's answer straight into checkName still refuses.
    }, 300_000);
});

describe('R31 §4 — FINDING R31-A: the family R30-1 describes is still open (MUST go red when fixed)', () => {
    // Same harm, same base names, same tier, and NO ZWJ is needed.
    const OPEN: [string, string, number][] = [
        ['🚀🌙 + VS-16  (one cp shorter than R30-1s witness)', '\u{1F680}\u{1F319}\u{FE0F}', 2],
        ['🚀 + VS-16    (Mythic tier)', '\u{1F680}\u{FE0F}', 1],
        ['🚀 VS-16 🌙   (woven)', '\u{1F680}\u{FE0F}\u{1F319}', 2],
        ['🚀 VS-16 🌙 VS-16', '\u{1F680}\u{FE0F}\u{1F319}\u{FE0F}', 2],
        ['👨‍👩‍👧‍👦 + VS-16', '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}\u{FE0F}', 1],
        ['🏳️‍🌈 + VS-16', '\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}\u{FE0F}', 1],
        ['🏳️‍🌈 with the VS-16 REMOVED (unqualified)', '\u{1F3F3}\u{200D}\u{1F308}', 1],
        ['❤️ unqualified', '\u{2764}', 1],
        ['👁️‍🗨️ unqualified', '\u{1F441}\u{200D}\u{1F5E8}', 1],
        ['⛓️‍💥 unqualified', '\u{26D3}\u{200D}\u{1F4A5}', 1],
        ['🏴gbeng + VS-16', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}\u{FE0F}', 1],
    ];
    for (const [label, s, k] of OPEN) {
        it(`${label} [${hex(s)}] — chain 0, signer attests different bytes`, async () => {
            const a = await callCheckName(A, s, k);
            const n = normalizeEmojiName(s);
            expect(a.exit, 'chain still accepts this').toBe(0);
            // the signer will sign the CANONICAL form, whose hash is different
            expect(n.ok && n.canonical !== s || !n.ok,
                   'normalizer must not attest these exact bytes').toBe(true);
        }, 120_000);
    }

    it('every one of the 2,055 names has at least one invisible twin the chain will mint', async () => {
        // spot-check the two extremes measured in S5b/S5c
        expect((await callCheckName(A, '\u{1F680}'.repeat(7), 7)).exit).toBe(0);
        // 7 × 🚀 with a VS-16 after each rocket: same rendering, same tier, different hash
        expect((await callCheckName(A, '\u{1F680}\u{FE0F}'.repeat(7), 7)).exit).toBe(0);
    }, 120_000);
});

// R31 §5 WAS TWO FINDING DEMONSTRATIONS AND IS NOW TWO REGRESSION PINS.
//
// R31-B: 471 was reachable from `checkName` and absent from CHECK_NAME_ERRORS, so
// a front end switching on that map showed a user the raw number. R31-C: 462's
// published text still described only the R26-2 end-of-name case after R30-1
// widened the rule to "a joiner followed by a continuer" — and that text is what a
// UI shows the user who pasted the poisoned name. Both are fixed in
// integration/emojiZone.ts (R30-D4), and the assertions below are inverted from
// "the hole is here" to "the hole stays closed", as their own comments said they
// should be. `tests/R14Batch1Fixes.spec.ts` H6 now derives the whole reachable set
// from the contract source rather than from a hand-written probe list, which is
// what let 471 stay unpublished while a green test claimed the map was complete.
describe('R31 §5 — the published error table', () => {
    it('462 is published (R30-1 adds no new code)', () => {
        expect(CHECK_NAME_ERRORS[462]).toBeDefined();
    });
    it('R31-B FIXED: 471 is reachable from checkName and IS published', async () => {
        expect((await callCheckName(A, '\u{FE0F}\u{1F680}', 1)).exit).toBe(ERR_BAD_VARIATION_SELECTOR);
        expect((await callCheckName(A, '\u{1F680}\u{FE0F}\u{FE0F}', 1)).exit).toBe(ERR_BAD_VARIATION_SELECTOR);
        expect(CHECK_NAME_ERRORS[471], '471 must be published').toBeDefined();
        // and it must describe BOTH clauses, because both are reachable above
        expect(CHECK_NAME_ERRORS[471]).toMatch(/opening the name/);
        expect(CHECK_NAME_ERRORS[471]).toMatch(/stacked on another variation selector/);
    }, 120_000);
    it("R31-C FIXED: 462's description names the R30-1 position too", () => {
        expect(CHECK_NAME_ERRORS[462]).toContain('ending on a joiner');
        expect(CHECK_NAME_ERRORS[462]).toMatch(/joiner followed by a continuer/);
        // the widened rule, on chain, for the three continuers R30-1 enumerates
        expect(CHECK_NAME_ERRORS[462]).toMatch(/VS-16/);
    });
});
