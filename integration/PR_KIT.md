# PR kit — the exact change each integrator has to make

Every code block here was read from the live repository on the date given, not
from memory. **Re-read before submitting**: these files move, and a PR that
patches a stale shape reads as careless and costs the credibility the rest of
the ask depends on.

> ### ✅ ADDRESSES ARE LIVE — substituted 2026-08-19
>
> Every diff below carries the deployed mainnet collection, in both forms:
> `EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji` (friendly, what TypeScript
> integrators paste) and `0:a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a`
> (the `0:<64 hex>` form `tongo.AccountID` parses, what the Go reviewer pastes).
> They are the same account — verify with `npx tsx integration/verifyZone.ts`.
>
> This block used to say the opposite: it named two placeholder tokens and warned
> that nothing here could be sent to anyone. The raw one survived a fully green
> STRICT launch gate, because preflight K-3 reads only the friendly key in
> `zone.json`. Preflight **K-4** now reads the raw one too.

---

## 0 · The framing that makes every one of these merge

**The zone already resolves.** `<name>.emojiverse.ton` is an ordinary `.ton`
subdomain and the walk is the standard TEP-81 one, so tonapi, tonweb, tongo,
Tonkeeper (all four platforms) and Telegram Wallet resolve it today with no
change. Mainnet-verified 2026-08-12: `🧪🧪.emojiverse.ton` delivered funds from
Telegram Wallet, Tonkeeper web and Tonkeeper mobile.

So none of the PRs below is *"please support our zone"*. Each is a small,
specific enhancement to something that already works:

| repo | the ask | what it buys | what happens without it |
|---|---|---|---|
| **ton-assets** | one YAML file | `trust: whitelist` in tonapi | names render de-emphasised in Tonkeeper |
| **opentonapi** | one map line | back-resolution, `NftItem.dns` | forward resolution still works |
| **tonkeeper-web** | one const | the Domains tab | resolution and sending still work |
| **MyTonWallet / Gram** | one zone row + 3 native regexes | **emoji labels** past the pre-filter | emoji labels are rejected in the text field |
| **OpenMask** | one `endsWith` | `.emj` / `.emoji` short forms | `.emojiverse.ton` still resolves |

Say that in the first paragraph of every PR body. A reviewer who believes
nothing works yet reads a big ask; a reviewer who can resolve the name in their
own build before merging reads a small one.

**The one thing to get right in every conversation: publish the COLLECTION
address.** Not the standalone resolver. The collection answers `dnsresolve` as a
router and delegates to each name's own NFT item — the same split `.ton` uses,
and MyTonWallet's own `.ton` row lists `EQC3dNlesg…`, which is the `.ton`
**collection** (`src/config.ts:1012`).

| where | address |
|---|---|
| wallet zone table | **collection** |
| root DNS setting (tonweb-style clients) | **collection** |
| `.ton` parent `dns_next_resolver` | **collection** |
| NFT collection / marketplace listing | **collection** |

> Pointing a `.ton` parent at the standalone resolver makes it answer
> `resolved_bits = 0` for every name — the whole zone goes dark, silently.
> Pinned by `tests/R9ZoneWalk.spec.ts` and `tests/MainnetDnsChain.spec.ts`, and
> checked live by `npx tsx integration/verifyZone.ts <name> --live` (W-1).

---

## 1 · ton-assets — a YAML file · **do this one first**

`collections/Emojiverse.yaml`, copying the shape of `collections/TG.yaml`.

Lowest risk in the kit and it feeds everything else: opentonapi fetches the
generated output at runtime (`pkg/config/config.go`), and being in this file is
what moves an NFT from `trust: "graylist"` to `trust: "whitelist"`. Their rules:
commit only the YAML, never the generated `.json`; the image must be a **direct
link to an image file**, not a webpage, and not via `ton.api`. Their own note:
*"the verification process doesn't require payment."*

The field values are in `TON_ASSETS_ENTRY` (`integration/tonapi/zoneDescriptor.ts`).
**Replace `https://emojiverse.xyz/collection.png`** — RFC 2606 reserved, not
a host we control.

A merged PR here is the credential you carry into §2.

---

## 2 · opentonapi — one map line · **the reverse-resolution prize**

`pkg/references/dns.go`. Verified verbatim 2026-07-31:

