# Ecosystem adoption playbook

Who to reach, what to ask for, what to push where, and in what order.
Every name, repo path, channel and criterion below was verified from source or from the
organisation's own published pages — except where a claim is marked **founder-verified**, meaning
a first-hand report of the product working in a client whose source is not public. Where something
is inferred or unconfirmed it says so.

**Last verified: 2026-08-13.** The TOP/Tonkeeper leadership change is twelve days old — re-check
the people section before sending anything, it is the part most likely to have moved.

> **2026-08-13 correction — GRAM WALLET LAUNCHED, IT IS A MyTonWallet WHITE-LABEL, AND IT
> PROMOTES ASK 3 TO THE TOP OF THIS DOCUMENT.**
>
> Verified at source, not inferred from branding. Gram Wallet — Telegram's official
> non-custodial wallet, announced by Durov, targeting 1B+ users — is built from
> `mytonwallet-org/mytonwallet` behind the `IS_GRAM_WALLET` build flag
> (`npm run gram:build:production`), with an iOS scheme `GramWallet.xcscheme` and an Android
> flavour `gram` → `io.gramwallet.app`. Anyway Labs FZCO / My Wallet Apps Ltd. ships both apps;
> they share a support desk (`t.me/mysupport`) and a TonConnect bridge
> (`tonconnectbridge.mytonwallet.org`). `wallet.ton.org` is now Gram Wallet Web. `IS_GRAM_WALLET`
> first appears 2026-04-29 (v4.9.0).
>
> **`🚀🌙.emojiverse.ton` does not resolve there**, for the same reason it does not resolve in
> MyTonWallet: the `[-\da-z]` `baseFormat`. It is rejected as a malformed *address* before any
> RPC, so the user sees **"Invalid receiver address format"**, not "domain not found".
>
> **Three claims in this document were wrong.** They are corrected in place below, with the old
> text quoted rather than deleted: (a) `isUnofficial: true` does **not** exclude the zone from the
> App Store build — ask 3; (b) the MyTonWallet ask is **four files, not one** — ask 3; (c) ask 3
> was ranked mid-tier and belongs first.

> **2026-08-12 correction — the @wallet question is answered, and it changes ask 7.**
> `🧪🧪.emojiverse.ton` resolves and delivers funds on **Telegram Wallet (@wallet), the Tonkeeper
> web app and the Tonkeeper phone app** — **founder-verified in use on mainnet**, corroborated by
> `STATUS.md`. Everything below that said "genuinely unknown, run a five-minute test first" has
> been rewritten: the test has been run. **Scope: `.emojiverse.ton` only.** It says nothing about
> `.emoji`, which still 404s and still needs ask 2.
>
> Note the two findings do not overlap: @wallet (Telegram Wallet / TON Space, operated by TOP) and
> Gram Wallet (Anyway Labs, MyTonWallet code) are **different products**. One works today; the
> other needs ask 3.

---

## The one-page version

| # | Ask | Who | Where | Gated on | Effort | Payoff |
|---|---|---|---|---|---|---|
| 0 | **Re-point `emojiverse.ton` → the collection** *(a migration, not a greenfield step — see P1)* | you | your own deploy | re-mined salt | — | **everything below** |
| **3** | **Zone entry — a cross-platform consistency bug fix** | **MyTonWallet + Gram Wallet** | `MyTonWalletOrg/MyTonWallet` PR | P0–P3 | **4 files** | **both name forms in MTW *and* Telegram's official wallet, + auto-verified collection** |
| 1 | Collection listing | Tonkeeper | `tonkeeper/ton-assets` PR | P0–P4 | 1 YAML | `trust: whitelist`, verified badge |
| 2 | `ZoneAliases` (`.emoji` resolves) | @domikedos / @hsslbchtop | `tonkeeper/opentonapi` PR + t.me/tonapitech | P0–P3 | patch written | `.emoji` in tonviewer + Tonkeeper |
| 3b | `getDomains` server-side entry *(expiry + renewal UI)* | Anyway Labs | not a PR — their server | ask 3 landed | conversation | `isRenewable` stops being inert |
| 4 | ABI schema | same as 2 | `tonkeeper/tongo` PR | P0 | XML written | calls stop rendering as `0x…` |
| 5 | `DomainSuffixes` | same as 2 | separate PR, same repo | ask 2 landed | 1 line | backresolve + name as NFT title |
| 6 | Collection verification | GetGems | `@nfton_bot` | 10k GRAM volume | conversation | indirect @wallet lever |
| 7 | @wallet / TON Space — **`.emojiverse.ton` already resolves there** | TOP | no technical path exists | traction | relationship | `.emoji` short form + collectibles display |

**Do 3 first, then 1, 2 and 4 in the same week. 3b after 3. 5 after 2 lands. 6 and 7 are
post-traction — do not sequence on them.**

**Why ask 3 moved to the top.** It was ranked mid-tier on the reading that it reached one
independent wallet for nine lines of config. All three inputs to that ranking were wrong:
it reaches **two** wallets, one of which is Telegram's official non-custodial wallet; it costs
**four files**, not one; and it **auto-verifies our collection** as a side effect
(`VERIFIED_TON_COLLECTIONS`, below), which is a payoff asks 1 and 6 were sequenced to buy.
It is also the only ask that covers `.emoji` **and** `.emojiverse.ton` from a single entry.

**What changed in ask 7, and why.** It used to read "no technical path exists → largest surface on
TON," on the reading that whether @wallet would accept an emoji name was undiscoverable. It is now
known to accept `.emojiverse.ton` (founder-verified). So ask 7 is no longer a gate on *reaching
Telegram users at all* — it is an ask for the two things the working test does **not** deliver: the
short `.emoji` spelling and collectibles display. That is a smaller ask against a surface you can
already use, which is a better position than the one this table described yesterday.

---

## Prerequisites — nothing below works until these are true

This is the part most adoption plans skip, and it is why they stall. Every ask in this document
assumes a reviewer can click a link and see a working thing.

**P0 — Re-mine the vanity salt and deploy.** Three of the four contract hashes moved in R18,
again in R20 and again in R21, two of the four moved again in R22, and **the same two moved
again in R23**. R20's `ItemStorage` gained a `label` field mirrored in `ItemInitState`, so
**item addresses moved, not just code**. (R21 is code only; R22 and R23 are two constants each
— but the item code hash still feeds every item address.)
The salt must be re-mined before the first mainnet mint. Current build, **verified against a
fresh compile on 2026-08-15** (`npm run verify:hashes`, Tolk 1.4.2, 4/4 match):

