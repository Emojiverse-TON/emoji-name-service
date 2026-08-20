# Integration readiness — wallets, Telegram, scanners, resolver infra

The question this answers: *are these contracts consumable by the infrastructure that matters?*

**Answer: yes now. They were not two rounds ago, and the reason is worth understanding —
nineteen rounds audited conformance against the standards and never against the clients.**
Every TEP-62/64/66/81 opcode, body and get-method was byte-exact while a holder still could
not move their name from Tonkeeper, could not point it at their wallet from any wallet, and
could not list it on GetGems. Standards conformance and client compatibility turned out to be
different properties.

**Build (R22).** `npm run ci` exit 0 end to end: `tests/**` 79 files / 1,419 tests green,
`audit/**` 104 files / 646 tests green, and `build`, `typecheck`, `verify:hashes` (fresh
compile vs the table below), `verify:scan`, `check:table` all clean.

**R21-I wired `audit/**` into `npm run ci`, and R22-1 closed the one red pin it found.**
`audit/round18/item/C_reserve_and_rent.spec.ts` measured a fully-populated (8-record)
item at 91 cells / 50,515 bits on the R21 build, whose pessimistic-row freeze horizon
was **9.96 years against a 10-year `MAX_TOTAL_TERM`**. R22-1 re-derived the worst case
from the bounds the contracts enforce — a 111-byte name (3-cell suffix), eight records
at the full 4 cells / 4,092 bits, spread sha256 category keys: **93 cells / 55,637
bits, 0.049148444 GRAM/yr, ten-year break-even 0.3915** — and raised `ITEM_FULL_RENT`
0.36 → **0.48** with `MINT_VALUE_FUNDED` 0.366 → **0.5**. **Freeze** horizon
**11.80 y, +18.0% over the term**, ~18.9 cells of future item growth absorbed. The pin
now asserts `horizon ≥ 11 y` (term × 1.10) rather than the term, so the next round that
grows the item goes red early. 76 `audit/` files are excluded from the gate by name and
reason (`audit/QUARANTINE.md`).

> **R30-C1: those two horizons are not the same measurement.** The 9.96 y above is a
> *freeze* horizon and so is the 11.80 y, but "against a 10-year `MAX_TOTAL_TERM`" is a
> question about the **dry** horizon, `balance / rate`. On R22-1's own figures that is
> **9.77 y**, and on the current build (98 cells / 56,352 bits, re-measured by
> `audit/round25/R25_rent.spec.ts`) it is **9.47 y — inside a 10-year term** on the
> pessimistic param-18 row, with freeze at 11.44 y. A dry item is not a lost item: it
> keeps its state and its get-methods and only freezes once its debt passes
> `freeze_due_limit`. Past the dry point it cannot pay to process its own messages, so a
> minimally-funded transfer or `ResyncOwner` may fail. On the live param-18 row the same
> item is dry at **75.40 y**. `scripts/rent-model.ts` now prints both horizons on both
> rows; until this round it reported a bare item as its own "worst case".

| contract | hash |
|---|---|
| `emoji_registrar_v4.tolk` | `429B0BC5A0DABB93` |
| `emoji_nft_collection.tolk` | `5906AEC77F285718` |
| `emoji_nft_item.tolk` | `AA2B986243C3679A` |
| `emoji_resolver_v2.tolk` | `F361D2B140F00C86` |

> **R30-D3 (fixed 2026-08-19).** The collection row read `83BF3A15E5CC2C9E` — the
> R24 value — while the other three were current. A half-updated table is worse
> than a wholly stale one, and this is the row that matters most: the collection
> hash moves the collection ADDRESS, which moves every item address under it.
> `npm run verify:hashes` now covers this file as well as `README_BACKEND.md`.

