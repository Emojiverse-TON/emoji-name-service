# R21–R22 — the symbolic-execution round, the suite audit, and the CI that gates them

The last audit round before deploy. Three things happened: TSA (symbolic execution) ran against
the bytecode and found a real bug in R18's own fix; the regression-integrity audit finally ran
after being deferred four times and found that CI was gating 30% of the test tree; and wiring the
other 70% in immediately caught a live rent regression.

**`npm run ci` — exit 0.**

```
ci:static      build + typecheck + verify:hashes + verify:scan + check:table   clean
               all 4 published hashes match a fresh compile
npm test       tests/**   79 files / 1,419 passed / 0 failed
npm test:audit audit/**  104 files /   633 passed / 0 failed / 13 skipped
               (skips are describe.runIf gates on optional prototype artifacts)
```

| contract | hash |
|---|---|
| `emoji_registrar_v4.tolk` | `46B217DE3E706844` |
| `emoji_nft_collection.tolk` | `CD70CD6FEB990C8F` |
| `emoji_nft_item.tolk` | `49C95BD48490DA65` |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` |

> **Re-mine the collection vanity salt before the first mainnet mint.** R20 added `label: cell?`
> to `ItemStorage` and `ItemInitState`, so item *addresses* moved, and the item code hash has
> moved twice more since. R21 is code-only; R22 is two constants.

---

## R21 · TSA — symbolic execution against the bytecode

TSA works at TVM bitcode level, so Tolk is irrelevant to it — it eats the compiled BoC. Run:
`tsa-cli.jar v0.5.3` (sha256 `f8f564b0…`), JDK 21, driven c4, four production contracts plus
three helpers. Full report and SARIF: `audit/round21/tsa/`.

**A correction worth recording:** TSA had been run on this codebase before —
`docs/TSA_ROUND8.md`, same tool, same version, and V7-26 was originally a TSA finding cited in
four contract headers. This was a re-run on moved bytecode, not a first run.

**Validity control.** The resolver's hash is unchanged since round 8, and it reproduced round 8
exactly (`46 results {cell-underflow: 18, user-defined-error: 28}`). That is what licenses
reading the other deltas as real rather than as tool drift.

### The finding that mattered

**R21-1 — MEDIUM. `Reveal`'s R18 body guard validated the envelope, not the refs.**

This is R17-7's exact harm surviving on the single arm R18 was written to harden, because the
hardening stopped at the envelope. A 704-bit/4-ref body passes the bits-and-ref-count check, then
throws **exit 9** inside the eager load block, and the registrar **keeps 29.999750 of 30 GRAM**
from a bounce-stripping wallet, non-bounceable. The 703-bit control refunds correctly, which is
what makes it a guard gap rather than a parse bug.

Fixed with a walker rather than a third length constant — 534 bits *is* the well-formed length of
two internal addresses and TSA's 534-bit witness still threw, so the `addr_std$10`/`addr_none$00`
tags have to be checked too.

**And a fourth ref, same defect, that TSA did not report.** Auditing the arm on the principle
that *"the guard stopped at the envelope"* is a claim about **every** ref: `signature` had the
identical harm (0/511/513 bits and a stray ref all kept ~29.9994 GRAM). It sits below four
refunds and above `ERR_BAD_SIGNATURE`, so any reveal clearing commit timing reached it with the
full payment aboard.

```
before   parties=704 bits  exit 9   registrar kept 29.999750 of 30 GRAM
after    parties=704 bits  exit 0   reason 478   kept 0.000000
         parties=534 bits  exit 0   reason 478   kept 0.000000     <- same length, wrong tags
         703-bit envelope  exit 0   reason 468                     <- still 468, not 478
         with referrer (534-bit parties)  exit 0, referrer paid 1.0 GRAM   <- over-fix control