```
registrar   684350F263ED6161   (R24 round two: was AC1092413F566DA3, itself R24 round one over BFA6D6F4191F568C)
collection  83BF3A15E5CC2C9E   (R24-4 AnnounceMinter: was 6AF661032059E9A7)
item        4C003EEAD3783C52   (UNCHANGED since R23 — R24 did not move it)
resolver    7BFE19CF5355A12E   (UNCHANGED since R23)
```

> **R24 did NOT re-trigger the re-mine.** The item code hash is the input to every
> item address, and R24 touched the item only in comments (R24-3's stale-comment
> sweep), so the salt situation is exactly what R23 left. The registrar moved
> twice inside R24 — round two is R24-7 (delete the orphaned `Auction.policyHash`,
> which is what keeps the auction dict leaf under its 1023-bit ceiling once a
> large bid lands), R24-5b (the cell-headroom guard moves off `Reveal` onto
> `StartAuction`), R24-6b (the permissionless `CancelAuction` refunds instead of
> confiscating) and R24-4b (`CancelNftCollection`, so a staged collection pointer
> can be retracted).

> **This block was one round stale** — it carried the R22 pair (`46B217DE3E706844` /
> `49C95BD48490DA65`). Recorded rather than silently swapped, because P0 is the only step where a
> stale hash is *unrecoverable*: mine a salt against it and every item address in the namespace is
> wrong. Cross-check against `INTEGRATION_READINESS.md` and `README_BACKEND.md`, which were both
> already on the R23 set, and re-run `npm run verify:hashes` on the day you mine.

One integrator-visible consequence of R22: an issuance's `opsBudgetRegister` rises 0.404 →
**0.538** with no resolvers wired, and a minted or freshly bought item holds **0.48** rather
than 0.36. R23 then raised `REGISTER_COMPUTE_PER_BYTE` 0.002 → 0.003, so the number an integrator
actually quotes rises a further 0.001 per name byte (0.562 for the common two-emoji case).
Quote the budget from the `registerOpsBudget` getter, never from a constant.

**P1 — Re-point `emojiverse.ton`'s `dns_next_resolver` at the NFT collection. This is the gate —
and it is a MIGRATION OF A LIVE, WORKING PRODUCTION SURFACE, not a greenfield wiring step.**
It currently points at `0:ff4142e8c1a850d410cb886346dedadf28a9d833af15465003ee565ad09c04f5`, the
old single-contract `emoji_resolver_v2` stood up for `docs/PRELAUNCH_RESOLVER_CHECK.md`. Measured
against live tonapi: that address returns `interfaces: []`, `get_methods: ["dnsresolve"]`,
`get_collection_data` → **exit 11**, and `GET /v2/nfts/collections/0:ff4142e8…` → **404**.

### Two things are true at once. Hold both.

**1 · Resolution works in production today, through the legacy resolver.**
`🧪🧪.emojiverse.ton` resolves and delivers funds on **Telegram Wallet, the Tonkeeper web app and
the Tonkeeper phone app** (founder-verified, mainnet). It works because
`emoji_resolver_v2` is a self-contained TEP-81 responder holding its *own* per-name records dict
(`contracts/emoji_resolver_v2.tolk:503`, `storage.names`), and `🧪🧪` was written into it by hand
at step 3 of the pre-launch check. Nothing about that name touches the collection, the registrar
or any NFT item.

**2 · The entire NFT surface does not exist, because that contract is not a collection and never
was.** `interfaces: []` / exit 11 / 404 are not an indexing lag; there is nothing there to index.
Until the collection is the delegate, asks 1, 3, 5 and 6 have nothing to point at, and a reviewer
who checks will see a 404.

Verified against the repo, not just against tonapi: `scripts/deployPlan.ts` ships `resolvers: []`
and deploys the legacy resolver only behind an explicitly default-**false** flag;
`contracts/emoji_nft_collection.tolk:1331` is a pure router (label → `sha256(label)` → the item
address, returned as `dns_next_resolver`, reading no records of its own);
`docs/ROOT_STRATEGY.md` § "`.emojiverse.ton` — works today" and `README_BACKEND.md` § "Before
mainnet" item 4 both already say the delegation target must be the **collection**.
So `/resolve` is currently served by a contract that no NFT endpoint will ever recognise, and the
two halves are decoupled exactly as described.

### The cutover — what breaks, and the pre-flight before you send it

**The regression is concrete, not theoretical: the moment you re-point, `🧪🧪.emojiverse.ton`
stops resolving** — in all three wallets it works in today — unless `🧪🧪` has first been minted
under the new collection. The collection derives the item address from `sha256(label)` and
delegates to it *whether or not that item has ever been deployed*, so an unminted name resolves
one hop further and then dies at "get method on non-active contract". That is the same failure the
mainnet walk records for `durov.t.me` (`mainnet-dns-walk-trace.txt` § 3). To a wallet it looks
like the name is gone.

Three other ways the same message can take the zone dark, all of them silent:

- **The collection address is wrong** — item addresses moved again in R20 (`ItemStorage` gained
  `label`, mirrored into `ItemInitState`), which moves the collection address for a given salt and
  every item under it a second time. Re-point at a stale mined address and every name is dead.
- **The record body is wrong** — `dns_next_resolver` is tag `0xba93` followed by the address. A
  `0x9fd3` (`dns_smc_address`) body, or a bare address, resolves to nothing.
- **You point at the resolver again out of habit.** R12 inverted this target. A freshly deployed
  `emoji_resolver_v2` has an empty `names` dict and returns `resolved_bits = 0` for every name in
  the zone (`docs/LAUNCH_READINESS.md` deploy step 1, preflight `D-1`).

**Pre-flight — drive the collection's own `dnsresolve` before you touch the root.** This is the
whole point: the collection can be tested at its own address, with read-only get-methods, with
`emojiverse.ton` still pointing at the legacy resolver and every live name still working.

`emojiverse.ton` is a `.ton` **domain item**, so it hands the next hop the remainder with **no
leading separator** — `"<label>\0"`. That is the exact query to send:

```
# hop A — the collection must route the label to the item
dnsresolve( slice = <label utf-8 bytes> || 0x00 , category = 0xe8d4…3b1b )
  expect: resolved_bits == 8 * len(label bytes)         # separator NOT consumed
          cell         == 0xba93 || <item address>
          item address == get_nft_address_by_index( sha256(label) )   # same number, two ways

# hop B — the item must answer for itself
dnsresolve( slice = 0x00 , category = 0xe8d4…3b1b )   @ the address hop A returned
  expect: resolved_bits == 8
          cell         == 0x9fd3 || <the holder's wallet>
```

For `🧪🧪` those args are, concretely — `args[0]` a hex BOC, `args[1]` the category:

```
label bytes   f09fa7aaf09fa7aa00                                       (9 bytes)
args[0] BOC   b5ee9c7241010101000b000012f09fa7aaf09fa7aa0066381f08
args[1]       0xe8d44050873dba865aa7c170ab4cce64d90839a34dcfd6cf71d14e0205443b1b
expect hop A  resolved_bits = 64   (8 label bytes; the trailing \0 is left for the item)
sha256(label) 0x6d5f4d857cbfe8278fd17ebd0bf723a9da1e386c86d1272c0c1983dcc899c91b
```

Two ways to run it, neither needing a patch or a root change:

- **Any lite-client / toncenter `runMethod`** — the shape `scripts/verify-send.ts` already uses
  (`{ type: 'slice', cell }`, `{ type: 'int', value }`).
- **Production tonapi, unmodified:** `GET /v2/blockchain/accounts/{collection}/methods/dnsresolve
  ?args=<hex BOC>&args=0x<category>`. `stringToTVMStackRecord` (`opentonapi/pkg/api/converters.go:291`)
  takes a bare hex BOC as a cell-slice arg and a `0x…` string as an int. *(Source-verified against
  the local `opentonapi` checkout; not live-tested.)*

**Cutover checklist — in this order.**

> **Steps 4-7 are now a script: `scripts/zone-cutover.ts`** (`status` | `preflight` | `cutover` |
> `rollback`). It refuses to send unless the parent's code hash is the mainnet `.ton` domain item's,
> the sending mnemonic derives the item's actual owner under v4 **or** v5R1, and hops A and B are
> green for the probe name; it echoes the rollback token *before* anything is sent, and re-reads the
> parent afterwards rather than trusting the seqno. There is deliberately no override flag — every
> guard corresponds to a condition under which the cutover is known to break live resolution. The
> message it builds is the one asserted against real mainnet `.ton` bytecode in
> `tests/MainnetDnsChain.spec.ts` §5, which also rehearses the five-hop success, the unminted-name
> regression, the minted-but-recordless case, and the rollback.
>
> **§5 measured one thing this document got wrong.** A name that IS minted but carries no wallet
> record answers `resolvedBits = 8` — fully consumed, "I am authoritative for this name" — and
> returns no record cell. It does **not** answer 0. Every hop count is right, the walk terminates
> cleanly, and the holder cannot be paid. So step 4 below must check the record *tag*, not the bit
> count, and any health check written against hop counts will call that state green.

1. ☐ Salt re-mined against the R20 hashes (P0). Collection address recomputed, not remembered.
2. ☐ Collection deployed; `SetContent` done **before** the first mint; `SetNftCollection` sent to
   the registrar (preflight `C-1`); `minter` matches (`C-2`); `resolverCount() == 0` (`D-1`).
3. ☐ **Mint `🧪🧪` — the name that is live in three wallets — plus your reviewer names, under the
   new collection, first.** This is the step that turns a regression into a no-op.
4. ☐ Hops A and B above return the expected values **at the collection's own address**, for `🧪🧪`
   and for one freshly minted name. Save the transcript.
5. ☐ Record the current `dns_next_resolver` value off the `emojiverse.ton` item verbatim — this is
   your rollback token. It is `0xba93 || 0:ff4142e8c1a850d410cb886346dedadf28a9d833af15465003ee565ad09c04f5`.
6. ☐ Send `change_dns_record` to the `emojiverse.ton` **item**: key `sha256("dns_next_resolver")`,
   value `0xba93 || <collection>`, ~0.05 GRAM.
7. ☐ Within one block: walk `🧪🧪.emojiverse.ton` from the config-#4 root
   (`wrappers/tonDnsClient.ts` / `scripts/mainnet-dns-walk.ts`) and confirm it lands on the same
   wallet address as before. **Expect five hops, not four** — root → `.ton` collection →
   `emojiverse.ton` item → **our collection** → the name's item. The collection is a new
   intermediate; a walk that still terminates in four has not re-pointed.
8. ☐ Re-test the three wallets by hand — Telegram Wallet, Tonkeeper web, Tonkeeper phone. These
   are the surfaces the founder verified; they are the ones a regression would be measured in.
9. ☐ Only then: `LockHandover()`, and only then file asks 1/3/5/6.

**Rollback.** Re-send `change_dns_record` with the value saved in step 5, pointing back at
`0:ff4142e8…04f5`. The legacy resolver's `names` dict is untouched by anything above, so `🧪🧪`
resumes resolving as soon as the record lands. One message, one hop, no state to unwind — which is
why step 5 is not optional. Note the one-way door nearby: **do not `LockHandover()` until after
step 8**, and never `AddResolver` (it re-creates the ~16k shared-state ceiling and a split brain).

**P2 — Mint a handful of real names**, including one repaired via `AdoptItem`, so every reviewer
link resolves to something.

**P3 — Verify end to end, and keep the transcript.** These four calls are your evidence pack:

```
GET /v2/dns/<name>.emojiverse.ton/resolve          → 200 + wallet record
GET /v2/nfts/collections/<collection>              → 200
GET /v2/nfts/collections/<collection>/items        → your names
GET /v2/nfts/<item>                                → verified: true
```

`verified` is the one that matters — it is computed by calling `get_nft_address_by_index(index)`
on the collection and requiring it to equal the item's own address, and **`trust: whitelist` in
ask 1 requires `verified: true` as well as the allowlist entry.**

> **The first of those four calls is a trap, post-P1.** `/resolve` returns 200 today *through the
> legacy resolver*, and will return 200 again after the cutover *through the collection* — same
> status code, different contract. A green `/resolve` is therefore not evidence that P1 landed.
> The three NFT calls are; so is hop A of the pre-flight above, which names the collection
> explicitly.

**P4 — Metadata live on plain HTTPS.** tonapi's fetcher: 10-second timeout, http/https only,
**no `ipfs://` scheme support**, final status must be <300 (redirects followed, ≤10). CORS is
irrelevant — it is a server-side Go fetch. Collection metadata is cached 10 minutes.

**P5 — Substitute the real collection address** in `integration/tonapi/zoneDescriptor.ts`. It
ships a deliberately invalid placeholder (`EQ______…DEPLOY`) so every consumer fails loudly
rather than resolving against a stub. One edit; `emojiZone.ts`, `tonapiClient.ts` and both
patches read it from there.

---

## The people

**Verified from two independent Tonkeeper-issued sources (Jan 2025):** Oleg Andreev is CEO of
Tonkeeper Group; Oleg Illarionov is CTO; Denis Subbotin is "Tech Lead and Architect of TonAPI".

**Three cautions before you use any of that in writing:**

1. **TOP (The Open Platform) announced on 1 August 2026 that it "assumed operational leadership
   of Tonkeeper."** Maintainers now commit from `@top.team` addresses. No departure has been
   announced and no replacement named — but do not put a title in an email dated this month.
   Write "Tonkeeper", not "CEO of Tonkeeper".
