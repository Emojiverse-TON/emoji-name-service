# R15 — the adversarial round

Six specialists on angles R7–R14 never took, then **every finding handed to a
fresh skeptic in a clean workspace whose brief was to refute it.**

R14 changed the *method* — it replaced "a person imagining an attack" with ten
mechanised angles. It kept one habit, though: a finding was written up by the
person who found it. This round adds the missing half. Twenty-one candidate
findings went to independent verifiers who had to reproduce from scratch, read
the source, check reachability, grep the whole history and the whole test suite,
and default to **refuted** when the evidence was ambiguous.

**Ten of the twenty-one did not survive.** That is the headline. Several were
already pinned by a green test as *intended* behaviour; one was inverted (it
described money reaching its payee as a leak); one was an artefact of the rig
rather than the contract. All ten are listed below with the evidence that killed
them, because a round that only publishes its survivors teaches nothing about its
own error rate.

**Build after this round**

| contract | hash | moved? |
|---|---|---|
| `emoji_registrar_v4.tolk` | `BBE1E98F85E9A0D4` | yes — cleanup only |
| `emoji_nft_collection.tolk` | `7CF94061444275C5` | no |
| `emoji_nft_item.tolk` | `BC2C3326515DD0BE` | **no** |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` | no |

**The item hash did not move, so every item address is stable and the collection
vanity salt does not need re-mining.** Suite: 78 files / 1,403 tests, `npm run
ci` green. No finding below is fixed in this build — this round reports.

---

## The six angles

| angle | why it was new |
|---|---|
| Per-handler value & gas reconciliation | R14 did economics at the price surface; nobody had reconciled *reserved vs actually spent* handler by handler at the mainnet fee schedule |
| State-machine reachability | R14 fuzzed random sequences and checked invariants — that finds what holds. This built the complete cross product and looked for cells nobody had executed |
| Serialization & numeric bounds | never attempted. Every packed field driven to its declared maximum, with TVM's cast semantics established empirically first |
| Getter truthfulness | R14 found `isAvailable()` lying in one state. This asked the same question of all 73 getters in every state |
| Failure & bounce paths | R14's own report names this as its blind spot: the sandbox completes every message tree inside one `send()`, so its async invariants held *trivially* |
| Fee arithmetic to the nanoton | R14's conservation invariant proves nothing is grossly lost; this checked where the dust goes and whether shares can exceed the whole |

---

## What survived

### R15-1 — `AdminImport.syncNonce` is unbounded, and one value bricks a name forever — MEDIUM

`AdminImport` bounds `emojiCount` both ways, `expiresAt` both ways and
`sigValidUntil` both ways. `syncNonce` it passes straight through. Import
`0xFFFFFFFF` and the record is written, exit 0.

When that name later lapses and anyone re-registers it, `issueName` computes
`prior.syncNonce + 1 = 2^32` and the `as uint32` store throws **exit 5** — after
every one of R14B1's refund guards has already passed. Isolated with the
collection unwired to prove the throw is the record write and not the mint.

The name is then unregisterable by anyone, including the admin, forever:

| | |
|---|---|
| `isAvailable()` | **true** — the trap is invisible |
| public `Reveal` | exit 5, **21.134 of 21.134 GRAM kept** (bounce-stripped sender) |
| `AdminMint` | exit 5 |
| `AdminImport` | 405 — refuses an existing name |
| a lot open at the time | `SettleAuction` exit 5, `CancelAuction` **431** — **300 GRAM of escrow stranded permanently** |

The escrow half has no admin equivalent anywhere else in the system: the contract
carries an explicit invariant (V7-16, F-1b) that no lot may ever strand a bid,
and this re-opens exactly that state through a different door. There is no
`SETCODE`.

`0xFFFFFFFE` is the same trap one re-registration later.

**Reachability.** Admin, during a migration, with a valid `adminImport`
attestation. Not "admin types a stupid number": `PERMANENT_EXPIRY` is
`0xFFFFFFFF` and sits in the *same snapshot row* the runbook prescribes
(`owner, expiresAt, emojiCount, isPermanent, syncNonce, isReserved`), so a
one-column shift lands every permanent name on precisely the bricking value.
Against that, runbook step 10 already prescribes diffing `syncNonceOf` against
the snapshot and calls a nonce mismatch "as serious as an owner mismatch" — a
real compensating control.

The field was introduced by R14-4, two rounds ago, and never got the bounds pass
its siblings have. **Fix: one line**, `assert(msg.syncNonce < 0xFFFFFFFF)`, next
to the `emojiCount` bounds.

### R15-2 — genesis bypasses every bound the setters enforce, and the public referral rate is never re-clamped on read — MEDIUM

`effectiveReferralBps` re-clamps the **KOL** branch defensively — its own comment
says so — and returns `publicBps` **verbatim**. The public rate's only bound is
`SetReferralBps` (≤ 2000, error 423), and genesis storage does not go through it.

Measured, genesis `referralBps = 10000` plus a runtime-legal 3000 bps partner:

```
reveal exit 0, name registered
referrer paid 20.000 GRAM (100%) + partner 6.000 (30%) = 130% of the fee
registrar balance delta          -5.850922075 GRAM
traction() revenue               14 -> 8   (DECREASES by 6)
same registration on a cold contract  -> exit 5
```

The exit 5 is `totalRevenue` going negative and reverting the `as uint128` store,
which bricks **every referred registration** until an unreferred sale warms the
counter.

The verifier broadened it. Nothing validates genesis at all — `buildDeployPlan`
throws on exactly one thing, that the signer key is 32 bytes — so the same path
accepts values the registrar's own setters refuse:

| field | genesis accepts | the setter answers |
|---|---|---|
| `referralBps` | 10000 | 423 above 2000 |
| `permanentPrice` | 1 nanoton | 444 below the 250 GRAM floor |
| `firstYearPrices` | 1,1,1,1,1 | 410 outside the band |
| `adminTimelock` | 0 | — |

Preflight does not catch it: check H-6 compares the chain against **the plan**, so
a bad plan passes 31/31.

What makes this a finding rather than "an operator can misconfigure their own
contract" is that **the project already ruled it is one**. R7-15 established the
rule — *"the constructor must not accept what the setter refuses"* — R10-4
restated it generally, and `assertDeployableCollection` enforces it on the
collection, refusing a royalty over 30% with that sentence as its comment. It was
never applied to the contract that holds the money split.

**Fix:** clamp the public branch of `effectiveReferralBps` exactly as the KOL
branch already is (that makes the chain self-defending regardless of genesis),
and add an `assertDeployableRegistrar` mirroring the collection's.

### R15-3 — the documented register budget is below the contract's floor for every name that can exist — MEDIUM

`docs/FRONTEND_TOUCHPOINTS.md` §2 gives integrators one formula:

```
register = priceRegister(count, years) + 0.15 GRAM + 0.04 x (resolverCount() - 1)
```

and §64 tells them to read `resolverCount()` rather than hardcode. At the launch
configuration `resolverCount()` is **0** — `LAUNCH_READINESS` mandates *"`AddResolver`
— NEVER"* and preflight D-1 is a FAIL-severity check that it stayed 0. The
per-resolver term therefore goes *negative*: 0.11 GRAM.

```
resolverCount() = 0, doc formula = 0.110000000
registerOpsBudget(  0) = 0.118000000   doc covers it? false
registerOpsBudget(  8) = 0.134000000   doc covers it? false
registerOpsBudget(111) = 0.340000000   doc covers it? false
-> reveal at the doc budget: refusal 406
```

Under the floor at byte length **zero** — i.e. for every name. Not confined to
the launch config either: at one resolver the doc gives exactly 0.15 and the
floor crosses it at 11 bytes, so a real three-emoji name fails.

The cause is drift in two steps. R13-1/R14B1-15 added a per-byte compute term
that appears in **no** document, and R14B1-15 moved the flat term 20M → 30M. The
contract ships `registerOpsBudget(nameBytes)` — a getter that answers this
correctly — and it is referenced in no integrator doc at all.

**Downgraded from the finder's severity, correctly:** the money is refunded
(measured 20.1067 back of 20.11, identical bounceable or not, because this is
`refundAndStop` and not a throw), the commitment survives, and a retry at the
right quote succeeds. This is a **100% registration-failure bug for any front end
built to the published page**, not a value bug. Fix is one line of documentation
pointing at the getter.

### R15-4 — `SweepCommitment` inherited R11-2's map walk on a permissionless op with 1/20th the budget — LOW

R14-2 made commitment spam self-cleaning by paying sweepers a bounty. The handler
does the same full walk of `st.auctions` that R11-2 flagged in `WithdrawFees` —
but `WithdrawFees` is admin-only with ~1 GRAM of headroom, and this is
permissionless with `COMMIT_MIN_VALUE` = 0.05.

At the mainnet fee schedule (it does not reproduce at sandbox gas — the finder
did not say so; the verifier caught it):

| live lots | sweeper net |
|---|---|
| 0 | +0.012487 |
| 20 | +0.004291 |
| **30** | **+0.000053 — break-even** |
| 50 | −0.008643 |
| 100 | −0.030873 |

and at 104 lots with the natural 0.05 stake the op returns **exit −14**: no action
phase, no refund, the whole stake burnt as gas, and the commitment it tried to
free still there.

Two things keep this at LOW. `StartAuction` is admin-only, so the lot count is
not attacker-reachable; and the sweeper's stake is their own choice — at 0.5 GRAM
the op survives to ~870 lots, so "the op dies" is stake-dependent rather than
intrinsic. It stays *on the list* because the incentive inverts at 30 either way,
and because the project's stated envelope is internally inconsistent:

> `tests/R11Scale.spec.ts` asserts **500** concurrent lots is safe and "already a
> larger single drop than anything planned". `MIGRATION_RUNBOOK.md` tells the
> operator to document a working ceiling of **20**. The sweep bounty breaks even
> at **30**.

Those three numbers should be one number. Amplifier, confirmed but already pinned
as intended (`SinglesAuction.spec.ts` P10): an **unbid** lot has no clock and can
only be admin-cancelled — measured still refused with 431 four hundred days after
listing — so lot counts are sticky.

### R15-5 — `SetNftCollection` has no liveness check, and freezes after the first name — LOW, ops hardening

`assert(nftCollection == null || totalNames == 0)` means the field is repointable
only while zero names exist. Wired to a contract that throws, the first
registration still succeeds and takes the buyer's money, the mint aborts, and the
repoint is refused 405 from then on — permanently, with no `SETCODE`. Every later
registration burns 0.08 GRAM into the dead address, and `AdoptItem`, the R14-3
repair, re-sends into it at 0.08 a try.

**Downgraded hard, and the verifier was right to.** The finder's premise —
"the window is whoever registers first, not when the operator notices" — is false:
`Reveal` requires a signer attestation, so a stranger cannot register at all
(measured 402, `totalNames` stays 0). And preflight already catches every variant
of the mistake: a wrong address fires C-1; an undeployed collection fires A-2,
B-2, C-2, C-3, E-1 and F-1..F-4; a stale `itemCode` fires E-1 + F-1..F-3.
`LAUNCH_READINESS` step 1 requires 31/31 with 0 FAIL, and opening registration is
step 8.

The residual is real but small: the entire defence is a preflight the operator
must *choose to run*, and `SetNftCollection` itself will happily accept an
uninitialised address (measured exit 0). The cheapest hardening is to extend
R11-5's existing ops assertion from `totalNames()==0` to also check
`collection.minter() == registrar` and the collection's code hash against the
build — or make preflight a hard gate inside the deploy script rather than a
separate command.

### R15-6 — `contractInfo()` and `adminTimelock()` disagree, permanently — LOW

V7-33 fixed staleness in `adminTimelock()` and `adminTransferReadyAt()` by
routing them through `effectiveTimelock`. It missed the third getter reading the
same field — the one whose own comment calls it *"one-call metadata for
integrators/auditors: everything self-describing"*.

```
fresh deploy                  contractInfo[5]=172800  adminTimelock()=172800
staged 48h->1h, not matured   contractInfo[5]=172800  adminTimelock()=172800
staged decrease MATURED       contractInfo[5]=172800  adminTimelock()=3600   <- diverged
+1 year, unrelated admin op   contractInfo[5]=172800  adminTimelock()=3600   <- still
```

The verifier added the fact that makes it worth reporting and the fact that caps
its severity. It is **permanent** — `applyPendingTimelock` has exactly one caller,
`SetAdminTimelock`, so nothing lazily folds it in. But the two getters **agree
for the whole pre-maturity window**, which is the window the compromised-key
alarm exists to cover, and `FRONTEND_TOUCHPOINTS` §12 names three getters to
alarm on, none of which is this one. One-line fix; no funds, ownership or
availability effect.

*(This round's cleanup folded the two open-coded copies of that reader into the
existing helper, so the fix is now a single call site.)*

### R15-7 — `Reveal` runs the per-byte name walk above the guards that reject most reveals — LOW

`checkCanonicalName` (~4,000 gas/byte at mainnet) sits above the auction guard,
the availability guard and the funding guard. R10-2 applied exactly this reorder
to `AdminMint` and `AdminImport` — *"nothing above depends on the name, so this
moves up freely"* — and `Reveal` is the one paid path where it was not applied.

Measured at mainnet gas, against a 402 baseline that stops before the walk:

| name | kept by the registrar on refusal 405 | the walk's share |
|---|---|---|
| 8 bytes, tier 2 | 0.018688 GRAM | 0.014954 |
| 28 bytes, tier 7 | 0.050964 GRAM | 0.047230 |
| 111 bytes, tier 6 | 0.184181 GRAM | 0.180447 |

The walk is 98% of the loss, and 405 is what the contract's own comment calls
*"the single most likely rejection in the whole system"* — a launch-day race
loser.

**Two corrections from the verifier, both important.** The finder's claim that
none of the three guards depends on `rawName` is **false for the funding guard**:
`ops` includes `nameByteLen(msg.rawName)`, and the source comment on that line
depends on the walk having already run. So the reorder is safe *below the auction
and availability guards only* — R10-2's move is not wholesale transplantable. And
the materiality framing (44% of the fee) needs both a floored tier-6/7 price and
the repo's degenerate 111-byte ZWJ worst case; at shipped prices a realistic
7-emoji name loses 3.4%, and an 8-byte tier-2 name loses 0.09%.

Worth keeping regardless, because it is cheap and because `isAvailable()`'s own
docstring tells readers a buyer refused this way *"loses under 0.05 GRAM"* — true
at 8 and 28 bytes, exceeded **3.7×** at 111.

### R15-8 — the price surface inverts if any tier is cut more than 2× — LOW, design note

`SetFirstYearPrice` may move a tier anywhere inside a ±4× band, which
`docs/PRICING.md` says exists precisely to answer GRAM appreciation. Renewals are
immutable by design. Cut a first-year price below its renewal price and a fresh
registration is cheaper than renewing.

The verifier corrected the arithmetic and the shape. `registerCost = firstYear +
(N−1)·renewYear`, so only year one moves: the gap is a **constant one-time**
amount, measured 5 GRAM at both 1 and 5 years — not something that scales with
term, as "45 vs 50 over five years" implied. It also starts at any cut past 2×,
not only at the floor. And the arbitrage is dominated by its own risk: measured,
the incumbent must let the name lapse, sit out 90 days of grace with
`isAvailable` false throughout, and then win a public race — **which, measured,
they lose to a sniper**. Risking the whole name to save ≤5 GRAM once.

An economic property of the published table rather than a vulnerability, but the
table does not state it and it constrains what a pricing response can safely do.

### R15-9 — the uint32 expiry ceiling, and a benchmark claim that is false — INFORMATIONAL

`MAX_TOTAL_TERM` stops functioning as a uint32 ceiling once `nowTime + 315360000`
exceeds `2^32`. Bisected:

| path | first failing `now` | result |
|---|---|---|
| `RenewName`, 5y | 3979607176 (**2096-02-09**) | exit 5, 54.999 of 55 GRAM kept |
| `Reveal`, 5y | 4137287296 (2101-02-08) | exit 5, 70.050 of 70.054 kept |
| `Reveal`, 1y | 4263431296 (2105-02-07) | exit 5, 30.050 of 30.054 kept |

Permanent terms are unaffected — `MakePermanent` and `AdminMint(numYears=0)`
write the constant and still work at the ceiling. TON's own `now` is uint32 and
rolls over 2106-02-07, so the chain has a harder stop than the contract.

Reported for one reason only: `docs/TON_AUDIT_BENCHMARK.md` C6 asserts
unqualifiedly that *"`MAX_TOTAL_TERM` binds renewal before the uint32 ceiling can
be reached"*, and from 2096 that is measurably false. One sentence of
documentation, or `assert(newExpiry <= 0xffffffff)` for a domain error instead of
a bare exit 5.

### R15-10 — the royalty ceiling truncates — INFORMATIONAL

`floor(n·10000/d) <= 3000` admits any `n/d < 3001/10000`. Exhaustive search over
all 65,535 uint16 denominators: the maximum admissible pair is **17106/57001 =
30.0099998%**, accepted exit 0 and returned by `royalty_params()`; 17107/57001 is
refused 405. On a 1,000 GRAM secondary sale a marketplace pays 0.0999982 GRAM
over the stated ceiling. Bounded below 0.01 percentage points at any denominator.

The finder's second half — "the wrapper's mirror is stricter than the chain" — is
**refuted**: that guard is on the *constructor* path, `setRoyaltyBody` has no
guard at all, and fuzzing found 0 cases where the wrapper accepts what the chain
refuses against 600 in the conservative direction. A wrapper stricter than a
truncating chain is correct.

Admin-only, and staged 48h behind `LockHandover` once R14-7's timelock is pulled.

### R15-11 — `version()` doc drift — doc nit

Measured `registrar 4 / collection 2 / resolver 3`;
`docs/INTEGRATION_FLEXIBILITY.md` §6 publishes `registrar (3), collection (2),
resolver v2 (2)`. Two of three stale. The code is pinned by a test; the doc is
not. Note the finder overstated it as "the page integrators are told identifies a
deployment" — that file is a dated design record, and the real integrator page
never mentions `version()` at all.

---

## What did not survive

Ten candidates, and why each died. This section is the useful half.

| candidate | verdict | what killed it |
|---|---|---|
| Ragged (non-byte-aligned) `rawName` throws exit 9 on `Reveal` instead of refunding — 1.584 GRAM confiscated | **REFUTED** | Catalogued verbatim as **O-11** in `V7_FINDINGS.md`, same function, same mechanism, "Still open", Low. Unreachable through any shipped wrapper — `nameCell()` uses `storeBuffer` and is provably byte-aligned. Harms only the party who hand-built the malformed cell. Residue: one annotation on O-11, since R14B1-5 later claimed to cover 439 on that path |
| Truncated message body confiscates on all nine paid ops | **REFUTED** | `V7_FINDINGS.md` names it: *"the documented universal class … present in every TON contract that parses a body, including the reference implementations."* The wrappers cannot emit a short body (`commitBody` is 352 bits, `revealBody` 704 + 4 refs) and `R10WireFormat.spec.ts` exists to prove it. The one doc that publishes a raw layout publishes a **complete** one. A bounceable sender gets ~100% back |
| Action-phase abort (state-size ceiling) confiscates the payment, invisible to all refund machinery | **REFUTED** | Already pinned by a green test, by name: `R11Scale.spec.ts` — *"AT THE CEILING A RENEWAL EATS THE MONEY when the sender strips the bounce flag"* — plus three sibling tests and a `phases()` helper built for exactly this. The claim "the project's own helpers report it as a clean success, which is why 1,400 tests missed it" is false. Reproduced without touching ConfigParam 43, at 34,000 real records; the real ceiling is ~32,630 names, slightly *earlier* than the finder's 34,048 |
| `freeBalance()` doesn't reserve commitment deposits, so following the runbook kills the sweep bounty permanently | **REFUTED** | Pinned as **intended** by `R14Batch1Fixes.spec.ts` N3, which strips the float with `WithdrawFees(free)`, sweeps, and asserts the cells are still freed: *"freeing state must never depend on being able to pay for it."* And "permanently" is measurably wrong — five fresh commitments re-float the balance and all six later sweeps paid. A single runbook withdrawal does not even reproduce it |
| `MakePermanent` on a reserved single locks the NFT non-transferable forever | **REFUTED** | 403-on-transfer is the *point* of the reserved flag and is unchanged by `MakePermanent` (measured 403 before and after). The claimed escape hatch is lossless except for item records: `AdoptItem` restores both the permanent term and the exact prior nonce. And the same end state is reachable in **one** admin message anyway. At most an ops note |
| The registrar sends nothing bounceable, so every failed leg leaks value; `onBouncedMessage` is dead code | **REFUTED — inverted** | On TON the message value is credited before compute, so a compute throw at the destination does not un-credit it. "Leaked 3.9999 to the partner" and "paid 3.9999 to the partner" are the same event. Bounceable there would be a *symmetric confiscation* — the exact defect R8-12 removed from the inbound side; measured, a bounceable round trip burns fees and the payee gets nothing. And the handler is not dead: `R13CrossContract.spec.ts` D2 hand-delivers a bounced `MintFwd` and pins `stateChanged=false` |
| Registrar/item diverge permanently after a `SetMinter` rotation; neither repair reaches it | **REFUTED** | Pinned with its repair by `R13CrossContract.spec.ts` D1. Measured heal: `SetMinter(registrar)` then permissionless `ResyncOwner` → fully healed. The mechanism claim is also wrong — the **collection** aborts with 402, the item is never reached. And "nonces equal means in sync" was never the contract: they are equal after a *healthy* transfer too |
| `AdoptItem` reverses a bona fide TEP-62 sale of an out-of-step item | **REFUTED** | Pinned by `R14Batch2Fixes.spec.ts` C6 — *"when adopt takes the item back off an admin-mint squatter, the squatter's records must not survive"* — and a buyer downstream of that squatter is in the squatter's shoes by construction. Decisive counterfactual: **without any adopt, the buyer can never become the registry owner** — their `ResyncOwner` is dropped by the nonce sentinel. Adopt takes nothing they could have held. The precondition is an admin forgery, and that admin has a shorter path anyway |
| `isAvailable()` true for singles the public can never register | **REFUTED** | Pinned four ways, including inside the very R14-AVAIL suite cited as precedent, whose own fix test asserts `available === true` for a **single**. `FRONTEND_TOUCHPOINTS` §5 says in bold not to offer a register button for a single, §8 documents the RELEASED state, and §12's operator query *depends* on it being true. Residue: the R14 docstring's absolute phrasing over-claims |
| Starved registrar silently drops resolver syncs while committing the write | **REFUTED — rig artefact** | Only reproduces with a forged relay at 0.03 GRAM and the balance written directly onto the account. The real path sends **3/3 at every balance down to zero**, because the binding parameter is the *relay value*, not the balance — and V7-1b already raised the item's `NOTIFY_VALUE` floor to 0.16 for exactly this. No message the item can emit delivers 0.03. Also: zero resolvers ship (preflight D-1 is FAIL-severity), and the resolver has been out of the resolution path since R12 |

One further candidate was disproven by its own finder, which is worth recording:
**`RenewName` and `MakePermanent` were suspected of an under-budgeted ops
reserve**, since R14B1-15 raised `opsBudgetRegister`'s flat term 20M → 30M and
left both inline copies at 20M while their comments claim they reserve "exactly
as `opsBudgetRegister` does". Measured at mainnet gas with 3 resolvers, 4
partners at the cap and 32,000 names: margins of **1.29×–1.65×**, positive
everywhere. Renewals also do not need the per-byte term — `RenewName` takes no
`rawName`, and renewing a 100-byte name costs **160 gas more** than an 8-byte one
across 92 bytes. The two comments are inaccurate; the arithmetic is safe.

---

## Measured and found sound

Worth reading, because it is where the confidence comes from.

- **Fee splitting is exact.** 4,260 combinations — 66 prices including every
  tier anchor, bound and awkward residue mod 10000, × 10 partner splits including
  four-way at exactly the 3000 cap, × 6 referral rates through 3300. `sum(shares)
  ≤ price` in all of them; the truncation remainder always lands with the
  registrar, bounded at **4.6999 nanoton** per operation across the whole domain;
  no accumulation anywhere unclaimable.
- **`traction()` equals the split to the nanoton** after *every* op in a mixed
  five-op sequence, not just at the end, and never over-reports what arrived.
- **`nameHash` has zero divergence** across 2,507 names × 5 implementations —
  three TS copies, the normalizer, and the chain's own `SHA256U` via a probe
  getter — plus 40 names driven through the collection's router and compared
  against addresses computed in TS. 0 mismatches, 0 collisions, no path
  truncates.
- **Tolk never truncates silently.** Established empirically with a purpose-built
  probe contract: `as uintN` is a compile-time retype with no clamp; out-of-range
  values propagate unchanged and fail with **exit 5 at serialization**. That is
  what makes R15-1 and R15-9 the shape they are.
- **Every bounded field saturates cleanly.** The whole admin and user surface
  driven to its declared wire maximum: exactly **two** exit-0 rows in the sweep —
  `AdminImport.syncNonce` (R15-1) and `StartAuction.startBid` (unbounded above,
  harmless, but the reason the auction dict leaf fits inside 1023 bits with
  **one bit** of margin).
- **R13-1 holds at the bottom of the price surface** — the case the constant was
  introduced for. Tier-6/7 at its immutable 0.375 floor, 4 partners at the cap, a
  KOL at the cap, 63% promised out before gas: the registration completes and the
  registrar ends **richer**, +0.0556 GRAM at 23 bytes.
- **Bidders are exact.** A 150 GRAM bid outbid at 159 is refunded
  150.000000000 — delta zero. Escrow equals the sum of live bids to the nanoton
  at every point; `freeBalance()` agrees with `WithdrawFees` to the nanoton and
  `WithdrawFees(free+1)` answers 449.
- **`minNextBid()` is exactly sufficient** — sent verbatim, accepted; minus one
  nanoton, refused 432. `auctionEndsAt()` has no off-by-one: settle at
  `endsAt−1` → 431, at `endsAt` → 0; bid at `endsAt` → 430.
- **The grace boundary is exact to the second across all three layers.**
- **Storage round-trips cleanly** in all four contracts; no field fails to
  survive, and no two distinct states serialize identically.
- **`ownerOf` on an unknown name throws 407** rather than returning the zero
  address — the only registrar getter that throws anywhere on the hash domain,
  and the right choice.
- **Read-surface loops do not become an outage at scale.** `freeBalance()` and
  `totalEscrowedBids()` cost ~1.03k gas per lot and answer correctly through
  2,000 lots — well past the point the *handler* dies.
- **The item never breaches its rent floor** and lands on exactly
  `ITEM_MIN_STORAGE` after a transfer, which is ~23 years of rent against a
  10-year maximum term.

Two known caveats stand. `@ton/sandbox` still completes each message tree inside
one `send()`, so genuine mid-flight races remain unmeasurable and were replaced
with deterministic equivalents rather than claimed. And
`storageFeesCollected` reads zero on accounts implanted via `createShardAccount`,
so registrar rent accrual on synthetic large registries could not be
re-derived — R14B1-14 measured it properly end to end and was taken as covered.

---

## Still open from R14, unchanged

R11-1 (the `names` map caps near 32.6k), R11-2 (`WithdrawFees` walks the auctions
map), the un-rotatable leaked admin key, the never-minted cohort, `SetRecord`
throwing rather than refunding on the item, and the VS-16 typed-vs-pasted policy
decision. R15-4 is the observation that R11-2's walk was inherited by a second,
permissionless op with a much smaller budget, and that the project's three
statements about a safe lot count disagree.
