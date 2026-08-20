# Emoji Name Service — what a user does, what it costs, what it reports

**Build:** R31 · registrar `429B0BC5A0DABB93` · collection `5906AEC77F285718` ·
item `AA2B986243C3679A` · resolver `F361D2B140F00C86`
**Every number below was read off the compiled contract in this tree, not from a prior doc.**
Where a shipped document disagrees, the contract wins and the disagreement is listed in §9.

Units are GRAM. "ops" means the operational budget the message must carry *on top of* the
licence fee — it funds the item mint, the item's prepaid storage rent, the collection hop
and the partner/referral forwarding fees. It is not a fee: most of it ends up inside the
user's own NFT.

---

## 1. The six things a user ever does

| # | Action | Contract | Permissionless? |
|---|---|---|---|
| 1 | **Register** a 2–7 emoji name | registrar — `Commit` then `Reveal` | yes |
| 2 | **Bid** on a 1-emoji (single) name | registrar — `PlaceBid`, then anyone `SettleAuction` | yes |
| 3 | **Renew** | registrar — `RenewName` | yes |
| 4 | **Make permanent** (singles only, owner only) | registrar — `MakePermanent` | owner |
| 5 | **Point the name at a wallet** (write records) | the name's **NFT item** — `SetRecord` / `change_dns_record` | owner |
| 6 | **Transfer or sell** the name | the name's **NFT item** — TEP-62 `transfer` | owner |

Singles (1 emoji) can never be bought at a list price — `Reveal` refuses them with **427**.
They exist only through auction or an admin drop.

---

## 2. Registration — the two-step flow, end to end

```
  Commit  ──── wait 60 s ────►  Reveal  ────►  name is yours, NFT item is minted
  0.05                          fee + ops       (records still empty — see §5)
```

**Step 1 · `Commit`** — 0.05 minimum (`COMMIT_MIN_VALUE`). This is a deposit against
name-squatting the commit map, **not** credited against the purchase. It is not returned.
If the user never reveals, anyone may sweep the stale commitment after it expires and
takes 0.02 of it as a bounty.

**Step 2 · `Reveal`** — must carry `licence fee + ops` or it is **refused and refunded** (406).

```
ops(register) = 0.538 + 0.003 × nameBytes          (0 resolvers, collection wired)
```

`nameBytes` is the UTF-8 length of the **canonical** name, not what the user typed.

### First-year cost, all-in

| Emoji | Tier | Licence | Typical bytes | ops | Commit | **User pays** |
|---|---|---|---|---|---|---|
| 2 | Legendary | 20 | 8 | 0.562 | 0.05 | **20.612** |
| 3 | Epic | 15 | 12 | 0.574 | 0.05 | **15.624** |
| 4 | Rare | 5 | 16 | 0.586 | 0.05 | **5.636** |
| 5 | Uncommon | 3 | 20 | 0.598 | 0.05 | **3.648** |
| 6 | Common | 1.5 | 24 | 0.610 | 0.05 | **2.160** |
| 7 | Common | 1.5 | 28 | 0.622 | 0.05 | **2.172** |
| 7 | Common, long/ZWJ | 1.5 | 107 | 0.859 | 0.05 | **2.409** |

Multi-year in one call: `licence = firstYear + (years−1) × renewal`, `MAX_YEARS = 5`.
A 5-year Legendary is 60 + 0.562 + 0.05 = **60.612**; a 5-year Common is 4.5 + 0.622 + 0.05 = **5.172**.

**The overhead is regressive.** At Legendary, ops is 2.8 % of the licence. At Common it is
**41 %**, and if the admin ever drops the Common first-year price to its real floor (0.75,
see §9.2) it is **83 %**. This is the single most user-visible number in the system and it
is what a buyer will compare against `.ton`.

**Excess is refunded** above `REFUND_DUST` = 0.01. Underpay by any amount and the whole
payment comes back with code 406 — no confiscation.

