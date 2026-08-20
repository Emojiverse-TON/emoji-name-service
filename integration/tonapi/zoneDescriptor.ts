/**
 * zoneDescriptor.ts — THE WALLET-INTEGRATION ARTIFACT.
 *
 * ============================================================================
 * THE BLOCK BELOW IS MEANT TO BE COPY-PASTED INTO MyTonWallet's src/config.ts —
 * BUT THAT IS ONE OF **FOUR** ZONE TABLES. See "THE FOUR TABLES" below; the
 * TS entry alone fixes the web/extension build and NOT the App Store app.
 * ============================================================================
 *
 * It is written in MyTonWallet's exact `ALL_TON_DNS_ZONES` shape, in their
 * house style (two-space indent, single quotes, trailing commas, `as const`),
 * so a reviewer can diff it against the four entries already there and see that
 * nothing new is being asked of their code. Read at source on 2026-08-11 from
 * `MyTonWalletOrg/MyTonWallet@master:src/config.ts:1008-1049`.
 *
 * ============================================================================
 * 2026-08-13 — GRAM WALLET IS THIS CODEBASE. THE AUDIENCE FOR THIS FILE DOUBLED.
 * ============================================================================
 *
 * VERIFIED AT SOURCE, not inferred from branding: Gram Wallet — Telegram's
 * official non-custodial wallet, announced by Durov, targeting 1B+ users — is a
 * MyTonWallet white-label. It is built from `mytonwallet-org/mytonwallet` behind
 * the `IS_GRAM_WALLET` build flag (`npm run gram:build:production`), ships an
 * iOS scheme `GramWallet.xcscheme` and an Android product flavour `gram` ->
 * `io.gramwallet.app`, and Anyway Labs FZCO / My Wallet Apps Ltd. publishes both
 * apps. They share a support desk (`t.me/mysupport`) and a TonConnect bridge
 * (`tonconnectbridge.mytonwallet.org`). `wallet.ton.org` is now Gram Wallet Web.
 * `IS_GRAM_WALLET` first appears 2026-04-29 (v4.9.0).
 *
 * Two consequences for this file, both material:
 *
 *   1. `🚀🌙.emojiverse.ton` does NOT resolve in Gram Wallet, for the same
 *      reason it does not resolve in MyTonWallet: the `[-\da-z]` `baseFormat`.
 *      It is rejected as a malformed ADDRESS before any RPC, so the user sees
 *      "Invalid receiver address format" — not "domain not found". A different
 *      bug report, and a different fix, from the one a "domain not found" would
 *      imply. Pinned in `audit/round23/wallets/G1_gram_query_shape.spec.ts`.
 *
 *   2. The `isUnofficial` note that used to be in this header was WRONG. See
 *      the corrected entry below.
 *
 * ============================================================================
 * 2026-08-19 — WHAT ALREADY WORKS, BEFORE ANY OF THIS IS MERGED
 * ============================================================================
 * Lead with this, in the PR body and in the first message. It is true, it is
 * checkable in five minutes, and it converts the ask from "support our zone"
 * into "your pre-filter rejects a subdomain your own resolver already walks".
 *
 *   · `<name>.emojiverse.ton` is an ordinary `.ton` subdomain. Any TEP-81
 *     walker resolves it with no change: tonapi, tonweb, tongo, Tonkeeper
 *     (web/desktop/mobile), Telegram Wallet. Founder-verified on mainnet
 *     2026-08-12 — funds delivered from three of those clients.
 *   · In MyTonWallet TODAY, `alice.emojiverse.ton` passes the existing `ton`
 *     row: its `/^([-\da-z]+\.){0,2}[-\da-z]{4,126}$/i` allows up to two dotted
 *     sub-labels, so an ASCII label under our parent is already walked. Only
 *     the EMOJI label is refused, and it is refused by that regex, before any
 *     RPC, as "invalid address format" rather than "domain not found".
 *   · So the diff below buys exactly two things: emoji labels through the
 *     pre-filter, and (later, separately) the short `.emj` / `.emoji`
 *     spellings. Neither is a prerequisite for the zone to resolve.
 *
 * WHAT MyTonWallet / GRAM WALLET DOES WITH EACH FIELD (src/util/dns.ts:24-49,
 * read at source 2026-08-19 from `mytonwallet-org/mytonwallet@9e506b18`,
 * v26.8.8):
 *
 *   suffixes       TWO LOOPS, AND ONLY THE INNER ONE IS REVERSED. The outer
 *                  loop over `ALL_TON_DNS_ZONES` is plain first-match-wins in
 *                  table order; the reverse iteration (line 31) is over ONE
 *                  zone's own `suffixes`, so the longest spelling OF THAT ZONE
 *                  wins. `ton` is index 0, so `🚀🌙.emojiverse.ton` is offered
 *                  to the `.ton` row first and reaches us only because that
 *                  row's ASCII `baseFormat` rejects the base and the loop
 *                  `continue`s. See `GET_DNS_DOMAIN_ZONE_SEMANTICS` below —
 *                  this file claimed the opposite for months, and the
 *                  difference decides whether our row survives a future
 *                  widening of the `.ton` class.
 *                  SECOND USE, and the reason we ask for ONE suffix rather than
 *                  three: `suffixes[0]` is the NFT display suffix
 *                  (`util/tonCore.ts:346`). See `NFT_DISPLAY_NAME_DERIVATION`.
 *   baseFormat     `baseFormat.test(base)` — a PRE-FILTER, run before any RPC.
 *                  This is the single field that keeps emoji names out of every
 *                  zone today: the four existing regexes are all `[-\da-z]`.
 *                  THERE IS NO GLOBAL ASCII GATE ANYWHERE BELOW IT. Every
 *                  validator in the app is a thin wrapper over
 *                  `getDnsDomainZone`, and the stack under it is already
 *                  emoji-clean: `encodeDomain` (`src/api/chains/ton/util/
 *                  dns.ts:184-196`) rejects only charCodes <= 32 and 127-159,
 *                  and `Buffer.from(rawDomain)` defaults to UTF-8. A zone-table
 *                  entry genuinely is sufficient.
 *   resolver       used TWICE and for two different things:
 *                    · `dnsResolve(client, zone.resolver, base, category)`
 *                      — the contract that answers TEP-81
 *                    · `zone.resolver === nft.collectionAddress`
 *                      — the key that makes an NFT render as a domain
 *                  So it must be ONE address that is simultaneously the TEP-62
 *                  collection and a TEP-81 responder. Ours is: the collection
 *                  answers `dnsresolve` as a router and delegates to the name's
 *                  own item, exactly as `.ton`'s collection does.
 *                  THIRD USE, found 2026-08-13 and worth more than the other
 *                  two combined — see `VERIFIED_COLLECTION_SIDE_EFFECT` below.
 *                  AND IT IS THEIR OWN CONVENTION, not an exception we are
 *                  asking for: the `.ton` row's `resolver` is
 *                  `EQC3dNlesg…` (`src/config.ts:1012`), which is the `.ton`
 *                  COLLECTION. Publishing our collection is the same shape.
 *   collectionName shown in the UI, and string-compared in `isDotTonDomainNft`.
 *                  NOT read by either native build (see THE FOUR TABLES).
 *   isUnofficial   **CORRECTED 2026-08-13.** It does NOT exclude the zone from
 *                  the App Store build. See `ISUNOFFICIAL_CORRECTION` below for
 *                  the claim that was wrong, the mechanism, and the evidence.
 *   isRenewable    drives the expiry-warning list — but the DATA behind it comes
 *                  from their server, not from us. See `NOT_PATCHABLE_BY_PR`.
 *   isLinkable     enables "set as linked domain", which MyTonWallet implements
 *                  by sending `change_dns_record` (op 0x4eb1f0f9) to the ITEM.
 *   isTelemint     Fragment-style collections only; `get_domain_full` etc.
 *                  `false` is the value we want: it puts our items on the
 *                  standard `getDomain()` path, which our item serves
 *                  (`get_domain` is present — R26 verified it on a live item).
 *
 * NOTHING IN THAT LIST IS A GETTER CALL, so there is no method we could add to
 * our contracts that would shrink their diff. Do not offer one, and do not ask
 * them to widen the `.ton` `baseFormat` — a separate row is the smaller change
 * and the one with precedent (`.vip`, `.grm`).
 *
 * WHAT THEY SEND ON THE WIRE (verified; their encoder is NOT the problem):
 *   `encodeDomain()` + `Buffer.from(raw)` emits proper UTF-8. For base `🚀🌙`
 *   the query is `00 f09f9a80 f09f8c99 00` — 10 bytes. Emoji survive the
 *   `charCodeAt(i) <= 32` and `127..159` guards untouched. **The regex is the
 *   only blocker.** Note the LEADING `0x00`: they send the TEP-81 self-reference
 *   byte to `zone.resolver`, i.e. to our COLLECTION, whose router must consume
 *   it. It does — pinned, with the byte transcript, in
 *   `audit/round23/wallets/G1_gram_query_shape.spec.ts` (hop A: resolved_bits 72
 *   of 80, leftover `00` handed to the item).
 *
 * WHAT THEY DO NOT DO — no Unicode normalisation anywhere in the input path.
 *   `AddressInput.tsx:333` applies `.trim()` and `.toLowerCase()` and nothing
 *   else: no NFC, no VS-16 folding. Our canonical form must therefore be exactly
 *   what a user can type or paste; the wallet will not repair it. Our
 *   canonicalisation CARRIES VS-16 on text-presentation bases (V7-25, spec v8),
 *   so `❤️` is typeable from a phone keyboard and matches — but a paste of the
 *   bare `U+2764` misses, and a paste of `⭐️` (defensive VS-16 on an
 *   Emoji_Presentation=Yes base) misses the other way. Both directions are
 *   measured in `tests/TypedFormResolution.spec.ts`; G1 pins the VS-16-carrying
 *   canonical form through the collection.
 */

// The dependency runs ONE WAY, and it has to. `emojiZone.ts` is the zero-import
// single-file drop-in; this file is allowed to read it, and does, so that
// `assertZoneDeployed()` at the bottom can check BOTH copies of the collection
// address rather than only its own.
import {
    BASE_FORMAT as LEGACY_BASE_FORMAT,
    CATEGORIES as EMOJI_ZONE_CATEGORIES,
    EMOJI_ZONE,
    MYTONWALLET_ROW_SUFFIXES,
    PLACEHOLDER as EMOJI_ZONE_ADDRESS,
    canonicalLabel,
    matchEmojiZone,
} from '../emojiZone';
import { ALIAS_ZONE, ALIAS_ZONE_SHORT, CANONICAL_ZONE, ZONE_SUFFIXES } from './emojiNames';

// ---------------------------------------------------------------------------
// THE ADDRESS
// ---------------------------------------------------------------------------

