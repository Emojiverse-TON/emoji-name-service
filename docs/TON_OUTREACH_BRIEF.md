# TON Ecosystem Outreach Brief — integrating the `.emoji` resolver

**Emoji Name Service · July 30, 2026**
Everything to say, to whom, in what order, with the evidence for each claim.

Every factual statement here was measured against mainnet or read out of the
relevant repository at the line cited. Where something is not determinable from
public sources it says so.

---

## 0. The thirty-second version

We run a TEP-81 DNS zone for emoji names. The launch path, `🚀🌙.emojiverse.ton`,
**already resolves through the config-#4 root on live mainnet with nobody's
cooperation** — verified: `GET tonapi.io/v2/dns/🧪🧪.emojiverse.ton/resolve` returns
a wallet address today.

So almost nothing we ask anyone for is about *resolution*. It is about **input
validation and display**: not rejecting the string, and recognising the NFT.

---

## 0b. THE CORRECTION THAT CHANGES THE ASK — read this before section 2

Earlier versions of this brief said the native `.emoji` zone was "a separate,
later, governance track". **That was wrong, and understating our own position.**

`.emoji` needs config param 4 only for clients that walk from the *canonical
root*. **A wallet with a zone table does not walk from the root at all** — it
matches the suffix itself, strips it, and calls `dnsresolve` on the address in its
own table. MyTonWallet's `getDnsDomainZone` is exactly this shape, and its `.ton`
row points at `EQC3dNlesg…`, the `.ton` **collection**, not the root.

**So for any zone-table wallet, `.emoji` is one table row. No root change, no TEP,
no validator vote, no permission from anyone.** Config #4 buys universality; it
buys nothing for a wallet that adds the row.

### It is not a theory — it delivers funds today

Verified 2026-07-31 on a private network against the current build, using a
forked OpenMask with **one line changed**:

```
typed  🚀🌙.emoji  into the send field
  ->  collection  dnsresolve("\0emoji\0🚀🌙\0")  bits=0x30 (48)  0xba93 next_resolver
  ->  resolver    dnsresolve("\0🚀🌙\0")          bits=80         0x9fd3 smc_address
  ->  1 TON arrived at the resolved address. Twice.
```

Both hops consume exactly their input; 48 + 80 = 128 = the full 16-byte query.
The trace above is toncenter's own `runGetMethod` output, not our test harness.

The **entire** client-side change in OpenMask was adding one suffix to one check:

```ts
if (toAddress.endsWith(".ton") || toAddress.endsWith(".t.me") || toAddress.endsWith(".emoji"))
```

Reproduce end to end in about five minutes: `scripts/deploy-localnet.ts`,
`scripts/localnet-name.ts`, `scripts/verify-send.ts`. **Offer the demo.** It is far
more persuasive than any argument in this document, and it costs a reviewer
nothing to watch.

### What to say now

> "You do not need to change your root, and we are not asking you to. Adding
> `.emoji` to your zone table is one row. Here is a wallet doing it, and here is
> the one line it took."

Config #4 (section 2, step 8) remains the long path to *universal* resolution and
is still worth pursuing. It is no longer a prerequisite for anything.

---

## 1. What we are, in the terms an integrator uses

| field | value |
|---|---|
| Zone suffix (launch) | `emojiverse.ton` |
| Zone suffix (future) | `emoji` |
| **Publish this address** | the **collection** — it answers `dnsresolve` |
| Records live in | a separate contract, reached via `dns_next_resolver` |
| `emojiverse.ton` owner | `0:d804a9fec1f92a3ba9760f93f7830d769f1890d66fe59558368f1560628f8218` |
| `emojiverse.ton` item | `0:cf2abd88f7b79976bfb9050a6d13c9aa1498548a0a37a8e4d4180db76e666fa2` |
| Categories served | `wallet`, `dns_next_resolver`, and any TEP-81 category |
| Name bounds | 2–7 emoji, ≤111 bytes, frozen allow-list of **1,333 code points / 722 sequences** (2,055 units), sha256 `ee0cd211…` |
| Machine-readable descriptor | `integration/emojiZone.ts` |

