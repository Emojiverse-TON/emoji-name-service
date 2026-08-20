# Wallet integration — how `🚀🌙.emojiverse.ton` gets typeable without touching config #4

**Rewritten 2026-08-19** against `mytonwallet-org/mytonwallet@9e506b18` (v26.8.8)
and `tonkeeper/tonkeeper-web@4942adcd`, both read at source. This is the
strategy document; the paste-ready material lives in `integration/README.md`
(per client) and `integration/PR_KIT.md` (per upstream repo), and the
machine-readable descriptor is `integration/zone.json`.

## The answer in one paragraph

**It already is typeable in most clients.** `<name>.emojiverse.ton` is an
ordinary `.ton` subdomain, so the standard TEP-81 walk — `.ton` root →
`emojiverse.ton` item → `dns_next_resolver` → our collection → the name's own
item — resolves it with no client change at all: tonapi, tonweb, tongo,
Tonkeeper on all four platforms, Telegram Wallet. Mainnet-verified on 2026-08-12,
with funds delivered from three of those clients. The config-#4 root is
consulted because clients *choose* to consult it; nothing forces them to. Config
#4 remains the destination — it is what makes a zone canonical rather than
vendor-supported — but it was never the way in, and it is not what any remaining
gap is about.

## What is actually left, per client

| client | resolves today | remaining ask | size |
|---|---|---|---|
| tonapi / opentonapi | **yes** | one `DomainSuffixes` line for back-resolution; the alias patch for `.emj`/`.emoji` | 1 line + 1 patch |
| Tonkeeper (web, desktop, iOS, Android) | **yes** | **nothing on the client** — it depends on tonapi | 0 |
| Telegram Wallet | **yes** | — | 0 |
| tonweb / generic walkers | **yes** | — | 0 |
| MyTonWallet + Gram Wallet | ASCII sub-labels only | a zone row so **emoji labels** pass the pre-filter, plus three native regexes | 1 row + 3 patches |
| tonkeeper-web NFT tab | n/a | one collection const | 1 line |
| toncenter v3 indexer | n/a | collection constant + per-collection suffix (C++, re-index) | high |

## The precedent, exactly