/**
 * ####################################################################
 * ## PLACEHOLDER — NOT AN ADDRESS. THE ZONE IS NOT DEPLOYED YET.     ##
 * ## If you are a partner and you can read this string, stop and ask ##
 * ## us for the mainnet collection address before wiring anything.   ##
 * ####################################################################
 *
 * Every consumer of this file must fail loudly rather than silently resolving
 * against a placeholder, so this is a syntactically invalid address on purpose
 * — `Address.parse` throws on it (51 characters; a friendly address is 48).
 *
 * ==========================================================================
 * CORRECTED — "REPLACE IN EXACTLY ONE PLACE (HERE)" WAS FALSE
 * ==========================================================================
 * This block used to read: *"Replace in exactly one place (here) at mainnet
 * deploy; `emojiZone.ts`, `tonapiClient.ts` and both patches read it from
 * here."* `tonapiClient.ts` does read it from here (`import
 * { EMOJI_COLLECTION_ADDRESS, isZoneDeployed }`). The other three do not:
 *
 *   · `integration/emojiZone.ts` CANNOT import it. Zero imports is the point of
 *     that file — it is the single-file drop-in a wallet team pastes into their
 *     config — so it carries its own `PLACEHOLDER` const, used for BOTH
 *     `EMOJI_ZONE.resolver` and `EMOJI_ZONE.collection`. A SECOND HAND-EDIT.
 *   · Neither patch under `patches/` reads anything from TypeScript. They are
 *     text, and `opentonapi-zone-alias.patch` needs the **raw** `0:<64 hex>`
 *     spelling, which no `EQ…` grep will find.
 *   · `integration/zone.json` is a THIRD independent copy, in both spellings,
 *     because JSON cannot read a TS constant. It is gated by
 *     `zoneJsonProblems()` at the bottom of this file — run by
 *     `npx tsx integration/verifyZone.ts` — and NOT yet by preflight.
 *
 * The failure that wording invites is a silent half-fix: launch day substitutes
 * the constant below, `tsc` is clean, the suite is green, and the file we hand
 * integrators still says `EQ…DEPLOY`.
 *
 * `LAUNCH_DAY_ADDRESS_SITES` at the bottom of this file is the exhaustive,
 * machine-readable list; `assertZoneDeployed()` next to it is the check the kit
 * runs on itself, and it validates the `emojiZone.ts` copy too. Externally,
 * preflight checks **K-1** (this file) and **K-2** (`emojiZone.ts`) in
 * `scripts/preflightCore.ts` parse both literals and compare them against the
 * deployed collection — INFO on a rehearsal, FAIL under the mainnet table. The
 * two gates are named here so they cannot drift apart from this comment.
 */
export const EMOJI_COLLECTION_ADDRESS =
    'EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji';

/**
 * A TON friendly address is 36 bytes — flag, workchain, 32-byte hash, CRC-16 —
 * which is exactly 48 base64url characters. The placeholder is 51 and cannot be
 * one.
 *
 * WHY NOT `includes('_')`, WHICH IS WHAT THIS USED TO BE. Base64URL's alphabet
 * IS `[A-Za-z0-9_-]`, so roughly half of all real mainnet addresses contain an
 * underscore ((63/64)^46 ≈ 0.49 do not). `isZoneDeployed()` would therefore have
 * gone on returning `false` for a correctly substituted address about half the
 * time, and `tonapiClient` would have refused every call with
 * `code: 'not_deployed'` — a coin-flip outage introduced by doing the launch
 * step right. Shape, not spelling.
 *
 * This does NOT verify the CRC or the workchain; `Address.parse` does, and
 * preflight K-1 runs it. This check exists so the shipped kit needs no address
 * library to know it is unconfigured.
 */
const FRIENDLY_ADDRESS = /^[A-Za-z0-9_-]{48}$/;

/**
 * True once a real address has been substituted **above, in this file**.
 *
 * DELIBERATELY NARROW, and named for what it answers: it is the gate
 * `tonapiClient` gets to consult without reaching for a second module, and an
 * integrator who only ever pastes `zoneDescriptor.ts` + `tonapiClient.ts` must
 * not be told their working setup is undeployed. For the whole-kit question —
 * both copies present, equal, and threaded through every derived site — call
 * `assertZoneDeployed()`.
 */
export function isZoneDeployed(): boolean {
    return FRIENDLY_ADDRESS.test(EMOJI_COLLECTION_ADDRESS);
}

// ---------------------------------------------------------------------------
// baseFormat
// ---------------------------------------------------------------------------

/**
 * THE EMOJI-PERMITTING `baseFormat`.
 *
 * Covers every shape the frozen namespace can produce:
 *   \p{Extended_Pictographic}   the pictographic bases
 *   \u{FE0F}                    VS-16, which the canonical form REQUIRES on
 *                               text-presentation bases (☎️, ❤️, ✔️)
 *   \u{200D}                    ZWJ, inside RGI sequences (👩‍💻, 🏳️‍🌈)
 *   \u{20E3} + #*0-9            keycaps (#️⃣ *️⃣ 1️⃣) — note the ASCII bases
 *   \u{1F1E6}-\u{1F1FF}         regional indicators (flags)
 *   \u{E0020}-\u{E007F}         TAG characters (🏴󠁧󠁢󠁥󠁮󠁧 🏴󠁧󠁢󠁳󠁣󠁴 🏴󠁧󠁢󠁷󠁬󠁳)
 *
 * The `{1,80}` quantifier counts CODE POINTS under `/u`, not bytes and not
 * UTF-16 units. The real worst case is 7 clusters × 7 code points (a
 * subdivision flag) = 49, so 80 is a loose ceiling with room for a future
 * cluster shape. The CHAIN enforces the bounds that matter — 110 bytes (R24-3
 * moved it from 111; this line said 111) and 7 emoji — and this regex must never
 * be the thing that decides.
 *
 * IT ERRS PERMISSIVE ON PURPOSE. A false accept costs one wasted RPC. A false
 * reject is a name the user owns that their wallet says does not exist, with no
 * error message and no way to tell the difference from a typo. Every one of the
 * four zones already in `TON_DNS_ZONES` makes the same trade.
 *
 * Identical to `integration/emojiZone.ts`'s `BASE_FORMAT`, which
 * `tests/IntegrationDescriptor.spec.ts` pins against the frozen table — all 728
 * canonical sequences and 1,359 code points must match, and a fixed set of
 * non-names must not. Re-exported rather than re-typed so the two cannot drift.
 */
export const EMOJI_BASE_FORMAT: RegExp = LEGACY_BASE_FORMAT;

// ---------------------------------------------------------------------------
// CORRECTIONS — claims this file made that turned out to be false
// ---------------------------------------------------------------------------

/**
 * `isUnofficial` — THE CLAIM WAS WRONG, AND IT ARGUED AGAINST OUR OWN ENTRY.
 *
 * WHAT THIS FILE USED TO SAY, in two places (the header field table and the
 * comment on the field itself):
 *
 *   "`TON_DNS_ZONES` filters these out when `IS_FEATURE_LIMITED` (the App Store
 *    build). True for every third-party zone."
 *   "…it is what excludes the zone from the App Store build — a constraint to
 *    accept, not to argue with."
 *
 * IT DOES NOT EXCLUDE THE ZONE FROM THE APP STORE BUILD. The flag is:
 *
 *   IS_FEATURE_LIMITED = IS_TON_BRAND = IS_CORE_WALLET && !IS_GRAM_WALLET
 *
 * so it is true only in the legacy **TON Wallet** flavour. Two independent
 * consequences, both verified:
 *
 *   · Setting `IS_GRAM_WALLET=1` forces `IS_FEATURE_LIMITED=false`, so **Gram
 *     Wallet ships the FULL zone table, unofficial zones included.** Their own
 *     `src/config.matrix.test.ts` asserts exactly this.
 *   · The ordinary MyTonWallet App Store build is not `IS_CORE_WALLET` either,
 *     so it is not feature-limited and never was.
 *
 * CORROBORATION, so this does not rest on one reading: `IS_STAKING_DISABLED`
 * is defined as `IS_FEATURE_LIMITED`, and the Gram Wallet App Store tagline is
 * "Buy, send, **stake** Gram". Staking is on, therefore `IS_FEATURE_LIMITED` is
 * off, therefore the zone filter is off.
 *
 * NATIVE BUILDS DO NOT FILTER AT ALL: the iOS "Air" target has no filtering
 * mechanism for this field, and Android carries the field but never reads it.
 *
 * WHY THIS MATTERED. The old comment turned a free, honest field into a cost we
 * told ourselves we were paying, and `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` ask 3
 * carried the consequence: "Ask about `isUnofficial` explicitly… Raise it as a
 * question rather than trying to slip through without it." That framing invited
 * a reviewer to weigh a trade-off that does not exist. We keep `isUnofficial:
 * true` (it is true, and it matches `.vip` and `.grm`); we delete the argument.
 */
export const ISUNOFFICIAL_CORRECTION = {
    wasClaimed: 'isUnofficial: true excludes the zone from the App Store build',
    isActually: 'IS_FEATURE_LIMITED = IS_CORE_WALLET && !IS_GRAM_WALLET — legacy TON Wallet only',
    gramWalletGetsUnofficialZones: true,
    appStoreBuildGetsUnofficialZones: true,
    nativeIosFiltersOnThisField: false,
    nativeAndroidFiltersOnThisField: false,
    corroboration: 'IS_STAKING_DISABLED = IS_FEATURE_LIMITED; Gram\'s App Store tagline says "stake"',
    verifiedAt: '2026-08-13',
} as const;

/**
 * THE TWO-FOR-ONE WE DID NOT KNOW WE WERE ASKING FOR.
 *
 * `VERIFIED_TON_COLLECTIONS` in `src/api/chains/ton/util/metadata.ts` is built as
 *
 *   [...MW_CARDS, NOTCOIN, ...TON_DNS_ZONES.map(({ resolver }) => resolver)]
 *
 * so the zone entry's `resolver` — which for us is the COLLECTION — is added to
 * the verified-collection set as a side effect. Our names therefore survive
 * "hide unverified NFTs" in MyTonWallet and Gram Wallet with **no backend
 * allowlisting, no GetGems verification and no ton-assets merge**. Those asks
 * (playbook 1 and 6) still matter for Tonkeeper and GetGems; they are simply not
 * on the critical path for the two wallets this entry reaches.
 *
 * This is a reason to raise the priority of the zone-entry ask, and it is worth
 * one sentence in the PR body — reviewers like knowing the second-order effect
 * of the line they are merging.
 */
export const VERIFIED_COLLECTION_SIDE_EFFECT = {
    file: 'src/api/chains/ton/util/metadata.ts:72-76',
    symbol: 'VERIFIED_TON_COLLECTIONS',
    derivation: '[...MW_CARDS, NOTCOIN, ...TON_DNS_ZONES.map(({ resolver }) => resolver)]',
    effect: 'the zone entry marks our collection verified; names survive "hide unverified NFTs"',
    verifiedAt: '2026-08-19',
} as const;

/**
 * WHY THE FIRST PR ASKS FOR ONE SUFFIX AND NOT THREE.
 *
 * `src/api/chains/ton/util/tonCore.ts:346` builds an NFT's display name as
 *
 *     `${getDomain()}.${zone.suffixes[0]}`
 *
 * `suffixes[0]` — the FIRST element, which the file's own ordering convention
 * ("shortest to longest") makes the SHORTEST spelling. Ship
 * `['emj', 'emoji', 'emojiverse.ton']` and every name in the collection renders
 * as `🚀🌙.emj`: in the NFT list, in the domain tab, and in the send
 * confirmation — the one screen where the string a user re-reads has to be the
 * string they were handed. It would also be the spelling most likely to be
 * copied back out and pasted into a client that cannot resolve it: `.emj` is
 * ours alone, and it loses 1,345 of the 1,855 single-emoji names to Tonkeeper's
 * length gate on the way (see `TONKEEPER_LENGTH_GATE`).
 *
 * `['emojiverse.ton']` makes the canonical display correct by construction, and
 * costs the aliases nothing permanent — they are a second PR.
 */
export const NFT_DISPLAY_NAME_DERIVATION = {
    file: 'src/api/chains/ton/util/tonCore.ts:346',
    expression: '`${getDomain()}.${zone.suffixes[0]}`',
    consequenceIfAliasesFirst: 'every emoji NFT displays as 🚀🌙.emj',
    decision: "ship suffixes: ['emojiverse.ton'] in PR 1; aliases in PR 2",
    verifiedAt: '2026-08-19',
} as const;

