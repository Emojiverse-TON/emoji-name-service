# Emoji Name Service — integrator kit

Emoji-only TON DNS names: `🚀🌙.emojiverse.ton`. One TEP-81 zone, one address to
publish, and — for most clients — **nothing to change**.

> ### ✅ DEPLOYED — mainnet, 2026-08-19
>
> Every address below is live. The collection is
> `EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji`, raw
> `0:a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a`, and
> `emojiverse.ton` delegates to it from the config-#4 root — five hops, verified
> on chain. `integration/zone.json` says the same thing in one field
> (`"deployed": true`), and `npx tsx integration/verifyZone.ts` will confirm it
> to your face. If you ever receive a copy of this kit whose addresses are
> spelled with underscores or the word PLACEHOLDER, it is a stale copy: ask us
> for the current one rather than wiring against it.

| file | what it is |
|---|---|
| `integration/emojiZone.ts` | **the drop-in.** Zero imports, on purpose — paste this one file |
| `integration/zone.json` | the same descriptor for non-TypeScript consumers |
| `integration/verifyZone.ts` | `npx tsx integration/verifyZone.ts <name> [--live]` — the self-check |
| `integration/PR_KIT.md` | the exact diff for each upstream repo, ready to send |
| `integration/tonapi/` | tonapi client, name parser, zone artifact, opentonapi patches |

---

## 1 · Start here: most of the zone already works in your client

`<name>.emojiverse.ton` is an **ordinary `.ton` subdomain**. The walk is the
standard TEP-81 one — `.ton` root → `emojiverse.ton` NFT item →
`dns_next_resolver` → our collection → the name's own item — so any generic
resolver already handles it. Nothing about it is emoji-aware.

| client | resolves `🚀🌙.emojiverse.ton` today | what our ask adds |
|---|---|---|
| **tonapi / opentonapi** | **yes**, unmodified — `GET /v2/dns/{name}/resolve` returns 200 | back-resolution (`NftItem.dns`) and the short `.emj` / `.emoji` inputs |
| **Tonkeeper** web · desktop · Android · iOS | **yes** — no character class anywhere in the client; it asks tonapi | nothing on the client. Tonkeeper's dependency is the tonapi line |
| **Telegram Wallet** (@wallet / TON Space) | **yes** — mainnet-verified 2026-08-12, funds delivered | — |
| **tonweb** and any TEP-81 walker | **yes** — no suffix check at all | — |
| **MyTonWallet / Gram Wallet** | **partly**: `alice.emojiverse.ton` passes their existing `.ton` row; an *emoji* label does not | emoji labels through the pre-filter, then the short spellings |

**The mainnet evidence, and its exact boundary.** On 2026-08-12
`🧪🧪.emojiverse.ton` was used to send real funds from **Telegram Wallet, the
Tonkeeper web app and the Tonkeeper phone app** — founder-verified, first-hand.
What that does *not* cover, because rounding it up would be dishonest: it did
not touch `.emj` or `.emoji` (different suffixes, still 404 on tonapi by
design); it did not touch Tonkeeper's `< 8` length gate (that name is 19 UTF-16
units); it did not touch the NFT layer, because at that time `emojiverse.ton`
still delegated to the pre-R12 standalone resolver rather than to the
collection. Full boundary: `integration/tonapi/TONAPI_INTEGRATION.md` §11.

**Why MyTonWallet is the one that needs a line.** Their zone selection
(`src/util/dns.ts:24-49`) runs `baseFormat.test(base)` as a **pre-filter, before
any RPC**, and all four existing `baseFormat`s are `[-\da-z]`. So an emoji name
is rejected in the text field as *"Invalid receiver address format"* — not
"domain not found". Below that regex their stack is already emoji-clean:
`encodeDomain` (`src/api/chains/ton/util/dns.ts:184-196`) rejects only char
codes ≤ 32 and 127–159, and `Buffer.from(rawDomain)` defaults to UTF-8. **There
is no global ASCII gate.** A zone-table entry genuinely is sufficient.

So the ask is an **enhancement to a zone that already resolves**, not a request
to support something new. Lead with that.

---

## 2 · Per client, in one paste

### 2.1 · Tonkeeper (web, desktop, Android, iOS) — **no client change at all**

`seeIfInvalidDns`
(`packages/uikit/src/components/transfer/RecipientView.tsx:63-71`, read at
`tonkeeper/tonkeeper-web@4942adcd`) is:

```ts
value.length < 8 || value.length === 48 || value.length === 52
  || seeIfValidTonAddress(value) || seeIfValidTronAddress(value)
```

A **length check**. No character class, no suffix allowlist, on any platform.
Tonkeeper resolves through tonapi, so §2.4 *is* the Tonkeeper integration.

**The one trap: `value.length` counts UTF-16 units.** `🚀.emj` is 6 units and is
rejected in the text field before any network call; `🚀.emoji` is 8 and passes;
every `.emojiverse.ton` form passes. Measured over the 1,855 single-emoji
canonical names:

| spelling | suffix (UTF-16 units) | names dropped before any request |
|---|---|---|
| `<name>.emj` | 4 | **1345 of 1855** |
| `<name>.emoji` | 6 | 58 of 1855 |
| `<name>.emojiverse.ton` | 15 | **0 of 1855** |

`.emj` costs 72% of the single-emoji namespace inside Tonkeeper — the shortest
and most valuable names first, which is why it is easy to miss in testing:
multi-emoji names clear the gate and look fine. **Publish the FQDN on every
string you do not control.**

**The product conclusion, because the arithmetic is not obvious: `.emoji` is the
canonical SHORT form, and `.emj` is a two-emoji-and-up alias.** A single emoji is
2 UTF-16 units, so `🚀.emj` is 6 and `🚀.emoji` is 8 — the gate is at 8, and the
flagship single-emoji product sits exactly on the wrong side of it for `.emj`. It
starts working at two emoji (4 + 4 = 8):

| name | `.emj` | `.emoji` | `.emojiverse.ton` |
|---|---|---|---|
| 1 emoji (`🚀`) | **6 — blocked** | 8 — ok | 17 — ok |
| 2 emoji (`🚀🌙`) | 8 — ok | 10 — ok | 19 — ok |