MyTonWallet ships four zones in `src/config.ts` (the struct is at `:1049`, the
`ton` row's `baseFormat` at `:1011`):

```ts
const ALL_TON_DNS_ZONES = [
  { suffixes: ['ton'],                     resolver: 'EQC3dNle…', isUnofficial: false, … },
  { suffixes: ['t.me'],                    resolver: 'EQCA14o1…', isUnofficial: false, … },
  { suffixes: ['vip','ton.vip','vip.ton'], resolver: 'EQBWG4EB…', isUnofficial: true,  … },
  { suffixes: ['grm'],                     resolver: 'EQAic3zP…', isUnofficial: true,  … },
]
```

and resolves with `src/api/chains/ton/address.ts`:

```ts
const zoneMatch = getDnsDomainZone(domain);          // suffix + baseFormat regex
if (!zoneMatch) return undefined;
const result = await dnsResolve(getTonClient(network),
  zoneMatch.zone.resolver,   // ← the zone's resolver, NOT config param 4
  zoneMatch.base,            // ← suffix stripped
  DnsCategory.Wallet);
```

**Config parameter 4 is never read.** `.vip` is a typed alias for `vipx.ton`,
but `.grm` is the real thing: tonapi 404s `gram`, the root has no entry, and it
resolves in MyTonWallet anyway. That is our template, already merged twice
(commits `7be3af32` and `bc58aaf4`, March 2025), with no TEP and no debate.

Two details of that row worth carrying into the ask, because they remove
objections before they are raised:

- **`resolver` holds the `.ton` COLLECTION** (`EQC3dNlesg…`, `src/config.ts:1012`).
  Publishing our collection is their convention, not an exception for us.
- **The field is reused as the verification key.** `VERIFIED_TON_COLLECTIONS`
  (`src/api/chains/ton/util/metadata.ts:72-76`) is
  `[...MW_CARDS, NOTCOIN, ...TON_DNS_ZONES.map(({ resolver }) => resolver)]`, so
  the zone row marks our collection verified as a side effect and names survive
  "hide unverified NFTs" with no allowlisting anywhere.

## Ask 1 · tonapi — still the highest-leverage line, for a different reason

Tonkeeper does **not** walk TEP-81 in-app on any platform. Its entire
client-side gate (`tonkeeper-web/packages/uikit/src/components/transfer/RecipientView.tsx:63-71`)
is a length check:

```ts
export const seeIfInvalidDns = (value: string) =>
  value.length < 8 || value.length === 48 || value.length === 52 ||
  seeIfValidTonAddress(value) || seeIfValidTronAddress(value);
```

No character class, no suffix allowlist. `🚀🌙.emojiverse.ton` passes it and is
sent verbatim to `GET /v2/dns/{name}/resolve`, **which already returns 200** —
`tongo`'s walk is fully generic. So the ask at tonapi is no longer "make our
zone resolve"; it is the two things forward resolution does not give us:

1. **Back-resolution and `NftItem.dns`** — one line in
   `pkg/references/dns.go`'s `DomainSuffixes`, keyed by our collection, valued
   `.emojiverse.ton`. It is `map[tongo.AccountID]string`, so exactly one display
   suffix is representable; the canonical one is the only defensible pick,
   because it is the only spelling the same API can resolve back.
2. **The short spellings** — `ZoneAliases`, a `map[string]string` that takes
   both `.emj` and `.emoji`, in `patches/opentonapi-zone-alias.patch`.

**The trap to design around:** `value.length` counts UTF-16 units. `🚀.emj` is 6
and never leaves the phone; `🚀.emoji` is 8 and passes. Measured over the 1,855
single-emoji canonical names, the `< 8` gate drops **1,345** of them under
`.emj`, **58** under `.emoji` and **0** under `.emojiverse.ton`. Publish the
FQDN on every string we do not control.

## Ask 2 · MyTonWallet and Gram Wallet — one zone, four sites, one crash to avoid

**One PR, two wallets:** Gram Wallet is this codebase behind
`IS_GRAM_WALLET=1` (`mobile/android/app/build.gradle:59-61`,
`applicationId "io.gramwallet.app"`).

**What is actually broken there, precisely.** Their zone selection
(`src/util/dns.ts:24-49`) runs `baseFormat.test(base)` before any RPC, and all
four existing `baseFormat`s are `[-\da-z]`. An emoji name is therefore rejected
in the text field as *"Invalid receiver address format"* — a different bug
report, and a different fix, from "domain not found". Below that regex the stack
is already emoji-clean: `encodeDomain`
(`src/api/chains/ton/util/dns.ts:184-196`) rejects only char codes ≤ 32 and
127–159, and `Buffer.from(rawDomain)` defaults to UTF-8. **There is no global
ASCII gate; a zone-table entry is sufficient.** An ASCII sub-label under our
parent (`alice.emojiverse.ton`) already resolves in their unmodified build,
because the `.ton` row permits two dotted sub-labels.

Three things this document previously got wrong, corrected here because they
change what we send:

1. **Ask for `suffixes: ['emojiverse.ton']` alone**, not the three spellings.
   `src/api/chains/ton/util/tonCore.ts:346` builds an NFT's display name as
   `` `${getDomain()}.${zone.suffixes[0]}` ``, so a shortest-first list renders
   every name in the collection as `🚀🌙.emj`. Aliases in a second PR.
2. **The four tables have three different shapes**, and only `src/config.ts`
   resolves anything — the iOS file holds standalone full-domain
   `NSRegularExpression`s in a `private struct ZonesRegex`, Android's
   `TonConfig.kt` an inline `listOf(Regex(...))`. `resolver` and
   `collectionName` are meaningless in the native files; nothing under `mobile/`
   ever calls `dnsresolve`.
3. **`\p{Extended_Pictographic}` is a `PatternSyntaxException` in Java**
   (measured, OpenJDK 21.0.10). Both Kotlin sites hold their pattern in a `val`
   evaluated at class init, so copying our JS regex there crashes the app on the
   first DNS check. Ship explicit `\x{...}` code-point ranges in Kotlin **and**
   Swift; the generated class is in `EMOJI_CLASS_EXPLICIT_RANGES`
   (`integration/tonapi/zoneDescriptor.ts`) and has been compiled by real
   `java.util.regex` against all 1,855 canonical units with 0 rejections.

The regex we supply is a **pre-filter, not a validator** — the chain remains the
authority, so it errs permissive: a false reject is a name that silently will
not resolve, a false accept is one wasted RPC. Do not copy a regex out of this
document; take it from `integration/emojiZone.ts`, which CI pins against the
frozen table.

## What is NOT on our side to fix

This document used to carry a section titled *"The blocker on OUR side — fix
this before asking anyone"*, listing two contract changes as launch-blocking.
**Both were dropped, deliberately, and the reasoning belongs in the integrator
material rather than in a private plan:**

**1. VS-16 folding is the client's job, permanently.** The old plan was to strip
`U+FE0F` in `dnsresolve` before hashing ("so no client needs to know"). That is
not what shipped and it will not ship: the collection hashes the query bytes
verbatim (`labelSlice.bitsHash()`), there is no variation-selector handling in
the collection or the item, and the lookup key is frozen by
`LockNormalizationPolicy()`. The canonical form **carries** VS-16 on
text-presentation bases (`❤️` = `2764 FE0F`), which is what a phone keyboard
emits, so ordinary typing is unaffected; paste from a source that strips or adds
the selector is where it breaks. The fold is six lines with no table and no
dependency, because both Unicode properties are built into every modern regex
engine, and the kit ships it twice: `canonicalLabel()` in
`integration/emojiZone.ts` and `foldVs16()`/`parseEmojiName()` in
`integration/tonapi/emojiNames.ts`. Measured: 357 of the 1,855 single-emoji
canonical names carry VS-16, and both parsers recover the canonical form from
the stripped typed spelling for all 357 (`audit/round27/resolve/E`).

**2. Record-tag validation on write is not coming either.** The old plan was a
tag check on `SetRecord`. What shipped instead is a **16-bit floor**
(`480 ERR_RECORD_TOO_SMALL`, `MIN_RECORD_BITS = 16`), so a value too short to
carry a TEP-81 constructor tag can never be stored — plus the guards that were
always there: owner-only, within grace, category 0 refused (`417`),
`dns_next_resolver` on a name refused (`422`), ≤ 8 categories, root cell ≤ 1023
bits / 4 refs, whole tree ≤ 4 cells / 4092 bits. The item **explicitly declines**
to sniff the `0xba93`/`0x9fd3` tag under other categories, and says why in
`applyRecordWrite`: records are opaque blobs by design and a tag check is
incomplete anyway — nest the offending cell one level down and it disappears.

The consequence is a client-side rule, not a contract gap, and it must be in the
integrator material: a holder can store a wallet-category record with a wrong
tag, and MyTonWallet's `parseSmartContractAddressRecord` *throws* on it while
`resolveAddressByDomain` only swallows errors whose message contains
`exit_code`. **Parse defensively and treat a parse failure as not-found.** They
can only do it to their own name.

## The ladder

1. **ton-assets** — one YAML file. Zero risk, and it is the credential for the
   rest.
2. **opentonapi** — the `DomainSuffixes` line, then the alias patch. This is
   also the whole Tonkeeper integration.
3. **tonkeeper-web** — one collection const; the NFT/Domains tab.
4. **MyTonWallet / Gram Wallet** — the zone row plus three native patches. The
   only client where users are told an emoji name is an invalid address.
5. **OpenMask** — the recorded demo (`endsWith`, root DNS already
   user-editable), used as evidence rather than for reach.
6. **toncenter v3 indexer** — once there are names worth indexing.
7. **Config #4** — later, as canonicalisation, not as access. See
   `docs/ROOT_STRATEGY.md`.

Steps 2, 3 and 4 are each a thing that team has already done once. That is the
whole argument, and it is why none of this needs a validator.