/**
 * HOW A ZONE IS ACTUALLY SELECTED — the correction that changes what we promise.
 *
 * `src/util/dns.ts:24-49`, read at source 2026-08-19 (`@9e506b18`, v26.8.8):
 *
 *   for each zone in ALL_TON_DNS_ZONES        <- FIRST MATCH WINS, table order
 *       for i = suffixes.length-1 down to 0   <- reverse, WITHIN one zone
 *           if (!domain.endsWith('.' + suffix)) continue;
 *           base = domain without the suffix
 *           if (!baseFormat.test(base)) continue;   <- the only filter there is
 *           -> this zone
 *
 * This kit said the reverse iteration is what lets `🚀🌙.emojiverse.ton` beat
 * the `ton` row. It is not: `ton` is index 0 in the outer loop, so it is tried
 * FIRST, with base `🚀🌙.emojiverse`. It loses only because
 * `/^([-\da-z]+\.){0,2}[-\da-z]{4,126}$/i` rejects an emoji base and the loop
 * `continue`s to the next zone.
 *
 * TWO THINGS FOLLOW, AND BOTH BELONG IN THE PR BODY:
 *
 *   · Our row works for a reason that lives in SOMEONE ELSE'S regex. Widen the
 *     `.ton` `baseFormat` to admit non-ASCII and our row becomes unreachable
 *     dead code — silently, with no test failing on their side, because the
 *     `.ton` walk still "resolves" (to the `.ton` root, which knows
 *     `emojiverse.ton` and nothing under it).
 *   · An ASCII sub-label under our parent ALREADY takes the `.ton` path:
 *     `({0,2})` allows two dotted labels, so `alice.emojiverse.ton` is walked
 *     today, unmodified. That is the pre-merge demo.
 */
export const GET_DNS_DOMAIN_ZONE_SEMANTICS = {
    file: 'src/util/dns.ts:24-49',
    zoneSelection: 'first match wins, ALL_TON_DNS_ZONES order (ton is index 0)',
    suffixIteration: 'reverse, within one zone only (line 31)',
    onlyFilter: 'if (!baseFormat.test(base)) continue;',
    whyOurRowIsReached: "the .ton row's ASCII baseFormat rejects an emoji base and continues",
    fragility: 'widening the .ton baseFormat would make our row unreachable dead code',
    alreadyWorksUnmodified: 'alice.emojiverse.ton — ({0,2}) allows two dotted sub-labels',
    verifiedAt: '2026-08-19',
} as const;

/**
 * TONKEEPER NEEDS NO CLIENT CHANGE AT ALL — state this before they ask what the
 * ask is. `seeIfInvalidDns`
 * (`packages/uikit/src/components/transfer/RecipientView.tsx:63-71`,
 * `tonkeeper/tonkeeper-web@4942adcd`) is:
 *
 *     value.length < 8 || value.length === 48 || value.length === 52
 *       || seeIfValidTonAddress(value) || seeIfValidTronAddress(value)
 *
 * A LENGTH CHECK. No character class, no suffix allowlist, on any platform.
 * Tonkeeper's dependency is tonapi, not its own code, so the tonapi ask (§3 of
 * the PR kit) is the whole Tonkeeper integration.
 *
 * THE ONE TRAP: `value.length` is UTF-16 units. `🚀.emj` is 6 and is rejected
 * in the text field before any network call; `🚀.emoji` is 8 and passes; every
 * `.emojiverse.ton` form passes. Publish the FQDN anywhere a user might paste.
 */
export const TONKEEPER_NO_CLIENT_CHANGE = {
    repo: 'tonkeeper/tonkeeper-web@4942adcd',
    file: 'packages/uikit/src/components/transfer/RecipientView.tsx:63-71',
    gate: 'value.length < 8 || === 48 || === 52 (UTF-16 units)',
    characterClass: null,
    clientChangeNeeded: false,
    dependency: 'tonapi — the zone override / DomainSuffixes line, not Tonkeeper code',
    trap: '🚀.emj is 6 UTF-16 units and is rejected; 🚀.emoji is 8 and passes',
    verifiedAt: '2026-08-19',
} as const;

/**
 * The measured cost of each spelling at Tonkeeper's gate, over the 1,855
 * single-emoji canonical units in the frozen table. Re-measured 2026-08-19.
 *
 * `.emj` drops the shortest and most valuable names first, which is exactly why
 * it is easy to miss in testing: multi-emoji names clear the gate and look fine.
 */
export const TONKEEPER_LENGTH_GATE = {
    unitsMeasured: 1855,
    dropped: { 'emj': 1345, 'emoji': 58, 'emojiverse.ton': 0 },
    rule: 'publish the FQDN on every string we do not control',
    verifiedAt: '2026-08-19',
} as const;

/**
 * WHAT THE PR CANNOT BUY, SO ASK FOR IT SEPARATELY AND IN WRITING.
 *
 * Domain expiry and linked-address data do not come from the chain in their
 * client. They come from `api.mywallet.io/dns/getDomains`
 * (`src/api/chains/ton/domains.ts:111`), which is their server. So:
 *
 *   · `isRenewable: true` puts the field in the config, but the renewal UI and
 *     the expiry-warning list are driven by that endpoint. Until Anyway Labs add
 *     our collection server-side, the flag is inert.
 *   · The same endpoint backs the "linked address" display.
 *
 * This is not a defect in their code and not something a fork PR can fix. Make
 * it an explicit, separate ask alongside the PR: *"the config entry is the open
 * -source half; adding the collection to `getDomains` is the half only you can
 * do."* Splitting it also keeps the small, mergeable change from being held
 * hostage to a server deploy — the same reasoning that separates playbook asks
 * 2 and 5 at tonapi.
 */
export const NOT_PATCHABLE_BY_PR = {
    endpoint: 'api.mywallet.io/dns/getDomains',
    callSite: 'src/api/chains/ton/domains.ts:111',
    gates: ['domain expiry', 'renewal UI (isRenewable)', 'linked-address data'],
    ask: 'Anyway Labs must add the collection server-side; not fixable by PR',
    verifiedAt: '2026-08-13',
} as const;

// ---------------------------------------------------------------------------
// The descriptor, in MyTonWallet's exact shape
// ---------------------------------------------------------------------------

/** Structurally identical to an element of MyTonWallet's `ALL_TON_DNS_ZONES`. */
export interface MyTonWalletDnsZone {
    suffixes: readonly string[];
    baseFormat: RegExp;
    resolver: string;
    collectionName: string;
    isUnofficial: boolean;
    isRenewable: boolean;
    isLinkable: boolean;
    isTelemint: boolean;
}

export const EMOJI_DNS_ZONE: MyTonWalletDnsZone = {
    /**
     * ALL THREE SPELLINGS THE CHAIN ANSWERS TO — which is NOT the same question
     * as "what should the first PR ask for". For the wallet row, send
     * `MYTONWALLET_LEAD_SUFFIXES` (`['emojiverse.ton']`) and
     * `renderMyTonWalletLeadEntry()`; see `NFT_DISPLAY_NAME_DERIVATION` for the
     * measured reason, which is that `suffixes[0]` is the display suffix and a
     * shortest-first list renders every name in the collection as `🚀🌙.emj`.
     *
     * Shortest first, matching the ordering comment in their own file
     * ("assuming the zones go from the shortest to the longest"), because
     * `getDnsDomainZone` iterates ONE ZONE'S suffix array in REVERSE so that
     * the longest spelling of that zone wins a tie. It does NOT decide which
     * zone wins — that is first-match-wins in table order, and `ton` is index
     * 0. `GET_DNS_DOMAIN_ZONE_SEMANTICS` has the measurement and the
     * consequence.
     *
     * The ordering still matters the day `emoji.ton` is acquired and added as a
     * fourth suffix: `🚀🌙.emoji.ton` ends with both `.emoji` and `.emoji.ton`,
     * and only shortest-first makes the longer, correct one win INSIDE this
     * row. Getting it right now costs nothing.
     *
     * THREE SUFFIXES, ONE NAME. `.emj` is a co-equal alias of `.emoji`, not a
     * second namespace — the collection consumes either zone label before the
     * name label is read, so both reach one item, one owner, one record set.
     * Adding them is one array element and nothing else: same `baseFormat`,
     * same `resolver`, same query bytes. Their `vip` row is the precedent
     * (`['vip', 'ton.vip', 'vip.ton']` — one zone, three spellings, one
     * resolver), and it is the shortest answer to "why three?" in the FOLLOW-UP
     * PR. Do not spend the first PR on it.
     *
     * Taken from `ZONE_SUFFIXES` rather than re-typed, so this artifact, the
     * paste block below and `integration/emojiZone.ts` cannot drift — they did,
     * and the drift is written up on `EMOJI_ZONE.suffixes` in that file.
     */
    suffixes: ZONE_SUFFIXES,
    baseFormat: EMOJI_BASE_FORMAT,
    /** The COLLECTION. See the note at the top on why `resolver` holds it. */
    resolver: EMOJI_COLLECTION_ADDRESS,
    collectionName: 'Emoji Name Service',
    /**
     * TRUE — and it costs us nothing. See `ISUNOFFICIAL_CORRECTION` above the
     * four-table section for what this comment used to claim and why that claim
     * was wrong. Short version: it does not exclude us from the App Store build,
     * it does not exclude us from Gram Wallet, and the sentence that used to sit
     * here ("a constraint to accept, not to argue with") was arguing against our
     * own entry on the strength of a mechanism that does not apply to it.
     *
     * It stays `true` because it is HONEST — we are not served by the
     * blockchain-config-#4 root — and because it matches `.vip` and `.grm`, the
     * two third-party precedents. Volunteering the conservative value removes a
     * reviewer's reason to hesitate; it does not remove a surface.
     */
    isUnofficial: true,
    /** Names are rental: a term, a 90-day grace, then anyone may re-register. */
    isRenewable: true,
    /**
     * TRUE, since R20-3.
     *
     * MyTonWallet implements "set as linked domain" by sending TEP-81
     * `change_dns_record` (op `0x4eb1f0f9`) to the NFT ITEM. This shipped as
     * `false` because our item's only record writer was `SetRecord`
     * (`0x7e5a9c02`) and everything else fell through to `465 ERR_UNKNOWN_OP` —
     * "shipping `true` would put a button in the wallet that takes the user's
     * gas and fails."
     *
     * R19/T3 measured the other side of that trade and it was worse than the
     * button: with no `change_dns_record` arm, a link attempt from ANY TEP-81
     * client hit the unknown-op arm, which REFUNDS AT EXIT 0. Silently accepted,
     * nothing written, no error a wallet can surface. `isLinkable: false` bought
     * us the removal of one button in one wallet and left the silent no-op
     * reachable from Tonkeeper, tonweb, and every dns.ton.org-style panel.
     *
     * R20-3 shipped the alias onto the same write path as `SetRecord` — one
     * function, so the guards, the 353/352-bit body checks and the rent charge
     * cannot diverge — and R20-5 moved the record rent to the mint so the write
     * lands at MyTonWallet's hardcoded `TON_GAS.changeDns` of 0.015 GRAM.
     * Measured end to end in audit/round20/wallets/.
     *
     * ONE SHAPE IS STILL REFUSED, deliberately: `key == 0` with no ref, which is
     * the RENEW button, not a link. It answers `477 ERR_RENEW_AT_REGISTRAR`
     * rather than pretending. See the `key == 0` arm in emoji_nft_item.tolk.
     */
    isLinkable: true,
    /** Not a telemint/Fragment collection; `get_domain_full` is not served. */
    isTelemint: false,
};

// ---------------------------------------------------------------------------
// The literal paste block
// ---------------------------------------------------------------------------

/**
 * THE SUFFIX LIST FOR THE FIRST PR. One entry, one spelling.
 *
 * `EMOJI_DNS_ZONE.suffixes` is what the chain answers to; this is what to put
 * in front of a reviewer. Three reasons, all measured, all in
 * `NFT_DISPLAY_NAME_DERIVATION` and `GET_DNS_DOMAIN_ZONE_SEMANTICS`:
 *
 *   1. `suffixes[0]` is the NFT display suffix. Shipping the three-item list
 *      renders every name in the collection as `🚀🌙.emj`.
 *   2. `.emojiverse.ton` is self-verifying before the merge — resolve
 *      `emojiverse.ton` through the ordinary `.ton` root and read
 *      `dns_next_resolver`. `.emj` and `.emoji` have no on-chain root to check.
 *   3. `alice.emojiverse.ton` already passes their unmodified `.ton` row, so a
 *      reviewer can watch the walk work before accepting a line of ours.
 *
 * The aliases are a second PR, sent after the first is merged and there are
 * names to point at.
 */
