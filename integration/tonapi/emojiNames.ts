/**
 * emojiNames.ts — THE CANONICAL NAME MODULE.
 *
 * ============================================================================
 * ONE PLACE THAT KNOWS EVERY NAME-FORM RULE. NOTHING ELSE MAY GUESS.
 * ============================================================================
 *
 * Four accepted input spellings, one canonical output:
 *
 *     🚀🌙                       ┐
 *     🚀🌙.emj                   │
 *     🚀🌙.emoji                 ├─ toCanonical() ─► 🚀🌙.emojiverse.ton
 *     🚀🌙.emojiverse.ton        ┘
 *     🚀🌙.EMOJIVERSE.TON        (case folded IN THE SUFFIX ONLY)
 *
 * `.emj` and `.emoji` are CO-EQUAL ALIASES OF ONE NAME, not two namespaces.
 * 🚀🌙.emj and 🚀🌙.emoji are the same name, the same NFT, the same owner and
 * the same records: the collection's `dnsresolve` consumes either zone label
 * before the name label is read, so both converge on one item address derived
 * from one `sha256(<label>)`. Nothing is duplicated on chain, there is no second
 * registration and no migration. A user may type either; this module accepts
 * either and emits the canonical form for both.
 *
 * WHY THIS FILE HAS NO DEPENDENCIES
 * ---------------------------------
 * It is meant to be dropped into a wallet, a mini-app, a bot and a serverless
 * function without dragging a build graph behind it. `wrappers/normalization.ts`
 * — the namespace authority — cannot be: it imports `unicode-emoji-json`, a
 * devDependency, so it does not load under `npm ci --omit=dev` (R17-15, measured).
 * A resolution client that cannot start in production is not a client.
 *
 * So this module carries its own UTF-8 encoder (`TextEncoder`, universal), its
 * own SHA-256 (55 lines, below) and its own VS-16 fold. The audit rig
 * (`audit/round18/tonapi/`) pins all three against `node:crypto` and against
 * `normalizeEmojiName()` over the whole frozen emoji table, so "self-contained"
 * never becomes "divergent".
 *
 * WHAT THIS MODULE IS **NOT**
 * ---------------------------
 * It is not the namespace policy. It does not know which emoji are RGI, which
 * are blocked confusables, or what a name costs. Those live in
 * `wrappers/normalization.ts` (`normalizeEmojiName`) and on chain in
 * `checkName`, and duplicating them here would create a second source of truth
 * that drifts. This module answers exactly one question — **what is the
 * canonical wire form of this name, and can it be sent to tonapi at all** — and
 * it answers it totally.
 */

// ---------------------------------------------------------------------------
// Zone constants
// ---------------------------------------------------------------------------

/**
 * The form that resolves TODAY, on unmodified tonapi, with no patch anywhere.
 * `GET /v2/dns/🚀🌙.emojiverse.ton/resolve` walks config-#4 root → `.ton`
 * collection → the `emojiverse.ton` domain item → our collection → the name's
 * own item. Every hop is generic TEP-81; nothing about the walk knows or cares
 * that the labels are emoji.
 */
export const CANONICAL_ZONE = 'emojiverse.ton';

/**
 * The SHORT form. `.emoji` is **not a TLD and will never be one** — the
 * blockchain-config-#4 root has a literally empty `recv_internal` and is
 * immutable, so no `.emoji` entry can ever be added to it. `.emoji` is an
 * ALIAS: a string a client rewrites to `CANONICAL_ZONE` before it goes near a
 * resolver. It works in our own surfaces immediately, and in tonapi only after
 * `patches/opentonapi-zone-alias.patch` is merged.
 *
 * Read `TONAPI_INTEGRATION.md` § "The .emoji boundary" before building on it.
 */
export const ALIAS_ZONE = 'emoji';

/**
 * The SHORTER short form, and a PEER of `ALIAS_ZONE` rather than a fallback.
 *
 * `.emj` is a pure alias of `.emoji`: `🚀🌙.emj` and `🚀🌙.emoji` name the same
 * NFT, held by the same owner, carrying the same records. The collection's
 * `dnsresolve` recognises BOTH zone labels — `\0emoji` (48 bits) and `\0emj`
 * (32 bits) — and consumes whichever it sees BEFORE the name label is read
 * (`contracts/emoji_nft_collection.tolk`, R23-EMJ), so the two suffixes reach
 * one item address by one code path. The two prefixes cannot collide: they
 * agree on `00 65 6d` and diverge on the fourth byte (`6f` 'o' vs `6a` 'j'), so
 * at most one branch can match a given query.
 *
 * Everything said about `.emoji` above applies unchanged: it is not a TLD, it
 * cannot become one, and off chain it is a string a client rewrites to
 * `CANONICAL_ZONE` before it goes near a resolver.
 *
 * WHY IT EARNS ITS PLACE. It is three bytes against six, which is four bytes
 * off every wire form once the dot is counted, and byte length is not cosmetic
 * here: tonapi 400s any domain name of exactly 48 or 52 bytes and anything over
 * 127, and Tonkeeper's `seeIfInvalidDns` drops anything under 8 UTF-16 units.
 * `.emj` moves a name to a different point in all three of those windows — see
 * `assertTonapiSafe`, which gates all three spellings independently for exactly
 * that reason.
 */