```go
var DomainSuffixes = map[tongo.AccountID]string{
	RootDotTon:   ".ton",
	RootTelegram: "", //telegram use full domain
	ton.MustParseAccountID("0:d9255340783403c635169d00aaaaaf2ab85fbb5d32c707b39a42157b7c347440"): ".dolboeb.t.me",
	ton.MustParseAccountID("0:561b81016cf0efe178fbc653f0cf177b852c87333c302c1e4eeab63ed0105e6a"): ".vipx.ton",
	//ton.MustParseAccountID("0:e1955aba7249f23e4fd2086654a176516d98b134e0df701302677c037c358b17"): "", //gg
}
```

The change:

```diff
 	ton.MustParseAccountID("0:561b…e6a"): ".vipx.ton",
+	ton.MustParseAccountID("0:a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a"): ".emojiverse.ton",
 	//ton.MustParseAccountID("0:e195…b17"): "", //gg
```

Frame it as an exact clone of commit `eee98909` (2025-05-24, *"add vipx.ton"*).
Get the raw form with `Address.parse(EMOJI_COLLECTION_ADDRESS).toRawString()`,
or call `renderOpentonapiDomainSuffixLine(raw)`, which rejects a friendly
address pasted into that slot — it would compile in Go and panic at init.

**Say which suffix and why, before they ask.** `DomainSuffixes` is
`map[tongo.AccountID]string` — one collection, one display suffix — so `.emoji`
and `.emj` are **not** both representable and no framing changes that. Register
the canonical `.emojiverse.ton`: it is what is stored and indexed, and it is the
only spelling unmodified tonapi can resolve, so a name returned by
`/v2/accounts/{id}/dns/backresolve` can be fed straight back into
`/v2/dns/{name}/resolve` without a 404. The aliases belong to the *other* table
— `ZoneAliases` in `patches/opentonapi-zone-alias.patch`, a `map[string]string`
that takes both as ordinary entries. Input and display are separate problems and
only the display one is constrained.

**Pre-empt the `//gg` line yourself** — they will think of it, and answering
first is worth more than being asked. Offered as a reading, open to correction:
GetGems subdomains hang off *arbitrary* parent `.ton` domains, so they have no
single fixed suffix and are structurally inexpressible in an
`AccountID → suffix` map. `.vipx.ton` has a fixed suffix and was added. **Ours
has a fixed suffix.** We fit the shape that got merged, not the shape that got
disabled.

Bring: the merged ton-assets PR, traction numbers, and the confusable policy.
Maintainer **Denis Subbotin** wrote all five commits this file has ever had;
GitHub issues are the only door.

**Tonkeeper is downstream of this and needs no PR of its own.**
`seeIfInvalidDns` (`packages/uikit/src/components/transfer/RecipientView.tsx:63-71`,
`tonkeeper/tonkeeper-web@4942adcd`) is `value.length < 8 || === 48 || === 52`
plus two address checks — a length gate with no character class on any platform.
Worth one line in the PR body: this map entry is what reaches Tonkeeper web,
desktop, Android and iOS, plus everything on `@ton-api/client`, with zero client
changes anywhere.

---

## 3 · tonkeeper-web — one const, one array entry (display only)

`packages/uikit/src/components/nft/NftView.tsx`:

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

Exactly the shape of commit `18e59096` (2024-06-20, `siandreev`, added
`GetGemsDnsCollectionAddress`). Their `CONTRIBUTING.md`: branch
`feature/<desc>`, Conventional Commits, PR to `main`.

**Every PR auto-deploys a Cloudflare Pages preview**, so the reviewer *sees*
emoji names in the DNS tab without building anything. Say that in the body.

Be honest that this enables the Domains **tab** only — Link/Renew are gated
separately on tonapi's `dns` field, which is §2.

---

## 4 · MyTonWallet **and Gram Wallet** — one zone, four sites · **the highest-value target**

**One PR, two wallets.** Gram Wallet — Telegram's official non-custodial wallet
— is built from this same tree behind a build flag:
`mobile/android/app/build.gradle:59-61` sets `applicationId "io.gramwallet.app"`
with `IS_GRAM_WALLET=1`. Same vendor (Anyway Labs FZCO / My Wallet Apps Ltd.),
same TonConnect bridge; `wallet.ton.org` is Gram Wallet Web.

