# Front-End Touchpoints

Everything the mini-app and the Vercel signer must know about the contracts.
Written for the front-end developer; no Tolk required.

**Golden rule: never hardcode a price, a limit, or a rule.** Every number below
is readable from a get-method or exported from `wrappers/`. Anything you copy
into the UI will drift.

---

## 1. Pricing — six tiers

| Count | Tier | Buy + first year | Renewal / yr |
|---|---|---|---|
| 1 | **Mythic** | auction only, 150 GRAM reserve | 50 |
| 2 | **Legendary** | 20 | 10 |
| 3 | **Epic** | 15 | 7.5 |
| 4 | **Rare** | 5 | 3 |
| 5 | **Uncommon** | 3 | 1.5 |
| 6–7 | **Common** | 1.5 | 0.75 |
| single → permanent | — | 1,000 one-off | — |

**6 and 7 share the Common tier.** Five is now its own tier — if your UI still
says "5+", it is out of date.

> The launch defaults are declared **only** in `wrappers/EmojiRegistrarV4.ts`
> (`DEFAULT_PRICES`). The contract deliberately does not restate them, so there
> is one source of truth.

Read prices live, never from a constant:

```ts
priceRegister(emojiCount, numYears)  // total buy-in, first year included
priceRenew(emojiCount, numYears)     // renewal only
firstYearPrices()                    // (p2, p3, p4, p5, p67) — 5 values now
permanentPrice()
```

First-year prices are admin-adjustable within ±4× of launch. **Renewals are
immutable** — no setter exists, so a holder's carrying cost can never rise. Say
so in the UI; it is a real differentiator.

`TIER_NAMES` and `RENEWAL_PRICES` are exported from
`wrappers/EmojiRegistrarV4.ts` for display only.

---

## 2. Message value: price is not the whole cost

Every op needs the price **plus an ops budget** — the gas the registrar spends
minting the NFT and syncing resolvers. Under-funding gives `406`
(`ERR_INSUFFICIENT_PAYMENT`) or, if very short, `-14` (out of gas).

**R25-B4: THE REGISTER LINE BELOW WAS STALE BY UP TO 4.2×, AND THIS IS THE PAGE
A FRONT END IS BUILT FROM.** It published `0.118 + 0.002 x nameBytes`, citing
`MINT_VALUE = 0.08`. That constant no longer exists: R20-5b/R22-1 replaced it
with **`MINT_VALUE_FUNDED = 0.5`** (`ITEM_FULL_RENT` 0.48 + `MINT_HOP_GAS` 0.02),
and R23 moved the per-byte term from 0.002 to **0.003**. The real floor is
**`0.538 + 0.003 x nameBytes`**:

| nameBytes | contract | the old line | ratio |
|---|---|---|---|
| 8 | **0.562** | 0.134 | 4.19× |
| 24 (a typical 6-emoji name) | **0.610** | 0.166 | 3.67× |
| 110 (the TEP-81 max) | **0.868** | 0.338 | 2.57× |

A registration built from the old figure gets **406 and a refund** — *after* the
user has paid for and completed the commit, so they lose the commit gas and the
name is still free for anyone else to take. The renew, permanent and settle
lines were correct and are unchanged.

The register row is confirmed against five live `registerOpsBudget()` reads on
the MyLocalTon rehearsal (22 / 24 / 27 / 29 / 30 bytes → 0.604 / 0.610 / 0.619 /
0.625 / 0.628), matching `0.538 + 0.003 x nameBytes` to the nanoton.

Read from `emoji_registrar_v4.tolk` (`opsBudgetRegister` `:1478`,
`REGISTER_COMPUTE_PER_BYTE` `:1597`; the renew arm at `:4140`), with
`MINT_VALUE_FUNDED = 0.5`, `EXPIRY_VALUE = 0.05`, `SYNC_VALUE = 0.012` and
`MAX_PARTNERS = 4`:

```
register  =  priceRegister(count, years)  +  0.538 + 0.003 x nameBytes  +  0.012 x resolverCount()
renew     =  priceRenew(count, years)     +  0.078                      +  0.012 x resolverCount()
permanent =  permanentPrice()             +  0.078                      +  0.012 x resolverCount()
settle    =  0.05 GRAM
```