**Why one address.** Every third-party DNS zone the ecosystem recognises —
`.ton`, `.t.me`, `.vipx.ton`, `.grm`, GetGems Domains — is one contract that is
simultaneously the TEP-62 collection and the TEP-81 `dnsresolve` responder. Five
of five, no counter-example. We keep records separately for security, so our
collection answers `dnsresolve` with a delegating stub — exactly the pattern in
`dns-contract/func/nft-collection.fc:119`. One address satisfies both jobs, and
you do not have to care that there are two contracts behind it.

---

## 2. The order to approach people in

Cheapest and most public first. Each step is evidence for the next.

### Step 1 — `tonkeeper/ton-assets` · PR · **do this first**

The only fully public, documented, free, PR-based route in the ecosystem — **and
opentonapi fetches its output at runtime**, `pkg/config/config.go:37-39`:

```go
CollectionPath = "https://raw.githubusercontent.com/tonkeeper/ton-assets/main/collections.json"
```

Add `collections/Emojiverse.yaml`. Their manual: commit only to the YAML, never
the generated `.json`; the image must be a **direct link to an image file**, not a
webpage, and not via `ton.api`. Their own note: *"the verification process doesn't
require payment."* The Telegram Usernames collection is already in there as
`collections/TG.yaml` — copy its shape.

Risk ≈ zero. Feedback arrives in the PR.

### Step 2 — `catchain/address-book` · PR · same day

`source/community.yaml`, `type: nft_collection`, avatar in `avatars/`.
**Separately** message **t.me/faqbot** — their README is explicit that the address
book is *not* used in tonscan search: *"If you'd like to add your address into the
search, please leave a message here."*

Note tonscan already accepts our launch names today: `src/js/search.js:24` is
`input.length >= 8 && (input.endsWith('.ton') || input.endsWith('.t.me'))`.

### Step 3 — `tonkeeper/tonkeeper-web` · PR · before touching the API

Display-only, so the bar is low — and it is the one repo here with a real written
process. `CONTRIBUTING.md`: branch `feature/<desc>`, Conventional Commits, PR to
`main`. **Every PR auto-deploys a Cloudflare Pages preview**, so the reviewer *sees*
emoji names in the DNS tab without building anything.

The change is the exact shape of commit `18e59096` (2024-06-20, `siandreev`), which
added `GetGemsDnsCollectionAddress`: one exported const and one array entry in
`packages/uikit/src/components/nft/NftView.tsx`:

```ts
export const KnownNFTDnsCollections = [
    TonDnsRootCollectionAddress, TelegramNumbersCollectionAddress,
    TelegramUsernamesCollectionAddress, GetGemsDnsCollectionAddress
];
```

Be honest that this only enables the Domains **tab**. Link/Renew are gated
separately on tonapi's `dns` field — which is step 5.

Maintainer: **siandreev** (Sergey Andreev), owns the NFT/DNS code.

### Step 4 — GetGems verification · Telegram support bot · only when the numbers are real

The only published numeric bar in the ecosystem, and the upstream for Telegram
@wallet's collectible display (*"data about NFTs is sourced from the Getgems
platform"*, help.wallet.tg/article/85). Criteria:

1. original works
2. **trading volume > 10,000 TON** over time
3. **≥ 10 unique owners**
4. identical forgeries have appeared on chain

Process: support bot → *"I want to verify my collection"*. Up to 2 weeks. *"may be
denied without explanation"*. Treat as a post-traction milestone, never a launch
dependency.

### Step 5 — `tonkeeper/opentonapi` · issue, then a one-line PR · **the real prize**

One line in `pkg/references/dns.go` sets `NftItem.dns`, which flows to tonviewer,
Tonkeeper on every platform, and everything on `@ton-api/client`. It turns on
**reverse resolution** — the name shown next to an address.

There is no public process, so make it trivial. Frame it as an exact clone of
`eee98909` (2025-05-24, *"add vipx.ton"*):

```go
var DomainSuffixes = map[tongo.AccountID]string{
	RootDotTon:   ".ton",
	RootTelegram: "", //telegram use full domain
	ton.MustParseAccountID("0:d925…440"): ".dolboeb.t.me",
	ton.MustParseAccountID("0:561b…e6a"): ".vipx.ton",
	//ton.MustParseAccountID("0:e195…b17"): "", //gg
}
```

