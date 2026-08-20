/**
 * emojiZone.ts — THE ZONE DESCRIPTOR.
 *
 * ============================================================================
 * ONE FILE, HANDED TO AN INTEGRATOR, CONTAINING EVERYTHING THEY NEED.
 * ============================================================================
 *
 * ZERO IMPORTS, ON PURPOSE. This is the file a wallet team pastes. A copy that
 * drags a second file behind it is a copy that arrives incomplete, so every
 * constant below is re-typed rather than imported, and CI pins the duplicates
 * against their originals (audit/round25/L10 asserts the import count is 0).
 *
 * ============================================================================
 * READ THIS FIRST: MOST OF THE ZONE ALREADY WORKS IN YOUR CLIENT, UNCHANGED.
 * ============================================================================
 * `<name>.emojiverse.ton` is an ordinary `.ton` subdomain. Any TEP-81 walker —
 * tonapi, tonweb, tongo, Tonkeeper, Telegram Wallet — resolves it today with no
 * code from you, because the walk is `.ton` root -> `emojiverse.ton` item ->
 * `dns_next_resolver` -> our collection -> the name's own NFT item. Measured on
 * mainnet 2026-08-12: `🧪🧪.emojiverse.ton` delivered funds from Telegram
 * Wallet, Tonkeeper web and Tonkeeper mobile (integration/tonapi/
 * TONAPI_INTEGRATION.md §11).
 *
 * What this file adds on top of that: the SHORT spellings (`.emj`, `.emoji`),
 * and — for clients like MyTonWallet that pre-filter the typed string with a
 * per-zone regex before any RPC — a `baseFormat` that does not reject emoji.
 * Neither is a prerequisite for resolution. Both are enhancements.
 *
 * Every wallet and indexer that supports a TON DNS zone needs the same four
 * things: a suffix, a resolver address, a shape check for the label, and a
 * collection address so an NFT can be recognised as a name. MyTonWallet keeps
 * exactly this shape in `src/config.ts` (`ALL_TON_DNS_ZONES`); tonapi keeps a
 * resolver→suffix map in `pkg/references/dns.go`. This file is the source of
 * truth for both, so nobody has to re-derive it and nobody can copy a stale
 * regex out of a chat message.
 *
 * `BASE_FORMAT` is pinned to the frozen emoji table by
 * tests/IntegrationDescriptor.spec.ts: it must accept every one of the 728
 * canonical sequences and 1359 code points the namespace allows, and reject a
 * fixed set of non-names. If someone regenerates the table and the regex stops
 * covering it, CI fails rather than a user's name silently stopping resolving.
 *
 * IMPORTANT — the regex is a PRE-FILTER, not a validator. Its only job is to
 * stop a wallet spending an RPC round-trip on something that cannot be a name.
 * The resolver is the authority. It therefore errs PERMISSIVE on purpose: a
 * false accept costs one wasted call, a false reject is a name that silently
 * will not resolve.
 */

/**
 * ####################################################################
 * ## PLACEHOLDER — NOT AN ADDRESS. IF YOU RECEIVED THE KIT WITH THIS ##
 * ## STRING STILL IN IT, THE ZONE IS NOT DEPLOYED YET. ASK US FOR    ##
 * ## THE MAINNET COLLECTION ADDRESS BEFORE YOU WIRE ANYTHING.        ##
 * ####################################################################
 *
 * Deliberately unparseable (`Address.parse` throws on it: 51 characters, and a
 * TON friendly address is exactly 48) so a consumer fails loudly rather than
 * resolving against nothing. See docs/LAUNCH_READINESS.md step 1.
 *
 * It also spells out what to do, because a partner may read this file before we
 * have deployed and a row of underscores does not say "replace me".
 *
 * ==========================================================================
 * "REPLACE IN EXACTLY ONE PLACE" WAS FALSE, AND THIS FILE IS THE OTHER PLACE
 * ==========================================================================
 * `integration/tonapi/zoneDescriptor.ts` told integrators the collection
 * address is replaced "in exactly one place (here)… `emojiZone.ts`,
 * `tonapiClient.ts` and both patches read it from here." This file CANNOT read
 * it from there: it has ZERO IMPORTS on purpose — it is the single-file drop-in
 * a wallet team pastes into their config, and a copy that drags a second file
 * behind it is a copy that arrives incomplete. So it carries the constant
 * below, which is a SECOND, INDEPENDENT copy of the same address.
 *
 * The failure that wording invites is a silent half-fix. Launch day substitutes
 * `EMOJI_COLLECTION_ADDRESS`, `npx tsc` is clean, the suite is green (both
 * spellings compile equally well), and the file we actually hand a partner
 * still says `EQ…DEPLOY`. Their build breaks days later, in their repo,
 * against a constant they did not write.
 *
 * THREE HAND-EDITED SITES. THEY MUST MOVE IN THE SAME COMMIT:
 *
 *   integration/emojiZone.ts              PLACEHOLDER               <- HERE
 *   integration/tonapi/zoneDescriptor.ts  EMOJI_COLLECTION_ADDRESS
 *   integration/zone.json                 zone.collection + .collectionRaw
 *
 * The first two are gated offline, on every preflight run, by **K-1**
 * (zoneDescriptor) and **K-2** (this file) in `scripts/preflightCore.ts`: each
 * parses the string literal out of the file and compares it to the deployed
 * collection — INFO on a rehearsal, FAIL under the mainnet table. The JSON is
 * gated by `zoneJsonProblems()` and therefore by
 * `npx tsx integration/verifyZone.ts`, which is also the one command that
 * checks all three at once. `assertZoneDeployed()` in `zoneDescriptor.ts` is
 * the code-only half, and `LAUNCH_DAY_ADDRESS_SITES` there is the exhaustive
 * list, including the RAW `0:<hex>` spellings in the patches and PR kit that no
 * `EQ…` grep will find. `integration/README.md` § "Launch day" carries the
 * one-line grep.
 *
 * Do not "fix" the duplication by importing the constant. Zero imports is the
 * property that makes this file worth handing over; two copies behind two gates
 * is the cheaper half of that trade.
 */
