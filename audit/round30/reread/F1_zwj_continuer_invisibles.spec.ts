// =============================================================================
// R30-1 (MAJOR) — FIXED IN R31, AND THIS FILE IS NOW ITS REGRESSION PIN.
// A ZWJ FOLLOWED BY A CONTINUER IS THE SAME DANGLING JOINER, NOT AT THE END.
// =============================================================================
//
// STATUS. R31 landed the guard in `contracts/emoji_registrar_v4.tolk`
// (registrar B14FE09011DBA7E4 -> 429B0BC5A0DABB93; no item / collection /
// resolver hash moved, so no NFT address moved and the vanity salt is intact):
//
//     if (prevWasZwj && (isZwj || cp == 0xFE0F || cp == 0x20E3)) {
//         return ERR_NOT_EMOJI_CODEPOINT;
//     }
//
// Every row in §1 measured `checkName -> 0` (registrable) on the pre-R31 build
// and measures 462 (ERR_NOT_EMOJI_CODEPOINT) now. §1 was written as a finding
// demonstration and asserted `chain == 0`; it is inverted here and asserts the
// close, so it goes red again if the guard is ever lost. The original finding
// text is kept below because it is the argument the guard is justified by.
//
// TWO THINGS THE SHIPPED FORM DOES DIFFERENTLY FROM THE FIX PROPOSED BELOW, both
// deliberate and both re-measured in §3:
//   * it names THREE continuers, not five. A skin tone after a ZWJ already dies
//     in the byte scan (440) and a tag character already needs `tagOpen`, which
//     is false after a ZWJ (R26-1b, 462) — so the other two clauses are dead
//     code, and dead code in an immutable contract costs gas on every name.
//     Contract comment: 754 gas/codepoint for the wide form against 230 for
//     this one, against a 300,000-gas liteserver `checkName` ceiling.
//   * it does NOT close the VS-16 family that needs no ZWJ at all
//     (`1F680 1F319 FE0F`). That residual is documented in the contract and
//     pinned as still-open in §3 — do not read this file as "R30-1 is entirely
//     gone".
//
// R26-2's rule is one line at the bottom of `checkCanonicalName`:
//
//     if (prevWasZwj) { return ERR_NOT_EMOJI_CODEPOINT; }   // ended on a joiner
//
// `prevWasZwj` is recomputed on every COMPLETE codepoint, so anything at all
// after the ZWJ clears it. Four of the five continuers are refused for an
// independent reason — a tag character needs `tagOpen` (R26-1), U+20E3 needs
// `keycapOwed` (R14B1-6), a skin tone is refused by the byte scan, and a second
// ZWJ leaves `prevWasZwj` true again unless a base follows it. U+FE0F is the one
// continuer with no companion rule of its own (R17-29 deliberately enforced only
// "no VS-16 on VS-16" and "no VS-16 opening the name"), so
//
//     <name> ZWJ VS16
//
// makes the joiner non-final without making it meaningful, and walks straight
// through. R26's own test file tests `BASE + ZWJ` and `BASE + ZWJ + TAG_END`;
// `BASE + ZWJ + VS16` is the one pair it did not try.
//
// WHY THIS IS NOT R26's DOCUMENTED "KNOWN GAP". tests/R26NamespaceInvisibles.spec.ts
// §D accepts a residual — "a ZWJ between two codepoints that do not form an RGI
// sequence still passes the chain at the JOINED count" — and prices the risk on
// exactly one property: "it is priced at the SINGLES tier, the most expensive one,
// so there is no economic incentive". That fence exists because a join COLLAPSES
// two units into one. The shapes below do not collapse anything: the unit count,
// and therefore the tier and the price, are IDENTICAL to the genuine name. A
// tier-2 impostor of 🚀🌙 costs what 🚀🌙 costs.
//
// And unlike the RGI residual, which "needs Unicode's RGI table in TVM", this one
// closes with five comparisons and breaks 0 of the 2,055 frozen units
// (audit/round30/reread/P8_zwj_continuer_census.spec.ts §2).
//
// MEASURED HARM, both halves, the same two R26-1 and R26-2 were written for:
//
//   THE ORACLE LIES TO A PAYING USER. `checkName` returns 0 (registrable) for
//   every row below; `normalizeEmojiName` answers `not_emoji` for every one. A
//   front end that validates with the chain — which is what "there is no cheaper
//   honest oracle" told integrators to do — takes the user's COMMIT_MIN_VALUE
//   (0.05 GRAM) for a name whose Reveal can never be signed.
//
//   THE TVM FLOOR DOES NOT HOLD AGAINST A COMPROMISED SIGNER. That property is
//   this file's own stated reason for enforcing the namespace in TVM at all
//   ("A compromised signer can no more mint 🙁 than it can mint 👍🏽"). A signer
//   that can be induced to attest one of these mints a pixel-identical impostor
//   of a live name, at the same tier, whose `sha256(get_domain()) == index`
//   self-check passes.
//
// THE FIX AS PROPOSED (registrar only). In `checkCanonicalName`, inside
// `if (complete)` and after the `isNamespaceCodepoint` floor:
//
//     val isContinuer = isZwj || cp == 0xFE0F || cp == 0x20E3
//                    || (cp >= 0xE0020 && cp <= 0xE007F)
//                    || (cp >= 0x1F3FB && cp <= 0x1F3FF);
//     if (prevWasZwj && isContinuer) { return ERR_NOT_EMOJI_CODEPOINT; }
//
// (`isZwj` is already computed one line above; the clause subsumes nothing R26-2
// does and R26-2's end-of-name check must stay, for a ZWJ with nothing after it.)
//
// WHAT SHIPPED is the three-continuer narrow form quoted at the top — same
// answer on every input in §1 and §3, 524 gas/codepoint cheaper.
//
// §1 is now a REGRESSION PIN (it was the finding demonstration; the assertion is
// inverted, the pre-fix measurement is kept in the comment). §2 is the over-fix
// control and must stay green either way. §3 is new: the residual the shipped
// form deliberately leaves open.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { deployStack, Stack, nameCell } from '../../../tests/_fixture';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const ERR_NOT_EMOJI_CODEPOINT = 462;
let s: Stack;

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
const hex = (s: string) => [...s].map(c => c.codePointAt(0)!.toString(16)).join(' ');

