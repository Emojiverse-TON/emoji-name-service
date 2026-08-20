# The waiting period — what to do before deploying

**Recommendation: yes, wait — but not for the reason it looks like, and not for long.**

TON 2026.08 (17 August) is almost certainly *not* the risk. What the research turned up
instead is a live, already-happened problem that is bigger than anything the update might do.

---

## 1. What 2026.08 actually changes for a deployed contract: nothing

Collator/validator separation is **node role assignment**. It does not touch TVM semantics,
gas accounting, or the config dictionary. Sub-Second is not even a 2026.08 event — 400 ms blocks
shipped in **April 2026** and you have been running against them since; "Accelerator adapted to
Sub-Second" means the collator architecture was retrofitted onto an already-fast chain.

**The structural reason to be relaxed:** contract-visible behaviour on TON is gated on
**config param 8 (global version)**, not on node software version. Node 2026.08 can ship on the
17th and change nothing a contract observes until validators separately vote param 8 up.
Mainnet is on **version 15** (activated 2026-07-23); testnet is *also* 15, so nothing is staged.
The only pending entry in `GlobalVersions.md` is Version 16, whose sole change is unfreezing
accounts with a non-zero fixed prefix length — irrelevant here.

Your time-dependent mechanics are all **second-denominated**, not block-denominated: the 60 s
commit delay, the 3600 s anti-snipe extension, the 3600 s signature window, the 48 h timelocks,
the 90-day grace. More blocks per second changes none of them. The one thing worth knowing is a
change that is *already live*: Global Version 13 made block timestamps **non-strictly
increasing**, so 2–3 consecutive blocks can share a `now()` value. Nothing here asserts strict
`now() > prev`, so it does not bite — but it is the shape of thing to grep for.

**Honestly flagged as unknown:** there is no public collator ordering or fairness design
document, only a MyTonCtrl command reference. Collators are a validator-managed allowlist, so
the *set of parties* holding transaction-ordering power changes even though the power itself is
not new. For a 3600 s anti-snipe window this is not a material exposure.

## 2. The follow-up limits change is the more consequential one — and you cannot wait for it

"Increasing the maximum block size and other network limits" has **no date, no spec, no testnet
staging, and no changelog entry.** Waiting for it is unbounded.

Two reasons not to try. First, the announced *direction* is **increase** — for
`max_acc_state_cells` (which your ~32,627-name capacity wall derives from) and for block limits,
an increase is capacity-expanding and strictly benign; it moves your wall up. Second, the real
hazard is not an announced increase but a **newly added restrictive limit**, and that is not
hypothetical: **Global Version 15, three weeks ago, retroactively imposed a 5,242,880-bit /
20,480-cell cap on a transaction's total outgoing messages**, plus banned private libraries and
changed action-fine collection. TON adds limits under live contracts on roughly a monthly
cadence, always gated behind a param-8 vote. You cannot wait that out; you design for it.

There is a concrete leading indicator worth watching: `crypto/block/block.tlb` already defines an
unused `size_limits_config_v3#03` constructor adding `max_total_msg_bits`/`max_total_msg_cells`.
Mainnet param 43 is still tag `0x02`. **A flip from `02` to `03` is the announced limits work
landing in config.**

## 3. What I found instead, and it matters more

> **Live mainnet basechain gas is 66.667 nanoton/gas. This repo's test harness hard-codes 400.
> Basechain fees were cut exactly 6× on 2026-04-29 and nothing here noticed for four months.**

Verified independently, not taken on trust — fetched `getConfigParam?config_id=21` and decoded it:

```
flat_gas_price   6667      harness assumes 40000     6.00x
gas_price        4369067   = 66.6667 nanoton/gas     harness assumes 400   6.00x
param 25 lump    66667     harness assumes 400000    6.00x
param 25 bit     66.6667   harness assumes 400       6.00x
param 25 cell    6666.67   harness assumes 40000     6.00x
```