**Pre-empt the `//gg` question yourself.** That entry was born commented-out, in a
commit about something else, with no stated reason. Our reading — offer it as a
reading, invite correction — is that GetGems subdomains hang off *arbitrary* parent
`.ton` domains, so they have no single fixed suffix and are structurally
inexpressible in an `AccountID → suffix` map. `.vipx.ton` has a fixed suffix and was
added. **Ours has a fixed suffix.** We fit the shape that got merged, not the shape
that got disabled.

Maintainer: **Denis Subbotin** `<denis@subbot.in>` — 840 commits in opentonapi, and
author of all five commits this file has ever had. No CONTRIBUTING.md, no issue
templates; GitHub issues are the only door.

Bring: the merged ton-assets PR, traction numbers, the confusable policy.

### Step 6 — MyTonWallet · PR + Telegram together

**Not a one-line PR, and say so up front.** Two changes in `src/config.ts`:

1. the new `ALL_TON_DNS_ZONES` entry, and
2. a `baseFormat` regex that admits emoji — because **all four existing regexes are
   ASCII-only** (`/^([-\da-z]+\.){0,2}[-\da-z]{4,126}$/i`) and `getDnsDomainZone()`
   bails on `baseFormat.test(base)` *before* resolution is attempted.

Ours, validated in CI against all 2,055 frozen units (1,333 code points + 722 sequences):

```
/^[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}#*0-9]{1,80}$/u
```

**Two rows, not one.** `🚀🌙.emojiverse.ton` is matched by their existing `ton` row,
whose ASCII regex rejects it. `getDnsDomainZone` iterates suffixes in reverse to
prefer longer matches (their own `test.ton.vip` comment), so an `emojiverse.ton`
row wins cleanly. Add cases to `src/util/dns.test.ts`.

Set `isUnofficial: true` yourself and explain why: `IS_FEATURE_LIMITED = IS_TON_BRAND`,
so it keeps the zone out of the TON-Foundation-branded build. It is a build-flavour
filter, not a trust label — there is no audit or volume gate attached to it anywhere
in their code. Volunteering the conservative default removes their reason to hesitate.

Contact: **t.me/mysupport**, **t.me/mytonwalleten**. The repo is release-drop shaped
and PRs sit, so the Telegram ping matters.

### Step 7 — `toncenter/ton-index-worker` · issue, expectations low

There is **no zone allowlist mechanism at all**. `tondb-scanner/src/smc-interfaces/Tokens.cpp:320`
hardcodes two roots as compile-time constants and `process_domain_and_dns_data`
early-returns unless the NFT's collection address equals one. The suffix is
string-concatenated at line 502: `return s + ".ton";`

So this is not "add a row", it is "introduce an extensibility point", plus a full
re-index. Open an issue proposing a config-driven root list and offer the patch.
Maintainers: **dungeon-master-666** (Marat S), **kdimentionaltree**. `main` last
moved 2025-03-05.

Note their indexer calls `dnsresolve` and `get_domain` **on the item**, not the
collection — so this step also depends on our item work.

### Step 8 — TON Dev → TEP → config #4 · only after 1–6 have landed

TEP-1: *"Discuss your proposal with community first."* Float in **t.me/tondev_eng**,
then fork `ton-blockchain/TEPs`, copy `0000-template.md`, fill every section, PR.

Reviewers to target by name: **EmelyanenkoK (Kirill Emelyanenko)** and **Tolya
(`tolya-yanot`)** — the two listed authors of TEP-81; Tolya is the one who has
actually edited the file (`d1da90c`, 2023-12-20). **krigga** is the most active
recent merger.

The artifact is a **candidate successor root contract**: their current root plus one
comparison, three existing zones byte-identical, with a suite proving every current
name still resolves. The reviewer diffs three cells against code they already run.

Then config param 4 needs validator approval. Measured from mainnet: param 4 is
**not** in the critical list (param 10 = `-1001, -1000, 0, 1, 9, 10, 12, 14, 15, 16,
17, 32, 34, 36`), so it takes the normal path from param 11 — **win 2 of at most 6
rounds, max 5 losses, ≥ ~11.6 days stored**, each round needing **≥3/4 of validators
by stake weight**. Multi-quarter governance, not an integration task.

---

## 3. The objections, and the answers

### 3.1 "Emoji names are a phishing vector" — the one they will open with