2. **There are two Olegs.** Andreev (CEO) and Illarionov (CTO). Easy and costly to confuse.
3. **A CEO is the wrong recipient for a DNS resolver map entry.** Going over the maintainers'
   heads on a 40-line patch reads as not having read the repo.

### Who actually merges this code

| Person | GitHub | Why they matter | Verified from |
|---|---|---|---|
| **Pavel Levchenko** | `@domikedos` | **Current gatekeeper.** Most merges in both repos since Jan 2026; biggest recent editor of `pkg/references/` (12 of 19 commits since 2025-06); authored a name-policy change to `dns_handlers.go` himself | git log / blame |
| **Alexander Hasselbach** | `@hsslbchtop` | **Owns the DNS code today.** Every 2026 commit to `tongo/contract/dns/` is his, plus the last substantive `dns_handlers.go` change | git log |
| **Denis Subbotin** | `@mr-tron` | **Your precedent.** Personally made *both* existing third-party zone entries; all five commits ever to `pkg/references/dns.go` are his. But activity dropped sharply — last opentonapi commit Jan 2026 | git blame |
| Mikhail Alpinskiy | — | Highest-volume committer Jul–Aug 2026 | git log |

**Cite Denis's precedent; address Pavel and Alexander.** Do not ping Denis first.

### Published channels — use these, not anything else

| Channel | For |
|---|---|
| **`t.me/tonapitech`** | TonAPI Tech chat, linked from tonapi.io. **Your first stop.** |
| **`t.me/tongo_lib`** | tongo chat, from its README: *"Don't be afraid if you see only russians — we welcome any english speakers too."* Best venue for a DNS-walk conversation. |
| `github.com/tonkeeper/opentonapi` issues + PRs | the code |
| `github.com/tonkeeper/tonapi/issues` | hosted-service issues |
| `t.me/ton_console_bot` | Ton Console support |
| ~~`support@tonkeeper.com`~~, ~~`t.me/tonkeeper`~~ | **end-user support — wrong channel, don't** |

`denis@subbot.in` appears in the git log. **It is a commit address, not a published contact
channel.** Cold-emailing it would land badly.

There is **no** partnerships form, **no** devrel email, and `tonkeeper.com/developers` is a 404.
There is **no documented process for requesting a DNS zone** anywhere — both existing third-party
zones went in as direct commits. You are asking for a precedent-following favour, not filing a
form. Write accordingly.

### Entities, for the record

| Thing | Legal entity |
|---|---|
| tonapi.io | **Scalable Data Solutions Inc**, RAK DAO, UAE (reg 01010497) |
| Tonkeeper wallet + tonviewer | **Ton Apps UK Ltd**, England & Wales (reg 15224414) |
| Operational leadership | **TOP (The Open Platform)** since 2026-08-01 |
| TON Foundation | **not involved in either** |

---

## Ask 1 — Tonkeeper `ton-assets` collection listing

**Do this first.** It is the only ask with a documented process, it is explicitly free, it is
independent of every other ask, and a merged PR in their org is credibility for asks 2 and 4.

- **Repo:** `github.com/tonkeeper/ton-assets`
- **What:** fork → add `collections/<name>.yaml` → PR. Edit only `accounts/`, `collections/` or
  `jettons/`; **never the generated `.json`.**
- **Their words:** *"the verification process doesn't require payment"* and *"Your request will
  be reviewed by the team in the order. Any additional questions and the decision regarding your
  request will be provided directly in your PR."*
- **Scale:** only ~46 collections listed. The "Telegram usernames" collection is already there.

```yaml
name: "Emoji Name Service"
description: "Emoji domain names on TON. <name>.emojiverse.ton resolves to a wallet via TEP-81."
image: "https://<your-cdn>/collection-logo.png"   # direct file URL
address: EQ...                                     # the deployed collection
websites:
  - "https://emojiverse.<tld>"
social:
  - "https://x.com/<handle>"
  - "https://t.me/<channel>"
```

**The one documented trap:** the README explicitly says *avoid using ton.api in the image link*.
Use your own CDN, direct to the file, not a webpage.

**Payoff:** `approved_by: ["tonkeeper"]`. Combined with `verified: true` (P3) that yields
`trust: "whitelist"`. Without it you are `graylist` forever, **and Tonkeeper visually
de-emphasises graylist items** — measured live on `vipx.ton`, a fully standard third-party DNS
collection sitting at `approved_by: []`, `trust: "graylist"`.

---

## Ask 2 — tonapi `ZoneAliases`: make `.emoji` resolve

**This is the `.emoji` unlock, and it is the one that needs the most careful framing.**

- **Repo:** `github.com/tonkeeper/opentonapi`
- **Artifact:** `integration/tonapi/patches/opentonapi-zone-alias.patch` — 253 lines, applies
  cleanly to upstream `master`, gofmt-clean, includes 3 Go table tests.
- **Files:** `pkg/references/dns.go` (the map), `pkg/api/dns_converters.go` (`applyZoneAlias`),
  `pkg/api/dns_handlers.go` (one call in `DnsResolve`), + `dns_converters_test.go`.

### The four things to lead with, in order

1. **It already works, one form of it.** `GET /v2/dns/🚀🌙.emojiverse.ton/resolve` returns **200
   on production tonapi today.** You are not asking them to support a new thing; you are asking
   for a shorter spelling of a thing that works.
2. **The security property — this is the argument that carries it.** An alias entry **cannot
   point the resolver at an arbitrary contract.** The table holds no address; both sides are
   strings; the rewrite fires only on input that currently 404s; the walk still starts at
   blockchain config param 4. That is strictly safer than a per-zone root-override table, which
   is the design MyTonWallet ships. Say this explicitly — it pre-empts the obvious objection.
3. **Precedent.** `pkg/references/dns.go` already carries `.dolboeb.t.me` and `.vipx.ton`. Two of
   the four entries are third-party. This is the same kind of entry, one level up.
4. **No client change needed.** Tonkeeper Web's `seeIfInvalidDns` has **no `.ton` suffix gate** —
   it rejects only length <8 UTF-16 units, ==48, ==52, and valid addresses. Saying this removes
   their "but we'd have to change the client too" objection before they raise it.

### Be honest about these — it buys credibility

- Non-aliased names return **byte-identical** to today; only an aliased name is lowercased,
  matching `convertDomainName`'s existing behaviour.
- The alias runs **after** the existing 46/48/52-length and `sei1` guards, so those still see raw
  input, and length is re-checked after the rewrite (the name grows 9 bytes).
