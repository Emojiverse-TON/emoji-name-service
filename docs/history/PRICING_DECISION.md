# Pricing — current state, options, and the one number that's permanent
**registrar `AAED5A38A712F361` · 179 tests green**

## Namespace cap: FIXED at 7, no setter

The adjustable cap and its lock op are **deleted**. `MAX_EMOJI_COUNT = 7` is an
immutable constant. Fewer ops, no admin lever, and a fixed number is a stronger
commitment than a lockable one — a user can know what the namespace is without
reading governance history.

5, 6 and 7 emoji share one price tier.

## Current schedule

| Count | First year | Renewal / yr | Adjustable? |
|---|---|---|---|
| 1 (single) | auction only | 10 | renewal immutable |
| 2 | 12 | 3 | first year: 3–20 |
| 3 | 6 | 1.5 | first year: 1.5–10 |
| 4 | 4 | 1 | first year: 1–8 |
| 5 / 6 / 7 | 3.3 | 1 | first year: 1–8 |
| single → permanent | 1,000 one-off | none | 500–5,000 |

## The asymmetry that should drive the decision

**First-year prices are adjustable within bounds. Renewals are immutable
constants — no setter compiles.**

So the renewal number is the only genuinely permanent decision here. Get it
wrong low and you have undercharged forever; get it wrong high and holders lapse
and you cannot rescue them. First-year can be tuned after launch against real
demand.

That argues for setting **renewals conservatively** and treating first-year as
the lever.

## How scarce is each tier, really?

| Tier | Possible names |
|---|---|
| 1 | 1,270 |
| 2 | 1,612,900 |
| 3 | 2.0 billion |
| 4+ | effectively unbounded |

Only **1 and 2 are scarce**. From 3 upward, pricing is an *accessibility*
decision, not a scarcity one — there is no supply constraint to defend. That is
an argument for a steeper curve at the short end and a genuinely cheap tail.

## Options

| | 2-emoji | 3 | 4 | 5+ | 2:5+ ratio |
|---|---|---|---|---|---|
| **A** current | 12 / 3 | 6 / 1.5 | 4 / 1 | 3.3 / 1 | 3.6× |
| **B** steeper | 30 / 5 | 10 / 2 | 5 / 1 | 3 / 1 | 10× |
| **C** premium short | 25 / 3 | 8 / 1.5 | 4 / 1 | 3 / 1 | 8.3× |
| **D** annuity-led | 8 / 5 | 5 / 2.5 | 3 / 1.5 | 2.5 / 1.5 | 3.2× |
| **E** flat-ish | 15 / 4 | 8 / 2 | 5 / 1.5 | 4 / 1.5 | 3.8× |

*first year / renewal*

**10-year revenue per name**

| | 2 | 3 | 4 | 5+ |
|---|---|---|---|---|
| A | 39 | 19.5 | 13 | 12.3 |
| B | **75** | 28 | 14 | 12 |
| C | 52 | 21.5 | 13 | 12 |
| D | 53 | 27.5 | 16.5 | 16 |
| E | 51 | 26 | 18.5 | 17.5 |

**2-emoji cost in USD at different GRAM prices**

| | $1 | $2 | $5 |
|---|---|---|---|
| A | $12 / $3yr | $24 / $6yr | $60 / $15yr |
| B | $30 / $5yr | $60 / $10yr | $150 / $25yr |
| C | $25 / $3yr | $50 / $6yr | $125 / $15yr |
| D | $8 / $5yr | $16 / $10yr | $40 / $25yr |
| E | $15 / $4yr | $30 / $8yr | $75 / $20yr |

*ENS reference: $5/yr for 5+ chars, $160 for 4, $640 for 3.*

## Reading the options

**A (current)** — safe, cheap, and probably underpriced at the short end. A
1.6M-name tier at 12 GRAM leaves money on the table, and the 3.6× curve barely
distinguishes a scarce 2-emoji from an unlimited 7-emoji.

**B (steeper)** — the ENS shape, and the best 10-year economics. But 5 GRAM
renewal on 2-emoji is **immutable**, and at $5/GRAM that becomes $25/yr — the
level at which people let names lapse. The risk is not the first year, it is
being locked into a renewal that inflation makes punitive.

**C (premium short)** — B's acquisition premium with A's gentle renewals.
Captures the scarcity of 2-emoji at the door, keeps carrying cost survivable if
GRAM appreciates. **This is the one I would pick.**

**D (annuity-led)** — the best recurring revenue and the most attractive
`traction()` numbers to an acquirer, but 5 GRAM renewal on a *cheap* name is
exactly the combination that produces lapses, and cheap entry invites flippers.

**E (flat-ish)** — no obvious flaw and no obvious edge.

## Recommendation: C, with one change

| Count | First year | Renewal |
|---|---|---|
| 1 | auction only | 10 |
| 2 | **25** | 3 |
| 3 | **8** | 1.5 |
| 4 | 4 | 1 |
| 5 / 6 / 7 | 3 | 1 |

**Why:** the premium sits where the scarcity actually is (tier 2), the tail is
genuinely cheap so the volume story survives, and every renewal stays at or
below today's numbers — the decision you cannot reverse is the conservative one.

**One bound needs raising.** 25 exceeds the current 2-emoji ceiling of 20. Either
set 20 (inside bounds, ships today, no code change) or raise `CEIL_2` to 40 and
redeploy. If C is the direction, raise the ceiling now — the bound is immutable
too, and being unable to price a scarce tier later is a worse trap than an
unused headroom.

## What is already settled and needs no further decision
- Singles: auction only, 10 GRAM renewal, 1,000 GRAM permanent option
- Referrals: 5% public, up to 33% KOL, **never on renewals**
- Partner share: up to 30%, on registrations, renewals **and** auctions
- Namespace: 2–7 emoji, fixed
- Grace: 90 days, ENS parity