> **R24 moved the registrar twice and the collection once; the ITEM DID NOT MOVE.**
> Registrar `BFA6D6F4191F568C` → `AC1092413F566DA3` (R24-1..R24-6) →
> `684350F263ED6161` (round two: R24-7 deletes `Auction.policyHash`, R24-5b moves
> the cell-headroom guard off `Reveal` onto `StartAuction`, R24-6b makes the
> permissionless `CancelAuction` refund instead of confiscate, R24-4b adds
> `CancelNftCollection` `0x0000002b`). Collection `6AF661032059E9A7` →
> `83BF3A15E5CC2C9E` for R24-4's `AnnounceMinter`. Item and resolver are
> byte-identical to R23, so **no item address moved and the vanity salt does not
> need re-mining for R24**. Integrator-visible: wiring the collection is two
> messages (`SetNftCollection` then `AnnounceMinter`), `pendingNftCollection()`
> and `stateBudget()` are new getters, `auctionPolicyHash()` is GONE, and errors
> 481/482/483 are new.

> R23 has two halves. The fee-recalibration half is **two constants** and changed
> no storage layout, no opcode, no body shape and no get-method. The SECURITY
> SWEEP that followed it moved **all four** hashes and DID change behaviour —
> see the per-contract list in README_BACKEND.md ("Moved in R23?"). Still no
> storage layout change; the integrator-visible deltas are the new `.emj` zone
> label, the new refusal codes 480/473/422, `ownerOf` returning null on a miss,
> and refunds where three ops used to throw.
>
> **`opsBudgetRegister` moved again — and it went UP, not down.** The base is unchanged at
> **0.538** GRAM (0 resolvers, collection wired); what moved is the per-byte term,
> `REGISTER_COMPUTE_PER_BYTE` 0.002 → **0.003** GRAM/byte. So the number an integrator
> actually quotes, `registerOpsBudget(nameBytes)`, rises by 0.001 per name byte:
>
> | name | bytes | was | now |
> |---|---|---|---|
> | two-emoji (the common case) | 8 | 0.554 | **0.562** |
> | seven-emoji | 28 | 0.594 | **0.622** |
> | the 111-byte ceiling | 111 | 0.760 | **0.871** |
>
> The rise is deliberate. R23 re-measured the marginal cost of one name byte on the fee
> schedule mainnet ran until 2026-04-29 and got 0.002377 GRAM/byte against a 0.002
> allowance — **0.84x, i.e. under water**: past ~56 bytes the registrar completed the
> registration and paid part of it out of its own float. That is R13-1 returning for the
> third time. The contracts are immutable and TON fee levels are a config vote, so the
> allowance is sized against that pessimistic row (1.26x), not against today's cheaper one
> (7.57x). **Quote it from the `registerOpsBudget` getter, never from a constant** — that
> advice is now load-bearing rather than stylistic.
>
> The other constant is `NOTIFY_MAX` 0.39 → **0.05** GRAM, the ceiling on the item's
> owner-sync relay. This one REFUNDS VALUE TO SENDERS. TEP-62 §1.3 obliges the item to send
> at least `in_msg_value - forward_amount - max_tx_gas_price` to `response_destination`, and
> basechain `max_tx_gas_price` fell from 0.4 to 0.0667 GRAM on 2026-04-29 — so the clause
> got six times stricter while the ceiling stayed put. On today's chain a transfer carrying
> more than ~0.09 GRAM was routing up to 0.373 GRAM of the SENDER's money into the registrar
> instead of returning it as excesses, and every marketplace leg is over that threshold —
> GetGems' v3r3 buy delivers **0.098933** and its cancel **0.149257** (R29/GG-1, measured
> against hash-verified production bytecode; this sentence used to say "1 GRAM per leg",
> which was transcribed from the `nft-fixprice-sale-v3.fc` that GetGems' own readme files
> under *"Deprecated sale contracts"*).
> **Integrators get that money back now.** Measured worst-case §1.3 slack across
> 0.2/0.5/1.0/3.0 GRAM in: **+0.0335 GRAM**, positive on both fee rows.
>
> The transfer floor is unchanged at **0.04** (`NOTIFY_VALUE` 0.02 + `MIN_TRANSFER_GAS`
> 0.02), so Tonkeeper's hardcoded 0.05 and MyTonWallet's 0.1 both still clear, with all
> three resolvers rebinding, on both fee rows.

