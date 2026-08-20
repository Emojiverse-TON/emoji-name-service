// antispoof.ts — the ANTI-PHISHING LAYER.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHY THIS IS A SEPARATE FILE, AND WHY THAT MATTERS
//
// `normalization.ts` is the §5.1 spec. It decides which names EXIST. Names are
// content-hashed, `policyHash()` publishes it on chain, and
// `LockNormalizationPolicy()` freezes it one-way. Every rule in there is
// therefore PERMANENT and unfixable after the first mainnet mint.
//
// This file decides which names are RISKY. Nothing here blocks a registration,
// nothing here feeds `policyHash()`, and nothing here changes a name's hash. It
// is advisory, versioned, and deliberately free to evolve — because the set of
// things that look alike is a moving target (new emoji ship every year, and
// vendors redraw existing ones), and a moving target must never be welded to an
// immutable namespace.
//
// That split is the whole design. Anything that must be permanent goes in
// normalization.ts. Anything that must be able to improve goes here.
// ─────────────────────────────────────────────────────────────────────────────
//
// THE THREAT
//
// A user is about to send funds to an emoji name. The attacker's goal is a
// DIFFERENT name that the user believes is the RIGHT name. In a script-based
// namespace this is the classic homograph problem and UTS-39 solves it with a
// confusables table and a "skeleton" function. Emoji have no scripts to mix, so
// UTS-39 does not apply directly — but its central idea does: collapse every
// visually-equivalent character to one representative, and two strings that
// share a skeleton are mutually spoofable.
//
// Emoji confusability is overwhelmingly ATTRIBUTE-STRUCTURED. Unicode names the
// families systematically, so the same drawing with one attribute changed is
// detectable from the CLDR short name:
//
//     "red circle"  / "blue circle"          -> colour attribute
//     "up arrow"    / "down arrow"           -> direction attribute
//     "green book"  / "blue book"            -> colour attribute
//     "small orange diamond" / "orange diamond" -> size attribute
//
// That is what `confusableSkeleton()` computes. It is derived, not curated, so
// it covers families nobody thought to hand-list — and it stays correct as new
// emoji arrive, because new members of a family get named the same way.
//
// Measured on the V7 namespace (scripts/confusability-matrix.ts):
//   ❤️💙 has  99 visually-adjacent registrable neighbours
//   ⬆️⬇️ has  99
//   🔴🔵 has  80
//   🟥🟦 has  48
//   🚀🌙 has   0   <- an unrelated-object name is intrinsically safe
//
// That last line is the most useful thing this module can tell a user.

import emojiData from 'unicode-emoji-json';
import { normalizeEmojiName, WARN_CONFUSABLE_GROUPS } from './normalization';

/** Bump when the classification changes. Advisory only — never frozen on chain. */
// R25-N4/N5: the send-time gate now consults the declared WARN groups, and
// `block` no longer fires on colour or direction alone.
export const ANTISPOOF_VERSION = 2;

// ---------------------------------------------------------------------------
// Attribute vocabularies — the axes along which emoji families vary.
// ---------------------------------------------------------------------------

const AXES: Record<string, string[]> = {
    colour: ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'brown', 'black', 'white',
        'grey', 'gray', 'pink', 'light'],
    // Gender/role triads are the largest uncovered cluster in the namespace:
    // 🧑‍⚕️ / 👨‍⚕️ / 👩‍⚕️ are the same drawing with the figure swapped, and CLDR
    // names them "health worker" / "man health worker" / "woman health worker".
    // Measured at 232 registrable names across 88 families with zero coverage.
    gender: ['man', 'woman', 'men', 'women', 'male', 'female', 'person', 'people', 'boy', 'girl'],
    direction: ['up', 'down', 'left', 'right', 'upper', 'lower', 'north', 'south', 'east', 'west',
        'clockwise', 'counterclockwise', 'upwards', 'downwards', 'leftwards', 'rightwards',
        'top', 'bottom'],
    number: ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
        'eleven', 'twelve', 'thirty'],
    size: ['small', 'large', 'medium', 'heavy', 'thin', 'wide'],
};

const ALL_ATTRIBUTE_TOKENS = new Set(Object.values(AXES).flat());

const stripVS16 = (s: string) => s.replace(/\u{FE0F}/gu, '');