Read at source **2026-08-19**, `mytonwallet-org/mytonwallet@9e506b18` (v26.8.8).

### 4.0 · Open with what already works in their build

Before the diff, one paragraph, and it is checkable in five minutes:

> `alice.emojiverse.ton` already resolves in an unmodified MyTonWallet: the
> `.ton` row's `/^([-\da-z]+\.){0,2}[-\da-z]{4,126}$/i` permits two dotted
> sub-labels, so an ASCII label under `emojiverse.ton` is walked today.
> `emojiverse.ton` itself resolves through the ordinary `.ton` root and returns
> our collection as `dns_next_resolver`, so the zone can be verified from
> `dns.ton.org` or tonviewer before a line of this PR is accepted. The only
> thing that fails is an **emoji** label, and it fails at
> `baseFormat.test(base)` — before any RPC, as *"Invalid receiver address
> format"* rather than *"domain not found"*.

Then the reassurance that bounds the change: **there is no global ASCII gate**.
Every validator in the app is a thin wrapper over `getDnsDomainZone`
(`src/util/dns.ts:24-49`), whose only filter is `if (!baseFormat.test(base))
continue;`. Below it the stack is already emoji-clean — `encodeDomain`
(`src/api/chains/ton/util/dns.ts:184-196`) rejects only char codes ≤ 32 and
127–159, and `Buffer.from(rawDomain)` defaults to UTF-8, so base `🚀🌙` becomes
`00 f09f9a80 f09f8c99 00`, 10 bytes, correct on the wire. **A zone-table entry
is sufficient.**

### 4.1 · Site 1 of 4 — `src/config.ts:1049`

```diff
   { suffixes: ['grm'], … },
+  {
+    // Emoji DNS names. One zone; `.emojiverse.ton` is the canonical spelling
+    // and the one this row publishes — it is also `suffixes[0]`, which
+    // `util/tonCore.ts` uses to build the NFT's display name.
+    suffixes: ['emojiverse.ton'],
+    // Emoji names: pictographics, VS-16, ZWJ sequences, keycaps (incl. the
+    // ASCII bases # * 0-9), regional-indicator flags and TAG subdivision flags.
+    // Permissive pre-filter; the contract enforces 110 bytes / 7 emoji.
+    baseFormat: /^[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}#*0-9]{1,80}$/u,
+    resolver: 'EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji',
+    collectionName: 'Emoji Name Service',
+    isUnofficial: true,
+    isRenewable: true,
+    isLinkable: true,
+    isTelemint: false,
+  },
 ] as const;
```

Emitted by `renderMyTonWalletLeadEntry()` in
`integration/tonapi/zoneDescriptor.ts` — never hand-typed.

> **Corrected 2026-08-19 — ASK FOR ONE SUFFIX, NOT THREE.** Earlier versions of
> this kit proposed `['emj', 'emoji', 'emojiverse.ton']`. Do not send that.
> `src/api/chains/ton/util/tonCore.ts:346` builds an NFT's display name as
> `` `${getDomain()}.${zone.suffixes[0]}` ``, and their ordering convention is
> shortest-first — so that row would render **every name in the collection** as
> `🚀🌙.emj`, in the NFT list, the domain tab and the send confirmation.
> `.emj` is also the spelling that Tonkeeper's `< 8` UTF-16 gate drops for 1,345
> of the 1,855 single-emoji names, so it is the worst possible string to teach
> users to copy. One suffix now, aliases in a follow-up PR.

> **Corrected 2026-08-19 — THE ORDERING RATIONALE WAS WRONG.** This kit said
> reverse suffix iteration is what lets `.emojiverse.ton` beat the `.ton` row.
> It is not: zone selection is **first-match-wins in table order** and `ton` is
> index 0; the reverse loop (line 31) runs *within* one zone's suffix array. Our
> row is reached because the `.ton` regex rejects an emoji base and `continue`s.
> It works — for a different reason, and the difference matters: **widen the
> `.ton` `baseFormat` and our row becomes unreachable dead code.** Ask for the
> row above `ton`, or for the coupling to be noted.

### 4.2 · Sites 2–4 — the native builds, and the crash to avoid