> R22 is **two constants** — `ITEM_FULL_RENT` and `MINT_VALUE_FUNDED`. No storage layout,
> no opcode, no body shape, no get-method changed. What an integrator sees change: an
> issuance's `opsBudgetRegister` rises 0.404 → **0.538** with no resolvers wired (quote it
> from the `registerOpsBudget` getter, never from a constant), and a freshly minted or
> freshly bought item holds **0.48** instead of 0.36.
>
> R21 is the TSA fix round and is **code only** — three body-shape guards and one named
> get-method refusal. Nothing an integrator reads changed shape; two new refusal codes
> appeared (**478** on the registrar, **479** on the collection) and the item now answers
> **468** on a malformed `transfer` where it previously threw an uncatalogued exit 9.
>
> R20 changed the ITEM'S STORAGE LAYOUT: `ItemStorage` gained `label: cell?`, mirrored in
> `ItemInitState`, so item **addresses** moved, not only code. That still stands, and the
> item hash has now moved again. **Re-mine the collection vanity salt before the first
> mainnet mint.** Everything in this document is immutable per item once that mint happens.

---

## Readiness matrix

| surface | `.emojiverse.ton` | `.emoji` | gate |
|---|---|---|---|
| **tonapi `/dns/{n}/resolve`** | ✅ **works today** | ❌ | `ZoneAliases` PR (patch written) |
| **tonviewer.com** | ✅ **works today** (live-verified) | ❌ | rides tonapi |
| **Tonkeeper web — send field** | ✅ **works today** (founder-verified, mainnet) | ❌ | rides tonapi; no suffix filter |
| **Tonkeeper mobile — send field** | ✅ **works today** (founder-verified, mainnet) | ❌ | no suffix or character-class gate; `<8` UTF-16 gate still applies |
| **Telegram Wallet / TON Space — send field** | ✅ **works today** (founder-verified, mainnet) | ❓ untested | closed client; resolver is generic or `endsWith('.ton')` |
| **Tonkeeper — deep link** | ✅ works today | ❌ | rides tonapi |
| **Tonkeeper — NFT transfer** | ✅ **fixed this round** | — | was 412, now exit 0 at 0.05 |
| **MyTonWallet — NFT transfer** | ✅ **fixed this round** | — | was 412, now exit 0 at 0.1 |
| **Gram Wallet — NFT transfer** | ✅ rides the MTW fix | — | same code; same 0.1 hardcode |
| **Any wallet — link to wallet** | ✅ **fixed this round** | — | `change_dns_record` now accepted |
| **GetGems — listing** | ✅ **fixed this round** | — | seller's-wallet leg now clears |
| **TonConnect (your mini-app)** | ✅ works today, needs nobody | ✅ | protocol never touches DNS |
| **Gram Wallet — TonConnect** | ✅ works today, needs nobody | ✅ | `app_name: gramwallet`, bridge `tonconnectbridge.mytonwallet.org` |
| **Gram / MTW — NFT display** | ✅ via tonapi metadata | ✅ | rides the NFT layer; **auto-verified by the ask-3 entry** |
| **tonapi `/dns/{n}` owner/expiry** | ❌ 404 | ❌ | closed indexer, `.ton` table only |
| **tonviewer — name as NFT title** | ❌ | ❌ | 1-line `DomainSuffixes` PR |
| **MyTonWallet — send field** | ❌ needs a PR | ❌ | their `baseFormat` is ASCII-only |
| **Gram Wallet — send field** | ❌ **needs the same PR** | ❌ | **MTW white-label**; same `[-\da-z]` `baseFormat`, fails as *"invalid address format"* before any RPC |
| **Gram / MTW — expiry + renewal UI** | ❌ server-side | ❌ | `api.mywallet.io/dns/getDomains`; not patchable by PR (ask 3b) |
| **Wallet-driven renewal** | 🚫 by design | 🚫 | refuses 477, points at the registrar |
| **tonscan.org** | ⚠️ closed backend, hardcodes `.ton` | ❌ | no public route |
| **@wallet / TON Space — NFT display** | ❓ unknown | ❌ | closed; reportedly GetGems-fed |
| **dton.io / ton.cx / explorer.toncoin.org** | ⚠️ generic / 🪦 dead | — | — |

