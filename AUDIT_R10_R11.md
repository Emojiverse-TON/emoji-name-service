# Round 10/11 — whitehat sweep: operability, recent changes, unchecked surface

Second sweep on the combined backend. Where round 9 attacked *security*, this one
targeted three things rounds 1–9 never systematically covered: the **TypeScript
wrapper layer** front-ends depend on, **operability** (does it work, and degrade
safely, at real mainnet gas prices), and **scale limits**.

Seven fixes applied. One finding is architectural and needs a product decision
before launch — it is stated plainly at the bottom rather than patched over.

---

## Why this sweep found things nine rounds did not

**The test suite was priced on a fee schedule 6× cheaper than mainnet.** The
`@ton/sandbox` default is 66.67 nanoton/gas; this repo's own `scripts/net-config.ts`
self-test asserts mainnet at 400. On TON the compute-phase gas limit is bought with
the *incoming message value*, so every hardcoded GRAM constant is simultaneously a
gas ceiling — and every test saw 6× more headroom than production has. That single
discrepancy hid finding R10-2 completely.

`tests/R11Operability.spec.ts` now ships a `mainnetFees(bc)` helper that rewrites
config params 21/25 to the mainnet numbers, and the gas-sensitive sections run
through it. **Pin the real values from mainnet and gate CI on them before launch.**

---

## Fixes applied

### R10-1 — HIGH · 15 of 17 rejected paid operations kept the user's payment

`emoji_registrar_v4.tolk` — Reveal availability guards, all of RenewName, all of
MakePermanent, SettleAuction.

R8-12 established the rule for this codebase: on TON a `throw` refunds the payment
**only if the sender set the bounce flag**, and OpenMask was verified live sending
non-bounceable to an EQ address. R8-12 applied `refundAndStop` to 7 sites (4 in
Reveal, 3 in PlaceBid) and stopped. Every other guard on a paid handler still threw.

Measured, all sent non-bounceable, all returning **0.000000000 to the sender**:

| op | guard | sent | kept by contract |
|---|---|---|---|
| MakePermanent | all 6 guards | 1000.114 | ~1000.1136 each |
| Reveal | `ERR_NAME_TAKEN` | 20.144 | 20.1412 |
| Reveal | underpaid by 1 nanoton | 20.144 | 20.1409 |
| RenewName | 4 guards | 10.114 | ~10.1136 each |
| SettleAuction | underfunded | 0.03 | 0.0296 |

Two of these are not edge cases. **`ERR_NAME_TAKEN` on Reveal is the launch-day
race** — two buyers commit the same name and the loser's reveal lands second;
they forfeit the full fee. **MakePermanent is the largest single payment in the
system (~1,000 GRAM) and had zero refund coverage on any of its six guards.**

Every one of these guards sits before `saveStorage`, which is exactly the
precondition `refundAndStop` documents, so the conversion is mechanical and safe.

### R10-2 — HIGH · AdminMint/AdminImport asserted a minimum below their own compute cost

`emoji_registrar_v4.tolk` — both paths asserted only `opsBudgetRegister(...)` =
0.144 GRAM, which budgets *outgoing message value* and nothing else, while
`assertCanonicalName` walks the name at ~3,215 gas/byte.

Measured at mainnet gas, funded at exactly the contract's stated minimum:

| name | bytes | gas | result |
|---|---|---|---|
| 3 ZWJ families + 1 flag | 83 | 359,436 | minted — **564 gas of margin (0.16%)** |
| 3 families + 2 flags | 91 | 360,000 | **exit −14, not issued** |
| 4 ZWJ families | 100 | 360,000 | **exit −14, not issued** |

`MIGRATION_RUNBOOK` phase C drives the entire registry through `AdminImport`, so a
batch funded at the documented minimum silently drops every long name in the
snapshot. Added `ADMIN_COMPUTE_BUDGET = 0.3 GRAM` (750,000 gas — 1.77× the measured
111-byte worst case of 424,566) to both asserts. Admin-only, and the excess stays
with the registrar, so it costs nothing.

