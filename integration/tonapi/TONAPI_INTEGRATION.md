# tonapi / Tonkeeper / MyTonWallet integration

> ### ⚠ PRE-DEPLOY COPY
>
> Every `0:a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a`, `EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji` and `emojiverse.xyz`
> below **is a placeholder, not a real value** — `emojiverse.xyz` is an RFC
> 2606 reserved name and is not a host we control. If you can read them, the
> mainnet collection is not deployed yet: ask us for the address before wiring
> anything, and see `integration/README.md` § "Launch day".
>
> **Start with `integration/README.md`**, which leads with what already works in
> each client unchanged — most of it does. This document is the tonapi deep
> dive, and §2/§5 assume you have read that first.

Everything an operator or an integrator needs to make emoji names work in the
three surfaces that matter, and an honest account of what a custom zone does not
get. Written 2026-08-11 against `tonkeeper/opentonapi@master`,
`tonkeeper/tongo@master`, `MyTonWalletOrg/MyTonWallet@master` and
`@ton-api/client@0.4.0`, all read at source.

**What was not verified.** `tonapi.io` is blocked by this session's egress
policy (the proxy answers 403 to CONNECT), so **no live API call was made while
writing this.** Every endpoint path, request body, response field and error
behaviour below is transcribed from source that *was* reachable
(raw.githubusercontent.com) and from the installed SDK. The contract-side claims
are different: those are measured in `audit/round18/tonapi/`, 51 assertions
against the built contracts, and are as strong as any test in this repo.

**One class of claim here is now stronger than source-reading, 2026-08-12.**
`🧪🧪.emojiverse.ton` has been used on mainnet to send funds from **Telegram
Wallet, the Tonkeeper web app and the Tonkeeper phone app** — founder-verified,
first-hand. Where this document inferred client behaviour from source, that
report supersedes it. Where it describes **tonapi endpoints, the `.emoji`/`.emj`
boundary or the NFT layer, nothing changes**: the working name is
`.emojiverse.ton`, it resolves through the pre-R12 legacy resolver rather than
the collection, and the NFT surface still does not exist. See §11.

---

## 0. The one-paragraph version

`GET https://tonapi.io/v2/dns/🚀🌙.emojiverse.ton/resolve` **already returns
200**, on unmodified tonapi, with no patch merged anywhere. The TEP-81 walk in
`tongo/contract/dns/dns.go` is fully generic — no suffix allowlist, no depth cap,
no `.ton` special-casing — so the only thing that ever had to be true is that
every hop answers correctly, and it does. **And it is not only the API: the same
name form has been used to send real funds from Telegram Wallet, Tonkeeper web
and Tonkeeper mobile** (founder-verified, mainnet). Everything in this document
is about the *other* things: the NFT layer, the short `.emoji` and `.emj`
spellings, back-resolution, search, and trust.

---

## 1. The `.emoji` / `.emj` boundary — read this before building on it

**Neither `.emoji` nor `.emj` is a TLD, neither will ever be one, and nothing you
build may assume either resolves anywhere by itself.**

The TON DNS root is blockchain config parameter 4. Its contract has a literally
empty `recv_internal` and is immutable: there is no governance message, no admin
key and no upgrade path that can add an `.emoji` or `.emj` entry to it. This is
not "hard" or "expensive" — it is closed.

So both are **aliases**: strings that a client rewrites to `.emojiverse.ton`
*before* they go near a resolver. Three consequences, all load-bearing:

1. **The canonical form is `<name>.emojiverse.ton`.** That is what is stored,
   hashed, walked and indexed. `.emoji` and `.emj` are presentation.
2. **`integration/tonapi/tonapiClient.ts` rewrites them locally**, so both short
   forms work in our surfaces today with no upstream change at all.
3. **In tonapi they work only after `patches/opentonapi-zone-alias.patch` is
   merged.** Until then a raw `GET /v2/dns/🚀🌙.emoji/resolve` — or `.emj` — is
   a 404, and it is *supposed* to be.

**The two aliases are co-equal, and that is a statement about the chain, not a
convention.** `🚀🌙.emj` and `🚀🌙.emoji` are the same NFT, the same owner and the
same records: the collection's `dnsresolve` recognises both zone labels
(`\0emoji`, 48 bits, and `\0emj`, 32 bits) and consumes whichever it sees before
the name label is read, so both converge on one item address derived from one
`sha256(<label>)`. There is no second namespace, no second registration and no
migration. Accept whichever the user typed; never branch on which one it was.

