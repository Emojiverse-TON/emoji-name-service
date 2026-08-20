# Final Pricing — locked
**registrar `0F586C0CFF7F2DCF` · 179 tests green**

## Schedule

| Count | Buy-in (year 1 included) | Renewal / yr |
|---|---|---|
| 1 (single) | auction, **300 GRAM reserve** | **50** |
| 2 | **17.5** (~$26) | **7.5** |
| 3 | **15** (~$22) | **5** |
| 4 | **5** (~$8) | **2.5** |
| 5 / 6 / 7 | **2.5** (~$4) | **1.25** |
| single → permanent | **1,000** (~$1,500) | — |

## Bounds — ±4× of every launch price, immutable

| Tier | Launch | Adjustable range |
|---|---|---|
| 2 | 17.5 | 4.375 – 70 |
| 3 | 15 | 3.75 – 60 |
| 4 | 5 | 1.25 – 20 |
| 5–7 | 2.5 | 0.625 – 10 |
| permanent | 1,000 | 250 – 4,000 |

Wide enough to absorb GRAM's full 16× historical band and to price future
integrations; narrow enough that a compromised admin can neither make the
namespace unaffordable nor give it away. **The bounds themselves cannot be
changed** — that is what makes them a guarantee rather than a policy.

## Auction reserve — 300 GRAM, immutable floor
`MIN_AUCTION_START_BID` is a constant. Admin may set a **higher** start bid for a
blue-chip lot, never a lower one. No future admin can quietly dump the singles
inventory below the floor.

## Renewals against GRAM's real range

| Tier | GRAM/yr | $0.52 | **$1.50** | $3 | $5 | $8.26 |
|---|---|---|---|---|---|---|
| 1 single | 50 | $26.00 | **$75.00** | $150 | $250 | $413 |
| 2 | 7.5 | $3.90 | **$11.25** | $22.50 | $37.50 | $61.95 |
| 3 | 5 | $2.60 | **$7.50** | $15.00 | $25.00 | $41.30 |
| 4 | 2.5 | $1.30 | **$3.75** | $7.50 | $12.50 | $20.65 |
| 5–7 | 1.25 | $0.65 | **$1.88** | $3.75 | $6.25 | $10.32 |

*ENS: $5/yr (5+ char) · $160 (4) · $640 (3)*

Renewals are **immutable** — no setter compiles — so they had to survive the full
band unaided, and they do. The one figure to watch: at the ATH the 5–7 tier is
**$10.32/yr, about 2× ENS's volume tier**. It is the only point where the project
is more expensive than ENS, and it is the tier most sensitive to price. Nothing
to do about it now; worth knowing if GRAM runs.

## Buy-in against the same range

| Tier | GRAM | $0.52 | **$1.50** | $5 | $8.26 |
|---|---|---|---|---|---|
| 1 reserve | 300 | $156 | **$450** | $1,500 | $2,478 |
| 2 | 17.5 | $9 | **$26** | $88 | $145 |
| 3 | 15 | $8 | **$22** | $75 | $124 |
| 4 | 5 | $3 | **$8** | $25 | $41 |
| 5–7 | 2.5 | $1 | **$4** | $12 | $21 |
| permanent | 1,000 | $520 | **$1,500** | $5,000 | $8,260 |

## Two things recorded rather than argued

**The permanent option is priced as a status good, not an NPV buyout.** At a 50
GRAM renewal, 1,000 is 20 years — roughly fair value at a 5% discount rate. So
expect **high uptake** among serious single holders. The exclusivity comes from
*eligibility* (only ~1,270 singles exist, only auction winners qualify), not from
price. That is coherent; it just means the golden-circle framing rests on who can
buy, not on how few do.

**Tiers 2 and 3 are close together.** Three-emoji holds ~1,270× more names than
two-emoji but costs 14% less. Deliberate, and it makes 3-emoji names feel like a
near-premium tier. If uptake concentrates oddly at one of the two, tier 3 can be
moved down (bounds allow 3.75) without touching tier 2.

## What this closes
Every economic parameter is now set. The contract set is complete: namespace 2–7
fixed, singles by auction with an optional permanent upgrade, referrals 5% public
/ 33% KOL and never on renewals, partner share up to 30% on registrations,
renewals and auctions, 90-day ENS grace, commit–reveal registration, two-step
admin transfer, and immutable bounds on every adjustable number.