**Three wallet surfaces work today with nobody's cooperation** — Telegram Wallet, Tonkeeper web
and Tonkeeper mobile — plus tonviewer and your own TonConnect mini-app. That is not a demo you
could record; it is one that has already happened.

> **2026-08-13 — GRAM WALLET IS A MyTonWallet WHITE-LABEL, SO IT MOVES WITH THAT PR.**
>
> Verified at source. Gram Wallet — Telegram's official non-custodial wallet, announced by Durov,
> targeting 1B+ users — is built from `mytonwallet-org/mytonwallet` behind the `IS_GRAM_WALLET`
> flag (`npm run gram:build:production`), ships `GramWallet.xcscheme` on iOS and an Android
> flavour `gram` → `io.gramwallet.app`, and is published by Anyway Labs FZCO / My Wallet Apps
> Ltd. alongside MyTonWallet. Shared support desk (`t.me/mysupport`), shared TonConnect bridge
> (`tonconnectbridge.mytonwallet.org`). `wallet.ton.org` is now Gram Wallet Web. `IS_GRAM_WALLET`
> first appears 2026-04-29 (v4.9.0).
>
> **Every MyTonWallet row above therefore has a Gram Wallet twin.** The send-field row is the one
> that matters: `🚀🌙.emojiverse.ton` is rejected by the ASCII `baseFormat` **as a malformed
> address, before any RPC** — the user sees "Invalid receiver address format", not "domain not
> found". One PR fixes both wallets.
>
> **Do not conflate Gram Wallet with @wallet / TON Space.** Different products, different
> operators — Anyway Labs vs TOP — and different verdicts in this table. The founder-verified test
> below is @wallet; it says nothing about Gram Wallet.
>
> **Two corrections this finding forces, both in `integration/tonapi/zoneDescriptor.ts`:**
> `isUnofficial: true` does **not** exclude the zone from the App Store build
> (`IS_FEATURE_LIMITED = IS_CORE_WALLET && !IS_GRAM_WALLET`, so Gram gets the full table), and
> the ask is **four zone tables, not one** — `src/config.ts`, an iOS Swift `NSRegularExpression`,
> and two Kotlin gates. Patch only the TS one and the App Store app still rejects every emoji
> name in native code. Details and all four patches: `zoneDescriptor.ts`,
> `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` ask 3.
>
> Pinned: `audit/round23/wallets/G1_gram_query_shape.spec.ts` drives our collection with the exact
> bytes Gram Wallet puts on the wire (`00 f09f9a80 f09f8c99 00`) and asserts the router consumes
> the leading self-reference byte and leaves the trailing separator for the item.

> **What changed, 2026-08-12, and why.** The three rows marked *founder-verified* were previously
> ❓/⚠️, on source-reading: `tonkeeper/wallet` (mobile) is not public, so mobile behaviour was
> called unverifiable, and @wallet's resolver was called "genuinely unknown — possibly an anchored
> ASCII regex". **`🧪🧪.emojiverse.ton` was then used, in production, on all three, and delivered
> funds.** First-hand use beats source-reading, so the rows flip. Mobile applies no suffix or
> character-class filter that blocks emoji — consistent with the last public snapshot (the 2024
> Keystone fork, which had no such gate). Telegram Wallet's resolver is generic, or at minimum
> `endsWith('.ton')`-based, and does walk third-party `dns_next_resolver` delegations.
>
> **Scope, precisely: this is `.emojiverse.ton` only.** `.emoji` still 404s, still needs the
> `ZoneAliases` patch, and is untested in @wallet — a different suffix that does not end in `.ton`
> at all. The Tonkeeper `<8` UTF-16 length gate is also untouched: `🧪🧪.emojiverse.ton` is 19
> units and could not have tripped it, while `☀.emoji` at 7 units still would.

---

## What was actually broken, and what fixed it