The App Store app is the native **"Air"** build: Swift/Kotlin UI around an
embedded JS core, so a name must pass the native gate *and* the TS gate. Patch
only `src/config.ts` and an iOS user still sees "invalid address format".

The three native sites have **three different shapes** and **none of them
resolves anything** (`grep -rln "dnsresolve|dnsResolve|resolveAddressByDomain"
mobile/` returns nothing; iOS runs the TS core through `JSWebViewBridge`), so
`resolver` and `collectionName` are meaningless there and the collection address
does not appear in these patches at all:

| # | site | shape |
|---|---|---|
| 2 | `mobile/ios/.../WalletContext/Helpers/DNSHelpers.swift:15` | `private struct ZonesRegex` — four standalone **full-domain** `NSRegularExpression`s, then `private let regexes = [...]` |
| 3 | `mobile/android/.../helpers/DNSHelpers.kt:58` | the TS shape, one `DnsZone(...)` |
| 4 | `mobile/android/.../blockchain/TonConfig.kt:52` | inline `listOf(Regex(...))` inside `isValidDNS` |
| 5 | `src/util/dns.test.ts:42` | the zone fixture — add cases or the PR looks untested |

> **`\p{Extended_Pictographic}` DOES NOT COMPILE IN JAVA. This is not a caveat
> — it is a crash.** Measured on OpenJDK 21.0.10:
> `Pattern.compile("[\\p{Extended_Pictographic}]")` →
> `PatternSyntaxException: Unknown character property name`. Both Kotlin sites
> hold their patterns in `val`s evaluated at class init, so copying the JS regex
> there is an `ExceptionInInitializerError` on the first DNS check — the app
> dies, it does not reject a name. `\p{IsExtended_Pictographic}` works on JDK 21
> but AOSP's regex lags OpenJDK and was not testable, so it is not safe blind.

**Ship explicit code-point ranges in both native languages.** Generated from the
frozen table (41 ranges, 2,077 code points, 693 over, `covers all legal: true`),
then compiled by real `java.util.regex` and run against all 1,855 canonical
units: **0 rejected**; `alice.emojiverse.ton`, `🚀🌙.ton` and
`a🚀.emojiverse.ton` rejected; `🚀🌙.EMOJIVERSE.TON` accepted under
`CASE_INSENSITIVE`.

The three patches are single-sourced from `EMOJI_CLASS_EXPLICIT_RANGES` so they
cannot drift from each other. Print them:

```sh
npx tsx -e "import * as z from './integration/tonapi/zoneDescriptor'; \
  console.log(z.IOS_SWIFT_PATCH, '\n\n', z.ANDROID_DNSHELPERS_PATCH, '\n\n', z.ANDROID_TONCONFIG_PATCH)"
```

Shape of each, so you know what you are pasting into:

```swift
// site 2 — inside private struct ZonesRegex
static let emojiBase = "[#*0-9" + "\\x{00A9}…" + "]{1,80}"
static let emojiverse = try! NSRegularExpression(
    pattern: "^" + emojiBase + "\\.emojiverse\\.ton$",
    options: [.caseInsensitive])
// …then one more element in `private let regexes = [...]`
```

```kotlin
// site 3 — one more DnsZone(...) in the same list
private const val EMOJI_BASE = "[#*0-9" + "\\x{00A9}…" + "]{1,80}"
DnsZone(
    suffixes = listOf("emojiverse.ton"),
    baseFormat = Regex("^" + EMOJI_BASE + "$", RegexOption.IGNORE_CASE),
)

// site 4 — one more Regex in the listOf inside isValidDNS (separate Gradle
// module, so the class is repeated rather than shared)
Regex("^" + EMOJI_BASE + "\\.emojiverse\\.ton$", RegexOption.IGNORE_CASE),
```

### 4.3 · Points to make in the PR body, each pre-empting a question

- **Their four tables have already drifted from each other.** iOS bounds a
  `t.me` label at `{4,126}` where TS uses `{4,32}`; Android's suffix list is
  `listOf("gram","grm")` where TS and iOS have only `grm`. State it as an
  observation, not a gotcha — it explains why one zone means four patches.
