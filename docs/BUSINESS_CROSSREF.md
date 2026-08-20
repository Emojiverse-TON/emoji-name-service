# Business Plan ↔ Contract Cross-Reference
**July 23, 2026 · registrar `6E421F7F326DBD1F` · 155/155 sandbox green**

Every commercial decision traced to the code that enforces it, and — more
usefully — every decision that the code does **not** enforce.

## Enforced on-chain

| Business decision | Where | Enforced how |
|---|---|---|
| ENS-style rental, not one-time sale | registrar | explicit `expiresAt`; renewal extends from current expiry |
| Cheaper with more emoji | `priceRegister` | 12 / 6 / 4 / 3.3 GRAM, descending |
| Renewal cost can never rise on a holder | `renewYearPrice` | **immutable constants — no setter compiles** |
| First-year price adjustable, but not predatory | `SetFirstYearPrice` | admin-settable only within hardcoded floor/ceiling |
| 90-day ENS grace | `GRACE` | renew-only inside grace; re-registration after |
| Term conveys on sale | `OwnerSynced` | `expiresAt` preserved through transfer |
| Singles never sold to the public | `Reveal` | `emojiCount == 1` → exit 427, unconditionally |
| Singles released only by us | `AdminMint`, `StartAuction` | admin-only issuance paths |
| Which singles we keep = our discretion | *(nothing)* | **by design** — an un-issued single is unregistrable, so no on-chain reserved list is needed |
| Auction: 36h from first bid, +5%, 1h soft close | auction module | `duration`, `MIN_RAISE_BPS`, `BID_EXTENSION` |
| A quiet lot never expires unsold | auction | clock starts at first bid; unbid lots are cancel-only |
| Bidders never stranded | `CancelAuction` | rejected once a bid exists |
| Referrals: 5% public, KOL up to 33% | referral module | two ceilings, both immutable |
| Referral never costs the buyer extra | `Reveal` | paid **from** the fee, not on top |
| Scarcity: 5 emoji max, optionally forever | `SetMaxEmojiCount` / `LockMaxEmojiCount` | bounded [5,8]; lock is one-way and binds admin too |
| Front-running is impossible | commit–reveal | commitment bound to committer address |
| A sold name never resolves to the seller | wipe-on-transfer | stricter than ENS |
| Skin tones are not sellable | `assertCanonicalName` | rolling byte scan, on-chain, signer-independent |
| Project is sellable | two-step admin transfer | initiate → timelock → accept-from-successor |
| Provable revenue for diligence | `traction()` | net of referral payouts |

## Deliberately NOT enforced on-chain — and why

| Decision | Why it isn't in the contract |
|---|---|
| **The reserved 24/33 list** | Removed. Singles are unregistrable by default, so a reserved flag added storage, three ops and audit surface for zero security. Discretion is now purely operational. |
| **Drop cadence and curation** | Business rhythm, not a rule. `StartAuction` takes any eligible name. |
| **Blocked confusables (clocks, crescents)** | Signer-enforced. TVM cannot segment emoji, so the contract cannot compute a skeleton. On-chain enforcement is designed but not wired (`skeletons` map reserved in storage). |
| **WARN-tier look-alikes (😀/😃, flags)** | Intentionally registrable. The **front end** is the mitigation — badge required at registration, name page and send confirmation. |
| **Secondary-sale commission** | No marketplace contract (legal posture). TEP-66 royalty is honoured voluntarily by each venue. |
| **Telegram @username integration** | Not possible. Telegram product decision; nothing depends on it. |

## Revenue surfaces
1. **Registration** — 12/6/4/3.3 GRAM by tier, first year.
2. **Renewal** — 3/1.5/1/1, recurring, immutable.
3. **Singles auctions** — hammer price, admin-scheduled drops.
4. **Referral-driven volume** — 5% cost, growth lever not a revenue line.
5. **TEP-66 royalty** — voluntary, external venues only.

Surfaces 1–3 are provable on-chain via `traction()`. That is the number an
acquirer will price off.

## Where business assumptions carry risk
- **GRAM-denominated, no oracle.** Immutable renewals float in real terms. If
  GRAM appreciates sharply, holders' costs rise and there is no lever. The
  mitigation was structural: keep renewals low and put the margin in year one.
- **"Cheaper than ENS"** holds at ~$2/GRAM (≈$6.60/yr volume tier), not at $5
  (≈$16.50). Do not hard-code the claim in copy.
- **Namespace shrinks by 35 emoji** under the blocked-confusable tier. Accepted.
- **Locking the cap at 5 is irreversible.** Strong scarcity signal; forecloses a
  6–8 emoji long tail forever. Decide deliberately, not by default.

## Redundancy sweep — this pass
Removed: three legacy registrars (v1/v2/v3) and their wrappers; the whole
reservation apparatus (`ReserveBatch`, `SetReservationNote`, `ReleaseReserved`,
`isReserved`, `reservationNote`, two constants, ~28 lines); the dead single
first-year price `p1` and its bounds; two unused error codes.

Kept with justification: `DEFAULT_*` constants are never read on-chain (the
wrapper writes initial storage) but are retained and labelled, so the intended
launch configuration is legible in the file an auditor reads.

Shipping set is now four contracts plus one test mock:
`emoji_registrar_v4` · `emoji_resolver_v2` · `emoji_nft_collection` ·
`emoji_nft_item` · `mock_registrar` (tests only, do not deploy).