If you are writing an integration: call `toCanonical()` from
`integration/tonapi/emojiNames.ts` on every input, and never put a short form on
a wire you do not control.

**Unchanged by the 2026-08-12 wallet evidence, and worth stating because the
inference is tempting.** `🧪🧪.emojiverse.ton` working in three wallets says
nothing about `.emoji` or `.emj`. They are different suffixes; they do not end in
`.ton`; the one sentence Telegram Wallet publishes about resolution names `.ton`
and `.t.me` specifically; and tonapi still 404s them by design until the alias
patch lands. The short forms in @wallet are **untested and unknown**, not
"probably fine".

---

## 2. Getting indexed, verified and whitelisted — in order

The four states are sequential and each one gates the next. Skipping ahead
wastes an outreach ask.

### Step 1 — be an NFT at all (already true; keep it true)

tonapi decides an account is an `nft_item` from **one** thing: a working
zero-argument `get_nft_data` whose stack is
`[int, int, slice, slice, cell]`. `tongo/abi/inspect.go` only ever calls
no-argument get-methods, and `DecodeGetNftDataResult` applies a **stack-shape
gate before any unmarshalling** — a TVM `null` in slot 3 or 4 is not a degraded
read, it is *no* read, and the account stops being an NFT.

Same for the collection: `get_collection_data` → `[int, cell, slice]`.

> Note in passing: tonapi's own `dns` interface is **undetectable**, for anyone.
> `dnsresolve` takes two arguments, and an interface can only be gated on
> zero-argument methods. Nothing you can do to a contract will make tonapi say
> `"dns"` about it.

**Status: verified.** `audit/round18/tonapi/A_contract_shape.spec.ts` T1/T2
proves the gate holds on a minted item, an unminted 0.06 GRAM shell, an
`AdoptItem`-repaired item, and an empty collection.

### Step 2 — get crawled

Nothing to do but wait, and one thing not to do: **do not read a 404 from
`/v2/nfts/{address}` as "this name does not exist."** The DNS walk reads the
chain live through a get-method; the NFT endpoints read an index. A fresh mint
is 404 on the second while being 200 on the first, and so is *every* name in the
zone until the collection is crawled at all.

`tonapiClient.ts` models this as `not_indexed`, distinct from `not_resolved`. A
UI that collapses them tells a paying holder their name is gone.

### Step 3 — `verified: true`

`opentonapi/pkg/api/emulation.go:337`: tonapi calls
`get_nft_address_by_index(index)` on the collection and requires the answer to
equal the item's own address. That single round-trip is the whole flag.

**Status: verified.** A_contract_shape T3 closes the loop through the item's
*own* reported index — including for a name the collection has never minted,
because the derivation is pure and must hold before the mint lands.

### Step 4 — `trust: "whitelist"` — the two doors

`pkg/api/nft_converters.go`:

```go
if len(nftItem.ApprovedBy) > 0 && nftItem.Verified {
    nftItem.Trust = oas.TrustType(core.TrustWhitelist)
} else {
    nftItem.Trust = /* spam filter → graylist / none */
}
```

`ApprovedBy` comes from the **address book**, i.e.
`tonkeeper/ton-assets/collections.json`. So whitelist needs **both** an
address-book entry **and** `verified: true` — step 3 is not optional, it is half
the condition.

The two doors, either of which populates `ApprovedBy`:

| door | what to do | who decides |
|---|---|---|
| **A** | PR to `tonkeeper/ton-assets`, adding the collection to `collections.json` | Tonkeeper |
| **B** | Get the collection verified on GetGems | GetGems |

Until one of them lands, every item is `graylist` **forever** — not "for a
while". Tonkeeper visually de-emphasises graylist NFTs.

`integration/tonapi/zoneDescriptor.ts` exports `TON_ASSETS_ENTRY`, the JSON
object for door A.

---

## 3. What a custom zone gets, and what it loses vs `.ton`

Read out of `pkg/api/nft_converters.go`, which is explicit about it: three
behaviours are gated on `collectionAddr == references.RootDotTon` (or
`RootTelegram`) and are therefore unreachable for any other zone, by
construction, forever.