**The ordering was half the fix, and it is the part worth remembering.** Adding the
larger assert alone changed nothing: both handlers ran `assertCanonicalName` — the
~3,215 gas/byte byte-walk — *before* checking payment, so an under-funded call
exhausted its gas ceiling inside the walk and never reached the guard meant to
reject it. Verified: the test still measured exit −14 with the new constant in
place. The funding check now runs immediately after the cheap argument validation,
before any signature check or byte-walk, so an under-funded call is refused for
0.0009 GRAM of gas instead of dying at the ceiling. **On TON, a value assert placed
after expensive work is not an assert — the gas limit is bought with the incoming
value, so the expensive work is exactly what stops it from ever running.**

**Note for integrators/scripts:** the AdminMint/AdminImport floor is now **0.444
GRAM**, up from 0.144.

### R10-3 — MEDIUM · integrator-facing getters returned wrong or undocumented values

- **`priceRenew` kept the exact fall-through V7-34 removed from `priceRegister`.**
  Tiers 0, 8, 9 and −1 all answered 0.75 GRAM (the Common rate) for names that
  cannot exist; negative `numYears` returned a **negative price**. PRICING.md tells
  integrators "never hardcode, call `priceRenew()`". Now returns 0 outside 1..7 and
  outside 1..MAX_YEARS. (Tier 1 is legitimately valid here — auction winners renew
  singles at the flat rate.)
- **`priceRegister` did not validate `numYears`** — `(2, −1000)` returned −9,990
  GRAM and a huge value threw exit 4. Now bounded.
- **`checkName` raised a bare TVM cell-underflow (exit 9) on a ragged cell** — a
  code absent from the `CHECK_NAME_ERRORS` map integrators are told to switch on.
  Now byte-aligns first and answers the documented 457.

### R10-4 — MEDIUM · the deploy-time collection validator did not mirror the setter

`wrappers/EmojiNft.ts` `assertDeployableCollection`. `SetContent` enforces five
rules on `commonContent`; the constructor-side validator checked two. R9-4 added
byte-alignment and the mandatory trailing `/` to the contract and never mirrored
them here — and this function's whole stated premise is "the constructor must not
accept what the setter refuses."

Reachable, not theoretical: `scripts/mine-vanity-address.ts` takes the URI from the
environment and mines the collection **address** against the resulting storage cell,
so the operator commits before anything can reject it. A prefix missing its slash
yields `…/item🚀🌙` from `get_nft_content` for **every name in the collection,
retroactively and permanently**, since `commonContent` is read at call time.

### R10-5 — LOW-MEDIUM · `AUCTION_SETTLE_VALUE` raised 0.03 → 0.05

At mainnet gas the old floor bought 75,000 gas against a measured worst-case settle
of 42,150 — a **1.78× margin, the thinnest per-hop budget in the system**, on a
permissionless op whose floor is a published interface that can never be raised
after launch. 0.05 buys 125,000 gas (~3×) and is the figure the V7-16 comment and
the integrator docs already quote.

### R10-6 — MEDIUM · `npm run bench:gas` had been dead since R9-4

`scripts/gas-benchmark.ts` passed a `commonContent` that R9-4's new trailing-slash
rule rejects, so it threw before running a single case. Its own footer says "re-run
this after ANY change to `assertCanonicalName`" — it had not been runnable across
exactly such a change, which is why R10-2 went unmeasured. Fixed; it now reports
~3,215 gas per name byte.

### R10-7 — LOW · `parseWalletRecord` throws on hostile records

`wrappers/EmojiResolverV2.ts`. R8-9 hardened the identical reader in
`tonDnsClient.ts` to fail closed and left this sibling alone. A name owner can store
a truncated `dns_smc_address` record (the resolver bounds size, not shape),
`dnsresolve` returns it verbatim, and any front end calling `parseWalletRecord`
crashes. Reported with a repro; the signature was left alone because three existing
tests depend on it — recommend adding a non-throwing `tryParseWalletRecord`.

---

## NOT FIXED — needs a product decision before launch