This is not hypothetical hostility. It is TON's published position, on their own
site, **and it names a specific pair**. `dns.ton.org/about.html`:

> *"technically, a domain name could depict an emoji, but they're unavailable
> because a lot of them look the same — e.g., 😗 and 😙 — which scammers would use
> to trick unsuspecting users easily."*

And TEP-81's own Rationale:

> *"## Why only ASCII domains are allowed?
> If we support UTF-8, it would be possible to create domains which will look same,
> but still will be different domains (example.ton and ехаmрlе.ton)."*

**Answer, in this order:**

1. **😗, 😙 and 😚 are refused by our contract, in bytes, before anything is minted.**
   Survivor 😘. `contracts/emoji_registrar_v4.tolk`, exit code 450. Not a front-end
   warning — a throw. The example they published is one we already reject.
2. **The ASCII rule is `.ton` ZONE POLICY, not a protocol rule.** It lives in
   `dns-contract/func/dns-utils.fc:61` (`check_domain_string`), called from
   `nft-collection.fc` as `throw_unless(203, …)`. TEP-81 itself is UTF-8 and says so.
3. **TEP-81 explicitly contemplates what we are doing** — quote it back:
   > *"Note that a particular smart contract implementation may impose additional
   > name limits when creating subdomains (for example, to avoid similar characters
   > to protect against phishing). But the `dnsresolve` get-method must support the
   > domain names in the format described above."*

   We are not asking anyone to relax a rule. We are doing the thing the rule
   anticipates, and our `dnsresolve` is fully conformant.
4. **The chain refuses any codepoint that is not an emoji — including the exact
   example TEP-81's own Rationale gives.** TEP-81 objects to UTF-8 because
   *"example.ton and ехаmрlе.ton"* — a **Cyrillic** homograph. In our zone
   Cyrillic cannot be minted at all: `assertCanonicalName` carries a 41-range
   codepoint whitelist derived from the frozen table, and Latin, Cyrillic, Greek,
   Hebrew, Arabic, CJK, kana, Hangul, Devanagari, Thai and fullwidth forms are
   each refused in TVM with exit **462**, as are every invisible and bidi control
   (ZWSP, ZWNJ, BOM, LRM/RLM, LRO/RLO). `ехаmрlе` is not a name we could issue
   even with a compromised signing key.

   Stated honestly: this was **added in round 9, after we found it missing**. The
   contract had blocked skin tones and 63 look-alikes while never checking a
   codepoint was an emoji at all — `paypal` and `аррӏе` were mintable given a
   signature. We found it, closed it, and the regression suite drives all 2,055
   frozen units through the shipped bytecode to prove nothing legitimate was lost.
   We would rather hand you that story than have you find it.

5. **You do not have to reimplement the policy, and you must not read it off the
   chain either.** The name policy is the frozen off-chain normalizer
   (`normalization.ts` + `emoji-table.json`), fingerprinted by `policyHash()` on
   chain, applied byte-identically by the signer — vendor it and you cannot
   diverge from what will actually be issued. The registrar's
   `checkName(rawName, emojiCount)` get method is a chain-side **floor**, useful as
   a second opinion and not as the thing you gate a payment on: R30 measured it
   accepting 4,918 byte-spellings for 2,055 real names (2,863 invisible variants an
   honest signer refuses), and its walk exceeds a liteserver's 300,000-gas
   `client_method_gas_limit` on 546 of 1,744 legal ZWJ-heavy names. Both are written
   up with the numbers in `integration/README.md` §6.

6. **A frozen, enumerated allow-list** — 1,333 code points, 722 sequences, fingerprinted
   by `policyHash()` and locked one-way by `LockNormalizationPolicy()`. Never "emoji"
   as an open category.
7. **Skin tones rejected. VS-15 rejected. Zero-width and BOM rejected. VS-16
   canonicalised.** Each is one of SAC095's named risks, closed structurally.
8. **Two tiers, deliberately.** **63 emoji across 23 groups** blocked outright where the difference is
   mechanical and invisible at 16px (clock faces, mirrored moons, duplicate hearts,
   the kissing faces). Visibly distinct look-alikes — flags, 😀/😃 — stay registrable
   with a front-end warning, because blocking 🇷🇴 because 🇹🇩 exists is both arbitrary
   and politically absurd.

