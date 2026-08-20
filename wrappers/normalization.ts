// Emoji Name Service — CANONICAL NORMALIZATION (§5.1)
//
// This module is the single source of truth for "what is a valid emoji name and
// what is its canonical form". The off-chain Ed25519 signer runs it before
// attesting (nameHash, emojiCount, contentHash); the registrar trusts that
// attestation because emoji segmentation cannot run in TVM.
//
// ⚠ IRREVERSIBLE AFTER FIRST MAINNET MINT. Changing any rule here after names
// exist would change their hashes and orphan them.
//
// POLICY
//  1. SKIN-TONE MODIFIERS (U+1F3FB–U+1F3FF) → REJECTED.
//     Only the default (yellow) form is registrable. Rationale below.
//  2. VS-16 (U+FE0F, emoji presentation) → CANONICALISED (V7-25).
//     Every spelling collapses to ONE form, which is what stops ⚡ and ⚡️ being
//     two different names. The question is WHICH form.
//
//     Until V7 the answer was "strip it". That gives multiplicity 1, but it
//     leaves 206 of the ~1,360 registrable emoji stored WITHOUT a presentation
//     selector — and UTS-51 permits a renderer to draw a bare text-presentation
//     base in its monochrome text form. The stored name therefore did not pin
//     its own appearance; it handed that to whatever font the viewer happened
//     to have. For a namespace whose entire security model is "the name you see
//     is the name you pay", that is the wrong side of the trade.
//
//     The canonical form is now the VS-16-BEARING one: strip every VS-16, then
//     re-insert exactly where emoji presentation requires it. Same
//     multiplicity-1 guarantee, and the name now pins its own rendering. Costs
//     3 bytes per affected emoji against the 111-byte TEP-81 budget.
//
//     This rewrites every name hash, which is why it had to be decided before
//     the first mainnet mint. It is not changeable afterwards.
//  3. VS-15 (U+FE0E, text presentation) → REJECTED. Not an emoji name.
//  4. ZWJ SEQUENCES (👨‍👩‍👧) → KEPT DISTINCT. A ZWJ sequence is a different
//     emoji, not a variant of its parts.
//  5. REGIONAL-INDICATOR PAIRS (flags 🇯🇵) → KEPT, one emoji.
//  6. Any other invisible/format character → REJECTED.
//  7. Any non-emoji character (letters, digits, punctuation, space) → REJECTED.
//
// WHY REJECT SKIN TONES RATHER THAN ALLOW THEM
//  - Anti-fragmentation: one 👍 instead of six near-identical names competing
//    for the same identity and splitting its value.
//  - Anti-spoofing: 👍🏿 could otherwise be registered to impersonate 👍 at a
//    glance. This is the ENS confusable problem in its purest form.
//  - Neutrality: Unicode's default is deliberately non-human yellow, so
//    canonicalising to it privileges no tone over another — every user's input
//    maps to the same name rather than one group getting "the real one".
//  (ENS keeps tones distinct; we deliberately diverge. Documented divergence.)

import { createHash } from 'crypto';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'fs';
// V7-21b: the CLDR sequence table, so the fingerprint can see the
// multi-codepoint half of the rule. Data only — no rule lives here.
import EMOJI_TABLE from 'unicode-emoji-json';

const SKIN_TONE = /[\u{1F3FB}-\u{1F3FF}]/u;
const VS16 = /\u{FE0F}/gu;
const VS15 = /\u{FE0E}/u;
// invisible / format characters that are NOT the ZWJ we allow inside sequences
const FORBIDDEN_INVISIBLE = /[\u{200B}\u{200C}\u{2060}\u{FEFF}\u{00AD}\u{180E}\u{2061}-\u{2064}]/u;
const ZWJ = '\u200D';

export interface NormalizationResult {
    ok: boolean;
    /** canonical string (VS-16 normalised, present where required); only meaningful when ok */
    canonical: string;
    /** number of emoji, drives the pricing tier; only meaningful when ok */
    emojiCount: number;
    /** machine-readable failure reason */
    reason?: 'skin_tone' | 'text_presentation' | 'invisible_char' | 'not_emoji'
           | 'empty' | 'confusable_variant' | 'too_long' | 'too_many_emoji';
    /** For 'confusable_variant': the registrable form to offer instead. */
    suggestion?: string;
}

// ---------------------------------------------------------------------------
// V7-2 / V7-3 / V7-4 — WHAT COUNTS AS ONE EMOJI
//
// The previous rule was `\p{Extended_Pictographic}` per codepoint, plus ad-hoc
// branches for ZWJ, flags and keycaps. Three ways that was wrong, all of them
// namespace-integrity bugs and none of them catchable by the on-chain byte scan:
//
//   V7-2  A ZWJ between two emoji that do NOT form an RGI sequence renders as
//         NOTHING. `🚀‍🚀🌈` was accepted, displayed exactly like `🚀🚀🌈`, hashed
//         differently, and priced as a 2-emoji Legendary instead of a 3-emoji
//         Epic. One 7-emoji name had 63 invisible impostors.
//   V7-3  The keycap branch checked the combining mark and never the base, so
//         `A⃣D⃣I⃣D⃣A⃣S⃣` was a valid "emoji" name. Latin letters in an
//         emoji-only namespace.
//   V7-4  Extended_Pictographic deliberately covers RESERVED codepoints (UTS #51
//         designs it that way). 431 unassigned ones in U+1F000–1FBFF alone were
//         registrable; every one renders as the same tofu box, so any pair is a
//         perfect homograph — and which ones passed depended on the signer's
//         ICU build, so "freezing §5.1" would not have frozen the namespace.
//
// The rule is now the one Unicode actually publishes for this: RGI — the
// Recommended-for-General-Interchange emoji set. RGI is curated, assigned-only,
// and enumerates ZWJ sequences, flag pairs, keycaps and tag sequences
// explicitly, so all three classes above collapse into one check.
//
// The one subtlety: rule 2 above strips VS-16, but RGI *requires* VS-16 on
// text-presentation bases — ❤ and ✔ (both designated confusable survivors) are
// only RGI as ❤️ and ✔️. So we restore the presentation selector before asking.
// ---------------------------------------------------------------------------

/**
 * V7-32. Mirrors emoji_registrar_v4.tolk exactly. These are IMMUTABLE on chain —
 * no setter exists for either — so a name that busts them is unregistrable
 * forever, not merely unregistrable today.
 */
// R24-3: 111 -> 110. The old derivation forgot TEP-81's LEADING self byte —
// the "\0" every root-walking client prepends — so the real budget is
// `1 + 4 + 11 + N + 1 <= 127`, i.e. `N <= 110`. At 111 the query is 128 bytes =
// 1024 bits and tonweb throws `BitString overflow` BEFORE anything is sent, so a
// 111-byte name was registrable, mintable and permanently unresolvable from the
// config-#4 root. The chain refuses 111 with 451; this module must refuse it
// first, which is the whole point of V7-32 below.
export const MAX_NAME_BYTES = 110;
export const MAX_EMOJI_COUNT = 7;