| | `.ton` | `.emojiverse.ton` | why |
|---|---|---|---|
| resolves through `/v2/dns/{name}/resolve` | yes | **yes, today** | the walk is generic |
| `nft_item` / `nft_collection` interfaces | yes | **yes** | get-method shape only |
| `verified: true` | yes | **yes** | pure address derivation |
| DNS preview PNG (`cache.tonapi.io/dns/preview/…`) | yes | **no** | `collectionAddr == RootDotTon` |
| metadata `name` overwritten with the domain | yes | **no** | same gate |
| "Manage" button in Tonkeeper | yes | **no** | `RootDotTon \|\| RootTelegram` |
| `/v2/dns/auctions`, `/v2/dns/{name}/bids` | yes | **no** | `.ton`-scoped endpoints |
| `/v2/accounts/{id}/dns/expiring` | yes | **no** | documented "expiring account **.ton** dns" |
| `NftItem.dns` populated | yes | **needs the suffix patch** | `references.DomainSuffixes` |
| `/v2/accounts/{id}/dns/backresolve` | yes | **needs the suffix patch** | `dns_handlers.go:46` |
| `trust: "whitelist"` | yes | **needs door A or B** | address book |

**Two of these are wins, not losses.** Not having the metadata overwritten means
our own `name`, `description` and `image` survive into every marketplace — the
`.ton` collection loses its metadata to a generated PNG. And not having the
Manage button means nobody is deep-linked into `dns.tonkeeper.com`, which cannot
manage our records anyway.

**The renewal-warning caveat.** MyTonWallet's `isRenewable: true` feeds an
expiry-warning list from a `dnsExpiration` map that, in the version read here, is
sourced from a `.ton`-scoped endpoint. The failure mode is benign —
`getDnsExpirationDate` returns `undefined`, `getCountDaysToDate(Infinity)`, no
warning — so the flag is honest about the names being rental without producing a
broken screen. It is set to `true` on that basis; treat "renewal warnings work"
as **unverified**.

---

## 4. Metadata requirements

The URI is composed **on chain** at mint as `<commonContent><individualContent>`
and is **immutable per item**. Getting it wrong is not fixable later.

- **HTTPS only.** The clearest open-source evidence is
  `nft_converters.go:140`, which surfaces a collection's content URL only when
  it starts `http://` or `https://` — an `ipfs://` URI is dropped on the floor
  there. The item-metadata fetcher itself lives in Tonkeeper's closed indexer
  and could not be read, but every reachable code path applies the same rule:
  serve IPFS content through an HTTPS gateway URL, never as an `ipfs://` URI.
- **Fast, and terminal.** Metadata fetchers give up: budget well under 10
  seconds and end on a final status below 300. A 30x chain that eventually works
  in a browser is not the same thing as a fetch that succeeds. *(The specific
  timeout and redirect policy live in Tonkeeper's closed indexer and were not
  verifiable from open source — treat the numbers as a budget, not a citation.)*