---

## 3. Auctions — how a single is won

| Parameter | Value |
|---|---|
| Reserve (immutable floor) | **150** — admin may list higher, never lower |
| Minimum raise | **+5 %** over the standing high |
| Duration | 6 h – 30 d, chosen per lot |
| **Clock starts** | at the **first bid**, not at listing |
| Anti-snipe | every bid guarantees **1 more hour** |
| Outbid refund | **full amount, no fee deducted** — the contract pays the forward fee |
| Settle | **0.05, anyone may call.** No bounty is paid to the settler |
| Unbid lot | anyone may free it after **30 days** |

A bidder's money is escrowed by the registrar and is unreachable by the admin —
`WithdrawFees` is clamped to `freeBalance()`, which subtracts escrow. Verified.

**Winning a single and making it permanent costs ≥ 150 + 1,000 ≈ 1,150.2 all-in.**

---

## 4. Renewal, grace, and permanence

| Action | Licence | ops | **Total** |
|---|---|---|---|
| Renew 1 y — single (Mythic) | 50 | 0.078 | **50.078** |
| Renew 1 y — Legendary | 10 | 0.078 | **10.078** |
| Renew 1 y — Epic | 7.5 | 0.078 | **7.578** |
| Renew 1 y — Rare | 3 | 0.078 | **3.078** |
| Renew 1 y — Uncommon | 1.5 | 0.078 | **1.578** |
| Renew 1 y — Common (6–7) | 0.75 | 0.078 | **0.828** |
| Make permanent (singles, owner) | 1,000 | 0.078 | **1,000.078** |

- **Renewals are immutable.** No setter compiles for them. A holder's carrying cost can
  never be raised — and never lowered, including by you. This is the hardest guarantee and
  the hardest constraint in the system.
- **Term cap:** 5 years per call, **10 years total, rolling from today.** Renewing past it
  fails with 448. A name can be held indefinitely by renewing; it just cannot be pre-paid
  past ten years.
- **Grace: 90 days** after expiry, and it is genuinely generous: the item's `dnsresolve`
  gates on `now < expiresAt + GRACE`, so **the name keeps resolving and keeps receiving
  funds for the whole 90 days**, the owner can still renew it, and nobody else can register
  it until the grace ends. At `expiresAt + 90 d` exactly, resolution goes dark and the name
  becomes publicly available in the same second.
- **Permanent pays back against the single renewal in 20 years** (1,000 ÷ 50). Verified.

---

## 5. Making the name actually work — records

**A freshly minted name resolves to nothing.** No issuance path writes a wallet record;
`records` is null at mint, so the DNS walk terminates with "resolved, no record". The user
must send one `SetRecord` (or the TEP-62 alias `change_dns_record`) to their own **NFT
item** before anyone can send them funds.

