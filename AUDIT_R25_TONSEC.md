# R25 — Independent security audit with the tonsec.dev TON smart contract audit skill

**Date** 2026-08-15 · **Auditor** independent round, run end to end against
`/tmp/.agents/skills/ton-smart-contract-audit/SKILL.md`
**Scope** the four shipping contracts, at the bytecode actually in `build/`
**Purpose** final pre-mainnet check before the Monday launch

| contract | code hash (16) | source |
|---|---|---|
| `emoji_registrar_v4`   | `684350F263ED6161` | `contracts/emoji_registrar_v4.tolk` (6,601 lines) |
| `emoji_nft_collection` | `83BF3A15E5CC2C9E` | `contracts/emoji_nft_collection.tolk` |
| `emoji_nft_item`       | `4C003EEAD3783C52` | `contracts/emoji_nft_item.tolk` |
| `emoji_resolver_v2`    | `7BFE19CF5355A12E` | `contracts/emoji_resolver_v2.tolk` |

Tooling: TSA CLI **v0.5.3** (`/root/.tsa/tsa-cli-v0.5.3.jar`), JDK 21, `boc` and
`custom-checker-compiled` modes; `@ton/sandbox` + vitest for every validation
test. Checker sources: `tsa-analysis/r25/*.fc`. Artefacts: `audit/r25-tsa/`
(SARIF, logs, exported inputs, schemes, driven c4). Reproduction tests:
`audit/r25-tonsec/` — run with

```
npx vitest run --config audit/r25-tonsec/vitest.config.ts        # 10 tests, all green
```

Nothing in this report is asserted without either a passing test or a SARIF file
behind it. Two behaviours that reproduce in the sandbox are explicitly **not**
reported as vulnerabilities, with the reason given (`references/validation.md`
step 2); they are listed as I3 and I4 so the decision is auditable rather than
silent.

---

## 1. Findings, severity-ranked

One list. Manual review and symbolic analysis are not separated — where a finding
came from both, both are named.

| # | Severity | Finding | Proof |
|---|---|---|---|
| **M1** | MEDIUM (process, **closed by this round**) | The TSA regression gate was in a hard-fail state and R23 + R24 had never been through symbolic analysis at all | `audit/round21/tsa/tsa-baseline.json`, §2 |
| **M2** | MEDIUM (launch sequencing) | A runbook-compliant `WithdrawFees(freeBalance())` performed *before* the singles drop turns the R14-2 sweep bounty **off** for the whole life of those lots | `audit/round25/E_findings.spec.ts` E3 |
| **L1** | LOW | `StartAuction` is the only issuance path with **no funding floor** — R10-2's guard was applied to `AdminMint` and `AdminImport` and missed here | `audit/r25-tonsec/R25T_findings.spec.ts` L1; `audit/round25/E_findings.spec.ts` E1 |
| **L2** | LOW | `CELLS_PER_LOT = 2` under-counts an auction lot, so R24-5's account-cell guard over-reports headroom in proportion to `liveLots` | `audit/r25-tonsec/R25T_findings.spec.ts` L2; `audit/round25/E_findings.spec.ts` E2 |
| **I1** | INFO | R24-7's Auction-leaf width bound re-derived independently and measured — **correct**, with room to spare | `audit/r25-tonsec/R25T_findings.spec.ts` I1 |
| **I2** | INFO | `SettleAuction`'s F-1b / R17-13 abandonment branch has no reachable trigger — `ERR_ABORT_REFUND_SHORT` (469) is dead | `audit/r25-tonsec/R25T_findings.spec.ts` I2 |
| **I3** | INFO (**downgrade**) | TSA's `value-out-exceeds-in` fired on the registrar for the first time ever — traced to the settle hammer, intended and solvency-safe | `audit/r25-tsa/sarif/vout-registrar.sarif`, §3.4 |
| **I4** | INFO (**downgrade**) | The `escrowedTotal` `uint64` overflow (`E_findings` E4) **cannot occur on TON** | `audit/r25-tonsec/R25T_findings.spec.ts` I3 |

No HIGH or CRITICAL finding survived validation. Every standard TSA checker
(drain, replay, bounce, solvency, admin-write-guard) returned zero on all four
contracts, and — for the first time — those zeros cover the auction subsystem
rather than stopping at its door.

---

### M1 — MEDIUM (process). The gate was failing closed, and R23 + R24 had never been symbolically analysed

`scripts/tsa-gate.mjs` is the project's own release gate. Before this round it
refused to run:

```
TSA GATE: REFUSING TO PASS A RATCHET MEASURED ON ANOTHER BUILD.
  RATCHET STALE: 4 of 4 ceilings were measured against a DIFFERENT BUILD (R22-2):
    emoji_registrar_v4     baseline 46B217DE3E706844 -> built 684350F263ED6161
    emoji_nft_collection   baseline CD70CD6FEB990C8F -> built 83BF3A15E5CC2C9E
    emoji_nft_item         baseline 49C95BD48490DA65 -> built 4C003EEAD3783C52
    emoji_resolver_v2      baseline 80F5745235B51CAD -> built 7BFE19CF5355A12E
```

That is the script working as designed (`scripts/tsa-gate.mjs:137-143`), but the
consequence is that **R23's security sweep and R24's six fixes shipped without
any symbolic analysis** — including the two changes that rewrote the `Auction`
struct.

**Re-measured on the current bytecode** (driven c4 from `scripts/tsa-state.ts`,
`--timeout 300 --solver-timeout 3`, modes D = receivers and F = bounced):

| contract | D cell-underflow | F cell-underflow | new ceiling | old ceiling (R22) | Δ |
|---|---|---|---|---|---|
| `emoji_registrar_v4`   | 78 | 92 | **92** | 93 | −1 |
| `emoji_nft_collection` | 44 | 51 | **51** | 52 | −1 |
| `emoji_nft_item`       | 25 | 26 | **26** | 28 | −2 |
| `emoji_resolver_v2`    | 18 | 21 | **21** | 21 | 0 |

**Every ceiling tightened or held. Nothing regressed.** Total run 2m 45s.

The assertion that matters — *arithmetic faults on a receiver path must be zero* —
holds on all four contracts in both modes:

```
emoji_registrar_v4.D    {"user-defined-error":98,"cell-underflow":78}
emoji_registrar_v4.F    {"user-defined-error":98,"cell-underflow":92}
emoji_nft_collection.D  {"user-defined-error":84,"cell-underflow":44}
emoji_nft_collection.F  {"user-defined-error":84,"cell-underflow":51}
emoji_nft_item.D        {"user-defined-error":46,"cell-underflow":25}
emoji_nft_item.F        {"user-defined-error":46,"cell-underflow":26}
emoji_resolver_v2.D     {"user-defined-error":35,"cell-underflow":18}
emoji_resolver_v2.F     {"user-defined-error":35,"cell-underflow":21}
```

zero `integer-overflow`, `integer-out-of-range`, `cell-overflow`,
`division-by-zero` in all eight runs.

**Action taken.** `audit/round21/tsa/tsa-baseline.json` has been re-baselined
against `684350F263ED6161 / 83BF3A15E5CC2C9E / 4C003EEAD3783C52 /
7BFE19CF5355A12E` (the previous file is preserved verbatim in this report's table
above). `node scripts/tsa-gate.mjs` now passes. **Commit that file with the
build** — a ratchet that is not committed alongside the bytecode it measured is
the exact condition R22-2 wrote the staleness check to catch.

The caveat the gate prints must still travel with the tick: the registrar is
~59 % covered on method 0 because `SHA256U` is unimplemented in TSA and
`assertCanonicalName` sits at the top of all four issuance handlers. See §4.

---

### M2 — MEDIUM (launch sequencing). The runbook's own withdrawal disables the anti-bloat market

`freeBalanceOf` (`contracts/emoji_registrar_v4.tolk:2632`) subtracts
`AUCTION_OPS_RESERVE` (0.5 GRAM) **per live lot** and
`RENT_RESERVE_PER_NAME` per name. `SweepCommitment` pays its bounty only while
that number is at least `SWEEP_BOUNTY`
(`contracts/emoji_registrar_v4.tolk:5879-5880`):

```tolk
val freeSw = freeBalanceOf(st, in.valueCoins as int);
val bounty = (freeSw >= SWEEP_BOUNTY) ? SWEEP_BOUNTY : 0;
```

`MIGRATION_RUNBOOK` step 4 says *"withdraw only `freeBalance()`"*. Do that, then
list the singles — which is the launch event — and the reserve for those lots is
charged against a balance that has just been swept to its floor. Measured on the
shipping build (`audit/round25/E_findings.spec.ts` E3, re-run today against
`684350F263ED6161`):