beforeAll(async () => { s = await deployStack({ withCollection: false, withResolver: false }); }, 200_000);

describe('R30-1 §1 — REGRESSION PIN: the chain refuses every ZWJ+continuer impostor', () => {
    // Every row: same rendered glyphs, same UNIT COUNT, same tier, different hash.
    //
    // HISTORICAL MEASUREMENT, registrar B14FE09011DBA7E4 (pre-R31): all eight rows
    // answered `checkName -> 0`, i.e. REGISTRABLE, while `normalizeEmojiName`
    // answered `not_emoji` for all eight. That is the finding: the chain oracle
    // told a paying user a name was available that the signer could never attest,
    // and the TVM namespace floor did not hold against a compromised signer.
    // Registrar 429B0BC5A0DABB93 answers 462 on all eight.
    const ROWS: [string, string, number][] = [
        ['🚀🌙 + ZWJ + VS16',        '\u{1F680}\u{1F319}\u{200D}\u{FE0F}', 2],
        ['🚀 + ZWJ+VS16 + 🌙',       '\u{1F680}\u{200D}\u{FE0F}\u{1F319}', 2],
        ['🚀🌙 + VS16+ZWJ+VS16',     '\u{1F680}\u{1F319}\u{FE0F}\u{200D}\u{FE0F}', 2],
        ['🚀 + ZWJ + VS16 (tier 1)', '\u{1F680}\u{200D}\u{FE0F}', 1],
        ['❤️ + ZWJ + VS16',          '\u{2764}\u{200D}\u{FE0F}', 1],
        ['🇺🇸 with ZWJ+ZWJ inside',   '\u{1F1FA}\u{200D}\u{200D}\u{1F1F8}', 1],
        ['👨‍👩‍👧 with a doubled ZWJ',    '\u{1F468}\u{200D}\u{200D}\u{1F469}\u{200D}\u{1F467}', 1],
        ['1️⃣ with ZWJ before the mark', '\u{0031}\u{FE0F}\u{200D}\u{20E3}', 1],
    ];

    for (const [label, str, units] of ROWS) {
        it(`${label}  [${hex(str)}]`, async () => {
            const chain = await check(str, units);
            const off = normalizeEmojiName(str);
            console.log(`${label.padEnd(30)} chain=${chain}  normalizer=${off.ok ? 'OK' : off.reason}`);
            expect(off.ok, 'the signer must refuse this').toBe(false);
            // R31: the chain refuses it too, with the same code R26-1/R26-2 use.
            // Was 0 (accepted) on B14FE09011DBA7E4 — see the block above.
            expect(chain, 'the chain must refuse the invisible impostor')
                .toBe(ERR_NOT_EMOJI_CODEPOINT);
        }, 120_000);
    }

    it('the genuine names are unaffected (control)', async () => {
        expect(await check('\u{1F680}\u{1F319}', 2)).toBe(0);
        expect(await check('\u{1F680}', 1)).toBe(0);
        expect(await check('\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}', 1)).toBe(0);
        expect(await check('\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}', 1)).toBe(0);
    }, 120_000);

    it('R26-2s own witnesses are still closed (the fix landed, it was just narrow)', async () => {
        expect(await check('\u{1F680}\u{1F319}\u{200D}', 2)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('\u{1F680}\u{1F319}\u{200D}\u{E007F}', 2)).toBe(ERR_NOT_EMOJI_CODEPOINT);
    }, 120_000);
});