export const MYTONWALLET_LEAD_SUFFIXES = [CANONICAL_ZONE] as const;

/**
 * The exact text to insert into `ALL_TON_DNS_ZONES`, after the `grm` entry.
 * Kept as a string so `audit/round18/tonapi/` can assert that it stays in sync
 * with `EMOJI_DNS_ZONE` above — a PR body and a runtime object that disagree is
 * the classic way this kind of artifact rots.
 *
 * `%SUFFIXES%` and `%COLLECTION%` are substituted by the render functions, so
 * the block a reviewer pastes and the object CI checks are the same data by
 * construction. That is not hypothetical tidiness: the two published
 * descriptors had already drifted to different suffix lists before this was
 * wired up.
 *
 * USE `renderMyTonWalletLeadEntry()` FOR THE PR. `renderMyTonWalletEntry()`
 * defaults to all three spellings and is the FOLLOW-UP shape; the default is
 * kept because `audit/round18/tonapi/B_offchain_module.spec.ts` (O8) pins the
 * rendered text against `EMOJI_DNS_ZONE.suffixes` field for field.
 */
export const MYTONWALLET_ENTRY_TEMPLATE = `  {
    // Emoji DNS names. One zone; \`.emojiverse.ton\` is the canonical spelling
    // and the one this row publishes — it is also \`suffixes[0]\`, which
    // \`util/tonCore.ts\` uses to build the NFT's display name.
    suffixes: [%SUFFIXES%],
    // Emoji names: pictographics, VS-16, ZWJ sequences, keycaps (incl. the
    // ASCII bases # * 0-9), regional-indicator flags and TAG subdivision flags.
    // Permissive pre-filter; the contract enforces 110 bytes / 7 emoji.
    baseFormat: /^[\\p{Extended_Pictographic}\\u{FE0F}\\u{200D}\\u{20E3}\\u{1F1E6}-\\u{1F1FF}\\u{E0020}-\\u{E007F}#*0-9]{1,80}$/u,
    // The COLLECTION — same convention as the \`ton\` row above, whose resolver
    // is the .ton collection. It answers dnsresolve as a router and delegates
    // to each name's own NFT item.
    resolver: '%COLLECTION%',
    collectionName: 'Emoji Name Service',
    isUnofficial: true,
    isRenewable: true,
    isLinkable: true,
    isTelemint: false,
  },`;

/**
 * The FOLLOW-UP shape: every spelling the chain answers to.
 *
 * @param collection the deployed collection address (friendly `EQ…` form)
 * @param suffixes   the row's suffix list; the default is pinned by CI
 */
export function renderMyTonWalletEntry(
    collection = EMOJI_COLLECTION_ADDRESS,
    suffixes: readonly string[] = EMOJI_DNS_ZONE.suffixes,
): string {
    return MYTONWALLET_ENTRY_TEMPLATE
        .replace('%SUFFIXES%', suffixes.map((s) => `'${s}'`).join(', '))
        .replace('%COLLECTION%', collection);
}

/** The PR-1 shape: `['emojiverse.ton']` alone. This is the one to send. */
export function renderMyTonWalletLeadEntry(collection = EMOJI_COLLECTION_ADDRESS): string {
    return renderMyTonWalletEntry(collection, MYTONWALLET_LEAD_SUFFIXES);
}

// ---------------------------------------------------------------------------
// THE FOUR TABLES — the correction that changes the SIZE of the ask
// ---------------------------------------------------------------------------

/**
 * WHAT THIS FILE AND `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` USED TO SAY:
 * *"one array entry in `src/config.ts`"*, *"9 lines, one file"*.
 *
 * THAT IS THE WEB AND EXTENSION FIX, AND IT IS NOT THE APP STORE APP.
 *
 * The App Store app is the native **"Air"** build: native Swift/Kotlin UI with
 * an embedded JS core. A name entered there must pass **both** the native
 * validation gate **and** the TS gate. Patch only `src/config.ts` and a Gram
 * Wallet or MyTonWallet user on iOS still sees "invalid address format" —
 * rejected by Swift before the JS core is ever consulted.
 *
 * ============================================================================
 * FOUR TABLES, THREE SHAPES, AND ONLY ONE OF THEM RESOLVES ANYTHING
 * ============================================================================
 * Re-read at source 2026-08-19 (`mytonwallet-org/mytonwallet@9e506b18`,
 * v26.8.8). The previous version of this section described all four as if they
 * held the same struct. They do not, and a patch written against the wrong
 * shape does not compile:
 *
 *   1. `src/config.ts:1049` — the real zone struct (`baseFormat` on line 1011
 *      for the `ton` row). THE ONLY PLACE `resolver` MEANS ANYTHING. Covers
 *      web, the extension, and the JS core embedded in both native apps.
 *   2. `mobile/ios/.../WalletContext/Helpers/DNSHelpers.swift:15` — a
 *      `private struct ZonesRegex` holding FOUR standalone, FULL-DOMAIN
 *      `NSRegularExpression`s, then `private let regexes = [...]`. No struct
 *      fields, no suffix list, no resolver: the suffix is baked into each
 *      pattern.
 *   3. `mobile/android/.../helpers/DNSHelpers.kt:58` — the TS shape, one
 *      `DnsZone(...)` per zone.
 *   4. `mobile/android/.../blockchain/TonConfig.kt:52` — an inline
 *      `listOf(Regex(...))` inside `isValidDNS`. Regex only.
 *
 * Plus a fifth site that is not a table but is part of the review surface:
 *   5. `src/util/dns.test.ts:42` — the zone fixture. Add cases here or the PR
 *      looks untested.
 *
 * THE NATIVE FILES NEVER RESOLVE. `grep -rln "dnsresolve|dnsResolve|
 * resolveAddressByDomain" mobile/` returns nothing; iOS runs the TS core
 * through `JSWebViewBridge`. So `resolver` and `collectionName` are meaningless
 * in sites 2-4, and the address does not appear in those patches at all — they
 * are a character class and a suffix, nothing else.
 *
 * ============================================================================
 * THEY HAVE ALREADY DRIFTED FROM EACH OTHER — SAY SO HONESTLY
 * ============================================================================
 * "One entry in four files" understates the review surface, because the four
 * are not copies of one table. Their own divergences, re-verified 2026-08-19:
 *
 *   | zone        | TS          | iOS Swift    | Android Kotlin       |
 *   |-------------|-------------|--------------|----------------------|
 *   | `t.me`      | `{4,32}`    | **`{4,126}`**| —                    |
 *   | suffix list | `['grm']`   | `['grm']`    | **`["gram","grm"]`** |
 *
 * A `.gram` label validates on Android and nowhere else; a Telegram username of
 * 33-126 characters validates on iOS and nowhere else. That is worth stating
 * plainly — as an observation, not a gotcha. It reframes the ask from *"please
 * list our zone"* to *"here is one zone added consistently across the four
 * places that disagree"*, and it tells the reviewer why the PR touches four
 * files instead of one.
 *
 * ============================================================================
 * `\p{Extended_Pictographic}` DOES NOT COMPILE IN JAVA. THIS IS NOT A CAVEAT.
 * ============================================================================
 * Measured, not assumed — see `JAVA_PROPERTY_MEASUREMENT` below. On OpenJDK
 * 21.0.10:
 *
 *     Pattern.compile("[\\p{Extended_Pictographic}]")
 *     -> java.util.regex.PatternSyntaxException:
 *        Unknown character property name {Extended_Pictographic}
 *
 * Both Kotlin sites hold their patterns in `val`s evaluated at class
 * initialisation, so a literal copy of our JS regex is not a name that gets
 * rejected — it is an `ExceptionInInitializerError` the first time the app
 * touches DNS validation. An app crash, shipped by us, in their PR.
 *
 * `\p{IsExtended_Pictographic}` (the `Is` prefix) DOES compile on JDK 21, and
 * `\p{IsEmoji}` compiles too — but AOSP's `java.util.regex` lags OpenJDK and
 * was not testable here, so neither is safe to ship blind.
 *
 * THEREFORE: the Kotlin and Swift snippets below ship EXPLICIT CODE-POINT
 * RANGES (`EMOJI_CLASS_EXPLICIT_RANGES`), which every engine understands —
 * `\x{...}` has been in `java.util.regex` since Java 7 and in ICU since
 * forever. Only the TypeScript entry keeps `\p{Extended_Pictographic}`, because
 * that is the engine it was measured on.
 */
export const ZONE_TABLE_FILES = [
    {
        n: 1,
        path: 'src/config.ts:1049',
        symbol: 'ALL_TON_DNS_ZONES',
        shape: 'the zone struct: suffixes, baseFormat, resolver, flags',
        covers: 'web, extension, and the JS core embedded in both native apps',
        language: 'ts',
        resolves: true,
    },
    {
        n: 2,
        path: 'mobile/ios/Air/SubModules/WalletContext/Helpers/DNSHelpers.swift:15',
        symbol: 'private struct ZonesRegex + private let regexes = [...]',
        shape: 'four standalone FULL-DOMAIN NSRegularExpressions; no struct fields',
        covers: 'iOS native UI validation (App Store app)',
        language: 'swift',
        resolves: false,
    },
    {
        n: 3,
        path: 'mobile/android/air/SubModules/WalletContext/.../helpers/DNSHelpers.kt:58',
        symbol: 'DnsZone(...)',
        shape: 'the TS shape, one DnsZone per zone — but nothing here resolves',
        covers: 'Android native UI validation',
        language: 'kotlin',
        resolves: false,
    },
    {
        n: 4,
        path: 'mobile/android/air/SubModules/WalletCore/.../models/blockchain/TonConfig.kt:52',
        symbol: 'isValidDNS — inline listOf(Regex(...))',
        shape: 'regex list only',
        covers: 'Android chain-level validation',
        language: 'kotlin',
        resolves: false,
    },
    {
        n: 5,
        path: 'src/util/dns.test.ts:42',
        symbol: 'the zone fixture',
        shape: 'test data, not a table — but the PR needs cases here',
        covers: 'their own regression coverage',
        language: 'ts',
        resolves: false,
    },
] as const;

/** Their own cross-platform divergences, cited in the PR body as observation. */
export const ZONE_TABLE_DRIFT = [
    { zone: 't.me', ts: '{4,32}', ios: '{4,126}', android: '—' },
    { zone: 'suffix list', ts: "['grm']", ios: "['grm']", android: "['gram','grm']" },
] as const;

/**
 * `ZONE_TABLE_DRIFT` is a claim about someone else's repository, so it is dated
 * and it will rot. Re-read all five sites before submitting; if a row has been
 * reconciled upstream, drop it from the PR body rather than shipping a bug
 * report that is no longer true. That is the cheapest way to lose the reviewer.
 */
export const ZONE_TABLE_DRIFT_VERIFIED_AT = '2026-08-19' as const;

/**
 * The regex-engine measurement the native patches are built on. Re-run it
 * before submitting if their toolchain has moved:
 *
 *     jshell> java.util.regex.Pattern.compile("[\\p{Extended_Pictographic}]")
 */
export const JAVA_PROPERTY_MEASUREMENT = {
    jdk: 'OpenJDK 21.0.10 (2026-01-20)',
    'p{Extended_Pictographic}':
        'PatternSyntaxException: Unknown character property name {Extended_Pictographic}',
    'p{IsExtended_Pictographic}': 'compiles; matches 🚀🌙',
    'p{IsEmoji}': 'compiles; matches 🚀🌙',
    'x{...} ranges': 'compiles; matches 🚀🌙 — Java 7+, and ICU for Swift',
    explicitRangesMeasured:
        'the exact class shipped in ANDROID_DNSHELPERS_PATCH was compiled by java.util.regex '
        + 'and run against all 1,855 canonical units of the frozen table: 0 rejected. '
        + '7×(widest legal cluster) accepted; alice.emojiverse.ton, 🚀🌙.ton and '
        + 'a🚀.emojiverse.ton rejected; 🚀🌙.EMOJIVERSE.TON accepted under CASE_INSENSITIVE',
    whyItMatters:
        'both Kotlin sites hold the pattern in a val evaluated at class init, so the '
        + 'property form is an ExceptionInInitializerError on the first DNS check — an app '
        + 'crash, not a rejected name',
    aospCaveat: 'AOSP\'s java.util.regex lags OpenJDK and was not testable here',
    decision: 'ship explicit code-point ranges in Kotlin AND Swift',
    measuredAt: '2026-08-19',
} as const;

