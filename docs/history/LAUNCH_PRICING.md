# Launch Pricing — GRAM table and volatility considerations
**GRAM at ~$1.50 (Jul 2026) · ATL $0.52 · ATH $8.26 (Jun 2024)**

## Already correct, no change needed
- **Year one is included in the mint.** `registerCost = firstYear + (years−1) ×
  renewal`. One year costs exactly the first-year price; extra years bill at the
  renewal rate. An auction hammer likewise includes its term.
- **Singles renew normally at 10 GRAM/yr.** `MakePermanent` is an option, not a
  requirement — a winner may renew annually forever and never pay the 1,000.

## The asymmetry that decides everything

**First-year prices are adjustable within bounds. Renewals are immutable.**

So GRAM volatility can only ever be answered on the first-year side. The renewal
number has to survive the *entire* plausible range on its own. GRAM's real
history is a **16× band** — $0.52 to $8.26 — and it is currently 82% below its
peak, so a revisit is not a tail scenario.

## Renewals against the full range

| Tier | GRAM/yr | $0.52 | **$1.50** | $3 | $5 | $8.26 |
|---|---|---|---|---|---|---|
| 1 single | 10 | $5.20 | **$15.00** | $30 | $50 | $82.60 |
| 2 | 3 | $1.56 | **$4.50** | $9 | $15 | $24.78 |
| 3 | 1.5 | $0.78 | **$2.25** | $4.50 | $7.50 | $12.39 |
| 4 | 1 | $0.52 | **$1.50** | $3 | $5 | $8.26 |
| 5–7 | 1 | $0.52 | **$1.50** | $3 | $5 | $8.26 |

*ENS: $5/yr (5+ char), $160 (4), $640 (3).*

**This schedule survives the whole band, and that is the finding.** At the ATH a
2-emoji costs $24.78/yr — steep but defensible for a scarce tier, and still a
fraction of ENS's 4-char. At the ATL the volume tier is $0.52/yr, cheap but not
value-destroying.

**Do not raise renewals.** A 5 GRAM tier-2 renewal (option B) reads fine at
$1.50 but becomes **$41/yr at the ATH** — the level where people simply stop
paying, and you would have no lever. The immutability that protects holders also
removes your ability to rescue a mistake.

## First year — the launch decision

| Tier | Option | GRAM | $0.52 | **$1.50** | $3 | $5 | $8.26 |
|---|---|---|---|---|---|---|---|
| 2 | current | 12 | $6 | **$18** | $36 | $60 | $99 |
| 2 | **recommended** | **20** | $10 | **$30** | $60 | $100 | $165 |
| 3 | current | 6 | $3 | **$9** | $18 | $30 | $50 |
| 3 | **recommended** | **8** | $4 | **$12** | $24 | $40 | $66 |
| 4 | unchanged | 4 | $2 | **$6** | $12 | $20 | $33 |
| 5–7 | **recommended** | **3** | $2 | **$4** | $9 | $15 | $25 |

## Recommended launch schedule

| Count | First year | Renewal / yr |
|---|---|---|
| 1 (single) | auction only, from 100 / 300 GRAM | 10 |
| 2 | **20** | 3 |
| 3 | **8** | 1.5 |
| 4 | **4** | 1 |
| 5 / 6 / 7 | **3** | 1 |
| single → permanent | 1,000 one-off | — |

**20 rather than 25 for tier 2.** It sits at the existing ceiling, so it ships
with no contract change and no immutable bound to widen. At $1.50 that is $30 —
a credible premium for a genuinely scarce 1.6M-name tier — and the 6.7× curve to
the tail is far sharper than the current 3.6×.

If you want headroom above 20 later, `CEIL_2` must be raised **before deploy**;
it is immutable too. My view: 20 is enough. If demand proves otherwise you have
a good problem and a v5.

## Singles at each GRAM price

| | GRAM | $0.52 | **$1.50** | $3 | $5 | $8.26 |
|---|---|---|---|---|---|---|
| start bid, standard | 100 | $52 | **$150** | $300 | $500 | $826 |
| start bid, blue-chip | 300 | $156 | **$450** | $900 | $1,500 | $2,478 |
| renewal | 10 | $5 | **$15** | $30 | $50 | $83 |
| permanent | 1,000 | $520 | **$1,500** | $3,000 | $5,000 | $8,260 |

**The permanent ratio is volatility-proof.** 1,000 GRAM is 100 years of renewals
at *any* GRAM price, because both legs are GRAM-denominated. Volatility changes
the dollar size of the decision, never the trade.

## When to actually change a price

First-year prices are adjustable, but changing them is a public act with a
credibility cost. A rule worth adopting:

- **Do nothing** while GRAM stays within roughly 2× of launch ($0.75–$3.00).
  Normal volatility; churning prices looks unserious.
- **Consider adjusting** beyond that band, and only for the *volume* tiers.
- **Never adjust downward as a promotion.** Early buyers who paid more will
  notice, and a name service trades on the belief that the rules are stable.
- **Never touch renewals.** You cannot, and the promise that a holder's carrying
  cost can never rise is a genuine differentiator against ENS's USD peg.

## What this locks
With the schedule above the contract set is complete: namespace 2–7 fixed,
singles by auction with an optional permanent upgrade, referrals 5%/33% never on
renewals, partner up to 30% on everything, 90-day ENS grace, commit–reveal
registration, two-step admin transfer.