const RGI_EMOJI = /^\p{RGI_Emoji}$/v;
const IS_EMOJI = /\p{Emoji}/u;
const IS_EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
const VS16_CHAR = '️';

/**
 * V7-25: THE canonicalisation. Insert VS-16 after every codepoint that is Emoji
 * but not Emoji_Presentation — i.e. exactly where emoji presentation must be
 * requested explicitly. One form per rendered name, and that form is the RGI
 * spelling.
 *
 * R25-N6: THE STRIP IS INSIDE THE FUNCTION NOW, not the caller's job.
 *
 * The old contract was "applied to a VS-16-stripped input this is idempotent" —
 * idempotence by convention rather than by construction. Measured: 557 of the
 * 2,055 frozen units satisfy `restore(restore(x)) !== restore(x)`, because a
 * second pass appends a SECOND selector after a base that already carries one.
 * Every existing call site stripped first, so nothing was broken; the trap was
 * for the next caller, and the failure mode is silent — a name whose hash is a
 * doubled-selector string the chain has never seen and can never resolve.
 * NOT a no-op any more, and the earlier note saying it was is retracted. R26-N2
 * made the frozen table an accept-set, and `frozenUnits()` calls this function on
 * the table's own spellings — which are NOT pre-stripped. Reverting the inner
 * strip therefore builds doubled-selector entries and 157 legitimate names stop
 * normalizing (measured: `1f3c3-200d-2640-fe0f`, `1f3c4-200d-2640-fe0f`, … all
 * `not_emoji`), frozenUnitCount drops 1855 -> 2055, and policyHash moves to
 * 0x9a9909e3… . `emojiTableFingerprint()` is genuinely unchanged at 321e9327… .
 */
function restorePresentation(cluster: string): string {
    let out = '';
    for (const ch of cluster.replace(VS16, '')) {
        out += ch;
        if (IS_EMOJI.test(ch) && !IS_EMOJI_PRESENTATION.test(ch)) out += VS16_CHAR;
    }
    return out;
}

/**
 * True if a grapheme cluster is one RGI emoji according to the RUNTIME's ICU
 * tables. Deliberately ungated by the frozen artifact: `emojiTableFingerprint()`
 * is built on this predicate and exists to DETECT the runtime moving, so gating
 * it would make the drift detector incapable of reporting drift.
 */
function isEmojiCluster(cluster: string): boolean {
    if (cluster.length === 0) return false;
    return RGI_EMOJI.test(cluster) || RGI_EMOJI.test(restorePresentation(cluster));
}

/**
 * The committed namespace file, read once. Both the accept-set below and
 * `frozenTableFingerprint()` need it, and it is the same 32 KB either way.
 *
 * fileURLToPath, NOT .pathname. A file:// URL percent-encodes anything that is
 * not URL-safe, so on a checkout at ".../Emoji Name Service/..." the .pathname
 * form yields ".../Emoji%20Name%20Service/..." and the read fails with ENOENT on
 * a file that is sitting right there.
 *
 * This one is load-bearing beyond convenience: the SIGNER imports this module,
 * policyHash() folds in this file, and since R25-N2 `normalizeEmojiName` cannot
 * accept anything without it. A signer deployed to a path containing a space
 * could not normalize a single name — and the failure mode is an ENOENT for a
 * file that exists, which reads as a packaging bug rather than a path-encoding
 * bug and costs an afternoon.
 */
let _frozenRaw: string | null = null;
function frozenTableRaw(): string {
    if (_frozenRaw === null) {
        _frozenRaw = readFileSync(fileURLToPath(new URL('./emoji-table.json', import.meta.url)), 'utf8');
    }
    return _frozenRaw;
}

/**
 * R25-N2 — THE FROZEN TABLE, AS AN ACCEPT-SET.
 *
 * THE DEFECT. `wrappers/emoji-table.json` was hashed into `policyHash()` and read
 * by nothing else. It had NO causal role in any decision: cluster membership came
 * entirely from the runtime's `\p{RGI_Emoji}`, which is the host's ICU build.
 * So a signer on a newer Node accepts emoji the frozen artifact does not contain,
 * mints them, and the on-chain policy hash — which is supposed to be the
 * statement "this signer applies THIS namespace" — is byte-identical, because the
 * file it commits to never changed. The chain would have frozen a fingerprint of
 * a document nobody consulted.
 *
 * THE FIX. Every accepted cluster must be a member of this set. The runtime can
 * now only ever accept a SUBSET of the frozen artifact, so an ICU upgrade can
 * shrink the namespace loudly (a name stops normalizing) but can never widen it
 * silently. Measured drift on this tree is zero — all 1,333 codepoints and 722
 * sequences are accepted at runtime and the runtime accepts nothing extra — so
 * this changes no current answer; it removes a future one.
 *
 * WHERE THE ADDITIVE-DRIFT ALARM LIVES NOW. `scripts/freeze-emoji-table.ts
 * --check` enumerates THROUGH `normalizeEmojiName`, so with this gate in place it
 * can still see units disappear but can no longer see units appear — it would be
 * confirming itself. The additive half is `emojiTableFingerprint()`, which is
 * built on the ungated `isEmojiCluster` and is pinned by count, sequence count
 * and sha256 in tests/V7Namespace.spec.ts. That pin is now the ICU tripwire.
 *
 * SPELLING. `codepoints` are stored as the BARE input codepoint ("U+2764") and
 * `sequences` as the CANONICAL spelling ("2764-fe0f") — see the two branches of
 * `enumerate()` in the freeze script. Both go through `restorePresentation`, so
 * the set holds canonical forms only and the membership test can be run on the
 * canonical cluster, which is the form whose bytes are hashed into the name.
 * 2,055 entries collapse to 1,855 distinct canonical units (the 200 overlaps are
 * text-presentation bases that appear bare in one list and VS-16-bearing in the
 * other) — a Set of 1,855 short strings, built once, on first use.
 */
let _frozenUnits: Set<string> | null = null;
function frozenUnits(): Set<string> {
    if (_frozenUnits) return _frozenUnits;
    const parsed = JSON.parse(frozenTableRaw()) as { codepoints: string[]; sequences: string[] };
    const units = new Set<string>();
    for (const c of parsed.codepoints) {
        units.add(restorePresentation(String.fromCodePoint(parseInt(c.slice(2), 16))));
    }
    for (const q of parsed.sequences) {
        units.add(restorePresentation(q.split('-').map((h) => String.fromCodePoint(parseInt(h, 16))).join('')));
    }
    _frozenUnits = units;
    return units;
}

/** Every unit the frozen artifact admits, in canonical form. For CI and tooling. */
export function frozenUnitCount(): number {
    return frozenUnits().size;
}

/**
 * V7-4 — DRIFT DETECTOR.
 *
 * RGI is still supplied by the runtime's ICU tables, so the accepted namespace
 * can silently move when Node is upgraded. §5.1 is meant to be frozen, and names
 * are content-hashed, so a shift after the first mainnet mint orphans names.
 *
 * This fingerprints the accepted single-codepoint set. Pin it in CI and in the
 * on-chain policy hash; if it ever moves, the signer's Unicode version moved and
 * that is a release-blocking event, not a dependency bump.
 */