// R31-K. THE NAME STAYS `PLACEHOLDER`; ONLY THE VALUE CHANGED.
//
// Substituted with the deployed collection on 2026-08-19. Renaming it to
// something more honest breaks the preflight: zoneDescriptor.ts reads this
// symbol BY NAME (`symbol: 'PLACEHOLDER'`, K-2) to prove the kit was updated,
// and K-3 cross-checks that EMOJI_ZONE.resolver/.collection still read it. A
// tidier name here would make both checks pass vacuously, which is the exact
// failure they exist to catch.
export const PLACEHOLDER = 'EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji' as const;

/**
 * Accepts every canonical emoji name; rejects ASCII, spaces, dotted names and
 * skin-tone variants. Covers: pictographics, VS-16, ZWJ, keycap combining mark
 * and its ASCII bases, regional indicators (flags), and TAG characters
 * (subdivision flags 🏴󠁧󠁢󠁥󠁮󠁧 / 🏴󠁧󠁢󠁳󠁣󠁴 / 🏴󠁧󠁢󠁷󠁬󠁳).
 *
 * NOTE: with the /u flag the quantifier counts CODE POINTS, not UTF-16 units and
 * not bytes. 80 is a loose upper bound on 7 clusters (the widest legal cluster is
 * a subdivision flag at 7 code points, so 49 is the real worst case). The chain
 * enforces the bounds that matter: MAX_NAME_BYTES = 110 and MAX_EMOJI_COUNT = 7.
 */
export const BASE_FORMAT =
    /^[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}#*0-9]{1,80}$/u;

export interface ZoneDescriptor {
    /**
     * Suffixes a user may type, SHORTEST FIRST — the order MyTonWallet's own
     * file asks for, because `getDnsDomainZone` walks ONE ZONE'S suffix array
     * in reverse so the longest spelling of that zone wins.
     *
     * TWO THINGS THAT ORDER DOES **NOT** DO. Both were claimed in this kit and
     * both are false; see EMOJI_ZONE.suffixes below for the measurement.
     *   · It does not make us win against the `.ton` row. Zone selection is
     *     first-match-wins in array order and `ton` is index 0.
     *   · It is not the field a client displays from. MyTonWallet builds an
     *     NFT's display name as `${getDomain()}.${zone.suffixes[0]}`, so a row
     *     carrying ['emj', …] renders every one of our names as `🚀🌙.emj`.
     *     A WALLET ROW SHOULD THEREFORE CARRY `['emojiverse.ton']` ALONE
     *     (`MYTONWALLET_ROW_SUFFIXES` below); this list is the set of spellings
     *     the CHAIN answers to, which is a different question.
     *
     * `.emj` and `.emoji` are CO-EQUAL ALIASES of `.emojiverse.ton`, not three
     * namespaces: all three spellings of a name denote one NFT with one owner
     * and one record set, because the collection consumes either zone label
     * before the name label is read. A client may accept any of them and must
     * not treat them as different names.
     */
    suffixes: string[];
    /** The contract answering `dnsresolve`. */
    resolver: string;
    /** The TEP-62 collection whose items ARE the names. */
    collection: string;
    /** Human label, shown in wallet UI. */
    collectionName: string;
    /** Not (yet) served by the config-#4 root — see docs/ROOT_STRATEGY.md. */
    isUnofficial: boolean;
    /** Names are rental; a wallet may show renewal warnings. */
    isRenewable: boolean;
    /**
     * A holder may set this name as their primary/linked name **from inside the
     * wallet**. MyTonWallet implements that by sending `change_dns_record`
     * (op 0x4eb1f0f9) to the NFT ITEM.
     *
     * SHIPPING `true`, SINCE R20-3. This doc block used to argue for `false`
     * ("a write path we do not need on day one is attack surface we do not want
     * on day one") while the value shipped below has been `true` — a comment and
     * a value that disagree, in the one file an integrator copies from. The
     * VALUE is the correct half; here is why.
     *
     * R12 moved records onto the item itself, and R20-3 put `0x4eb1f0f9` on the
     * SAME write path as our native `SetRecord` (`0x7e5a9c02`) — one function,
     * so the guards, the 353/352-bit body checks and the rent charge cannot
     * diverge between the two entry points. R20-5 moved the record rent to the
     * mint so the write lands inside MyTonWallet's hardcoded `TON_GAS.changeDns`
     * of 0.015. The button therefore works rather than taking a user's gas and
     * failing.
     *
     * `false` was also worse than it looked. R19/T3 measured what it bought:
     * with no `change_dns_record` arm, a link attempt from ANY TEP-81 client
     * (Tonkeeper, tonweb, any dns.ton.org-style panel) fell through to the
     * item's unknown-op arm, which REFUNDS AT EXIT 0 — silently accepted,
     * nothing written, no error a wallet can surface. The flag removed one
     * button in one wallet and left the silent no-op reachable everywhere else.
     *
     * One shape stays refused, deliberately: `key == 0` with no ref, which is
     * Tonkeeper's RENEW button rather than a link. It answers
     * `477 ERR_RENEW_AT_REGISTRAR` instead of pretending.
     *
     * Pinned to the contract by tests/IntegrationDescriptor.spec.ts, which
     * asserts this flag and greps `contracts/emoji_nft_item.tolk` for
     * `0x4eb1f0f9` in the same test, so the two cannot move apart again.
     */
    isLinkable: boolean;
    /** Not a telemint (Fragment) collection; `get_domain_full` is not served. */
    isTelemint: boolean;
    baseFormat: RegExp;
}