> ### ⚠ R11-1 BELOW WAS SUPERSEDED BY R12 + R24-5
>
> This section describes the registry and resolver as hard-stopping at ~32,600 and
> ~16,000 names, with a silent action-phase-50 as the failure mode. **R12 moved
> records onto each name's own NFT item and made the collection a router**, which
> removes the shared-state ceiling that this finding is about; **R24-5 added the
> cell-headroom guard**, so the remaining budget refuses with a clean
> `ERR_STATE_BUDGET` refund instead of an action-phase 50.
>
> Kept for the measurement, which is still sound and still the reason the
> architecture changed. Do not read it as a description of the deployed system.


### R11-1 — CRITICAL (architectural) · the registry hard-stops at ~32,600 names, the resolver at ~16,000

**Independently verified twice.** A `NameRecord` costs **exactly 2.000 cells**
(measured at 50/100/200/400 names, perfectly linear); registrar code is 244 cells;
TON's `ConfigParam 43 max_acc_state_cells` is **65,536**. That gives a hard ceiling
of **≈32,600 names**, at which point *every* state-writing op — register, renew,
settle, admin config — fails in the **action phase** with result code 50.

The resolver dies first and worse. A `NameEntry` is ~2 cells bare but **4 cells once
the name carries a wallet record** — i.e. once holders actually use the product —
putting its ceiling near **16,000 names**. `emoji_nft_collection.tolk` cites 25,000
items as the planning figure, which is **152% of the resolver's real capacity**.

Two properties make this worse than a simple cap:

1. **Nothing prunes.** `st.names.set(` appears at 6 sites; `st.names.delete(` at
   **zero**. Growth is monotonic in unique names *ever* registered, including lapsed
   ones that nobody owns.
2. **The failure is not a clean refusal.** The compute phase returns exit 0, so
   `refundAndStop` never fires; the *action* phase refuses, and there is no action
   left to bounce. Measured at the ceiling: a renewal sent non-bounceable returned
   **0 of 20 GRAM and did not renew**. On the resolver side, a registration past the
   ceiling **succeeds at the registrar while `dnsresolve` returns NOT FOUND** — the
   user pays and the name never resolves.

This is not patchable in a line. The real options are: shard `names` across child
contracts keyed on a nameHash prefix; or move each name's record into its NFT item
(which is already one contract per name, and is how `.ton` does it). Either is a
design change that should be settled **before** the first mainnet mint, because
migrating a live registry costs the `AdminImport` path and a re-mined address.

**Minimum interim mitigation if launching before that redesign:** monitor
`totalNames()` with alarms well below the cliff (14k resolver / 30k registrar), and
add a preflight refusal above a safe watermark so the failure is a *refund* rather
than a silent action-phase abort.

### R11-2 — HIGH · `WithdrawFees` runs out of gas at ~922 concurrent bidded auctions (R13: ~887)

`totalEscrowed` iterates every live auction, and both `WithdrawFees` and
`freeBalance()` call it. Measured slope `gas = 3,727 + 1,056.7 × auctions`: 500 lots
= 534,527 gas (53% of the whole message budget), **922 lots = exit −14**. The singles
namespace is far larger than 1,000, so one big drop wave bricks revenue withdrawal
until enough lots settle. Everything else about auctions is O(log n) and fine.

**Recommended fix:** maintain a running `totalEscrowed` counter in `Storage`
(measured headroom exists) incremented on bid and decremented on settle/cancel,
instead of iterating. Not applied here because it changes the storage layout and
therefore the deploy wrapper — it should land with the R11-1 decision, in one
deliberate change, not as a drive-by.

> **R13 update — the ceiling moved to 886/887, via a detour worth recording.**
> R13-3 added `countLiveAuctions(auctions) * AUCTION_OPS_RESERVE` to `opsReserve`,
> which made `WithdrawFees` and `freeBalance()` walk the auctions map a SECOND
> time. That alone cost a third of the ceiling: 500 lots went from 534,527 gas to
> 781,542 (53% → 78% of the budget) and the crossing fell to **634/635**, per-lot
> cost up ~1.45x. The reserve is worth having; paying for it twice is not, so
> `escrowAndCount()` now collects the total and the count in a single pass and the
> crossing is back to **886/887** — a ~1.05x residual, which is the counter
> increment itself.
>
> The running-`totalEscrowed`-counter fix above would remove the remaining walk
> entirely and is unchanged in priority. `tests/R11Scale.spec.ts` no longer pins
> the exact crossing: it brackets a SAFE 500-lot drop against a failing 1,500 and
> prints the measured crossing, because the number is a property of the compiled
> code and moves with any change to the handler's per-lot work.

