// R26 — REGRESSION PINS FOR THE INVISIBLE-VARIANT ROUND.
//
// =============================================================================
// WHAT R26 FOUND, AND WHY IT MATTERED ENOUGH TO MOVE TWO CODE HASHES ON LAUNCH EVE
// =============================================================================
//
// `checkCanonicalName` had three continuers with no companion rule. R14B1-6
// closed U+20E3 (the combining keycap). R17-29 closed two of the three clauses
// for U+FE0F. The TEN WHITELISTED TAG CHARACTERS were never closed at all — and
// unlike the other two, every one of them is INVISIBLE by construction
// (Default_Ignorable_Code_Point), which is the property `isNamespaceCodepoint`'s
// own comment gives as the reason for narrowing the whitelist in the first place:
//
//     "the wider E0020..E007F block is invisible by construction, so admitting
//      it would allow unlimited invisible variants of the same rendered 🏴"
//
// Narrowing the WHITELIST does not deliver that. The ten survivors were free
// continuers: they open no unit, change no tier, and therefore change only the
// bytes — and so only the nameHash.
//
// A dangling U+200D was the same shape for a different reason. A ZWJ in the
// middle or at the front collapses two units into one, so the `units !=
// emojiCount` equality catches it (both answer 456 on the pre-R26 build). A ZWJ
// at the END has nothing to join: unit count, tier and rendering are all
// untouched.
//
// MEASURED ON THE PRE-R26 BYTECODE — six classes, all exit 0 at emojiCount 2,
// all rendering as plain 🚀🌙, all hashing differently, and 10 of 10 tag
// characters accepted in trailing position with 25 slots free under
// MAX_NAME_BYTES:
//
//     1f680 1f319 200d           trailing ZWJ
//     1f680 1f319 e007f          trailing tag
//     e007f 1f680 1f319          leading tag
//     1f680 e007f 1f319          interior tag
//     e0067 1f680 e0062 1f319    tag letters woven through
//     1f680 1f319 200d e007f     both
//
// THE HALF THAT BITES WITHOUT ANY ATTACKER. The off-chain normalizer refuses all
// six with `not_emoji`. `checkName` is the oracle this contract tells integrators
// to trust instead of reimplementing the policy — "There is no cheaper honest
// oracle" — so a user who pastes a poisoned 🚀🌙 was told the name was
// registrable, paid COMMIT_MIN_VALUE for a `Commit`, and could then never
// construct a `Reveal`. Deposit burned, name unbuyable, no diagnostic. That is
// R14B1-8 verbatim, recurring on a codepoint class its sweep never covered.
//
// THE OTHER HALF. `checkContentBindsName` recomputes the URI suffix from the
// impostor bytes, `MintFwd.label` carries them, and the item's own
// `sha256(get_domain()) == index` check passes — so a compromised or merely
// mis-built signer could mint a pixel-identical impostor that every marketplace
// card, every resolver and the anti-phishing layer all render as the real name.
// The contract's claim at :1892 — "A compromised signer can no more mint 🙁 than
// it can mint 👍🏽" — was false for this class.
//
// THE OVER-FIX CONTROL IS THE POINT OF THIS FILE. Both rules had to break zero of
// the 2,055 frozen units — the same acceptance criterion R17-29 and R14B1-6 were
// held to, and the reason the "at most one FE0F per unit" clause was NOT taken in
// R17-29 (it broke 16). Section A measures it against the shipped bytecode rather
// than arguing it.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { deployStack, Stack } from './_fixture';
import { nameCell } from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../wrappers/normalization';

const ERR_NOT_EMOJI_CODEPOINT = 462;

let s: Stack;

/** The shipped rule, asked of the shipped bytecode. */
async function check(name: string, emojiCount: number): Promise<number> {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName', [
            { type: 'cell', cell: nameCell(name) } as any,
            { type: 'int', value: BigInt(emojiCount) } as any]);
        return r.exitCode;
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
        return e.exitCode ?? (m ? +m[1] : -999);
    }
}