> ### ⚠ `registerOpsBudget()` reads 0.5 too LOW until the collection is wired
> The 0.5 in the register row is the mint leg, and `opsBudgetRegister` adds it
> only `if (cfg.nftCollection != null)`. During the deploy window — after the
> registrar is up but before `ConfirmNftCollection` lands — the getter returns
> `0.038 + 0.003 x nameBytes`. A front end that reads and caches it in that
> window ships a number that under-funds every registration by 0.5 GRAM.
> **Quote the getter, but not before preflight `C-1` is green.**

(The flat halves already include the collection leg — `MINT_VALUE_FUNDED` 0.5 for
registration, `EXPIRY_VALUE` 0.05 for the other two — and `MAX_PARTNERS x 0.002`
of forwarding fees, so the figure does not move with how many partners are
configured at the moment of a sale.)

**QUOTE THE GETTER, DO NOT COMPUTE.** `registerOpsBudget(nameBytes)` returns the
register figure straight from the contract, including the per-byte term and the
current resolver count. `nameBytes` is the UTF-8 length of the CANONICAL form —
the same bytes you put in `rawName`, not what the user typed.

**The per-resolver term applies to every op, not just renewal.** Read
`resolverCount()` and compute — do not hardcode. The resolver set is capped at
**3** (`MAX_RESOLVERS`; `ERR_TOO_MANY_RESOLVERS`, 454), so the term is bounded.
It was 8 until V7-1b lowered it, because at 8 a legitimate sale funded at the
item's own asserted minimum left 6 of 8 resolvers unpaid; this page kept quoting
the old cap.

(Registration's true budget is the larger of the two — it mints the NFT as well
as syncing resolvers. Earlier revisions of this page said renewal was higher and
gave the wrong reason.)

Overpayment is refunded automatically, so err high.

---

## 3. Registration is two steps, always

Direct registration does not exist. Every public registration is commit → wait →
reveal, which is what stops a front-runner stealing the name out of the mempool.

```ts
1. commitBody(commitmentHash(nameHash, salt, USER_WALLET))   // 0.1 GRAM
2. wait commitMinDelay seconds                               // default 60
3. revealBody({ ... })                                       // price + ops
```

Read the window with `commitTiming()` → `(minDelay, maxAge)`. Defaults are 60s
and 24h.

**R14-2: the commit floor is now 0.05 GRAM, not 0.02.** Anything below it is
refused with `406`. The 0.1 above still works and is still the recommended send —
it leaves headroom — but a front end that quoted the old floor exactly will now
fail every registration at step 1. The floor doubles as the handler's gas ceiling
(value buys gas), so 0.05 is headroom rather than cost: it is invisible against
the 1.5-110 GRAM the same user is about to spend at step 3, and it is what makes
the permissionless `SweepCommitment` bounty self-funding — see the note on
`COMMIT_MIN_VALUE` in `contracts/emoji_registrar_v4.tolk`.

**Store the salt.** It is random, client-side, and if the user loses it before
revealing, the commitment is dead and they must start over. Persist it against
the wallet address, not in component state.

**The commitment binds to the sender.** Commit and reveal must come from the
same wallet or the reveal fails with `413`.

---

## 4. Name rules — validate before you charge anyone gas

Call `normalizeEmojiName(input)` from `wrappers/normalization.ts` on every
keystroke. It returns `{ ok, canonical, emojiCount, reason }`. Show the
`canonical` form before the user commits — that is the string that gets
registered.

| `reason` | Show the user |
|---|---|
| `skin_tone` | Skin-tone modifiers are not part of the namespace. |
| `confusable_variant` | Not available — *(survivor)* is the registrable form. |
| `not_emoji` | That character is not an emoji. |
| `text_presentation` | Use the emoji form. |
| `invisible_char` | Contains an invisible character. |

### VS-16 is normalised INTO the name, not out of it (V7-25)

`normalizeEmojiName()` returns the canonical string with the emoji-presentation
selector **present** wherever it is required. `❤` and `❤️` are the same name and
hash identically — but the stored form is `❤️`, so the name pins its own
rendering rather than leaving it to the viewer's font.

Two consequences for the front end:

- **Always display and submit `result.canonical`**, never the raw input. The byte
  table below counts canonical bytes.
- A name may be 3 bytes longer per text-presentation emoji than the user typed.
  Show the remaining byte budget from the canonical form.

**Two rules are enforced in the VM, not just by the signer** — a name breaking
either is rejected on-chain even with a valid signature:

- **Skin tones** (U+1F3FB–1F3FF) anywhere, including inside ZWJ sequences → `440`
- **Blocked confusables** — 37 emoji across 10 look-alike classes, each with a
  designated survivor → `450`

The blocked list is in `BLOCKED_GROUPS`. Emit it as JSON at build time; do not
retype it.

**Look-alike warnings are separate and advisory.** `lookalikeWarnings(name)`
returns pairs that are distinguishable but risky — flags especially
(🇹🇩/🇷🇴, 🇮🇩/🇲🇨/🇵🇱, 🇸🇮/🇸🇰/🇷🇺). These are **registrable**. Warn at
registration, and again anywhere a name is shown to someone about to send funds.

### Length: emoji count is not the real limit

The namespace is 2–7 emoji, **but** TEP-81 caps the whole DNS name at 127 bytes,
and the contract enforces `MAX_NAME_BYTES = 110` (read `maxNameBytes()`).
Exceeding it gives `451`.

*This said 111 until R26; **R24-3 moved it to 110** and it is not an off-by-one
to shrug at. The bound is the TEP-81 ROOT QUERY, `"\0" + "ton\0" +
"emojiverse\0" + label + "\0"`: at the ceiling the name is 110 B, its internal
form is 126 B, and the leading self byte makes **127 exactly**. The old
derivation forgot that byte, so a 111-byte name was registrable, mintable and
permanently unresolvable — tonweb throws while BUILDING the cell, before
anything is sent. Read `maxNameBytes()` rather than hard-coding either number.*

That bites only on long ZWJ sequences:

```
🚀 plain      4 bytes  ->  7 fit
❤️ VS-16      6 bytes  ->  7 fit
🇮🇹 flag       8 bytes  ->  7 fit
👩‍💻 profession 11 bytes ->  7 fit
👨‍👩‍👧‍👦 family    25 bytes ->  only 4 fit
```

Show remaining byte budget alongside emoji count when the name is ZWJ-heavy.
Do not promise "up to 7" unconditionally.

---

## 5. Singles are never publicly registrable

`emojiCount === 1` always fails with `427`, at launch and after a lapse. Singles
come from admin auction drops or AdminMint only. **A lapsed single does not
become claimable** — it returns to the locked pool and waits to be re-listed.

Do not offer a "register" button for a single. Offer "watch for the next drop".

---

## 6. Auctions

```ts
hasAuction(nameHash)                    // is there a lot?
auctionOf(nameHash)                     // (highBidder, highBid, startBid, endsAt, numYears)
minNextBid(nameHash)                    // what to send next
auctionEndsAt(nameHash)                 // 0 = listed, clock not started
```

- `endsAt === 0` means **no bids yet** — the clock starts on the first bid, so a
  lot never quietly expires unsold. Show "open, no bids" rather than a countdown.
- Every bid guarantees **at least one more hour**. A countdown can jump forward;
  re-read `auctionEndsAt` after each bid rather than counting down locally.
- Minimum raise is **+5%**. Always send `minNextBid()`, never a computed value.
- Outbid bidders are refunded automatically and in full, with opcode
  `0x557cea20` so you can label it "outbid refund" in history.
- **Settlement is permissionless.** Anyone can settle for 0.05 GRAM once the
  clock runs out. Offer a "claim" button to the winner rather than making them
  wait on you.

---

## 7. Resolution and records

A registered name resolves only once its owner sets a wallet record — a fresh
registration resolves to *nothing*. Prompt for it immediately after purchase or
users will think the name is broken.

```ts
setRecordBody({ labelHash, category: CATEGORY_WALLET, record: walletRecordCell(addr) })
```

**Transfer wipes every record.** Selling a name clears it so it can never
resolve to the seller. The buyer must set their own record; say so on both
sides of a sale.