export function emojiTableFingerprint(): { count: number; sequences: number; sha256: string } {
    const accepted: string[] = [];

    // (a) single codepoints
    for (let cp = 0; cp <= 0x10ffff; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const ch = String.fromCodePoint(cp);
        if (isEmojiCluster(ch)) accepted.push('U+' + cp.toString(16));
    }
    const count = accepted.length;

    // (b) V7-21b — THE SEQUENCE HALF. The first version of this function
    // enumerated single codepoints ONLY, which made it blind to exactly the rule
    // V7-2 was about. Proven: with the RGI ZWJ sequences removed from the rule,
    // 👨‍👩‍👧 flipped from valid to rejected and BOTH this fingerprint and
    // policyHash() were byte-identical. A fingerprint that cannot see the change
    // it exists to detect is worse than none, because it is trusted.
    //
    // The RGI rule admits four kinds of multi-codepoint unit. All four are
    // enumerated here so any runtime shift moves the hash:
    //   ZWJ sequences  (families, professions, gendered roles, 🏳️‍🌈, ❤️‍🔥 …)
    //   flag pairs     (regional-indicator pairs)
    //   keycaps        (0-9 # * + U+20E3)
    //   tag sequences  (subdivision flags)
    const sequences: string[] = [];
    const hex = (u: string) => [...u].map((c) => c.codePointAt(0)!.toString(16)).join('-');

    // ZWJ and tag sequences, from the shipped CLDR table
    for (const raw of Object.keys(EMOJI_TABLE)) {
        const u = [...raw];
        if (u.length < 2) continue;
        if (isEmojiCluster(raw.replace(/\u{FE0F}/gu, '')) || isEmojiCluster(raw)) sequences.push(hex(raw));
    }
    // flag pairs — enumerated directly, not taken from a table
    for (let a = 0x1f1e6; a <= 0x1f1ff; a++) {
        for (let b = 0x1f1e6; b <= 0x1f1ff; b++) {
            const f = String.fromCodePoint(a, b);
            if (isEmojiCluster(f)) sequences.push(hex(f));
        }
    }
    // keycaps
    for (const base of [...'0123456789#*']) {
        const k = base + '\u{20E3}';
        if (isEmojiCluster(k) || isEmojiCluster(base + '\u{FE0F}\u{20E3}')) sequences.push(hex(k));
    }

    const uniqueSeq = [...new Set(sequences)].sort();
    return {
        count,
        sequences: uniqueSeq.length,
        sha256: createHash('sha256')
            .update(accepted.join(',') + '|' + uniqueSeq.join(','))
            .digest('hex'),
    };
}


/**
 * Normalize an input string to its canonical emoji-name form.
 * The signer MUST call this and refuse to attest anything it rejects.
 */
