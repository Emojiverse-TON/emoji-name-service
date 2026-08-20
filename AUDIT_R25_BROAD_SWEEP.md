# R25 — Broad-angle sweep, business operability, and the tonsec pass

**Date:** 2026-08-15 · **Predecessor:** `AUDIT_R24_ELEGANT_FIXES.md`
**Target:** mainnet launch, Monday 2026-08-17.

Six independent lenses were run against a fresh extract of the R24 tree — auction/escrow,
registrar authorization, the NFT layer, economics/business operability, DNS resolution and
real-world integration, and deploy/launch readiness — followed by the official
`tonsec.dev` **ton-smart-contract-audit** skill with TSA v0.5.3.

---

## 1. Verification of the shipping build

| | Result |
|---|---|
| `node build.mjs` · `verify:hashes` | **clean** — all four published hashes reproduce from a fresh Tolk 1.4.2 compile |
| `npm run check:table` | OK — 1,333 codepoints, 722 sequences, sha256 `ee0cd211…` |
| `npm run verify:scan` · `npm run typecheck` | clean |
| `vitest run` (tests/**) | **82 files / 1,484 tests / 0 failed** — exactly R24's recorded figures |
| `npm run test:audit` (audit/**) | **120 files / 712 passed / 13 skipped / 0 failed** (was 107/661; +13 files are this round's) |
| `node scripts/tsa-gate.mjs` | was **STALE** (R22 baseline); **re-measured on shipping bytecode, now exits 0** |

Contract hashes: registrar `684350F263ED6161` · collection `83BF3A15E5CC2C9E` ·
item `4C003EEAD3783C52` · resolver `7BFE19CF5355A12E`.

**No BLOCKER was found in contract logic.** Every blocker below is in tooling, keys or
documentation — which for an immutable deploy is the same risk class.

---

## 2. Blockers for Monday

### R25-B1 · `scripts/deploy-localnet.ts` cannot complete the launch
`scripts/deploy-localnet.ts:192, 216` — the script hand-picks two wiring messages by label
prefix (`SetNftCollection`, `SetResolver`) instead of walking `plan.wiring`. **R24-4 made
collection wiring two messages**; `AnnounceMinter` is never sent. Confirmed: `grep -rn
"announceMinter" scripts/` hits 12 files, not this one.

Result: steps 1–3 land, `nftCollection()` stays null forever, preflight `C-1` fails, ~25 TON
spent, and `C-1`'s own remedy text ("re-run the deploy script") loops forever. The sandbox
rehearsal is green because it drives `plan.wiring` — the CLI is not the thing under test.
**Fix:** loop over `plan.wiring` with idempotence guards. ~10 lines.

### R25-B2 · The signer seed defaults to a value published in this repo, and is written to disk
`scripts/deploy-localnet.ts:70, 88, 242` — `DEFAULT_SIGNER_SEED = '07'.repeat(32)`, used
whenever `SIGNER_SEED` is unset, with **no mainnet guard**. The seed is then written into
`deploy-localnet.json`, which `.gitignore` (`node_modules/`, `build/`, `*.log`) does not
cover.

Blast radius if it ships: anyone can forge attestations on all four issuance doors — buy any
name at any tier, `StartAuction`, `AdminMint`, `AdminImport`. The code is immutable and
signer rotation is 48 h timelocked, so the only remedy is redeploying the registrar.
**Fix:** refuse to run when the seed is the default and the endpoint is not localhost; write
only `signerPublicKey`; add `deploy-*.json` to `.gitignore`.

### R25-B3 · "R24 moved no item address" is false, in four documents
`AUDIT_R24_ELEGANT_FIXES.md:27` states item addresses derive from *(nameHash, collection
**code**)*. The real derivation is `wrappers/EmojiNft.ts:554` —
`contractAddress(itemCode, itemInitStateCell(index, collection **address**))`. R24 moved the
collection code *and* the registrar code (the collection's `minter`, part of its genesis
storage), so the collection address moves for any fixed salt, and every item address with it.

Measured, current build: changing either the registrar or the collection code moves the
collection address and the item address. `docs/LAUNCH_READINESS.md:81` states the correct
rule two boxes below the wrong one; `docs/VANITY_ADDRESS.md` still quotes the **R14** hashes.

**Any salt mined before R24 is dead. Re-mine before step 2 of the deploy — it cannot be done
after the first mint.** ~45 min single-core.

### R25-B4 · The register formula shipped to front ends under-funds by up to 4.2×
`docs/FRONTEND_TOUCHPOINTS.md:63-71` publishes
`register = price + 0.118 + 0.002 × nameBytes`, citing `MINT_VALUE = 0.08`. The contract
charges `0.538 + 0.003 × nameBytes` (`MINT_VALUE_FUNDED` 0.5 since R20-5b/R22-1;
per-byte 0.003 since R23). Measured from the getter, collection wired:

| nameBytes | contract | doc | ratio |
|---|---|---|---|
| 8 | **0.562** | 0.134 | 4.19× |
| 110 | **0.868** | 0.338 | 2.57× |

Every registration built from the printed table gets 406 and a refund — *after* the user has
paid for and completed the commit. `README_BACKEND.md`, `docs/WAITING_PERIOD_PLAN.md` and
`INTEGRATION_READINESS.md` all carry the correct 0.538; only this page is stale, and it is
the page a front-end developer reads. `docs/LAUNCH_READINESS.md:307` ticks this line as fixed.

Additional trap found while verifying: **`registerOpsBudget` returns 0.038 + 0.003×bytes
while the collection is unwired** and 0.538 + 0.003×bytes after. A front end that reads the
getter during the deploy window caches a number 0.5 too low — so "quote the getter" is only
safe post-wiring.

### R25-B5 · The 17 August config gate cannot be evaluated
`docs/WAITING_PERIOD_PLAN.md` §5 makes the launch conditional on a clean TON 2026.08 config
diff across params 8, 18, 21, 25, 43 — and **TON 2026.08 ships on launch day**.
`docs/config-baseline.txt` holds only 8, 21, 25; param **18** (storage prices, the value
`ITEM_FULL_RENT` and `RENT_RESERVE_PER_NAME` are sized against) and param **43** (the
`0x02→0x03` tripwire) were never captured. Worse, `scripts/config-snapshot.mjs` **exits 0
when every fetch fails** — run here, 11/11 `HTTP_403`, exit 0 — so a diff cannot distinguish
"config moved" from "I could not fetch it".

**Fix:** capture the missing params from an unblocked network before Monday, and make the
script exit non-zero on any failed fetch. By the project's own stated rule, if this cannot
be done, the date moves.

### R25-B6 · Six deploy orders, three of which call operations that do not exist
`STATUS.md`, `AUDIT_R24` §6, `README_BACKEND.md`, `docs/LAUNCH_READINESS.md`,
`docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` §P1 and `docs/history/IRREVERSIBILITY_AUDIT.md` each
give a different sequence. Verified: `LockMaxEmojiCount`, `ReserveBatch` and `ReleaseReserved`
have **zero occurrences** in the registrar, yet three of those documents instruct an operator
to send them. `LAUNCH_READINESS.md` also instructs two steps against a resolver that is not
deployed. `docs/MIGRATION_RUNBOOK.md` Phase C′ 11→12 is **unexecutable** under R24-4
(`AnnounceMinter` carries no address argument, so it always addresses the *old* minter).

**One authoritative runbook must exist before the deploy window opens.** A reconciled
sequence is in the launch-readiness review; the two things it adds to every existing doc are
the `AnnounceMinter` message and "mint 🧪🧪 **and write its wallet record**" before the root
re-point.

### R25-B7 · The migration checklist mints 🧪🧪 but never points it anywhere
`docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md:217` calls minting under the new collection "the step
that turns a regression into a no-op". It is not: **no issuance path writes a wallet record**,
so a freshly minted item resolves as "found, no record" and cannot receive funds. Proved end
to end. `🧪🧪.emojiverse.ton` — live today in Telegram Wallet, Tonkeeper web and Tonkeeper
phone — goes dark from the moment the root record flips until a `SetRecord` lands.

With the record write added, the on-chain dark window is **zero**; without it, unbounded.
Rollback (one `change_dns_record` back to `0xba93 || 0:ff4142e8…04f5`) is confirmed to work
in one message, provided step 5's "record the old value verbatim" is actually done.

---

## 3. Contract findings

| ID | Sev | Where | Finding |
|---|---|---|---|
| R25-1 | MED | `registrar:338` | **`CELLS_PER_LOT = 2` under-counts an auction lot by 2–4 cells.** `Auction.content` and `Auction.label` are **ref** fields and are per-lot unique; `names`/`commitments` (2.000 each) are ref-free, so the constant is right for them and wrong here. Measured 3.5–6.0 cells/lot across two independent rigs. R24-5's guard therefore errs *low* — the opposite of its stated "deliberate over-estimate" doctrine — and is blind on the only one of its three populations that carries refs. **Fix: `CELLS_PER_LOT = 6`** (fork + leaf + `URI_MAX_CELLS` 3 + label — bounded by construction). |
| R25-2 | MED | `registrar:2512, 2606, 5879` | **`freeBalanceOf` reserves 0.5/lot but `StartAuction` has no funding floor**, so a runbook-compliant `WithdrawFees(freeBalance())` followed by one listing drives free balance negative (measured −0.153 at 1 lot, −0.715 at 5) and `SweepCommitment` then pays a **0** bounty — R14-2's anti-bloat market silently off, on launch day, from the runbook. Also blocks `WithdrawFees` entirely. **Fix: either assert the reserve on `StartAuction`, or a runbook line — keep `freeBalance() ≥ 0.02 + 0.5 × lots`.** |
| R25-3 | MED | `item:986, 257, 300` | **`applyRecordWrite`'s rent assert no longer buys the ten years its comment claims.** `ITEM_MIN_STORAGE` 0.05 was derived pre-R20-6 (3-cell content) and pre-R20-7 (label cell); at the assert's own floor the freeze horizon is 6.96 y (0 records) to 8.66 y (8 records), all inside a 10 y term. Proved: an admin `Mint` at 0.09 with a 10 y term + 8 maximal records → **9.51 y horizon**. Frozen means `get_nft_data` throws and `dnsresolve` stops while the registrar still shows the name live, with no repair op. **Fix: `ITEM_MIN_STORAGE ≥ 0.116`, `RECORD_RENT_RESERVE 0.036`.** |
| R25-4 | MED | `registrar:526, 2723` | **`AdoptItem` funds a repaired item with `MINT_VALUE` 0.08 → 9.41 y against a 10 y term.** R20-5b's split was reasoned about the *repair's* affordability and never re-checked the *repaired item's* solvency. Proved on the exact R17-1 cohort the op exists for. Nothing signals it — every getter reads healthy. **Fix: send `MINT_VALUE_FUNDED` on the adopt leg, or raise `MINT_VALUE` to 0.10 plus a runbook top-up.** |
| R25-5 | MED | `item:1135` | **A reserved admin seed later re-owned via `AdoptItem` is permanently non-transferable by its rightful owner.** `adopt` deliberately leaves `isReserved` alone; `AskTransfer` throws 403 on a reserved item; only a non-adopt `InitOrReassign` clears the flag. Proved: foundation-seeded hash → publicly registered by Alice → mint doesn't land → `AdoptItem` → owner = Alice, `isReserved` = true, her own sale exits 403, forever. **Fix (one line): clear `isReserved` in the adopt branch when the owner changes** — the flag stays write-once-ON, always-clearable-OFF. |
| R25-6 | LOW | `registrar:4491` | **`ConfirmNftCollection` is the permissionless handler R24-6b's refund sweep missed.** Measured non-bounceable: nothing staged → 481, kept 0.9998 of 1 GRAM; wrong sender → 411, kept 0.9998. The wrappers explicitly document driving this handshake by hand. **Fix: `refundAndStop` on both arms** — nothing is written before them. |
| R25-7 | LOW | `registrar:5057` | **`StartAuction` is the one admin issuance path with no `valueCoins` floor** (`AdminMint:5604` and `AdminImport:5662` both have one). At the pessimistic gas row a 0.10–0.20 listing dies at exit −14 mid-`assertCanonicalName` with the value burned and nothing listed. A scripted 500-lot drop creates zero listings. **Fix: assert `ADMIN_COMPUTE_BUDGET` after the admin check.** |
| R25-8 | LOW | `registrar:344, 5042` | **`STATE_BASE_CELLS = 1024` folds in `referrerRates`, which `SetReferrerRate` grows without limit.** Measured base is 304 cells, so ~360 KOL overrides exhaust the reserve, after which the estimate under-reports by ~2 cells each. Admin-only and reversible, but a few hundred referrer addresses is an ordinary growth plan. |
| R25-9 | HIGH (kit) | `integration/tonapi/emojiNames.ts:130` | **`MAX_LABEL_BYTES = 111`; the chain enforces 110** (R24-3). `wrappers/normalization.ts:119` is correct at 110; the module shipped to integrators is not. Proved with a concrete 111-byte legal name that `parseEmojiName` accepts and `checkName` throws 451 on. Same stale 111 in `integration/emojiZone.ts:41,235,269` and `item:2024`. This is the V7-32 class the normalizer exists to prevent. |
| R25-10 | HIGH (kit) | `integration/emojiZone.ts:297` | **The two shipped zone helpers disagree on VS-16 in 557 of 2,055 canonical clusters.** `emojiNames.ts` folds VS-16 on the way in; `emojiZone.ts:matchEmojiZone` returns the raw typed base. A wallet wired from `emojiZone.ts` hashes the wrong label and — because the collection router resolves *any* label — the user gets an address that is not a wallet rather than "not found". |
| R25-11 | MED | `deployPlan.ts:165` + playbook P1 step 9 | **`LockHandover()` is ordered before metadata is live.** The plan defaults to `https://emojiverse.example/…` (RFC 2606, guaranteed unfetchable) and `SetContent` is immediate only while unlocked — after `LockHandover` it is 48 h timelocked. Launch with the placeholder and every name renders nameless in wallets and GetGems for two days. |
| R25-12 | MED | `preflightCore.ts:161` | **Preflight never reads `pendingNftCollection()`** (the collection's own staged slots *are* checked, so this is an asymmetry). A stale stage passes preflight and, once `totalNames != 0`, is frozen non-null unless `CancelNftCollection` is sent. Registrar `pendingAdmin`/`pendingSigner` are likewise unchecked. |
| R25-13 | MED | repo-wide | **Nothing is monitored.** `stateBudget()`, `freeBalance()` and `traction()` appear in the contract, wrappers, specs and markdown — and in **zero** scripts, dashboards or alarms. `AUDIT_R24` §6 item 4 asks for exactly this. Also missing: a settle bot (`SettleAuction` is permissionless and pays **no bounty**), a sweep bot, an `AdoptItem`/`PushTerm` healer, config-param drift monitoring, and an incident runbook (the migration runbook is a *response* procedure, not an incident page). |
| R25-14 | MED | `scripts/gas-benchmark.ts` | **Benchmarks a registration that never happens.** It passes `uriSuffixCell('x')`, which `checkContentBindsName` refuses with 472, so every measured "registration" is refunded before the mint. Headline "~3,341 gas/byte" is really **6,060** — a 1.81× under-report. `REGISTER_COMPUTE_PER_BYTE = 0.003` is still correctly sized (R23 derived it from the real path), so this is not a launch risk — but the next person to re-derive from it will size low. Related: `scripts/revenue-escrow-audit.ts` cannot run (missing `scripts/localnet-state.json`), so `STATUS.md`'s "28/28 nanoton-exact" is **not reproducible from a clean checkout**. |

### Re-derivations that came back sound

- **`Auction` leaf ≤ 910 bits, 113 spare.** Re-derived independently twice from the actual
  field list plus the 267-bit dict label, and measured at 645/750 bits on real lots. R24-7's
  claim is exact. The *reachable* worst case is 854 bits, because `escrowedTotal: uint64`
  caps a bid well below the varuint16 ceiling. The tightest cell in the system is not the
  auction leaf but the `Storage` root at **984 bits with 4/4 refs**.
- **`ITEM_FULL_RENT = 0.48` still holds — but this bullet quoted the wrong horizon.**
  It read: *"worst case 93 cells / 56,629 bits → 0.049625795 GRAM/yr → 11.687 y freeze horizon
  against a 10 y `MAX_TOTAL_TERM` (+16.9 %), 17.8 cells of growth in hand, 6.6 to the CI pin."*
  The arithmetic is right; the framing is not. **11.687 y is the FREEZE horizon** —
  `(balance + freeze_due_limit 0.1) / rate`. The horizon a 10-year term has to be compared
  against is the **DRY** one, `balance / rate`, and on those same figures that is
  **9.67 y — inside the term, not 16.9 % clear of it.** R30-C1 re-measured the account on the
  current build with `scripts/rent-model.ts`, which until this round reported a bare item as
  its own "WORST CASE" because it never wrote a record:

  | | pessimistic row 0 | live param-18 row |
  |---|---|---|
  | worst-case item state | 98 cells / 56,380 bits | same |
  | rent | 0.050709 GRAM/yr | 0.006366 GRAM/yr |
  | **dry** at 0.48 | **9.47 y** | 75.40 y |
  | **frozen** at 0.48 | 11.44 y | 91.10 y |

  So `ITEM_FULL_RENT` does hold, for the reason the header of `scripts/rent-model.ts` gives and
  not the reason this bullet gave: on a param-18 revert the balance runs dry inside a 10-year
  term, and the NFT survives anyway because a dry account keeps its state, keeps answering
  get-methods, and freezes only once its debt exceeds `freeze_due_limit`. What it cannot do past
  the dry point is pay to process its own messages, so a minimally-funded transfer or
  `ResyncOwner` may fail there. Quote both horizons or neither. (R22-1's 55,637 bits / 11.80 y
  was also 1.0 % optimistic, for the reason originally given — R23's four item guards added
  1,056 bits of code without a re-measure. Refresh the comment at `item:387,435`.)
- **`RENT_RESERVE_PER_NAME = 0.010` holds.** Measured 2.000 cells / 608.8 bits per name over
  60 live registrations → 0.000774176/yr pessimistic → **12.92 years** bought against a 10 y
  max term. At 32,000 names the whole account is 64,303 of 65,536 cells and the 320.15 reserve
  covers 12.9 years.
- **The registrar cannot be driven insolvent by any user-reachable action.** Measured at the
  worst configuration the contract permits — tier-7 name at its effective floor, 33 % KOL +
  30 % across 4 partners, 107 bytes — the registrar's balance change is **+0.385 to +0.590 per
  sale**. Escrow is exact through start/bid/self-outbid/outbid/cancel/settle; `balance ≥
  escrowedTotal` held at every step with `WithdrawFees` drained to the limit after each message.
- **R24-1's payer binding closes N1.** Measured end to end: victim's under-funded reveal
  refunds and publishes the signature; an attacker with a pre-aged commitment replays it and
  gets **402, refunded, name unregistered**; the victim then succeeds. Purpose separation,
  cross-door replay and `MAX_SIG_WINDOW` all verified on all four doors. Gifting still works.
- **R24-5's `liveCommitments` counter does not drift.** 220-step randomised lifecycle with
  the c4 parsed after every step, dict to 133 entries, **zero drift**.
- **R24-4's state machine has no wedge.** Re-stage, stage→cancel→announce, and
  registration-during-staging were all driven; no ordering leaves the registrar permanently
  unable to mint. V7-18b's `totalNames == 0` gate is intact.
- **Outbid refunds stay whole** across 45 consecutive cycles with the float stripped each
  round; all five `PlaceBid` and all three permissionless `CancelAuction` refusal arms refund
  a bounce-stripping wallet.
- **The 0.05 permissionless settle floor is adequate** — 35,311 gas at the worst config the
  contract permits, against 125,000 buyable at the *legacy* row.
- **TEP-62 §1.3 transfer arithmetic: 0 violations at 34 (in_value, forward_amount) points on
  both fee rows**, item balance exactly `ITEM_FULL_RENT` at every one. The R21-2 body walker
  refused 73 malformed bodies with **zero exit 9** and ownership never moved.
- **The TEP-81 walk terminates structurally**, not probabilistically: the label builder is
  bounded at 125 bytes and the item can never store `dns_next_resolver` (422 through both
  opcodes). `.emoji` and `.emj` are co-equal in all four parent shapes.

---

## 4. The tonsec.dev pass (TSA v0.5.3)

Full report: **`AUDIT_R25_TONSEC.md`**. Validation tests: `audit/r25-tonsec/`.

**The R22 ratchet was re-baselined against shipping bytecode — R23's sweep and R24's six
fixes had never been through symbolic analysis.** Every ceiling tightened or held
(registrar 93→92, collection 52→51, item 28→26, resolver 21→21); arithmetic faults **0** in
all 8 runs. `node scripts/tsa-gate.mjs` now exits 0. **Commit `audit/round21/tsa/tsa-baseline.json` with the build.**

**The auction blind spot R23 and R24 both recorded is largely gone, and R24-7 is why** —
deleting `policyHash` took the dict value inside TSA's model. Coverage achieved: modes D+F
on all four contracts (registrar 176/190 results, collection 128/135, item 71/72, resolver
53/56); 24 custom checkers written under `tsa-analysis/r25/`, **all 0 results, every zero
backed by a positive control that fired** — including the `PlaceBid` accepted-bid branch,
`SettleAuction` (escrow 500 → 0), the R24-6 reclaim, admin-vs-escrow solvency, and an
**inter-contract** registrar→collection path on the settle hammer.

No new HIGH or CRITICAL survived validation. Findings that did are R25-1, R25-2 and R25-7
above, reached independently.

**Residual blind spots, stated plainly:**
1. Only one `auctions` entry is reachable per run via a body-supplied key — **interactions
   across two or more concurrently live lots are sandbox-only.**
2. `SHA256U` is unimplemented, so `assertCanonicalName`/`commitmentHash` kill every path:
   `Reveal`, `AdminMint`, `AdminImport` and `StartAuction` remain **uncovered by TSA**. The
   auction became reachable precisely because bid/settle/cancel carry no name bytes.
3. `CDATASIZEQ` and `DICTUDEL` unimplemented — the item/resolver record-size guards and
   resolver record deletion are partially unanalysed.

One line: **the value-holding half of the registrar is now symbolically covered and clean;
issuance is still sandbox-only, because TSA cannot compute SHA-256.**

---

## 5. Keys, and the one nobody has written down

| Key | Can do | Rotation |
|---|---|---|
| **Registrar admin** | mint the namespace from nothing, drain `freeBalance()`, **rotate the signer**, pull every `Lock*` | 48 h, successor must accept |
| **Signer** (single Ed25519) | attest all four issuance doors — tier and normalization both rest on it, since segmentation cannot run in TVM | 48 h, proof-of-possession |
| **Collection admin** | re-point the minter, rewrite metadata retroactively | 48 h once `LockHandover` is pulled |
| **`emojiverse.ton` NFT holder** | **take the entire zone dark in one message, in all three wallets, instantly** | **none — no timelock, no governance, not in the multisig plan** |

Two corrections to `STATUS.md`:

- **F-5 is CLOSED.** The attestation domain cell binds `ATTESTATION_DOMAIN ‖ registrar ‖
  policyHash ‖ purpose ‖ boundSender`. The **registrar was already bound by V7-29**; R24-1
  added the payer. `STATUS.md` "MUST do #3" and `LAUNCH_READINESS.md` "SHOULD do #6" still
  list it as open and still prescribe "a distinct signer key per deployment", which is no
  longer the mitigation. The live unenforced risk is R25-B2, the opposite problem.
- **Admin compromise ⊃ signer compromise**, since the admin can rotate the signer. "The
  signer is the deepest trust assumption" understates it — the admin is, and the signer is
  one of its capabilities.

There is **no emergency pause**, by design. Realistic incident response to a leaked signer
key is: stop the signer service off-chain immediately, then `UpdateSigner` and wait 48 h.
The attacker can forge on all four doors throughout that window.

---

## 6. What must be true for a buyer's name to work on Monday — and who controls it

**You control:** re-mining the salt against the R24 hashes; real reachable HTTPS metadata
URIs; the two-message wiring; minting 🧪🧪 **and writing its wallet record**; recording the
rollback token; the five-hop walk and a hand test in all three wallets before
`LockHandover()`; fixing `MAX_LABEL_BYTES`, the VS-16 fold and the register formula before
the integrator kit goes to any wallet team.

**You do not control, and none can be relied on for Monday:** the tonapi `ZoneAliases` merge
(until it lands, `.emoji` and `.emj` **404 everywhere** and `.emojiverse.ton` is the only
form that works); the tonapi `DomainSuffixes` line (without it names render as `EQC…`); the
tongo ABI merge; explorer indexing latency for a brand-new collection; the
`tonkeeper/ton-assets` merge (`trust: graylist` until then); the MyTonWallet/Gram Wallet PR
(until merged, `🚀🌙.emojiverse.ton` shows *"Invalid receiver address format"* in MyTonWallet
**and Telegram's official Gram Wallet**); Tonkeeper's client-side `< 8` UTF-16 gate; @wallet /
TON Space, a closed client with no changelog — founder-verified working today is not working
Monday; GetGems verification (10k GRAM volume gate).

---

## 7. Recommendation

**The contracts are launch-worthy. The launch apparatus is not, yet.** Nothing in the four
shipping contracts blocks Monday; five of the seven blockers are one-file fixes and two
(the config baseline, the single authoritative runbook) are process.

Minimum before the deploy window opens:

1. Fix `deploy-localnet.ts` (R25-B1) and re-rehearse on localnet end to end.
2. Fix the signer-seed default, output and gitignore (R25-B2).
3. Correct the item-address claim in four docs, then **re-mine the salt** (R25-B3).
4. Fix `docs/FRONTEND_TOUCHPOINTS.md` §2 (R25-B4) and the integrator kit's 111 → 110 and
   VS-16 fold (R25-9, R25-10).
5. Capture params 18 and 43 into `config-baseline.txt` and make `config-snapshot.mjs` fail
   loudly (R25-B5). **If this cannot be done, the project's own stated gate says the date moves.**
6. Write the one authoritative runbook, with `AnnounceMinter` and the 🧪🧪 record write in it
   (R25-B6, R25-B7).

Worth doing in the same pass, all one-liners: `CELLS_PER_LOT = 6` (R25-1), the
`freeBalance()` runbook line (R25-2), `ITEM_MIN_STORAGE` (R25-3), the `AdoptItem` funding
(R25-4), and the `isReserved` clear (R25-5).

Before **opening registration** rather than before deploying: monitoring and a settle bot
(R25-13).

**Verify first thing Monday, before anything else:** that the signer service emits
`boundSender`. It is not in this repo. `AUDIT_R24` §6 notes `FRONTEND_TOUCHPOINTS` §11 was
*already* wrong before R24 — it omitted the `purpose` byte, so a signer built from it was
100 % broken. If it has not been updated for R24-1, **every `Reveal` on mainnet fails 402 and
refunds**: a silent, total launch failure.

---

## 8. Fixed in this round (post-sweep), ahead of the private-network rehearsal

Seven changes. **No contract was touched** — all four hashes still reproduce
(`684350F263ED6161` / `83BF3A15E5CC2C9E` / `4C003EEAD3783C52` / `7BFE19CF5355A12E`),
so nothing here moves an address or invalidates a salt.

| ID | File | Change |
|---|---|---|
| **R25-B1** | `scripts/deploy-localnet.ts` | Wiring is driven from `plan.wiring` instead of two hand-picked `.find()`s, so `AnnounceMinter` is sent. Reads **both** `nftCollection()` and `pendingNftCollection()` before deciding, refuses a foreign staged pointer with the `CancelNftCollection` remedy, and **polls for `ConfirmNftCollection`** rather than assuming a two-hop async promotion has landed. |
| **R25-B2** | `scripts/deploy-localnet.ts`, `.gitignore` | The published default signer seed is **refused against any non-local endpoint**; `SIGNER_SEED` is shape-checked; a real seed is **never written to disk** (the summary keeps it only when it is the public default, so the six consumer scripts still work on localnet); `deploy-*.json` and `localnet-state.json` are ignored. |
| **R25-9** | `integration/tonapi/emojiNames.ts`, `integration/emojiZone.ts`, the tongo ABI patch, `PR_KIT.md` | `MAX_LABEL_BYTES` 111 → **110**, matching the chain. The integrator module no longer accepts a name `checkName` throws 451 on. |
| **R25-L1** | `scripts/localnet-name.ts` | Reveal funding now carries the `numYears` term. `YEARS=2` used to under-fund every tier from Rare up — measured 406, refunded, and the die() blamed the signer key. |
| **R25-L2** | `scripts/localnet-name.ts` | Guards a missing `signerSeed`. This was a regression introduced *by* R25-B2: it was the one consumer of the six without the guard, and it died on an unhandled `TypeError` for a configuration that is correct. |
| **R25-L3** | `scripts/localnet-name.ts` | Polls for the item to become active before writing the wallet record. The flat `sleep(6000)` raced the three-hop mint on a real node; the `SetRecord` then bounced off a non-existent account, the record was lost, and the failure surfaced as a die() listing four causes, none of them the real one. |
| **R25-L5** | `scripts/localnet-name.ts` | `sigValidUntil` uses `SIG_WINDOW_DEFAULT` (1800) instead of sitting exactly on the 3600 ceiling. A node clock one second behind the host produced an unexplainable 425. |

New tooling: **`scripts/localnet-wallet.ts`** — generates or inspects the deployer
wallet and prints the raw / `EQ` / `UQ` forms with which step needs which, because
a faucet send to the `EQ` form of an undeployed wallet bounces and that is the most
common way a rehearsal silently loses its funding.

New runbook: **`docs/LOCALNET_DOCKER_WSL.md`** — the Docker + WSL2 rehearsal, end
to end. Note the Docker stack serves HTTP API v2 on **:8082**, not the :8123 every
script defaults to.

### Two blind spots retired

- **Multi-lot auctions — CLEAN.** The one thing TSA could not reach. ~640 verified
  messages, up to **80 concurrently live lots**, with the registrar's c4 parsed and
  the `auctions` dict walked after *every* message. Zero counter drift, zero
  cross-lot interference, zero solvency violation; a 165-step randomised run
  (seed `0x4d554c54`) matched an independent model at every step; widest observed
  dict node **747 bits** of 1023, consistent with R24-7's 910-bit ceiling.
  Settling one lot never touched another's escrow, `listedAt` or `endsAt`.
  `WithdrawFees` of the entire balance at 20 lots holding 1,590 GRAM returns 449.
  The clean result is not vacuous — a deliberate mislabelling control fires.
- **The R25-2 free-balance coupling is narrower than feared.** At 12 lots with
  `freeBalance = −1.755`, bids, whole outbid refunds, settle and the mint leg all
  still land. Only the sweep bounty goes to zero. It is a coupling, not a break.

### The migration cutover, proved both ways

`audit/round25/N_migration_cutover.spec.ts` runs the corrected P1 sequence and its
negative. The sharp finding, now measured rather than argued: **without the record
write the walk does not fail, it completes.** All five hops succeed, hop A is
*byte-identical* to the healthy case (64 bits, `0xba93`, correct item), and only
hop B differs — 8 bits, null cell. So an operator checking the playbook's printed
expectation sees a PASS on a name that is dark.

**Correction for the authoritative runbook:** step 4 must assert **hop B's `0x9fd3`
tag and address**, not just hop A's 64 bits. Hop A cannot distinguish the two states.

### Three finding-demonstrations were inverted, not quarantined

Fixing the above turned three prior-round tests red — the correct signal, since
each existed to demonstrate a defect. All three now pin the fix instead:
`audit/round25dns/Z_dns_launch.spec.ts` (the 111-byte witness now proves the two
modules AGREE), `audit/round17/refute-high/C5_signer_seed_opsec.spec.ts` (the R17
refutation pass that confirmed the seed finding now asserts the guard, the omitted
write and the gitignore entry), and `audit/round18/tonapi/B_offchain_module.spec.ts`
(the tonapi byte-budget margin is 2 bytes, not 1). `audit/quarantine.json` is
unchanged and did not need to grow.

---

## 9. Where the evidence lives

---

## 10. Contract changes — the "is it worth fixing?" round

Asked after the sweep: which findings deserve a contract change, and would fixing
them cause new bugs. **The cost of touching contracts was near zero** — nothing is
deployed, and R25-B3 already made a salt re-mine mandatory, so a hash change costs
one 10-minute mining run. That inverted the usual pre-launch calculus.

Every change below was implemented, then handed to an independent adversarial
reviewer whose job was to break it. **It broke one, and the round is better for it.**

### Shipped

| ID | Contract | Change |
|---|---|---|
| R25-1 | registrar | `CELLS_PER_LOT` 2 → **6**. Bounded by construction (fork + leaf + `URI_MAX_CELLS` 3 + label), so the estimate now errs HIGH as its own doctrine claims. Public name cap **unchanged at 30,207** with 0 lots; a lot now costs three name-slots. |
| R25-4 | registrar | **`MINT_VALUE` deleted.** `sendMint` sends `MINT_VALUE_FUNDED` on every path, so an `AdoptItem`-repaired item lands at 0.4978 → **30.8 y** freeze horizon (was 0.0778 → 9.17 y, inside a term the registrar sells for 10). Fixed by removing the two-funding-level split rather than adding a third number to keep in sync. `ADOPT_ITEM_MIN_VALUE` 0.1 → **0.52**. |
| R25-5 | item | `isReserved` is cleared in the `AdoptItem` branch when the owner changes. Closes the state where a rightful owner could never transfer their own name (403 forever). |
| R25-6 | registrar | `ConfirmNftCollection`'s 481 and 411 arms `refundAndStop` instead of confiscating ~0.9998 of 1 GRAM. |
| **R25-6b** | registrar | **The fix for the bug R25-6 introduced** — see below. |
| R25-7 | registrar | `assert(in.valueCoins >= ADMIN_COMPUTE_BUDGET)` on `StartAuction`, before the name walk. An under-funded listing is now a 4,987-gas 406 instead of an exit −14 that burns the value and lists nothing. |

### Refused, with reasons

- **R25-3 (`ITEM_MIN_STORAGE` 0.05 → 0.116) — DO NOT FIX.** My own coupling
  argument was wrong (`getOriginalBalance()` already includes `in.valueCoins`),
  but the fix is still refused for a worse reason found while checking it:
  **`ITEM_MIN_STORAGE` is also `AskTransfer`'s RAWRESERVE floor.** Raising it does
  not refuse a sale, it fails the *action phase*. Measured: a **normal** item —
  front door, funded 0.48, 8 maximal records — crosses 0.116 after **7.57 years**,
  inside its own paid term, and from there a sale carrying 0.05 *or* 0.1 dies at
  **action code 37, compute exit 0, aborted, ownership unchanged** — which a
  marketplace reads as success. That is worse than the bug, and it lands on the
  mainstream path instead of a repair cohort. Correct numbers recorded at the
  constant; a false claim in the R20-5 clamp comment ("the reserve can never ask
  for money the item does not have" — it can) deleted.
- **R25-2 (`AUCTION_OPS_RESERVE` on `StartAuction`) — not this round.** R25-7 fixed
  the burn; it did not fund the reserve. A lot funded at exactly the new floor still
  drives `freeBalance()` negative, which switches the R14-2 sweep bounty off. That
  is now *pinned as still-open* in `audit/round16/verify-sev/V4_reserve_unfunded.spec.ts`.
  The zero-code half stands: **keep `freeBalance() ≥ 0.02 + 0.5 × lots`.**
- **R25-8 (`referrerRates` unbounded) — comment only.** Measured: base is 304 cells
  (the comment said 281), ~1.99 cells per override, 361 fit the reserve, and the
  under-report must eat the entire 4,096-cell gap before it can matter — **2,417
  overrides**. A counter would add three more drift sites to defend a number an
  admin must type 2,417 times on a path that undoes itself. Disproportionate.

### The fix that caused a new bug, and how it was caught

**R25-6 was net-negative as first written.** Converting those asserts to refunds
started an R17-36 `RejectedRefund` ping-pong with the collection, because the
collection reaches those arms *as a contract* and has its own unknown-op refund arm.
Measured `stage → cancel → announce`: **389 transactions at 0.20 GRAM**, terminating
at exit −14 with the operator's value burned — where the old `throw` did not.

The existing peer-loop guard could not cover it: it is written in terms of **who**
the sender is (`cfg.nftCollection` / `aux.pendingNftCollection`), and on the 481 path
*both pointers are null by definition*.

The adversarial reviewer then found **two things the implementer's costing got
wrong**, and both mattered:

1. **The 411 arm loops too — 388 transactions.** Only 481 had been measured. This
   killed the "just widen the address predicate" alternative, because the 411 arm
   only fires *after* the address match has already failed. The address-shaped guard
   is structurally incapable of covering this handler.
2. **"The old `throw` returned it in one hop" was false.** The collection's relay is
   `value: 0` + mode 64, so a throw bounces the value into the **collection** — which
   has **no withdrawal op of any kind**. Under a revert, the operator's money is
   stranded permanently.

**R25-6b** makes the guard message-shaped: an incoming `RejectedRefund` (`0x7e3a11c5`)
is itself a peer loop, whoever sends it — answering a refusal with a refusal is the
ping-pong by definition, and that predicate still holds when both pointers are null.

| | R25-6 alone | with R25-6b |
|---|---|---|
| 481 arm @0.20 | 389 tx, value burned | **5 tx**, registrar +0.198508 |
| 411 arm @0.20 | 388 tx, value burned | **5 tx**, registrar +0.198501 |
| hand-driven from a wallet | 3 tx, refunded | unchanged |

It also closes a **pre-existing** registrar↔resolver ping-pong that no prior round
noticed: `emoji_resolver_v2`'s `else` arm has no peer guard at all. Priced cost: a
stranger who sends a bare `RejectedRefund` is no longer refunded — one opcode out of
2³², emit-only in all four contracts, produced by no wallet or front end.

**Residual, stated plainly:** on the collection-relayed path the operator's value
ends in the registrar's balance rather than back in their wallet. Recoverable via
`WithdrawFees` — a treasury credit, not a refund.

### Two further defects the review turned up

- **MEDIUM (tooling).** `tests/_opcodes.ts`'s RT-9 sender-gate parser matched
  `in.senderAddress ==`, but the R8-12 doctrine prescribes the *opposite*
  comparison (`!=` … `refundAndStop`). So **every conversion the doctrine requires
  made the gate invisible**, and `MakePermanent` — a ~1,000 GRAM op — has been
  mis-listed as ungated since **R10-1**. The failure direction is the dangerous
  one: an arm that lost its sender check entirely looked identical to one that
  merely had it rewritten. Fixed; no authorization changed.
- **LOW (operator trap).** `R25-7`'s stated margin was measured on the wrong name.
  Gas is byte-driven, and the byte-heaviest legal label is **109 B in 4 units**, not
  the 100 B / 7-unit one: **661,291 gas, a 1.13× margin, not 1.23×.** Still
  sufficient (the unreachable 110th byte is ~667,100 against 750,000) but the
  comment now carries the measured table. Same class as the errors R14B1-15 and R23
  both had to correct on `REGISTER_COMPUTE_PER_BYTE`.
- Three places still printed `AdoptItem ≈ 0.1 GRAM` as a remedy. **Under-funding it
  now returns compute exit 0 with a 406 in the `RejectedRefund` body** — a healer
  script that checks the exit code reports success on a repair that did not happen.
  All three corrected; worth a runbook line.

### Verification of the new build

| | Result |
|---|---|
| `ci:static` | clean — table, build, `verify:hashes`, `verify:scan`, typecheck |
| `vitest run` (tests/**) | **82 files / 1,484 tests / 0 failed** |
| `npm run test:audit` (audit/**) | **139 files / 807 passed / 13 skipped / 0 failed** |
| TSA gate (re-baselined) | **clean** — ceilings 92 / 51 / 26 / 21, **identical to the pre-fix build**, arithmetic 0 in all 8 runs |

Ceilings unchanged across a six-fix round means the changes widened **no symbolic
surface**. `audit/quarantine.json` did not grow; six finding-demonstrations were
**inverted to pin their fixes** rather than quarantined.

### New hashes — the salt must be re-mined against these

| Contract | Hash | Moved |
|---|---|---|
| `emoji_registrar_v4` | **`EB32B1E63089E2BA`** | yes (was `684350F263ED6161`) |
| `emoji_nft_collection` | `83BF3A15E5CC2C9E` | no |
| `emoji_nft_item` | **`6BDFC95F0726B9FB`** | yes (was `4C003EEAD3783C52`) |
| `emoji_resolver_v2` | `7BFE19CF5355A12E` | no |

**The item moved, so every item address moves, and the registrar moved, so the
collection address moves for any given salt.** R25-B3's re-mine requirement is now
unconditional and doubly so.