export const ALIAS_ZONE_SHORT = 'emj';

/**
 * Ordered SHORTEST-FIRST, which is the order MyTonWallet's `getDnsDomainZone`
 * expects: it iterates the array in REVERSE, so the LAST entry is tried first
 * and the longest suffix wins a tie. With three entries that ordering is what
 * makes `🚀🌙.emojiverse.ton` match `emojiverse.ton` rather than being tested
 * against the two aliases first, and it is the ordering their own file
 * documents ("assuming the zones go from the shortest to the longest").
 *
 * Nothing here relies on the three strings being mutually non-suffixing today —
 * `emj`, `emoji` and `emojiverse.ton` share no suffix relationship, so no tie is
 * currently reachable — but `emoji.ton` is a PLANNED parent (`emojiZone.ts`
 * `PARENTS`), and the day it is added it ends with `.ton`, which another zone
 * owns. Shortest-first is what makes the longer, correct match win then, so it
 * is worth keeping correct now while it costs nothing.
 *
 * CONSUMERS THAT ITERATE FORWARD MUST SORT. `parseEmojiName` below and
 * `matchEmojiZone` in `../emojiZone.ts` both walk this list front-to-back and
 * take the first hit, so both sort longest-first explicitly instead of relying
 * on the array order, which is tuned for the opposite convention.
 */
export const ZONE_SUFFIXES = [ALIAS_ZONE_SHORT, ALIAS_ZONE, CANONICAL_ZONE] as const;

/**
 * The two alias spellings alone, in the same shortest-first order. Neither is
 * "the" alias: a UI that offers one and not the other is showing a user half of
 * what they own.
 */
export const ALIAS_ZONES = [ALIAS_ZONE_SHORT, ALIAS_ZONE] as const;

/** The registrar's immutable label budget (`emoji_registrar_v4.tolk`). */
export const MAX_LABEL_BYTES = 110;   // R24-3: was 111. The TEP-81 root query is "\0ton\0emojiverse\0" + label + "\0" = 17 + N <= 127, so N <= 110.

/**
 * `opentonapi/pkg/api/dns_handlers.go` `DnsResolve`, first four lines, read at
 * source on 2026-08-11:
 *
 *     len == 48 || len == 52                       -> 400
 *     len == 46 && name[:2] == "0x"                -> 400
 *     len  > 127                                   -> 400
 *     ^sei1[a-z0-9]{38}.*                          -> 400
 *
 * Go's `len()` on a string counts BYTES, and the path parameter is
 * percent-decoded before it gets there, so these are UTF-8 byte counts of the
 * decoded name. The 48/52 rule exists to stop someone pasting a raw or
 * base64 TON address into a domain field; it has no idea that an emoji name of
 * exactly that byte length is a legitimate name, and it never will.
 */
export const TONAPI_BANNED_BYTE_LENGTHS = [48, 52] as const;
export const TONAPI_MAX_DOMAIN_BYTES = 127;

// ---------------------------------------------------------------------------
// Typed errors — a UI must be able to explain the refusal, not just show it
// ---------------------------------------------------------------------------

export type EmojiNameErrorCode =
    /** empty or whitespace-only input */
    | 'empty'
    /** ends in a suffix that is not ours (`.ton`, `.t.me`, …) */
    | 'foreign_zone'
    /** `a.🚀🌙.emoji` / `a.🚀🌙.emj` — this zone serves names, not sub-zones */
    | 'sub_label'
    /** `.emj` or `.emoji` with nothing in front of it */
    | 'label_empty'
    /** ASCII, whitespace or a dot inside the label */
    | 'label_not_emoji'
    /** a Fitzpatrick modifier: one rendered name, five byte spellings */
    | 'skin_tone'
    /** U+FE0E text presentation: an invisible second spelling */
    | 'text_presentation'
    /** ZWSP / ZWNJ / word-joiner / BOM / soft hyphen / invisible operators */
    | 'invisible_char'
    /** folded label exceeds the chain's immutable 110-byte cap */
    | 'label_too_long'
    /** the canonical or either alias form lands on tonapi's banned 48 bytes */
    | 'tonapi_length_48'
    /** …or on its banned 52 bytes */
    | 'tonapi_length_52'
    /** …or over its 127-byte ceiling */
    | 'tonapi_too_long';

/**
 * Which spelling of the name tripped a byte-length rule.
 *
 * `alias` is the `.emoji` form and `alias_short` the `.emj` one. They are named
 * separately rather than collapsed into one `alias` because they differ by two
 * bytes, and two bytes is the whole distance between passing and 400ing on
 * tonapi's 48/52-byte rule — a UI that reported "the alias form" without saying
 * which would be telling the user something it cannot act on.
 */
export type NameForm = 'label' | 'canonical' | 'alias' | 'alias_short';