export function normalizeEmojiName(input: string): NormalizationResult {
    if (!input || input.length === 0) {
        return { ok: false, canonical: '', emojiCount: 0, reason: 'empty' };
    }
    if (SKIN_TONE.test(input)) {
        return { ok: false, canonical: '', emojiCount: 0, reason: 'skin_tone' };
    }
    if (VS15.test(input)) {
        return { ok: false, canonical: '', emojiCount: 0, reason: 'text_presentation' };
    }
    if (FORBIDDEN_INVISIBLE.test(input)) {
        return { ok: false, canonical: '', emojiCount: 0, reason: 'invisible_char' };
    }

    // R25-N3. LENGTH PRECONDITION, BEFORE ANY SEGMENTATION.
    //
    // MAX_NAME_BYTES was checked only AFTER `Intl.Segmenter` had materialised
    // every grapheme cluster and `\p{RGI_Emoji}` had been tested on each, so the
    // cost of rejecting a name was proportional to the ATTACKER's input, not to
    // the 110 bytes a name may actually be. Measured on this box: 94 µs for a
    // legitimate 2-emoji name, 11.6 ms at 4 KB, 1.15 s at 400 KB, 4.6 s for one
    // 1.6 MB input — linear, ~2.9 µs per byte, no backtracking anywhere (every
    // regex in this module is a bounded character class or a single property
    // escape). The signer is an HTTP service; 4.6 s of single-threaded CPU per
    // request is a free denial of service against name issuance.
    //
    // SOUNDNESS. This rejects on the VS-16-STRIPPED input, which is a strict
    // LOWER BOUND on the canonical length: canonicalisation is
    // `restorePresentation(strip(input))` and restorePresentation only ever
    // INSERTS codepoints, never removes any. So
    // `byteLength(strip(input)) <= byteLength(canonical)` always, and anything
    // this rejects would have been rejected by the real bound below. It cannot
    // reject a name that would otherwise be accepted.
    //
    // Verified over all 2,055 frozen units and a 10,241-input corpus: zero
    // acceptance decisions change and zero canonical forms change. 17 inputs —
    // all already rejected, all over the cap — move from `not_emoji` or
    // `confusable_variant` to `too_long`, which is the same refusal with the
    // truer reason. Nothing maps those reasons to a chain error code.
    //
    // After: 2.5 ms for the same 1.6 MB input, 1,800x down, and the legitimate
    // 2-emoji case is unmoved at 96 µs.
    //
    // It must be the STRIPPED length, not the raw length — `🚀` followed by
    // thirty stray VS-16 is 94 raw bytes and 4 canonical ones.
    const stripped = input.replace(VS16, '');
    if (Buffer.byteLength(stripped, 'utf8') > MAX_NAME_BYTES) {
        return { ok: false, canonical: '', emojiCount: 0, reason: 'too_long' };
    }

    // rule 2 (V7-25): normalise VS-16 to the form that PINS presentation.
    // R25-N6: restorePresentation strips first itself now, so this is the whole
    // canonicalisation and there is no "did the caller remember to strip" step.
    const canonical = restorePresentation(stripped);
    if (canonical.length === 0) {
        return { ok: false, canonical: '', emojiCount: 0, reason: 'empty' };
    }

    // segment into grapheme clusters (handles ZWJ sequences and flags)
    const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
    const clusters = [...seg.segment(canonical)].map((s) => s.segment);

    for (const c of clusters) {
        if (!isEmojiCluster(c)) {
            return { ok: false, canonical: '', emojiCount: 0, reason: 'not_emoji' };
        }
        // Only the designated form of a confusable class is registrable.
        // V7-25: BLOCKED_GROUPS is written in bare form, but clusters now carry
        // VS-16 — look up on the stripped form or every blocked variant with a
        // text-presentation base (♥, ☹, ✔ …) would silently stop being blocked.
        const keep = VARIANT_TO_KEEP.get(c.replace(/\u{FE0F}/gu, ''));
        if (keep) {
            return { ok: false, canonical: '', emojiCount: 0,
                     reason: 'confusable_variant', suggestion: suggestCanonical(input) };
        }
    }
    // R8-10. THE CHAIN SCANS BYTES; THIS MODULE SCANNED CLUSTERS.
    //
    // assertCanonicalName refuses a blocked emoji by comparing raw UTF-8 bytes
    // as it walks the name. A ZWJ sequence whose BASE is a blocked emoji
    // therefore trips it even though the sequence itself is a different,
    // accepted cluster — 😶‍🌫️ FACE IN CLOUDS is U+1F636 + ZWJ + U+1F32B + VS-16,
    // and U+1F636 😶 was blocked by R8-4.
    //
    // The result was the V7-32 class exactly: the frozen, policy-hashed table
    // contained a name the signer would happily attest and no issuance path
    // could mint. The buyer pays for a commit, then the reveal throws 450.
    //
    // Mirroring the chain's byte test here means the two agree BY CONSTRUCTION,
    // for this collision and for any future one — rather than by a list someone
    // has to remember to update. The freeze script derives the table through
    // this function, so the offending sequence simply stops being in the
    // namespace. Exactly one sequence out of 2056 is affected today.
    const nameBytes = Buffer.from(canonical, 'utf8');
    for (const g of BLOCKED_GROUPS) {
        for (const b of g.block) {
            const bb = Buffer.from(b, 'utf8');
            if (nameBytes.length > bb.length && nameBytes.includes(bb)) {
                return { ok: false, canonical: '', emojiCount: 0, reason: 'confusable_variant',
                         suggestion: undefined };
            }
        }
    }

    // R25-N2. THE FROZEN ARTIFACT, CONSULTED. See frozenUnits() for the defect.
    //
    // Deliberately AFTER the byte scan and not folded into isEmojiCluster. Two
    // reasons, both load-bearing:
    //   - isEmojiCluster feeds emojiTableFingerprint(), the ICU drift detector.
    //     Gating it there would make the detector unable to see drift.
    //   - 😶‍🌫️ (U+1F636 ZWJ U+1F32B VS-16) is RGI and IS a cluster, but its base
    //     😶 is blocked by R8-4, so the byte scan refuses it and the freeze script
    //     therefore left it out of the artifact — the one sequence of 2,056 in
    //     that position. Running membership first would relabel it `not_emoji`
    //     and, worse, would make deleting the byte scan invisible to the
    //     behavioural witness, since this check would catch it either way.
    const frozen = frozenUnits();
    for (const c of clusters) {
        if (!frozen.has(c)) {
            return { ok: false, canonical: '', emojiCount: 0, reason: 'not_emoji' };
        }
    }

    // V7-32. THE BOUNDS THE CHAIN ENFORCES, ENFORCED HERE TOO.
    //
    // This module is documented as "the single source of truth for what is a
    // valid emoji name", and V7-24 established that the signer must import it.
    // It had no length bound at all, while the registrar has two immutable ones:
    // MAX_NAME_BYTES = 110 (R24-3: TEP-81's 127-byte cap on the whole internal
    // domain representation, minus the LEADING self byte, "ton\0emojiverse\0"
    // and a trailing NUL — `1 + 4 + 11 + N + 1 <= 127`) and MAX_EMOJI_COUNT = 7.
    //
    // The gap was not theoretical. V7-25 canonicalises TO the VS-16-bearing
    // form, which adds 3 bytes per non-Emoji_Presentation codepoint, and for
    // eight accepted emoji that takes one cluster from 10-11 bytes to 16-17:
    // 👁️‍🗨️ 11 -> 17, and 🕵️‍♂️ 🕵️‍♀️ 🏌️‍♂️ 🏌️‍♀️ 🏋️‍♂️ 🏋️‍♀️ 🏳️‍⚧️ each 10 -> 16.
    // Seven of any of those is 112-119 bytes — over the cap. The signer would
    // happily attest such a name and the registrar would refuse it with 451,
    // after the buyer had paid for a commit.
    //
    // A name that cannot be registered must fail HERE, before anyone pays gas.
    const bytes = Buffer.byteLength(canonical, 'utf8');
    if (bytes > MAX_NAME_BYTES) {
        return { ok: false, canonical: '', emojiCount: 0, reason: 'too_long' };
    }
    if (clusters.length > MAX_EMOJI_COUNT) {
        return { ok: false, canonical: '', emojiCount: 0, reason: 'too_many_emoji' };
    }

    return { ok: true, canonical, emojiCount: clusters.length };
}

/** Canonical name hash — what the signer attests and the registrar keys on. */
export function canonicalNameHash(input: string): bigint {
    const r = normalizeEmojiName(input);
    if (!r.ok) throw new Error(`not a valid emoji name: ${r.reason}`);
    return BigInt('0x' + createHash('sha256').update(Buffer.from(r.canonical, 'utf-8')).digest('hex'));
}

/** Convenience for the mini-app: suggest the base form when a tone is supplied. */
export function stripSkinTones(input: string): string {
    return input.replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '');
}

// ---------------------------------------------------------------------------
// ANTI-SPOOFING: TWO-TIER CONFUSABLES
//
// Rules 1–7 kill *invisible* attacks (tones, VS-16, zero-width). Visual
// similarity is a different problem and deserves a different answer, because
// most "similar" emoji are legitimately distinct names people choose on purpose.
// Blocking 😃 because 😀 exists would destroy real namespace to prevent an
// attack the user can actually see.
//
// So confusables are split:
//
//   BLOCKED — the difference is imperceptible at typical render size (16–24px),
//             so a warning cannot help. Only one member of the class is ever
//             registrable. Deliberately TINY and mechanical.
//
//   WARN    — visually similar but semantically distinct. Fully registrable.
//             The front end surfaces "look-alikes exist" so buyers and viewers
//             can check. This mirrors how ENS handles confusables in practice.
// ---------------------------------------------------------------------------

/**
 * BLOCKED: differences no user can resolve at normal size. Registering one
 * member permanently blocks the rest of its group.
 *
 * Kept to cases where nothing of value is lost — nobody's identity depends on
 * 🕓 rather than 🕔, and no meaning is carried by which crescent you picked.
 */
// Each group is { keep, block }. ONLY `keep` is registrable — every variant in
// `block` is rejected outright, like a skin tone. This is deliberately NOT
// first-come: if any member could claim the class, someone could register an
// obscure variant (😟) purely to deny the valuable one (🙁). Naming the survivor
// up front guarantees the popular emoji is the one that exists, and makes the
// rule STATELESS — the signer rejects a variant without consulting the registry,
// so there is no lookup and no race.
export interface BlockedGroup { keep: string; block: string[]; note?: string }