- **It does not fix `/v2/dns/{name}` (GetDnsInfo), `/bids`, or backresolve** — those route through
  the closed indexer and stay `.ton`-only. Say so; do not let them discover it.
- The patch is parse- and logic-tested but **not compile-verified** against the real types (the Go
  toolchain and module proxy were unavailable). Run `go build ./...` before sending and say you did.

### Process

**Announce in `t.me/tonapitech` first, then open the PR.** Do not cold-open a fork PR as first
contact: across 483 merge commits in opentonapi, **zero are from external forks.** Every merge is
`Merge pull request #N from tonkeeper/<branch>`, and both zone precedents were internal commits.
Frame it as *"here is the exact line to add, and working code if you want it"* rather than *"please
merge my branch."* Mention `@domikedos` and `@hsslbchtop`; cite Denis's two entries.

### Draft (≤200 words — engineers respond to specificity, not pitches)

> **`.emoji` zone alias for `/v2/dns/{name}/resolve` — 40-line patch attached**
>
> We run `emojiverse.ton`, an emoji name service. Its `dns_next_resolver` points at our NFT
> collection, which routes `sha256(label)` to per-name items serving TEP-81 records.
>
> `GET /v2/dns/🚀🌙.emojiverse.ton/resolve` **already returns 200 on tonapi today** — the walk in
> `tongo/contract/dns/dns.go` is fully generic, no suffix allowlist, no depth cap. We'd like the
> short alias `🚀🌙.emoji` to return the same records.
>
> Attached: 3 files + a table test. A `references.ZoneAliases` map applied in `DnsResolve` before
> the walk; `.emoji` → `.emojiverse.ton`, then the normal walk runs from config param 4,
> unchanged. Non-aliased names are byte-identical to today.
>
> The property we'd highlight over a root-override table: **an alias entry cannot point the
> resolver at an arbitrary contract** — only at a name whose ownership is already established
> on-chain under `.ton`.
>
> You already carry `.dolboeb.t.me` and `.vipx.ton` in `pkg/references/dns.go`; this is the same
> kind of entry, one level up. `seeIfInvalidDns` in tonkeeper-web has no suffix gate, so no client
> change is needed.
>
> Happy to open a PR, or cherry-pick it — whichever you prefer.

### The length gate — MEASURED 2026-08-20. It blocks 58 Mythic names.

**This section has now been wrong twice, in opposite directions. Both errors are
recorded because each was one edit away from shipping into a PR.**

*Error 1 (original).* Claimed the `< 8` UTF-16 gate killed `☀.emoji`, `★.emoji`,
`✅.emoji`, `❤.emoji` at 7 units. Two of those four are wrong: canonicalisation
**adds VS-16** to text-presentation bases, so `☀` → `☀️` and `❤` → `❤️` are **2**
units and pass at exactly 8. `★` is not an emoji at all and the normalizer refuses
it.

*Error 2 (the retraction, 2026-08-20).* Claimed the gate bites nothing, on the
grounds that single-emoji names are unregistrable — citing
`emoji_registrar_v4.tolk:4011`, which refuses `emojiCount < 2`. That check is on
**`Reveal` only**. Single-emoji names are the **Mythic tier**: issued by
admin-started auction, where `StartAuction` asserts `emojiCount >= 1` (`:5617`),
with a 150 GRAM reserve floor and a 1,000 GRAM permanent upgrade that itself
requires `emojiCount == 1`. They cannot be bought directly. They absolutely exist,
and they are the most valuable names in the namespace.

**What is actually true.** The gate rejects a name whose canonical form is **one
UTF-16 unit** — a BMP emoji that already carries default emoji presentation, so
canonicalisation adds no VS-16. Measured over all 2,055 frozen units through the
real `normalizeEmojiName`:

```
registrable single-emoji names (Mythic)    2055
reachable as <name>.emoji in Tonkeeper     1997
BLOCKED by the "< 8" gate                    58     (2.8% of the tier)
```

The 58, in full — note that it is all twelve zodiac signs and most of the
single-glyph icons anyone would actually bid on:

```
⌚ ⌛ ⏩ ⏪ ⏫ ⏬ ⏰ ⏳ ☔ ☕ ♈ ♉ ♊ ♋ ♌ ♍ ♎ ♏ ♐ ♑ ♒ ♓ ♿ ⚓ ⚡ ⚪ ⚫ ⚽ ⚾ ⛄ ⛅
⛎ ⛔ ⛪ ⛲ ⛳ ⛵ ⛺ ⛽ ✅ ✊ ✋ ✨ ❌ ❎ ❓ ❔ ❕ ❗ ➕ ➖ ➗ ➰ ➿ ⬛ ⬜ ⭐ ⭕
```

Two-emoji names and above always clear it: the tightest case is two 1-unit BMP
emoji, `⌚⌚.emoji` at exactly 8.

**So the original recommendation stands, for a reason the original text got
wrong.** `.emojiverse.ton` clears the gate for **every** name including all 58, so
publish that as the canonical form and treat `.emoji` as the short spelling.

**Raise it as a separate note, not bundled into the ask-2 PR** — and raise it with
the number, because "58 specific names including every zodiac sign are unreachable
through the short spelling, here they are" is a bug report someone can act on,
where "your length check is awkward for us" is not. Add that the tightest passing
case lands on exactly 8 against a `< 8` bound, so any future tightening takes the
whole two-emoji tier with it.

---

## Ask 3 — MyTonWallet **and Gram Wallet** zone entry — DO THIS FIRST

**The framing that wins this one: it is a cross-platform consistency bug report with four
patches attached.** Not *"please list our zone"* — *"your four DNS zone tables have drifted, and
all four reject emoji labels that your own `encodeDomain` already handles correctly."*

**One PR reaches two wallets.** Gram Wallet is this codebase behind `IS_GRAM_WALLET` (see the
banner at the top). So the merge lands in MyTonWallet *and* in Telegram's official non-custodial
wallet, which is on a path to 1B+ users. Nothing else in this document has that reach.

- **Repo:** `github.com/MyTonWalletOrg/MyTonWallet` (MIT/GPL, merges outside contributions)
- **Artifact:** `integration/tonapi/zoneDescriptor.ts` — the entry in their exact shape and house
  style, plus all four patches, plus the drift table, plus the Android caveat.

### Correction 1 — it is FOUR files, not one. This was the biggest error in the old text.

This section used to say **"Files: `src/config.ts` `ALL_TON_DNS_ZONES` + cases in
`src/util/dns.test.ts`"**, and the one-page table said **"9 lines"**. That fixes the web build
and the extension. **It does not fix the App Store app.**