### 3.2 "ICANN says don't do this"

**Cite it before they do.** ICANN SSAC **SAC095** (2017), *"SSAC Advisory on the Use
of Emoji in Domain Names"*:

> *"SSAC recommends that the ICANN Board reject any TLD (root zone label) that
> includes emoji."*

Its named reasons and our status:

| SAC095 risk | our answer |
|---|---|
| ZWJ sequences rendering as their un-joined counterpart | enumerated allow-list; only listed sequences exist |
| Skin-tone modifiers | rejected on chain |
| Cross-platform rendering divergence | render audit drove the BLOCKED tier; confusables blocked, not warned |
| Screen-reader accessibility | acknowledged, not solved — say so |

Also true and worth saying: emoji are disallowed under IDNA2008, TON DNS is not
IDNA, and we are not asking for an ICANN TLD.

### 3.3 "A TLD could collide with a real internet domain"

Pre-empt and dismiss. From `test.ton.org/DNS-HOWTO.txt`:

> *"it is a bad idea to define first-level domains coinciding with first-level
> domains already existing in the Internet, such as `.com` or `.to`, because one
> could then register a TON domain `google.com`, deploy a TON site there… and steal
> `google.com` cookies."*

`.emoji` is not a delegated gTLD. And the same document says:

> *"Currently, only domains ending in `.ton` are recognized as valid TON DNS
> domains. **This could change in the future.**"*

### 3.4 "Why should we carry an unofficial zone?"

Don't argue deserving. Point at what they already did: `.vipx.ton` and
`.dolboeb.t.me` are in tonapi; `.vip` and `.grm` are in MyTonWallet; GetGems
Domains is in Tonkeeper. None arrived by external request. **Make the change so
small and so pre-verified that it lands the way `eee98909` did.**

---

## 4. Reference index — official TON code and documents

### The standard
- **TEP-81 — TON DNS Standard.** `ton-blockchain/TEPs/text/0081-dns-standard.md`.
  Authors EmelyanenkoK, Tolya. Defines config #4, `dnsresolve(subdomain, category)`,
  the `\0`-separated reversed internal name, `resolved_bits` semantics, and the
  delegation of name policy to the zone contract.
- **TEP-62 (NFT), TEP-64 (content), TEP-66 (royalty)** — what makes a name an NFT.
- **TEP-1 — TEP lifecycle.** The submission and review process.
- No interface-detection TEP exists. There is **no** `supported_interfaces` on TON.

### The reference contracts
- **`ton-blockchain/dns-contract`** — *"Smart contracts of '.ton' zone."*
  - `func/nft-collection.fc:119` — the collection's `dnsresolve`. **The pattern our
    collection stub mirrors.**
  - `func/nft-item.fc` — the domain item: `dnsresolve`, `get_domain`, `get_editor`,
    `get_last_fill_up_time`, and `change_dns_record` (op `0x4eb1f0f9`).
  - `func/dns-utils.fc:61` — `check_domain_string`, the ASCII rule. Zone policy.
- **`ton-blockchain/ton`**
  - `crypto/smartcont/dns-manual-code.fc` — a prefix-dictionary DNS resolver with an
    owner key. *Not* what mainnet's root runs.
  - `crypto/smartcont/config-code.fc` — config-parameter voting.
- **`ton-blockchain/telemint`** — `nft-collection.fc` / `nft-item.fc`, the Fragment
  username contracts behind the `t.me` zone, plus `-no-dns` variants.

### The mainnet root, as measured
- config #4 = `Ef_lZ1T4NCb2mwkme9h2rJfESCE0W34ma9lWp7-_uY3zXDvq` (masterchain).
- Storage is **three addresses**, 801 bits. No dictionary, no owner key, no setter;
  `recv_internal` drops everything. **Immutable.**
- Three zones, hardcoded: `ton\0` → 24 bits; `me\0t\0` → 32 bits; `ton\0www\0` → 56 bits.
  Everything else returns 0 = lookup failed.
- Zone resolvers leave the trailing `\0`; the terminal item eats it and hands the
  remainder bare. Both shapes occur in one chain.
- Replicated offline in `tests/fixtures/mainnetDns.ts` + `tests/MainnetDnsChain.spec.ts`;
  readable trace via `scripts/mainnet-dns-walk.ts`.

