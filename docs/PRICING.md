# Pricing — authoritative

Supersedes `history/FINAL_PRICING.md`, `history/LAUNCH_PRICING.md` and
`history/PRICING_DECISION.md`, all of which describe the pre-V5 four-tier
schedule.

## Schedule

| Count | Tier | Buy + first year | Renewal / yr | First-year bounds (±4×) |
|---|---|---|---|---|
| 1 | Mythic | auction, 150 reserve | 50 | — (no first-year price exists) |
| 2 | Legendary | 20 | 10 | 5 – 80 |
| 3 | Epic | 15 | 7.5 | 3.75 – 60 |
| 4 | Rare | 5 | 3 | 1.25 – 20 |
| 5 | Uncommon | 3 | 1.5 | 0.75 – 12 |
| 6–7 | Common | 1.5 | 0.75 | 0.375 – 6 |
| single → permanent | — | 1,000 one-off | — | 250 – 4,000 |

All figures in GRAM.

## What is mutable and what is not

**Renewals are immutable constants.** No setter compiles. A holder's carrying
cost can never be raised — this is a hard guarantee, not a policy.

**First-year prices** are admin-adjustable within ±4× of launch. The bounds are
themselves immutable, so a compromised admin can neither make the namespace
unaffordable nor free. `LockPrices()` freezes them forever, one-way.

**The permanent upgrade** (singles only) sits in `[250, 4000]`.

## Structural notes

**Six tiers, not five.** Count 5 is its own tier as of V5; 6 and 7 share
Common. Anything still saying "5+" predates this.

**Renewal is half of buy-in at every tier except Rare**, where it is 3 against a
buy-in of 5 (60%). If that asymmetry is deliberate, keep it; if not, 2.5 would
restore the pattern. Decide before launch — **renewals cannot be changed
afterwards.**

**Ten-year horizon.** `MAX_TOTAL_TERM` caps total term at 10 years from now, as
a rolling window. Maximum prepay is therefore 100 GRAM at Legendary, 7.5 at
Common. Renewing beyond the horizon fails with `448` (`ERR_TERM_TOO_LONG`).
(`453` is `ERR_BAD_IMPORT_TERM`, which only `AdminImport` can raise.)

**Permanent vs renting.** At 1,000 GRAM against 50/yr, permanence pays for
itself in 20 years. Expect high uptake; exclusivity comes from eligibility
(singles only, auction-won) rather than price.

## GRAM volatility

The ±4× band exists because GRAM has historically moved across a 16× range.
`LockPrices()` should **not** be pulled at launch — doing so forfeits the only
response to that volatility. Pull it once GRAM has settled.

## Reading prices

Never hardcode. `priceRegister(count, years)`, `priceRenew(count, years)`,
`firstYearPrices()` (five values), `permanentPrice()`, `maxTotalTerm()`.