The 58 single-emoji names `.emoji` still loses are the BMP emoji that are already
`Emoji_Presentation`, so canonicalisation adds no VS-16 and they stay one UTF-16
unit: ⌚ ⌛ ⏩ ⏪ ⏫ ⏬ and 52 more. Those need the FQDN.

None of this is fixable from our side — the check runs in Tonkeeper's text field
before any request is made. Brand single-emoji names as `.emoji`.

For the NFT/Domains tab (display only, independent of resolution), see §2.5.

### 2.2 · tonweb, `@ton/ton`, or any generic TEP-81 walker — **one address, no code**

No suffix check exists to change. Point the walk at any parent, or at our
collection directly:

```js
// through the ordinary .ton root — works today, no configuration
Dns.resolve(provider, TON_DNS_ROOT, '🚀🌙.emojiverse.ton', DNS_CATEGORY_WALLET)

// or straight at our zone
Dns.resolve(provider, 'EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji', '🚀🌙', DNS_CATEGORY_WALLET)
```

`wrappers/tonDnsClient.ts` in this repo is a ~120-line reference client with one
dependency and no emoji knowledge; point its `root` at any parent and it
resolves. **OpenMask** is the same shape — one `endsWith` in
`src/view/screen/home/wallet/send/api.ts:62`, and its root DNS address is
already user-editable; the diff is in `PR_KIT.md` §1.

### 2.3 · MyTonWallet **and Gram Wallet** — one zone, four sites

**Gram Wallet is this repository.** Telegram's official non-custodial wallet is
built from `mytonwallet-org/mytonwallet` behind a build flag —
`mobile/android/app/build.gradle:59-61` sets `applicationId "io.gramwallet.app"`
with `IS_GRAM_WALLET=1`. One PR, both wallets.

Everything below was read at source on **2026-08-19** from
`mytonwallet-org/mytonwallet@9e506b18` (v26.8.8). Re-read before you send: these
files move, and a patch against a stale shape costs the credibility the rest of
the ask depends on.

**The four sites are not four copies of one table.** They have three different
shapes, and only the first one resolves anything:

| # | site | shape | resolves? |
|---|---|---|---|
| 1 | `src/config.ts:1049` | the zone struct — suffixes, `baseFormat`, `resolver`, flags | **yes** — web, extension, and the JS core inside both native apps |
| 2 | `mobile/ios/.../WalletContext/Helpers/DNSHelpers.swift:15` | `private struct ZonesRegex`: four standalone **full-domain** `NSRegularExpression`s, then `private let regexes = [...]`. No struct fields | no |
| 3 | `mobile/android/.../helpers/DNSHelpers.kt:58` | the TS shape, one `DnsZone(...)` | no |
| 4 | `mobile/android/.../blockchain/TonConfig.kt:52` | an inline `listOf(Regex(...))` inside `isValidDNS` | no |
| 5 | `src/util/dns.test.ts:42` | the zone fixture — not a table, but the PR needs cases here | — |

`grep -rln "dnsresolve|dnsResolve|resolveAddressByDomain" mobile/` returns
nothing; iOS runs the TS core through `JSWebViewBridge`. So in sites 2–4
`resolver` and `collectionName` are meaningless, and **the collection address
does not appear in those patches at all** — they are a character class and a
suffix.

The four have also **already drifted from each other** (their divergence, not
ours, re-verified 2026-08-19): iOS bounds a `t.me` label at `{4,126}` where TS
uses `{4,32}`; Android's suffix list is `listOf("gram","grm")` where TS and iOS
have only `grm`. Worth stating plainly as an observation — it explains why the
PR touches four files, and "one entry in four files" understates the review
surface.

#### Site 1 — `src/config.ts`, after the `grm` entry

```ts
  {
    // Emoji DNS names. One zone; `.emojiverse.ton` is the canonical spelling
    // and the one this row publishes — it is also `suffixes[0]`, which
    // `util/tonCore.ts` uses to build the NFT's display name.
    suffixes: ['emojiverse.ton'],
    // Emoji names: pictographics, VS-16, ZWJ sequences, keycaps (incl. the
    // ASCII bases # * 0-9), regional-indicator flags and TAG subdivision flags.
    // Permissive pre-filter; the contract enforces 110 bytes / 7 emoji.
    baseFormat: /^[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}#*0-9]{1,80}$/u,
    // The COLLECTION — same convention as the `ton` row above, whose resolver
    // is the .ton collection. It answers dnsresolve as a router and delegates
    // to each name's own NFT item.
    resolver: 'EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji',
    collectionName: 'Emoji Name Service',
    isUnofficial: true,
    isRenewable: true,
    isLinkable: true,
    isTelemint: false,
  },
```

Generated by `renderMyTonWalletLeadEntry()` in
`integration/tonapi/zoneDescriptor.ts`, so the block a reviewer pastes and the
object our CI checks are the same data.

**Why one suffix and not three.** `src/api/chains/ton/util/tonCore.ts:346`
builds an NFT's display name as `` `${getDomain()}.${zone.suffixes[0]}` ``.
Shipping `['emj', 'emoji', 'emojiverse.ton']` — shortest-first, as their file's
own ordering comment asks — would render **every name in the collection** as
`🚀🌙.emj`, including in the send confirmation, which is the one screen where
the string a user re-reads must be the string they were given. And `.emj` is the
spelling that loses 1,345 names at Tonkeeper's gate if it gets copied back out.
`['emojiverse.ton']` makes the canonical display correct by construction. **Ask
for the aliases in a second PR**, after the first has merged and there are names
to point at.

**Why our row is reached at all — and it is *not* the ordering.** This kit said
for months that reverse suffix iteration is what lets us beat the `.ton` row.
It is not. `getDnsDomainZone` has two loops: the outer one over
`ALL_TON_DNS_ZONES` is plain **first-match-wins in table order**, and `ton` is
index 0; the reverse iteration (line 31) is over **one zone's own** suffix
array. So `🚀🌙.emojiverse.ton` is offered to the `.ton` row first, with base
`🚀🌙.emojiverse`, and reaches us only because
`/^([-\da-z]+\.){0,2}[-\da-z]{4,126}$/i` rejects an emoji base and the loop
`continue`s. Two consequences worth a sentence in the PR body:

- **If the `.ton` `baseFormat` is ever widened to admit non-ASCII, our row
  becomes unreachable dead code** — silently, with nothing failing on their
  side. Ask for our row *above* `ton`, or for a note that widening that class
  has to move us too.
- **The same `({0,2})` allowance is why `alice.emojiverse.ton` already resolves
  in their unmodified build.** That is the demo a reviewer can run *before*
  accepting a line of ours.

#### Sites 2–4 — the native patches, in explicit code-point ranges

**`\p{Extended_Pictographic}` does not compile in Java.** Measured on OpenJDK
21.0.10:

```
Pattern.compile("[\\p{Extended_Pictographic}]")
-> java.util.regex.PatternSyntaxException:
   Unknown character property name {Extended_Pictographic}
```

Both Kotlin sites hold their patterns in `val`s evaluated at class
initialisation, so a literal copy of the JS regex is **not a rejected name — it
is an `ExceptionInInitializerError` the first time the app touches DNS
validation.** An app crash, shipped in our PR. `\p{IsExtended_Pictographic}`
(with the `Is` prefix) does compile on JDK 21, but AOSP's `java.util.regex` lags
OpenJDK and could not be tested here, so it is not safe to ship blind either.

**Therefore the Kotlin and Swift snippets ship explicit `\x{...}` ranges** —
Java 7+ and ICU both understand them — generated from the frozen emoji table:
41 ranges, 2,077 code points, 693 over-accepted, `covers all legal: true`. The
exact class shipped below was compiled by `java.util.regex` and run against all
1,855 canonical units: **0 rejected**; `alice.emojiverse.ton`, `🚀🌙.ton` and
`a🚀.emojiverse.ton` rejected; `🚀🌙.EMOJIVERSE.TON` accepted under
`CASE_INSENSITIVE`.

**The class, once.** The text below is identical in Kotlin and Swift — both
spell code points `\x{…}` and both concatenate string literals with `+`. Sites 3
and 4 are separate Gradle modules (`WalletContext` and `WalletCore`), so it is
repeated rather than shared; that is also why their tables drift, and why our
side keeps one string (`EMOJI_CLASS_EXPLICIT_RANGES`) that all three patches are
generated from.

```kotlin
    "[#*0-9" +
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
    "]{1,80}"
```

**Site 2 — iOS**, inside `private struct ZonesRegex`, then one more element in
the `private let regexes` array below it:

```swift
static let emojiBase =
    <the class above>

static let emojiverse = try! NSRegularExpression(
    pattern: "^" + emojiBase + "\\.emojiverse\\.ton$",
    options: [.caseInsensitive])
```

**Site 3 — Android UI**, one more `DnsZone(...)` in the same list. The trailing
`"$"` is a literal end-anchor, not a Kotlin template (a `$` interpolates only
before an identifier or `{`):

```kotlin
private const val EMOJI_BASE =
    <the class above>

DnsZone(
    suffixes = listOf("emojiverse.ton"),
    baseFormat = Regex("^" + EMOJI_BASE + "$", RegexOption.IGNORE_CASE),
    // the remaining fields only mirror the TS row; nothing on this path
    // resolves, so copy them from the grm row above or omit them
)
```

**Site 4 — Android chain-level**, one more `Regex` in the `listOf` inside
`isValidDNS`:

```kotlin
Regex("^" + EMOJI_BASE + "\\.emojiverse\\.ton$", RegexOption.IGNORE_CASE),
```

All three, with their full comments and the class already inlined, are in
`integration/tonapi/zoneDescriptor.ts` (`IOS_SWIFT_PATCH`,
`ANDROID_DNSHELPERS_PATCH`, `ANDROID_TONCONFIG_PATCH`). Print them ready to
paste:

```sh
npx tsx -e "import * as z from './integration/tonapi/zoneDescriptor'; \
  console.log(z.IOS_SWIFT_PATCH, '\n\n', z.ANDROID_DNSHELPERS_PATCH, '\n\n', z.ANDROID_TONCONFIG_PATCH)"
```

#### Three things about the flags, so they are not raised as questions

- **`isUnofficial: true` is free.** `IS_FEATURE_LIMITED = IS_TON_BRAND =
  IS_CORE_WALLET && !IS_GRAM_WALLET`, so the filter is on only in the legacy TON
  Wallet flavour. Gram Wallet forces it off and gets the full table (their
  `src/config.matrix.test.ts` asserts it); the ordinary App Store build is not
  `IS_CORE_WALLET`; neither native build reads the field. Corroboration:
  `IS_STAKING_DISABLED = IS_FEATURE_LIMITED`, and Gram's App Store tagline is
  "Buy, send, **stake** Gram".
- **The entry auto-verifies the collection.** `VERIFIED_TON_COLLECTIONS`
  (`src/api/chains/ton/util/metadata.ts:72-76`) is
  `[...MW_CARDS, NOTCOIN, ...TON_DNS_ZONES.map(({ resolver }) => resolver)]`, so
  setting `resolver` to our collection adds it to the verified set as a side
  effect. Names survive "hide unverified NFTs" in both wallets with **no
  allowlisting anywhere**.
- **`isRenewable` is inert until their server carries us.** Expiry and
  linked-address data come from `api.mywallet.io/dns/getDomains`
  (`src/api/chains/ton/domains.ts:111`), not from the chain. Ask Anyway Labs
  separately, in writing, so it cannot hold up the mergeable half.

**Nothing in that row is a getter call**, so there is no method we could add to
our contracts to shrink their diff — do not offer one. And do not ask them to
widen the `.ton` regex: a separate row is the smaller change and the one with
precedent (`.vip`, `.grm`).

### 2.4 · tonapi / opentonapi — the highest-leverage line in the ecosystem

Resolution already works. What is missing is the **reverse** direction and the
short spellings.

```go
// pkg/references/dns.go — DomainSuffixes, an exact clone of commit eee98909 ("add vipx.ton")
	ton.MustParseAccountID("0:561b…e6a"): ".vipx.ton",
+	ton.MustParseAccountID("0:a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a"): ".emojiverse.ton",
```