/**
 * The JS/ICU character class as one string, so the TypeScript row and
 * `EMOJI_BASE_FORMAT` cannot drift. Verified 18/18 against their real
 * `getDnsDomainZone` with **zero regressions to the four existing zones**.
 *
 * THE NATIVE PATCHES DO NOT USE THIS ONE. They use
 * `EMOJI_CLASS_EXPLICIT_RANGES` below, because `\p{Extended_Pictographic}` does
 * not compile in `java.util.regex` — see `JAVA_PROPERTY_MEASUREMENT`.
 * `audit/round27/resolve/D_prefilters.spec.ts` drives both classes against the
 * whole frozen namespace so the two spellings cannot diverge in coverage.
 */
export const EMOJI_CLASS_JS =
    '\\p{Extended_Pictographic}\\u{FE0F}\\u{200D}\\u{20E3}'
    + '\\u{1F1E6}-\\u{1F1FF}\\u{E0020}-\\u{E007F}#*0-9';

/**
 * THE SAME CHARACTER CLASS WITH NO UNICODE-PROPERTY DEPENDENCY — the form the
 * Kotlin and Swift patches ship, spelled as a native string expression so it can
 * be pasted verbatim into either language.
 *
 * WHY THIS IS THE DEFAULT AND NOT A FALLBACK. `\p{Extended_Pictographic}` is a
 * `PatternSyntaxException` in `java.util.regex` (measured: see
 * `JAVA_PROPERTY_MEASUREMENT`), and both Android sites hold their patterns in
 * `val`s evaluated at class init — so the property form does not reject a name,
 * it crashes the app on the first DNS check. ICU (Swift) does support the
 * property, but shipping ONE class in both native files is what keeps them from
 * drifting the way `t.me` and `grm` already have, and it removes any dependence
 * on which ICU version a given iOS release carries.
 *
 * GENERATED, not hand-written. `audit/round9/derive-codepoint-ranges.ts` reads
 * the frozen emoji table (`wrappers/emoji-table.json`, sha256 `321e9327…`, 2,055
 * units / 1,384 distinct code points), computes the exact set the namespace can
 * produce, then merges across gaps ≤ 24 below the tag plane. Output: **41
 * ranges, 2,077 code points, 693 over, `covers all legal: true`.** Regenerate
 * rather than hand-editing — and regenerate if the table is ever re-frozen,
 * because unlike a Unicode property this does not track releases on its own.
 *
 * It is TIGHTER than the property form, and that is safe here: it over-accepts
 * only 693 code points that are not names, and a pre-filter's only hard
 * requirement is that it never false-rejects a legal name. The chain remains the
 * authority for everything else. `audit/round27/resolve/D_prefilters.spec.ts`
 * drives this class against every canonical unit in the frozen table.
 */
export const EMOJI_CLASS_EXPLICIT_RANGES = String.raw`"[#*0-9" +
    "\\x{00A9}\\x{00AE}\\x{200D}\\x{203C}-\\x{2049}\\x{20E3}" +
    "\\x{2122}-\\x{2139}\\x{2194}-\\x{21AA}\\x{231A}-\\x{2328}\\x{23CF}" +
    "\\x{23E9}-\\x{23FA}\\x{24C2}\\x{25B6}-\\x{25C0}" +
    "\\x{2600}-\\x{2764}\\x{2795}-\\x{27BF}\\x{2934}-\\x{2935}" +
    "\\x{2B05}-\\x{2B1C}\\x{2B50}-\\x{2B55}\\x{3030}-\\x{303D}" +
    "\\x{3297}-\\x{3299}\\x{FE0F}" +
    "\\x{1F004}\\x{1F0CF}\\x{1F170}-\\x{1F19A}\\x{1F1E6}-\\x{1F251}" +
    "\\x{1F300}-\\x{1F550}\\x{1F56F}-\\x{1F64F}\\x{1F680}-\\x{1F6FC}" +
    "\\x{1F7E0}-\\x{1F7F0}\\x{1F90C}-\\x{1F9FF}\\x{1FA70}-\\x{1FAF8}" +
    "\\x{E0062}-\\x{E0063}\\x{E0065}\\x{E0067}\\x{E006C}\\x{E006E}" +
    "\\x{E0073}-\\x{E0074}\\x{E0077}\\x{E007F}" +
    "]{1,80}"`;

/**
 * Patch 2 — iOS, `DNSHelpers.swift:15`.
 *
 * THE SHAPE IS NOT THE TS SHAPE. This file holds a `private struct ZonesRegex`
 * of standalone, FULL-DOMAIN `NSRegularExpression`s and a `private let regexes`
 * array below it. There is no `suffixes` field and no `resolver` field, and
 * nothing in `mobile/` ever resolves — so this patch is a pattern and an array
 * element, and the collection address does not appear in it at all.
 *
 * One shared `emojiBase` constant is introduced because the class is 13 lines;
 * inline it into the pattern if the reviewer prefers. `try!` matches the file's
 * existing style — the pattern is a compile-time constant, so it cannot throw.
 */
export const IOS_SWIFT_PATCH = String.raw`// DNSHelpers.swift:15 — inside the private struct ZonesRegex, alongside the
// four existing full-domain patterns, then one more element in the private let
// regexes array below it.
//
// Explicit code-point ranges rather than \p{Extended_Pictographic}: ICU does
// support the property, but the Android sites cannot use it (it is a
// PatternSyntaxException in java.util.regex), and one class across both native
// files is what keeps them from drifting apart the way t.me already has.
static let emojiBase =
    ${EMOJI_CLASS_EXPLICIT_RANGES}

static let emojiverse = try! NSRegularExpression(
    pattern: "^" + emojiBase + "\\.emojiverse\\.ton$",
    options: [.caseInsensitive])

// private let regexes = [
//     ZonesRegex.ton, ZonesRegex.tMe, ZonesRegex.vip, ZonesRegex.grm,
//     ZonesRegex.emojiverse,          // <- added
// ]`;

/**
 * Patch 3 — Android UI, `DNSHelpers.kt:58`. The TS shape: one `DnsZone(...)`
 * per zone. Copy the `grm` row above it and change the two fields that matter;
 * `resolver` / `collectionName` are inert here because nothing under `mobile/`
 * calls `dnsresolve` (verified by grep, 2026-08-19), so if your `DnsZone` has
 * no such fields, that is not a problem to solve — drop them.
 *
 * The trailing `$` in `"$"` is a literal end-anchor, not a Kotlin template: a
 * `$` interpolates only when followed by an identifier or `{`.
 */
export const ANDROID_DNSHELPERS_PATCH = String.raw`// DNSHelpers.kt:58 — one more DnsZone(...) in the same list.
// Explicit code-point ranges: \p{Extended_Pictographic} does NOT compile in
// java.util.regex (PatternSyntaxException: Unknown character property name),
// and this val is initialised at class load, so the property form would be an
// ExceptionInInitializerError on the first DNS check rather than a rejected name.
private const val EMOJI_BASE =
    ${EMOJI_CLASS_EXPLICIT_RANGES}

DnsZone(
    suffixes = listOf("emojiverse.ton"),
    baseFormat = Regex("^" + EMOJI_BASE + "$", RegexOption.IGNORE_CASE),
    // the remaining fields exist only to mirror the TS row; nothing on this
    // path resolves, so copy them from the grm row above or omit them
    collectionName = "Emoji Name Service",
    isUnofficial = true,
)`;

/**
 * Patch 4 — Android chain-level, `TonConfig.kt:52`. `isValidDNS` holds an
 * inline `listOf(Regex(...))`: one more element, regex only.
 *
 * THE CLASS IS REPEATED RATHER THAN SHARED because this is a different Gradle
 * module (`WalletCore`) from `DNSHelpers.kt` (`WalletContext`). That is also
 * why their four tables drift, and it is why `EMOJI_CLASS_EXPLICIT_RANGES`
 * exists on our side: two copies that came from one string.
 */
export const ANDROID_TONCONFIG_PATCH = String.raw`// TonConfig.kt:52 — isValidDNS, the SECOND Android gate. A name must pass both
// this and DNSHelpers.kt; they are separate modules and are currently allowed
// to disagree (see ZONE_TABLE_DRIFT).
private const val EMOJI_BASE =
    ${EMOJI_CLASS_EXPLICIT_RANGES}

fun isValidDNS(dns: String): Boolean {
    val patterns = listOf(
        // ... the existing Regex(...) entries, unchanged ...
        Regex("^" + EMOJI_BASE + "\\.emojiverse\\.ton$", RegexOption.IGNORE_CASE),
    )
    return patterns.any { it.matches(dns) }
}`;

/**
 * KEPT UNDER ITS OLD NAME because `audit/round27/resolve/D_prefilters.spec.ts`
 * imports it, but it is no longer a fallback: it is the class the Kotlin and
 * Swift patches above ship, wrapped in the Kotlin declaration it lands in. See
 * `EMOJI_CLASS_EXPLICIT_RANGES` for the derivation and the measurement.
 */
export const ANDROID_EXPLICIT_RANGES_FALLBACK = String.raw`// No Unicode-property support required — the DEFAULT for both native files.
// Generated by audit/round9/derive-codepoint-ranges.ts against the frozen table
// (2,055 units / 1,384 code points). 41 ranges; "covers all legal: true".
private const val EMOJI_BASE =
    ${EMOJI_CLASS_EXPLICIT_RANGES}`;

/**
 * Gram Wallet's brand surface is NOT MyTonWallet's, even though the code is.
 * An `mtw://` deep link will not open Gram Wallet. Anything we publish — QR,
 * "open in wallet" button, TonConnect manifest allowlist — needs the Gram forms
 * as well as the MyTonWallet ones.
 */
export const GRAM_WALLET_BRAND = {
    upstreamRepo: 'mytonwallet-org/mytonwallet',
    buildFlag: 'IS_GRAM_WALLET',
    buildCommand: 'npm run gram:build:production',
    iosScheme: 'GramWallet.xcscheme',
    androidFlavour: 'gram',
    androidApplicationId: 'io.gramwallet.app',
    vendor: 'Anyway Labs FZCO / My Wallet Apps Ltd.',
    support: 'https://t.me/mysupport',
    web: 'wallet.ton.org (now Gram Wallet Web)',
    firstSeen: '2026-04-29 (v4.9.0)',
    deepLinks: ['gramwallet://', 'gramwallet-tc://'],
    universalLink: 'https://go.gramwallet.io',
    tonConnect: {
        appName: 'gramwallet',
        bridgeUrl: 'https://tonconnectbridge.mytonwallet.org/bridge/',
        universalUrl: 'https://connect.gramwallet.io',
    },
    verifiedAt: '2026-08-13',
} as const;

/**
 * OPPORTUNITY, NOT CONFLICT — the only Gram-specific DNS code is a hook we can
 * use. `getTelegramAvatarUrlFromDomain` (`src/util/dns.ts:49`) pulls a Telegram
 * avatar for `.t.me` names, i.e. there is already precedent for zone-conditional
 * UI enrichment in this exact file. An emoji name could render its own glyph as
 * the account avatar through the same hook — no network call at all, which makes
 * it strictly cheaper than the `.t.me` case it copies.
 *
 * Propose it as a SECOND, separate PR. Bundling a UI enhancement into a
 * correctness fix gives a reviewer a reason to defer the correctness fix.
 */
export const AVATAR_HOOK_OPPORTUNITY = {
    precedent: 'getTelegramAvatarUrlFromDomain — src/util/dns.ts:49',
    proposal: 'render the emoji label itself as the account avatar for our zone',
    cost: 'no network call; the glyph is the label',
    sequencing: 'separate PR, after the zone entry lands',
} as const;