export const BLOCKED_GROUPS: BlockedGroup[] = [
  { keep: '🕐', note: 'clock faces differ only by hand angle',
    block: ['🕑','🕒','🕓','🕔','🕕','🕖','🕗','🕘','🕙','🕚','🕛',
            '🕜','🕝','🕞','🕟','🕠','🕡','🕢','🕣','🕤','🕥','🕦','🕧'] },
  // V7-27: the moon family is three MIRROR PAIRS by lit area. The old split kept
  // both crescents (🌒 and 🌘 — pure reflections of each other) and blocked four
  // distinguishable phases. Each blocked emoji is now the exact mirror of its
  // survivor, and one FEWER emoji is blocked overall.
  { keep: '🌒', note: 'crescent mirror pair — reflection is the only difference', block: ['🌘'] },
  { keep: '🌓', note: 'half-moon mirror pair', block: ['🌗'] },
  { keep: '🌔', note: 'gibbous mirror pair', block: ['🌖'] },
  { keep: '❤',  note: 'heart duplicates — ❤ is the dominant form', block: ['♥'] },
  { keep: '✔',  note: 'check duplicates', block: ['🗸'] },
  // R8-4: the neutral cluster folded in. The 16px render audit measured
  // d(😕,😐) = 0.044 — TIGHTER than ☹/🙁 = 0.054, a pair this group already
  // blocked. The block was being undermined by an unblocked neighbour closer
  // than the ones inside it. 🫤 is the dangerous shape: Emoji 14, unranked,
  // obscure enough that nobody knows it exists and close enough to substitute.
  { keep: '😕', note: 'frowns + neutrals — 😕 is the most-used; 😐 is closer to it than ☹ is',
    block: ['🙁','☹','😟','😐','😑','😶','🫤'] },
  { keep: '😮', note: 'surprise — promoted from WARN by the render audit',
    block: ['😯','😲','😧','😦'] },
  { keep: '💙', note: 'light blue heart crowds blue — palette must hold one colour each',
    block: ['🩵'] },
  { keep: '🖤', note: 'grey heart sits between black and white; both reads are confusable',
    block: ['🩶'] },
  // R8-3. THE PAIR TON NAMED.
  //
  // dns.ton.org/about.html states the Foundation's position on emoji names in
  // one sentence, and it names this pair:
  //
  //   "technically, a domain name could depict an emoji, but they're unavailable
  //    because a lot of them look the same — e.g., 😗 and 😙 — which scammers
  //    would use to trick unsuspecting users easily."
  //
  // That is the objection every integration conversation will open with, so it
  // cannot be answered with a warning badge. 😗 and 😙 differ only by two pixels
  // of eyelid; 😚 and 😘 add closed eyes and a heart but read the same at 16px in
  // a wallet row, which is the only size that matters.
  //
  // Kept: 😘, the most-used of the four by a wide margin.
  //
  // The general argument we make — that TEP-81 explicitly delegates name policy
  // to the zone contract, "for example, to avoid similar characters to protect
  // against phishing" — is only credible if the specific example they published
  // is one we already refuse. It is now refused on chain, not in a front end.
  { keep: '😘', note: 'kissing faces — the pair dns.ton.org names as the reason emoji domains do not exist',
    block: ['😗','😙','😚'] },

  // ------------------------------------------------------------------ R8-4
  // A measured pass, not a judged one. Every group below comes from rendering
  // the real vendor artwork (Apple, Google/Noto, Twemoji, Facebook) at 16px —
  // the height of a wallet address row — and computing mean RMS distance.
  //
  // Calibration: the same emoji drawn by two different vendors differs by
  // d = 0.233 median, which is the 3rd percentile of the distance between
  // DIFFERENT emoji. Shape is not a portable identity cue. Anchors: 😐/😑 =
  // 0.052 and 🕐/🕛 = 0.039 (both obviously identical); 🔴/🔵 = 0.521.
  //
  // THE RULE, applied uniformly so this tier cannot grow by taste:
  //   block if d < 0.10                                        (indistinguishable)
  //   OR d < 0.145 AND a member is in Unicode's top-100 by use AND the
  //      difference is not hue                                 (popular target)
  //   OR the difference is pure size/duplication at any d.
  // Everything else warns. Hue differences are never blocked — that would
  // delete the coloured namespace this project deliberately protects.
  //
  // Weighting note that changed several calls: emoji popularity in MESSAGING is
  // face-dominated, but in IDENTIFIERS it is object-dominated — an analysis of
  // 8,262 emoji domains found hearts, fire and rockets on top and "not a single
  // emoji face in the top 20". Faces are cheap impostors, not valuable targets.
  { keep: '😆', note: 'grinning faces — all six pairs measure 0.059-0.083, the clock-face band; 😆 is the most used (rank 21)',
    block: ['😀','😃','😄'] },
  { keep: '☺',  note: 'contented closed-eye faces, d=0.090; ☺ is rank 25',
    block: ['😌'] },
  { keep: '🤭', note: 'hand-over-mouth, d=0.062 — the hand dominates at 16px; 🫢 is unranked',
    block: ['🫢'] },
  { keep: '😈', note: 'horned faces, d=0.077 — the mouth is the only difference and it is 2px',
    block: ['👿'] },
  { keep: '😩', note: 'weary faces, d=0.088', block: ['😫'] },
  { keep: '💕', note: 'paired hearts, d=0.137 — 💕 is rank 7 and hearts are the #1 emoji in real domain registrations; the revolving arcs vanish at 16px',
    block: ['💞'] },
  { keep: '✋', note: 'open palms, d=0.117-0.139 — the finger gaps that separate them are sub-pixel at 16px; ✋ is rank 82',
    block: ['🖐','🖖'] },
  { keep: '🔁', note: 'repeat buttons, d=0.080 — separated only by a 4px "1", and they differ from each other LESS than either differs from itself across vendors',
    block: ['🔂'] },
  { keep: '📁', note: 'folders, d=0.084 — indistinguishable on Apple', block: ['📂'] },
  { keep: '📤', note: 'in/out trays, d=0.087 — indistinguishable on Apple and Facebook', block: ['📥'] },
  // Size duplicates. Blocking these costs nothing expressive — the colour
  // distinction survives, only the redundant sizes go. They also have the
  // LOWEST cross-vendor divergence in the whole set, so the confusion is
  // consistent on every platform, and vendors disagree about which is bigger.
  { keep: '⬜', note: 'white squares — pure size duplicates, d=0.039-0.092', block: ['◻','◽','▫'] },
  { keep: '⬛', note: 'black squares — pure size duplicates', block: ['◼','◾','▪'] },
];

/** Legacy shape, derived. Kept so skeleton helpers keep working. */
export const BLOCKED_CONFUSABLE_GROUPS: string[][] = BLOCKED_GROUPS.map(g => [g.keep, ...g.block]);


/**
 * WARN: registrable, but the front end should flag that look-alikes exist.
 * Severity is a UI hint, not a restriction.
 */