### R11-3 — HIGH · the withdrawal rent reserve is fixed and does not scale with state

`opsReserve` reserves `MIN_STORAGE` (0.05) + the resolver fan-out burst — a constant
0.242 GRAM — while actual storage rent grows with the registry:

| names | 1-year rent | vs the reserve |
|---|---|---|
| 2,000 | 0.276 GRAM | 5.5× |
| 10,000 | 1.315 GRAM | 26× |
| 32,000 | 4.174 GRAM | **83×** |

Past ~1,700 names, an admin who withdraws exactly `freeBalance()` — which the docs
explicitly instruct — leaves the contract unable to pay a year's rent. Sustained,
that freezes and eventually deletes the account. **Recommended fix:** make the
reserve a function of `totalNames`. Deferred for the same reason as R11-2: it moves
`freeBalance()` semantics and belongs in one considered change.

> **CLOSED in R14 batch 1 (R14B1-14), and the crossing was worse than published.**
> The 0.242 GRAM figure above is the THREE-RESOLVER reserve; the SHIPPING config
> has zero resolvers and zero live lots, so the whole reserve was `MIN_STORAGE` —
> 0.05 GRAM — and the crossing is at **253 names**, not ~1,700. Measured end to
> end following step 4 of `MIGRATION_RUNBOOK` and then going quiet: at 10,000
> names the balance is exhausted on day 28 and the account **FREEZES on day 56**;
> at 32,000 it freezes on **day 21**. A later 50 GRAM top-up did **not** revive it
> — the state stays frozen and every getter throws. The reserve now includes
> `totalNames * RENT_RESERVE_PER_NAME` (1,600,000 nanoton), wired identically
> through `WithdrawFees`, the `freeBalance()` getter and R14-2's sweep-bounty
> clamp, and pinned to +/-1 nanoton agreement in `tests/R14Batch1Fixes.spec.ts`.
> `st.totalNames` was already in storage, so this costs no layout change and no
> extra map walk — R11-2's lot ceiling is untouched.

### R11-4 — MEDIUM · `checkName` blesses names whose URI suffix cannot be built

`#` is percent-encoded 1→3 bytes and keycaps chain through ZWJ, so raw and encoded
lengths decouple. Largest suffix that fits one cell is **126 bytes**; the largest
`checkName` accepts is **135 bytes**. A front end trusting the documented oracle can
let a user pay for a `Commit` for a name that can never be revealed.
**Fix:** bound the *encoded* suffix length inside `assertCanonicalName`.

> **CLOSED in R14 batch 1 (R14B1-8), and the 135 was wrong too.** Re-measured, the
> largest name `checkName` accepted was **165 encoded bytes** — `00A9` +
> `(200D 0023)×27` (110 raw B, 1 unit, 164 encoded) and `(0023 20E3)×27 + 2764`
> (111 raw B, 28 units, 165 encoded), both returning 0 and both throwing in
> `beginCell().storeBuffer()`. The bound went into the `checkName` GET METHOD, not
> into `assertCanonicalName`: issuance is already correct, because `content` is a
> single cell and physically cannot carry more than 1023 bits. The same pass found
> `checkName` also blessing the empty name, any 0-unit string and any
> `emojiCount > 7`; all three now return 412 / 435, placed AFTER the floor walk so
> R9-2's "the floor runs before the tier" diagnosis property survives.

### R11-5 — MEDIUM-HIGH · a name issued before `SetNftCollection` is bricked for its term