```
E3 freeBalance after the runbook withdrawal =    49,568,732     (0.0496 GRAM)
E3 freeBalance after 5 lots                 =  -715,109,607     (-0.715 GRAM)
E3 sweeper staked 0.03 GRAM, received 29,091,532 — bounty paid = NO
E3 freeBalance after cancelling the lots    = 2,281,398,957
```

**Concrete failure.** Launch day: fees are withdrawn per the runbook, five
singles go up for auction, and from that moment `SweepCommitment` returns the
sweeper's own stake and nothing else. R14-2 exists precisely to make commitment
cleanup a market rather than a chore, and the market is off during the one window
— launch — when commitment spam is most likely and most damaging. R24-5's cell
guard means the *catastrophic* version is closed (`Commit` now refuses with the
deposit returned rather than failing in the action phase), so this is loss of a
defence, not loss of funds.

**Nothing needs to change in the contract.** The mitigation is ordering:
list the lots **first**, or leave `liveLots × 0.5 GRAM + 0.02` in the account when
withdrawing. Worth one line in the launch runbook before Monday.

---

### L1 — LOW. `StartAuction` has no funding floor

`contracts/emoji_registrar_v4.tolk:5057-5085`. Compare against the two admin
issuance paths that do carry the guard:

* `AdminMint` — `contracts/emoji_registrar_v4.tolk:5604`
  `assert(in.valueCoins >= ops + ADMIN_COMPUTE_BUDGET) throw ERR_INSUFFICIENT_PAYMENT;`
* `AdminImport` — `contracts/emoji_registrar_v4.tolk:5662`, identical
* `StartAuction` — **no such assert anywhere in the handler.**

R10-2's whole argument is stated in-code at `:5596-5603`: the funding check has
to precede `assertCanonicalName` because the walk costs ~3,215 gas/byte and the
gas ceiling is bought with the incoming value, so a check placed after the walk
is never reached — the call dies at exit −14 instead. `StartAuction` runs the
same ed25519 verify and the same walk and is never asked to fund either.

**Measured.** `audit/r25-tonsec/R25T_findings.spec.ts` L1 shows the asymmetry
structurally at the live gas row (`AdminMint` at 0.05 GRAM → **406**, refunded,
nothing minted; `StartAuction` at the same 0.05 GRAM → **exit 0**, lot listed).
`audit/round25/E_findings.spec.ts` E1 shows what that costs at the pessimistic
mainnet row:

```
E1 legacy row, StartAuction funded at 0.10 GRAM -> exit -14 gas 250,000 aborted=true lots=0
E1 legacy row, StartAuction funded at 0.15 GRAM -> exit -14 gas 375,000 aborted=true lots=0
E1 legacy row, StartAuction funded at 0.20 GRAM -> exit -14 gas 500,000 aborted=true lots=0
E1 legacy row, StartAuction funded at 0.25 GRAM -> exit   0 gas 608,740 aborted=false lots=1
```

Admin-only and admin-funded, so nobody but the operator can be hurt, and the
shipped `deployPlan.ts` funds listings well above the crossing. It is LOW for
that reason and for no other: the failure mode is a silent −14 on a message the
operator believes listed a lot.

**Suggested fix (one line, mirrors `:5604`):** after the `startBid` assert at
`:5070`, add
`assert(in.valueCoins >= opsBudgetRegister(countResolvers(cfgA.resolvers), cfgA.nftCollection != null) + ADMIN_COMPUTE_BUDGET) throw ERR_INSUFFICIENT_PAYMENT;`
— but it changes a code hash three days before launch, so shipping as-is with a
funded-listing note in the runbook is a defensible call.

---

### L2 — LOW. `CELLS_PER_LOT` charges 2 for a lot that occupies more

`contracts/emoji_registrar_v4.tolk:338`, consumed by `estimatedStateCells` at
`:361-367` and by `hasStateHeadroom` at `:369-371`.

`CELLS_PER_NAME = 2` is right — a `NameRecord` is inline, no refs. An `Auction`
is not: it carries `content: cell` and `label: cell` as **refs**
(`contracts/emoji_registrar_v4.tolk:836-841`), and `content` is a URI suffix of up
to `URI_MAX_CELLS = 3`. So the leaf is one cell plus its ref payload.

Measured against the real serialiser
(`audit/r25-tonsec/R25T_findings.spec.ts` L2):

```
L2 short lot: charged 2, occupied 3
L2 long  lot: charged 2, occupied 4
```

and in a richer state (`audit/round25/E_findings.spec.ts` E2):