`MAINNET_GAS_PRICE = 26214400n` appears in at least five spec files. Every audit round from R16
to R22 measured "at mainnet fees" in a world 6× more expensive than the real one.

**The direction is safe.** Everything is over-funded, never under-funded — no assert can fail for
want of gas, and every "registrar stays net positive" result is conservative. The rent sizing is
conservative too, and deliberately so: R22 sized `ITEM_FULL_RENT` against the *pessimistic* of the
two param-18 rows, and the live row (bit 0 / cell 135, active since 2026-04-29) is the cheaper one.

**What it costs:** `opsBudgetRegister` is 0.538 GRAM at zero resolvers, charged to real buyers,
with a gas component 6× larger than reality. Recalibrating is a pricing improvement, not a safety
fix — but it is real money and it is worth doing before you sell anything.

**The systemic point is the sharp one.** The calibration read a stale constant and no test
noticed for four months. That is the same class as everything else this programme found: not a
wrong answer, a wrong *source*. Which is why the fix is a snapshot file and a diff, not a
one-time correction.

---

## 4. Do these while waiting

Ordered by value. Items 1–3 are the ones I would not skip.

**1 · Recalibrate against live config, and make the harness read it.** — **DONE (R23).**
The eleven copied `mainnetFees()` patches are replaced by `tests/_chainfees.ts`, which carries
both rows with their provenance and is guarded by `R10-10a–e` in `tests/R10WireFormat.spec.ts`.
`R10-9` (added in R22) compares literal mirrors of *contract* constants against the `.tolk`
source; `R10-10` is its counterpart for *chain* constants, including the derived
`max_tx_gas_price` and the hand-written `* 400n` / `/ 400` idiom.

**The expectation in this paragraph was wrong, and that is worth recording.** It said "expect
the budget to drop substantially". It did not drop — `opsBudgetRegister` is unchanged at 0.538
and the per-byte term went **up**, 0.002 → 0.003. See §4.1.

### 4.1 · The census: every constant sized against a fee schedule

This is the list `tests/_chainfees.ts` sends you to when `R10-10c` goes red. Each row is the
constant, what it actually costs, and the multiple — **measured on the pessimistic
(pre-2026-04-29) row, because the contracts are immutable and that row is one config vote away.**
Re-measure with `npx vitest run --config vitest.audit.config.ts audit/round23/calibration`.

| constant | value | measured cost, pessimistic row | headroom | R23 verdict |
|---|---|---|---|---|
| `REGISTER_COMPUTE_PER_BYTE` | 0.003 /byte | 0.002377 /byte marginal | **1.26x** | **RAISED** from 0.002 — was 0.84x, under water |
| `NOTIFY_MAX` | 0.05 | live `max_tx_gas_price` 0.0667 | **1.33x** | **LOWERED** from 0.39 — sized against a chain constant that fell 6x |
| ops budget less mint (flat 0.03 + 4x0.002 fwd) | 0.062 | 0.030891 Reveal compute | **2.01x** | unchanged |
| `MINT_HOP_GAS` | 0.02 | 0.012882 hop cost | **1.55x** | unchanged — item lands 0.4871 on a 0.48 floor, 0.0071 of slack |
| `SWEEP_BOUNTY` | 0.02 | 0.004851 sweep compute | **4.12x** | unchanged — paid from the 0.05 deposit, not by a buyer |
| `AUCTION_SETTLE_VALUE` | 0.05 | 42,150 gas = 0.016860 | **2.97x** | unchanged |
| `COMMIT_MIN_VALUE` | 0.05 | 5,214 gas = 0.002086 | 24x | unchanged — an **anti-spam deposit**, not a gas budget |
| transfer floor (`NOTIFY_VALUE` + `MIN_TRANSFER_GAS`) | 0.04 | clears both wallets | 1.25x / 2.5x | unchanged |
| `ITEM_FULL_RENT` | 0.48 | ConfigParam **18**, not 21 | — | **do not touch** — storage prices were not cut |
| `MIN_STORAGE` | 0.15 | ConfigParam **18**, not 21 | — | unchanged — a rent reserve, unaffected by the gas cut |
| `AUCTION_OPS_RESERVE` | 0.5 | ~100 outbid cycles pessimistic | — | unchanged — a withdrawal reserve, not a buyer charge |