/**
 * THE ONE ADDRESS.
 *
 * Every third-party TON DNS zone in existence — `.ton`, `.t.me`, `.vipx.ton`,
 * `.grm`, GetGems Domains — is ONE contract that is simultaneously the TEP-62
 * collection and the TEP-81 `dnsresolve` responder. Six independent integrations
 * take exactly one address per zone, and four of them compare it against
 * `nft.collectionAddress`:
 *
 *   MyTonWallet   zone.resolver, used BOTH as the dnsresolve target
 *                 (api/chains/ton/address.ts) and as the NFT-recognition key
 *                 (util/dns.ts: `zone.resolver === nft.collectionAddress`)
 *   tonapi        references/dns.go DomainSuffixes — keyed by collection
 *   Tonkeeper     KnownNFTDnsCollections — collection allowlist
 *   toncenter     ton-index-worker Tokens.cpp — collection address gate
 *   toncenter     ton-index-go DetectInterface — `dnsresolve` method-id probe
 *   tonscan       closed backend, `.ton` only
 *
 * Publishing the RESOLVER address makes our names invisible as NFTs.
 * Publishing the COLLECTION address without `dnsresolve` makes them
 * unresolvable. So we publish the COLLECTION, and the collection answers
 * `dnsresolve` with a delegating stub returning `dns_next_resolver` -> the
 * resolver. That is exactly what `.ton`'s own collection does
 * (dns-contract/func/nft-collection.fc:119), and every security property of
 * keeping the record store in a separate contract survives untouched.
 */
/**
 * R9-1 — WHICH ADDRESS GOES WHERE. Two integration shapes, two answers, and
 * putting the wrong address in either one silently breaks every name.
 *
 *   ZONE TABLE (MyTonWallet, tonapi, Tonkeeper) -> `collection`.
 *       The client strips the suffix — ".emj", ".emoji" or ".emojiverse.ton",
 *       whichever the user typed — and asks "\0<label>\0". The collection's
 *       delegating stub forwards to the record contract.
 *
 *   ROOT ADDRESS (tonweb, OpenMask Settings -> Network) -> `collection`.
 *       The client walks the whole name, "\0emoji\0<label>\0" or, since R23-EMJ,
 *       "\0emj\0<label>\0". Since R9-1 the collection consumes its own zone
 *       label — 48 bits for "emoji", 32 for "emj", each leaving the separator,
 *       byte-for-byte what the config-#4 root does with "ton" — and forwards the
 *       rest. Before R9-1 this returned NOT FOUND for every name. The two
 *       prefixes cannot collide: they agree on "00 65 6d" and diverge on the
 *       fourth byte, so at most one branch matches a given query.
 *
 *   `.ton` PARENT (`change_dns_record` on emojiverse.ton / emoji.ton)
 *                                               -> `collection`. NOT `resolver`.
 *       R12 REVERSED THIS, and getting it wrong now kills the whole zone.
 *       It used to read "-> resolver, NOT collection", because a TEP-81 domain
 *       ITEM eats the "\0" and hands the remainder BARE, and the collection was a
 *       pass-through stub that had nothing to consume which was not part of the
 *       label it had to forward.
 *       R12 made the collection a ROUTER: it consumes the label itself and
 *       delegates to that name's own item, so the bare form is served. Meanwhile
 *       records moved OUT of the shared resolver, so a parent still pointed there
 *       resolves to bits=0 — every name in the zone goes dark, silently.
 *
 * All pinned by tests/R9ZoneWalk.spec.ts and tests/MainnetDnsChain.spec.ts.
 */