- Cost: ~0.05 per record (the item's own prepaid rent reserve is 0.035/record plus gas).
- Up to **8 records** per name; a 9th is refused (407).
- Records are **wiped when the name is sold or transferred**, so the buyer never inherits
  the seller's wallet address. Same-holder renewals do not wipe.
- The item cannot be made to hold a `dns_next_resolver` record (422) — the walk provably
  terminates at the item.

**This is a launch-day UX cliff.** If the mini-app does not chain a `SetRecord` onto the
purchase, every buyer's first experience is a name that exists and does not work.

---

## 6. Transfer and secondary sale

- Standard TEP-62 `transfer` on the item. **Floor: 0.04** (0.02 notify + 0.02 gas) — chosen
  so Tonkeeper's 0.05 and MyTonWallet's 0.1 defaults both work.
- Records are wiped; the term and the prepaid item rent carry across to the buyer.
- A malformed transfer body is refused and refunded (468/708), never partially applied.
- **Note:** with no resolvers configured (the shipping setting) the registrar retains
  ~0.049 of any transfer carrying ≥ 0.07. Users read that value as "gas". It is revenue.

---

## 7. What the user can read — the public metrics surface

All are get-methods on the registrar unless marked. Front ends should **quote these, never
hardcode**.

**Price and cost**
`priceRegister(count, years)` · `priceRenew(count, years)` · `firstYearPrices()` (5 values)
· `permanentPrice()` · `registerOpsBudget(nameBytes)` · `maxTotalTerm()`

> ⚠ `registerOpsBudget` returns **0.038 + 0.003×bytes when the collection is not yet wired**
> and **0.538 + 0.003×bytes once it is**. A front end that reads it during the deploy window
> caches a number 0.5 too low. Read it after wiring, and re-read it.

**Name state**
`isRegistered` · `isAvailable` · `isPermanent` · `ownerOf` · `expiryOf` · `inGracePeriod`
· `emojiCountOf` · `syncNonceOf` · `checkName(rawName, count)` (a chain-side FLOOR, not the
name policy — exit 0 means "these bytes are in the namespace at this tier", and on failure it
**throws** the error code. R30-D5: it accepts 4,918 spellings for 2,055 names and needs a
1M-gas RPC; the policy oracle is the frozen normalizer. See `integration/README.md` §6.)

**Auction state**
`hasAuction` · `auctionOf` · `auctionEndsAt` · `minNextBid` · `liveAuctionCount`
· `totalEscrowedBids`

**Business / trust metrics**
| Getter | Returns |
|---|---|
| `traction()` | `totalRevenue`, `totalNames`, `totalRegistrations`, `totalRenewals` |
| `contractInfo()` | version, names, registrations, renewals, referralBps, adminTimelock, maxEmojiCount |
| `stateBudget()` | used, ceiling, hardWall, names, commitments, lots — **the capacity gauge** |
| `freeBalance()` | treasury money that is genuinely withdrawable (escrow and reserves excluded) |
| `partnerShare()` | combined partner bps and how many partners hold it |
| `normalizationPolicy()` | policy hash and whether it is frozen |
| `pricesLocked()` · `importsLocked()` | which one-way doors have been pulled |
| `pendingAdmin()` · `pendingSigner()` · `pendingNftCollection()` | every staged authority change, publicly visible |

**On the NFT item:** `get_nft_data`, `get_domain`, `get_full_domain`, `get_records`,
`get_name_record`, `get_tier`, `dnsresolve`. **On the collection:** `get_collection_data`,
`get_nft_address_by_index`, `get_nft_content`, `royalty_params`, `dnsresolve`.

---

## 8. Timings a user experiences

| | |
|---|---|
| Commit → reveal, minimum wait | **60 s** (adjustable 60 s – 1 h) |
| Commitment expires after | **24 h** (adjustable 1 h – 7 d) |
| Price quote / attestation validity | 30 min issued, **1 h hard ceiling** |
| Term | 1–5 y per call, 10 y total rolling |
| Grace after expiry | 90 d — *the name keeps resolving and stays renewable throughout* |
| Auction | 6 h – 30 d from the **first bid**, +1 h after any bid |
| Unbid lot reclaimable by anyone | 30 d |
| Any admin/authority change | 48 h timelock, publicly staged |

---

## 9. Numbers to review before you launch

Everything here is a live decision, not a defect. Ordered by how expensive it is to be wrong.

### 9.1 Renewals are the only truly irreversible price — and tier 2 doubled without a written rationale

`docs/history/LAUNCH_PRICING.md` says, in bold: *"**Do not raise renewals.** A 5 GRAM tier-2
renewal reads fine at $1.50 but becomes **$41/yr at the ATH** — the level where people
simply stop paying, and you would have no lever."*

**The contract ships 10.** Double the number that document called unpayable. At the ATH
band the docs cite, Legendary renewal is ~$82/yr and Epic ~$62/yr; tier 2 crosses the
project's own "$25/yr is where holders lapse" threshold at a GRAM price of about **$2.50**.

No document records the decision to double it. **Either re-decide it or write down why** —
after Monday there is no setter, for you or anyone.

### 9.2 The published price floors are wrong on the downside, everywhere

`docs/PRICING.md` and four other docs publish first-year bounds of "±4×" (`5–80`, `3.75–60`,
`1.25–20`, `0.75–12`, `0.375–6`). A second, independent check (`ERR_PRICE_BELOW_RENEWAL`,
475) refuses any first-year price below that tier's renewal. Measured on-chain:

| Tier | Published floor | **Real floor** |
|---|---|---|
| Legendary | 5 | **10** |
| Epic | 3.75 | **7.5** |
| Rare | 1.25 | **3** |
| Uncommon | 0.75 | **1.5** |
| Common | 0.375 | **0.75** |

The band is **÷2 to ×4**, not ±4×. Your downside response to GRAM appreciation is **half**
what every document promises — which weakens the main argument for not pulling `LockPrices()`.

### 9.3 The public namespace is capped at ~30,200 names, and it is in no document

R24-5's cell-budget guard closes at **30,207** total entries (names + live commitments +
live auction lots). `NAMES_SOFT_CAP = 32,000` sits *above* it and can therefore never fire
on the public path. Past the cap, a lapsed name can only be re-issued by `AdminMint`.

