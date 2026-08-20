# audit/ quarantine — files the CI gate does NOT run, and why

> Generated and maintained by hand as part of **R21-I1** (regression-integrity
> round). The machine-readable list is `audit/quarantine.json`; this file is the
> reasoning. `vitest.audit.config.ts` reads the JSON, so there is exactly one
> place to change and one place to read.

## Why a quarantine exists at all

Before R21-I, **no CI step ran a single file under `audit/`** — ~180 spec files and
~1,205 `it()` blocks, every per-finding pin every audit round has written. The
R21 regression-integrity meta-audit then showed that five of the six mutations the
`tests/**` suite failed to catch were caught *here*, i.e. the highest-value pins in
the repository were the ones outside the gate.

Wiring `audit/**` into `npm run ci` immediately turns up a second fact: **the
`audit/` tree is not homogeneous.** It contains two different kinds of file:

1. **Regression pins** — "this fix holds". These must be green forever and belong
   in the gate. Rounds 18, 19, 20 and 21 are entirely of this kind, and they are
   **100% green** (285 tests, 0 failures).
2. **Finding demonstrations** — "here is the bug, measured". A round-16 spec that
   proves `WithdrawFees.to` is decoded and discarded *must* go red the moment
   R17-37 fixes it. Its redness is the fix working. Rounds 8, 16 and 17 contain a
   lot of these.

A gate cannot contain category 2 unmodified. The choice is between excluding those
files **by name, with a reason each** — this file — or excluding whole rounds
silently, which is how `audit/` came to be outside CI in the first place.

## Rules for this list

* An entry needs a **reason** and, where one exists, **the finding ID that made it
  red**. "It fails" is not a reason.
* Entries are per **file**, because vitest excludes files, not tests. A file with
  one stale test and nine live ones is a candidate for splitting, not quarantining
  — say so in the reason if you leave it.
* `npm run ci:quarantine` runs exactly this list. It is expected to be red. Its
  job is to make the excluded set visible and measurable, not to pass.
* `tests/AuditQuarantine.spec.ts` asserts every path here exists and that the list
  has not grown, so silently widening the hole fails the gate.
* **An entry is a claim about a file's CURRENT state. Re-verify before adding one,
  and re-verify before trusting one.** See R21-I10 immediately below.

## R21-I10 — the list was generated from results older than the fixes in the same round

The first version of this quarantine was written at 05:23 from a results file
captured before 04:36, and two files repaired at 04:36 and 04:39 **in the same
round** were therefore excluded from the gate while already green:

| file | quoted reason | actual state when the list was written |
|---|---|---|
| `audit/round16/fixes/R16_2_nonce_gate.spec.ts` | "1 of 7 red: *the admin write lands*" | green — R21-I2 had already re-pointed A4 at R17-8's 402 refusal, and the quoted assertion label no longer existed in the file |
| `audit/round16/offchain/offchainTrust.spec.ts` | "1 of 10 red: expected 1016 to be 504" | green — R21-I2 had already re-pointed it at R20-6's encoding |

The second one matters beyond the arithmetic: `offchainTrust.spec.ts` is the only
runnable home of the **3,441,025 ordered pairs** sweep, and both
`AUDIT_R16_BROAD_SUITE.md` and `AUDIT_R17_WIDE_ANGLE.md` had just been edited to
say that claim "is in `npm run ci` now". It was not. The round that existed to stop
the repository asserting coverage it did not have came within one file of asserting
coverage it did not have.

Both are back in the gate; `maxEntries` went 78 → 76. Direct re-runs on the R21
build `585BCE1297C6EE77 / CD70CD6FEB990C8F / F334498CD0B916BF / 80F5745235B51CAD`
(R22 moved the registrar to `46B217DE3E706844` and the item to `49C95BD48490DA65`
for three constants; the quarantine list is unchanged by it):
`audit/round16/fixes` 4 files / 26 tests green, `audit/round16/offchain` 3 files /
21 tests green.

The standing defence is the nightly `quarantine-census` job (`npm run
ci:quarantine`), which drives every excluded file and reports any that has gone
green. It existed already; nothing had run it yet.

## The list

### `audit/round8-*` — 27 files, ~190 failing tests

Round 8 ran against `registrar 02D581789F2B2251 / collection 94C259AAB7939635 /
item CE3DE1F68A52A34A`. Thirteen rounds of contract evolution later the failures
are systemic and expected, not regressions:

* **425 `ERR_SIG_EXPIRED`** — V7 introduced the attestation validity window
  (`MAX_SIG_WINDOW` 3600s) *after* round 8. Every round-8 issuance builds a
  signature with no window and is refused.
* **404 `ERR_BAD_YEARS` / 427 `ERR_SINGLE_LOCKED`** — the tier and term rules moved
  (singles became auction/AdminMint only).
* **`Cannot read properties of null`** — get-methods that did not exist yet.

Repairing them means re-deriving the V7 attestation plumbing in 27 files to
re-measure properties rounds 9–21 have already re-measured with current semantics.
That is archaeology, not coverage. They stay as archived evidence.

These files also had a **second, invisible defect**: they were moved out of
`tests/` with their relative imports intact, so `../_fixture` and
`../fixtures/mainnetDns` were dead and *all 27 failed to COLLECT*. That is fixed
(`audit/_fixture.ts`, `audit/fixtures/mainnetDns.ts` re-export), so
`npm run ci:quarantine` shows real failures rather than import errors — which is
what makes the reasons above checkable.

### round 16 / round 17 finding demonstrations

Listed individually in `audit/quarantine.json` with the fix that made each red.
The recurring shapes:

| symptom | the fix that caused it |
|---|---|
| `expected 461 to be 0` | the masterchain-resolver / non-basechain guards |
| `expected 467 to be 0` | R17-9 `SetNftCollection` zero/self/workchain guard |
| `expected 472 / 471 to be 0` | R17-14 / R14B1-6 canonicalisation: VS-16 and tag impostors now refused |
| `expected 474 to be 0` | R15-1 `AdminImport.syncNonce` bound (fixed in R18) |
| `expected 476 to be 0` | R17-37 `WithdrawFees.to` cross-check (fixed in R18) |
| `expected 422 to be 0` | zero-address guards |
| `expected +0 to be 1` (skippedActions) | R16-1 → R17-13: the silently-skipped refund is gone |
| `expected 416 to be 0` | R17 commit-timing window bound |
| the reserve "is still AT_MOST" | it is now `EXACT \| BOUNCE_ON_ACTION_FAIL` |

Every one of these is a **fix landing**, and every one is separately pinned by a
round-18/19/20/21 spec that IS in the gate.