The App Store app is the native **"Air"** build — native Swift/Kotlin UI wrapping an embedded JS
core — so a name must pass **both** the native gate **and** the TS gate. Patch only `src/config.ts`
and an iPhone user still sees "invalid address format", rejected by Swift before the JS core is
consulted. Four tables, all four required:

| # | file | what it gates |
|---|---|---|
| 1 | `src/config.ts:1008` — `ALL_TON_DNS_ZONES` | web, extension, and the JS core embedded in **both** native apps |
| 2 | `mobile/ios/Air/SubModules/WalletContext/Helpers/DNSHelpers.swift:11` | iOS native UI validation (`NSRegularExpression`, suffix baked into the pattern) |
| 3 | `mobile/android/air/SubModules/WalletContext/.../helpers/DNSHelpers.kt:19` | Android native UI validation |
| 4 | `mobile/android/air/SubModules/WalletCore/.../models/blockchain/TonConfig.kt:44` — `isValidDNS` | Android chain-level validation |

**The four have already drifted, and that is the best material in the PR.** These are their
divergences, not ours:

- iOS `t.me` is `{4,126}`; the TS table says `{4,32}`.
- iOS `grm` is `{1,24}`; TS and Kotlin both say `{1,127}` — so a 25-character `.grm` label
  validates on Android and on web and is refused on iOS.
- Android accepts `suffixes = listOf("gram", "grm")`; iOS and TS accept only `grm`.

Lead with that table. A maintainer who sees their own four tables disagreeing has a reason to
merge that has nothing to do with us.

**One caveat to clear before submitting:** JS `/u`, Swift's ICU-backed `NSRegularExpression` and
Kotlin's `java.util.regex` are three engines. ICU supports `\p{Extended_Pictographic}`; Java's
support has historically been absent and varies by API level. **Compile the Kotlin patterns on
the project's minimum API level first**, and fall back to
`ANDROID_EXPLICIT_RANGES_FALLBACK` in `zoneDescriptor.ts` if it does not. A PR that fails their
CI is worse than no PR.

### Correction 2 — `isUnofficial: true` does NOT cost us the App Store build

This section used to read:

> *"Ask about `isUnofficial` explicitly. `TON_DNS_ZONES = IS_FEATURE_LIMITED ?
> filter(!isUnofficial) : all` — a zone marked `isUnofficial: true` is **stripped entirely from
> the App Store build.** Every third-party zone carries it. Raise it as a question rather than
> trying to slip through without it."*

**That was wrong, and it was an argument against our own entry.** The flag is

```
IS_FEATURE_LIMITED = IS_TON_BRAND = IS_CORE_WALLET && !IS_GRAM_WALLET
```

so it is true only in the legacy **TON Wallet** flavour. Setting `IS_GRAM_WALLET=1` forces it
false, which means **Gram Wallet ships the full zone table, unofficial zones included** — their
own `src/config.matrix.test.ts` asserts it. The ordinary MyTonWallet App Store build is not
`IS_CORE_WALLET` either. Corroboration, so this does not rest on one reading:
`IS_STAKING_DISABLED = IS_FEATURE_LIMITED`, and Gram's App Store tagline is "Buy, send,
**stake** Gram". And the native builds do not filter on this field at all — iOS has no mechanism,
Android carries the field and never reads it.

**Keep `isUnofficial: true`.** It is honest (we are not served by the config-#4 root), it matches
`.vip` and `.grm`, and volunteering the conservative value removes a reviewer's reason to
hesitate. What we remove is the *argument*: do not raise it as a question, do not describe it as
a constraint being accepted. It is a free, accurate field.

### The two-for-one nobody had noticed: the entry auto-verifies the collection

`VERIFIED_TON_COLLECTIONS` in `src/api/chains/ton/util/metadata.ts` is built as

```ts
[...MW_CARDS, NOTCOIN, ...TON_DNS_ZONES.map(({ resolver }) => resolver)]
```

Our `resolver` **is** the collection, so the zone entry adds it to the verified set as a side
effect. Our names survive "hide unverified NFTs" in both wallets with **no backend allowlisting,
no GetGems verification, no ton-assets merge.** Asks 1 and 6 still matter for Tonkeeper and
GetGems; they are simply no longer on the critical path for these two wallets. Worth one sentence
in the PR body — reviewers like knowing the second-order effect of the line they are merging.

### Why one entry covers both name forms

`getDnsDomainZone` iterates `suffixes` in **reverse**, so the longest match wins.
`suffixes: ['emoji', 'emojiverse.ton']` resolves `🚀🌙.emojiverse.ton` against the long form and
`🚀🌙.emoji` against the short one, from one entry, with the same base and the same resolver.
Both forms produce a **byte-identical** query — asserted, with the transcript, in
`audit/round23/wallets/G1_gram_query_shape.spec.ts`.

### Their encoder is already correct — say so, it shortens the review

`encodeDomain()` + `Buffer.from(raw)` emits proper UTF-8: base `🚀🌙` → `00 f09f9a80 f09f8c99 00`,
10 bytes. Emoji survive the `charCodeAt(i) <= 32` and `127..159` guards. **The regex is the only
blocker**, which means the diff is four regexes and one array entry, with no behaviour change to
their transport. Note the leading `0x00`: they send the TEP-81 self-reference byte to
`zone.resolver`, i.e. to our collection, whose router consumes it and hands the trailing separator
to the name's item — pinned in G1 (resolved_bits 72 of 80, leftover `00`).

### `isLinkable: true` is honest

It was not before — MyTonWallet implements "set as linked domain" by sending `change_dns_record`
(`0x4eb1f0f9`) to the item, which R20 now accepts. Setting it true before that would have produced
failed transactions and burnt gas for their users.

### Precedents to cite

- **`.grm`.** 6.7K items, 1.7K owners, 277 GRAM lifetime volume — a **first-class wallet entry for
  a very small third-party zone.** This is the precedent that matters most: it establishes that
  the bar for a zone entry is not scale, and it is a stronger analogue for a launching zone than
  `.vip` is.
- **`.vip`.** Their `.vip` resolver is
  `0:561b81016cf0efe178fbc653f0cf177b852c87333c302c1e4eeab63ed0105e6a` — the **identical address**
  Tonkeeper hand-added as `.vipx.ton`. One third-party zone, registered by hand in both wallets.
  Stronger than either instance alone; worth citing in *both* asks 2 and 3.

### One follow-up PR, deliberately not bundled

The only Gram-specific DNS code is `getTelegramAvatarUrlFromDomain` (`src/util/dns.ts:49`), which
pulls a Telegram avatar for `.t.me` names — precedent for zone-conditional UI enrichment in the
same file. An emoji name could render **its own glyph** as the account avatar through the same
hook, with no network call at all. Propose it **after** the zone entry lands; bundling a UI
enhancement into a correctness fix gives a reviewer a reason to defer the correctness fix.

---

## Ask 3b — `getDomains` server-side entry (not a PR; ask Anyway Labs directly)

**Not patchable by a fork PR, so do not let it hold up ask 3.** Domain expiry and linked-address
data do not come from the chain in their client — they come from `api.mywallet.io/dns/getDomains`
(`src/api/chains/ton/domains.ts:111`), which is Anyway Labs' server. Until our collection is added
there:

- `isRenewable: true` is inert — the field is in the config, but the renewal UI and the
  expiry-warning list are driven by that endpoint.
- The "linked address" display has no data.

Make it an **explicit, separate, written ask** alongside the PR: *"the config entry is the
open-source half; adding the collection to `getDomains` is the half only you can do."* Splitting
it keeps the small, mergeable change from being held hostage to a server deploy — the same
reasoning that separates asks 2 and 5 at tonapi.

Note this does **not** conflict with our own renewal design: wallet-driven renewal is refused on
purpose (`477 ERR_RENEW_AT_REGISTRAR`, see `INTEGRATION_READINESS.md`). What ask 3b buys is
accurate **expiry display**, not a renew button.

---

## Ask 4 — tongo ABI schema (bundle with ask 2)

Without it, every registrar call renders in Tonkeeper's pre-sign confirmation as
**"Smart Contract Execution · 0x7e5a9c02"** with an empty payload. With it: `operation: "Reveal"`
plus a decoded YAML field dump. That is a conversion and trust tax on every registration.

- **Repo:** `github.com/tonkeeper/tongo`
- **File:** `abi/schemas/emojiverse.xml`, then `go run ./cmd/codegen/abi -schemas abi/schemas -output abi`
- **Artifact:** `integration/tonapi/patches/tongo-abi-emojiverse.xml` — 3 interfaces, 10
  get-methods, 27 messages. Parses with tongo's own `parser.ParseABI` structs; all opcodes
  cross-checked against `contracts/*.tolk`; no collision with their 337 registered opcodes.
- **Leverage:** 36 projects are already in that directory (`storm.xml`, `ston-fi.xml`,
  `dedust.xml`, `swap_coffee.xml`, …). This is a routine, accepted PR shape.

**One caveat already handled:** four collection getters return TVM `null` for unstaged optional
address slots. The schema marks them `nullable="true"` — the same pattern `nft_sale.xml:83`
already uses — and the audit pins the exact count so a contract change surfaces as a test failure.

---

## Ask 5 — tonapi `DomainSuffixes` (propose separately, after ask 2)

**One line**, same file as ask 2:

```go
ton.MustParseAccountID("0:<collection>"): ".emojiverse.ton",
```

**Payoff:** `/v2/accounts/{id}/dns/backresolve` starts working, and `NftItem.dns` gets populated —
which makes your **emoji name the NFT's displayed title everywhere tonapi-backed**, because
Tonkeeper renders `nftItem.dns ?? nftItem.metadata.name`.

**Why it is a separate, larger ask:** both consumers are **closed-source stubs** in the open repo
— `LiteStorage.FindAllDomainsResolvedToAddress` returns `nil, nil`, and `core.NftItem.DNS` is
never populated anywhere public. The map is config input to their **private indexer**, so merging
it is a deploy on their side, not just a code review.

**Propose it as a distinct PR** so a reviewer can take ask 2 without taking this one. Bundling
them makes the small, safe change hostage to the larger one.

**The failure mode to avoid, with a live example:** `vipx.ton` is in the map but **not wired into
TON DNS**, so its owner's backresolve returns `{"domains":[]}` while its items still carry a `dns`
field. Land P1 first, or you will reproduce that exactly.

**Interim mitigation, free:** tonapi only overrides `metadata.name` for the `.ton` root
collection. For yours, whatever you put in `metadata.name` is what every tonapi-backed surface
shows. **Put the full emoji FQDN there** and you get most of this benefit before the map lands.

---

## Ask 6 — GetGems verification (post-traction; do not sequence on it)

- **Channel:** Telegram bot `@nfton_bot` → *"I want to verify my collection"*
- **Criteria, all four:** original work; **trading volume over 10,000 GRAM**; **≥10 unique NFT
  owners**; identical forgeries have appeared on-chain.
- **Timeline:** up to 2 weeks. Explicitly: *"Verification… may be denied without explanation"* and
  meeting the criteria does not guarantee it.
- **Why it matters beyond GetGems:** it is reportedly the upstream for @wallet / TON Space
  collectibles, which makes it the **indirect Telegram lever** — now specifically the lever for
  *display*, since resolution in @wallet already works. (Established in earlier research; not
  re-verified — treat as a strong lead, not a fact.)

**Do not approach before you have the volume.** A denial is silent and unappealable.

---

## Ask 7 — @wallet / TON Space (it already works; the ask is now narrower)

**ANSWERED — `.emojiverse.ton` resolves in Telegram Wallet.** `🧪🧪.emojiverse.ton` was typed into
Send and delivered funds. Founder-verified in use on mainnet; corroborated by `STATUS.md`.
Same result on the **Tonkeeper web app** and the **Tonkeeper phone app**.

**Before / after.** This section previously read *"whether the implementation is `endsWith('.ton')`
(your names pass) or an anchored ASCII regex (they fail) is not publicly discoverable… your first
action is a five-minute test."* The test has been run and the anchored-ASCII-regex hypothesis is
dead. The recommendation is deleted, not deferred.

**What the evidence establishes.** Telegram Wallet's recipient handling accepts a name that is
pure non-ASCII up to the final `.ton`, and resolves it correctly through a **third-party
`dns_next_resolver` delegation** — not just `.ton` second-level names. So its resolver is generic,
or at minimum `endsWith('.ton')`-shaped, and its DNS walk is a real TEP-81 walk from config #4 (or
a proxy for one), because that is the only way to reach a record living in our contract. Whatever
gate exists is not a character-class filter.

**What it does not establish, and do not let anyone round these off:**

- **Nothing about `.emoji`.** Different suffix, never tested, and it does not end in `.ton` — the
  one thing the help-centre sentence actually promises. Still unknown.
- **Nothing about short labels.** `🧪🧪.emojiverse.ton` is 19 UTF-16 units; if @wallet carries a
  Tonkeeper-style `< 8` gate it would not have fired. Untested.
- **Nothing about collectibles display.** Resolving a name and *showing* the NFT are different
  surfaces; the second is reportedly GetGems-fed (ask 6) and the NFT layer does not exist yet
  anyway (P1).
- **Nothing about durability.** Closed client, no changelog, no repo. This is a measurement of one
  build on one day, not a contract. Re-test after any @wallet update you notice.

**The channel picture is unchanged, and still bad.** No docs site (`docs.wallet.tg` 404s), no
public repo, no partner programme, no submission form; `walletbot.me` serves a bare SPA shell.
TON Space is operated by **TON Space Ltd (Seychelles)** per their own help centre, under TOP —
useful for a BD approach, useless as a technical route.

**So the ask shrinks.** You no longer need anything from TOP to have emoji names work for Telegram
users; you need them for the short `.emoji` spelling and for collectibles display. Both are still
post-traction, and both are still things you should **not** sequence a launch on. What has changed
is that the downside of never getting a reply is now "no short form in @wallet", not "no Telegram
surface at all".

**Record the test properly before it decays into folklore:** which build, which date, which name,
which network, and a screenshot of the delivered transfer. A first-hand report is the strongest
evidence in this document and the easiest to lose.

---

## Also worth doing

**tonscan address book** — `github.com/catchain/address-book`, add to `source/community.yaml`
(`address`, `name` 3–32 chars, `description`, `type`). Gets you a **label**, not DNS support:
tonscan's backend is closed and its UI hardcodes `.ton` (`ContractInfoDomain.vue` unconditionally
appends `.ton`; its truncation also splits surrogate pairs, so mixed-width and ZWJ names render
with replacement boxes). Low effort, low payoff, no downside.

**Self-host the patched opentonapi** (MIT) as `api.emojiverse.<tld>`. Byte-compatible response
schema, so an integrator switches a base URL only. This is worth doing *before* asks 2 and 5, not
after: it removes your dependency on anyone's goodwill and it is the credibility artifact for both
conversations — *"here it is running"* beats *"here is a patch."*

**Optional, high strategic value:** draft a **TEP for zone aliases**. I checked all 17 accepted
TEPs — there is nothing on alternate roots or zone aliases, and TEP-81 states flatly that only
`.ton` is recognised. Writing it converts a private favour into an ecosystem norm, and it is
genuinely open territory.

---

## What not to do

- **Don't cold-email `denis@subbot.in`.** Git commit address, not a published channel.
- **Don't write "CEO of Tonkeeper"** in anything dated after 2026-08-01.
- **Don't open a cold fork PR at opentonapi as first contact.** 483 merges, zero external forks.
  Announce in `t.me/tonapitech` first.
- **Don't bundle `ZoneAliases` and `DomainSuffixes`.** One is a small open-source change; the
  other is a deploy against their closed indexer.
- **Don't file ton-assets before P0–P3.** A reviewer clicking through to a 404 collection is a
  wasted first impression, and the image link must not point at ton.api.
- **Don't approach GetGems before 10k GRAM volume and 10 owners.** Silent, unappealable denial.
- **Don't ship anything that depends on `.emoji` resolving in a generic TON tool.** Canonicalise
  to `<name>.emojiverse.ton` before every API call, deep link and QR — `integration/tonapi/`
  does this automatically.
- **Don't chase a real `.emoji` TLD.** Config param 4's root contract has an empty
  `recv_internal` and is immutable; changing it needs a new root plus a validator supermajority
  across multiple rounds. One TLD has ever been added, by TON core, in 2022.
- **Don't over-read the working @wallet test.** It proves `.emojiverse.ton` in three wallets. It
  is not evidence about `.emoji`, about short labels, about collectibles display, or about the NFT
  layer — and it is a measurement of one closed build on one day. **In particular it says nothing
  about Gram Wallet**, which is a different product (Anyway Labs, MyTonWallet code) from Telegram
  Wallet / TON Space (TOP). Gram Wallet needs ask 3.
- **Don't submit ask 3 as `src/config.ts` alone.** It fixes web and the extension and leaves the
  App Store app rejecting every emoji name in native code, which reads as a PR that was not
  tested on the platform most of their users are on.
- **Don't submit the Kotlin patches without compiling them.** `\p{Extended_Pictographic}` is not
  reliably available in `java.util.regex`. Use the explicit-range fallback if it is not.
- **Don't argue about `isUnofficial`.** It costs nothing (see ask 3, correction 2). Set it true,
  say nothing further about it.
- **Don't treat P1 as a wiring step.** It is a migration of a surface that is live in three
  wallets. Mint `🧪🧪` under the new collection first, run the two-hop pre-flight, and keep the
  rollback record. The failure mode is silent and it looks to a holder like the name was deleted.

---

## Tracking

| Ask | Repo / channel | Artifact in this repo | Status |
|---|---|---|---|
| P0 re-mine + deploy | — | `scripts/mine-vanity-address.ts` | ☐ |
| P1 **re-point** `emojiverse.ton` → collection | — | cutover checklist above | ☐ **migration — 9 steps, rollback required** |
| P1a mint `🧪🧪` under the new collection **before** the cutover | — | cutover checklist step 3 | ☐ |
| P1b two-hop pre-flight at the collection's own address | — | cutover checklist step 4 | ☐ |
| P3 evidence pack | tonapi | — | ☐ |
| P5 substitute collection address | — | `integration/tonapi/zoneDescriptor.ts` | ☐ |
| **3 zone entry — 4 files** | `MyTonWalletOrg/MyTonWallet` | `zoneDescriptor.ts` (TS + Swift + 2× Kotlin) | ☐ **do first — reaches MTW *and* Gram Wallet** |
| 3-pre verify `\p{Extended_Pictographic}` on Android's `java.util.regex` | — | `ANDROID_EXPLICIT_RANGES_FALLBACK` | ☐ **before submitting** |
| 3b `getDomains` collection entry | Anyway Labs (their server) | written ask, not a PR | ☐ after 3 |
| 3c emoji-glyph avatar hook | `MyTonWalletOrg/MyTonWallet` | `AVATAR_HOOK_OPPORTUNITY` | ☐ separate PR, after 3 |
| 1 collection listing | `tonkeeper/ton-assets` | YAML above | ☐ |
| 2 `ZoneAliases` | `tonkeeper/opentonapi` + `t.me/tonapitech` | `patches/opentonapi-zone-alias.patch` | ☐ |
| 4 ABI schema | `tonkeeper/tongo` | `patches/tongo-abi-emojiverse.xml` | ☐ |
| 5 `DomainSuffixes` | `tonkeeper/opentonapi` | one line | ☐ |
| 6 verification | `@nfton_bot` | — | ☐ post-traction |
| 7 @wallet — manual test | @wallet, mainnet | — | ☑ **done: `.emojiverse.ton` works** (founder-verified, 2026-08-12) |
| 7 @wallet — `.emoji` + collectibles | TOP | — | ☐ post-traction, narrower than before |
| — self-hosted gateway | your infra | patched opentonapi | ☐ |
| — tonscan label | `catchain/address-book` | — | ☐ |