// ---------------------------------------------------------------------------
// The other two integrator tables
// ---------------------------------------------------------------------------

/**
 * `opentonapi/pkg/references/dns.go` `DomainSuffixes`. One line. Without it,
 * `NftItem.dns` is empty for every emoji name and
 * `/v2/accounts/{id}/dns/backresolve` returns nothing — the two places a wallet
 * looks to render "this address is 🚀🌙.emojiverse.ton" instead of `EQC…`.
 *
 * Note the key is the COLLECTION account and the value carries a LEADING DOT,
 * matching `.dolboeb.t.me` and `.vipx.ton`, the two third-party precedents
 * already in the file.
 *
 * ============================================================================
 * `.emoji` AND `.emj` ARE NOT BOTH REPRESENTABLE HERE. SAY SO, DO NOT LET AN
 * INTEGRATOR DISCOVER IT.
 * ============================================================================
 *
 * The type is `map[tongo.AccountID]string` — ONE collection maps to ONE display
 * suffix. It is not a multimap and there is no list form, so there is no way to
 * register two suffixes for one collection without changing the type upstream,
 * which is not an ask worth making for a display string. This is a different
 * table from `ZoneAliases` in `patches/opentonapi-zone-alias.patch`, which IS a
 * `map[string]string` and therefore takes both aliases as two ordinary entries.
 * Resolution and display are separate problems here:
 *
 *     ZoneAliases      map[string]string       INPUT  — both `.emj` and
 *                                              `.emoji` rewrite to the canonical
 *                                              name, so both RESOLVE.
 *     DomainSuffixes   map[AccountID]string    OUTPUT — one string, used to
 *                                              RENDER an address as a name.
 *
 * WE PICK `.emojiverse.ton`, deliberately, and it is the only defensible pick:
 *
 *   · It is the canonical form — the string that is stored, hashed, walked and
 *     indexed. The aliases are presentation.
 *   · It is the only one that RESOLVES ON UNMODIFIED TONAPI. If back-resolution
 *     handed a caller `🚀🌙.emoji`, the obvious next thing a client does is feed
 *     it back to `/v2/dns/{name}/resolve`, which 404s until the alias patch is
 *     merged. Emitting a name that the same API cannot resolve is worse than
 *     emitting a longer one.
 *   · It follows the `.vipx.ton` precedent already in the file: a fixed,
 *     fully-qualified suffix under a real TLD.
 *
 * The consequence to state in the PR body rather than leave implicit: tonapi
 * will render every emoji name in its FQDN form. `.emj` and `.emoji` remain
 * fully resolvable INPUTS (that is `ZoneAliases`' job); they are simply never
 * what tonapi hands back. A surface that prefers to show the short form can
 * rewrite the suffix locally — the label is identical, so it is a string
 * operation and not a lookup.
 */
export const OPENTONAPI_DOMAIN_SUFFIX_LINE =
    `\tton.MustParseAccountID("%RAW%"): ".${CANONICAL_ZONE}",`;

/**
 * `%RAW%` HAD NO SUBSTITUTER. `MYTONWALLET_ENTRY_TEMPLATE` has
 * `renderMyTonWalletEntry()`; this template shipped its token exported and
 * unfilled, so the only way to use it was to hand-edit the string — the same
 * class of silent half-fix `LAUNCH_DAY_ADDRESS_SITES` exists to close.
 *
 * THE ARGUMENT IS THE RAW FORM AND IS NOT DEFAULTED, on purpose. `DomainSuffixes`
 * is keyed by `tongo.AccountID`, whose parser wants `0:<64 lowercase hex>` —
 * a DIFFERENT SPELLING of the same account from the `EQ…` in
 * `EMOJI_COLLECTION_ADDRESS`, so there is nothing here to default it from
 * without importing an address library into a file that is itself handed to
 * integrators. Get it from the deploy with:
 *
 *     Address.parse(EMOJI_COLLECTION_ADDRESS).toRawString()   // @ton/core
 *
 * The shape is checked rather than trusted, because a friendly address pasted
 * into this slot produces a line that compiles in Go and panics at init.
 */
export function renderOpentonapiDomainSuffixLine(rawCollection: string): string {
    if (!/^0:[0-9a-f]{64}$/.test(rawCollection)) {
        throw new Error(
            `renderOpentonapiDomainSuffixLine: expected the RAW form 0:<64 lowercase hex>, got `
            + `"${rawCollection}". Use Address.parse(EMOJI_COLLECTION_ADDRESS).toRawString().`);
    }
    return OPENTONAPI_DOMAIN_SUFFIX_LINE.replace('%RAW%', rawCollection);
}

/**
 * The shape of the two tonapi tables, as data, so a reader does not have to
 * take the paragraph above on trust — and so a future change that tries to put
 * a second suffix in `DomainSuffixes` has something to fail against.
 */
export const TONAPI_TABLE_SHAPES = {
    zoneAliases: {
        file: 'pkg/references/dns.go',
        type: 'map[string]string',
        direction: 'input — rewrites a typed suffix to the canonical name',
        holdsBothAliases: true,
        entries: [ALIAS_ZONE, ALIAS_ZONE_SHORT].map((a) => `"${a}": "${CANONICAL_ZONE}"`),
    },
    domainSuffixes: {
        file: 'pkg/references/dns.go',
        type: 'map[tongo.AccountID]string',
        direction: 'output — renders an address as a name',
        holdsBothAliases: false,
        reason: 'one collection maps to one string; not a multimap, no list form',
        chosen: `.${CANONICAL_ZONE}`,
        why: 'the canonical form, and the only spelling unmodified tonapi can resolve back',
    },
} as const;

/**
 * `tonkeeper/ton-assets/collections.json`. Being in this file is what moves an
 * NFT from `trust: "graylist"` to `trust: "whitelist"` in tonapi's response,
 * and Tonkeeper visually de-emphasises everything that is not whitelisted.
 * GetGems verification is the second, independent door to the same outcome.
 */
export interface TonAssetsCollectionEntry {
    address: string;
    name: string;
    description: string;
    image: string;
    social_links: string[];
    approved_by: string[];
}

export const TON_ASSETS_ENTRY: TonAssetsCollectionEntry = {
    address: EMOJI_COLLECTION_ADDRESS,
    name: 'Emoji Name Service',
    description:
        'Emoji-only TON DNS names under .emojiverse.ton. Every name is an NFT; '
        + 'the collection answers TEP-81 and delegates to the name\'s own item.',
    image: 'https://emojiverse.example/collection.png',
    social_links: [],
    approved_by: [],
};

// ---------------------------------------------------------------------------
// LAUNCH DAY — EVERY SITE THAT CARRIES THE ADDRESS, AND THE SELF-CHECK
// ---------------------------------------------------------------------------

/**
 * THE EXHAUSTIVE LIST. Enumerated by grep over `integration/` rather than from
 * memory, because the claim this replaces ("exactly one place") was written from
 * memory and was wrong.
 *
 * READ `kind` FIRST — it is what says whether a human has to type anything:
 *
 *   'hand-edit'  a literal a person must replace. Miss one and the kit is
 *                half-substituted, which compiles and passes CI.
 *   'derived'    reads a hand-edit site at runtime. Listed so nobody "helpfully"
 *                edits it too and creates a third copy.
 *   'template'   ships a `%TOKEN%` and is filled by a render function. Listed
 *                because a grep for `EQ` will not surface it.
 *
 * AND READ `form`. The address has TWO spellings and the docs need both:
 *   'friendly'  `EQ…`, 48 base64url chars — the wallet tables.
 *   'raw'       `0:<64 lowercase hex>` — `tongo.AccountID`, i.e. everything
 *               that touches opentonapi's `DomainSuffixes`.
 * A grep for the friendly placeholder finds NONE of the raw sites. That is the
 * single easiest way to ship a half-done launch, so `rawSitesFoundByEqGrep` is
 * asserted false by `zoneDeploymentProblems()` in spirit and stated here in
 * fact: use the two-pattern grep in `integration/README.md` § "Launch day".
 *
 * Non-address launch placeholders live in `LAUNCH_DAY_OTHER_PLACEHOLDERS`.
 */
export const LAUNCH_DAY_ADDRESS_SITES = [
    // -- the two hand-edited code literals, each with its own preflight gate --
    {
        file: 'integration/tonapi/zoneDescriptor.ts', symbol: 'EMOJI_COLLECTION_ADDRESS',
        kind: 'hand-edit', form: 'friendly', gate: 'K-1',
        note: 'the constant every other TS site in the kit reads',
    },
    {
        file: 'integration/emojiZone.ts', symbol: 'PLACEHOLDER',
        kind: 'hand-edit', form: 'friendly', gate: 'K-2',
        note: 'an INDEPENDENT copy — that file has zero imports by design and cannot read K-1',
    },
    {
        file: 'integration/zone.json', symbol: 'zone.collection + zone.resolver',
        kind: 'hand-edit', form: 'friendly', gate: 'zoneJsonProblems()',
        note: 'a THIRD independent copy: JSON cannot read a TS constant. It is gated by '
            + 'zoneJsonProblems(), which `npx tsx integration/verifyZone.ts` runs — but there is '
            + 'NO preflight gate for it yet. Adding one to scripts/preflightCore.ts as K-3, '
            + 'alongside K-1 and K-2, is the obvious next step',
    },
    {
        file: 'integration/zone.json', symbol: 'zone.collectionRaw',
        kind: 'hand-edit', form: 'raw', gate: 'none',
        note: 'the 0:<64 hex> spelling, for Go/indexer consumers. No EQ grep finds it',
    },
    // -- derived from K-1; do not edit -----------------------------------------
    {
        file: 'integration/tonapi/zoneDescriptor.ts', symbol: 'EMOJI_DNS_ZONE.resolver',
        kind: 'derived', form: 'friendly', gate: 'K-1',
        note: 'the MyTonWallet / Gram Wallet zone row',
    },
    {
        file: 'integration/tonapi/zoneDescriptor.ts', symbol: 'TON_ASSETS_ENTRY.address',
        kind: 'derived', form: 'friendly', gate: 'K-1',
        note: 'tonkeeper/ton-assets collections.json',
    },
    {
        file: 'integration/tonapi/tonapiClient.ts', symbol: 'TonapiClient#collection (default)',
        kind: 'derived', form: 'friendly', gate: 'K-1',
        note: 'and the two `code: not_deployed` refusals that read isZoneDeployed()',
    },
    // -- derived from K-2; do not edit -----------------------------------------
    {
        file: 'integration/emojiZone.ts', symbol: 'EMOJI_ZONE.resolver + EMOJI_ZONE.collection',
        kind: 'derived', form: 'friendly', gate: 'K-2',
        note: 'BOTH fields hold the collection — see "THE ONE ADDRESS" in that file',
    },
    // -- templates -------------------------------------------------------------
    {
        file: 'integration/tonapi/zoneDescriptor.ts', symbol: 'MYTONWALLET_ENTRY_TEMPLATE %COLLECTION%',
        kind: 'template', form: 'friendly', gate: 'K-1',
        note: 'filled by renderMyTonWalletEntry(), which defaults to EMOJI_COLLECTION_ADDRESS',
    },
    {
        file: 'integration/tonapi/zoneDescriptor.ts', symbol: 'OPENTONAPI_DOMAIN_SUFFIX_LINE %RAW%',
        kind: 'template', form: 'raw', gate: 'none',
        note: 'filled by renderOpentonapiDomainSuffixLine(raw) — which had no substituter at all '
            + 'until R25-K; there is nothing in TS to default the raw form from',
    },
    // -- documents and patches: text, hand-edited when the PR is sent ----------
    {
        file: 'integration/tonapi/patches/opentonapi-zone-alias.patch', symbol: '0:<COLLECTION_RAW> (line 84)',
        kind: 'hand-edit', form: 'raw', gate: 'none',
        note: 'the DomainSuffixes line quoted in the patch preamble',
    },
    {
        file: 'integration/tonapi/TONAPI_INTEGRATION.md', symbol: '0:<COLLECTION_RAW> (line 317)',
        kind: 'hand-edit', form: 'raw', gate: 'none',
        note: 'the same line, quoted a second time',
    },
    {
        file: 'integration/PR_KIT.md', symbol: "resolver: 'PLACEHOLDER_COLLECTION' (§4.1)",
        kind: 'hand-edit', form: 'friendly', gate: 'none',
        note: 'the MyTonWallet diff a reviewer reads',
    },
    {
        file: 'integration/PR_KIT.md', symbol: '0:PLACEHOLDER_COLLECTION_RAW (§2)',
        kind: 'hand-edit', form: 'raw', gate: 'none',
        note: 'the opentonapi DomainSuffixes diff',
    },
    {
        file: 'integration/PR_KIT.md', symbol: "Address.parse('PLACEHOLDER_COLLECTION') (§3)",
        kind: 'hand-edit', form: 'friendly', gate: 'none',
        note: 'the tonkeeper-web KnownNFTDnsCollections diff',
    },
    {
        file: 'integration/README.md', symbol: "resolver: 'PLACEHOLDER_COLLECTION' (§2.3)",
        kind: 'hand-edit', form: 'friendly', gate: 'none',
        note: 'the MyTonWallet paste block, plus the tonweb snippet in §2.2, the opentonapi line '
            + 'in §2.4 (raw) and the tonkeeper-web diff in §2.5',
    },
] as const;

