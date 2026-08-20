# Auction Design — Comparison Against Fragment (telemint) & TON DNS
**July 23, 2026 · 4 improvements adopted, 2 rejected with reasoning**

The auction is the highest-risk component in the system, so it was compared
line-by-line against the two production, battle-tested TON auction contracts:

- **`TelegramMessenger/telemint`** — the contract Telegram uses to auction its
  best usernames (Fragment). Telegram ran a public bug bounty on it before
  launch. GPL-3.0.
- **`ton-blockchain/dns-contract/func/nft-item.fc`** — the `.ton` DNS auction
  behind dns.ton.org. Auction logic is built into the domain NFT item.

## Where we already matched them (validation, no change)

| Mechanic | Fragment / TON DNS | Ours |
|---|---|---|
| Min raise | `msg_value >= muldiv(max_bid, 105, 100)` — **+5%** | +5% (`MIN_RAISE_BPS = 500`) ✓ |
| Cancel with bids | telemint: *"Forbidden if there are some active bids"* | `CancelAuction` rejects once bid (P11) ✓ |
| Auction config in a ref | `auction_config:^TeleitemAuctionConfig` | `Config` / `Auction` cells ✓ |
| Signature expiry | telemint signs `valid_since` / `valid_till` | our S-1 `sigValidUntil` ✓ |
| Permissionless finish | telemint: *"To finish a completed auction, one may send an empty message"* | permissionless `SettleAuction` ✓ |

The `valid_since`/`valid_till` match is notable — we added signature expiry
independently in the S-1 fix, and Telegram's production contract does exactly
the same thing. Good convergence.

## Improvements ADOPTED from their implementations

### F-1 [Med] Clamp refunds to a storage reserve
TON DNS:
`amount_to_send = (max_bid > my_balance - min_tons_for_storage()) ? my_balance - min_tons_for_storage() : max_bid`
They never let a refund push the contract below its rent floor. Ours paid the
prior bid blindly. **Adopted:** refund is now `min(priorBid, balance − MIN_STORAGE)`.
Test **F5**.

### F-2 [Low] Outbid notification opcode
TON DNS sends `op::outbid_notification` with the refund. A bare value transfer
looks like an unexplained payment in the bidder's wallet. **Adopted:** refunds
carry `0x557cea20` + queryId, so wallets and indexers can label them. Test **F2**.

### F-3 [Med] Make the outbid bidder WHOLE
TON DNS sends refunds with mode `1` (pay transfer fees separately) — the losing
bidder gets their exact bid back and the *contract* absorbs the fee. Ours used
`IGNORE_ERRORS` with the fee deducted from the refund, which is why the live run
showed alice getting 99.998 instead of 100. **Adopted:** `PAY_FEES_SEPARATELY |
IGNORE_ERRORS`. Being outbid now costs the bidder nothing. Test **F1**.

### F-4 [Med — behavioural] The clock starts at the FIRST BID
TON DNS: *"Auctions last 7 days **from the first bid**."* Telemint goes further —
the auction doesn't exist until the first bid creates it (`telemint_msg_deploy`
… *"Acts as a first bid in the auction"*).

Ours started the clock at `StartAuction`, which means a 20-lot drop would have
every lot expiring together regardless of when interest arrived, and a quiet lot
could expire with zero bids. **Adopted:** `endsAt = 0` until the first bid, then
`now + duration`. Consequences:
- Every lot gets a **full competitive window from its own first bid** (test F3).
- A quiet lot **never silently expires** — it stays listed and biddable.
- An unbid lot has no clock, so it **cannot be settled**; admin cancels and
  re-lists it, optionally at a new floor (tests P10, F4).

This is the most substantive change and it materially improves drop mechanics:
you can list 20 lots on day one without them all racing the same deadline.

## Ideas REJECTED, with reasoning

### R-1 External-message settlement
Telemint lets anyone finish an auction with an **external** message (no gas payer
at all). Elegant, but external entrypoints have no sender authentication and need
their own replay protection — a new attack surface on the highest-risk component.
Our `SettleAuction` is already permissionless via internal message; the only cost
is ~0.03 GRAM of gas, which any participant or a keeper bot happily pays.
**Not adopted** — the surface isn't worth the convenience.

### R-2 Owner-started secondary auctions
Telemint's `teleitem_msg_start_auction` lets an NFT *owner* start a new auction on
a name they hold — a built-in secondary market. **Not adopted:** this is exactly
the secondary-trading-venue posture removed for legal reasons. Secondary sales
route to third-party venues via TEP-66 royalties.

## Still recommended, NOT yet implemented (your call)

### F-5 Bind the registrar address into the attestation
Telemint signs a `subwallet_id` so a signature valid for one deployment cannot be
replayed against another. Our attestation binds
`nameHash ‖ emojiCount ‖ contentHash ‖ sigValidUntil` — but **not the registrar
address**. If the same signer key were ever used across two deployments (staging
and mainnet, or v3 and v4 in parallel), a signature from one would be valid on the
other.

**Why not done yet:** it changes the attestation hash, so every signing call and
every test that signs must pass the registrar address — a cross-cutting refactor
of 6 test files. It is the correct hardening and should land **before mainnet**,
but it is churn worth doing deliberately rather than folded into this pass.
Cheap mitigation in the meantime: **use a distinct signer key per deployment.**

## Auction timing (final, per July 23 direction)

| Parameter | Value |
|---|---|
| Base window | **36 hours**, measured from the **first bid** |
| Per-bid extension | every bid guarantees **≥ 1 hour** of remaining time |
| Min raise | +5% over the standing high |
| Duration bounds | 6 hours – 30 days (36h is the standard drop lot) |
| Unbid lot | no clock; stays listed until admin cancels |

**How "each bid extends it by an hour" is implemented — and why.**
On every bid the close is set to `max(currentClose, now + 1h)`. In practice:
- An **early** bid changes nothing — the 36h base window is already further out
  (test G3). The lot still ends 36h after the first bid if nobody contests late.
- Any bid in the **final hour** pushes the close to exactly one hour from that
  bid (G2). The lot therefore closes only after a **full quiet hour**, so a snipe
  in the closing seconds always gives the underbidder a fresh hour to answer (G4).

The alternative reading — *cumulative* `endsAt += 1h` on every bid — was not
chosen. It makes a lot's end time unpredictable for a scheduled drop (a 40-bid
war on a 36h lot would run 76h), and an early bid extending the deadline adds no
anti-snipe protection. The +5% raise already bounds bid spam economically. **If
you want the literal cumulative behaviour it is a one-line change** — say so and
I'll switch it.

## Test coverage added
`AuctionDeep.spec.ts` → F1 (whole refund) · F2 (notification opcode) · F3 (per-lot
clock from first bid) · F4 (unbid lot cancellable and re-listable, not settleable) ·
F5 (storage reserve retained) · **G1** 36h from first bid · **G2** final-hour bid
pushes close to exactly +1h · **G3** early bid leaves the base window untouched ·
**G4** full quiet hour required, sniper always answered · **G5** 6h–30d bounds.
Suite: 29 deep + 16 policy = **45 auction/policy tests**; 130 in the bundle.