> ### ⚠ CANCELLING A LISTING ALSO WIPES THE SELLER'S RECORDS
> **List → cancel is TWO genuine owner changes**, not one round trip that the
> chain unwinds. Listing sends the item to the marketplace's escrow contract
> (`ownerChanged` → `storage.records = null; storage.recordCount = 0`), and
> cancelling sends it back (`ownerChanged` again → wiped again, since the wipe
> fires on arrival, not on departure). Nothing sold, and the name has stopped
> resolving to the seller's wallet.
>
> **This is correct security behaviour and it is not going to change.** The wipe
> is what guarantees a name can never resolve to its previous holder, and it is
> enforced *in the same transaction that moves ownership* rather than three
> messages later — which is the property V7-1 existed to get. A wipe that tried
> to be clever about "returning" owners would have to trust the escrow's word
> about who the real owner is, which is precisely what the guarantee refuses to
> do.
>
> **So it is a copy problem, not a contract problem.** Tell the seller, on the
> cancel button and again on the confirmation:
>
> > *Delisting returns the NFT but clears its DNS records. Re-set your wallet
> > record afterwards or the name will not resolve.*
>
> Then offer the re-set as a one-tap follow-up:
> `setRecordBody({ labelHash, category: CATEGORY_WALLET, record: walletRecordCell(addr) })`.
> A seller who delists and walks away has a name that silently resolves to
> nothing, and the first thing they will do about it is report a bug.

> ### ⚠ A TEP-62 `transfer` has a value floor, and under-funding it BURNS the attachment
> **R16-5 / FLOOR-3.** Attach at least
>
> ```
> forward_amount + 0.04 GRAM        (NOTIFY_VALUE 0.02 + MIN_TRANSFER_GAS 0.02)
> ```
>
> Measured on a live node by bisection, to the nanoton: largest **refused**
> value 39,999,999; smallest **accepted** 40,000,000.
>
> **The refusal is a `throw`, not a refund.** `emoji_nft_item.tolk` has no
> `refundAndStop` anywhere — every `AskTransfer` guard is `assert … throw`
> (412 `ERR_INSUFFICIENT_VALUE`). On TVM a throw returns the value only when the
> SENDER set the bounce flag, and R8-12 measured OpenMask stripping it. A
> bounce-stripping wallet that under-funds therefore **loses the whole
> attachment, silently, with the name still where it was**.
>
> Tonkeeper's 0.05 and MyTonWallet's 0.1 defaults both clear it, so the common
> paths are safe — this is for hand-rolled integrations. **Set the bounce flag
> on owner-only ops.** `ResyncOwner` carries the same 0.04 floor.
>
> The same applies to `SetRecord`: it is not a paid path either, so every guard
> throws and a non-bounceable write that is refused keeps the value at the item.

**Expiry is enforced at the ITEM (R12: records live there; the item refuses a write past expiry+grace with 406).** Past `expiresAt + 90 days` a name stops
resolving entirely, even before anyone re-registers it. `name_term(labelHash)`
returns `(expiresAt, resolvableNow)`.

Resolution is **root-agnostic**: the same name answers identically under
`.emojiverse.ton`, a future `.emoji`, or `.emj`. The resolver never sees the
parent.

> ### ⚠ PUBLISH THE FQDN. `.emj` LOSES MOST OF THE NAMESPACE INSIDE TONKEEPER
> Tonkeeper's `seeIfInvalidDns` starts with `value.length < 8` — **UTF-16 units**,
> not bytes, not emoji — and it runs **client-side, before any network call**.
> There is nothing to fix on our side and nothing to retry: the name is rejected
> in the text field.
>
> Measured over the 1,855 one-emoji canonical units in the frozen table:
>
> | Spelling | Suffix (UTF-16 units) | Names DROPPED before any request |
> |---|---|---|
> | `<name>.emj` | 4 | **1345 of 1855** |
> | `<name>.emoji` | 6 | 58 of 1855 |
> | `<name>.emojiverse.ton` | 15 | **0 of 1855** |
>
> A BMP pictographic — ☀ ☂ ☎ ⚡ — is ONE UTF-16 unit, and an astral one is two, so
> a single-emoji name plus `.emj` is 5 or 6 units and never reaches the gate's
> threshold. Multi-emoji names clear it sooner, which is exactly why the number
> is a namespace loss rather than a total outage and therefore easy to miss in
> testing: it fails for the shortest, most valuable names first.
>
> **So: `.emj` and `.emoji` are for surfaces we control — our own UI, our own
> deep links, copy the user reads. Put `.emojiverse.ton` on every string that
> leaves us:** share sheets, QR payloads, `href`s, Telegram messages, marketplace
> metadata, anything a user might paste into a wallet. The three spellings are
> one name with one owner and one record set; only the FQDN survives every
> client, and it is the only spelling unmodified tonapi resolves anyway.

---