That one line populates `NftItem.dns` and `/v2/accounts/{id}/dns/backresolve` —
the two places a wallet looks to render "this address is 🚀🌙.emojiverse.ton"
instead of `EQC…`.

`DomainSuffixes` is `map[tongo.AccountID]string`: **one collection maps to one
display suffix**, so `.emj` and `.emoji` are *not* both representable there and
no framing of the ask changes that. Register the canonical form — it is what is
stored, hashed and indexed, and it is the only spelling unmodified tonapi can
resolve, so a name handed back by `backresolve` can be fed straight into
`/v2/dns/{name}/resolve` without a 404. The aliases belong in the *other* table:
`ZoneAliases`, a `map[string]string`, in
`patches/opentonapi-zone-alias.patch`, which takes both as ordinary entries.

Get the raw form with `Address.parse(EMOJI_COLLECTION_ADDRESS).toRawString()`,
or call `renderOpentonapiDomainSuffixLine(raw)`, which checks the shape — a
friendly address pasted into that slot compiles in Go and panics at init.

### 2.5 · tonkeeper-web — one const (display only)

```diff
+export const EmojiNameServiceCollectionAddress = Address.parse('EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji');
+
 export const KnownNFTDnsCollections = [
     TonDnsRootCollectionAddress, TelegramNumbersCollectionAddress,
-    TelegramUsernamesCollectionAddress, GetGemsDnsCollectionAddress
+    TelegramUsernamesCollectionAddress, GetGemsDnsCollectionAddress,
+    EmojiNameServiceCollectionAddress
 ];
```

Exactly the shape of commit `18e59096` (added `GetGemsDnsCollectionAddress`).
This enables the Domains **tab**; Link/Renew are gated separately on tonapi's
`dns` field, which is §2.4. Every PR auto-deploys a Cloudflare Pages preview, so
the reviewer *sees* emoji names without building anything.

### 2.6 · Indexers, block explorers and chain scanners

Everything an indexer needs is in `integration/zone.json` under `nft`:
`index = sha256(canonical label, UTF-8)` — the same value the registrar calls
`nameHash` and the item's own index; TEP-64 offchain content (`commonContent` +
the percent-encoded label); TEP-66 `royalty_params`; and the get-method
inventory, including the four `.ton`-DNS-item methods we deliberately do **not**
serve.

> **CORRECTION (R30).** This section used to say *"a recogniser that gates on
> `dnsresolve` + `get_domain` — which is what toncenter's `DetectInterface` does
> — sees us."* **Both halves are wrong.** There is no `DetectInterface` symbol
> anywhere in `ton-index-worker`; the class is `InterfacesDetector` and the NFT
> detector is `NftItemDetectorR`. And it does not gate on `dnsresolve` +
> `get_domain` — it gates on **`get_nft_data` alone**
> (`tondb-scanner/src/smc-interfaces/Tokens.cpp:190`). `get_domain` and
> `dnsresolve` are reached only *after* an address-equality test against two
> hardcoded roots. The corrected picture is the table below.

Every row was established by cloning the project and reading its source, then
replaying its parser against the compiled contracts. Regression suite:
`audit/round30/scanners/`.

| what | toncenter (`ton-index-worker` @ `eb9fbfa3`) | tonapi (`opentonapi` @ `2c93e12f`) |
|---|---|---|
| how an NFT item is recognised | `get_nft_data` returns exactly `{int,int,slice,slice,cell}` — `Tokens.cpp:190` | same five slots, `tongo abi/get_methods.go:4802` |
| then | `collection.get_nft_address_by_index(index)` **must equal** the item address, or the item is **dropped** — `Tokens.cpp:303` | — |
| index width | full 256 bits (`index numeric`, wire `Index string`) | **truncated to `int64`** — `nft_converters.go:24` |
| content | `{"uri": …}` from `get_nft_content` → `parse_token_data` | TEP-64 metadata fetched from that URI |
| **DNS records** | **never indexed for us** — `Tokens.cpp:329` gates on `collection == .ton root \|\| .t.me root` | needs one `DomainSuffixes` line, `pkg/references/dns.go:10` |
| name shown | whatever `metadata.name` says | whatever `metadata.name` says |

Two consequences worth stating plainly, because neither is fixable on chain:

1. **toncenter will never write a `dns_entries` row for an emoji name.** The gate
   at `Tokens.cpp:328-331` is an address comparison against two `const auto`
   constants (`:259-261`), not a capability probe. So
   `/api/v3/dns_records?domain=…` returns `[]`, and the toncenter address book's
   `domain` field stays `null` for a wallet that owns a name
   (`ton-index-go/index/crud/crud.go:297`). **The NFT itself indexes perfectly**
   — this is only the DNS side-table. If you are building on toncenter, resolve
   through `dnsresolve` on the collection (one `runGetMethod`) rather than
   through `/api/v3/dns_records`.
2. **`metadata.name` must be the FQDN.** Nothing appends the zone for us:
   tonapi rewrites the name to the domain only for the `.ton` root
   (`nft_converters.go:74-77`) and toncenter appends `".ton"` only inside the
   same gate (`Tokens.cpp:445`). Our metadata route ships
   `🚀🌙.emojiverse.ton`, not `🚀🌙`.

`dton.io` is closed source; its documented detector is the code-level predicate
`account_state_state_init_code_method_name "get_nft_data"`, which our compiled
method dictionary satisfies. `tonscan`'s public repo is a mirror and its data
plane is closed — see `zone.json` → `scanners.tonscan` for the two rendering
quirks in its front end.

---

## 3 · The one address to publish: **the collection**

Every third-party TON DNS zone that any client recognises — `.ton`, `.t.me`,
`.vipx.ton`, `.grm`, GetGems Domains — is **one contract that is both the TEP-62
collection and the TEP-81 `dnsresolve` responder**. Five out of five, no
deployed counter-example. MyTonWallet's own `.ton` row lists `EQC3dNlesg…`
(`src/config.ts:1012`), which is the `.ton` **collection** — so "publish the
collection" is their existing convention, not a special request.