export const EMOJI_ZONE: ZoneDescriptor = {
    /**
     * RECONCILED 2026-08-14, AND THE DRIFT WAS LOAD-BEARING.
     *
     * This field read `['emoji']` while `integration/tonapi/zoneDescriptor.ts`
     * — the other file we hand integrators, written in MyTonWallet's exact
     * `ALL_TON_DNS_ZONES` shape — read `['emoji', 'emojiverse.ton']`. Two
     * published descriptors for one zone, disagreeing about which names the
     * wallet will even attempt to resolve, and nothing in the repo compared
     * them. Whichever file a reviewer happened to copy decided whether
     * `🚀🌙.emojiverse.ton` resolved in their client at all: with `['emoji']`
     * the canonical FQDN falls through to the wallet's existing `ton` row,
     * whose ASCII `baseFormat` rejects an emoji label before any RPC, and the
     * user sees "invalid address format" rather than "not found".
     *
     * Both files now carry the same three suffixes, in the same shortest-first
     * order, and `ZONE_SUFFIXES` in `integration/tonapi/emojiNames.ts` is the
     * source of truth for the strings. This file deliberately does not IMPORT
     * that constant: it is the single self-contained artifact handed to a wallet
     * or indexer team, and a copy that drags a second file behind it is a copy
     * that arrives incomplete. The three lists are pinned equal by
     * audit/round18/tonapi/B_offchain_module.spec.ts (O8) instead.
     *
     * SHORTEST FIRST. MyTonWallet's `getDnsDomainZone` iterates ONE ZONE'S
     * suffixes in REVERSE so the longest match wins; `matchEmojiZone` below
     * iterates forward and therefore sorts explicitly.
     *
     * ======================================================================
     * CORRECTED 2026-08-19 — WHY OUR ROW IS REACHED AT ALL. IT IS NOT ORDER.
     * ======================================================================
     * Read at source from `mytonwallet-org/mytonwallet@9e506b18` (v26.8.8),
     * `src/util/dns.ts:24-49`. This kit said, in four places, that reverse
     * iteration is what makes `🚀🌙.emojiverse.ton` beat the existing `ton`
     * row. IT IS NOT. The reverse loop (line 31) runs INSIDE one zone's
     * `suffixes` array. Zone selection is the OUTER loop and it is plain
     * first-match-wins in table order — and `ton` is index 0.
     *
     * So `🚀🌙.emojiverse.ton` is offered to the `ton` row FIRST, with base
     * `🚀🌙.emojiverse`. That row's `/^([-\da-z]+\.){0,2}[-\da-z]{4,126}$/i`
     * rejects the emoji base, the loop hits `continue`, and only then does our
     * row get a turn. The mechanism is the REGEX REJECTION, not the ordering.
     *
     * THE CONSEQUENCE IS WORTH ONE SENTENCE IN THE PR BODY: if `.ton`'s
     * `baseFormat` is ever widened to admit non-ASCII bases, our row becomes
     * unreachable dead code and every emoji name resolves against the `.ton`
     * root instead — which answers for `emojiverse.ton` (correct, one hop
     * longer) and nothing else. Ask them to keep our row ABOVE `ton`, or to
     * treat a widening of the `.ton` class as a change that has to move us too.
     *
     * ASCII sub-labels already take that `.ton` path today, unmodified:
     * `alice.emojiverse.ton` passes `([-\da-z]+\.){0,2}` and walks the ordinary
     * root. That is the demo a reviewer can run BEFORE merging anything.
     */
    suffixes: ['emj', 'emoji', 'emojiverse.ton'],
    /**
     * The COLLECTION address. Not a typo — and since R12 not even a quirk: the
     * collection is the single address for every role, including a `.ton`
     * parent's dns_next_resolver. See the note above.
     */
    resolver: PLACEHOLDER,
    collection: PLACEHOLDER,
    collectionName: 'Emoji Name Service',
    isUnofficial: true,
    isRenewable: true,
    isLinkable: true,      // R20-3: the item accepts change_dns_record 0x4eb1f0f9
    isTelemint: false,
    baseFormat: BASE_FORMAT,
};

/**
 * The spelling to put on every wire you do not control, and the ONLY spelling a
 * generic TEP-81 walker resolves without an upstream change. `.emj` and
 * `.emoji` are ours to serve and nobody else's to know about.
 */
export const CANONICAL_SUFFIX = 'emojiverse.ton' as const;

/**
 * WHAT A WALLET ZONE ROW SHOULD CARRY — one suffix, not three.
 *
 * `EMOJI_ZONE.suffixes` is what the CHAIN answers to. This is what to put in a
 * MyTonWallet-shaped table, and the reason is display, not resolution:
 * `src/api/chains/ton/util/tonCore.ts:346` builds an NFT's name as
 * `` `${getDomain()}.${zone.suffixes[0]}` ``. A row of
 * `['emj', 'emoji', 'emojiverse.ton']` therefore renders EVERY name in the
 * collection as `🚀🌙.emj` — including in the send confirmation, which is the
 * one screen where the string a user checks has to be the string they were
 * given. One suffix makes the canonical display correct by construction.
 *
 * It is also the smaller ask: `.emojiverse.ton` is verifiable by the reviewer
 * before they merge (resolve `emojiverse.ton` and read `dns_next_resolver`),
 * while `.emj` and `.emoji` have no on-chain root to check against. Ask for the
 * aliases in a second PR, once the first has shipped and there are names.
 */
export const MYTONWALLET_ROW_SUFFIXES = [CANONICAL_SUFFIX] as const;

/**
 * THE TWO QUERY SHAPES OUR COLLECTION ACCEPTS, with the byte counts a partner
 * needs while staring at a walk that is not working. Both are served today and
 * both are pinned (tests/R9ZoneWalk.spec.ts, tests/MainnetDnsChain.spec.ts).
 *
 * Which one you see depends on WHO ASKED, not on anything you configure:
 *
 *   zoneTable  A client with a zone table (MyTonWallet, tonapi, Tonkeeper)
 *              strips the suffix itself and sends the TEP-81 self byte plus
 *              the label: "\0" + label + "\0". LEADING NUL.
 *   dotTonWalk A `.ton` DOMAIN ITEM (emojiverse.ton) consumed the separator
 *              already and hands the remainder BARE: label + "\0". NO LEADING
 *              NUL. This is what every generic walker produces, because it is
 *              the ordinary root walk.
 *
 * Worked example, label `🚀🌙` = 8 UTF-8 bytes:
 *
 *   zoneTable   00 f09f9a80 f09f8c99 00   10 bytes / 80 bits
 *               -> collection answers resolved_bits 72, leaving "\0" for the item
 *   dotTonWalk     f09f9a80 f09f8c99 00    9 bytes / 72 bits
 *               -> collection answers resolved_bits 64, leaving "\0" for the item
 *   root walk   00 "ton" 00 "emojiverse" 00 <label> 00   25 bytes / 200 bits
 *               -> this is what tonweb builds; the hops split it as above
 *
 * In both shapes the answer is `dns_next_resolver` (tag 0xba93) pointing at the
 * name's own NFT item, and the item answers the wallet category from there.
 */