describe('R30-1 §2 — over-fix control (must stay green before AND after the fix)', () => {
    it('no frozen unit has a ZWJ followed by a continuer, or a trailing ZWJ', () => {
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
        const units: number[][] = [
            ...(t.codepoints as string[]).map((h) => [parseInt(h, 16)]),
            ...(t.sequences as string[]).map((x) => x.split('-').map((h) => parseInt(h, 16))),
        ];
        expect(units.length).toBe(2055);
        const isCont = (n: number) => n === 0x200D || n === 0xFE0F || n === 0x20E3
            || (n >= 0xE0020 && n <= 0xE007F) || (n >= 0x1F3FB && n <= 0x1F3FF);
        let withZwj = 0;
        const broken: string[] = [];
        for (const pts of units) {
            let has = false;
            for (let i = 0; i < pts.length; i++) {
                if (pts[i] !== 0x200D) continue;
                has = true;
                if (i + 1 >= pts.length || isCont(pts[i + 1])) broken.push(pts.map(p => p.toString(16)).join('-'));
            }
            if (has) withZwj++;
        }
        console.log(`frozen units ${units.length}, containing ZWJ ${withZwj}, broken by the rule ${broken.length}`);
        expect(withZwj).toBeGreaterThan(200);   // the rule is not vacuous
        expect(broken).toEqual([]);
    });
});

// =============================================================================
// R30-1 §3 — THE RESIDUAL THE SHIPPED GUARD DELIBERATELY LEAVES OPEN.
// =============================================================================
//
// The guard keys on `prevWasZwj`. The VS-16 family needs NO ZWJ at all:
// `1F680 1F319 FE0F` is one codepoint SHORTER than §1's first witness, segments
// to the same 2 units, prices at the same tier, and is still accepted. The
// contract says so in its own words and gives the reason — closing it needs the
// full presentation-selector rule (~117 ranges) against a codepoint-class floor
// that is an over-approximation anyway (680 codepoints in the floor are not
// emoji), so it would be whack-a-mole in immutable code while the honest signer
// refuses every one of the 2,863 impostor spellings today. The real consequence
// — `checkName` lying to a paying user — is answered in the integrator kit: the
// frozen normalizer is the oracle, not this get method.
//
// AND THE FENCE IS NOT THE ONE §1's ROWS HAVE. The §1 shapes are `not_emoji` to
// the normalizer, so the signer refuses them outright. These are ACCEPTED by the
// normalizer and CANONICALISED — `1F680 1F319 FE0F` normalises to `1F680 1F319`,
// the genuine name — so an honest signer asked to attest the impostor spelling
// attests the GENUINE name's hash instead, and the impostor's own hash is not
// mintable. That is a weaker fence than a refusal (it depends on the signer
// normalising before hashing, not on it saying no), which is exactly why this is
// measured here rather than asserted in prose.
//
// This section exists so nobody reads §1 going green as "R30-1 is closed". If a
// later round DOES close the VS-16 family on chain, this section goes red and is
// the place to record it.
describe('R30-1 §3 — the no-ZWJ VS-16 residual is STILL OPEN, on purpose', () => {
    const RESIDUAL: [string, string, string, number][] = [
        ['🚀🌙 + trailing VS16', '\u{1F680}\u{1F319}\u{FE0F}', '\u{1F680}\u{1F319}', 2],
        ['🚀 + VS16 (tier 1)',   '\u{1F680}\u{FE0F}',          '\u{1F680}',         1],
    ];
    for (const [label, str, genuine, units] of RESIDUAL) {
        it(`${label}  [${hex(str)}] — chain accepts it verbatim, the normalizer folds it`, async () => {
            const chain = await check(str, units);
            const off = normalizeEmojiName(str);
            console.log(`${label.padEnd(30)} chain=${chain}  normalizer=${off.ok ? 'OK' : off.reason}`
                      + `  canonical=[${off.ok ? hex(off.canonical!) : '-'}]`);
            // the chain oracle says "registrable" for a spelling that is not the
            // canonical one — no ZWJ, so the R31 guard never sees it.
            expect(chain, 'documented residual: the R31 guard keys on prevWasZwj').toBe(0);
            // the fence: the normalizer folds it onto the genuine name, so the
            // impostor's OWN hash is never what gets attested.
            expect(off.ok).toBe(true);
            expect(off.canonical, 'canonicalised, not passed through').not.toBe(str);
            expect(off.canonical, 'and it folds onto the genuine name').toBe(genuine);
        }, 120_000);
    }
});