**1. Transfer floor was 0.21 GRAM. Tonkeeper hardcodes 0.05, MyTonWallet 0.1.** Neither UI
exposes an override, so a holder could buy a name and then not move it — and not list it, since
the GetGems listing leg comes from the seller's wallet. `NOTIFY_VALUE` 0.16 → 0.02 and
`MIN_TRANSFER_GAS` 0.05 → 0.02 gives a 0.039 floor. Justified because `NOTIFY_VALUE` was sized
to fund a 3-resolver fan-out and **the shipping config has zero resolvers** — `deployPlan.ts`
ships `resolvers: []`, the runbook says never `AddResolver`, and preflight D-1 FAILs if the
count is non-zero. Measured:

```
Tonkeeper  nftTransferBase (0.05)   exit 0  moved  relay 0.0300  skipped 0  item left 0.48
MyTonWallet NFT_TRANSFER (0.10)     exit 0  moved  relay 0.0800  skipped 0  item left 0.48
GetGems sale leg (1.0)              exit 0  moved  relay 0.3900  skipped 0
clears by 0.00996 / 0.05996
```

> R29 correction to the third row: `1.0` was transcribed from GetGems' **deprecated**
> `nft-fixprice-sale-v3.fc`. The supported v3r3/v4r1 contracts use `min_gas_amount = 0.1`, so the
> real buy leg delivers **0.098933** — which sits between the MyTonWallet row and the old third
> row and clears by the same margin. Re-run at the real value in
> `audit/round20/wallets/W3_relay_solvency.spec.ts` and `audit/round29/getgems/GG1_fixprice.spec.ts`.

The cost is stated rather than hidden: at `resolverCount() == 3` a 0.05 transfer leaves the
registrar at **−0.0077**. That configuration is one the project has decided never to run, and
the measurement is pinned so the decision is revisited if that ever changes.

**2. No `change_dns_record` — "link domain to wallet" silently no-opped from every wallet.**
Exit 0, refunded, nothing written, UI reports success. Worth knowing: `0x4eb1f0f9` is **not in
TEP-81** — zero hits across all 17 published TEPs. TEP-81's entire normative surface is *"must
contain a `dnsresolve` get-method"*. The opcode is a convention of one reference implementation
that every wallet then hardcoded. So the item was fully spec-conformant and fully unusable.

Also: the assumed body shape was wrong. It is **not** `value:(Maybe ^DNSRecord)` —
`dns-contract/nft-item.fc:207` reads `slice_refs() > 0`, and every real client stores a ref
with no flag bit. A Maybe bit would have rejected every wallet. Now accepted as an alias onto
the same write path (one shared function, so it cannot drift): +125 bytes, +501 gas.

```
Tonkeeper encodeNftLink   @ 0.020  exit 0  recordCount 1
MyTonWallet changeDnsWallet@ 0.015  exit 0  recordCount 1
MyTonWallet delete         @ 0.015  exit 0  recordCount 0
```

**3. R18's own rent fix broke wallet writes.** Charging `RECORD_RENT_RESERVE` at the *write*
put 0.035/record in front of MyTonWallet's fixed 0.015 → 412. Rent solvency and wallet
compatibility were in genuine tension — **at the write**. They are not at the mint, where the
buyer is already paying 1.5–20 GRAM and the registrar chooses the value. The item is now funded
with its whole 8-record allowance up front (`ITEM_FULL_RENT`, **0.48** since R22-1), and
`SetRecord` needs gas only, from any wallet, for all eight categories. The money moved rather
than being removed — solvency re-measured on the item shape the contracts actually allow
(111-byte name, 3-cell URI, label, eight 4-cell/4,092-bit records on spread category keys —
93 cells / 55,637 bits): **3.05 y at 0.05 → 11.80 y at 0.48** on the pessimistic param-18 row,
against a 10-year term. 0.33 came out at 9.51 y and 0.36 at 9.96 y, which is what forced two
successive raises; 0.48 is the first value chosen with a stated margin (+18.0%, ~18.9 cells of
future item growth) rather than at the measured edge.

Buyer cost, stated: `opsBudgetRegister` rose 0.286 GRAM in R20-5b and a further **0.12 GRAM**
in R22-1 — 0.404 → **0.538** with no resolvers wired. That is +8% of the 1.5 GRAM tier-6/7
price; the prepaid rent is 32% of that price and 128% of the immutable 0.375 floor price. It
is not a fee — it lands in the holder's own item as their own rent, and AskTransfer's cap
returns anything above it to the `responseDestination`.