/**
 * Launch-day placeholders that are NOT the collection address. They do not
 * break resolution, so they are separated rather than mixed in — but they are in
 * the same artifacts, they go out with the same hand-off, and `emojiverse.example`
 * is not a domain we control.
 */
export const LAUNCH_DAY_OTHER_PLACEHOLDERS = [
    {
        file: 'integration/tonapi/zoneDescriptor.ts',
        symbol: 'TON_ASSETS_ENTRY.image / .social_links / .approved_by',
        note: '`https://emojiverse.example/collection.png` plus two empty arrays; ton-assets '
            + 'renders the image in Tonkeeper',
    },
    {
        file: 'integration/tonapi/patches/opentonapi-zone-alias.patch',
        symbol: 'From: … <integrations@emojiverse.example> (line 1)',
        note: 'the git-format-patch author line; it is what a maintainer replies to',
    },
] as const;

/**
 * Every way the kit can be half-substituted, as a list of sentences. Empty means
 * ready.
 *
 * IT CHECKS THE OTHER FILE TOO, which is the whole reason it exists:
 * `isZoneDeployed()` answers only for this module, and the defect being closed
 * here is precisely that one copy can move without the other. This function
 * imports `emojiZone.ts` — the dependency runs that way and only that way, so
 * the drop-in keeps its zero imports.
 *
 * It cannot see `zone.json`, the patches or the Markdown (no filesystem in a
 * wallet bundle). Those are `kind: 'hand-edit'` rows in
 * `LAUNCH_DAY_ADDRESS_SITES`; `zone.json` is covered by `zoneJsonProblems()`
 * below and the rest by the grep in `integration/README.md` § "Launch day".
 * `npx tsx integration/verifyZone.ts` runs both halves in one command, and the
 * same two code literals are gated by preflight K-1/K-2 on every run of
 * `scripts/preflightCore.ts`.
 */
export function zoneDeploymentProblems(): string[] {
    const out: string[] = [];
    const shaped = (label: string, value: string) => {
        if (!FRIENDLY_ADDRESS.test(value)) {
            out.push(`${label} is not a 48-character friendly address (got "${value}") — `
                + 'still the deploy placeholder');
            return false;
        }
        return true;
    };
    const k1 = shaped('K-1 zoneDescriptor.ts EMOJI_COLLECTION_ADDRESS', EMOJI_COLLECTION_ADDRESS);
    const k2 = shaped('K-2 emojiZone.ts PLACEHOLDER', EMOJI_ZONE_ADDRESS);
    if (k1 && k2 && EMOJI_COLLECTION_ADDRESS !== EMOJI_ZONE_ADDRESS) {
        out.push('K-1 and K-2 are both substituted but DIFFERENT — '
            + `zoneDescriptor "${EMOJI_COLLECTION_ADDRESS}" vs emojiZone "${EMOJI_ZONE_ADDRESS}". `
            + 'One of the two kits resolves against the wrong contract.');
    }
    // The derived sites, asserted rather than assumed: a future edit that
    // hardcodes one of these instead of reading the constant shows up here.
    if (EMOJI_DNS_ZONE.resolver !== EMOJI_COLLECTION_ADDRESS) {
        out.push('EMOJI_DNS_ZONE.resolver no longer reads EMOJI_COLLECTION_ADDRESS');
    }
    if (TON_ASSETS_ENTRY.address !== EMOJI_COLLECTION_ADDRESS) {
        out.push('TON_ASSETS_ENTRY.address no longer reads EMOJI_COLLECTION_ADDRESS');
    }
    if (EMOJI_ZONE.resolver !== EMOJI_ZONE_ADDRESS || EMOJI_ZONE.collection !== EMOJI_ZONE_ADDRESS) {
        out.push('emojiZone.ts EMOJI_ZONE.resolver/.collection no longer read its PLACEHOLDER const');
    }
    if (renderMyTonWalletEntry().includes('%COLLECTION%')) {
        out.push('renderMyTonWalletEntry() still emits the %COLLECTION% token');
    }
    return out;
}

/**
 * Throwing form. Wire it into a build step, a smoke test, or the first line of
 * whatever script publishes the kit:
 *
 *     import { assertZoneDeployed } from './integration/tonapi/zoneDescriptor';
 *     assertZoneDeployed();
 *
 * It is deliberately NOT called at module load. A rehearsal, a localnet run and
 * every test in this repo legitimately execute against an unsubstituted kit, and
 * a top-level throw would make the file unimportable in exactly the states it is
 * meant to be readable in.
 */
export function assertZoneDeployed(): void {
    const problems = zoneDeploymentProblems();
    if (problems.length === 0) return;
    throw new Error(
        'the emoji zone integration kit is not deployment-ready:\n'
        + problems.map((p) => `  - ${p}`).join('\n')
        + '\n  Every site: LAUNCH_DAY_ADDRESS_SITES in this file.'
        + '\n  Text sites this cannot see (patches, PR_KIT.md, README.md, TONAPI_INTEGRATION.md):'
        + '\n    grep -rnE "EQ_{6,}|PLACEHOLDER_COLLECTION|<COLLECTION_RAW>|%RAW%" integration/');
}

// ---------------------------------------------------------------------------
// THE SELF-CHECK A PARTNER RUNS AGAINST THEIR OWN WIRING
// ---------------------------------------------------------------------------

/**
 * `assertZoneDeployed()` answers "is OUR kit filled in". This half answers the
 * question a partner actually has at 2am: **"my walk returns nothing — which
 * hop is wrong?"**
 *
 * It is deliberately two pieces:
 *
 *   `zoneWalkPlan(name)`   OFFLINE. No network, no address library, no imports
 *                          beyond this file. Prints every hop, the exact bytes
 *                          that hop is handed, the byte/bit counts, the tag it
 *                          must answer with and the resolved_bits it must
 *                          report. Works before the zone is deployed, which is
 *                          the state a partner is most likely to be in.
 *   `checkZoneWalk(name)`  LIVE. Three plain `fetch` calls against any tonapi
 *                          -compatible host. Prints PASS/FAIL per hop.
 *
 * WHY BYTE COUNTS AND NOT JUST NAMES. Every failure we have seen in this walk
 * is a byte-boundary failure: a leading `\0` that was or was not consumed, a
 * label counted in UTF-16 units instead of bytes, a `resolved_bits` that
 * over-reports and makes tongo slice out of range. A hop table without the
 * counts is a diagram; with them it is a diff.
 */
export interface ZoneWalkHop {
    n: number;
    /** Who is asked. */
    contract: string;
    /** The exact TEP-81 internal bytes handed to this hop. */
    queryHex: string;
    queryBytes: number;
    queryBits: number;
    /** TEP-81 answer tag the hop must return. */
    expectTag: '0xba93 dns_next_resolver' | '0x9fd3 dns_smc_address';
    /** `resolved_bits` the hop must report — never more than `queryBits`. */
    expectResolvedBits: number;
    /** What is left for the next hop after this one consumes its part. */
    leftoverHex: string;
    why: string;
}

export interface ZoneWalkPlan {
    input: string;
    /** The VS-16-folded label — what is hashed. Never the typed form. */
    label: string;
    labelBytes: number;
    canonicalName: string;
    mode: 'root-walk' | 'zone-table';
    hops: ZoneWalkHop[];
    problems: string[];
}

const TE = new TextEncoder();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const bytes = (s: string) => TE.encode(s);
const cat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let i = 0;
    for (const p of parts) { out.set(p, i); i += p.length; }
    return out;
};
const NUL = new Uint8Array([0]);

/**
 * Build the hop table for a name, offline.
 *
 * `mode: 'root-walk'` is what tonweb, tongo, tonapi and every generic TEP-81
 * client do: start at config #4 and walk the whole FQDN. `mode: 'zone-table'`
 * is what a wallet with our zone row does: strip the suffix and ask our
 * collection directly. The two differ in exactly one thing — whether our
 * collection sees a LEADING NUL — and both are served (tests/R9ZoneWalk.spec.ts).
 */
export function zoneWalkPlan(
    input: string,
    mode: ZoneWalkPlan['mode'] = 'root-walk',
): ZoneWalkPlan {
    const problems: string[] = [];
    const m = matchEmojiZone(input);
    const label = m ? m.label : canonicalLabel(input.trim());
    if (!m) {
        problems.push(
            `"${input}" did not match a published suffix (${EMOJI_ZONE.suffixes.join(', ')}). `
            + 'Planning the walk for it as a bare label; if that is not what you meant, the '
            + 'input is the bug.');
    }
    if (label.length === 0) problems.push('the label folds to empty — sha256("") is not a name');
    const lb = bytes(label);
    if (lb.length > 110) {
        problems.push(`label is ${lb.length} bytes; the chain cap is 110 and the TEP-81 root `
            + 'query would exceed 127 bytes (tonweb throws while BUILDING the cell)');
    }
    const canonicalName = `${label}.${CANONICAL_ZONE}`;
    const [zoneLabel, parentLabel] = CANONICAL_ZONE.split('.').reverse();   // 'ton', 'emojiverse'

    const hops: ZoneWalkHop[] = [];
    const mk = (
        n: number, contract: string, q: Uint8Array, consumedBytes: number,
        expectTag: ZoneWalkHop['expectTag'], why: string,
    ) => {
        hops.push({
            n, contract, queryHex: hex(q), queryBytes: q.length, queryBits: q.length * 8,
            expectTag, expectResolvedBits: consumedBytes * 8,
            leftoverHex: hex(q.slice(consumedBytes)), why,
        });
    };

    if (mode === 'root-walk') {
        const full = cat(NUL, bytes(zoneLabel), NUL, bytes(parentLabel), NUL, lb, NUL);
        mk(1, `config #4 root (the .ton root resolver)`, full, 1 + zoneLabel.length,
            '0xba93 dns_next_resolver',
            'consumes "\\0ton" and LEAVES the separator — measured against mainnet bytecode');
        const afterRoot = full.slice(1 + zoneLabel.length);
        mk(2, '.ton collection (EQC3dNlesg…)', afterRoot, 1 + parentLabel.length,
            '0xba93 dns_next_resolver',
            'consumes "\\0emojiverse" and returns that domain\'s NFT ITEM');
        const afterColl = afterRoot.slice(1 + parentLabel.length);
        mk(3, `the ${CANONICAL_ZONE} NFT item`, afterColl, 1,
            '0xba93 dns_next_resolver',
            'THE ONE RECORD WE OWN: dns_next_resolver -> OUR COLLECTION. A .ton domain item '
            + 'consumes only the separator, so the next hop is handed the label BARE');
        const bare = afterColl.slice(1);
        mk(4, 'our collection (the router)', bare, lb.length,
            '0xba93 dns_next_resolver',
            'no leading NUL in this shape; the router consumes the label and derives '
            + 'item(sha256(label)), leaving "\\0" for it');
        mk(5, "the name's own NFT item", bare.slice(lb.length), 1,
            '0x9fd3 dns_smc_address',
            'the terminal answer. (0, null) here means unregistered, lapsed past grace, or '
            + 'no wallet record — all three are an honest "no such name"');
    } else {
        const q = cat(NUL, lb, NUL);
        mk(1, 'our collection (the router)', q, 1 + lb.length,
            '0xba93 dns_next_resolver',
            'a zone-table client strips the suffix itself and sends the TEP-81 self byte: '
            + 'LEADING NUL, consumed here, leaving "\\0" for the item');
        mk(2, "the name's own NFT item", q.slice(1 + lb.length), 1,
            '0x9fd3 dns_smc_address',
            'the terminal answer');
    }
    return { input, label, labelBytes: lb.length, canonicalName, mode, hops, problems };
}