## 7a. Tier is on the NFT — no second call needed

Every item stores its own tier, so a marketplace or indexer can render rarity
straight off the NFT without touching the registrar.

```ts
get_tier()       -> (emojiCount, syncNonce)
get_name_data()  -> (index, owner, expiresAt, emojiCount, isReserved)
```

`emojiCount` maps 1 Mythic · 2 Legendary · 3 Epic · 4 Rare · 5 Uncommon · 6-7
Common (`TIER_NAMES` is exported for display). `get_name_data()` is the one call
worth wiring into a Getgems-style listing: identity, owner, term, rarity and
reserved flag in a single round trip.

`syncNonce` is internal plumbing (it stops a stale ownership sync from reverting
a re-registration). Do not surface it; it is returned only because reading it is
useful when debugging a desync.

---

## 7b. A name listed on a marketplace can be FORFEITED while it sits in escrow

**This is the one way a holder loses a name without doing anything wrong, and no
wallet will warn them, because the registry names the escrow as the owner.**

### What happens

A seller lists a name. The item moves to the marketplace's escrow contract, which
is now the owner of record — at the item, at the collection and at the registrar.
The listing outlives the term. At `expiresAt + GRACE` (90 days) the name lapses
with the escrow holding it, and **both exits close in the same second**:

| Attempt | Answer |
|---|---|
| escrow releases the NFT (TEP-62 `transfer`) | **410** `ERR_EXPIRED` — the item refuses; `isWithinGrace()` is a strict `<` |
| anyone sends `RenewName` | **408** `ERR_NAME_EXPIRED` — the registrar refunds; `now >= expiresAt + GRACE` |

There is no recovery path. Not for the seller, not for the marketplace, not for
an admin. The name is released and **a stranger may re-register it** — and buy
the NFT out from under the escrow's listing while they are at it.

### Exposure, exactly

```
listing_duration  >  remaining_term_at_listing + 90 days
```

Nothing else is required. No attacker, no bug, no missed message: an unsold
listing and a calendar are enough.

### The mitigation is free, and it is not a contract change

**Renewal is PERMISSIONLESS.** Anyone may renew anyone's name — the seller, the
marketplace, the escrow contract itself, a watcher bot, a stranger. It requires no
signature from the owner, it **never moves ownership**, it never pays a referral,
and it works through the whole 90-day grace, right up to the last second before
408. So:

- **Carry the expiry in the listing.** A marketplace that shows a price and not an
  expiry is selling an asset whose remaining life it has chosen not to display.
  `get_name_data()` returns `expiresAt` in the same call as owner and tier — there
  is no extra round trip to make.
- **Refuse or warn on a listing that outlives the term.** If
  `listing_expiry > expiresAt + 90d`, say so before the seller signs.
- **Renew from the escrow, or let anyone renew.** Because renewal is
  permissionless, a marketplace can keep every listed name alive with a bot and
  never hold a key. So can the seller, mid-listing, without delisting.
- **Warn the seller directly.** They are the only party who loses, and they are
  the only party the chain no longer identifies as the owner — so they are the one
  party no wallet, explorer or renewal reminder will reach. Every "your domain
  expires soon" notification in the ecosystem is keyed on the owner, and during a
  listing that is the escrow.

### Why the contract does not fix this itself

Freezing the clock for escrowed names would mean the registrar deciding which
contracts are marketplaces, which is an allowlist and a governance surface. And a
name that stopped expiring while "listed" is a name anyone can park forever by
listing it at an absurd price. Forfeiture on lapse is the same rule for every
holder; permissionless renewal is the answer, and it costs nothing to wire.

---

## 8. Lifecycle states to render

```
LIVE       now < expiresAt                       normal
GRACE      expiresAt <= now < expiresAt + 90d    expired, still the holder's;
                                                 renewable by anyone; still resolves
RELEASED   now >= expiresAt + 90d                2-7: anyone may register
                                                 1:   returns to the locked pool
PERMANENT  isPermanent === true                  never expires, never renewable
```

```ts
isAvailable(nameHash)     // true once released
inGracePeriod(nameHash)   // true during grace
isPermanent(nameHash)
expiryOf(nameHash)
```

**Renewal is permissionless.** Anyone may renew anyone's name — useful for gifts,
and worth exposing. It never pays a referral.