- **`isUnofficial: true` is ours, volunteered, and it costs nothing.**
  `IS_FEATURE_LIMITED = IS_TON_BRAND = IS_CORE_WALLET && !IS_GRAM_WALLET`, so
  the filter is on only in the legacy TON Wallet flavour: Gram Wallet forces it
  off and ships the full table (`src/config.matrix.test.ts` asserts it), the App
  Store build is not `IS_CORE_WALLET`, and neither native build reads the field.
  Set it true and move on — do not raise it as a question.
- **The entry auto-verifies the collection.** `VERIFIED_TON_COLLECTIONS`
  (`src/api/chains/ton/util/metadata.ts:72-76`) is built from the zone table's
  `resolver` values, which for us is the collection, so names survive "hide
  unverified NFTs" in both wallets with no allowlisting. Worth one sentence.
- **`isTelemint: false` puts us on the standard `getDomain()` path**, which our
  item serves.
- **Expiry and the renewal UI are NOT in this PR.** They come from
  `api.mywallet.io/dns/getDomains` (`src/api/chains/ton/domains.ts:111`) —
  Anyway Labs' server. Ask separately, in writing, so it cannot hold up the
  mergeable half.
- **The regex is a pre-filter, deliberately permissive.** A false accept costs
  one RPC; a false reject is a name that silently never resolves. It is
  CI-pinned against all 2,055 frozen units
  (`tests/IntegrationDescriptor.spec.ts`). The chain is the authority and they
  can query it directly — §6.
- **There is nothing to add on our side to shrink the diff.** The row contains
  no getter call, so do not offer a new get method; and do not ask them to widen
  the `.ton` regex — a separate row is smaller and has precedent (`.vip`,
  `.grm`).

The repo is release-drop shaped and PRs sit — pair it with **t.me/mytonwalleten**.

---

## 5 · OpenMask and tonweb-style clients — one `endsWith` · **the demo**

`src/view/screen/home/wallet/send/api.ts`, line 62:

```diff
-if (toAddress.endsWith(".ton") || toAddress.endsWith(".t.me")) {
+if (toAddress.endsWith(".ton") || toAddress.endsWith(".t.me")
+    || toAddress.endsWith(".emoji") || toAddress.endsWith(".emj")) {
   const dns = new TonDns(ton, { rootDnsAddress: config.rootDnsAddress });
```

`.emj` is a co-equal alias of `.emoji` — same NFT, same owner, same records — so
it is one more `endsWith`, not a second code path.

That is the **entire** client-side change. Verified 2026-07-31: with this line
and the root DNS address set to the collection, OpenMask resolved `🚀🌙.emoji`
and delivered 1 TON. Note in the PR that `rootDnsAddress` is already
user-configurable (`src/libs/entries/network.ts`), so nothing about their
architecture changes.

Caveat to state honestly, because they will find it: this makes the short forms
resolvable only when the user's root DNS points at our collection. For OpenMask
to support them on mainnet generally it needs config #4 or a zone-table concept
it does not have. **`.emojiverse.ton` needs none of that** — it resolves through
the ordinary `.ton` walk today.

Value here is the demo, not the reach: a real `.emoji` send in a real extension
is what you put in front of the Tonkeeper and MyTonWallet teams.

---

## 6 · The thing to offer every integrator, unprompted

> **Don't reimplement our name policy — vendor the frozen normalizer.**
>
> ```ts
> import { normalizeEmojiName } from './normalization';   // + emoji-table.json
> const n = normalizeEmojiName(input);
> if (!n.ok) return reject(n.reason, n.suggestion);
> // n.canonical is the only string to hash/display/send; n.emojiCount is the tier.
> ```
>
> This is the ruleset `policyHash()` commits to on chain and the one the signer
> applies, so it cannot diverge from what will actually be issued. Copy
> `normalization.ts` and `emoji-table.json` **together** — the hash fingerprints
> the table — and check `policyHash()` against `normalizationPolicy()` at startup.
>
> **The `checkName` get-method is a chain-side FLOOR, not the policy.** It is
> still worth calling, on the canonical form, after the normalizer accepts — but
> only over a 1M-gas RPC, and never as the thing you gate a payment on:
>
> ```
> runGetMethod(<registrar>, "checkName", [<canonical name cell>, <emojiCount>])
> ```
>
> Exit 0 = the floor accepts. Otherwise you get the exact code a registration
> would throw:
>
> | code | meaning |
> |---|---|
> | 412 | emoji count below 1 — empty / unit-less name, no tier |
> | 435 | emoji count above the 7-emoji namespace cap |
> | 440 | skin-tone modifier |
> | 450 | blocked look-alike; its class has a designated survivor |
> | 451 | over the 110-byte TEP-81 budget |
> | 456 | attested emoji count ≠ the bytes |
> | 457 | malformed UTF-8 |
> | 460 | percent-encoded URI suffix over the cell budget |
> | 462 | code point outside the namespace, or in an illegal position — including a joiner followed by a continuer (R30-1) |
> | 463 | keycap base (`0-9 # *`) without its U+20E3 mark |
> | **471** | a variation selector opening the name, or stacked on another (R30-D4: reachable, previously unpublished) |