export const WARN_CONFUSABLE_GROUPS: { emoji: string[]; severity: 'high' | 'medium' }[] = [
    // Flags are the highest real-world risk — several national pairs are near
    // identical. NOT blocked: refusing 🇷🇴 because 🇹🇩 was registered first would
    // be both arbitrary and politically absurd. Warn loudly instead.
    { emoji: ['🇹🇩', '🇷🇴'], severity: 'high' },           // Chad / Romania
    { emoji: ['🇮🇩', '🇲🇨', '🇵🇱'], severity: 'high' },     // Indonesia / Monaco / Poland
    { emoji: ['🇳🇱', '🇱🇺'], severity: 'high' },           // Netherlands / Luxembourg
    { emoji: ['🇮🇪', '🇨🇮'], severity: 'high' },           // Ireland / Côte d'Ivoire
    { emoji: ['🇦🇺', '🇳🇿'], severity: 'high' },           // Australia / New Zealand
    { emoji: ['🇸🇮', '🇸🇰', '🇷🇺'], severity: 'high' },     // Slovenia / Slovakia / Russia
    { emoji: ['🇻🇪', '🇪🇨', '🇨🇴'], severity: 'medium' },   // Venezuela / Ecuador / Colombia
    // Faces — clearly different once you look, so medium only.
    { emoji: ['😁','😆'], severity: 'medium' },
    // R8-4 near-misses: measured 0.13-0.21 at 16px, i.e. SIMILAR but not
    // indistinguishable, or separated by hue. Warned rather than blocked.
    { emoji: ['😍','🤩'], severity: 'medium' },        // d=0.180, 😍 is rank 3
    { emoji: ['⭐','🌟'], severity: 'medium' },        // d=0.163, sparkles fade at 16px
    { emoji: ['✋','🤚'], severity: 'medium' },        // d=0.188 — 🤚 survives the rule
    { emoji: ['✌','🤞','🤘'], severity: 'medium' },   // d=0.130-0.133
    { emoji: ['💵','💴','💶','💷'], severity: 'medium' }, // hue; 💶/💷 identical on Apple
    { emoji: ['📕','📙','📒'], severity: 'medium' },   // hue
    { emoji: ['🚗','🚕'], severity: 'medium' },        // hue
    { emoji: ['🏨','🏩'], severity: 'medium' },        // d=0.163
    { emoji: ['⚾','🏐'], severity: 'medium' },        // d=0.141, identical on Apple/FB
    { emoji: ['♠','♣'], severity: 'medium' },          // d=0.159, both black blobs at 16px
    { emoji: ['♍','♏'], severity: 'medium' },          // d=0.134, both M-ligatures
    { emoji: ['🗨','💬','🗯','💭'], severity: 'medium' },
    // Symbols and shapes.
    // Coloured hearts: identical shape, colour-only difference. Every remaining
    // one carries a distinct colour — the crowding pair (🩵 vs 💙) and the
    // ambiguous grey (🩶, between 🖤 and 🤍) are BLOCKED above, so the surviving
    // palette holds exactly one heart per colour. The family still warns as a
    // whole because shape alone cannot distinguish them.
    { emoji: ['❤','🩷','🧡','💛','💚','💙','💜','🤎','🖤','🤍'], severity: 'high' },
    { emoji: ['⭐','🌟','✨','💫'], severity: 'medium' },
    { emoji: ['✅','☑'], severity: 'medium' },
    { emoji: ['❌','✖','❎'], severity: 'medium' },
    { emoji: ['🔴','🟠','🟡','🟢','🔵','🟣','🟤','⚫','⚪'], severity: 'medium' },
    { emoji: ['🟥','🟧','🟨','🟩','🟦','🟪','🟫','⬛','⬜'], severity: 'medium' },
    { emoji: ['💵','💴','💶','💷'], severity: 'medium' },
    { emoji: ['🐱','🐈'], severity: 'medium' },
    { emoji: ['🐶','🐕'], severity: 'medium' },
];

/** every blocked variant -> the form that IS registrable */
const VARIANT_TO_KEEP = new Map<string, string>();
for (const g of BLOCKED_GROUPS) for (const v of g.block) VARIANT_TO_KEEP.set(v, g.keep);

/** Replace blocked variants with the registrable form (front-end suggestion). */
export function suggestCanonical(input: string): string {
    const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
    return [...seg.segment(input.replace(/\u{FE0F}/gu, ''))]
        .map(x => VARIANT_TO_KEEP.get(x.segment) ?? x.segment).join('');
}

const BLOCKED_REP = new Map<string, string>();
for (const g of BLOCKED_CONFUSABLE_GROUPS) for (const m of g) BLOCKED_REP.set(m, g[0]);

const WARN_LOOKUP = new Map<string, { others: string[]; severity: 'high' | 'medium' }>();
for (const g of WARN_CONFUSABLE_GROUPS) {
    for (const m of g.emoji) {
        WARN_LOOKUP.set(m, { others: g.emoji.filter((x) => x !== m), severity: g.severity });
    }
}

function clusters(canonical: string): string[] {
    const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
    return [...seg.segment(canonical)].map((s) => s.segment);
}

/**
 * Skeleton for the BLOCKED tier only. Two names sharing a skeleton are
 * indistinguishable on screen and only one may ever exist.
 */
export function skeletonOf(input: string): string {
    const r = normalizeEmojiName(input);
    if (!r.ok) throw new Error(`not a valid emoji name: ${r.reason}`);
    return clusters(r.canonical).map((c) => BLOCKED_REP.get(c) ?? c).join('');
}

/**
 * F-3 NOTE. The blocked list is enforced ON-CHAIN by the registrar's byte scan
 * (see assertCanonicalName), not by attestation — a compromised signer cannot
 * mint a blocked variant. These helpers remain for the FRONT END, so a user is
 * told "🙁 is not available, 😕 is the registrable form" before they ever pay
 * gas. Keep them in step with the contract's ranges.
 */
export function skeletonHash(input: string): bigint {
    return BigInt('0x' + createHash('sha256').update(Buffer.from(skeletonOf(input), 'utf-8')).digest('hex'));
}

/** True only for the imperceptible (blocked) tier. */
export function areConfusable(a: string, b: string): boolean {
    return skeletonOf(a) === skeletonOf(b);
}

export interface LookalikeWarning {
    /** position of the emoji within the name */
    index: number;
    emoji: string;
    /** other emoji a viewer might mistake it for */
    lookalikes: string[];
    severity: 'high' | 'medium';
}

/**
 * FRONT-END HOOK. Returns every look-alike risk in a name so the UI can show
 * "⚠ similar-looking emoji exist" next to it — at registration, on the profile
 * page, and anywhere a name is displayed to someone about to send funds.
 *
 * Returns [] for names with no known look-alikes.
 */
export function lookalikeWarnings(input: string): LookalikeWarning[] {
    const r = normalizeEmojiName(input);
    if (!r.ok) return [];
    const out: LookalikeWarning[] = [];
    clusters(r.canonical).forEach((c, index) => {
        const hit = WARN_LOOKUP.get(c);
        if (hit) out.push({ index, emoji: c, lookalikes: hit.others, severity: hit.severity });
    });
    return out;
}

/** Single risk level for a name — drives the badge the front end renders. */
export function spoofRisk(input: string): 'none' | 'medium' | 'high' {
    const w = lookalikeWarnings(input);
    if (w.some((x) => x.severity === 'high')) return 'high';
    if (w.length > 0) return 'medium';
    return 'none';
}