export const WIRE_SHAPES = {
    zoneTable: { leadingNul: true, pattern: '"\\0" + label + "\\0"',
        sentBy: 'zone-table clients: MyTonWallet, Gram Wallet, tonapi, Tonkeeper',
        exampleHex: '00f09f9a80f09f8c9900', exampleBytes: 10, resolvedBits: 72 },
    dotTonWalk: { leadingNul: false, pattern: 'label + "\\0"',
        sentBy: 'a .ton domain item (emojiverse.ton) delegating to us — the generic root walk',
        exampleHex: 'f09f9a80f09f8c9900', exampleBytes: 9, resolvedBits: 64 },
    // The third shape, for completeness: a tonweb-style client whose CONFIGURED
    // ROOT is our collection sends the zone label too. The collection consumes
    // "\0emoji" (48 bits) or "\0emj" (32 bits) and leaves the separator, which
    // is byte-for-byte what the config-#4 root does with "ton".
    zoneRoot: { leadingNul: true, pattern: '"\\0" + ("emoji"|"emj") + "\\0" + label + "\\0"',
        sentBy: 'tonweb / OpenMask with rootDnsAddress set to our collection',
        exampleHex: '00656d6f6a6900f09f9a80f09f8c9900', exampleBytes: 16, resolvedBits: 120 },
} as const;

/**
 * Parents the same resolver already answers under. Each is a `.ton` domain whose
 * `dns_next_resolver` record points at `EMOJI_ZONE.resolver`.
 *
 * Adding one is a single `change_dns_record` on that domain's NFT item and
 * requires NO contract change and NO re-registration — the resolver is keyed on
 * the bare label and stores nothing about any parent. Pinned by
 * tests/R7RootAgnostic.spec.ts ("parents invented AFTER registration work with
 * no new registration").
 *
 * `emoji.ton` is listed as PLANNED rather than live: it is owned by a third
 * party. If it is acquired post-launch, it becomes live by sending one message
 * to its NFT item, and every already-registered name works under it the same
 * day. Nothing needs to be deployed, migrated or re-signed.
 *
 * ==========================================================================
 * R25-K/I4 — THIS LIST IS ON-CHAIN WIRING. IT IS **NOT** A PARSER INPUT.
 * ==========================================================================
 * `matchEmojiZone` used to splice `PARENTS` into its candidate list, so it
 * matched `🚀🌙.emoji.ton` while `parseEmojiName` in
 * `integration/tonapi/emojiNames.ts` — which reads `ZONE_SUFFIXES` only —
 * answered `foreign_zone` for the same string. Two files in one kit, two
 * answers for one user input: the exact class of bug R25-10 was about.
 *
 * The suffix lists win, and `emoji.ton` is the ONLY string the change moves
 * (`emojiverse.ton` is in both lists, so splicing it was a duplicate). Three
 * reasons, in order of weight:
 *
 *   1. WE DO NOT OWN `emoji.ton` TODAY. Matching it means a wallet strips the
 *      suffix and asks OUR collection for `🚀🌙` — bypassing the `.ton` walk
 *      that would have asked the actual owner of `emoji.ton`. The day that
 *      third party points it somewhere, our client answers with our item's
 *      wallet record for a name the chain says is theirs. A pre-filter that
 *      over-accepts costs one RPC; one that claims a zone we do not control
 *      hands out an address.
 *   2. `status: 'planned'` already says it is not live. A matcher that treats
 *      planned and launch identically makes the field decorative.
 *   3. All three published suffix lists — `EMOJI_ZONE.suffixes` here,
 *      `ZONE_SUFFIXES` in `emojiNames.ts`, `EMOJI_DNS_ZONE.suffixes` in
 *      `zoneDescriptor.ts` — are pinned EQUAL by
 *      `audit/round18/tonapi/B_offchain_module.spec.ts` (O8), and none of them
 *      contains `emoji.ton`. `matchEmojiZone` was the one consumer quietly
 *      answering for a fourth suffix that no descriptor publishes.
 *
 * WHEN `emoji.ton` IS ACQUIRED, the change is to add it as a fourth entry to
 * those three suffix lists — which is exactly what `EMOJI_DNS_ZONE.suffixes` in
 * `zoneDescriptor.ts` already describes ("the day `emoji.ton` is acquired and
 * added as a fourth suffix") — and to flip `status` here to `'launch'`. Both
 * parsers then match it, together, because both read a suffix list.
 */
export const PARENTS = [
    { fqdnSuffix: 'emojiverse.ton', status: 'launch' as const },
    { fqdnSuffix: 'emoji.ton', status: 'planned' as const },
] as const;

/**
 * tonapi rejects a domain name longer than 127 BYTES
 * (opentonapi/pkg/api/dns_handlers.go: `if len(params.DomainName) > 127`).
 * Go's len() counts bytes, and our names are UTF-8 emoji.
 *
 * MAX_NAME_BYTES (110) + "." + the parent suffix must stay inside that. With
 * `emojiverse.ton` (14 bytes + the dot) the longest legal FQDN is **125** bytes,
 * so there are two to spare. A parent suffix three characters longer silently
 * 400s the longest names at tonapi, which reaches Tonkeeper on every platform.
 *
 * R26: THIS SAID 126, AND THE TWO SPARE BYTES ARE NOT A BUDGET. The number was
 * left over from `MAX_NAME_BYTES = 111`, which **R24-3 corrected to 110**. The
 * cap is not set by tonapi's rule; it is set by the TEP-81 ROOT QUERY, which is
 * `"\0" + "ton\0" + "emojiverse\0" + label + "\0"`. At the ceiling, measured:
 * longest reachable name **110 B**, internal form **126 B**, plus the leading
 * self byte = **127 B exactly** — zero margin on the walk every generic client
 * performs. The old derivation forgot that self byte, and the guard that should
 * have caught it is the cause: tonweb and MyTonWallet prepend the self byte only
 * `if (rawDomain.length < 126)`, and `length` counts UTF-16 UNITS, so a 111-byte
 * emoji label measures ~55 units and the guard never fires. A 111-byte name was
 * therefore registrable, mintable, and permanently unresolvable from the root —
 * tonweb throws while BUILDING the cell, before anything reaches the network.
 *
 * Asserted in tests/IntegrationDescriptor.spec.ts so a future parent cannot be
 * added without someone noticing.
 */