/** The hop table as text. Paste it into a bug report; it is the whole walk. */
export function renderZoneWalk(input: string, mode: ZoneWalkPlan['mode'] = 'root-walk'): string {
    const p = zoneWalkPlan(input, mode);
    const out: string[] = [];
    out.push(`TEP-81 walk plan — ${p.mode}`);
    out.push(`  input      ${p.input}`);
    out.push(`  label      ${p.label}   ${p.labelBytes} bytes  (VS-16 folded; hash THIS)`);
    out.push(`  canonical  ${p.canonicalName}`);
    out.push(`  collection ${EMOJI_COLLECTION_ADDRESS}`
        + (isZoneDeployed() ? '' : '   <- PLACEHOLDER, the zone is not deployed yet'));
    for (const h of p.hops) {
        out.push('');
        out.push(`  hop ${h.n}  ${h.contract}`);
        out.push(`         query  ${h.queryHex}   (${h.queryBytes} B / ${h.queryBits} bits)`);
        out.push(`         expect ${h.expectTag}, resolved_bits = ${h.expectResolvedBits}`);
        out.push(`         leaves ${h.leftoverHex || '(nothing)'}`);
        out.push(`         why    ${h.why}`);
    }
    if (p.problems.length) {
        out.push('');
        for (const w of p.problems) out.push(`  ! ${w}`);
    }
    return out.join('\n');
}

export interface ZoneWalkCheck { id: string; ok: boolean | null; detail: string; }

export interface ZoneWalkOptions {
    /** Any tonapi-compatible host. Default `https://tonapi.io`. */
    apiBase?: string;
    /** Injectable so this is testable and usable behind a proxy. Default `fetch`. */
    fetchImpl?: typeof globalThis.fetch;
    /** Optional bearer token; the free tier works without one. */
    apiKey?: string;
    /**
     * The collection in RAW `0:<64 hex>` form. Supply it and the parent's
     * `dns_next_resolver` is checked STRICTLY; omit it and that check reports
     * `null` (unverified) rather than guessing, because comparing a friendly
     * `EQ…` to a raw `0:…` without an address library is not something this
     * file will pretend to do.
     */
    collectionRaw?: string;
}

const rawTail = (s: string) => {
    const m = /^-?\d+:([0-9a-fA-F]{64})$/.exec(s.trim());
    return m ? m[1].toLowerCase() : null;
};

/**
 * THE LIVE CHECK. Three requests, no dependencies beyond `fetch`:
 *
 *   1. the parent — `GET /v2/dns/emojiverse.ton/resolve`
 *      Proves the ONE piece of wiring only we can get wrong: the parent's
 *      `dns_next_resolver` pointing at our COLLECTION. If this is wrong the
 *      whole zone is dark and nothing else in the walk matters.
 *   2. the name — `GET /v2/dns/<label>.emojiverse.ton/resolve`
 *      The full TEP-81 walk, done by tongo, on unmodified tonapi.
 *   3. the target — `GET /v2/accounts/<resolved>`
 *      An address that came back is NOT proof the name exists: our router
 *      answers for any well-formed label, so an unregistered name yields a
 *      well-formed address of an UNINIT account. Anything sent there is
 *      unrecoverable. Treat `status != "active"` as not-found.
 */
export async function checkZoneWalk(
    input: string, opts: ZoneWalkOptions = {},
): Promise<{ pass: boolean; checks: ZoneWalkCheck[]; plan: ZoneWalkPlan }> {
    const base = (opts.apiBase ?? 'https://tonapi.io').replace(/\/$/, '');
    const doFetch = opts.fetchImpl ?? globalThis.fetch;
    const plan = zoneWalkPlan(input, 'root-walk');
    const checks: ZoneWalkCheck[] = [];
    const get = async (path: string): Promise<any> => {
        const res = await doFetch(`${base}${path}`, {
            headers: opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {},
        });
        if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${path}`);
        return res.json();
    };
    const add = (id: string, ok: boolean | null, detail: string) => checks.push({ id, ok, detail });

    for (const p of plan.problems) add('input', false, p);

    try {
        const parent = await get(`/v2/dns/${encodeURIComponent(CANONICAL_ZONE)}/resolve`);
        const next: string | undefined = parent?.next_resolver;
        if (!next) {
            add('W-1 parent delegation', false,
                `${CANONICAL_ZONE} has no dns_next_resolver — THE ZONE IS DARK. Send `
                + 'change_dns_record (op 0x4eb1f0f9) from the domain owner to the ITEM, category '
                + `sha256("dns_next_resolver") = ${EMOJI_ZONE_CATEGORIES.dns_next_resolver}`);
        } else if (opts.collectionRaw) {
            const want = rawTail(opts.collectionRaw), got = rawTail(next);
            add('W-1 parent delegation', want !== null && want === got,
                `${CANONICAL_ZONE} -> ${next}` + (want === got ? '  == our collection'
                    : `  != our collection (${opts.collectionRaw}). A parent pointed at the `
                      + 'RESOLVER instead of the COLLECTION returns resolved_bits=0 for every '
                      + 'name — the whole zone, silently.'));
        } else {
            add('W-1 parent delegation', null,
                `${CANONICAL_ZONE} -> ${next}  (pass collectionRaw to compare it)`);
        }
    } catch (e: any) {
        add('W-1 parent delegation', false, `could not resolve ${CANONICAL_ZONE}: ${e?.message ?? e}`);
    }

    let resolved: string | undefined;
    try {
        const r = await get(`/v2/dns/${encodeURIComponent(plan.canonicalName)}/resolve`);
        resolved = r?.wallet?.address;
        add('W-2 full walk', Boolean(resolved),
            resolved
                ? `${plan.canonicalName} -> ${resolved}`
                : `${plan.canonicalName} resolved to no wallet record. Expected for a name that `
                  + 'is unregistered, lapsed past grace, or whose holder has not set a wallet '
                  + 'record — those are indistinguishable on purpose.');
    } catch (e: any) {
        add('W-2 full walk', false, `${plan.canonicalName}: ${e?.message ?? e}`);
    }

    if (resolved) {
        try {
            const acc = await get(`/v2/accounts/${encodeURIComponent(resolved)}`);
            add('W-3 target is active', acc?.status === 'active',
                `${resolved} status=${acc?.status}`
                + (acc?.status === 'active' ? '' : '  — UNINIT. Do not render this as a '
                    + 'recipient: TON accepts transfers to uninit accounts and they are '
                    + 'unrecoverable. Treat it as not-found.'));
        } catch (e: any) {
            add('W-3 target is active', false, `${resolved}: ${e?.message ?? e}`);
        }
    }

    return { pass: checks.every((c) => c.ok !== false), checks, plan };
}

/** Throwing form, for a CI step or a smoke test. */
export async function assertZoneWired(input: string, opts: ZoneWalkOptions = {}): Promise<void> {
    const { pass, checks } = await checkZoneWalk(input, opts);
    if (pass) return;
    throw new Error(`the emoji zone walk failed for "${input}":\n`
        + checks.filter((c) => c.ok === false).map((c) => `  - ${c.id}: ${c.detail}`).join('\n'));
}

// ---------------------------------------------------------------------------
// integration/zone.json — the machine-readable twin of this file
// ---------------------------------------------------------------------------

/**
 * `integration/zone.json` is what an indexer, a Go service or a Python bot
 * reads: the same descriptor with no TypeScript in the way. Two copies of one
 * fact is exactly the failure mode this kit has been bitten by twice (the
 * suffix lists in R23-EMJ, the address in R25-K), so the JSON is CHECKED
 * against the code rather than trusted.
 *
 * This function takes the PARSED object rather than a path, so it stays
 * filesystem-free and usable in a browser bundle. Two callers:
 *
 *   · `npx tsx integration/verifyZone.ts` — the partner-runnable CLI, which
 *     reads the file and calls this.
 *   · CI. THE PIN DOES NOT EXIST YET AND SHOULD: add one `it()` to
 *     `audit/round18/tonapi/B_offchain_module.spec.ts` (describe block O8,
 *     "the artifacts stay in sync with the code and the contracts"):
 *
 *         it('zone.json agrees with the TS descriptor', () => {
 *             const j = JSON.parse(readFileSync(repo('integration/zone.json'), 'utf-8'));
 *             expect(zoneJsonProblems(j)).toEqual([]);
 *         });
 *
 *     That file is outside `integration/` and was not editable in the round
 *     this shipped, which is why the check lives here and the pin is written
 *     out rather than added.
 */
export function zoneJsonProblems(parsed: unknown): string[] {
    const out: string[] = [];
    const j = parsed as any;
    if (!j || typeof j !== 'object') return ['zone.json did not parse to an object'];
    const eq = (path: string, got: unknown, want: unknown) => {
        const a = JSON.stringify(got), b = JSON.stringify(want);
        if (a !== b) out.push(`${path}: zone.json has ${a}, the TS descriptor has ${b}`);
    };
    eq('zone.suffixes', j.zone?.suffixes, [...EMOJI_DNS_ZONE.suffixes]);
    eq('zone.canonicalSuffix', j.zone?.canonicalSuffix, CANONICAL_ZONE);
    eq('zone.walletRowSuffixes', j.zone?.walletRowSuffixes, [...MYTONWALLET_ROW_SUFFIXES]);
    eq('zone.collection', j.zone?.collection, EMOJI_COLLECTION_ADDRESS);
    eq('zone.resolver', j.zone?.resolver, EMOJI_DNS_ZONE.resolver);
    eq('zone.collectionName', j.zone?.collectionName, EMOJI_DNS_ZONE.collectionName);
    eq('zone.flags.isUnofficial', j.zone?.flags?.isUnofficial, EMOJI_DNS_ZONE.isUnofficial);
    eq('zone.flags.isRenewable', j.zone?.flags?.isRenewable, EMOJI_DNS_ZONE.isRenewable);
    eq('zone.flags.isLinkable', j.zone?.flags?.isLinkable, EMOJI_DNS_ZONE.isLinkable);
    eq('zone.flags.isTelemint', j.zone?.flags?.isTelemint, EMOJI_DNS_ZONE.isTelemint);
    eq('label.regex.js', j.label?.regex?.js, EMOJI_BASE_FORMAT.source);
    eq('label.regex.flags', j.label?.regex?.flags, EMOJI_BASE_FORMAT.flags);
    eq('label.regex.portableClass', j.label?.regex?.portableClass,
        EMOJI_CLASS_EXPLICIT_RANGES.replace(/"\s*\+\s*\n?\s*"/g, '')
            .replace(/^"|"$/g, '').replace(/\\\\/g, '\\'));
    eq('dns.categories.wallet', j.dns?.categories?.wallet, EMOJI_ZONE_CATEGORIES.wallet);
    eq('dns.categories.dns_next_resolver', j.dns?.categories?.dns_next_resolver,
        EMOJI_ZONE_CATEGORIES.dns_next_resolver);
    eq('deployed', j.deployed, isZoneDeployed());
    return out;
}