// Built from codepoints, never from a literal: TAG characters and ZWJ are
// invisible and do not survive a copy-paste, so a literal here silently becomes
// a DIFFERENT string and the test stops testing what it names.
const toStr = (hy: string) =>
    String.fromCodePoint(...hy.replace(/U\+/gi, '').split('-').map((h) => parseInt(h, 16)));

const SCT = toStr('1f3f4-e0067-e0062-e0073-e0063-e0074-e007f');   // 🏴 gb-sct
const ENG = toStr('1f3f4-e0067-e0062-e0065-e006e-e0067-e007f');   // 🏴 gb-eng
const WLS = toStr('1f3f4-e0067-e0062-e0077-e006c-e0073-e007f');   // 🏴 gb-wls
const BASE = '\u{1F680}\u{1F319}';                                 // all Emoji_Presentation

/** every tag character the whitelist admits */
const TAGS = [0xE0062, 0xE0063, 0xE0065, 0xE0067, 0xE006C,
              0xE006E, 0xE0073, 0xE0074, 0xE0077, 0xE007F];

beforeAll(async () => { s = await deployStack(); }, 200_000);

// ===========================================================================
describe('A · the over-fix control: R26-1 and R26-2 break nothing', () => {
    it('every one of the 2,055 frozen units is still accepted by checkName', async () => {
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        const units: string[] = [...t.codepoints, ...t.sequences];
        expect(units.length).toBe(2055);

        const refused: string[] = [];
        let withTags = 0;
        let endingInZwj = 0;
        for (const hy of units) {
            const str = toStr(hy);
            const off = normalizeEmojiName(str);
            if (!off.ok) continue;                 // not registrable off-chain either
            if (await check(off.canonical, off.emojiCount) !== 0) refused.push(hy);
            if ([...str].some((c) => {
                const p = c.codePointAt(0)!; return p >= 0xE0020 && p <= 0xE007F;
            })) withTags++;
            if (str.endsWith('\u{200D}')) endingInZwj++;
        }
        // The two facts the fix rests on, re-measured rather than assumed.
        expect(withTags).toBe(3);        // exactly the three RGI subdivision flags
        expect(endingInZwj).toBe(0);     // no RGI sequence ends in a joiner
        expect(refused).toEqual([]);
    }, 900_000);

    it('the three RGI subdivision flags, the bare 🏴, and a flag beside an emoji', async () => {
        for (const f of [SCT, ENG, WLS]) expect(await check(f, 1)).toBe(0);
        // The base opens an OPTION, not an obligation — unlike `keycapOwed`, there
        // is no end-of-name check for an unclosed tag run, because 🏴 alone is a
        // legitimate RGI emoji (U+1F3F4 BLACK FLAG).
        expect(await check('\u{1F3F4}', 1)).toBe(0);
        // and the terminator must not poison the next unit
        expect(await check(SCT + '\u{1F680}', 2)).toBe(0);
        expect(await check('\u{1F680}' + SCT, 2)).toBe(0);
    }, 300_000);
});