export const TONAPI_MAX_DOMAIN_BYTES = 127;

/**
 * R9-2. ASK THE CHAIN, DO NOT REIMPLEMENT THE POLICY.
 *
 * `BASE_FORMAT` above is a permissive pre-filter and says so. When an integrator
 * needs the real answer — "will this name actually register?" — the registrar
 * answers it directly:
 *
 *     runGetMethod(registrar, 'checkName', [nameCell(name), emojiCount])
 *
 * Exit 0 means registrable. Otherwise the exit code is the one a Reveal would
 * throw, and these are the ones a user can actually cause:
 */
export const CHECK_NAME_ERRORS: Record<number, string> = {
    // R14B1-8: 412, 435 and 460 joined the list. The oracle used to return 0 for
    // the empty name, for any 0-unit string, and for `emojiCount` above 7 —
    // because the walk only checks EQUALITY with the byte count and the bounds
    // live in the handlers. It also blessed names up to 165 ENCODED bytes (`#` is
    // percent-encoded 1 -> 3, and keycaps chain through ZWJ), which no one-cell
    // URI suffix can hold, so a front end trusting it let a user pay for a Commit
    // on a name whose Reveal could never be built.
    412: 'emoji count below 1 — an empty or unit-less name has no tier',
    435: 'emoji count above the 7-emoji namespace cap',
    440: 'contains a skin-tone modifier',
    450: 'contains a blocked look-alike emoji — a survivor exists for its class',
    451: 'longer than the 110-byte TEP-81 budget',
    456: 'the attested emoji count does not match the bytes',
    457: 'not well-formed UTF-8',
    460: 'the percent-encoded URI suffix does not fit one cell (1023 bits)',
    // R26-1/R26-2 widened what 462 MEANS without adding a code: it now also
    // covers a codepoint that IS in the namespace but sits in an illegal
    // POSITION — a tag character (U+E0020..U+E007F) with no U+1F3F4 base open or
    // after the terminator closed the run, and a name ending on a dangling
    // U+200D. Every one of those is invisible, and every one of them used to be
    // accepted at exit 0 as a byte-different, pixel-identical variant of a
    // legitimate name.
    //
    // R30-1 widened it again, and this description is the R30-D4 correction: a
    // ZWJ followed by a CONTINUER is now 462 as well (`prevWasZwj && (isZwj ||
    // cp == 0xFE0F || cp == 0x20E3)`). R26-2 caught only the end-of-name case,
    // because anything at all after the ZWJ cleared `prevWasZwj` — so
    // `1F680 1F319 200D FE0F` was accepted at exit 0 as a tier-2 impostor of 🚀🌙
    // at 🚀🌙's own price.
    462: 'a codepoint that is not in the emoji namespace, or one that is but sits in an '
       + 'illegal position (a tag character with no 🏴 base open; a name ending on a joiner; '
       + 'a joiner followed by a continuer — another joiner, VS-16, or a keycap mark)',
    463: 'a keycap base (0-9 # *) without its U+20E3 mark',
    // R30-D4. MISSING, AND A FRONT END SWITCHING ON THIS MAP SHOWED A RAW NUMBER.
    //
    // 471 (`ERR_BAD_VARIATION_SELECTOR`) comes from `checkCanonicalName`'s R17-29
    // clauses and is reachable from `checkName` on two ordinary paste shapes:
    //
    //     FE0F 1F680        -> 471   a VS-16 before any unit has opened
    //     1F680 FE0F FE0F   -> 471   a variation selector varying a variation selector
    //
    // Both are things a user produces by pasting from a page that carries
    // presentation selectors, so this is not an exotic code — and it was omitted
    // while this map's own header promised "the ones a user can actually cause".
    //
    // The reachable set, derived from the contract source rather than from this
    // map, is {412, 435, 440, 450, 451, 456, 457, 460, 462, 463, 471}. The one
    // error inside `checkCanonicalName` that `checkName` CANNOT reach is 439
    // (`ERR_NAME_BYTES_MISMATCH`), because `checkName` computes the hash it
    // compares against from the very cell it was handed — so it is correctly
    // absent here rather than missing.
    471: 'a variation selector (U+FE0F) in an impossible position — opening the name, '
       + 'or stacked on another variation selector',
};

/** Categories the resolver serves. `sha256(name)` per TEP-81. */
export const CATEGORIES = {
    wallet: 'e8d44050873dba865aa7c170ab4cce64d90839a34dcfd6cf71d14e0205443b1b',
    dns_next_resolver: '19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ff',
} as const;