**4. TEP-64 said ASCII; the URI carried raw UTF-8.** 8 of 40 bytes ≥ 0x80, and the suffix is
immutable per item, so a strict fetcher would have killed those names permanently. Now
percent-encoded — which turned out not to be the one-line off-chain change it looked like: full
encoding overflows a cell at 42 raw bytes, so **any two tag-flag names would have become
unmintable**. Solved with TEP-64's own snake chain. Corpus-verified: **1,990 names, 0 non-ASCII
bytes, 0 round-trip failures, 0 refused by the on-chain binding.**

**5. No `get_domain()`.** Both the `.ton` reference and telemint expose one, and MyTonWallet
calls it in `verifyTonDnsLinkedAddress`. Address→name was impossible for an `AdoptItem`-repaired
orphan (0-bit content). Now stored rather than derived — after fix 4 the suffix is
percent-encoded, so deriving would need an on-chain decoder, and `sha256(get_domain()) == index`
is checkable in one call where derived is circular. Cost: 0.00668 GRAM over 10 years, inside
`ITEM_FULL_RENT` rather than on top.

**6. A real out-of-gas regression, caught and fixed.** Tripling the URI made `checkUriSuffix`
and `checkContentBindsName` cost ~262,000 gas each on a 100-byte name — 59% of the reveal — and
a 111-byte name with 3 resolvers hit **exit −14** against basechain's 1,000,000 ceiling. The
byte filter is provably implied by the binding (bound content ⊆ `{0-9, A-F, *, %}`), so bound
paths now run shape + binding only: **887,715 → 626,932 gas**, and that case went to exit 0 with
17.39% margin.

---

## Deliberate limitations — say these out loud

**Renewal is web-only, permanently.** Every wallet's renew button sends
`change_dns_record(key 0, no ref)` to the **item**; renewal here is a registrar op. An item-side
relay was measured and rejected: the value that arrives is the wallet's hardcoded 0.02 against a
0.75 GRAM floor, so **100% of real renew clicks would travel four hops to be refunded** — and
tonapi's `bath/dns.go` renders exactly that body shape as **"Domain Renew"**, putting the word
*renewed* in the one surface a holder checks for a term that did not move. The item now answers
**477 `ERR_RENEW_AT_REGISTRAR`** — one hop, one meaning, no lie.

**`.emoji` cannot resolve in any generic TON tool** without an upstream change. The walk starts
at blockchain config param 4, whose root contract has a literally empty `recv_internal` and is
immutable; one TLD has ever been added (`.t.me`, by TON core, 2022, via a root replacement plus
a validator supermajority). Treat param 4 as read-only. Always canonicalise to
`<name>.emojiverse.ton` before any API call, deep link or QR — `integration/tonapi/` does this
automatically.

**7.3% of the namespace is unresolvable on tonapi, and none of it is a single.**
`dns_handlers.go:78` returns HTTP 400 for a domain of exactly 46/48/52 **bytes** — re-read at
`opentonapi@2c93e12f` (2026-08-18) and still present, unchanged, at that line. With the
15-byte canonical suffix the forbidden **label** lengths are 33 and 37 bytes.

> **CORRECTED IN R30, twice.** This paragraph used to say *"roughly 1 in 12 emoji-name
> **lengths**"* and offer `☀☀☀☀☀☀☀☀☀☀☀.emojiverse.ton` as the example. Both were wrong.
> (a) That string is **eleven** units against a `MAX_EMOJI_COUNT` of **7** — `checkName`
> refuses it 435, so it is not a name and never can be. (b) It also only reaches 48 bytes in
> its *non-canonical* spelling: U+2600 is not `Emoji_Presentation`, so canonicalisation adds
> U+FE0F and each unit becomes 6 bytes, not 3. (c) "1 in 12 lengths" mixes two measures —
> only **2 of the 108 reachable byte-lengths** (1.9%) are affected; the ~8% figure is
> namespace-weighted. The `11.4%` from `R18_FIX_ROUND.md` predates the current cap and is
> stale. Measured now, over the frozen table's 2,055 canonical units:

| units | names | hit by the 48/52 guard |
|---|---|---|
| 1 (all singles) | 2,055 | **0 — 0.000%**; no single unit is 33 or 37 bytes |
| 2 | 4,223,025 | 10,186 — 0.241% |
| 3 | 8.68 × 10⁹ | 1.369% |
| 1–7 (whole namespace) | — | **7.32%** |

Two real, verified examples, both canonical and idempotent under
`normalizeEmojiName`: `©️🏴󠁧󠁢󠁥󠁮󠁧󠁿` (33 bytes → 48-byte FQDN) and
`🐈‍⬛👨‍❤️‍💋‍👨` (37 → 52). Enumerated in
`audit/round30/scanners/S3_tonviewer_tonapi.spec.ts`.

This is enforced **off chain** in `integration/tonapi/emojiNames.ts`
(`assertTonapiSafe`, which gates all three spellings on their **canonical** byte counts —
correct precisely because a client must canonicalise before querying anyway, or it would be
asking about a different item). Deliberately off chain: it is one vendor's quirk, not a
property of TON, and an immutable contract must not carry another party's bug (see
`R18_FIX_ROUND.md` — it was applied on chain, measured, and reverted). The clean upstream fix
is a three-line PR narrowing the guard to ASCII-only inputs: it exists to catch a pasted
base64 address, and no base64 address contains a byte ≥ 0x80.

**Percent-encode names in QR payloads.** QR byte mode has no declared charset and many JS
encoders omit ECI 26 (UTF-8). 16 extra bytes, at most one QR version, unambiguously safe.

**@wallet / TON Space is still closed, but it is no longer unknown.** The entire public
specification of its name resolution is one sentence in the help centre: *"can be sent to .ton or
.t.me domains."* No docs, no repo, no partner programme, no submission form — all unchanged.

What changed is the empirical answer. This paragraph used to end *"whether it is `endsWith('.ton')`
or an anchored ASCII regex is not publicly discoverable — this is a 5-minute empirical answer, and
it is the highest-variance unknown remaining."* **That test has been run.**
`🧪🧪.emojiverse.ton` resolved in Telegram Wallet and the funds arrived (founder-verified,
mainnet). The anchored-ASCII-regex hypothesis is dead; the resolver is generic, or at minimum
`endsWith('.ton')`-based, and it follows a third-party `dns_next_resolver` delegation to a record
in our own contract.

Still closed means the *next* question is still unanswerable from outside: `.emoji` in @wallet is
untested and is a different suffix; short labels are untested; collectibles display is a separate,
GetGems-fed surface. And a closed client with no changelog can change under you — this is one
build on one day, not a commitment. Re-test after updates.

**The advice that follows from this is different, so say it plainly.** "Do not sequence anything
on @wallet" was written when reaching Telegram users at all was the open question. Reaching them
works. What you still must not sequence on is anything *needing TOP's cooperation* — the `.emoji`
short form and collectibles display.

---

## Launch sequence

0. **Re-point `emojiverse.ton` at the collection — as a migration, not a wiring step.** It
   currently points at the pre-R12 `emoji_resolver_v2` at `0:ff4142e8…04f5`, which is what serves
   the three working wallet surfaces today. Mint `🧪🧪` under the new collection **first**, drive
   the collection's `dnsresolve` at its own address before touching the root, and keep the old
   record as a rollback token. Full checklist: `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` § P1.
1. **Ship the mini-app.** TonConnect needs nobody; resolve names yourself. Fastest route to volume.
2. **Publish links and QR as `.emojiverse.ton` FQDNs, percent-encoded.** Telegram Wallet,
   Tonkeeper web, Tonkeeper mobile and tonviewer all work end to end — that demo is already real,
   so capture it (build, date, name, screenshot) rather than staging it.