So we publish the **collection**, and it answers `dnsresolve` as a **router**:
it consumes the label and returns `dns_next_resolver` → that name's own NFT
item, which holds the records. Exactly what `.ton`'s collection does
(`dns-contract/func/nft-collection.fc:119`).

| where | address to give them |
|---|---|
| wallet zone table | **collection** |
| root DNS setting (tonweb-style clients) | **collection** |
| `.ton` parent `dns_next_resolver` | **collection** |
| NFT collection / marketplace listing | **collection** |

> **The one fatal miswiring.** Pointing a `.ton` parent at the standalone
> *resolver* contract instead of the collection makes it answer
> `resolved_bits = 0` for every name — **the whole zone goes dark, silently**,
> with no on-chain symptom on our side. Pinned by `tests/R9ZoneWalk.spec.ts` and
> `tests/MainnetDnsChain.spec.ts`; `verifyZone.ts --live` checks it (W-1).

---

## 4 · The wire bytes, and one command to check your own walk

**Two shapes reach our collection, and which one you see depends on who asked.**
Both are served; a partner debugging a walk needs to know which they are looking
at.

| shape | who sends it | bytes for label `🚀🌙` | `resolved_bits` |
|---|---|---|---|
| **zone table** — `\0` + label + `\0` (**leading NUL**) | a client with our zone row: MyTonWallet, tonapi, Tonkeeper | `00 f09f9a80 f09f8c99 00` — 10 B / 80 bits | 72, leaving `\0` |
| **`.ton` walk** — label + `\0` (**bare**) | the `emojiverse.ton` item delegating to us, i.e. every generic root walk | `f09f9a80 f09f8c99 00` — 9 B / 72 bits | 64, leaving `\0` |
| *(third shape)* `\0emoji\0` / `\0emj\0` + label + `\0` | tonweb/OpenMask with `rootDnsAddress` = our collection | 16 B / 128 bits | 120, leaving `\0` |

In every shape the answer is `0xba93 dns_next_resolver` → the name's item, and
the item answers `0x9fd3 dns_smc_address` for the wallet category.

### The self-check

```sh
npx tsx integration/verifyZone.ts 🚀🌙.emojiverse.ton          # offline: every hop, byte by byte
npx tsx integration/verifyZone.ts 🚀🌙.emojiverse.ton --live   # + 3 fetches against tonapi
```

Offline it needs no network, no API key and no address library, and it works
**before** the zone is deployed — it prints each hop, the exact bytes that hop
is handed, the byte/bit counts, the tag it must answer with and the
`resolved_bits` it must report. Every failure we have seen in this walk is a
byte-boundary failure (a leading `\0` consumed twice, a label measured in UTF-16
units, a `resolved_bits` that over-reports and makes tongo slice out of range),
and none of them are visible without the counts.

`--live` adds three plain `fetch` calls:

| check | request | what it proves |
|---|---|---|
| **W-1** parent delegation | `/v2/dns/emojiverse.ton/resolve` | the one wiring only we can get wrong — `dns_next_resolver` → our **collection** |
| **W-2** full walk | `/v2/dns/<name>.emojiverse.ton/resolve` | tongo's generic TEP-81 walk, on unmodified tonapi |
| **W-3** target is active | `/v2/accounts/<resolved>` | that the address is a real account and not an **uninit** one (see §5) |

It also gates `integration/zone.json` against the TypeScript descriptor, field
by field, so the machine-readable copy cannot drift from the code.

Curl equivalents, if you would rather not run our code:

```sh
curl -s https://tonapi.io/v2/dns/emojiverse.ton/resolve | jq .next_resolver
curl -s https://tonapi.io/v2/dns/🚀🌙.emojiverse.ton/resolve | jq .wallet.address
curl -s https://tonapi.io/v2/accounts/<that-address> | jq .status      # must be "active"
```

---

## 5 · Four rules a client must follow

### 5.1 · Branch on the tag. A resolved address is **not** proof the name exists

The collection is a **router**: for any well-formed, non-empty label it derives
`item(sha256(label))` and answers `dns_next_resolver` — whether or not the name
was ever registered, because the item address is a pure function of the label
and a stateless router cannot consult a registry. This is standard behaviour and
exactly what `.ton`'s collection does.

The consequence is concrete: **an unregistered name resolves to a well-formed
address of an account that does not exist.** `🐉🐉🐉🐉🐉🐉🐉.emoji`, never
registered, still yields a valid-looking `EQ…`. That account is **uninit** — no
code, no data, no owner — and TON accepts transfers to uninit accounts. Funds
sent there are unrecoverable by anyone, including us.

- **`0xba93` (`dns_next_resolver`) means keep walking.** It is a delegation, not
  a destination. Only `0x9fd3` (`dns_smc_address`) is a wallet you may pay. A
  client that renders the `0xba93` payload as the recipient has turned a
  delegation into a payment address.
- **Read the final answer from the name's own item**, which returns
  `dns_smc_address` for `sha256("wallet")` =
  `e8d44050873dba865aa7c170ab4cce64d90839a34dcfd6cf71d14e0205443b1b`, and
  `(0, null)` for a name that is unregistered or lapsed past grace.
- **Treat an uninit target as not-found.** `/v2/dns/{name}/resolve` already does
  this for you; if you walk TEP-81 yourself, the check is yours to make.

### 5.2 · Canonicalise the label before you hash it (VS-16)

`dnsresolve` hashes the query bytes **verbatim** — there is no variation-selector
folding in the collection or the item, and there will not be: the lookup key is
frozen by `LockNormalizationPolicy()`. The canonical form of a name **carries
U+FE0F on text-presentation bases** (`❤️` = `2764 FE0F`), which is what a phone
keyboard emits — so ordinary typing is fine and **paste is where it breaks**, in
both directions.

The fold is six lines with no table and no dependency, because both properties
are built into every modern regex engine:

```ts
// canonicalLabel() in integration/emojiZone.ts — strip every VS-16, then
// re-insert it after each code point that is Emoji but not Emoji_Presentation.
for (const ch of typed.replace(/\u{FE0F}/gu, '')) {
    out += ch;
    if (/\p{Emoji}/u.test(ch) && !/\p{Emoji_Presentation}/u.test(ch)) out += '\u{FE0F}';
}
```