**R30-D5. This section used to say "ask the chain" and stop there. Two measured
reasons that was wrong**, both in `integration/README.md` §6 in full:

1. **Gas.** `checkName`'s walk costs ~4,200 gas/byte and a liteserver's
   `client_method_gas_limit` is **300,000** (ton `validator/impl/liteserver.hpp:81`
   — an `enum`, not a config knob). **546 of 1,744** measured legal ZWJ-heavy names
   answer `exit -14` there; `4 × 👩‍❤️‍💋‍👨` is 454,913 gas. tonapi, tonweb,
   MyTonWallet and Tonkeeper all talk to a liteserver. toncenter v2
   `/runGetMethod` and ton-index-worker get 1,000,000 and are fine.
2. **It is an over-approximation.** 693 of the 2,077 codepoints its floor accepts
   are not emoji at all, and it accepts **4,918 byte-spellings for 2,055 real
   names** — 2,863 invisible variants an honest signer refuses. A user who trusts
   an exit-0 can pay a `Commit` deposit for a name whose Reveal can never be
   built.

Same table in code: `CHECK_NAME_ERRORS` in `integration/emojiZone.ts`,
`checkName.errors` in `integration/zone.json`.

Offer the self-check with it — it costs them nothing and it answers "how do I
know your zone is wired correctly?" before they ask:

```sh
npx tsx integration/verifyZone.ts 🚀🌙.emojiverse.ton --live
```

---

## 7 · Order, and why

1. **ton-assets** — zero risk, and it is the credential for everything below.
2. **opentonapi** — one map line; it is also the whole Tonkeeper integration,
   since Tonkeeper needs no client change. Bring the ton-assets merge.
3. **tonkeeper-web** — display only, auto-preview, low bar.
4. **MyTonWallet / Gram Wallet** — the highest-value table, and the only one
   where users are being told an emoji name is an invalid address.
5. **OpenMask** — the recorded demo, whenever it is useful as evidence.
6. **address-book / GetGems / ton-index-worker / config #4** — see
   `docs/TON_OUTREACH_BRIEF.md` §§2 and 4.

Do not open with config #4. It is multi-quarter governance and it is not a
prerequisite for a single client on this list.

---

## 8 · Before you send anything

- [ ] Mainnet deploy done; **both** code literals replaced (K-1
      `zoneDescriptor.ts:EMOJI_COLLECTION_ADDRESS`, K-2 `emojiZone.ts:PLACEHOLDER`)
- [ ] `npx tsx integration/verifyZone.ts` clean — it checks K-1, K-2, that they
      are equal, every derived field, and `zone.json` against the code
- [ ] `npx tsx integration/verifyZone.ts <a real name> --live` passes W-1/W-2/W-3
- [ ] The text sites the self-check cannot see are clear:
      ```sh
      grep -rnE 'EQ_{6,}|PLACEHOLDER_COLLECTION|<COLLECTION_RAW>|%RAW%|emojiverse\.example' \
           integration/ --exclude=zoneDescriptor.ts
      ```
      (`zoneDescriptor.ts` is excluded because `LAUNCH_DAY_ADDRESS_SITES` *names*
      these tokens on purpose; its own literal is what K-1 gates.)
- [ ] `npx vitest run tests/IntegrationDescriptor.spec.ts` green — it fails on
      drift between `emojiZone.ts` and these snippets
- [ ] Re-read each upstream file; they move
- [ ] The demo recorded or rehearsed — deploy, register, resolve, send, in five
      minutes
- [ ] `docs/ANTI_PHISHING.md` skimmed, because the confusable policy is the
      first question you will get