export class EmojiNameError extends Error {
    readonly code: EmojiNameErrorCode;
    /** The form whose byte length is at fault, for length errors. */
    readonly form?: NameForm;
    /** The measured UTF-8 byte length, for length errors. */
    readonly bytes?: number;
    /** The input as given, untouched, so a UI can echo what the user typed. */
    readonly input: string;

    constructor(code: EmojiNameErrorCode, input: string,
                extra?: { form?: NameForm; bytes?: number }) {
        super(EMOJI_NAME_ERROR_TEXT[code]);
        this.name = 'EmojiNameError';
        this.code = code;
        this.input = input;
        this.form = extra?.form;
        this.bytes = extra?.bytes;
    }
}

/**
 * Human copy, in the second person, saying what the user can DO. A UI may
 * translate these; the `code` is the stable contract.
 */
export const EMOJI_NAME_ERROR_TEXT: Record<EmojiNameErrorCode, string> = {
    empty: 'Type an emoji name.',
    // All three of our spellings are named, in the order a user is most likely
    // to have meant one: a refusal that lists only some of the suffixes we
    // accept teaches the user a smaller namespace than the one they own.
    foreign_zone: `That name belongs to a different zone. Emoji names end in `
        + `.${ALIAS_ZONE_SHORT}, .${ALIAS_ZONE} or .${CANONICAL_ZONE}.`,
    sub_label: 'Sub-names are not supported — an emoji name is a single label.',
    label_empty: 'There is no name in front of the suffix.',
    label_not_emoji: 'Emoji names contain emoji only — no letters, digits, spaces or dots.',
    skin_tone: 'Skin-tone modifiers are not part of this namespace. Use the base emoji.',
    text_presentation: 'That name contains a text-presentation selector (U+FE0E), which is not registrable.',
    invisible_char: 'That name contains an invisible character, which is not registrable.',
    label_too_long: `That name is longer than the ${MAX_LABEL_BYTES}-byte limit the contract enforces.`,
    tonapi_length_48:
        'tonapi refuses every 48-byte domain name (it cannot tell one from a raw wallet address). '
        + 'Add or remove one emoji, or resolve this name directly on chain.',
    tonapi_length_52:
        'tonapi refuses every 52-byte domain name (it cannot tell one from a base64 wallet address). '
        + 'Add or remove one emoji, or resolve this name directly on chain.',
    tonapi_too_long: `tonapi refuses any domain name over ${TONAPI_MAX_DOMAIN_BYTES} bytes.`,
};

// ---------------------------------------------------------------------------
// VS-16 canonicalisation — the fold that has to happen before ANY hash
// ---------------------------------------------------------------------------

const VS16 = '️';
const VS15 = /︎/u;
const SKIN_TONE = /[\u{1F3FB}-\u{1F3FF}]/u;
const FORBIDDEN_INVISIBLE = /[\u{200B}\u{200C}\u{2060}\u{FEFF}\u{00AD}\u{180E}\u{2061}-\u{2064}]/u;
const VS16_GLOBAL = /️/gu;
const IS_EMOJI = /\p{Emoji}/u;
const IS_EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
/**
 * Every ASCII code point EXCEPT the three keycap bases the namespace allows -
 * `#` U+0023, `*` U+002A and `0`-`9` U+0030..U+0039 - plus any Unicode
 * whitespace. `.` U+002E falls inside the forbidden range, which is what makes
 * a stray sub-label impossible to smuggle past the suffix split.
 */
const LABEL_FORBIDDEN_ASCII = /[\u0000-\u0022\u0024-\u0029\u002B-\u002F\u003A-\u007F\s]/u;

/**
 * R17-14, THE REASON THIS FUNCTION EXISTS.
 *
 * The chain hashes the query bytes verbatim, and the project's own docs used to
 * argue that this was safe because "there is no client-side ruleset to keep in
 * sync, ever". The analogy to `.ton` is false. `a-z 0-9 -` admits exactly one
 * byte spelling per rendered name, so a miss there really is a typo. Here the
 * user types the right name and a standards-conformant intermediary rewrites
 * the bytes underneath them.
 *
 * Measured with `node:url` — ICU UTS-46, which is what browsers, curl, Go's
 * `x/net/idna` and every hostname library implement — over all 1,855 names in
 * the frozen table:
 *
 *     { total: 1855, keep: 1365, vsOnly: 202, folded: 21, rejZwj: 248, rejOther: 19 }
 *
 *     vsOnly   00A9 FE0F -> 00A9        (VS-16 silently stripped)
 *     folded   2122 FE0F -> "tm"        · 203C FE0F -> "!!"
 *              2139 FE0F -> "i"         · 3297 FE0F -> "祝"
 *     rejZwj   1F344 200D 1F7EB         (domainToASCII returns "")
 *
 * **26.4% of the namespace cannot survive a conformant hostname pipeline.**
 * End to end, honest signer, no attacker:
 *
 *     canonical [260E FE0F 1F680] -> bits=88  EQDXkWqcFFH0…  LIVE
 *     typed     [260E      1F680] -> bits=64  EQB6X6RynTMM…  alive=false
 *
 * The router reports RESOLVED and hands the client an address with no code, so
 * the failure surfaces one hop later as "this wallet does not exist" rather
 * than "no such name". The only defence available off chain is to fold on the
 * way IN, which is what this does.
 *
 * THE FOLD. Strip every variation selector, then put one back after every code
 * point that is `Emoji` but not `Emoji_Presentation` — i.e. exactly where
 * emoji presentation must be requested explicitly. Idempotent by construction,
 * and it yields the RGI spelling, which is the spelling the registrar hashed.
 *
 * Byte-for-byte identical to `restorePresentation()` in
 * `wrappers/normalization.ts`; the audit rig proves that over the frozen table
 * rather than asserting it here.
 */