3. **File the MyTonWallet / Gram Wallet zone-entry PR — this moved up, from step 5.** It was
   sequenced behind the tonapi asks when it was believed to be "one array entry reaching one
   independent wallet". It is now the highest-reach ask in the plan: one PR lands in MyTonWallet
   **and** in Telegram's official non-custodial wallet, and it **auto-verifies the collection**
   (`VERIFIED_TON_COLLECTIONS` is built from the zone table's `resolver` values), which is a
   payoff steps 3-old and 7 were sequenced to buy. Budget **four files**, not one:
   `src/config.ts`, iOS `DNSHelpers.swift`, Android `DNSHelpers.kt`, Android `TonConfig.kt`.
   Verify `\p{Extended_Pictographic}` compiles on Android before submitting.
4. **File the `tonkeeper/ton-assets` collection PR at launch.** Free, public, no volume
   threshold, only 46 collections listed. Cheapest verification on TON. Still worth doing — it is
   what Tonkeeper reads, and the MyTonWallet auto-verification does not reach it.
5. ~~**Manually test @wallet.**~~ **Done — it works.** `🧪🧪.emojiverse.ton` resolved and
   delivered funds in Telegram Wallet (founder-verified, mainnet). Removed from the sequence
   because it is no longer an open question; what remains of ask 7 is `.emoji` and collectibles
   display, both post-traction. Note this is @wallet/TON Space (TOP), **not** Gram Wallet
   (Anyway Labs) — step 3 is the one that reaches Gram Wallet.
6. **Ask Anyway Labs to add the collection to `api.mywallet.io/dns/getDomains`.** Not a PR —
   their server, so it cannot ride step 3. Until it lands, `isRenewable: true` is inert and
   expiry does not display in either wallet. Send it alongside the step-3 PR, as a separate
   written ask, so the mergeable half is not hostage to a server deploy.
7. **Then the tonapi asks:** `DomainSuffixes` one-liner (reverse resolution, and your emoji name
   becomes the NFT title everywhere tonapi-backed — precedent exists, two of the four current
   entries are third-party) and the `ZoneAliases` patch for `.emoji`.
8. **Bundle the `tongo/abi` schema PR** with the tonapi ask — without it every registrar call
   renders as "Smart Contract Execution · 0x…" in Tonkeeper's confirm screen.
9. **GetGems verification is post-traction** (10,000 GRAM volume, ≥10 unique owners, up to 2
   weeks, may be denied without explanation). Not a launch dependency — but note it is
   reportedly the upstream for @wallet/TON Space collectibles, so it is the indirect Telegram
   lever.

---

## Still open

- **The live zone is served by the legacy resolver, and the NFT layer is absent.**
  `emojiverse.ton`'s `dns_next_resolver` points at `0:ff4142e8…04f5` — the pre-R12
  single-contract `emoji_resolver_v2`, which holds `🧪🧪`'s record in its own `names` dict. That
  is why three wallets work today. It is also why `interfaces: []`, `get_collection_data` → exit
  11, and `/v2/nfts/collections/0:ff4142e8…` → 404: that contract is not a collection. **Both
  facts hold at once — resolution works, the NFT surface does not exist** — and closing the gap
  means migrating a production surface. Checklist and rollback:
  `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` § P1.
- **`.emoji` in Telegram Wallet is untested**, and is not implied by the working
  `.emojiverse.ton` test — different suffix, and it does not end in `.ton`.
- **Whether @wallet carries a minimum-length gate** of its own. The verified name is 19 UTF-16
  units, well clear of any Tonkeeper-style `< 8` check, so the test could not have detected one.
- **Whether @wallet's behaviour is stable.** Closed client, no changelog, no repo; the finding is
  one build on one day.
- **The regression-integrity meta-audit has never run.** Three rounds have now inverted ~60
  tests and added several hundred asserts. "Would these go red on a broken build?" is the most
  valuable unanswered question in the project. Harness: `audit/round17/ops/mutate.mjs`.
- **No subdomain delegation** (`sub.name.emojiverse.ton`) — closed without new item code.
- **No owner index.** Listing a holder's names needs an indexer. Conformant — TEP-62 says so
  explicitly — but it makes tonapi indexing a product dependency, not an enhancement.
- **6 project get-methods throw for a naive typed reader.** Explorers that auto-enumerate will
  show error rows. Mitigated by the shipped `nullable="true"` ABI.
- **Unknown-op returns exit 0** with a non-standard refund opcode (deliberate, R17-34) —
  indexers may classify the transaction as a success.