```

R21-2 closed the same class on the three permissionless arms R18 deliberately skipped —
`AdoptItem`, `PushTerm`, and the item's `AskTransfer`, which is the handler a holder's own wallet
talks to. `AskTransfer` has no fixed length, so it needed a field-by-field walker; an exhaustive
prefix sweep (32..659 bits) proves the walker is complete rather than witness-complete.
R21-3 gave `get_nft_address_by_index(-1)` a named refusal — `-1` being exactly what this
collection's own `get_collection_data` reports as `next_item_index`.

### The arithmetic answer

**Zero exit 4, zero exit 5, zero exit 8, zero division-by-zero on every message-reachable path**,
all four contracts, receivers and bounced modes. That independently corroborates R15-1's fix and
finds no successor — including on `coins`/varuint16, uint32 expiry arithmetic and basis points.

**The caveat travels with it:** registrar coverage is 58.6% of method 0, and **TSA v0.5.3 does not
implement `SHA256U`** — states hitting it are dropped, and `assertCanonicalName` sits atop all
four issuance handlers. Issuance is therefore the least-covered surface, which is already
documented as V7-26b. 97 "arithmetic findings" in whole-method mode were triaged as artefacts:
they land in compiler-internal method slots 5–17 invoked with a symbolic stack, while all 50
declared get-methods hash to ≥65560.

---

## R21-I · Is the suite load-bearing?

Deferred since R17. The answer turned out to be: **yes, and the gate was pointed at 30% of it.**

15 core properties, each mutated into a deliberately broken build compiled outside the tree, then
only the tests claiming to pin that property were run.

**9 of 15 caught by `tests/**`. 5 caught only by `audit/**`, which no CI step ran. 1 uncatchable.**

| not caught in CI | pinned only in |
|---|---|
| **`SetNftCollection` admin-only** — all 87 `setNftCollectionBody` sends in `tests/` are from the admin; not one from a stranger | nowhere in CI (V7-18 was "steal any name" severity) |
| R17-13 `assert(spareS >= highBid)` | `audit/round17/econ/D_escrowfuzz` |
| R17-1 adopt first-init (HIGH) · R17-3 nonce-0 (MED-HIGH) | `audit/round18/item/A_adopt_and_nonce` |
| R20 `change_dns_record` alias · R20 transfer floor | `audit/round19|20/` |
| `get_nft_data`'s `addr_none` — reverting to a TVM null was invisible to every `tests/` file, including `R7NftConformance` and the 16 tests named for TEP-62 item conformance | `audit/round19/conformance/T5` |

**And the unrun tree had rotted.** Two pins in `audit/round16/fixes/` were **red on the pristine
build** — R17-13 replaced R16-1's clamp with a throwing assert and the pin still asserted the
clamped behaviour. That is the R16 near-miss recurring a round later and worse: the pins were red,
not green, and nobody had seen them. Three more folders could not even be collected — they
hardcode a `/home/claude/audit/` path from a session that ended weeks ago.

Also found: **5 tests that assert nothing at all** (they await, they `console.log`), one of them
literally named for the `SetNftCollection` operator mistake that M2 proved is unpinned; a
swallowing `catch` that lets a fuzz pool silently empty; 38 loop-only tests with no trip-count
guard; and `tests/R7Invariants.spec.ts` passing all four 45-action fuzz seeds against a registry
where **no name can be registered at all** — saved from total vacuity by a single reachability
guard, which is the pattern every fuzz here needs.

Two of the audit's own initial "green" results were **its own error**, re-driven and corrected —
a mutation campaign that picks its own pins will manufacture findings. And one harness bug
produced a non-run indistinguishable from a missed pin; it was caught and fixed. Both recorded,
because that is the failure mode this exercise exists to catch.

### CI, rebuilt

`npm run ci` now runs `audit/**` (104 files / 646 tests) alongside `tests/**`. The step named
*"Code hashes match the published table"* — which R17 found checks no hash — was renamed, and a
real `verify:hashes` step added that compares a **fresh compile** against the published table
(the old pin loaded `build/*.boc.b64`, an artifact; a corrupted contract left the suite green
without a rebuild). 76 `audit/` files are excluded by name and reason in `audit/QUARANTINE.md`
rather than silently.

---

## R22 · The regression the new gate caught immediately

Wiring `audit/**` in turned one pin red on the first run:
`audit/round18/item/C_reserve_and_rent.spec.ts`. A fully-populated 8-record item on the R21 build
is 91 cells / 50,515 bits, whose pessimistic-row freeze horizon is **9.96 years against a 10-year
`MAX_TOTAL_TERM`**. R20 set `ITEM_FULL_RENT` to 0.36 against the R20 item shape; R21's guards grew
the item and pushed solvency back under the term.

Re-derived from the bounds the contracts actually enforce — 111-byte name, 3-cell suffix, eight
records at the full 4 cells / 4,092 bits, spread sha256 category keys: **93 cells / 55,637 bits,
0.049148444 GRAM/yr, ten-year break-even 0.3915.** `ITEM_FULL_RENT` 0.36 → **0.48**,
`MINT_VALUE_FUNDED` 0.366 → **0.5**. Horizon **11.80 y, +18% over the term**, absorbing ~18.9
cells of future growth.

**The pin now asserts `horizon ≥ term × 1.10` rather than `≥ term`**, so the next round that
grows the item goes red early instead of at the boundary.

`MINT_VALUE_FUNDED` was then measured end to end rather than asserted — the R20 round claimed
"measured, not computed" for this exact number when `MINT_VALUE` had not been raised at all:

| schedule | door | item arrives |
|---|---|---|
| mainnet 21+25 | Reveal, 2-emoji | 0.487112 |
| mainnet 21+25 | Reveal, 111-byte / 3-cell | **0.485713** (worst case, 71.4% of `MINT_HOP_GAS`) |
| mainnet 21+25 | AdminMint | 0.487224 |

All ≥ 0.48, 1.40× margin on the worst case.

**Integrator-visible cost, stated plainly:** `opsBudgetRegister` rises 0.404 → 0.538 with no
resolvers wired, and a freshly minted or bought item holds 0.48 rather than 0.36. It is not a fee
— it is the holder's own rent, in the holder's own item. **Quote it from the `registerOpsBudget`
getter, never from a constant.**

### The last 17 red tests, and why the second cluster mattered

Eight in `BusinessFlows` were funding staleness — a hand-carried `price + 0.5` mirror that R22
outgrew. Fixed by quoting the getter, so they cannot go stale again.

Nine in `R10WireFormat` looked far worse: `ItemInitState == ItemStorage` failing would mean R22's
"no layout change" claim was false. It was not. The spec's comment-stripper ran `/* */` and `//`
as separate passes, and `emoji_nft_item.tolk:270` contains the glob `audit/**` inside a line
comment — those two characters opened a block comment that swallowed **all 13 struct
declarations** 360 lines later. The failure was `undefined`, not a mismatch, which is the
definitive tell. Verified independently with a non-regex state-machine parser: the two structs are
field-for-field identical including R20's `label`.