That is the lifetime ceiling on public first-year revenue — roughly **45k–90k GRAM**
depending on tier mix. Decide whether to publish it. An integrator or an investor will find
it either way.

### 9.4 ZWJ pricing runs *against* the buyer, not against you

A ZWJ-joined run always counts as **one** unit on chain, so a name displaying three glyphs
can price as Legendary (20/10) rather than Epic (15/7.5) — the buyer pays **33 % more**,
forever. There is no revenue leak in either direction.

What is real: the **scarcity premise under tiers 2–3 is fictional** (2-unit and 3-unit names
can be manufactured without limit by joining runs), and the look-alike is a standing
impersonation surface. Sharpest edge: `checkName` returns `ok(1)` for a six-emoji ZWJ run,
so **your auction tooling must never treat such a name as a Mythic single.**

### 9.5 Self-referral is a standing 5 % discount

The referral guard needs three distinct addresses; one extra wallet defeats it, at ~0.01
cost against a 1 GRAM payout on a Legendary. Either accept it as a posted discount, set
`referralBps = 0` and run referrals through admin-set KOL rates only, or leave it — but
`traction()` under-reports revenue by exactly the leaked share, and `traction()` is the
number outsiders judge you on. The code comment currently claims the guard works.

### 9.6 Smaller items worth a decision

- **The ops overhead is regressive** (§2). If Common is meant to be the volume tier, 0.622
  of overhead on a 1.5 licence is the number to argue about, and the only lever is the
  first-year price, not the overhead.
- **`SetPermanentPrice` has no floor cross-check** — one un-timelocked admin message can put
  the permanent upgrade at 250 (five years of Mythic renewals). Settle the price, then
  either lock prices or move admin to multisig first.
- **`priceRegister(count, 10)` returns 0** — `MAX_YEARS` is 5. The "ten-year prepay" figure in
  `docs/PRICING.md` (and its arithmetic: 100 at Legendary, should be 110) is not buyable in
  one call.
- **Nobody is paid to settle an auction.** `SettleAuction` is permissionless and pays no
  bounty. Run the bot yourself or a won lot sits with the winner's money escrowed.
- **Nothing is monitored.** `stateBudget()`, `freeBalance()` and `traction()` are implemented
  in the contract and read by no script, dashboard or alarm in the repo.

---

## 10. One-line summary for the mini-app

> Pick a name → pay 0.05 to commit → wait a minute → pay the price plus ~0.56–0.87 of
> ops → the name is yours as an NFT → **send one more message to point it at your wallet** →
> renew annually at half the buy-in price, forever, at a rate nobody can ever raise.