### Client and indexer code that decides whether we exist
| what | where |
|---|---|
| tonapi forward resolve | `opentonapi/pkg/api/dns_handlers.go` — no suffix check; root from `config.DnsRootAddr()` |
| tonapi reverse map | `opentonapi/pkg/references/dns.go` — `DomainSuffixes`, keyed by collection |
| tonapi asset feed | `opentonapi/pkg/config/config.go:37` → `tonkeeper/ton-assets` |
| tongo TEP-81 walker | `tongo/contract/dns/dns.go` — takes a root address |
| tongo interface detection | `tongo/abi/inspect.go` — code-hash then get-method; **cannot detect `dns`** (it takes arguments) |
| Tonkeeper input gate | `tonkeeper-web/packages/uikit/src/components/transfer/RecipientView.tsx:63` — **length only** |
| Tonkeeper DNS tab | `packages/uikit/src/components/nft/NftView.tsx` — `KnownNFTDnsCollections` |
| MyTonWallet zones | `src/config.ts` — `ALL_TON_DNS_ZONES` |
| MyTonWallet resolve | `src/api/chains/ton/address.ts` — never reads config #4 |
| MyTonWallet encode | `src/api/chains/ton/util/dns.ts` — prepends `\0`, ported from tonweb |
| toncenter indexer | `ton-index-worker/tondb-scanner/src/smc-interfaces/Tokens.cpp:320` |
| toncenter interfaces | `ton-indexer/ton-index-go/index/detect/interfaces.go:119` — probes the `dnsresolve` method id |
| tonweb | `src/contract/dns/Dns.js`, `DnsUtils.js` — no suffix check, root is a parameter |

### Two limits that bite
- **tonapi rejects a domain name over 127 BYTES** (`dns_handlers.go`; Go `len()` is
  bytes). Our 111 + `.emojiverse.ton` = **126**. One byte of margin, asserted in
  `tests/IntegrationDescriptor.spec.ts`.
- **Tonkeeper drops anything under 8 UTF-16 units** before any network call. BMP
  pictographics (☀ ☂ ☎ ⚡) are one unit. Under `.emojiverse.ton` nothing is at risk —
  another reason the canonical external form is always the FQDN.

### Our artifacts to hand over
- `integration/emojiZone.ts` — the descriptor: suffixes, address, regex, categories.
- `integration/README.md` — drop-in snippets per target.
- `wrappers/tonDnsClient.ts` — ~120 lines, one dependency, no emoji-specific code.
- `scripts/mainnet-dns-walk.ts` — walks the real root offline; a reviewer can verify
  in 60 seconds with no node.
- `docs/ROOT_STRATEGY.md` — the measured root, and why `.emoji` is a later track.

---

## 5. Have these in hand before you send anything

1. `emojiverse.ton` owned, `dns_next_resolver` set, live. **Done** — owner
   `0:d804a9fe…8218`, expiring 2027-07-25.
2. Mainnet deploy of the current build, with the collection answering `dnsresolve`.
3. A one-page **Confusable Policy** that answers 😗/😙 by name and cites SAC095 first.
4. A public repo a reviewer can clone and run offline in 60 seconds.
5. Traction. GetGems' >10,000 TON / ≥10 owners is the only published number in the
   ecosystem — treat it as the de facto bar even for asks that never touch GetGems.
6. A third-party audit. Nobody publishes a requirement for one, but it is the
   cheapest way to make a maintainer's decision easy.

---

## 6. Things to say plainly, and things not to claim

**Say:**
- `.emojiverse.ton` resolves today; the ask is display and input validation.
- Our zone contract enforces its own name policy on chain — TEP-81 anticipates it.
- The exact pair TON published is blocked, in bytes, with an exit code.
- The change we want is the same shape as one already merged.

**Do not claim:**
- That `.t.me` proves you can ship a TLD without the root. It does not — `t.me` is a
  hardcoded zone in the root, a peer of `.ton`.
- That TON Space runs on Tonkeeper's stack. No public source supports it; it is
  operated by The Open Platform and takes NFT data from GetGems.
- That `isUnofficial: false` is achievable before config #4 changes.
- That emoji solve accessibility. They do not. Concede it.
