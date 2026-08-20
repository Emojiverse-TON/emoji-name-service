# Registrar v4 — Singles-by-Auction + AdminMint
**Implements the July 23 pricing & release decisions · 16 tests green**

## What changed from v3

### 1. Singles policy REVERSED — the locked pool
v3: 33 reserved, all other singles publicly registrable at 75/10 GRAM.
**v4: singles are never publicly registrable.**
- 33 curated singles stay RESERVED (foundation / emojicoin bridge).
- Every other single sits in a **locked pool**. The only doors in are an admin
  **auction drop** or **AdminMint**.
- Lapsed singles **return to the locked pool** after grace — they never reopen for
  public registration (spec decision 2).
- Enforced two ways: `Reveal` rejects `emojiCount == 1` outright (exit 427), and
  the signer attestation binds the true count, so a single can't be smuggled in by
  claiming a cheaper/higher tier (test P2).

This kills the launch-day bot race and preserves singles as staged, price-anchored
drop events — Fragment's staged-wave playbook.

### 2. English auction, inside the registrar (spec decision 1)
Settlement is atomic: winning bid, name record, NFT mint and resolver sync all
happen in one message. No escrow contract holding third-party assets, no new trust
boundary. **Note the posture difference:** this is a *primary* sale of project
inventory, not a secondary-trading venue — consistent with the decision to route
resale to Getgems.

| Mechanic | Value |
|---|---|
| Format | English, highest bidder |
| Min raise | **+5%** over the standing high |
| Anti-snipe | a bid inside the last **hour** pushes the close out **1 hour** |
| Duration | admin-set, bounded 6 hours – 30 days (drop default 7) |
| Start bid | admin-set per lot, **floor 150 GRAM** (immutable, no setter); higher for blue-chips |
| Hammer includes | year one (admin sets `numYears` per lot, 1–5) |
| Settle | **permissionless** once ended — anyone can close it |
| Unbid lot | settles to nobody; name returns to the locked pool |
| Cancel | admin, **only while unbid** — a bidder can never be stranded |

Outbid bidders are refunded their exact prior bid automatically on being outbid
(less ~0.00007 GRAM forwarding fee — negligible, documented).

### 3. AdminMint — free promotional / partnership issuance
- Any tier including singles; term 1–5 years, or `numYears = 0` for **permanent**.
- **Still requires signer attestation** (spec decision 3) — every record in the
  registry stays canonically normalized, promo mints included.
- Cannot clobber an active name, a reserved single, or a name with a live auction
  (exits 434 / 403 / 428).
- Admin-only (exit 401).

### 4. Singles renewal
Flat **10 GRAM/yr** (spec decision 4) — the ½-rule does not apply. Already the
behaviour in v3's `RENEW_1`; unchanged, now documented as policy.

## Storage note
Root storage hit TON's 4-ref cell limit, so `resolvers` moved into the referenced
`Config` cell to make room for the `auctions` map. No behavioural change; the
wrapper's `configCell` now serializes it.

## Test coverage (`tests/SinglesAuction.spec.ts`)
P1 single locked from commit-reveal · P2 tier-smuggling blocked by attestation ·
P3 2+ names unaffected · P4 auction start state · P5 admin-only start ·
P6 bid floor, +5% raise, exact refund · P7 **anti-snipe extension** ·
P8 post-close bid rejected · P9 **settle: winner gets the term, revenue accrues,
permissionless** · P10 unbid lot returns to pool · P11 **cancel blocked once bid** ·
P12 reserved/double-auction blocked · P13 AdminMint fixed term · P14 AdminMint
permanent + single · P15 AdminMint admin-only/attested/no-clobber ·
P16 **balance never shrinks across a full auction cycle**.

## Bugs found in the deep adversarial pass (both FIXED)

### A-1 [High] Auction settle forced every lot to tier 1
`SettleAuction` hardcoded `emojiCount = 1` when writing the name record, while
`StartAuction` accepts any tier and the `Auction` struct never stored it. Any
non-single lot (a themed 2-emoji drop, say) would be recorded as a single —
and therefore billed the **flat 10 GRAM single renewal instead of 3 GRAM, for
the life of the name**. Silent, permanent mispricing of the holder.
**Fix:** `Auction` now carries `emojiCount`; settle records the true tier.
Regression: **D1** (2-emoji lot settles as tier 2, renewal quotes 3 GRAM).

### A-2 [High] The 33 reserved singles were undeliverable
`assertAvailableForIssue` rejects reserved names, so AdminMint *and* auction both
refused them. The entire emojicoin "bridge moment" — auction winner receives
their single-emoji name — had **no mechanism at all**; the 33 would have been
locked forever with no way out.
**Fix:** new admin op `ReleaseReserved(nameHash)` clears the reservation and
returns the name to the locked pool, after which AdminMint or an auction can
issue it. Deliberately **two steps**, so a grail can never be handed out by one
mistaken op. Regression: **D3** (reserve → blocked → release → delivered),
**D4** (admin-only, rejects non-reserved), **D5** (released singles are *still*
not publicly registrable).

## Deep adversarial coverage (`tests/AuctionDeep.spec.ts`, 19 tests)
Accounting: D6 self-outbid refunds correctly · D7 +5% threshold exact-boundary ·
D19 balance never shrinks across a competitive multi-lot drop.
Timing: D8 **anti-snipe extends repeatedly** (a sniper cannot outlast it) ·
D13 expired auctions reject bids but remain settleable.
Lifecycle: D9 double-settle impossible · D10 under-gassed settle leaves the
auction retryable · D14 an auction-won single that lapses returns to the locked
pool (public registration still refused; admin can re-auction) · D15 AdminMint
respects grace · D18 **full 3-lot drop simulation** with revenue reconciliation.
Bounds/attestation: D11 duration bounds · D12 zero bid + MAX_YEARS ·
D16 AdminMint ops-budget floor · D17 expired attestation rejected on both
StartAuction and AdminMint.

## NOT implemented — open decisions from the addendum

### 2-emoji price bump (6 → 10 GRAM) — awaiting Stefano's pick
Deliberately **not** applied; the addendum marks it unconfirmed.
- **First-year 10 GRAM needs no code change** — it is inside the existing
  admin-adjustable band [3, 20] and can be set post-deploy via
  `SetFirstYearPrice(tier=2, 10 GRAM)`.
- **Renewal 3 → 5 GRAM WOULD need a code change** — renewal prices are immutable
  constants by design (holders' carrying cost can never rise). Changing it means
  a new contract version, and it must be decided **before mainnet deploy**.

### Also still open / blocked
- The **33 reserved list** — blocked on the skin-tone collapse decision (§5.1),
  which also gates Drop 1 since drop batches come from the signer's canonical hash
  list.
- **Xaloc's co-sign** on the reservation reversal.
- Drop-1 gating milestone.
- The companion `singles-auction-and-admin-mint-spec.md` was not provided to this
  session; this implementation follows the addendum's description. **Worth
  diffing against that spec before deploy.**

## Audit note for the paid review
`StartAuction` and `AdminMint` are max-damage admin ops (they issue namespace
inventory). Combined with the existing recommendation, admin **must** be a
multisig on mainnet, and these two ops belong explicitly in the audit brief.