export function foldVs16(label: string): string {
    let out = '';
    for (const ch of label.replace(VS16_GLOBAL, '')) {
        out += ch;
        if (IS_EMOJI.test(ch) && !IS_EMOJI_PRESENTATION.test(ch)) out += VS16;
    }
    return out;
}

/**
 * How ICU UTS-46 damages a label, if it does.
 *
 *   'safe'          round-trips through `domainToASCII`/`domainToUnicode` intact
 *   'vs16_stripped' the VS-16 the canonical form REQUIRES is silently deleted,
 *                   so the bytes hashed downstream differ from the bytes
 *                   registered. The largest class by far.
 *   'zwj_rejected'  contains U+200D; `domainToASCII` returns `""`. Nothing left
 *                   to recover.
 *   'std3_rejected' contains `#` or `*` (keycap bases) or a TAG code point
 *                   (subdivision flags); STD3 rules reject them.
 *   'nfkc_folded'   an NFKC compatibility mapping rewrites the character —
 *                   🈁 → ココ, 🈚 → 無, 🉐 → 得. Thirteen squared-CJK emoji.
 */
export type HostnameRisk = 'safe' | 'vs16_stripped' | 'zwj_rejected' | 'std3_rejected' | 'nfkc_folded';

/**
 * The thirteen emoji whose UTS-46 damage is a genuine NFKC compatibility
 * mapping rather than a structural one. Enumerated by the audit rig against
 * `node:url`'s `domainToASCII`/`domainToUnicode` over the whole frozen table,
 * and pinned there so a table regeneration cannot silently add a fourteenth.
 */
export const NFKC_FOLDED_EMOJI: readonly string[] = [
    '🈁', '🈚', '🈯', '🈲', '🈳', '🈴', '🈵', '🈶', '🈸', '🈹', '🈺', '🉐', '🉑',
];
const NFKC_FOLDED_SET = new Set(NFKC_FOLDED_EMOJI);

/**
 * WHY THIS IS A PURE PREDICATE AND NOT A `URL` ROUND-TRIP.
 *
 * The obvious implementation — build a URL and see whether the hostname comes
 * back unchanged — is wrong in a way that matters. Measured against the frozen
 * table on 2026-08-11, `domainToASCII` ALSO rejects fourteen assigned emoji
 * (🛘 🪉 🪊 🪎 🪏 🪾 🫆 🫈 🫍 🫜 🫟 🫩 🫪 🫯) purely because the ICU build Node
 * ships does not know them yet. Those will flip to "safe" the moment ICU
 * catches up, on a schedule nobody here controls, so reporting them as damage
 * would put a permanent warning on a temporary condition — and would make the
 * answer differ between the user's browser, the operator's Node and the CI box.
 *
 * The four classes below are properties of UTS-46 itself and do not move.
 *
 * THIS IS A WARNING, NOT A REJECTION. Every one of these names is registrable,
 * and resolves correctly through our own surfaces, through tonapi and through
 * both wallets. They break only when something insists on treating a name as a
 * hostname — a browser address bar, a `Host:` header, a TLS SNI. Refusing to
 * sell a quarter of the namespace to defend a code path we do not control would
 * be the wrong trade; telling the buyer is the right one.
 *
 * Reproduces R17-14's headline exactly: 1,365 of 2,055 frozen sequences survive.
 */