That investigation added two guards worth having: `R10-0` asserts structs-declared equals
structs-parsed per file, and **`R10-9` compares every literal mirror of a contract constant in
`tests/**` and `audit/**` (29 today) against the `.tolk` declaration.** Nothing had ever compared
the two sides — and `ITEM_FULL_RENT` has now gone stale twice, `REGISTER_COMPUTE_PER_BYTE` once.
All 29 audited: 0 currently stale.

---

## What this round changes about confidence

The contracts were already carefully conformant. What R21–R22 adds is evidence about the
*evidence*: symbolic execution says the arithmetic is clean on every reachable path (with a named
coverage gap), mutation testing says the pins are sharp where they exist, and the gate now runs
all of them. The two most useful findings were both self-directed — TSA found a hole in R18's own
fix, and the new gate caught a rent regression created by R21 four hours earlier.

**Still open, and honestly:**

- **TSA's `SHA256U` gap** leaves `assertCanonicalName` — the top of all four issuance paths —
  under-covered by symbolic execution. The 3.4M-pair corpus work covers it differently, but that
  is evidence, not a pin.
- **TSA modes D+F belong in CI** as a regression bound (`arithmetic == 0` on receivers, plus a
  cell-underflow ratchet), ~50s for the whole system. Not yet wired: R21's guards moved three of
  the four ceilings and it needs a re-baseline first. Mode E should stay out — 208s for one real
  finding and 97 artefacts.
- **A nightly mutation smoke test** — four mutations that must go red — is specified but not
  wired.
- `audit/round17/econ/B_frontrun.spec.ts` still hardcodes a constant mirror. Currently correct,
  now covered by R10-9, and the file is quarantined.
- `registerComputePerByte()` is live API with zero callers — the pattern the docs point
  integrators at is not exercised anywhere.