- **Byte-aligned URI cell.** The suffix is written as raw bytes into one cell;
  a ragged or over-long suffix is refused on chain (exit **460**, "the
  percent-encoded URI suffix does not fit one cell").
- **`#` and `?` are percent-encoded on chain.** R9-3: `#` U+0023 is a legal
  keycap base and a URL **fragment delimiter**, so `🚀#️⃣` composed to
  `…/item/🚀#️⃣`, of which an origin receives `/item/🚀` — a *different, real
  name's* metadata, permanently. `uriSuffixCell()` encodes `#`→`%23` and
  `?`→`%3F`, and `assertUriSuffix` refuses the raw forms so the broken shape is
  unrepresentable.
- **`commonContent` must end in `/`.** The chain concatenates with no separator.
  Set it with `SetContent` **before the first mint**; it belongs in the deploy
  runbook next to `SetResolver`.

### The ASCII shadow name — the search workaround

**tonapi search cannot find an emoji name. Not "ranks it badly" — cannot.**

`opentonapi`'s `rules.NormalizeString` ends in `unidecode.Unidecode`, whose whole
job is to map non-ASCII to ASCII. For emoji it maps to *nothing*:

```
"🚀🌙"                  -> ""
"🚀🌙.emojiverse.ton"   -> "emojiverseton"
```

Every name in the zone normalises to the same key, so search over the collection
is uniformly useless. No contract change affects this; it is an indexer-side
transform on the metadata string.

**The workaround, and it is only a workaround:** put a stable ASCII shadow name
in the metadata alongside the emoji one.

```json
{
  "name": "🚀🌙.emojiverse.ton",
  "description": "Emoji Name Service · rocket-crescent-moon · emoji2 · ab423bb9",
  "attributes": [
    { "trait_type": "Shadow name", "value": "rocket-crescent-moon" },
    { "trait_type": "Label hash",  "value": "ab423bb9…" },
    { "trait_type": "Emoji count", "value": 2 }
  ]
}
```

Use the CLDR short names, hyphen-joined, plus the first 8 hex of the label hash
as a tiebreaker. `description` is indexed too, so putting the shadow name there
as well is the cheap half of the fix. **Do not put the shadow name in `name`** —
that is what a wallet renders.

---

## 5. The three outreach asks

Ordered by (what it unlocks) ÷ (how hard it is to say yes to).

### Ask 1 — tonapi zone alias · `tonkeeper/opentonapi`

**Artifact:** `patches/opentonapi-zone-alias.patch` — a `map[string]string` plus
one call site and four table tests, applies cleanly to `master`, `gofmt`-clean,
`go vet` and `go test` pass on the added logic. Two entries, one target: `emoji`
and `emj` both rewrite to `emojiverse.ton`, which is one more line rather than
any change of shape.

**Unlocks:** `.emoji` and `.emj` resolving everywhere tonapi reaches — Tonkeeper on
every platform, since Tonkeeper Web has no suffix allowlist of its own
(`seeIfInvalidDns` rejects only length <8, ==48, ==52, and valid addresses).

> "Every platform" used to be an extrapolation from the web client, because
> `tonkeeper/wallet` (mobile) is not public. It is now **corroborated for
> mobile**: `🧪🧪.emojiverse.ton` resolves in the Tonkeeper phone app
> (founder-verified), so mobile applies no suffix or character-class filter that
> blocks emoji — consistent with the last public snapshot, the 2024 Keystone
> fork, which had no such gate. The `< 8` UTF-16 length gate is **not**
> corroborated either way by that test: the verified name is 19 units. Assume it
> is still there, which is what makes `.emojiverse.ton` the canonical form and
> `☀.emoji` (7 units) the case the alias alone cannot rescue. `☀.emj` is 5 units
> and is the same case, further in: a shorter alias buys bytes at tonapi and
> spends UTF-16 units at Tonkeeper, so neither short form is a substitute for the
> FQDN on a wire we do not control.

**Lead with the security property, because it is the reviewer's only real
question:** *an alias entry cannot point the resolver at an arbitrary contract.*
The table holds no address; both sides of every entry are strings, and the
rewritten string is walked from the same config-#4 root as everything else. The
only thing an entry can name is a domain that already exists under a real TLD and
whose owner set `dns_next_resolver` on chain. That is categorically weaker than a
root-override or resolver-address table. And because an alias suffix is by
definition not a TLD, every input the rewrite can fire on is input that is
currently guaranteed to 404 — **no name that resolves today can begin to resolve
differently.** `TestZoneAliasesCannotShadowARealTLD` asserts it so a future entry
cannot quietly break it.

The rewrite is placed **after** the four existing guards (48/52 bytes, 46-byte
`0x`, >127 bytes, the `sei1` regex), deliberately: those are a heuristic on the
string the caller sent and an alias table must not be able to carry a name past
them.

**Bundle a second, independent one-liner** for `references.DomainSuffixes`,
following the `.dolboeb.t.me` and `.vipx.ton` precedents already in that file:

```go
ton.MustParseAccountID("0:a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a"): ".emojiverse.ton",
```

That one populates `NftItem.dns` and makes
`/v2/accounts/{id}/dns/backresolve` return these names — the two places a wallet
looks to render "this address is 🚀🌙.emojiverse.ton" instead of `EQC…`. Propose
it separately so a reviewer can take one without the other.

**Only ONE suffix can go in that map, and it is `.emojiverse.ton`.** State it
rather than let a reviewer work it out: `DomainSuffixes` is
`map[tongo.AccountID]string` — one collection, one display suffix — so `.emoji`
and `.emj` are not both representable there, and asking for a type change to
carry a display string would be a bad trade. The canonical form is the right pick
on its own merits: it is what is stored and indexed, and it is the only spelling
unmodified tonapi can resolve, so a back-resolved name can be fed straight back
into `/v2/dns/{name}/resolve` without a 404. The two tables do different jobs and
only one of them is constrained:

| table | type | direction | carries both aliases? |
|---|---|---|---|
| `ZoneAliases` (this patch) | `map[string]string` | input — rewrite what the user typed | **yes**, two entries, one target |
| `DomainSuffixes` (the one-liner) | `map[tongo.AccountID]string` | output — render an address as a name | **no**, one string per collection |

### Ask 2 — MyTonWallet zone entry · `MyTonWalletOrg/MyTonWallet`

**Artifact:** `zoneDescriptor.ts` → `renderMyTonWalletEntry()`, in their exact
`ALL_TON_DNS_ZONES` shape and house style.

**Unlocks:** resolution in MyTonWallet at all. Today `🚀🌙.emojiverse.ton` does
**not** resolve there, and not because of any allowlist: every one of their four
`baseFormat` regexes is `[-\da-z]`, so an emoji label fails the pre-filter in
**every** zone including `.ton`. One entry with an emoji-permitting `baseFormat`
fixes it, and `suffixes: ['emj', 'emoji', 'emojiverse.ton']` gives them both
aliases and the canonical form from a single entry with no aliasing code — the
same shape as their existing `['vip', 'ton.vip', 'vip.ton']` row. All three
suffixes strip to the same base and produce a byte-identical query, which is why
one entry is enough and why `.emj` costs them one array element
(`audit/round23/wallets/G1_gram_query_shape.spec.ts` drives all three through
their real `getDnsDomainZone` and asserts it).

**Ship `isLinkable: true`, and say why in the PR.** MyTonWallet implements "set
as linked domain" by sending TEP-81 `change_dns_record` (`0x4eb1f0f9`) to the
NFT item, and **R20-3 made the item accept it** — the opcode is an alias onto the
same write path as `SetRecord` (`0x7e5a9c02`), one function so the guards, the
353/352-bit body checks and the rent charge cannot diverge, and R20-5 moved the
record rent to the mint so the write lands at MyTonWallet's hardcoded
`TON_GAS.changeDns` of 0.015 GRAM. Measured end to end in `audit/round20/wallets/`.

*This ask previously read "ship `false`", on the grounds that the item answered
`465 ERR_UNKNOWN_OP` to `0x4eb1f0f9` and `true` would put a button in their wallet
that takes the user's gas and fails. That was true of the pre-R20 item and is no
longer. R19/T3 also measured the other side of the old trade and it was worse than
the button: with no `change_dns_record` arm a link attempt from ANY TEP-81 client —
Tonkeeper, tonweb, any dns.ton.org-style panel — hit the unknown-op arm, which
refunds at **exit 0**. Silently accepted, nothing written, no error a wallet can
surface. `false` bought the removal of one button in one wallet and left that
reachable everywhere else.*

One shape is still refused, deliberately, and it is worth a sentence in the PR:
`key == 0` with no ref is Tonkeeper's RENEW button, not a link, and the item
answers `477 ERR_RENEW_AT_REGISTRAR` rather than pretending to honour a renewal it
cannot perform. See the `key == 0` arm in `emoji_nft_item.tolk` (R20-4).

The shipping artifact — `integration/tonapi/zoneDescriptor.ts`, which is what the
PR body is generated from — already carries `isLinkable: true`.

> **CORRECTED 2026-08-13.** This paragraph used to read *"Note that `isUnofficial: true` excludes
> the zone from their App Store build (`IS_FEATURE_LIMITED`). That is their constraint to keep,
> not ours to argue with."* **It does not exclude the zone from the App Store build.**
> `IS_FEATURE_LIMITED = IS_TON_BRAND = IS_CORE_WALLET && !IS_GRAM_WALLET`, so it is true only in
> the legacy TON Wallet flavour: Gram Wallet forces it false and ships the full zone table
> (their `src/config.matrix.test.ts` asserts it), the ordinary App Store build is not
> `IS_CORE_WALLET`, and neither native build filters on the field. Corroboration:
> `IS_STAKING_DISABLED = IS_FEATURE_LIMITED`, and Gram's App Store tagline is "Buy, send,
> **stake** Gram". Ship `isUnofficial: true` — it is honest and matches `.vip` and `.grm` — and
> say nothing further about it.

**This ask now reaches two wallets, and costs four files.** Gram Wallet is a MyTonWallet
white-label built from the same tree behind `IS_GRAM_WALLET`, so this PR lands in Telegram's
official non-custodial wallet too — and the App Store app is the native "Air" build, so
`src/config.ts` alone is not enough. Four tables: `src/config.ts:1008`, iOS
`DNSHelpers.swift:11`, Android `DNSHelpers.kt:19`, Android `TonConfig.kt:44`. Patches and the
Android regex caveat: `zoneDescriptor.ts`. Full framing: `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md`
ask 3.

### Ask 3 — collection listing · `tonkeeper/ton-assets` **or** GetGems

**Artifact:** `zoneDescriptor.ts` → `TON_ASSETS_ENTRY`.

**Unlocks:** `trust: "whitelist"` instead of `graylist` forever, which is the
difference between Tonkeeper rendering the NFT normally and de-emphasising it.
Requires `verified: true` as well — see §2 step 4.

Do this **after** the collection is deployed and indexed: both doors want to look
at a live collection.

### Ask 4 (optional) — tongo ABI schema · `tonkeeper/tongo`

**Artifact:** `patches/tongo-abi-emojiverse.xml`, to be dropped into
`abi/schemas/` as `emojiverse.xml`. Pure addition; nothing existing is touched.

**Unlocks:** every user action rendering as `operation: "Reveal"` with a decoded
payload instead of `SmartContractExec / 0x00000011`. Cosmetic, but it is what
makes the project legible in a transaction list.

Verified: parses with tongo's own `parser.ParseABI` structs; all 10 gating
get-methods are zero-argument; all 27 message opcodes and field counts
cross-check against `contracts/*.tolk`; no get-method name collides with the 337
opcodes and existing method names in `abi/messages_generated.go`.

---

## 6. Two upstream bugs worth reporting (measured offline)

Both are in `@ton-api/client@0.4.0` and both bite this zone specifically.

**1. `dnsResolve` throws on `addr_none`.** Every field tagged `format: address`
goes through `Address.parse` (`dist/client.js:2556`) with no hook in between, and
opentonapi emits `next_resolver: ""` for `addr_none`. Measured:
`Address.parse('')` → `Error: Unknown address type:`. Any zone whose resolver
answers with an empty next-resolver crashes the SDK rather than resolving.

**2. The URL path is not encoded.** `` path: `/v2/dns/${domainName}/resolve` ``
(`dist/client.js:3757`), and `#` U+0023 is a legal keycap base. Measured:

```js
new URL('https://tonapi.io/v2/dns/#️⃣.emojiverse.ton/resolve').pathname
// => '/v2/dns/'     — everything after '#' became the fragment
```

The request is silently sent to the wrong path and never reaches the handler.

`tonapiClient.ts` works around both (`normaliseAddrNone`, `toPathSegment`) and
pins them in `audit/round18/tonapi/B_offchain_module.spec.ts` O4.

---

## 7. Hard limits, and where they are enforced

`opentonapi/pkg/api/dns_handlers.go`, first four lines of `DnsResolve`. Go's
`len()` counts **bytes**, and the path parameter is percent-decoded before it
gets there.

| condition | result |
|---|---|
| `len == 48` or `len == 52` | **400** |
| `len == 46` and starts `0x` | **400** |
| `len > 127` | **400** |
| matches `^sei1[a-z0-9]{38}.*` | **400** |

The 48/52 rule exists to stop someone pasting a raw or base64 TON address into a
domain field. It has no idea that an emoji name of exactly that byte length is a
legitimate name, and it never will.

**Every spelling must dodge it independently,** because the guards run on the
string the caller sent and the alias rewrite is placed after them. The three
suffixes are 15, 6 and 4 bytes long (counting the dot), so they land on the trap
at *different* label lengths:

| form | banned length | label bytes | reachable inside the 7-emoji cap? | example |
|---|---|---|---|---|
| `.emojiverse.ton` | 48 | 33 | **yes** | `🏴󠁧󠁢󠁥󠁮󠁧󠁿©️` |
| `.emojiverse.ton` | 52 | 37 | **yes** | `🏴󠁧󠁢󠁥󠁮󠁧󠁿‼️⌚` |
| `.emoji` | 48 | 42 | **yes** | `🏴󠁧󠁢󠁥󠁮󠁧󠁿🏳️‍🌈` |
| `.emoji` | 52 | 46 | **yes** | `🏴󠁧󠁢󠁥󠁮󠁧󠁿👨‍👦‍👦` |
| `.emj` | 48 | 44 | **yes** | `🏴󠁧󠁢󠁥󠁮󠁧󠁿🏋️‍♀️` |
| `.emj` | 52 | 48 | **yes** | `🏴󠁧󠁢󠁥󠁮󠁧󠁿👨‍🦯‍➡️` |

All six buckets are reachable by real, registrable names — enumerated in
B_offchain_module O3, not assumed. `assertTonapiSafe()` refuses all three forms
client-side with `tonapi_length_48` / `tonapi_length_52` and a message that tells
the user to add or remove one emoji, which is a better experience than an
unexplained 400.

Note what checking three forms costs: a name is refused in **every** spelling if
**any** spelling is banned, so two more label lengths (44 and 48 bytes) are now
refused than would be if only the canonical form were gated. That is deliberate.
`.emj` is a spelling a user can type into a client that sends the typed string,
and a name that works under one suffix and 400s under another is worse to support
than a name that is consistently refused with a reason.

**Only five record categories are surfaced.** `next_resolver`, `wallet`
(`dns_smc_address`), `site`, `storage`, `picture`. A record in any other category
is invisible to tonapi and therefore to Tonkeeper, however correctly the chain
serves it.

**The one answer that produces a 500.** A full match whose result is an **empty
cell**: `dns.go:102-106` takes the full-match branch, unmarshals
`tlb.DNSRecordSet`, fails with "not enough bits", and returns that error **raw**
rather than wrapped in `ErrNotResolved`. Every other failure mode is a clean 404.
The contracts are built so that shape is unrepresentable — the `records == null`
arm returns before the category-0 arm can hand back an empty root, and deleting
the last record nulls the dict rather than leaving an empty one. A_contract_shape
T4 proves it, including by deleting the last record and re-probing.

**`resolved_bits` is an index into the caller's own buffer and the caller does
not bound it.** `dns.go:127` continues a partial resolution with
`dom[result.ResolvedBits/8:]` and **no length check**, so a resolver reporting
more bits than it was handed produces a Go slice-out-of-range **panic**, not an
error. A_contract_shape T5 checks `%8 == 0` and `bits/8 <= len(query)` across 20
answers at both hops.

---

## 8. VS-16, and why the client must fold before it hashes

**26.4% of the namespace cannot survive a conformant hostname pipeline** (R17-14,
over the 1,855 names its universe covered). Measured again this round with
`node:url` — ICU UTS-46, which is what browsers, curl and Go's `x/net/idna`
implement — over all **2,055** frozen sequences, so the survivor count is the
comparable figure rather than the percentage:

```
keep 1365   vsOnly 393   folded 29   rejZwj 248   rejOther 20
```

`keep: 1365` and `rejZwj: 248` reproduce R17-14 exactly; against the wider
2,055-sequence universe the damage rate is 33.6%. End to end, honest signer, no attacker:

```
canonical [260E FE0F 1F680]  -> bits=88  EQDXkWqcFFH0…  LIVE
typed     [260E      1F680]  -> bits=64  EQB6X6RynTMM…  alive=false
```

The router reports **RESOLVED** and hands the client an address with no code, so
the failure surfaces one hop later as "this wallet does not exist" rather than
"no such name".

The chain hashes the query bytes verbatim and cannot do otherwise. **The fold has
to happen client-side, on the way in.** `foldVs16()` strips every variation
selector and puts one back after every code point that is `Emoji` but not
`Emoji_Presentation` — idempotent, and it yields the RGI spelling, which is the
spelling the registrar hashed. It is pinned byte-for-byte against
`normalizeEmojiName().canonical` over the whole frozen table (O1).

`parseEmojiName()` also returns `hostnameRisk`, so a UI can warn a buyer *before*
they buy a name a browser address bar will destroy:

| risk | meaning | count |
|---|---|---|
| `vs16_stripped` | the required VS-16 is deleted | largest class |
| `zwj_rejected` | `domainToASCII` returns `""` | 248 |
| `std3_rejected` | `#`, `*` or a TAG code point | keycaps, subdivision flags |
| `nfkc_folded` | 🈁→ココ, 🈚→無, 🉐→得 | 13, enumerated |

It is a **warning, not a rejection**. Those names are registrable and resolve
correctly through our surfaces, tonapi, Tonkeeper and MyTonWallet; they break
only where something insists on treating a name as a hostname. Refusing to sell a
quarter of the namespace to defend a code path we do not control would be the
wrong trade.

*(The predicate deliberately does **not** report the fourteen emoji that this
ICU build rejects merely because it does not know them yet — 🛘 🪉 🪊 🪎 🪏 🪾 🫆
🫈 🫍 🫜 🫟 🫩 🫪 🫯. Those flip to safe as ICU catches up, and encoding a moving
target as permanent damage would make the answer differ between the user's
browser, the operator's Node and CI.)*

---

## 9. Files

| path | what it is |
|---|---|
| `integration/tonapi/emojiNames.ts` | the canonical name module: forms, VS-16 fold, byte gates, hex label hash. Zero dependencies. |
| `integration/tonapi/tonapiClient.ts` | the REST wrapper: canonicalises, gates, paces, batches, and models "not indexed" apart from "does not exist". Zero dependencies. |
| `integration/tonapi/zoneDescriptor.ts` | the MyTonWallet `TON_DNS_ZONES` entry (all three suffixes), the `DomainSuffixes` line and why only one suffix fits in it, the `ton-assets` object. |
| `integration/tonapi/patches/opentonapi-zone-alias.patch` | ask 1. |
| `integration/tonapi/patches/tongo-abi-emojiverse.xml` | ask 4. |
| `audit/round18/tonapi/A_contract_shape.spec.ts` | 15 assertions: the contract side is tonapi-shaped. |
| `audit/round18/tonapi/B_offchain_module.spec.ts` | 36 assertions: the module matches its authorities, and the artifacts match the code. |

Run: `npx vitest run --config audit/round18/tonapi/vitest.config.ts`

---

## 10. Deploy-day checklist

1. Deploy the collection. Substitute the real address into
   `zoneDescriptor.ts` → `EMOJI_COLLECTION_ADDRESS` (**one place**;
   `isZoneDeployed()` flips and the client stops refusing).
2. `SetContent` with `commonContent` ending in `/`, **before the first mint**.
3. `change_dns_record` on `emojiverse.ton`'s NFT item, pointing
   `dns_next_resolver` at the **collection** — not the resolver. (R12 reversed
   this; getting it wrong takes the whole zone dark, silently.)

   > **This step is a migration.** `emojiverse.ton` already points at the pre-R12
   > `emoji_resolver_v2` (`0:ff4142e8…04f5`) and `🧪🧪.emojiverse.ton` resolves
   > through it today in three production wallets. Before sending this message:
   > mint `🧪🧪` under the new collection, then prove the new path with two
   > read-only get-methods **at the collection's own address** —
   > `dnsresolve("<label>\0", cat)` must return `8 × len(label)` bits and
   > `0xba93 || <item>`, and the item must then answer `dnsresolve("\0", cat)`
   > with `0x9fd3 || <wallet>`. A `.ton` domain item hands down the remainder
   > with **no leading separator**, which is why the pre-flight query has none.
   > Keep the old record value; re-sending it is the rollback. Full checklist:
   > `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` § P1.

4. Mint one name. Confirm `GET /v2/dns/<that name>.emojiverse.ton/resolve`
   returns 200 with the right `wallet`. **Use a name minted under the new
   collection for this** — `/resolve` returns 200 for `🧪🧪` before *and* after
   the cutover, through two different contracts, so it cannot tell you the
   re-point landed.
5. Wait for the collection to be crawled. Confirm `verified: true` on
   `/v2/nfts/{item}`.
6. Open ask 1 (tonapi alias + the `DomainSuffixes` line, as two proposals).
7. Open ask 2 (MyTonWallet).
8. Open ask 3 (ton-assets / GetGems) — only once step 5 is green.
9. Optional: ask 4 (tongo ABI).

---

## 11. Client-side surfaces — what is founder-verified, and what that covers

Everything else in this document is read from source. This section is not: it is a
first-hand report of the product working, and it is the strongest evidence here.
It is also the narrowest, so the boundary matters more than the headline.

**Verified in use on mainnet, 2026-08-12 — `🧪🧪.emojiverse.ton` resolved and
funds were delivered:**

| surface | result | what it establishes |
|---|---|---|
| **Telegram Wallet (@wallet / TON Space)** | ✅ works | its resolver is generic, or at minimum `endsWith('.ton')`-based — **not** an anchored ASCII regex — and it follows a third-party `dns_next_resolver` delegation to a record in our contract |
| **Tonkeeper web app** | ✅ works | confirms the `seeIfInvalidDns` reading: no suffix allowlist |
| **Tonkeeper phone app** | ✅ works | no suffix or character-class gate on mobile either — the point that could not be read from source, since `tonkeeper/wallet` is not public |

**What this does not cover.** Do not let any of these be rounded up:

- **`.emoji` and `.emj`** — different suffixes, untested everywhere, still 404 on
  tonapi by design, still need the alias patch (which carries both). §1.
- **The `< 8` UTF-16 length gate** — `🧪🧪.emojiverse.ton` is 19 units, so the
  test could not have detected the gate. `☀.emoji` at 7 units is still expected
  to be rejected client-side, and `☀.emj` at 5 units more so: a shorter alias
  moves *into* that window, it does not escape it. `🚀🌙.emj` is exactly 8 and
  clears it, which is a margin no one should design against. §5 ask 1.
- **The NFT layer** — none of this touched an NFT. `emojiverse.ton` still
  delegates to the pre-R12 `emoji_resolver_v2` at `0:ff4142e8…04f5`, which serves
  `🧪🧪` from its own `names` dict and is **not a collection** (`interfaces: []`,
  `get_collection_data` → exit 11, `/v2/nfts/collections/…` → 404). Resolution
  working and the NFT surface existing are independent, and today only the first
  is true. §10 step 3.
- **Durability** — one build, one day, three closed clients, no changelogs.
  Re-test after updates rather than citing this indefinitely.