Measured over the frozen table: **357 of the 1,855** single-emoji canonical
names carry VS-16, and both kit parsers recover the canonical form from the
VS-16-stripped typed spelling for **all 357** (`audit/round27/resolve/E`). A
client that hashes typed bytes without folding misses every one of them whenever
the user's source stripped the selector — and, because the router answers for
any label, the miss is a well-formed address rather than an honest "not found".

MyTonWallet does **no** Unicode normalisation in its input path
(`AddressInput.tsx:333` is `.trim()` + `.toLowerCase()`), so a row-only
integration inherits this. It is worth six lines in a follow-up; it is not worth
holding up the row.

### 5.3 · Wrap the record parse. Records are opaque blobs by design

`SetRecord` enforces a lot — owner-only, within grace, ≤ 8 categories, root cell
≤ 1023 bits / 4 refs, whole tree ≤ 4 cells / 4092 bits, category 0 refused
(`417`), `dns_next_resolver` on a name refused (`422`), and a **16-bit floor**
(`480 ERR_RECORD_TOO_SMALL`) so a value too short to carry a TEP-81 constructor
tag can never be stored. What it deliberately does **not** do is sniff the
`0xba93`/`0x9fd3` tag under other categories: records are opaque by design, and
a tag check would be incomplete anyway (nest it one cell down and it disappears).

So a holder can store a wallet-category record whose first 16 bits are not
`0x9fd3`. **They can only do it to their own name**, but the failure mode
reaches you: MyTonWallet's `parseSmartContractAddressRecord` *throws* on a bad
tag, and `resolveAddressByDomain` only swallows errors whose message contains
`exit_code`. Treat a record that does not parse as **not-found**, not as an
exception to propagate.

### 5.4 · Fold ASCII only, and strip URL dressing

**The suffix comparison is case-insensitive; the label is never case-folded.**
TEP-81 says apps lowercase domains before lookup, iOS auto-capitalises text
fields, and address bars and QR payloads upper-case hostnames — so `🚀🌙.EMJ`,
`🚀🌙.Emoji` and `🚀🌙.EMOJIVERSE.TON` are ordinary user input and all three
resolve. Fold **ASCII only**: `toLowerCase()` over the whole string rewrites
characters the namespace can carry (`℡` U+2121 → `tel`, `Ⅷ` U+2167 → `ⅷ`) and
is not length-preserving (`İ` U+0130 folds to two code points), which changes
the hash and desynchronises the index you slice the label at.

**A trailing dot, one bare trailing `/` and a pasted `scheme://` come off before
the suffix match.** A trailing dot is the root-anchored FQDN spelling (RFC 1034
§ 3.1), and `https://host/` and `https://host` are the same URL (RFC 3986
§ 6.2.3) — both are what an address bar, a QR scan and a Telegram link preview
hand a user who pastes. One `scheme://`, then one `/`, then one `.`; a path, a
query, a fragment, a second dot, a second slash and a *leading* slash stay
refused. `matchEmojiZone` (`emojiZone.ts`) and `parseEmojiName`
(`tonapi/emojiNames.ts`) do this identically and are pinned against each other.

**Three suffixes, and `emoji.ton` is not one of them.** `emj`, `emoji`,
`emojiverse.ton` — one list, published identically in `emojiZone.ts`, `zone.json`,
`tonapi/emojiNames.ts` and `tonapi/zoneDescriptor.ts`, pinned equal by
`audit/round18/tonapi/B_offchain_module.spec.ts` (O8). `emoji.ton` is a
**planned** parent a third party owns today; matching it would mean stripping
the suffix and asking *our* collection for a name whose `.ton` walk belongs to
somebody else. When it is acquired it becomes a fourth entry in those lists and
every already-registered name works under it the same day, by sending one
`change_dns_record`.

---

## 6 · Limits worth knowing before you wire anything

**110 bytes, and the binding constraint is not what it looks like.** Our
`MAX_NAME_BYTES` is 110; with `.emojiverse.ton` the longest FQDN is 125 bytes,
comfortably under tonapi's 127-byte rule (`if len(params.DomainName) > 127` —
Go's `len` counts bytes, and emoji are 3–4 each). But the real ceiling is the
**TEP-81 root query**, `"\0" + "ton\0" + "emojiverse\0" + label + "\0"`:
`17 + 110 = 127` exactly, zero margin, on the walk every generic client
performs. A 111-byte name would be registrable, mintable and permanently
unresolvable — tonweb throws while *building* the cell, before anything is sent.
`tests/IntegrationDescriptor.spec.ts` asserts it for every parent.

**tonapi's 48/52-byte rule applies to each spelling independently**, because its
guards run on the string the caller sent and the alias rewrite is placed after
them. The three forms therefore hit the trap at different label lengths (44/48
bytes for `.emj`; 42/46 for `.emoji`; 33/37 for the canonical form).
`assertTonapiSafe()` in `integration/tonapi/emojiNames.ts` gates all three and
refuses locally with a typed reason, so a user never sees a bare 400 — and never
sees a name work under one spelling and fail under another.

### The name-policy oracle is the frozen normalizer, **not** `checkName`

This section used to say *"don't reimplement our name policy — ask the chain"*
and point at the `checkName` get-method. **That advice was wrong, for two
independently measured reasons, and it could cost your user money.** Corrected
below; the call you actually want is at the end.

**Reason 1 — `checkName` is unanswerable through a liteserver for a large part of
the namespace.** Three different **compile-time** gas ceilings meet a get-method
on TON, and `checkName` sits between two of them:

| caller | gas | source |
|---|---|---|
| `liteServer.runSmcMethod` | **300 000** | ton `validator/impl/liteserver.hpp:81`, `client_method_gas_limit = 300000` — an `enum`, not a config knob |
| tonlib `smc.runGetMethod` (toncenter v2 `/runGetMethod`, pytonlib, `@ton/ton` over toncenter) | 1 000 000 | ton `crypto/smc-envelope/SmartContract.cpp:450` |
| toncenter `ton-index-worker` | 1 000 000 | same default |

Measured on the shipped build (`429B0BC5A0DABB93`):