function nameTokens(name: string): string[] {
    return name.toLowerCase().replace(/[^a-z0-9 -]/g, ' ').split(/[\s-]+/).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Build the family index once, from CLDR names, over the registrable set only.
// ---------------------------------------------------------------------------

interface Family { key: string; axes: string[]; members: string[] }

/**
 * Classes the CLDR-name derivation cannot reach, because their names share no
 * attribute token — but which are visually one shape at wallet size.
 *
 * Curated data belongs HERE, in the evolvable layer, never in the frozen §5.1
 * spec. Adding a class costs nothing and breaks nothing.
 */
const SHAPE_FAMILIES: { key: string; axes: string[]; members: string[] }[] = [
    // 36 registrable names that are all a coloured box with unreadable text at 16px
    { key: 'squared button', axes: ['glyph'],
      members: [...'🆎🆑🆒🆓🆔🆕🆖🆗🆘🆙🆚🈁🈂🈚🈯🈲🈳🈴🈵🈶🈷🈸🈹🈺🉐🉑🅰🅱🅾🅿'] },
    // 1px-stroke line glyphs, indistinguishable as a family at small size
    { key: 'zodiac sign', axes: ['glyph'],
      members: [...'♈♉♊♋♌♍♎♏♐♑♒♓⛎'] },
    // the shared red annulus is most of the ink; the pictogram inside is not
    { key: 'prohibition circle', axes: ['glyph'],
      members: [...'🚫🚭🚯🚱🚳🚷📵🔞⛔'] },
    // pure mirror pairs — reflection is the ONLY difference
    { key: 'mirror pair · moon face', axes: ['mirror'], members: [...'🌛🌜'] },
    { key: 'mirror pair · magnifier', axes: ['mirror'], members: [...'🔍🔎'] },
    { key: 'mirror pair · arrows circle', axes: ['mirror'], members: [...'🔃🔄'] },
    { key: 'mirror pair · track skip', axes: ['mirror'], members: [...'⏭⏮'] },
    // timer-adjacent faces the clock block deliberately left out
    { key: 'timepiece', axes: ['glyph'], members: [...'⏱⏲⏰🕰'] },
    // PERSON BASES. Stripping the gender token from "person"/"man"/"woman"
    // leaves nothing, so the name derivation cannot cluster these — but they are
    // the root of the largest confusable cluster in the namespace. Naming them
    // here makes every ZWJ role triad collapse automatically, because
    // renderSkeleton decomposes 🧑‍⚕️ to 🧑 + ⚕ and then maps the base.
    { key: 'person base', axes: ['gender'], members: [...'🧑👨👩'] },
    { key: 'child base', axes: ['gender'], members: [...'🧒👦👧'] },
    { key: 'older person base', axes: ['gender'], members: [...'🧓👴👵'] },

    // ---- block-grade classes from the round-3 measurement -------------------
    // Each is one silhouette whose only differentiator falls below the ~14px
    // glyph budget of a wallet row, so a warning cannot help — but blocking them
    // would delete real namespace, so they are DETECTED here instead.
    //
    // WARN already covers the ten flat-colour hearts; these are the same red
    // heart with a <=3px ornament (ring, sparkle, arrow, ribbon, second heart).
    { key: 'decorative heart', axes: ['ornament'], members: [...'💓💗💖💞💕💘💝❣💟'] },
    { key: 'radial starburst', axes: ['spokes'], members: [...'✳✴❇❄🔯✡💠'] },
    { key: 'letter mark', axes: ['glyph'], members: [...'™®©ℹⓂ〽'] },
    { key: 'medal', axes: ['metal'], members: [...'🥇🥈🥉🎖🏅'] },
    { key: 'speaker volume', axes: ['wave count'], members: [...'🔈🔉🔊🔇'] },
    { key: 'mailbox state', axes: ['lid', 'flag'], members: [...'📪📫📬📭'] },
    { key: 'globe', axes: ['continent'], members: [...'🌍🌎🌏'] },
    { key: 'chick stage', axes: ['shell'], members: [...'🐣🐤🐥'] },
    { key: 'see-hear-speak monkey', axes: ['hand position'], members: [...'🙈🙉🙊'] },
    // R26-REVIEW. `axes: ['direction']` was wrong and the R26-N5 downgrade acted on
    // it: ▶ vs ⏩ differ by the NUMBER OF TRIANGLES, not by which way they point, so
    // the gate both mislabelled the difference and dropped block -> warn on a family
    // the comment at the head of this table calls sub-pixel ("one silhouette whose
    // only differentiator falls below the ~14px glyph budget of a wallet row, so a
    // warning cannot help"). Adding `glyph` restores block, the same way the union
    // with the curated axes already restores it for 🔍/🔎.
    { key: 'media button', axes: ['direction', 'glyph'], members: [...'⏩⏪▶◀⏫⏬'] },
    // V7-27 moved the moon mirror pairs into the TVM block, so 🌒/🌘, 🌓/🌗 and
    // 🌔/🌖 are PREVENTED rather than detected. No entry needed here — and if one
    // were added it would filter itself out, since the blocked halves are no
    // longer registrable.
];

/**
 * ZWJ COMPONENT families. These are the modifier halves of a ZWJ sequence, and
 * renderSkeleton decomposes a sequence into its parts — so naming the components
 * makes every sequence built on them collapse. Hair swatches are ~4px of a head.
 */
const COMPONENT_FAMILIES: { key: string; axes: string[]; members: string[] }[] = [
    { key: 'hair component', axes: ['colour', 'style'], members: [...'🦰🦱🦳🦲'] },
    { key: 'gender sign', axes: ['gender'], members: [...'♂♀'] },
];

const CHAR_TO_FAMILY = new Map<string, Family>();
const FAMILIES: Family[] = [];

(function buildIndex() {
    const entries: { emoji: string; tokens: string[] }[] = [];
    for (const [raw, meta] of Object.entries(emojiData as Record<string, any>)) {
        const emoji = stripVS16(raw);
        if (!normalizeEmojiName(emoji).ok) continue;      // only the registrable set
        entries.push({ emoji, tokens: nameTokens(meta.name as string) });
    }

    const buckets = new Map<string, { members: string[]; axes: Set<string> }>();
    for (const e of entries) {
        const present = e.tokens.filter((t) => ALL_ATTRIBUTE_TOKENS.has(t));
        if (present.length === 0) continue;               // no varying attribute -> no family
        const skeleton = e.tokens.filter((t) => !ALL_ATTRIBUTE_TOKENS.has(t)).join(' ');
        if (!skeleton) continue;                          // name was ONLY attributes
        const axes = new Set<string>();
        for (const [axis, vocab] of Object.entries(AXES)) {
            if (present.some((t) => vocab.includes(t))) axes.add(axis);
        }
        const b = buckets.get(skeleton) ?? { members: [], axes: new Set<string>() };
        b.members.push(e.emoji);
        for (const a of axes) b.axes.add(a);
        buckets.set(skeleton, b);
    }

    for (const [key, b] of buckets) {
        if (b.members.length < 2) continue;               // a family of one is not confusable
        const fam: Family = { key, axes: [...b.axes].sort(), members: [...new Set(b.members)].sort() };
        FAMILIES.push(fam);
        for (const m of fam.members) CHAR_TO_FAMILY.set(m, fam);
    }

    // Curated classes the name derivation cannot reach. Registrable members only,
    // and never overwrite a derived family.
    for (const sf of [...SHAPE_FAMILIES, ...COMPONENT_FAMILIES]) {
        // R25-N5. WHERE A DERIVED FAMILY WON, THE CURATED AXIS IS STILL TRUER.
        //
        // Since R25-N5 the AXIS decides whether the send-time gate blocks or
        // warns, so an axis that is merely wrong is now a wrong answer, not a
        // wrong label. 🔍/🔎 is CLDR-named "magnifying glass tilted left/right",
        // so the derivation buckets it under `direction` and the gate would
        // downgrade it to a warning — but it is a pure MIRROR pair, which is
        // precisely why somebody curated it here. Same for 🆙, whose derived
        // "button" family reads `direction` and hides `glyph`.
        //
        // Union the curated axis into the derived family instead of discarding
        // it. The derived family stays the collision key; only its description
        // of itself gets more honest. Measured: 3 members across 2 families.
        for (const m of sf.members) {
            const existing = CHAR_TO_FAMILY.get(m);
            if (!existing) continue;
            for (const a of sf.axes) if (!existing.axes.includes(a)) existing.axes.push(a);
            existing.axes.sort();
        }
        // Component families (hair swatches, gender signs) are ZWJ PARTS and are
        // not registrable standalone — but renderSkeleton decomposes sequences
        // into exactly these parts, so they must be indexed anyway.
        const isComponent = COMPONENT_FAMILIES.includes(sf as any);
        const members = sf.members.filter((m) =>
            (isComponent || normalizeEmojiName(m).ok) && !CHAR_TO_FAMILY.has(m));
        if (members.length < 2) continue;
        const fam: Family = { key: sf.key, axes: sf.axes, members: members.sort() };
        FAMILIES.push(fam);
        for (const m of fam.members) CHAR_TO_FAMILY.set(m, fam);
    }
})();

/** Every derived confusable family, for inspection and for the metrics report. */
export function confusableFamilies(): Family[] {
    return FAMILIES.map((f) => ({ ...f }));
}

// ---------------------------------------------------------------------------
// R25-N4 — THE DECLARED LOOK-ALIKES, WIRED IN.
//
// THE DEFECT. Everything above keys on CHAR_TO_FAMILY, which is built from CLDR
// names and a curated shape list — both indexed per CODEPOINT. A flag is a
// REGIONAL-INDICATOR PAIR, two codepoints that carry no CLDR name of their own,
// so no flag is in any family. Measured: `assessSpoofRisk('🇹🇩')` returns band
// `clean` with 0 neighbours, and `sendTimeWarning('🇷🇴', {registeredNames:['🇹🇩']})`
// returns NULL — no warning at all — while normalization.ts declares 🇹🇩/🇷🇴 a
// `high` look-alike pair with the comment "Flags are the highest real-world risk".
//
// Over the 175 pairs WARN_CONFUSABLE_GROUPS declares, 57 were invisible to the
// send-time gate, and ALL TEN of the `high`-severity flag pairs were among them:
// 🇹🇩/🇷🇴  🇮🇩/🇲🇨  🇮🇩/🇵🇱  🇲🇨/🇵🇱  🇳🇱/🇱🇺  🇮🇪/🇨🇮  🇦🇺/🇳🇿  🇸🇮/🇸🇰  🇸🇮/🇷🇺  🇸🇰/🇷🇺.
// The project declared the risk in one file and shipped a gate that could not
// see it. This is the file that is allowed to change, so the wiring goes here.
//
// THE FIX. Reuse the declared data — do NOT build a second table, or the two
// drift. The one change that makes it work is that this skeleton maps GRAPHEME
// CLUSTERS, not codepoints: 🇹🇩 is one cluster and two codepoints, which is the
// exact reason the per-codepoint index could never reach it.
//
// Groups are merged transitively (union-find) because members recur across
// groups — ⭐ is in both {⭐,🌟} and {⭐,🌟,✨,💫} — and a first-wins map would
// split one visual class into two skeletons that never collide.
// ---------------------------------------------------------------------------

const DECLARED_REP = new Map<string, string>();
const DECLARED_SEVERITY = new Map<string, 'high' | 'medium'>();

(function buildDeclaredIndex() {
    const parent = new Map<string, string>();
    const find = (x: string): string => {
        let r = x;
        while (parent.get(r) !== r) r = parent.get(r)!;
        while (parent.get(x) !== r) { const n = parent.get(x)!; parent.set(x, r); x = n; }
        return r;
    };
    const add = (x: string) => { if (!parent.has(x)) parent.set(x, x); };

    const severityOf = new Map<string, 'high' | 'medium'>();
    for (const g of WARN_CONFUSABLE_GROUPS) {
        const members = g.emoji.map(stripVS16);
        for (const m of members) add(m);
        for (const m of members.slice(1)) parent.set(find(m), find(members[0]));
        for (const m of members) if (g.severity === 'high') severityOf.set(m, 'high');
    }
    for (const m of parent.keys()) {
        const root = find(m);
        DECLARED_REP.set(m, root);
        // a component takes the STRONGEST severity any of its groups declared —
        // ❤ is `high` in the ten-heart group, so the whole heart component is
        if (severityOf.get(m) === 'high') DECLARED_SEVERITY.set(root, 'high');
    }
    for (const root of new Set(DECLARED_REP.values())) {
        if (!DECLARED_SEVERITY.has(root)) DECLARED_SEVERITY.set(root, 'medium');
    }
})();

/**
 * Collapse each grapheme CLUSTER to the representative of the look-alike group
 * normalization.ts declares for it. Two names sharing this skeleton are a
 * declared look-alike pair — the relationship the per-codepoint family index
 * structurally cannot see.
 */
export function declaredLookalikeSkeleton(input: string): string {
    const r = normalizeEmojiName(input);
    const canonical = r.ok ? r.canonical : input;
    const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
    return [...seg.segment(canonical)]
        .map((s) => { const c = stripVS16(s.segment); return DECLARED_REP.get(c) ?? c; })
        .join('');
}

/** Strongest severity any cluster of this name carries in the declared groups. */
function declaredSeverity(input: string): 'high' | 'medium' {
    const r = normalizeEmojiName(input);
    const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
    let sev: 'high' | 'medium' = 'medium';
    for (const s of seg.segment(r.ok ? r.canonical : input)) {
        const rep = DECLARED_REP.get(stripVS16(s.segment));
        if (rep && DECLARED_SEVERITY.get(rep) === 'high') sev = 'high';
    }
    return sev;
}

// ---------------------------------------------------------------------------
// Skeleton — the collision key. UTS-39's idea, adapted to emoji families.
// ---------------------------------------------------------------------------

/**
 * Collapse every character to its family representative. Two names sharing a
 * skeleton are mutually spoofable: one is reachable from the other by changing
 * only attributes a user cannot reliably read at wallet size.
 *
 * This is the function an indexer should key on. It is NOT a validity rule —
 * a skeleton collision does not make a name invalid, it makes it *reportable*.
 */
export function confusableSkeleton(input: string): string {
    const r = normalizeEmojiName(input);
    // V7-25: the canonical form now CARRIES VS-16 where presentation requires it,
    // but the family index is keyed on bare codepoints. Strip before mapping or
    // ❤️ (base + selector) would never collapse into the heart family while 💙
    // (no selector) would — silently breaking every text-presentation family.
    const canonical = stripVS16(r.ok ? r.canonical : input);
    return [...canonical].map((ch) => CHAR_TO_FAMILY.get(ch)?.members[0] ?? ch).join('');
}

/** True when two names collapse to the same skeleton. */
export function areSpoofable(a: string, b: string): boolean {
    return confusableSkeleton(a) === confusableSkeleton(b);
}

/**
 * How many DISTINCT registrable names are visually adjacent to this one — the
 * size of its impersonation surface. This is the single most communicative
 * number to put in front of a buyer.
 */
export function neighbourCount(input: string): number {
    const r = normalizeEmojiName(input);
    if (!r.ok) return 0;
    let total = 1;
    for (const ch of stripVS16(r.canonical)) {
        const fam = CHAR_TO_FAMILY.get(ch);
        total *= fam ? fam.members.length : 1;
    }
    return total - 1;   // exclude the name itself
}

/** Enumerate the impersonation surface. Capped, because it can be large. */
export function confusableNeighbours(input: string, limit = 200): string[] {
    const r = normalizeEmojiName(input);
    if (!r.ok) return [];
    let variants: string[] = [''];
    for (const ch of stripVS16(r.canonical)) {
        const options = CHAR_TO_FAMILY.get(ch)?.members ?? [ch];
        const next: string[] = [];
        for (const prefix of variants) {
            for (const o of options) {
                next.push(prefix + o);
                if (next.length > limit * 4) break;
            }
        }
        variants = next;
    }
    return variants.filter((v) => v !== stripVS16(r.canonical)).slice(0, limit);
}

// ---------------------------------------------------------------------------
// Risk scoring — what the UI renders.
// ---------------------------------------------------------------------------

export type RiskBand = 'clean' | 'low' | 'elevated' | 'high';

export interface SpoofAssessment {
    /** 0 (nothing looks like this) .. 100 (dense confusable neighbourhood) */
    score: number;
    band: RiskBand;
    /** how many registrable names are visually adjacent */
    neighbours: number;
    /** per-position detail, for a UI that wants to point at the risky character */
    positions: { index: number; emoji: string; family: string | null; alternatives: number }[];
    /** plain-language reasons, safe to show a user verbatim */
    reasons: string[];
}

/**
 * Assess one name. Deliberately returns a BAND rather than a boolean: the honest
 * answer for most names is "some risk", and a binary safe/unsafe flag trains
 * users to ignore it.
 */
export function assessSpoofRisk(input: string): SpoofAssessment {
    const r = normalizeEmojiName(input);
    if (!r.ok) {
        return { score: 0, band: 'clean', neighbours: 0, positions: [], reasons: ['not a valid name'] };
    }
    const positions = [...stripVS16(r.canonical)].map((emoji, index) => {
        const fam = CHAR_TO_FAMILY.get(emoji);
        return { index, emoji, family: fam?.key ?? null, alternatives: fam ? fam.members.length - 1 : 0 };
    });
    const neighbours = neighbourCount(input);
    const risky = positions.filter((p) => p.alternatives > 0);

    // Log-scaled: 0 neighbours = 0, 1 = ~17, 10 = ~50, 100 = ~83, 1000+ = 100.
    const score = neighbours === 0 ? 0 : Math.min(100, Math.round((Math.log10(neighbours + 1) / 3) * 100));
    const band: RiskBand = score === 0 ? 'clean' : score < 35 ? 'low' : score < 70 ? 'elevated' : 'high';

    const reasons: string[] = [];
    if (neighbours === 0) {
        reasons.push('No registrable emoji looks like any character in this name.');
    } else {
        reasons.push(`${neighbours} other registrable name${neighbours === 1 ? '' : 's'} could be mistaken for this one.`);
        for (const p of risky.slice(0, 4)) {
            const fam = CHAR_TO_FAMILY.get(p.emoji)!;
            const others = fam.members.filter((m) => m !== p.emoji).slice(0, 6).join(' ');
            reasons.push(`Position ${p.index + 1} (${p.emoji}) belongs to the "${fam.key}" family, which varies by ${fam.axes.join(' and ')}: ${others}`);
        }
    }
    return { score, band, neighbours, positions, reasons };
}

// ---------------------------------------------------------------------------
// Registry-aware checks — the highest-value defence, and the cheapest.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Render skeleton — what the name looks like when the FONT disagrees with us.
//
// The attribute skeleton above catches SUBSTITUTION. It does not catch two other
// classes, both confirmed reachable:
//
//   LIGATURE TWINS. ‼ (U+203C) is one registrable emoji that draws as two
//   exclamation marks. So `‼🚀` is a 2-emoji Legendary (20 GRAM) that is
//   pixel-identical to `❗❗🚀`, a 3-emoji Epic (15 GRAM). Same for ⁉ / ❗❓.
//
//   ZWJ FALLBACK TWINS. An RGI ZWJ sequence is ONE priced unit, but a font that
//   lacks that specific ligature renders it as its components. `👨‍👩‍👧🚀` is a
//   2-emoji Legendary at 20 GRAM; `👨👩👧🚀` is a 4-emoji Rare at 5 GRAM — a 4x
//   cheaper twin that is identical on any device without the family glyph.
//   Measured: every RGI ZWJ sequence has a registrable un-joined twin at a lower
//   tier.
//
// Both collapse under one idea: normalise to the sequence of glyphs a font might
// actually draw, then attribute-collapse that.
// ---------------------------------------------------------------------------

/** Codepoints that are a single emoji but draw as several glyphs. */
const LIGATURES: Record<string, string> = {
    '‼': '❗❗',        // ‼  -> ❗❗
    '⁉': '❗❓',        // ⁉  -> ❗❓
};

/**
 * Decompose to the glyph sequence a font might draw, then collapse attributes.
 * Two names sharing a render skeleton are identical on *some* device, even if
 * they differ on yours.
 */
export function renderSkeleton(input: string): string {
    const r = normalizeEmojiName(input);
    const canonical = stripVS16(r.ok ? r.canonical : input);   // V7-25
    let out = '';
    for (const ch of canonical) {
        const cp = ch.codePointAt(0)!;
        if (ch === '‍') continue;                          // ZWJ: the ligature may not exist
        // GENDER SIGNS. 🏃 / 🏃‍♂️ / 🏃‍♀️ are the same running figure with a ~3px
        // marker appended. Mapping ♂ and ♀ to one representative makes the two
        // gendered forms collide but leaves the BARE form distinct, which is the
        // pair a user is most likely to confuse. Drop the marker entirely.
        if (ch === '♂' || ch === '♀') continue;
        // TAG CHARACTERS. Subdivision flags are 🏴 plus an invisible tag sequence.
        // Wherever tag sequences are unsupported — which is most places outside
        // the major vendors — every one of them draws as a bare black flag. Drop
        // the tags and they all collapse to 🏴, which is what the user sees.
        if (cp >= 0xe0020 && cp <= 0xe007f) continue;
        out += LIGATURES[ch] ?? ch;
    }
    return [...out].map((ch) => CHAR_TO_FAMILY.get(ch)?.members[0] ?? ch).join('');
}

export type Relationship =
    | 'skeleton-collision'      // one confusable substitution away
    | 'render-collision'        // identical once the font falls back
    | 'transposition'           // same characters, different order
    | 'declared-lookalike'      // R25-N4: a pair WARN_CONFUSABLE_GROUPS names
    | 'prefix'                  // one name starts with the other
    | 'suffix';                 // one name ends with the other

export interface ImpersonationHit {
    registered: string;
    skeleton: string;
    relationship: Relationship;
    /**
     * R25-N5. Which attribute axes the two names differ on. This is what decides
     * whether the send-time gate blocks or warns, so it has to travel with the
     * hit rather than be recomputed from a message string.
     */
    axes?: string[];
    /** For 'declared-lookalike': the severity normalization.ts assigned the pair. */
    severity?: 'high' | 'medium';
}

/**
 * R25-N5 — AXES A USER CAN ACTUALLY READ AT WALLET SIZE.
 *
 * Colour and direction are ORTHOGONAL to shape: they survive downscaling to
 * 16px intact, because they are carried by hue and by gross orientation rather
 * than by fine detail. ❤️ next to 💙, or ⬆️ next to ⬇️, is a distinction any
 * sighted user resolves instantly. Every other axis in the index — mirror,
 * ornament, glyph, spokes, metal, lid, shell, wave count, gender, size, number
 * — is a shape difference measured in a handful of pixels, which is what R8-4
 * established as the blocking threshold.
 *
 * So a skeleton collision on colour or direction alone is a `warn`, not a
 * `block`. See sendTimeWarning for the measured false-positive rate this fixes.
 */
const VISIBLE_AXES = new Set(['colour', 'direction']);

/** The union of family axes at the positions where two colliding names differ. */
function collidingAxes(a: string, b: string): string[] {
    const canon = (s: string) => { const r = normalizeEmojiName(s); return stripVS16(r.ok ? r.canonical : s); };
    // confusableSkeleton maps one representative per CHARACTER, so two names
    // that share a skeleton necessarily have the same character count and this
    // positional walk is well defined.
    const A = [...canon(a)], B = [...canon(b)];
    const axes = new Set<string>();
    for (let i = 0; i < Math.min(A.length, B.length); i++) {
        if (A[i] === B[i]) continue;
        for (const ax of CHAR_TO_FAMILY.get(A[i])?.axes ?? []) axes.add(ax);
        for (const ax of CHAR_TO_FAMILY.get(B[i])?.axes ?? []) axes.add(ax);
    }
    return [...axes].sort();
}

/**
 * Does `candidate` impersonate anything already registered?
 *
 * THIS is where the real protection lives. Blocking confusable characters
 * destroys namespace permanently and still cannot cover everything. Detecting
 * that a NEW name collides with an EXISTING valuable one costs nothing, damages
 * nothing, and is reversible — and it catches families nobody hand-listed.
 *
 * Run it at registration (warn the buyer, and flag for review if the collision
 * target is high-value) and at SEND time (warn the payer, which is the moment
 * that actually protects funds).
 */
export function findImpersonations(candidate: string, registered: Iterable<string>): ImpersonationHit[] {
    const canon = normalizeEmojiName(candidate);
    const self = canon.ok ? canon.canonical : candidate;
    const skel = confusableSkeleton(candidate);
    const rend = renderSkeleton(candidate);
    const decl = declaredLookalikeSkeleton(candidate);
    const selfChars = [...self].sort().join('');

    const hits: ImpersonationHit[] = [];
    for (const name of registered) {
        const c = normalizeEmojiName(name);
        const other = c.ok ? c.canonical : name;
        if (other === self) continue;

        // Ordered strongest-first; report ONE relationship per registered name so
        // a UI can lead with the most alarming true statement.
        if (confusableSkeleton(other) === skel) {
            hits.push({ registered: other, skeleton: skel, relationship: 'skeleton-collision',
                        axes: collidingAxes(candidate, other) });
            continue;
        }
        if (renderSkeleton(other) === rend) {
            hits.push({ registered: other, skeleton: rend, relationship: 'render-collision' });
            continue;
        }
        if ([...other].sort().join('') === selfChars) {
            hits.push({ registered: other, skeleton: skel, relationship: 'transposition' });
            continue;
        }
        // R25-N4. The declared pairs. Ranked BELOW a pixel collision (a declared
        // pair is "similar", a skeleton collision is "the same drawing") and
        // ABOVE prefix/suffix (a declared 🇹🇩/🇷🇴 is far stronger evidence of
        // intent than two names sharing a leading emoji).
        if (declaredLookalikeSkeleton(other) === decl) {
            hits.push({ registered: other, skeleton: decl, relationship: 'declared-lookalike',
                        severity: declaredSeverity(candidate) === 'high' || declaredSeverity(other) === 'high'
                            ? 'high' : 'medium' });
            continue;
        }
        // Padding attacks. The tier ladder is INVERTED against value — a 2-emoji
        // name costs 20 GRAM and a 7-emoji one 1.5 — so appending junk to a
        // valuable short name is the CHEAPEST impersonation in the system, and a
        // truncated wallet row shows the shared prefix.
        const rs = renderSkeleton(other);
        if (rs !== rend && (rend.startsWith(rs) || rs.startsWith(rend))) {
            hits.push({ registered: other, skeleton: rs, relationship: 'prefix' });
            continue;
        }
        if (rs !== rend && (rend.endsWith(rs) || rs.endsWith(rend))) {
            hits.push({ registered: other, skeleton: rs, relationship: 'suffix' });
        }
    }
    return hits;
}

/** Human-readable, safe to show a user verbatim. */
export function explainRelationship(hit: ImpersonationHit): string {
    switch (hit.relationship) {
        case 'skeleton-collision': {
            // R25-N5: name the ACTUAL axes. The old sentence said "colour,
            // direction or size" for every collision, so a user shown it for
            // 💓 vs 💗 (a 3px ornament) read the same words as one shown it for
            // ❤️ vs 💙 — and learned to discount both. The axes are on the hit.
            const ax = hit.axes?.length ? hit.axes.join(' and ') : 'a single attribute';
            return `visually almost identical to ${hit.registered} — they differ only by ${ax}`;
        }
        case 'declared-lookalike':
            return `is a known look-alike of ${hit.registered}`
                + (hit.severity === 'high' ? ', a pair that is hard to tell apart at wallet size' : '');
        case 'render-collision':
            return `renders identically to ${hit.registered} on devices whose font lacks the combined glyph`;
        case 'transposition':
            return `uses exactly the same emoji as ${hit.registered}, in a different order`;
        case 'prefix':
            return `starts with ${hit.registered}, which is a different registered name`;
        case 'suffix':
            return `ends with ${hit.registered}, which is a different registered name`;
    }
}

/**
 * SEND-TIME gate. The only check that stands between a user and a lost payment.
 *
 * `resolvedTo` is where the name currently points; `knownGood` is what the user
 * (or the wallet's address book / a verified-name registry) expected. Returns
 * the strongest warning the wallet should show, or null to proceed quietly.
 */
export function sendTimeWarning(
    name: string,
    opts: { registeredNames?: Iterable<string>; firstSeenDaysAgo?: number; verified?: boolean } = {},
): { level: 'block' | 'warn' | 'notice'; message: string } | null {
    const a = assessSpoofRisk(name);
    if (opts.verified) return null;

    const impersonates = opts.registeredNames ? findImpersonations(name, opts.registeredNames) : [];
    if (impersonates.length > 0) {
        const hit = impersonates[0];
        // R25-N5. `block` IS RESERVED FOR DIFFERENCES A USER CANNOT SEE.
        //
        // The old rule was "block unless prefix/suffix". Measured on an ordinary
        // 20-name registry, that made 6 of 20 sends a `block`, and the two that
        // did the damage were ❤️ against 💙 and ⬆️ against ⬇️ — told, in the
        // module's own words, that they "differ only by colour, direction or
        // size". A user who is blocked from paying 💙 because ❤️ exists learns
        // that the gate is wrong, and the next block — the one where the two
        // names really are the same pixels — is dismissed with it. This file's
        // own doc says it: "a binary safe/unsafe flag trains users to ignore it".
        //
        // So the discriminator is the AXIS, not the relationship:
        //   block  a shape collision — mirror, ornament, glyph, gender, size,
        //          spokes, lid, shell … all sub-pixel at a wallet row's 16px;
        //          plus render-collision and transposition, which are exact.
        //   warn   colour or direction alone, and every declared look-alike pair,
        //          and prefix/suffix — plenty of legitimate names share a leading
        //          emoji, so that has always been weak evidence.
        const visibleOnly = hit.relationship === 'skeleton-collision'
            && (hit.axes?.length ?? 0) > 0 && hit.axes!.every((a) => VISIBLE_AXES.has(a));
        const soft = visibleOnly
            || hit.relationship === 'prefix' || hit.relationship === 'suffix'
            // R25-N4: a declared pair is "similar", not "identical" — the whole
            // reason normalization.ts warns on 🇹🇩/🇷🇴 instead of blocking one of
            // them. `warn` is the honest level, and it is infinitely more than
            // the `null` this gate returned before.
            || hit.relationship === 'declared-lookalike';
        return {
            level: soft ? 'warn' : 'block',
            message: `This name ${explainRelationship(hit)}. Check you have the right one before sending.`,
        };
    }
    // A brand-new name in a dense confusable neighbourhood is the classic setup:
    // the impostor is registered shortly before the campaign that uses it, so
    // age is the strongest signal available at send time that costs nothing.
    if ((a.band === 'high' || a.band === 'elevated') && (opts.firstSeenDaysAgo ?? Infinity) < 30) {
        return {
            level: 'warn',
            message: `This name was registered recently and ${a.neighbours} similar-looking names are possible. `
                + `Confirm the address with the recipient.`,
        };
    }
    if (a.band === 'high' || a.band === 'elevated') {
        return { level: 'notice', message: a.reasons[0] };
    }
    return null;
}

// ---------------------------------------------------------------------------
// Metrics — computed, for the anti-phishing report and for CI.
// ---------------------------------------------------------------------------

export interface AntiSpoofMetrics {
    namespaceSize: number;
    familyCount: number;
    charsInAFamily: number;
    charsInAFamilyPct: number;
    /** the biggest impersonation surface any single character contributes */
    largestFamily: { key: string; size: number; members: string[] };
    /** homograph multiplicity: distinct strings that render identically, per name length */
    homographMultiplicity: Record<number, number>;
    cleanCharacters: number;
}

export function antiSpoofMetrics(): AntiSpoofMetrics {
    const namespaceSize = Object.keys(emojiData as Record<string, any>)
        .map(stripVS16).filter((e) => normalizeEmojiName(e).ok).length;
    const inFamily = new Set(FAMILIES.flatMap((f) => f.members));
    const largest = FAMILIES.reduce((a, b) => (b.members.length > a.members.length ? b : a), FAMILIES[0]);
    // V7 canonicalisation admits exactly one encoding per rendered name, so the
    // homograph multiplicity is 1 at every length. V6 was 2^(k-1) via ZWJ.
    const homographMultiplicity: Record<number, number> = {};
    for (let k = 2; k <= 7; k++) homographMultiplicity[k] = 1;
    return {
        namespaceSize,
        familyCount: FAMILIES.length,
        charsInAFamily: inFamily.size,
        charsInAFamilyPct: Number(((100 * inFamily.size) / namespaceSize).toFixed(2)),
        largestFamily: { key: largest.key, size: largest.members.length, members: largest.members },
        homographMultiplicity,
        cleanCharacters: namespaceSize - inFamily.size,
    };
}