/**
 * Convenience for a client: does this look like one of our names?
 *
 * LONGEST SUFFIX FIRST. `EMOJI_ZONE.suffixes` is stored shortest-first because
 * MyTonWallet iterates it in reverse; this function iterates forward and returns
 * the first hit, so it sorts explicitly rather than inheriting an order tuned
 * for the opposite convention. No tie is reachable across the three suffixes we
 * ship — `emj`, `emoji` and `emojiverse.ton` are not suffixes of one another —
 * so the sort is insurance against the fourth entry, not a fix for a live bug.
 *
 * `.emj` and `.emoji` both return here; they are the same name, and a caller
 * must not branch on which one came back beyond echoing it to the user.
 *
 * ==========================================================================
 * R25-K/I4 — THE CANDIDATE LIST IS `EMOJI_ZONE.suffixes`, AND ONLY THAT
 * ==========================================================================
 * This used to splice `PARENTS` in, so `🚀🌙.emoji.ton` matched here and
 * returned `foreign_zone` from `parseEmojiName` in the SAME kit. `emoji.ton` is
 * a planned parent owned by a third party; see the long note on `PARENTS` for
 * why the suffix lists win and what changes the day it is acquired.
 *
 * ==========================================================================
 * R25-K/I1 — THE SUFFIX MATCH IS CASE-INSENSITIVE. THE LABEL IS NEVER TOUCHED.
 * ==========================================================================
 * The local below was NAMED `lower` and was only `.trim()`ed, then compared
 * with `endsWith('.' + suffix)` against a lowercase suffix table. Measured, all
 * three suffixes, before the fix:
 *
 *     "🚀🌙.emj"            -> suffix=emj              "🚀🌙.EMJ"   -> undefined
 *     "🚀🌙.emoji"          -> suffix=emoji            "🚀🌙.Emoji" -> undefined
 *     "🚀🌙.emojiverse.ton" -> suffix=emojiverse.ton   "🚀🌙.EMOJIVERSE.TON"
 *                                                                  -> undefined
 *
 * while `parseEmojiName` (`asciiLower`) resolved every one of them. TEP-81 is
 * explicit — "TON apps and services convert all domains to lowercase before
 * performing a TON DNS lookup" — and this is an ordinary user path, not an
 * adversarial one: iOS auto-capitalises the first character of a text field,
 * address bars and QR payloads upper-case hostnames, and MyTonWallet's own
 * `AddressInput.tsx:333` lower-cases what the user typed before it ever reaches
 * a zone table. A wallet wired from this file and a bot wired from
 * `emojiNames.ts` disagreed about whether the same name exists.
 *
 * ONLY THE ASCII IS FOLDED. `typed.toLowerCase()` is NOT safe here and
 * `emojiNames.ts` documents why on `asciiLower`: full case folding is not
 * length-preserving (`İ` U+0130 folds to TWO code points) and it rewrites
 * non-ASCII the namespace can carry (`℡` U+2121 -> `tel`, `Ⅷ` U+2167 -> `ⅷ`),
 * which changes the hash and desynchronises the slice index. `[A-Z]` can only
 * match one UTF-16 unit and maps to exactly one, so `lowered` and `trimmed` are
 * index-for-index aligned by construction — which is what makes the slice
 * below valid.
 *
 * `base` IS SLICED FROM THE ORIGINAL. `BASE_FORMAT` admits no ASCII letters
 * (only `#`, `*` and `0-9` from ASCII), so today the two slices are
 * byte-identical; slicing from `trimmed` is the invariant that keeps `base` an
 * honest echo of what the user typed if that class ever widens.
 *
 * ==========================================================================
 * R25-K/I3 — AN EMPTY LABEL IS REFUSED RATHER THAN HANDED BACK TO BE HASHED
 * ==========================================================================
 * `BASE_FORMAT` includes U+FE0F in its character class, so a bare variation
 * selector is an accepted `base`; `canonicalLabel` strips every U+FE0F; the
 * result was `label: ''`. Concrete inputs, both invisible on screen:
 *
 *     "️.emj"          base [fe0f]       -> label []   (length 0)
 *     "️️.emoji"  base [fe0f fe0f]  -> label []   (length 0)
 *
 * `sha256("")` is `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b785…`
 * — a perfectly well-formed 256-bit index, so a client derives a perfectly
 * well-formed item address for the empty name and spends an RPC on it. It costs
 * a round trip rather than funds (that account is uninit and holds nothing),
 * but `parseEmojiName` already answers `label_empty` for the same input, so the
 * two files disagreed here too. `continue` rather than `return` so a shorter
 * suffix still gets its turn; the pre-filter stays permissive everywhere it can
 * be, and a label that is merely degenerate rather than EMPTY (a lone U+200D,
 * say) is still passed through for the chain to refuse.
 *
 * ==========================================================================
 * R26-I3 — A TRAILING DOT AND A PASTED URL ARE ORDINARY INPUT
 * ==========================================================================
 * Measured on the shipped build, both parsers in this kit, before the fix:
 *
 *     "🚀🌙.emj."         matchEmojiZone -> undefined
 *                         parseEmojiName -> foreign_zone
 *                                           ("That name belongs to a different
 *                                             zone" — about OUR OWN suffix)
 *     "https://🚀🌙.emj"  matchEmojiZone -> undefined
 *                         parseEmojiName -> label_not_emoji
 *                                           ("Emoji names contain emoji only")
 *
 * A trailing dot is the root-anchored FQDN spelling (RFC 1034 § 3.1) and a
 * scheme prefix is what an address bar, a QR scan and a Telegram link preview
 * hand a user who pastes. Both were refused with a sentence that names the wrong
 * problem, and a pre-filter that rejects a legitimate spelling costs a name that
 * silently will not resolve — the expensive half of the trade this file's header
 * describes.
 *
 * One optional `scheme://`, then ONE bare trailing `/`, then ONE trailing `.`
 * are removed before the suffix match. Nothing else: no path, no query, no
 * second slash, no second dot.
 *
 * R28-D ADDED THE SLASH. It shipped in R26-I3 as a recorded near-miss — both
 * parsers refused `"https://🚀🌙.emj/"`, so they AGREED and nothing went red,
 * which is how a coverage gap survives a round. `https://host/` and
 * `https://host` are the same URL by RFC 3986 § 6.2.3, and the empty-path form
 * is what Safari's address bar and every bare-host `<a href>` produce. Measured
 * before the fix, all four refused: `🚀🌙.emj/`, `https://🚀🌙.emj/`,
 * `https://🚀🌙.emj./`, `HTTPS://🚀🌙.EMJ/`. After: all four return label
 * `f09f9a80f09f8c99` from BOTH parsers, and the eleven non-name spellings around
 * them (`//`, `/.`, `..`, `/about`, `/about/`, `?x=1`, `#a`, a LEADING slash)
 * stay refused. Slash BEFORE dot is the order that undresses the root-anchored
 * FQDN written as a URL (`https://🚀🌙.emj./`).
 *
 * `emj`, `emoji` and `emojiverse.ton` contain no `:` or `/` and the namespace
 * admits no ASCII letters, so this cannot consume any part of a real name.
 *
 * `stripUriDressing` in `integration/tonapi/emojiNames.ts` is the same two lines
 * and the two must move together — see the `asciiLower` note below for why this
 * file re-types rather than imports.
 */