**Total term is capped at 10 years** from now (`maxTotalTerm()`). A renewal that
would exceed the horizon fails with `448`; grey out year options that would
overshoot rather than letting the transaction fail.

---

## 9. Referrals

- 5% public by default; per-address KOL rates up to 33%.
- **Registrations only. Never renewals.** Do not show referral earnings on a
  renewal flow.
- Self-referral pays nothing — the contract checks buyer ≠ referrer.
- `referrerRate(address)` returns the effective rate for a given referrer.

---

## 10. Error codes worth translating

| Code | Meaning | Suggested copy |
|---|---|---|
| 402 | bad signature | "Signature expired — please retry." |
| 405 | name taken | "Already registered." |
| 406 | underpaid | "Not enough GRAM — try again." |
| 408 | expired | "This name has lapsed and cannot be renewed." |
| 413 | no commitment | "Start over — the reservation was not found." |
| 414 | commit too new | "Please wait a few more seconds." |
| 415 | commit expired | "Reservation expired — start over." |
| 425 | attestation expired | "Session timed out — retry." |
| 427 | single locked | "Single emoji are released through drops only." |
| 432 | bid too low | "Bid at least {minNextBid}." |
| 434 | unavailable | "Not available — in a drop or still held." |
| 440 | skin tone | "Skin-tone modifiers aren't part of the namespace." |
| 450 | confusable | "Not available — {survivor} is the registrable form." |
| 451 | too long | "Too long — this name exceeds the DNS byte limit." |
| 448 | term too long | "Maximum total registration is 10 years." |
| -14 | out of gas | "Not enough GRAM for network fees." |

**Those are the REGISTRAR's numbers.** One number means different things at
different contracts — 401 is `notAdmin` at the registrar and `notOwner` at an
item — so switch on *which contract answered* before you switch on the code.
`ErrRegistrar`, `ErrCollection`, `ErrItem` and `ErrResolver` in
`wrappers/EmojiNft.ts` are four separate maps for exactly this reason (R17-39).

These four come back from the **NFT ITEM**, and a wallet reaches all four
without your UI being involved:

| Code | Meaning | Suggested copy |
|---|---|---|
| 401 | not the owner | "This name is not in this wallet." |
| 410 | lapsed past grace | "This name has expired and can no longer be transferred." |
| 412 | under the transfer floor | "Attach at least 0.04 GRAM plus the forward amount." |
| 477 | renewal is not an item op | "Renew from the app — this button cannot extend an emoji name." |

**477 is the one to wire first.** It is what Tonkeeper's **Renew** button gets,
every time: that button sends `change_dns_record` with `key = 0` and no ref
straight at the NFT item, and our term lives in the registrar. The item refunds
and answers 477 rather than render a renewal that did not happen (measured:
0.019764 of 0.02 returned on a bounceable send; a bounce-stripping wallet gets
the refund too, which is why it is a `RejectedRefund` and not a throw).

---

## 11. Signer service (Vercel)

**CHANGED IN R24 — every signer must be updated. Old signatures are invalid.**

**This section was WRONG from V7 until R24.** It omitted the `purpose` byte
(R14-1) that the chain has hashed since then, so a signer built from the text
below produced a preimage the registrar refused with **402** on all four
issuance paths. R24-1 then added a second field to the same cell. Both are here
now, and `audit/round17/signer/A_preimage.spec.ts` A4 drives a signature built
from *this block* through all four doors on every CI run, so it cannot drift
again silently.

The attestation preimage is:

```
H( nameHash:256 ‖ emojiCount:16 ‖ contentHash:256 ‖ sigValidUntil:64
   ^[ 0x454E5303:32 ‖ registrarAddress:267 ‖ normalizationPolicyHash:256
      ‖ purpose:8 ‖ boundSender:267 ] )
```

`^[...]` is a **ref**, not inline bits. Field by field:

**Top cell — 592 bits, 1 ref.**

| off | bits | field | notes |
|---|---|---|---|
| 0 | 256 | `nameHash` | `sha256` over the canonical name's UTF-8 **data bits** (`slice.bitsHash()` on chain, `regNameHash()` off chain) |
| 256 | 16 | `emojiCount` | must equal `emojiUnitsOf(rawName)`; the chain segments the bytes itself and refuses a disagreement with 456 |
| 272 | 256 | `contentHash` | the **cell hash** (`.hash()`) of the TEP-64 content cell built by `uriSuffixCell` |
| 528 | 64 | `sigValidUntil` | absolute unix seconds. The message body carries the same number; a mismatch is a 402 |
| 592 | — | `^domain` | the ref below |