// ===========================================================================
describe('B · R26-1: a tag character is legal only while a U+1F3F4 base is open', () => {
    it('all ten tag characters are refused in trailing position', async () => {
        // pre-R26: 10 of 10 accepted at exit 0.
        for (const t of TAGS) {
            expect(await check(BASE + String.fromCodePoint(t), 2),
                `trailing U+${t.toString(16)}`).toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
    }, 300_000);

    it('leading, interior and woven tag characters are refused', async () => {
        expect(await check('\u{E007F}' + BASE, 2)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('\u{1F680}\u{E007F}\u{1F319}', 2)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('\u{E0067}\u{1F680}\u{E0062}\u{1F319}', 2))
            .toBe(ERR_NOT_EMOJI_CODEPOINT);
    }, 300_000);

    it('the terminator CLOSES the run: no second U+E007F, no tag letter after it', async () => {
        // Strictly tighter than the minimum fix, and free: it removes the
        // invisible-variant family that hangs off a LEGITIMATE subdivision flag.
        expect(await check(SCT + '\u{E007F}', 1)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check(SCT + '\u{E0067}', 1)).toBe(ERR_NOT_EMOJI_CODEPOINT);
    }, 300_000);

    // -----------------------------------------------------------------------
    // R26-1b. THE CASES THE FIRST CUT OF THIS RULE STILL ADMITTED.
    //
    // Every row below was measured at EXIT 0, emojiCount 1, on the build that
    // carried only "a tag character needs an open base". `tagOpen` was reassigned
    // solely on a new unit, so continuers did not close it and nothing bounded the
    // run's contents. Nine letters are whitelisted and 26 fit under
    // MAX_NAME_BYTES, so this was ~9^26 invisible impostors of a single 🏴 name —
    // the exact family isNamespaceCodepoint's own comment says the whitelist
    // exists to prevent.
    // -----------------------------------------------------------------------
    it('R26-1b: an OPEN run must be well-formed and closed', async () => {
        const cases: [string, string, number][] = [
            ['flag + one tag letter, never terminated', '\u{1F3F4}\u{E0067}', 1],
            ['flag + two tag letters, never terminated', '\u{1F3F4}\u{E0067}\u{E0062}', 1],
            ['flag + a BARE terminator, no letters    ', '\u{1F3F4}\u{E007F}', 1],
            ['flag + tag letter + another emoji       ', '\u{1F3F4}\u{E0067}\u{1F680}', 2],
            ['gb-sct with a SIXTH letter              ',
                '\u{1F3F4}\u{E0067}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}', 1],
            ['a five-letter run that is not RGI (gbsce)',
                '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0065}\u{E007F}', 1],
        ];
        for (const [label, str, n] of cases) {
            expect(await check(str, n), label).toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
        // 26 tag letters — 110 bytes, previously accepted at exit 0
        expect(await check('\u{1F3F4}' + '\u{E0067}'.repeat(26), 1))
            .toBe(ERR_NOT_EMOJI_CODEPOINT);
    }, 300_000);

    it('R26-1b: a CONTINUER closes the run — the miss that made the first cut weak', async () => {
        // tagOpen used to survive a ZWJ and a VS-16 because neither opens a unit.
        // 🏴‍☠️ is the case that mattered: a real, popular RGI emoji whose cluster
        // contains a 🏴, so the run stayed open all the way past the join.
        expect(await check('\u{1F3F4}\u{200D}\u{E0067}', 1)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('\u{1F3F4}\u{FE0F}\u{E0067}', 1)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        // 🏴‍☠️ + an invisible tag letter, and the same woven in before the join
        expect(await check('\u{1F3F4}\u{200D}\u{2620}\u{FE0F}\u{E0067}', 1))
            .toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('\u{1F3F4}\u{E0067}\u{200D}\u{2620}\u{FE0F}', 1))
            .toBe(ERR_NOT_EMOJI_CODEPOINT);
        // and the pirate flag itself is untouched
        expect(await check('\u{1F3F4}\u{200D}\u{2620}\u{FE0F}', 1)).toBe(0);
    }, 300_000);

    it('R26-1b: exactly the three RGI subdivision flags are admitted, and no other spelling', async () => {
        // The letters are matched exactly, so the 9^5 = 59,049 five-letter
        // combinations the whitelist could otherwise spell collapse to three.
        for (const f of [SCT, ENG, WLS]) expect(await check(f, 1)).toBe(0);
        // one letter off each
        for (const hy of ['1f3f4-e0067-e0062-e0073-e0063-e0073-e007f',   // gbscs
                          '1f3f4-e0067-e0062-e0065-e006e-e006e-e007f',   // gbenn
                          '1f3f4-e0067-e0062-e0077-e006c-e006c-e007f']) { // gbwll
            expect(await check(toStr(hy), 1), hy).toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
    }, 300_000);
});

// ===========================================================================
describe('C · R26-2: a name may not end on a dangling joiner', () => {
    it('trailing ZWJ is refused', async () => {
        expect(await check(BASE + '\u{200D}', 2)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('\u{1F680}\u{200D}', 1)).toBe(ERR_NOT_EMOJI_CODEPOINT);
    }, 300_000);

    it('ZWJ + tag together is refused, and the baseline is untouched', async () => {
        expect(await check(BASE + '\u{200D}\u{E007F}', 2)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check(BASE, 2)).toBe(0);
    }, 300_000);

    it('an RGI family that legitimately CONTAINS joiners still passes', async () => {
        // 👨‍👩‍👧 — three joins, ends on a base, one unit.
        expect(await check('\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}', 1)).toBe(0);
        // 🏳️‍🌈 — VS-16 then a join, ends on a base.
        expect(await check('\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}', 1)).toBe(0);
    }, 300_000);
});

// ===========================================================================
describe('D · the chain and the signer now agree on every closed class', () => {
    it('no closed class is accepted on chain while the normalizer refuses it', async () => {
        const cases: [string, number][] = [
            [BASE + '\u{200D}', 2],
            [BASE + '\u{E007F}', 2],
            ['\u{E007F}' + BASE, 2],
            ['\u{1F680}\u{E007F}\u{1F319}', 2],
            ['\u{E0067}\u{1F680}\u{E0062}\u{1F319}', 2],
            [BASE + '\u{200D}\u{E007F}', 2],
            [SCT + '\u{E007F}', 1],
            [SCT + '\u{E0067}', 1],
        ];
        for (const [str, n] of cases) {
            const chain = await check(str, n);
            const off = normalizeEmojiName(str);
            const cps = [...str].map((c) => c.codePointAt(0)!.toString(16)).join(' ');
            expect(off.ok, `normalizer should refuse ${cps}`).toBe(false);
            expect(chain === 0 && !off.ok, `chain still accepts ${cps}`).toBe(false);
        }
    }, 300_000);

    // -----------------------------------------------------------------------
    // WHAT R26 DELIBERATELY DID NOT CLOSE. This is a pin on a KNOWN GAP, not on
    // correct behaviour: if it ever goes red because the chain started refusing
    // these, that is an improvement and the test should be retired, not "fixed".
    //
    // A ZWJ between two codepoints that do not form an RGI sequence still passes
    // the chain at the JOINED count. Closing it needs Unicode's RGI table in TVM
    // — the same namespace-versus-guard line this file already draws for
    // Emoji_Presentation at :2178 ("212 must-take / 1,171 must-not / 117
    // contiguous ranges; that is a namespace decision with a real gas cost, not a
    // guard, and it is not made here").
    //
    // Residual risk, stated plainly: it is priced at the SINGLES tier, the most
    // expensive one, so there is no economic incentive; and the signer refuses
    // it, so minting one needs a compromised signer, not merely a mis-built one.
    // What remains is the oracle-lies half — which is why the integrator rule is
    // now "validate with the normalizer or /attest before taking money for a
    // Commit; checkName is a FLOOR, not an oracle."
    // -----------------------------------------------------------------------
    it('KNOWN GAP: non-RGI ZWJ joins still pass the chain at the joined count', async () => {
        for (const str of ['\u{1F680}\u{200D}\u{1F319}',
                           '\u{2764}\u{FE0F}\u{200D}\u{2764}\u{FE0F}']) {
            expect(await check(str, 1)).toBe(0);              // chain accepts
            expect(normalizeEmojiName(str).ok).toBe(false);   // signer does not
        }
    }, 300_000);
});