**The finding this census produced.** Nothing here had 6x of slack against the row that matters.
The gas-bearing constants sit between **1.26x and 2.01x** on the pessimistic row; the 6x only
appears if you price them on today's chain and forget the contracts cannot be edited. Two were
*below* their cost. So the recalibration was not the price cut it was expected to be — it was a
correction in both directions, and the direction that mattered was up.

**Two constants move in opposite directions when gas changes, and that is the trap.** Everything
the system PAYS FOR gets safer as gas falls. `NOTIFY_MAX` does not: TEP-62 §1.3 obliges the item
to send `in_msg_value - forward_amount - max_tx_gas_price` onward, so a cheaper chain RAISES that
floor. Any future re-derivation has to check both directions or it will find only half the
problem — which is exactly what happened between April and August.

**2 · Complete the config baseline and run the diff on the 17th.**
`docs/config-baseline.txt` holds params 8, 21 and 25 — the three I could fetch from here. Run
`node scripts/config-snapshot.mjs` from a normal network to capture 18, 20, 22, 23, 24, 43, 44,
45 as well, **before** the update. On the 17th, re-run and diff. Check in this order: param 8
first (if the global version has not moved, nothing semantic changed); then param 43's
constructor tag; then 21/25/18. This takes under a minute and replaces a re-audit.

**3 · Ship the mini-app.** TonConnect never touches DNS and needs nobody's cooperation. It
resolves names client-side, works against the live legacy resolver today, and is the fastest
route to the traction that gates GetGems verification and the @wallet conversation. It is also
the only item here that does not depend on the deploy at all.

**4 · File the MyTonWallet PR now — it does not need your deploy.** Their `baseFormat` is
`[-\da-z]` in *every* zone, so no emoji DNS name resolves in MyTonWallet, including under real
`.ton`. That is a bug report with a patch attached, independent of your collection address, to
the one repo in this set that merges outside contributions. Everything else in the playbook
(`docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md`) waits on P0–P3.

**5 · Close the three open CI items from R21–R22.** TSA modes D+F as a regression bound (needs a
re-baseline — R21's guards moved three of the four cell-underflow ceilings); the nightly mutation
smoke test (four mutations that must go red); and the `SHA256U` coverage gap over
`assertCanonicalName`. All specified, none wired.

**6 · Re-mine the vanity salt — but only after 1 lands.** Recalibrating constants will move the
registrar and item hashes again, and the item hash feeds every item address. Mining against a
hash you are about to change wastes the CPU.

**7 · Rehearse the cutover.** `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` P1 has the checklist. The
single most important line: **mint 🧪🧪 under the new collection *before* re-pointing
`emojiverse.ton`** — the collection delegates to a derived item address whether or not that item
exists, so re-pointing first silently kills the one name that works in three wallets today.

**8 · Documentation debt** — 11 TODOs listed in `docs/LAUNCH_READINESS.md`.

---

## 5. When to actually deploy

Deploy once (1), (2) and (6) are done and the 17 August diff comes back clean. Concretely:

- `param8` unchanged → global version still 15 → no contract-visible semantics moved
- `param43` still tag `0x02` → the limits change has not landed
- `param21` / `param25` / `param18` unchanged → your recalibrated constants still hold

If param 8 *does* move, read that version's entry in `GlobalVersions.md` before doing anything
else — that is the document that tells you whether a deployed contract's behaviour changed.

Do not extend the wait past that for the follow-up limits change. It has no date, its announced
direction is benign for you, and the genuine risk — a new restrictive limit imposed retroactively
— is a permanent feature of this chain rather than a single event you can schedule around. Design
for it: floors with headroom, no config value hard-coded into immutable code, and this snapshot
in CI.