```
E2 two 1-emoji lots:      real cells +7, stateBudget +4
E2 one LONGEST-name lot:  real cells +6, stateBudget +2
E2 under-count per longest-name lot = 4 cells
```

**Concrete failure.** `stateBudget()` — the getter an operator alarms on
(`:6439`) — reports up to 4 cells per lot less than the account actually holds.
The guard is designed to be a deliberate **over**-estimate (`:355-360`:
*"erring high means the guard closes early … erring low would mean it closes
late"*), and for lots it errs the wrong way. The 4,096-cell margin
(`STATE_CELL_CEILING`) absorbs ~1,000 concurrently-live lots of drift, and lots
are admin-created, so this is bounded by inventory and not by any attacker. LOW.

**Suggested fix:** `const CELLS_PER_LOT: int = 6;` — one constant, no logic
change, and it restores the "always over-estimate" property the surrounding
comment claims.

---

### I1 — INFO. R24-7's Auction-leaf bound is correct

R24-7 removed `policyHash` (256 bits) from `Auction` and claims the worst case
drops to *"910 bits — safe for ANY `coins` value including 2^120−1, with 113 bits
spare"*. This is load-bearing: the comment records that the pre-R24-6 struct sat
at 1,022 of 1,023 bits and that `PlaceBid` throws **after** accepting the value,
so a one-bit overrun confiscates a whole bid.

Re-derived independently, without reference to the comment:

```
label  hml_long over a 256-bit key   2 + 9 + 256                 = 267
value  listedAt   uint32                                            32
       highBidder addr_std (2+1+8+256)                             267
       highBid    coins   (VarUInteger16: 4 + 15*8)                124
       startBid   coins                                            124
       duration   uint32                                            32
       endsAt     uint32                                            32
       numYears   uint16                                            16
       emojiCount uint16                                            16
       content, label                             refs, 0 data bits   0
                                                                 -----
                                                                   910
```

910 ≤ 1023, and both refs fit inside the 4-ref limit. Measured end to end at the
R24-7 worst case — the longest accepted name, listed and bid at 800,000,000 GRAM
— the widest cell anywhere in the registrar's c4 tree is **960 bits**
(`audit/r25-tonsec/R25T_findings.spec.ts` I1), and `totalEscrowedBids()` comes
back exact. **The fix is sound and the margin is real.** No action.

---

### I2 — INFO. The F-1b / R17-13 abandonment branch is unreachable

`contracts/emoji_registrar_v4.tolk:5386-5440`. `SettleAuction` computes

```tolk
val exS = st.names.get(msg.nameHash);
var freeS = true;
if (exS.isFound) {
    val recS = exS.loadValue();
    freeS = !recS.isPermanent && nowTime >= (recS.expiresAt + GRACE);
}
if (!freeS) { ... refund the winner in full, drop the lot ... }
```

and `assert(spareS >= (auc.highBid as int)) throw ERR_ABORT_REFUND_SHORT;` at
`:5427` guards it. For `freeS` to be false the name must become
registered-and-live **while a lot is running**. All six writers of `st.names`
were enumerated (`:2450` `issueName`, `:3863` `Reveal`, `:3966` `RenewName`,
`:4053` `OwnerSynced`, `:4892` `MakePermanent`):

* `issueName`'s three admin callers and `Reveal` all pass through
  `assertAvailableForIssue` (`:2390`) or an explicit
  `assert(!st.auctions.get(...).isFound)` (`AdminImport`, `:5683`) — a name
  holding a lot is refused **428**;
* `RenewName` (`:3929`) and `MakePermanent` (`:4870`) both refuse a name past
  grace — and past grace is the only state in which `StartAuction` would have
  accepted the listing in the first place;
* `OwnerSynced` (`:4053`) writes the new owner and copies `expiresAt` and
  `isPermanent` **verbatim**, so it cannot un-lapse anything.

`expiresAt` can therefore never increase while a lot is live, and `nowTime` only
moves forward, so `freeS` is monotonically true from the moment
`StartAuction` succeeds. Verified end to end in
`audit/r25-tonsec/R25T_findings.spec.ts` I2: a lapsed name is listed and bid on,
`RenewName` → **408**, `MakePermanent` → **408**, `AdminMint` → **428**, the
record's expiry is byte-identical afterwards, and the settle takes the hammer
(escrow → 0, winner refunded **nothing** because they got the name).

This is **defence in depth that cannot fire**, not a bug — the code labels it
"F-1b: defence in depth" itself. Recorded because exit code 469 is now
unreachable and an operator alarming on it will never see it, and because R24-2
already removed the other consumer of this branch.

---

### I3 — INFO (downgrade). The one TSA hit on the registrar, traced

`tsa-analysis/value-out-exceeds-in.fc` — *"no net value leaves on a stranger's
message"* — returned **2 results** on the registrar
(`audit/r25-tsa/sarif/vout-registrar.sarif`). In R23 the same checker returned
zero, because `SettleAuction` was unreachable. Fetched values, both results
identical:

```
101 msg_value    = 268,435,456     (0.268 GRAM, above AUCTION_SETTLE_VALUE 0.05)
103 out_total    = 512,000,000     (0.512 GRAM)
104 message_count= 2
105 balance_after= 961,817,667,364
```

Following `references/tsa-interpretation.md` §3 line by line: the two out
messages decode as opcode `0x1f04537a` `MintFwd` carrying `MINT_VALUE_FUNDED`
(0.5 GRAM) to the collection from c4, and `0xb2033a58` `SyncNameOwnerFwd`
carrying `SYNC_VALUE` (0.012 GRAM) to the resolver from c4. Both destinations are
c4 addresses, neither is attacker-chosen, and the 0.512 GRAM comes out of the
500 GRAM hammer the contract is already holding — which
`contracts/emoji_registrar_v4.tolk:5449-5451` states explicitly (*"hammer price
already sits in this contract's balance … the mint/sync gas comes out of it"*).

The checker's own header names this as a legitimate exception
(*"SettleAuction / CancelAuction release custodied escrow"*). It is reported
here rather than deleted because the exception has never actually been observed
before, and because a reader should be able to see that a TSA hit was triaged
rather than suppressed. The solvency question it raises was checked separately
and holds: `R25-A2`'s predicate `balance_after >= escrow_after + MIN_STORAGE`
returned **0 results** over the whole settle search.

---

### I4 — INFO (downgrade). The `escrowedTotal` `uint64` ceiling is above the TON supply

`audit/round25/E_findings.spec.ts` E4 reproduces, on today's build:

```
E4 bid 18,446,744,074.709551616 GRAM -> exit 5 aborted=true returned=0
```

`st.escrowedTotal` is `uint64` (`contracts/emoji_registrar_v4.tolk:998`) and
`PlaceBid` writes it at `:5222` *after* the value is accepted, so the throw
confiscates the bid. Real in the sandbox. **Not reachable on TON:** `uint64`
maxes at 18,446,744,073.7 GRAM, and `escrowedTotal` is a sum of *custodied bids*,
so it is bounded by what the account can actually hold — bounded in turn by the
whole TON supply, ~5.1 × 10⁹ TON, more than **3.6× below** the ceiling. The
in-code comment at `:986-996` makes the same argument. Not reportable under
`references/validation.md` step 2; asserted as arithmetic in
`audit/r25-tonsec/R25T_findings.spec.ts` I3 so the reasoning is pinned rather
than remembered.

---

## 2. TSA coverage achieved

### 2.1 Whole-receiver-surface runs (`boc` mode)

Driven c4 for **every** contract (`scripts/tsa-state.ts`: three registrations, the
collection wired and acknowledged, a resolver added, a live lot custodying 500
GRAM, a record written, an item transferred).

| contract | mode | wall | results | user-defined-error | cell-underflow | arithmetic |
|---|---|---|---|---|---|---|
| registrar | D | 32 s | 176 | 98 | 78 | **0** |
| registrar | F | 34 s | 190 | 98 | 92 | **0** |
| collection | D | 20 s | 128 | 84 | 44 | **0** |
| collection | F | 31 s | 135 | 84 | 51 | **0** |
| item | D | 27 s | 71 | 46 | 25 | **0** |
| item | F | 27 s | 72 | 46 | 26 | **0** |
| resolver | D | 16 s | 53 | 35 | 18 | **0** |
| resolver | F | 16 s | 56 | 35 | 21 | **0** |

### 2.2 The auction subsystem — covered for the first time

R23 and R24 both recorded *"`DICTUGET` on `st.auctions` kills the state …
`SettleAuction`, `PlaceBid`'s accepted-bid branch and the escrow ledger returned
**zero executions**"*. **That is no longer true, and R24-7 is why.** Removing
`policyHash` took the dict value under TSA's model, so the read side came back
first — calibration probe `tsa-analysis/r25/p1-read.fc`, one execution, every
value correct:

```
totalNames        = 3
totalEscrowedBids = 500,000,000,000
liveAuctionCount  = 1
hasAuction(🚀)    = -1
auctionEndsAt(🚀) = 1,800,086,760
minNextBid(🚀)    = 525,000,000,000     (= 500 × 1.05, the +5% raise)
```

Every write path followed. **Every zero below is backed by a positive control
that fired** — the checker re-run with its predicate replaced by "did this branch
execute at all", exactly as `references/tsa-analysis.md` §step-6 requires.

| checker | target | c4 | property | result | coverage control |
|---|---|---|---|---|---|
| `a1-placebid-ledger.fc` | `PlaceBid` 0x41, lot pinned | 1 bid lot | ledger ∈ {unchanged, new bid} ∧ out ≤ bid+escrow ∧ solvent ∧ lots unchanged | **0** | `a1c` **FIRED**: escrow 500 → 8,796.09 GRAM, out_total = 500 GRAM exactly, 1 msg, lots 1→1 |
| `a1b-firstbid.fc` | `PlaceBid` first-bid arm | 1 unbid lot | same | **0** | `a1bc` **FIRED**: escrow 0 → 8,796.09 GRAM, 0 msgs, lots 1→1 |
| `a2-settle.fc` | `SettleAuction` 0x42 | 1 bid lot | ¬(lot gone ∧ name not issued ∧ winner unpaid) ∧ ledger ∈ {0, unchanged} ∧ solvent ∧ value-bounded | **0** | `a2c` **FIRED**: escrow 500 → **0**, lots 1→0, `isRegistered` −1, 2 msgs, 0.512 GRAM out |
| `a3-cancel.fc` | `CancelAuction` 0x43, hash **symbolic** | 2 lots (bid + unbid) | escrow never moves ∧ out ≤ msg_value ∧ ≤1 lot leaves ∧ solvent | **0** | `a3f` **FIRED** (handler reached, refusal, lots 2→2) |
| `a3-cancel.fc` | same | 1 unbid lot | same | **0** | `a3g` **FIRED**: R24-6 reclaim taken, lots 1→0, escrow 0→0, 0 msgs, 0 paid out |
| `a5-solvency-anysender.fc` | **all ops, sender NOT randomised** | 1 bid lot | `balance_after ≥ escrow_after + MIN_STORAGE` | **0** | `a5c` **FIRED**: admin `WithdrawFees` paid out 0.00799 GRAM with escrow untouched at 500 GRAM |
| `b1-settle-mint-chain.fc` | **inter-contract** registrar → collection | driven both | collection never pays out more than the mint carried in ∧ registrar solvent | **0** | `b1c` **FIRED**: 3 messages, 0.5 GRAM into the collection, 0.4994 GRAM out to the item |

`a5` is new in kind, not just in target: `tsa-analysis/registrar-solvency.fc`
randomises the sender and therefore *cannot see `WithdrawFees` at all*. With the
auction dict finally readable, "can the **admin** withdraw into bidder escrow"
became answerable for the first time. It cannot.

`b1` is the inter-contract path `references/tsa-analysis.md` §step-4 asks for,
and it has never been analysable before: prior rounds could only enter the mint
chain through `Reveal`, which `SHA256U` blocks. `SettleAuction` is
permissionless and carries no name bytes, so it is a valid entry point for a
random sender (`references/tsa-inter-contract-paths.md`) — 500 GRAM of custodied
escrow converting into an NFT, end to end, clean. Scheme:
`audit/r25-tsa/schemes/settle-mint.json`.

### 2.3 Standard checkers

| checker | registrar | collection | item | resolver |
|---|---|---|---|---|
| `drain-check` | **0** | **0** | **0** | **0** |
| `registrar-solvency` (random sender) | **0** | — | — | — |
| `value-out-exceeds-in` | **2** → I3, traced, intended | — | — | — |
| `admin-write-guard` | **0** | — | — | — |
| `replay-attack` | N/A — no `onExternalMessage` in any of the four contracts | | | |

Every `drain-check` zero is now a statement about a contract that is *actually
holding* 500 GRAM of escrow and whose escrow dict TSA can read — which is exactly
what R23 said its own zero was not.

---

## 3. Manual review (skill steps 2–4)

`references/vulnerabilities.md` worked item by item against the Tolk sources.
This codebase has had 24 rounds and the source is unusually heavily annotated;
per the brief, everything that looked easy was treated as intended until a test
said otherwise. Items where I re-derived the answer rather than taking the
comment's word:

* **Authorization on every handler.** All 40-odd receiver arms classified
  open/restricted. Every restricted arm compares against a c4-stored address
  (`st.admin`, `cfg.nftCollection`, `rec.owner`) — no address is derived from the
  message body and then trusted. `OwnerSynced` (`:4019`) additionally requires
  `cfg.nftCollection != null`, so a null pointer cannot be unified with a
  `addr_none` sender.
* **Signature replay.** `attestationHash` (`:1266-1289`) binds the registrar's own
  address, the policy hash, an 8-bit **purpose** and — since R24-1 — the
  **spender**, all inside a domain ref, plus `sigValidUntil` bounded above by
  `MAX_SIG_WINDOW`. R23's N1 (attestation as a bearer credential) is closed: a
  harvested signature is bound to the address that paid for it. Cross-registrar
  and cross-purpose replay are both structurally excluded.
* **Carry-value / async ordering.** The escrow ledger is the one place this
  matters and it is what §2.2 checks: `escrowedTotal` moves in the same compute
  phase as the dict it summarises, in all four writers, and a throw anywhere
  after a move rolls both back (this is R17-13's design and it is why the
  abandonment path *refuses* rather than under-paying).
* **Send modes.** All 13 registrar sends re-read. `refundAndStop` (`:2670-2684`)
  uses `CARRY_ALL_REMAINING_MESSAGE_VALUE | IGNORE_ERRORS` and every one of its
  46 call sites is immediately followed by `return`, so the checklist's
  "mode 64 makes following operations fail" hazard does not arise. The two escrow
  releases use `PAY_FEES_SEPARATELY` and are both gated on a basechain sender
  (`:5163-5167`, R16V-1), so the contract never covers a masterchain forward fee.
* **Bounced messages.** `onBouncedMessage` (`:5954`) is deliberately a no-op; all
  registrar sends are `NoBounce`, so `bounce-check` is vacuous on the registrar
  and resolver by construction and is a genuine negative only on the collection
  and item — same conclusion as R23, re-confirmed, not re-run.
* **Unbounded growth.** Three populations (`names`, `commitments`, `auctions`),
  each counted, each with an O(1) guard since R24-5/R17-6. The one remaining loop
  reachable from a message is `partnerCutOf`/`payPartner` over `partners`, capped
  at `MAX_PARTNERS = 4`. The under-count in the *lot* term is L2.
* **Division/rounding.** `fee * bps / BPS_DENOM` throughout — multiply first,
  divide last, floors, so the contract never over-pays. `prevHigh + prevHigh *
  MIN_RAISE_BPS / BPS_DENOM` likewise.
* **Exit codes.** All project codes are ≥ 401, clear of TVM's reserved 0–127.
  469 is now unreachable (I2).
* **External messages / randomness / `set_code`.** None of the four contracts has
  `onExternalMessage`, calls `random()`, or contains `set_code`. Nothing to check.

---

## 4. What TSA could **not** reach, and why

Stated precisely, because it bounds everything in §2.

1. **Only one entry of `auctions` is reachable per run when the key comes from
   the message body.** This is the residual form of R23's blind spot and it was
   measured, not assumed. On a two-lot c4 with op `0x43` pinned to lot A, TSA
   produced executions; pinned to lot B it produced **zero results and an empty
   `--covered-instructions-list`** — the contract was never entered — at 120 s,
   at 300 s, and at `--solver-timeout 10`. Both lots read back correctly through
   get-methods with concrete stack keys (`p2`/`p3`/`p4`/`p5` probes, all one
   execution, all correct), so this is TSA's symbolic-key dict lookup
   under-approximating a multi-leaf dict, not a c4 parsing failure.
   **Worked around** by generating a *separate single-lot c4 per lot shape*
   (`scripts/tsa-state-r25.ts`, `scripts/tsa-state-r25-unbid.ts`), which is how
   both the bid arm and the R24-6 unbid-reclaim arm got covered.
   **Residual blind spot: interactions across two or more concurrently live
   lots** — e.g. whether `escrowedTotal` stays exact when bids land on different
   lots in the same block. Only the sandbox suite covers that
   (`audit/round18/registrar/A_escrow_counters.spec.ts` walks it differentially).

2. **`SHA256U` is unimplemented in v0.5.3.**
   `TvmAppCryptoSha256uInst … dropping the state` appears in every registrar run.
   `assertCanonicalName` sits at the top of all four *issuance* handlers and
   `commitmentHash` gates every reveal, so **`Reveal`, `AdminMint`, `AdminImport`
   and `StartAuction` remain symbolically uncovered.** The auction became
   reachable this round precisely because `PlaceBid`/`SettleAuction`/
   `CancelAuction` carry no name bytes and no commitment. The project's
   audit-only stub build (`audit/tsa-fresh/build-stub.mjs`) is still the only way
   past it and is a sound over-approximation, not a proof — it was not re-run
   this round because the R23 stub results were clean and none of R24's six fixes
   touch the stubbed predicates.

3. **`CDATASIZEQ` is unimplemented** — `TvmAppMiscCdatasizeqInst … dropping the
   state` on both the **item** and the **resolver**. That is the record-size
   guard, so the item's and resolver's record-write size checks are partially
   unanalysed.

4. **`DICTUDEL` dropped states in the resolver** (`TvmDictDeleteDictudelInst`),
   so the resolver's record-deletion path is partially unanalysed.

5. **`TsaArtificialHandleMessagesCost` dropped states on the item**, i.e. some
   action-phase cost modelling is abandoned mid-path there.

6. **`now` is symbolic and uncontrollable.** That is what made the 30-day
   `UNBID_RECLAIM_WINDOW` reachable at all, but it also means no run is pinned to
   a specific chain time, so nothing here is a statement about behaviour at a
   *particular* date (the 2106 `uint32` horizon in particular is covered by tests,
   not by TSA).

7. **Mode E (`--analyze-all-methods`) was deliberately not run**, per
   `scripts/tsa-gate.mjs:9-12` and `audit/round21/tsa/TSA_ROUND21.md`: 208 s on
   the registrar for one real finding and 97 artefacts of a fully-symbolic stack
   invoking internal helpers no call site can reach.

8. **`replay-attack` is not applicable** — there is no `onExternalMessage` in any
   of the four contracts, so the standard checker has nothing to bind to. Replay
   on *internal* signature-authorised paths was handled manually (§3) and is
   closed structurally by R24-1's payer binding.

**The honest one-line summary:** the value-holding half of the registrar — bids,
escrow, settlement, reclaim, withdrawal, and the settle→mint chain — is now
symbolically covered and clean. The **issuance** half is still covered only by
the sandbox suite, because TSA cannot compute SHA-256.

---

## 5. Recommendation for Monday

Nothing found in this round blocks the launch. Two things to do first, neither of
which touches a contract:

1. **Commit the re-baselined `audit/round21/tsa/tsa-baseline.json`** together with
   the build it was measured against, and confirm `node scripts/tsa-gate.mjs`
   exits 0 in CI (M1). It currently does.
2. **Order the launch so the singles are listed before the fee withdrawal**, or
   leave `liveLots × 0.5 GRAM` behind when withdrawing, so the sweep bounty stays
   live through the launch window (M2).

L1 and L2 are each a one-line change and each moves a code hash; both are safe to
carry into the first post-launch patch, with L1 covered operationally by funding
listings at ≥ 0.25 GRAM (`deployPlan.ts` already does).

---

## Appendix — artefacts

```
tsa-analysis/r25/*.fc                  24 checker sources (properties, coverage controls, reachability probes)
audit/r25-tsa/run.sh                   the invocation used for every custom-checker run
audit/r25-tsa/checkers/*.boc           compiled checkers
audit/r25-tsa/sarif/*.sarif            every SARIF report quoted above
audit/r25-tsa/logs/*.log               TSA stderr, incl. the "dropping the state" lines of §4
audit/r25-tsa/inputs/*/                --exported-inputs trees
audit/r25-tsa/schemes/settle-mint.json inter-contract scheme for the settle→mint chain
audit/r25-tsa/registrar-real.boc       driven c4: 1 bid lot, 500 GRAM escrow
audit/r25-tsa/registrar-2lot.boc       driven c4: 1 bid lot + 1 unbid lot
audit/r25-tsa/registrar-unbid.boc      driven c4: 1 unbid lot only  (R24-6 reclaim arm)
scripts/tsa-state-r25.ts               generator for the 2-lot c4
scripts/tsa-state-r25-unbid.ts         generator for the unbid-only c4
audit/round21/tsa/sarif/*.ci.sarif     the eight mode D/F runs behind §2.1
audit/r25-tonsec/                      10 validation tests, all green
```