/**
 * Hash of the §5.1 policy, for on-chain publication via SetNormalizationPolicy
 * and one-way freezing via LockNormalizationPolicy.
 *
 * V7-21 (CRITICAL). The previous payload was `{version, blocked, warn}` — it
 * committed to the confusable TABLES and to nothing else. Proven empirically:
 * the V7 rewrite that made `🚀‍🚀🌈` and `A⃣D⃣I⃣D⃣A⃣S⃣` unregistrable produced a
 * BYTE-IDENTICAL policyHash, so a signer silently reverted to the old
 * segmentation would still verify against the locked on-chain hash. The inverse
 * was also wrong: adding a purely advisory WARN pair — front-end display data
 * that changes no name's validity — DID move the hash, so cosmetic UI edits were
 * frozen while the rules that decide which names exist were not.
 *
 * The payload now covers exactly what is normative, and nothing that is not.
 */
/**
 * V7-21c. sha256 of the committed namespace file, byte for byte.
 *
 * Deliberately hashes the RAW FILE rather than a re-serialisation of its parsed
 * contents: a re-serialisation would silently absorb a formatting change, and
 * the point is that this artifact is frozen.
 */
let _frozen: { sha256: string; codepoints: number; sequences: number } | null = null;
export function frozenTableFingerprint() {
    if (_frozen) return _frozen;
    // R25-N2: the read moved into frozenTableRaw(), shared with the accept-set —
    // same bytes, read once. The fileURLToPath rationale lives there.
    const raw = frozenTableRaw();
    const parsed = JSON.parse(raw) as { counts: { codepoints: number; sequences: number } };
    _frozen = {
        sha256: createHash('sha256').update(raw).digest('hex'),
        codepoints: parsed.counts.codepoints,
        sequences: parsed.counts.sequences,
    };
    return _frozen;
}

/**
 * R14-8. THE BEHAVIOURAL WITNESS — WHAT THE NORMALIZER *DOES*, NOT WHAT IT READS.
 *
 * `policyHash()` commits to the frozen emoji TABLE and to a prose description of
 * the rules. Neither is what the signer actually runs. The table is an INPUT to
 * `normalizeEmojiName`; a change to the function that alters its OUTPUT on the
 * same table leaves the table's sha256 untouched, and the `rules` object is a
 * hand-maintained label that nobody is forced to update.
 *
 * Demonstrated on this very repository, by reverting ONE line — `canonical =
 * restorePresentation(input.replace(VS16, ''))` back to the pre-V7-25 strip-only
 * form. That rewrites the canonical bytes, and therefore the NAME HASH, of the
 * 206 emoji that are Emoji but not Emoji_Presentation: `❤` goes from `2764-fe0f`
 * to `2764`. The accepted SET is untouched (`❤` is still valid; emoji-table.json
 * is not even read by the change), so:
 *
 *     frozenTableFingerprint()   ee0cd211…  ->  ee0cd211…   unchanged
 *     policyHash() payload sha   6240cae9…  ->  6240cae9…   BYTE-IDENTICAL
 *
 * A signer running the reverted normalizer would have verified clean against the
 * locked on-chain hash and issued names under a ruleset the chain believed it had
 * frozen. Same class of defect V7-21 and V7-21c each closed one layer of: a hash
 * that cannot see the change it exists to detect is worse than no hash, because
 * it is trusted. With the witness folded in, the same one-line revert moves it
 * (0162fd80… -> 0e34771b…) and moves `policyHash()` with it.
 *
 * So the payload now carries a digest over the normalizer's ANSWERS on a fixed
 * vector set. The vectors are chosen so that every normative decision the module
 * makes shows up in at least one of them:
 *
 *   - VS-16 canonicalisation, in both directions (present, absent, doubled)
 *   - skin-tone rejection, VS-15 rejection, invisible-character rejection
 *   - what counts as ONE unit: ZWJ families, flag pairs, keycaps, tag sequences
 *   - non-RGI ZWJ joins (must be REJECTED, which is what V7-2 changed)
 *   - the blocked-confusable classes and their designated survivors
 *   - the tier count that selects the price and is re-derived on chain
 *   - the length and unit-count bounds
 *   - the R8-10 raw-byte scan that mirrors assertCanonicalName
 *
 * R25-N1. THE LAST THREE OF THOSE LINES WERE A CLAIM, NOT A FACT.
 *
 * Four of the vectors were DEAD. The three "tier counting at the boundaries"
 * vectors were spelled with U+1F600 😀 and U+1F60C 😌, both blocked by R8-4, so
 * every one of them short-circuited at `confusable_variant` with count=0 and the
 * tier counter was never reached; and the "length bound" vector was 90 bytes
 * against a 110-byte cap. Measured by mutating a copy of this module and
 * recomputing:
 *
 *     MAX_NAME_BYTES  110 -> 111     policyHash BYTE-IDENTICAL
 *     MAX_EMOJI_COUNT   7 -> 8       policyHash BYTE-IDENTICAL
 *     MAX_EMOJI_COUNT   7 -> 6       policyHash BYTE-IDENTICAL
 *     delete the R8-10 byte scan     policyHash BYTE-IDENTICAL
 *
 * Each of those four changes which names are registrable. A signer running any
 * of them verified clean against the locked on-chain hash — the same defect
 * V7-21, V7-21c and R14-8 each closed one layer of, surviving inside the fix.
 * The vectors below now straddle every one of those bounds and all four
 * mutations move the hash. The over-fix control (a comment-only edit) does not.
 *
 * The vector LIST is itself part of the commitment (it is hashed in), so nobody
 * can weaken the witness by quietly dropping a case: removing one moves the hash
 * exactly as changing an answer does. That cuts both ways — an INERT vector is
 * invisible, so a vector that does not reach the rule it is captioned for is
 * worse than none. Before adding one, run it and check the `reason`.
 *
 * DO NOT reorder or edit this array to "tidy" it. Every edit is a policy change.
 */