export function hostnamePipelineRisk(label: string): HostnameRisk {
    const folded = foldVs16(label);
    if (folded.includes('‍')) return 'zwj_rejected';
    if (/[#*]/.test(folded) || /[\u{E0020}-\u{E007F}]/u.test(folded)) return 'std3_rejected';
    if (folded.includes(VS16)) return 'vs16_stripped';
    for (const ch of folded) if (NFKC_FOLDED_SET.has(ch)) return 'nfkc_folded';
    return 'safe';
}

/** Convenience boolean over `hostnamePipelineRisk`. */
export function survivesHostnamePipeline(label: string): boolean {
    return hostnamePipelineRisk(label) === 'safe';
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export interface ParsedEmojiName {
    /** The bare label, VS-16 folded. Never carries a suffix. */
    label: string;
    /** `<label>.emojiverse.ton` — the form that goes on the wire. */
    canonical: string;
    /**
     * `<label>.emoji` — a short form, for display and for our own surfaces.
     *
     * BOTH ALIAS FORMS ARE EXPOSED, and neither is "the" alias. The parser
     * cannot know which spelling the user prefers, and picking one silently
     * would hide the other from every UI built on this type — so it emits both
     * and lets the caller choose. `hadSuffix` says whether the input carried a
     * suffix at all; it deliberately does NOT say which one, because the two are
     * the same name and nothing downstream may branch on the difference.
     */
    alias: string;
    /** `<label>.emj` — the other short form. Co-equal with `alias`. */
    aliasShort: string;
    /** UTF-8 byte length of the label alone (the chain's 110-byte budget). */
    labelBytes: number;
    /** UTF-8 byte length of `canonical` (tonapi's 48/52/127 rules). */
    canonicalBytes: number;
    /** UTF-8 byte length of `alias` (same rules, once the alias patch lands). */
    aliasBytes: number;
    /** UTF-8 byte length of `aliasShort` — the label plus 4 (`.emj`). */
    aliasShortBytes: number;
    /** True when the input already carried a suffix; false for a bare label. */
    hadSuffix: boolean;
    /** Whether ICU UTS-46 would preserve this name. See `hostnamePipelineRisk`. */
    hostnameSafe: boolean;
    /** …and if not, how it is damaged, so a UI can say something useful. */
    hostnameRisk: HostnameRisk;
}

/** Length-preserving ASCII-only lowercase. `toLowerCase()` is not safe here:
 *  it folds `İ` to two code points and would desynchronise the slice index. */
function asciiLower(s: string): string {
    return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * R26-I3. A TRAILING DOT AND A PASTED URL ARE ORDINARY INPUT, AND BOTH USED TO
 * PRODUCE A REFUSAL THAT NAMED THE WRONG PROBLEM.
 *
 * Measured on the shipped build, before this:
 *
 *     "🚀🌙.emj."         -> foreign_zone   "That name belongs to a different
 *                                            zone. Emoji names end in .emj,
 *                                            .emoji or .emojiverse.ton."
 *     "https://🚀🌙.emj"  -> label_not_emoji "Emoji names contain emoji only —
 *                                            no letters, digits, spaces or dots."
 *
 * Both sentences are false about the input, and both are actively unhelpful:
 * the first tells a user who typed OUR suffix that it is somebody else's, and
 * the second tells a user who pasted a link that their emoji are not emoji.
 * `matchEmojiZone` in `../emojiZone.ts` answered `undefined` for the same two,
 * so a wallet wired from that file simply refused to resolve them.
 *
 * NEITHER IS AN EDGE CASE.
 *   · The TRAILING DOT is the ROOT-ANCHORED spelling of a fully-qualified
 *     domain name, valid per RFC 1034 § 3.1 and produced by DNS tooling, by
 *     `dig`, and by every user who has been told to write an FQDN exactly.
 *   · The SCHEME PREFIX is what a browser address bar, a Telegram link preview,
 *     a QR scanner and a right-click "copy link address" all hand you. Users
 *     paste; that is the whole input method on a phone.
 *
 * WHAT IS STRIPPED, EXACTLY: one optional `scheme://` prefix (RFC 3986 scheme
 * grammar, ASCII, case-insensitive) and then ONE trailing `.`. Nothing else.
 * `emj`, `emoji` and `emojiverse.ton` contain no `:` or `/`, and the namespace
 * admits no ASCII letters at all, so this cannot eat any part of a real name.
 *
 * WHAT IS DELIBERATELY NOT STRIPPED: a path, a query or a fragment.
 * `https://🚀🌙.emj/about` is a URL to a page, not a spelling of a name, and
 * silently discarding the path would mean answering a question the user did not
 * ask. Two dots (`🚀🌙.emj..`) also stay refused — one trailing dot is a
 * spelling convention, two is a typo, and guessing at a typo in a string that
 * resolves to a payment address is not a service.
 *
 * R28-D — THE BARE TRAILING SLASH, CLOSED. This paragraph used to record it as
 * a near-miss left open: `"https://🚀🌙.emj/"` answered `foreign_zone` here and
 * `undefined` from `matchEmojiZone`. The two AGREED, so it was a coverage gap
 * rather than the divergence class above, and that is exactly why it survived a
 * round — nothing went red. It is a real population: Safari's address bar and
 * every `<a href>` written against a bare host produce the empty-path form, and
 * `https://host/` and `https://host` are the SAME URL by RFC 3986 § 6.2.3, so
 * refusing one and accepting the other was never defensible.
 *
 * Measured before the fix, all four refused: `🚀🌙.emj/`, `https://🚀🌙.emj/`,
 * `https://🚀🌙.emj./`, `HTTPS://🚀🌙.EMJ/`. After: all four parse to label
 * `f09f9a80f09f8c99`, on both parsers, and the eleven non-name spellings around
 * them (`//`, `/.`, `..`, `/about`, `/about/`, `?x=1`, `#a`, a LEADING slash)
 * stay refused. `/` can never be part of a label — `LABEL_FORBIDDEN_ASCII` here
 * and `BASE_FORMAT` in `../emojiZone.ts` both exclude it — so the strip cannot
 * eat any part of a real name.
 *
 * ORDER MATTERS AND IS DELIBERATE: slash, then dot. `https://🚀🌙.emj./` is the
 * root-anchored FQDN written as a URL, which is what DNS tooling and a strict
 * user both produce, and only this order undresses it. ONE of each, still: `//`
 * and `..` remain refused, because two is a typo and guessing at a typo in a
 * string that resolves to a payment address is not a service.
 *
 * RE-TYPED, NOT SHARED. `matchEmojiZone` in `../emojiZone.ts` carries a
 * byte-identical copy, for the same reason `asciiLower` is duplicated there:
 * that file has ZERO IMPORTS on purpose. The two must stay in step — a kit that
 * ships two parsers giving two answers for one typed name is the R25-10 class
 * of bug, and it is the class this function was added to close.
 */
function stripUriDressing(s: string): string {
    const noScheme = s.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
    const noSlash = noScheme.endsWith('/') ? noScheme.slice(0, -1) : noScheme;
    return noSlash.endsWith('.') ? noSlash.slice(0, -1) : noSlash;
}

const utf8 = new TextEncoder();
export function utf8Bytes(s: string): number {
    return utf8.encode(s).length;
}

/**
 * The one parser. Everything else in this module and in `tonapiClient.ts` goes
 * through it.
 *
 * SUFFIX CASE IS FOLDED; THE LABEL IS NEVER TOUCHED. `🚀🌙.EMOJIVERSE.TON`
 * parses; the emoji bytes in front of the dot pass through byte-for-byte
 * (modulo the VS-16 fold, which is a canonicalisation, not a case change).
 * Applying `toLowerCase()` to the whole string would silently rewrite `℡` to
 * `tel` and `Ⅷ` to `ⅷ`, changing both the hash and the length.
 *
 * @throws {EmojiNameError} with a `code` a UI can switch on.
 */
export function parseEmojiName(input: string): ParsedEmojiName {
    if (typeof input !== 'string') throw new EmojiNameError('empty', String(input));
    // R26-I3: strip a pasted `scheme://` and a root-anchored trailing dot BEFORE
    // the suffix match, or both answer with a code that names the wrong problem.
    // See `stripUriDressing`. Everything below slices from `trimmed`, so the
    // strip happens here and nowhere else.
    const trimmed = stripUriDressing(input.trim());
    if (trimmed.length === 0) throw new EmojiNameError('empty', input);

    // --- split off a known suffix, longest first -----------------------------
    // LONGEST FIRST, EXPLICITLY. `ZONE_SUFFIXES` is stored shortest-first for
    // MyTonWallet, which iterates it in reverse; this loop iterates forward and
    // takes the first hit, so it must re-sort or a shorter suffix could win a
    // tie that a longer one should. No tie is reachable across the three
    // suffixes we ship today — `emj`, `emoji` and `emojiverse.ton` are not
    // suffixes of one another — so this sort is insurance against the next
    // entry, not a fix for a live bug.
    let label = trimmed;
    let hadSuffix = false;
    const lowered = asciiLower(trimmed);
    for (const suffix of [...ZONE_SUFFIXES].sort((a, b) => b.length - a.length)) {
        const dotted = `.${suffix}`;
        if (!lowered.endsWith(dotted)) continue;
        label = trimmed.slice(0, trimmed.length - dotted.length);
        hadSuffix = true;
        break;
    }
    if (!hadSuffix && trimmed.includes('.')) {
        // It has a dot and it is not one of ours. Do not guess.
        throw new EmojiNameError('foreign_zone', input);
    }
    if (label.length === 0) throw new EmojiNameError('label_empty', input);
    if (label.includes('.')) throw new EmojiNameError('sub_label', input);

    // --- shape of the label --------------------------------------------------
    // These four are the invisible-spelling class: every one of them is a way
    // to render the same name from different bytes, which is precisely what a
    // name service must not allow. They are rejected rather than folded because
    // the registrar rejects them too (`normalizeEmojiName`, reasons `skin_tone`,
    // `text_presentation`, `invisible_char`), so folding here would produce a
    // name that resolves but could never have been bought.
    if (SKIN_TONE.test(label)) throw new EmojiNameError('skin_tone', input);
    if (VS15.test(label)) throw new EmojiNameError('text_presentation', input);
    if (FORBIDDEN_INVISIBLE.test(label)) throw new EmojiNameError('invisible_char', input);
    if (LABEL_FORBIDDEN_ASCII.test(label)) throw new EmojiNameError('label_not_emoji', input);

    const folded = foldVs16(label);
    if (folded.length === 0) throw new EmojiNameError('label_empty', input);

    const labelBytes = utf8Bytes(folded);
    if (labelBytes > MAX_LABEL_BYTES) {
        throw new EmojiNameError('label_too_long', input, { form: 'label', bytes: labelBytes });
    }

    const canonical = `${folded}.${CANONICAL_ZONE}`;
    const alias = `${folded}.${ALIAS_ZONE}`;
    const aliasShort = `${folded}.${ALIAS_ZONE_SHORT}`;
    return {
        label: folded,
        canonical,
        alias,
        aliasShort,
        labelBytes,
        canonicalBytes: utf8Bytes(canonical),
        aliasBytes: utf8Bytes(alias),
        aliasShortBytes: utf8Bytes(aliasShort),
        hadSuffix,
        hostnameSafe: hostnamePipelineRisk(folded) === 'safe',
        hostnameRisk: hostnamePipelineRisk(folded),
    };
}

/**
 * Non-throwing form, for input fields that validate on every keystroke.
 *
 * NOTE FOR `strict: false` CONSUMERS: TypeScript will not narrow this
 * discriminated union from `if (!r.ok)` unless `strictNullChecks` is on. The
 * union is kept because it is the correct type — every modern wallet codebase
 * compiles strictly — but if yours does not, catch the `EmojiNameError` from
 * `parseEmojiName` directly instead.
 */
export function tryParseEmojiName(input: string):
    { ok: true; value: ParsedEmojiName } | { ok: false; error: EmojiNameError } {
    try {
        return { ok: true, value: parseEmojiName(input) };
    } catch (e) {
        if (e instanceof EmojiNameError) return { ok: false, error: e };
        throw e;
    }
}

// ---------------------------------------------------------------------------
// The four name forms
// ---------------------------------------------------------------------------

/** `<label>.emojiverse.ton` — send THIS to tonapi, always. */
export function toCanonical(input: string): string {
    return parseEmojiName(input).canonical;
}

/** `<label>.emoji` — a short form. Display it; never resolve it upstream. */
export function toAlias(input: string): string {
    return parseEmojiName(input).alias;
}

/**
 * `<label>.emj` — the other short form, on exactly the same terms as `toAlias`.
 * Display it; never resolve it upstream. Which of the two a surface shows is a
 * presentation choice and nothing downstream may depend on it: both denote the
 * same NFT and both canonicalise to the same string.
 */
export function toAliasShort(input: string): string {
    return parseEmojiName(input).aliasShort;
}

/** The bare VS-16-folded label, with no suffix. This is what gets hashed. */
export function toLabel(input: string): string {
    return parseEmojiName(input).label;
}

// ---------------------------------------------------------------------------
// tonapi byte-length gate
// ---------------------------------------------------------------------------

/**
 * ALL THREE FORMS ARE CHECKED, ON PURPOSE.
 *
 * `patches/opentonapi-zone-alias.patch` applies the alias rewrite AFTER the
 * handler's four length guards, deliberately — the guards are a security
 * heuristic and a patch that jumps in front of them is a patch nobody will
 * merge. The consequence is exact and worth stating: the string the USER typed
 * is what gets length-checked. A name whose `.emoji` spelling is 48 bytes 400s
 * even though its `.emojiverse.ton` spelling is fine, and vice versa.
 *
 * So a client that only checked the canonical form would let Tonkeeper's own
 * `.emoji` input path produce an unexplained 400. Check every spelling a user
 * can type, refuse locally, and say why.
 *
 * The label byte lengths that produce a banned form:
 *
 *     canonical   (label + 15)  ->  label 33 bytes (48)   label 37 bytes (52)
 *     alias       (label +  6)  ->  label 42 bytes (48)   label 46 bytes (52)
 *     alias_short (label +  4)  ->  label 44 bytes (48)   label 48 bytes (52)
 *
 * The first four are reachable: emoji are 3, 4, 7 or 13 bytes each, and the
 * frozen table mixes all of them. The audit rig enumerates exactly which names
 * land there.
 *
 * WHY `.emj` IS GATED EVEN THOUGH THIS CLIENT NEVER SENDS IT. Adding the third
 * form ENLARGES the refusal set by two label lengths (44 and 48 bytes) — names
 * that were previously accepted are now refused, including when the user typed
 * the canonical form. That is the same trade `.emoji` has always made here, and
 * it is made for the same reason: `.emj` is a spelling a user can type into
 * Tonkeeper, and once the alias patch lands Tonkeeper sends the typed string.
 * Refusing a name in every spelling is coherent and explainable; accepting it in
 * one surface and 400ing in another is neither. The alternative — gate per
 * typed form — would mean `🚀🌙.emj` and `🚀🌙.emoji` behave differently, which
 * is precisely the distinction this zone does not have.
 */
export function assertTonapiSafe(parsed: ParsedEmojiName, input = parsed.canonical): void {
    const forms: Array<[NameForm, number]> = [
        ['canonical', parsed.canonicalBytes],
        ['alias', parsed.aliasBytes],
        ['alias_short', parsed.aliasShortBytes],
    ];
    for (const [form, bytes] of forms) {
        if (bytes === 48) throw new EmojiNameError('tonapi_length_48', input, { form, bytes });
        if (bytes === 52) throw new EmojiNameError('tonapi_length_52', input, { form, bytes });
        if (bytes > TONAPI_MAX_DOMAIN_BYTES) {
            throw new EmojiNameError('tonapi_too_long', input, { form, bytes });
        }
    }
}

/** Parse and gate in one step — what `tonapiClient` calls on every request. */
export function toTonapiQuery(input: string): ParsedEmojiName {
    const parsed = parseEmojiName(input);
    assertTonapiSafe(parsed, input);
    return parsed;
}

/**
 * The path segment for `/v2/dns/{domain_name}/…`.
 *
 * MEASURED, NOT ASSUMED: `@ton-api/client@0.4.0` interpolates the raw name into
 * the path (`` path: `/v2/dns/${domainName}/resolve` ``) with no encoding, and
 * `#` is the keycap base U+0023 — a legal first code point of an emoji name.
 *
 *     new URL('https://tonapi.io/v2/dns/#️⃣.emojiverse.ton/resolve').pathname
 *       === '/v2/dns/'        // everything after '#' became the fragment
 *
 * The request is silently sent to the wrong path and never reaches the handler.
 * `encodeURIComponent` fixes it; the audit rig pins both halves.
 */
export function toPathSegment(canonicalName: string): string {
    return encodeURIComponent(canonicalName);
}

// ---------------------------------------------------------------------------
// The label hash — A HEX STRING, ALWAYS
// ---------------------------------------------------------------------------

/**
 * `sha256(utf8(label))`, lowercase hex, 64 characters, no `0x`.
 *
 * This is simultaneously:
 *   · the registrar's `nameHash`   (`slice.bitsHash()` over the raw name bytes)
 *   · the NFT item's `index`       (a 256-BIT integer)
 *   · the TEP-81 dict key material the collection derives the item address from
 *
 * IT IS RETURNED AS A STRING BECAUSE THE ALTERNATIVE IS SILENT CORRUPTION.
 * tonapi types `NftItem.index` as `int64` and `@ton-api/client` surfaces it as
 * a JS `number`, so the value that comes back over the wire has been truncated
 * from 256 bits to 64 and then rounded to 53 bits of mantissa. Two different
 * names can and do collide on it. Never round-trip an identity through
 * `NftItem.index`; re-derive it from the name with this function.
 */
export function labelHashHex(input: string): string {
    return bytesToHex(sha256(utf8.encode(toLabel(input))));
}

/**
 * The same value as a `bigint`, for the one place it is correct to use one:
 * building a TVM stack argument (`{ type: 'int', value }`) for a get-method
 * call, where 256-bit precision survives. `Number()` on this is never correct.
 */
export function labelHashBigInt(input: string): bigint {
    return BigInt(`0x${labelHashHex(input)}`);
}

// ---------------------------------------------------------------------------
// Self-contained SHA-256 (FIPS 180-4). Pinned against node:crypto by the audit
// rig over the entire frozen emoji table.
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;

export function sha256(msg: Uint8Array): Uint8Array {
    const H = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const l = msg.length;
    const padded = new Uint8Array(((((l + 8) >> 6) + 1) << 6));
    padded.set(msg);
    padded[l] = 0x80;
    const dv = new DataView(padded.buffer);
    // 64-bit big-endian bit length. `l` is a JS length so the high word is
    // always 0 in practice, but write it properly anyway.
    dv.setUint32(padded.length - 8, Math.floor((l / 0x20000000)) >>> 0);
    dv.setUint32(padded.length - 4, (l << 3) >>> 0);

    const w = new Uint32Array(64);
    for (let off = 0; off < padded.length; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
        for (let i = 16; i < 64; i++) {
            const x = w[i - 15], y = w[i - 2];
            const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
            const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
        for (let i = 0; i < 64; i++) {
            const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
            const ch = ((e & f) ^ (~e & g)) >>> 0;
            const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
            const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
        H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
        H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
        H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    const out = new Uint8Array(32);
    const odv = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i]);
    return out;
}

export function bytesToHex(b: Uint8Array): string {
    let s = '';
    for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
    return s;
}

// ---------------------------------------------------------------------------
// TEP-81 record categories, as hex keys
// ---------------------------------------------------------------------------

/**
 * `sha256(category)`. Only these five are surfaced by `/v2/dns/{name}/resolve`
 * — `opentonapi/pkg/api/dns_handlers.go` reads exactly five out of the record
 * set and drops everything else on the floor, so a record in any other
 * category is invisible to tonapi (and therefore to Tonkeeper) no matter how
 * correctly the chain serves it.
 */
export const TONAPI_VISIBLE_CATEGORIES = {
    dns_next_resolver: '19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ff',
    wallet: 'e8d44050873dba865aa7c170ab4cce64d90839a34dcfd6cf71d14e0205443b1b',
    site: 'fbae041b02c41ed0fd8a4efb039bc780dd6af4a1f0c420f42561ae705dda43fe',
    storage: '49a25f9feefaffecad0fcd30c50dc9331cff8b55ece53def6285c09e17e6f5d7',
    picture: '2cea274d0bedc39ec4ab6ba9e59ec889e3ed6fb56a1cf088a64d9b383378dc97',
} as const;

export type TonapiVisibleCategory = keyof typeof TONAPI_VISIBLE_CATEGORIES;