**Domain cell (the ref) — 830 bits, 0 refs.**

| off | bits | field | notes |
|---|---|---|---|
| 0 | 32 | `ATTESTATION_DOMAIN` | `0x454E5303` = `"ENS\x03"`. **Bumped from `0x454E5301` in R24-1**, so every signature issued under the old, unbound preimage is dead rather than silently mis-scoped |
| 32 | 267 | `registrarAddress` | `contract.getAddress()` — the registrar the signature is for (V7-29a) |
| 299 | 256 | `normalizationPolicyHash` | read `normalizationPolicy()` per request; changing it revokes every outstanding attestation (V7-29b) |
| 555 | 8 | `purpose` | `ATT_PURPOSE`: **1** reveal, **2** startAuction, **3** adminMint, **4** adminImport (R14-1) |
| 563 | 267 | `boundSender` | **R24-1** — the address that will SEND the message this signature is spent on |

Hash primitive: the **cell representation hash** (`.hash()` / `endCell().hash()`),
not `slice_hash` / `bitsHash`. Verified on chain with `CHKSIGNU` (Ed25519).

**`storeAddress` encoding, because it is the part people get wrong.** Both
address fields are written with `store_slice`/`storeAddress` over a
`MsgAddressInt`, i.e. `addr_std$10 anycast:nothing workchain:int8
address:bits256` — **267 bits**, never 256. Consequences:

* the raw form `0:abc…`, the bounceable `EQ…` form and the non-bounceable `UQ…`
  form all hash **byte-identically**: the bounceable flag lives only in the
  base64 wrapper and never appears in `MsgAddressInt`. Do not normalise, and do
  not strip the workchain;
* it **binds the workchain**. A masterchain twin of the same account hash is a
  different preimage. This is a deliberate asymmetry with `commitmentHash`,
  which drops the workchain — a masterchain twin satisfies the commitment and
  fails the attestation, which fails closed;
* `@ton/core`'s `beginCell().storeAddress(addr)` does all of this for you. In
  another language, write `10` (2 bits), `0` (1 bit, anycast absent), the
  workchain as a **signed** int8, then the 256-bit account hash.

Use `attestationHashV2(nameHash, emojiCount, content, sigValidUntil, registrar,
boundSender, policyHash, purpose)` — `registrar` **and** `boundSender` are
**required** positional arguments, and `signAttestationV2` throws without either.
`policyHash` and `purpose` have defaults (`0n` and `ATT_PURPOSE.reveal`), which
are right for a public reveal on a registrar with no published policy and wrong
for everything else.

Front ends should call **`verifyAttestation({ nameHash, emojiCount, content,
sigValidUntil, registrar, boundSender, policyHash, purpose, signature,
signerPublicKey })`** against the address TonConnect actually returned *before*
asking the user to sign a transaction. The binding is hashed, never transmitted,
so a mis-bound signature is indistinguishable from any other bad signature on
the wire — the chain answers a bare 402 after the gas is spent.

The signer must:

1. Run `normalizeEmojiName()` and refuse anything not `ok`. It now returns
   `too_long` and `too_many_emoji` as well, so it enforces every bound the chain
   enforces — a name that fails here can never be registered (V7-32).
2. Attest the **canonical** form, never raw user input.
3. Use **short** validity windows — minutes. **The chain now enforces a ceiling:
   `MAX_SIG_WINDOW` is 3600 seconds, and `sigValidUntil > now + 3600` is refused
   with 425 on all four issuance paths** (R14B1-16, closing O-8). `Reveal`
   refunds; `StartAuction` / `AdminMint` / `AdminImport` throw. The old wrapper
   default was `4102444800` — the year 2100 — which made every attestation a
   73-year bearer credential for its (name, tier, URI); a signature harvested
   from a *successful* reveal was measured re-registering the same name a year
   later. The wrapper now defaults to `now + 1800` via `defaultSigValidUntil()`.
4. Read `normalizationPolicy()` from the registrar it is signing for, per
   request, rather than caching it. Changing the policy **revokes every
   outstanding attestation** — that is the point of the lock (V7-29b).