```
7 × 🚀             28 bytes, 7 units    121 405 gas   ok everywhere
3 × 👩‍❤️‍💋‍👨    81 bytes, 3 units    342 547 gas   exit -14 on a liteserver
4 × 👨‍👩‍👧‍👦   100 bytes, 4 units    414 378 gas   exit -14 on a liteserver
4 × 👩‍❤️‍💋‍👨   108 bytes, 4 units    454 913 gas   exit -14 on a liteserver
```

The cost tracks **bytes**, and one legal ZWJ cluster is 25–28 bytes, so *three*
units are already over. This is not an edge: across a ladder of 1,744 legal
ZWJ-heavy names, **546 are over the 300 000 ceiling** on the shipped build
(`audit/round31/verify/_out_C2_gas.json`). tonapi/tongo, tonweb-with-liteserver,
MyTonWallet and Tonkeeper all talk to a liteserver, so for those names the oracle
simply does not exist — `exit -14`, which is indistinguishable from a broken node.

**No other get-method in the four contracts comes near the ceiling**: the worst
zero-argument getter is under 2 000 gas and `emojiUnitsOf` at 108 bytes is
130 336. Measured for all 52 in
`audit/round30/scanners/S2_get_method_surface.spec.ts`.

**Reason 2 — and this is the one that costs money — `checkName` is a codepoint-class
over-approximation, not the name policy.** It is a chain-side *floor*: it proves
"these bytes are in the namespace and this is the tier". It deliberately does not
implement sequence legality, and it accepts strings the off-chain normalizer
refuses:

- **693 of the 2,077 codepoints its floor accepts are not in the frozen emoji
  table at all** (swept against `wrappers/emoji-table.json`; the contract's own
  comment says 680 by a slightly different accounting).
- **4 918 chain-acceptable byte-spellings for 2 055 real names** — so **2 863
  invisible variants**, mostly VS-16 placements, plus 518 flag spellings where the
  chain's tier and the normalizer's disagree
  (`audit/round31/adversarial-registrar/_out_S5b.json`).

An honest signer refuses every one of those 2 863. So a user who trusts
`checkName`, is told a name is registrable, and pays a `Commit` deposit **can
never construct the Reveal** — the signer will not attest those bytes, and the
commit fee is spent. That is the exact harm the oracle was supposed to prevent,
and it is why closing it in immutable code was rejected in favour of fixing the
advice here (see the R30-1 rationale in `emoji_registrar_v4.tolk`).

**So: the frozen normalizer is the name-policy oracle.** It is the same ruleset
`policyHash()` commits to on chain, the same one the signer applies, and it runs
locally in microseconds with no gas ceiling and no RPC:

```ts
import { normalizeEmojiName } from './normalization';   // vendored copy, byte-identical

const n = normalizeEmojiName(whatTheUserTyped);
if (!n.ok) return reject(n.reason, n.suggestion);       // typed reason, not a number
// n.canonical is the ONLY string to hash, display, or send onward.
// n.emojiCount is the tier.
```

Copy `wrappers/normalization.ts` **and** `wrappers/emoji-table.json` together —
`policyHash()` fingerprints the table, so a mismatched pair silently normalises
under a ruleset the chain did not publish. Check them against the chain once at
startup: `normalizationPolicy()` returns `(hash, locked)` and must equal your
build's `policyHash()`.

**Keep `checkName` for exactly one thing:** confirming that the chain agrees a
name is in the namespace, on names short enough to answer. Call it **after** the
normalizer has accepted, on the canonical form, and only if your RPC gives you
1 M gas (toncenter v2 `/runGetMethod`, not a liteserver):

```
runGetMethod(<registrar>, "checkName", [<canonical name cell>, <emojiCount>])
```

Exit 0 = the floor accepts; otherwise you get the exact code a registration would
throw (412 no emoji, 435 over the 7-emoji cap, 440 skin tone, 450 blocked
look-alike, 451 over 110 bytes, 456 count ≠ bytes, 457 bad UTF-8, 460 URI suffix
over the cell budget, 462 code point outside the namespace or in an illegal
position — including a joiner followed by a continuer, 463 keycap base without
U+20E3, **471 a variation selector opening the name or stacked on another**).
Same table in code: `CHECK_NAME_ERRORS` (`emojiZone.ts`) and `checkName.errors`
(`zone.json`). Treat an exit **0** as "not obviously wrong", never as "the signer
will sign this".

---

## 7 · What the resolver guarantees

Each row is a test in this repo.

| guarantee | why you care | test |
|---|---|---|
| `dnsresolve` accepts the query with **or without** a leading `\0` | works under a native zone root and under a `.ton` domain item, which hand down different bytes | `R7RootAgnostic`, `MainnetDnsChain` |
| Byte-aligned queries only; throws 70 otherwise, exactly like the reference root | your existing error handling already covers it | `MainnetDnsChain` |
| `resolved_bits` is 0, 8, or exactly the query length — never more | `resultLen > len` cannot fire in your client; tongo slices `dom[bits/8:]` with no bound check | `dnsparse` fuzz, 600 cases |
| A query that continues in a **ref cell** returns `(0, null)` | a deeper name can never be answered with its parent's records | `R23-2` |
| A lapsed name returns `(0, null)`, not a stale address | you never route a payment to a former holder | `LapsedLifecycle`, `DnsResolution` |
| The resolver stores nothing about any parent | adding a parent needs no migration and no re-registration | `R7RootAgnostic` |
| Sub-labels are refused rather than mis-resolved | `pay.🚀🌙.emoji` fails closed | `R7RootAgnostic` |

---

## 8 · Two behaviours that surprise users. Neither is a bug; both need copy

They are here rather than in a changelog because **you** are the surface that
has to say them, and nothing on chain will say them for you.

### 8.1 · A name held in escrow across `expiresAt + GRACE` is FORFEITED

If a listing outlives the term, the name lapses **with the marketplace's escrow
contract holding it**, and both exits close in the same second: releasing the
NFT gets `410 ERR_EXPIRED` at the item, and `RenewName` gets
`408 ERR_NAME_EXPIRED` at the registrar (refunded). There is no recovery — not
for the seller, not for the marketplace, not for an admin — and once released a
stranger may re-register the name out from under the still-open listing. The
exposure is exactly `listing_duration > remaining_term_at_listing + 90 days`; no
attacker and no bug required.