export function matchEmojiZone(typed: string):
    { base: string; label: string; suffix: string } | undefined {
    // R26-I3 / R28-D. Byte-identical to `stripUriDressing` in
    // `integration/tonapi/emojiNames.ts`, re-typed rather than imported because
    // this file has zero imports. Applied BEFORE `lowered` is derived, so the two
    // stay index-for-index aligned and every slice below stays valid.
    const undressed = typed.trim().replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
    const unslashed = undressed.endsWith('/') ? undressed.slice(0, -1) : undressed;
    const trimmed = unslashed.endsWith('.') ? unslashed.slice(0, -1) : unslashed;
    // ASCII-only, length-preserving lowercase — the same six characters as
    // `asciiLower` in `integration/tonapi/emojiNames.ts`, re-typed rather than
    // imported because this file has zero imports. Used for the SUFFIX
    // comparison only; every slice is taken from `trimmed`.
    const lowered = trimmed.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const candidates = [...EMOJI_ZONE.suffixes].sort((a, b) => b.length - a.length);
    for (const suffix of candidates) {
        const dotted = `.${suffix}`;
        if (!lowered.endsWith(dotted)) continue;
        const base = trimmed.slice(0, trimmed.length - dotted.length);
        if (!BASE_FORMAT.test(base)) continue;
        const label = canonicalLabel(base);
        if (label.length === 0) continue;   // I3: never hand back sha256("")
        return { base, label, suffix };
    }
    return undefined;
}

/**
 * R25-10. THE VALUE YOU HASH. `base` IS NOT IT.
 *
 * ==========================================================================
 * WHAT WENT WRONG, AND WHY IT WAS INVISIBLE
 * ==========================================================================
 * This function returned only `{ base, suffix }`, where `base` is the string
 * the user TYPED. `integration/tonapi/emojiNames.ts` folds VS-16 on the way in
 * and this file did not, so two helpers shipped in the SAME KIT produced
 * different labels for the same typed name. They disagree on the ~206 emoji
 * that are `Emoji` but not `Emoji_Presentation` — every one of which a user
 * types without U+FE0F:
 *
 *     typed  "❤"   ->  emojiNames  2764 fe0f      <- what the chain stores
 *                      emojiZone   2764           <- what this file returned
 *
 * A different label is a different `nameHash`, which is a different item
 * address. And the failure is NOT "not found": the collection router resolves
 * ANY label, so a wallet wired from this file hands the user a perfectly
 * well-formed address that is not a wallet. Funds sent there are gone.
 *
 * ==========================================================================
 * WHY IT IS FIXED HERE RATHER THAN BY IMPORTING THE NORMALIZER
 * ==========================================================================
 * This file has ZERO imports on purpose — it is the single-file drop-in a
 * wallet team pastes into their config, mirroring MyTonWallet's
 * `ALL_TON_DNS_ZONES`. Importing `wrappers/normalization` would defeat that.
 *
 * It does not need to. The canonicalisation (V7-25) is "insert U+FE0F after
 * every codepoint that is `Emoji` but not `Emoji_Presentation`", and both
 * properties are built into the regex engine — no table, no dependency. It is
 * the same six lines as `restorePresentation` in the normalizer, and
 * `tests/IntegrationDescriptor.spec.ts` pins the two against each other so a
 * divergence fails CI rather than a user's transfer.
 *
 * ==========================================================================
 * WHICH FIELD TO USE
 * ==========================================================================
 *   label  -> hash this. nameHash, item address, dnsresolve, every RPC.
 *   base   -> the typed form. Echo it back to the user; never hash it.
 *
 * Applied to a VS-16-stripped input the fold is idempotent, so calling it on an
 * already-canonical label is safe and returns it unchanged.
 *
 * NOTE this is still a PRE-FILTER's companion, not a validator: it canonicalises
 * presentation only. Skin tones, look-alikes, byte length and cluster validity
 * are the chain's `checkName` and `integration/tonapi/emojiNames.ts`'s job.
 */
export function canonicalLabel(typedBase: string): string {
    const IS_EMOJI = /\p{Emoji}/u;
    const IS_EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
    let out = '';
    for (const ch of typedBase.replace(/\u{FE0F}/gu, '')) {
        out += ch;
        if (IS_EMOJI.test(ch) && !IS_EMOJI_PRESENTATION.test(ch)) out += '\u{FE0F}';
    }
    return out;
}