V7-18b fixed the forward case (first wiring always allowed) but not names already
issued. Measured: the item is permanently uninit, so the name is **non-transferable
for its whole term**, `ResyncOwner` has no code to run, `AdminMint` backfill returns
434 until the name lapses, and **every renewal strands ~0.0497 GRAM** at a dead
address. Neither `STATUS.md` nor `LAUNCH_READINESS.md` warns about this.
**Fix:** documentation + an ops assertion that `totalNames() == 0` immediately
before `SetNftCollection`.

### R11-6 — MEDIUM · three prescribed deploy steps invoke ops that do not exist

`LAUNCH_READINESS.md` steps 4 and 9 call `ReserveBatch`, `LockMaxEmojiCount()` and
`ReleaseReserved`. None exists in any contract or wrapper, and the registrar's
fallback treats an unknown opcode as a top-up — so all three return **exit 0** and
change nothing. An operator sees three green transactions and believes 33 singles
are reserved. Harmless by accident (singles are unregistrable anyway — verified,
exit 427) but it is doc drift in the one document held during an irreversible
procedure. **Fix:** delete those steps.

---

## Verified clean (measured, not assumed)

- **Wire format.** All 36 registrar / 22 NFT / 12 resolver builders round-trip their
  contract struct with **zero residual bits and zero residual refs** — the R9-4c
  detector, since `lazy Union.fromSlice()` silently swallows trailing bits.
  `tests/R10WireFormat.spec.ts` parses `contracts/*.tolk` at test time and derives
  the layout from source, so it self-updates when a struct changes.
- **Item addressing.** `ItemInitState` ≡ `ItemStorage` ≡ `itemInitStateCell`;
  `itemAddress()` equals the collection's own `get_nft_address_by_index()` across
  six indices including 0 and 2²⁵⁶−1. A mismatch here would have silently moved
  every item address on mainnet.
- **Hash helpers.** `attestationHashV2` and `signerRotationHash` are byte-identical
  to the contract's; all six attestation fields proven load-bearing (perturb one →
  rejected, correct → exit 0).
- **Worst legal configuration.** 3 resolvers + 4 partners at the 30% ceiling, every
  flow funded at exactly the contract minimum: register, renew, MakePermanent,
  settle and NFT transfer all complete with **zero skipped actions** and all three
  resolvers correctly bound. Asserted on `actionPhase.skippedActions`, so an
  `IGNORE_ERRORS` drop could not hide.
- **Registrar solvency.** From a deliberately thin 10 GRAM float: 40 registrations +
  20 renewals + 20 transfers + an auction → balance rose monotonically 11.59 →
  825.39. Transfers are net **+0.122 GRAM to the registrar**, so the subsidy runs the
  other way. `SYNC_RESERVE_TRANSFERS = 16` is not the binding constraint.
- **Deploy sequence.** The STATUS.md order executes end to end and yields a working
  system; the operator mistakes tested (wrong wiring order, `LockHandover` early,
  forgotten `AddResolver`, admin transfer never accepted) are all recoverable —
  except R11-5.
- **`dnsresolve` hostile input.** 17 hand-built cases × 2 contracts plus ragged
  slices: only exit 0 or throw 70 ever escapes, `resolved_bits` never exceeds the
  query. The label-builder overflow is **structurally unreachable** (a slice caps at
  1,023 bits; byte-alignment forces ≤ 1,016 = 127 bytes into a 1,023-bit cell).
- **TEP-64/62/66.** `get_nft_content` decodes through a real snake walk at the
  126-byte worst case; `get_collection_data` → (−1, …); `royalty_params` within the
  30% cap; `get_nft_address_by_index` total over uint256.
- **Cell ceilings.** Config worst case 872/1023 bits, 3/4 refs (the "spends all four
  refs" comment is stale). Root `Storage` is **4/4 refs** — that is the real
  constraint and the one worth documenting.
- **Unbounded `referrerRates` cannot brick Config** — it costs account cells, not
  root-cell bits.

## Deploy consequences

- Registrar code hash moved again (R10-1/2/3). **Re-mine the vanity address.**
- **AdminMint/AdminImport minimum is now 0.444 GRAM** — update any ops script.
- Pin mainnet fee params in CI before launch (see the top of this document).