**And no wallet will warn the seller, because the registry names the escrow as
the owner.** Every expiry reminder in the ecosystem is keyed on the owner of
record, so the one party who loses is the one party none of them will reach.

The mitigation is free: **renewal is permissionless.** Anyone may renew anyone's
name — the seller, the marketplace, the escrow contract itself, a bot, a
stranger. It needs no owner signature, never moves ownership, never pays a
referral, and works through the whole 90-day grace. So: carry the expiry in the
listing (`get_name_data()` returns it alongside owner and tier in one call);
warn or refuse when `listing_expiry > expiresAt + 90d`, before the seller signs;
and renew from the escrow with a bot if you want listings safe by construction.

### 8.2 · Cancelling a listing wipes the seller's records

List → cancel is **two genuine owner changes**, not one round trip the chain
unwinds. The item clears its record dict on arrival at a new owner, so it fires
on the way out to escrow and again on the way back. Nothing sold, and the name
has stopped resolving to the seller's wallet.

This is deliberate — the wipe is what guarantees a name can never resolve to its
previous holder, enforced *in the transaction that moves ownership* rather than
three messages later. So it is a copy problem. On the cancel button and again on
the confirmation:

> *Delisting returns the NFT but clears its DNS records. Re-set your wallet
> record afterwards or the name will not resolve.*

Then offer the re-set as a one-tap follow-up (`SetRecord`, category
`sha256("wallet")`).

---

## 9 · Open items, stated as they are

Nothing here blocks resolution. They are listed so you find them from us rather
than after release.

1. **VS-16 folding is the CLIENT's job, permanently.** This section used to say
   it was "being fixed on chain, so no client needs to know". That was wrong:
   there is no variation-selector handling anywhere in the collection or the
   item, `dnsresolve` hashes the query bytes verbatim, and the key is frozen by
   `LockNormalizationPolicy()`. The kit ships the fold in two places
   (`canonicalLabel` in `emojiZone.ts`, `foldVs16`/`parseEmojiName` in
   `tonapi/emojiNames.ts`) precisely because it cannot live on chain. See §5.2.
2. **Record tags are not validated on write, and will not be.** This section
   used to say a tag check was "being fixed on write". It is not: the item
   explicitly declines to sniff the `0xba93` tag under other categories
   (`contracts/emoji_nft_item.tolk`, `applyRecordWrite`) because records are
   opaque blobs by design and a nested tag defeats the check. What did ship is a
   16-bit floor (`480`), so a value too short to hold a tag is refused. Client
   rule in §5.3: parse defensively, treat a parse failure as not-found.
3. **DNS-item get methods — the pair that matters is present.** `dnsresolve` and
   `get_domain` are both on the item, which is what toncenter's
   `DetectInterface` calls. Still absent, measured by calling them on a live
   item (exit 11): `get_last_fill_up_time`, `get_editor`, `get_auction_info`,
   `get_revoked_time`. All four are `.ton`-DNS-item methods with no analogue
   here — our term lives in the registrar rather than a per-item fill-up
   balance, there is no editor role, auctions are the registrar's, and nothing
   is revocable. A recogniser gating on the full `.vipx.ton` signature will miss
   us; one gating on `dnsresolve` + `get_domain` will not.
4. **`isRenewable` is inert in MyTonWallet until Anyway Labs add us
   server-side.** Not fixable by PR — §2.3.
5. **The short spellings are a second PR everywhere.** `.emj` and `.emoji`
   resolve against our collection today, but they are not in any upstream table
   yet, and `.emj` loses 72% of single-emoji names at Tonkeeper's length gate.
   The canonical FQDN is the one to publish.

### Linking (`isLinkable: true`)

MyTonWallet's "link this domain to my wallet" sends op `0x4eb1f0f9` to the NFT
**item**. Records live on the item (R12), and `0x4eb1f0f9` is an alias onto the
same write path as our native `SetRecord` — one function, so the guards, the
353/352-bit body checks and the rent charge cannot diverge. R20-5 moved the
record rent to the mint so the write lands inside MyTonWallet's hardcoded
`TON_GAS.changeDns` of 0.015. One shape stays refused deliberately: `key == 0`
with no ref, which is Tonkeeper's RENEW button — it answers
`477 ERR_RENEW_AT_REGISTRAR` rather than pretending.

---

## 10 · Launch day: where the address lives

The collection address is **one address at more than a dozen sites**, in two
spellings. `LAUNCH_DAY_ADDRESS_SITES` in
`integration/tonapi/zoneDescriptor.ts` enumerates every one with a `kind` saying
whether a human has to type anything. The two that matter most are hand-edited
code literals, each with its own offline preflight gate:

| gate | file | symbol | spelling |
|---|---|---|---|
| **K-1** | `integration/tonapi/zoneDescriptor.ts` | `EMOJI_COLLECTION_ADDRESS` | `EQ…` |
| **K-2** | `integration/emojiZone.ts` | `PLACEHOLDER` | `EQ…` |

They are two constants rather than one because `emojiZone.ts` has **zero
imports** by design — it is the single-file drop-in — so it cannot read K-1.
Substituting one and not the other compiles, type-checks and passes CI, and the
file we hand a partner still says `REPLACE_WITH_MAINNET_COLLECTION`.

```sh
npx tsx integration/verifyZone.ts          # K-1, K-2, equality, every derived field, zone.json
grep -rnE 'EQ_{6,}|EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji|a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a|a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a|emojiverse\.example' \
     integration/ --exclude=zoneDescriptor.ts
```

`zoneDescriptor.ts` is excluded from the grep because `LAUNCH_DAY_ADDRESS_SITES`
*names* these tokens on purpose; its own literal is what K-1 gates. **Done is:
nothing left but the lines that describe the procedure.** Every match that is a
`resolver:`, a `MustParseAccountID(`, an `Address.parse(`, an
`export const PLACEHOLDER` or a `From:` is still to do. `emojiverse.xyz` is
an RFC 2606 reserved name used as a deliberate placeholder host — it is not a
domain we control, and it has to be replaced everywhere it appears in metadata.