const BEHAVIOUR_VECTORS: string[] = [
    // plain singles, and the blocked-confusable pair (survivor + blocked)
    '\u{1F606}', '\u{1F600}', '\u{1F642}',
    // the common case
    '\u{1F680}\u{1F319}',
    // VS-16: absent, present, doubled — all three must land on ONE canonical form
    '\u{26A1}', '\u{26A1}\u{FE0F}', '\u{26A1}\u{FE0F}\u{FE0F}',
    '\u{2764}', '\u{2764}\u{FE0F}',
    // VS-15 (text presentation) — rejected
    '\u{26A1}\u{FE0E}',
    // skin tone — rejected, not collapsed
    '\u{1F44D}', '\u{1F44D}\u{1F3FF}', '\u{1F44D}\u{1F3FB}\u{1F44D}',
    // ZWJ: an RGI family is ONE unit; a non-RGI join is rejected (V7-2)
    '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}',
    '\u{1F680}\u{200D}\u{1F680}',
    '\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}',
    // flag pair (one unit), and a lone regional indicator
    '\u{1F1EF}\u{1F1F5}', '\u{1F1EF}',
    // keycaps, both spellings
    '1\u{20E3}', '1\u{FE0F}\u{20E3}', '#\u{FE0F}\u{20E3}',
    // tag sequence (subdivision flag)
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}',
    // invisible / format characters — rejected
    '\u{1F680}\u{200B}\u{1F319}', '\u{1F680}\u{FEFF}', '\u{1F680}\u{2060}\u{1F319}',
    // non-emoji input — rejected
    'a', '1', ' ', '\u{1F680}a', '',
    // R25-N1. TIER COUNTING, ON SURVIVORS. These three vectors used to be
    // 1F600-1F602, 1F606..1F60C and 1F606..1F60D — and U+1F600 😀 and U+1F60C 😌
    // are BLOCKED confusables (R8-4), so all three short-circuited at
    // `confusable_variant` with count=0 and NEVER REACHED THE COUNTER. Measured
    // consequence: mutating MAX_EMOJI_COUNT 7->8 or 7->6 changed which names are
    // registrable and left this witness, and policyHash(), BYTE-IDENTICAL. The
    // docstring above claimed the witness covered "the tier count that selects
    // the price"; it did not.
    //
    // Survivors only, straddling the bound in both directions. All three are far
    // under MAX_NAME_BYTES (4, 28 and 32 canonical bytes), so the only rule that
    // can decide them is the unit-count bound.
    '\u{1F680}',                                                                  // 1 unit
    '\u{1F680}\u{1F319}\u{1F355}\u{1F3B8}\u{1F3C0}\u{1F308}\u{1F41D}',            // MAX_EMOJI_COUNT — accepted
    '\u{1F680}\u{1F319}\u{1F355}\u{1F3B8}\u{1F3C0}\u{1F308}\u{1F41D}\u{1F34E}',   // +1 — too_many_emoji
    // R25-N1. THE LENGTH BOUND, STRADDLED. This used to be five 👨‍👩‍👧 families =
    // 90 bytes against a 110-byte cap: 20 bytes of slack, so it witnessed nothing
    // about the bound and MAX_NAME_BYTES 110->111 left the hash byte-identical.
    //
    // Both of these are SIX units, so they clear MAX_EMOJI_COUNT and can only be
    // decided by the byte cap, and both are built from real registrable units:
    //   4x 👨‍👩‍👧‍👦 (25 bytes each = 100) + 🚀 (4) + ❤️ (3+3)      = 110 -> accepted
    //   4x 👨‍👩‍👧‍👦 (25 bytes each = 100) + 🚀 (4) + 1️⃣ (1+3+3)    = 111 -> too_long
    // Their VS-16-stripped lengths are 107 and 108, both under the cap, so the
    // R25-N3 precondition cannot preempt either — the real bound decides them.
    '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'.repeat(4)
        + '\u{1F680}\u{2764}\u{FE0F}',
    '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'.repeat(4)
        + '\u{1F680}1\u{FE0F}\u{20E3}',
    // R25-N1. THE R8-10 BYTE SCAN. 😶‍🌫️ FACE IN CLOUDS is an accepted RGI cluster
    // whose BASE U+1F636 😶 is blocked by R8-4, so no cluster lookup sees it and
    // it is refused only by the raw-byte walk that mirrors assertCanonicalName.
    // It is the one sequence out of 2,056 in that position. Deleting the scan
    // left the witness byte-identical; with this vector the deletion moves it.
    '\u{1F636}\u{200D}\u{1F32B}\u{FE0F}',
];

export function behaviourWitness(): { vectors: number; sha256: string } {
    const lines = BEHAVIOUR_VECTORS.map((v) => {
        const r = normalizeEmojiName(v);
        const cps = (s: string) => [...s].map((c) => c.codePointAt(0)!.toString(16)).join('-');
        // The ANSWER, fully: accept/reject, the canonical bytes, the tier, and the
        // reason. `suggestion` is deliberately included — it is the registrable
        // form the front end offers in place of a blocked confusable, so it is
        // part of what the ruleset decides, not cosmetics.
        return r.ok
            ? `${cps(v)}|ok|${cps(r.canonical)}|${r.emojiCount}`
            : `${cps(v)}|no|${r.reason}|${r.suggestion ? cps(r.suggestion) : ''}`;
    });
    return {
        vectors: BEHAVIOUR_VECTORS.length,
        sha256: createHash('sha256').update(lines.join('\n')).digest('hex'),
    };
}

export function policyHash(): bigint {
    const payload = JSON.stringify({
        specVersion: 9,   // R14-8: the payload gained the behavioural witness
        rules: {
            skinTone: 'reject',
            vs16: 'canonicalise-to-present',   // V7-25
            vs15: 'reject',
            forbiddenInvisible: FORBIDDEN_INVISIBLE.source,
            segmentation: 'Intl.Segmenter/grapheme',
            clusterValidity: 'Unicode RGI_Emoji (VS-16 restored before test)',
        },
        // V7-21c. THE FROZEN TABLE, not a runtime enumeration.
        //
        // This used to be emojiTableFingerprint(), which asked the host's ICU
        // tables at call time. That made the published policy a function of the
        // ENVIRONMENT rather than of this repository, with two consequences —
        // a Node upgrade could move the hash with no source change, and, far
        // worse, a change to a RULE could leave the hash byte-identical, because
        // the enumeration was derived from the very predicates the rule defines.
        // A hash that cannot see the change it exists to detect is worse than no
        // hash, because it is trusted.
        //
        // wrappers/emoji-table.json is committed repo data, regenerated only by
        // scripts/freeze-emoji-table.ts. The chain now commits to that artifact.
        // `npx tsx scripts/freeze-emoji-table.ts --check` fails CI on drift.
        emojiTable: frozenTableFingerprint(),
        // R14-8. WHAT THE NORMALIZER DOES, not just what it reads.
        //
        // Everything above this line is an INPUT to `normalizeEmojiName` or a
        // hand-written description of it. A change to the function that alters its
        // OUTPUT on the same table moved neither — proven by deleting the VS-16
        // re-insertion pass, which rewrites the canonical form of 206 emoji and
        // left this hash byte-identical, because the accepted SET is unchanged and
        // only the canonical spelling within it moves.
        //
        // This is a digest over the normalizer's answers on a fixed vector set
        // (see BEHAVIOUR_VECTORS). It makes the on-chain commitment a commitment
        // to BEHAVIOUR, which is what "which ruleset the signer is authorised to
        // apply" was always supposed to mean.
        behaviour: behaviourWitness(),
        // the blocked-confusable classes and their designated survivors
        blocked: BLOCKED_GROUPS.map((g) => ({ keep: g.keep, block: g.block })),
        // NOTE: WARN_CONFUSABLE_GROUPS is deliberately EXCLUDED. It is advisory
        // front-end data; freezing it one-way would block adding a warning for a
        // newly-noticed look-alike, which is a safety regression, not a
        // commitment.
    });
    return BigInt('0x' + createHash('sha256').update(payload).digest('hex'));
}