5. Pass the registrar's own address. A key may now safely be shared across
   deployments, but a signature may not: it is valid only for the registrar it
   names (V7-29a).
5b. **Pass `boundSender` — the PAYER, not the recipient (R24-1).** This is the
   address that will send the `Reveal` / `StartAuction` / `AdminMint` /
   `AdminImport` message: the connected wallet for a purchase, the admin wallet
   for the three admin doors. It is *not* `parties.newOwner`, which stays
   deliberately UNSIGNED so gifting still works — pay from A, deliver to B.
   A signer service must therefore take the connected address as part of the
   REQUEST and refuse to sign without it; issuing one attestation and letting
   any caller spend it is exactly the bearer-credential the binding removes. A
   failed `Reveal` publishes `rawName`, `nameHash`, `content` and the full
   512-bit signature on chain in the clear, and ~15 refund paths reach that
   state without consuming it — before R24-1 anyone watching could spend it.
5c. **Pass the right `purpose` (R14-1).** One purpose per door, always. Signing
   everything as `reveal` because it is the default reintroduces the finding for
   the three admin paths; "fixing" that by moving to a single shared purpose
   undoes it entirely.
5d. **A PUBLIC endpoint must sign `reveal` and nothing else (R30-F3).** `purpose`
   is caller input, and validating it only as "an integer 1..4" is not enough.
   Purposes 2, 3 and 4 are the three admin doors: each asserts
   `in.senderAddress == st.admin` and then binds *that* address into the preimage,
   so an attestation for them is spendable only by the admin — and a public endpoint
   that signs them on request hands a stolen admin key everything it needs to mint
   the unsold namespace, including `numYears == 0` permanent names, with no signer
   compromise at all. `UpdateSigner`'s 48-hour timelock buys nothing if the attacker
   never needed the key it protects. Refuse 2/3/4 on the public route (the reference
   service answers `403 ADMIN_PURPOSE`) and produce admin attestations from a tool
   that reads the seed directly — `emojiverse-signer/tools/sign-admin.ts`.
6. Attest `emojiCount` equal to `emojiUnitsOf(rawName)`. The chain segments the
   bytes itself and refuses any disagreement with exit 456, so the signer can no
   longer set the tier — it can only agree with it. Ask the contract when in
   doubt (V7-28).
7. Build the item's `content` with **`uriSuffixCell`**, never `snakeCell`. The
   latter prepends the TEP-64 `0x00` ContentData tag, which lands a NUL byte in
   the middle of the minted metadata URI; the chain now refuses it with exit 460
   (V7-31).

### Signer rotation is now a two-step, timelocked operation

`updateSignerBody(newKey, proof)` only **stages**. `proof` must be the NEW key's
signature over `H(0x454E5302 ‖ registrar ‖ newKey)` — generate it with
`signSignerRotation()`. After `adminTimelock` seconds anyone may send
`applySignerBody()`; the admin may abort with `cancelSignerBody()` before then.
Watch `pendingSigner()` — it returns `(key, appliesAt)` for the whole window.

`wrappers/normalization.ts` is the canonical implementation. The signer and the
mini-app must import the same module — two copies will drift.

---

## 12. Monitoring

- **Lapsed singles.** Nothing re-lists automatically; TON has no timers. Run a
  job over your issued singles checking
  `isAvailable(h) && emojiCountOf(h) === 1` — that set is "awaiting re-listing".
- **Withdrawals.** Always read `freeBalance()` before withdrawing. The raw
  balance includes escrowed auction bids that are not yours. Withdraw slightly
  **less** than `freeBalance()`: the getter runs with no storage phase and the
  handler runs after one, so an exact-`freeBalance()` withdrawal reverts with 449
  (`docs/V7_FINDINGS.md` → Still open, O-10).
- **Admin timelocks.** `adminTimelock()` and `adminTransferReadyAt()` now report
  the value that will actually apply, and `pendingAdminTimelock()` shows a staged
  decrease before it lands. Alarm on all three — a staged 48h→1h decrease is the
  cheapest early warning of a compromised admin key there is (V7-33).
- **Signer rotation.** Alarm on `pendingSigner()` becoming non-zero. That is the
  whole security value of V7-30: the key is public for the entire window before
  it is live.
- **Desync heal.** If a name's registry owner and NFT owner disagree after a
  transfer, anyone can send `resyncOwnerBody()` to the item to re-push the truth.
