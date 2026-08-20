# TSA round 21 — symbolic execution over the current bytecode

**2026-08-12 · TSA v0.5.3 · driven c4 from `scripts/tsa-state.ts` · JDK 21.0.10**

> **ALL THREE FINDINGS ARE FIXED.** This document is the finding record and its
> numbers describe the bytecode it was written against — registrar
> `DF6B8A11047069C7`, collection `FAFF3635BB85F94E`, item `9E9F0B3791770749`.
> The fixes moved those three to `585BCE1297C6EE77` / `CD70CD6FEB990C8F` /
> `F334498CD0B916BF`; the resolver is untouched and is still `80F5745235B51CAD`.
>
> | | fix | after |
> |---|---|---|
> | **R21-1** | `revealRefsAreWellFormed` walks the `parties` ref — and the `signature` ref, which has the same defect and was found by auditing the arm's other three refs — before the eager load | refund **478** `ERR_BAD_BODY_REF`, 0 GRAM kept (was exit 9, 29.999750 of 30 on `parties`, 29.999428 on `signature`) |
> | **R21-2** | R18's predicate on `PushTerm` / `AdoptItem`; `askTransferBodyIsWellFormed` on the item's TEP-62 transfer | refund **468** `ERR_BAD_BODY`, 0 kept (was exit 9, 0.0998–0.2498 kept) |
> | **R21-3** | `assert (index >= 0)` on `get_nft_address_by_index` | exit **479** `ERR_BAD_ITEM_INDEX` (was a bare exit 5 at `STU`) |
>
> Proof, with over-fix controls: **`audit/round21/fixes/`** (42 tests).
> The three specs under `tests/` here have had their assertions flipped to the
> post-fix behaviour; the pre-fix measurements are preserved verbatim in their
> header comments, so `npx vitest run --config audit/round21/tsa/vitest.r21.config.ts`
> stays green and the reproduce instructions below still work.
>
> The regression bound proposed in "Should this go in CI?" needs re-baselining
> against the new bytecode before it is wired up: three of the four cell-underflow
> ceilings were measured on the pre-fix build and the guards should have moved
> them down.
>
> **R21-I8 · DONE, AND THE EXPECTATION WAS HALF RIGHT.** Re-measured on the R21
> build (`585BCE1297C6EE77 / CD70CD6FEB990C8F / F334498CD0B916BF /
> 80F5745235B51CAD`), mode D moved **two**, not three: registrar **87 → 79** and
> item **34 → 27**; collection stayed at **45** and resolver at **18**. The
> committed ceiling is `max(D, F)` — mode F (bounced inputs) is strictly wider —
> so the numbers the gate actually holds are **93 / 52 / 28 / 21**. Live values
> and the code hashes they were measured against:
> `audit/round21/tsa/tsa-baseline.json`. Wired as `npm run ci:tsa`
> (`scripts/tsa-gate.mjs`); the ceilings below are kept as the pre-fix record.
>
> **R22-2 · RE-MEASURED AGAIN, AND THE GATE NOW NOTICES ON ITS OWN.** R22 moved the
> registrar (`585BCE1297C6EE77` → `46B217DE3E706844`) and the item
> (`F334498CD0B916BF` → `49C95BD48490DA65`) for three constants — `ITEM_FULL_RENT`,
> `MINT_HOP_GAS`, `RENT_RESERVE_PER_NAME`. The ratchet was re-measured against that
> build and is **unchanged: 93 / 52 / 28 / 21** (mode D 79 / 45 / 27 / 18, mode F
> 93 / 52 / 28 / 21), arithmetic 0 on receivers in both modes — a constant-only
> change moves no parse path, which is the expected result and is now the recorded
> one rather than the assumed one.
>
> The point of R22-2 is the second half: `tsa-baseline.json` recorded the code hash
> each ceiling was measured against and **nothing compared it to the build being
> gated**, so a ceiling measured on one build would have kept passing another
> silently — the same defect class as the stale `ITEM_FULL_RENT` that opened R22.
> `scripts/tsa-gate.mjs` now refuses to pass a ratchet whose recorded hash differs
> from the compiled artifact, and prints the drift in its SKIP message when the jar
> is absent.

## First, a correction to the brief

This round was commissioned as "a genuine new analysis capability — no symbolic execution
has ever been run on these contracts". **That is not the case.** TSA has been run against
this codebase repeatedly and the repo carries the evidence:

- `docs/TSA_ROUND8.md` — a full round, 2026-07-30, same tool, same version, driven c4.
- `docs/V7_FINDINGS.md` §"Round 4 — external validation with TSA", and §V7-26b.
- `scripts/tsa-state.ts`, `scripts/tsa-round8.sh`, `scripts/tsa-audit.sh`, `scripts/tsa-drain.sh`.
- **V7-26 was found by TSA** and is cited in four contract headers.
- `tests/V7Contracts.spec.ts:676` and `tests/DnsResolveFuzz.spec.ts` are TSA-derived.

Two methodological points I derived independently before finding the prior work, and which
the prior work already states, are worth recording as corroboration rather than discovery:

1. **A run without `-d` is a smoke test, not an audit.** Unconstrained c4 makes every
   `Storage.load()` a reachable exit 9. Measured here: the resolver reports **230 results
   with symbolic c4 and 36 with real c4** — an 84% noise rate from that one flag.
2. **TSA v0.5.3 does not implement `SHA256U`.** States reaching it are dropped
   (`kotlin.NotImplementedError: TvmAppCryptoSha256uInst`), so every path behind
   `assertCanonicalName`'s `s.bitsHash() == nameHash` is cut short. The issuance path is
   under-covered by this tool.

So the contribution of round 21 is **not** "we ran TSA". It is: three of the four contracts
have moved since round 8, so every round-8 number except the resolver's was stale; this
re-runs the same method on the current bytecode, adds two modes round 8 did not run, and
triages what came back.

| contract | round-8 hash | round-21 hash | moved |
|---|---|---|---|
| `emoji_registrar_v4` | `02D581789F2B2251` | `DF6B8A11047069C7` | yes |
| `emoji_nft_collection` | `94C259AAB7939635` | `FAFF3635BB85F94E` | yes |
| `emoji_nft_item` | `CE3DE1F68A52A34A` | `9E9F0B3791770749` | yes |
| `emoji_resolver_v2` | `80F5745235B51CAD` | `80F5745235B51CAD` | **no** |

**The unchanged resolver is the control.** It reproduces round 8 exactly —
`46 results {cell-underflow: 18, user-defined-error: 28}` — which is what licenses reading
the deltas on the other three as real change rather than harness drift.

## Reproduce

```bash
# 1. TSA v0.5.3 (sha256 f8f564b036b32df42b0aba1e2b5d56c0c9ffaa30841fa9fe0dad0480f76588f6)
curl -sSL -o /tmp/tsa/tsa-cli.jar \
  https://github.com/espritoxyz/tsa/releases/download/v0.5.3/tsa-cli.jar

# 2. driven c4 from the CURRENT build
npx tsx scripts/tsa-state.ts /tmp/tsa/state21

# 3. binary BoCs (build.mjs emits base64; TSA wants raw)
for f in build/*.boc.b64; do base64 -d "$f" > audit/round21/tsa/boc/$(basename "$f" .boc.b64).boc; done

# 4. the matrix
bash audit/round21/tsa/run-driven.sh D E F

# 5. triage
gunzip -k sarif/*.gz   # SARIF is stored gzipped
python3 audit/round21/tsa/triage.py            # dedupe raw paths -> unique defect sites
python3 audit/round21/tsa/witness.py  <sarif>  # group findings by the message opcode they hit
python3 audit/round21/tsa/methods.py  <sarif>  # map TVM method ids back to get-method names

# 6. empirical verification of everything reported below
npx vitest run --config audit/round21/tsa/vitest.r21.config.ts
```

`--data` takes **hex**, not base64 (the error is a bare `NumberFormatException`).
Docker was unavailable in this environment (CLI present, no daemon), so the release JAR
was used on the system JDK 21; TSA is built for JRE 17 and runs clean on 21.

## What ran

Modes. **D** = receivers, driven c4 (round 8's method, directly comparable).
**E** = `--analyze-all-methods` (get-methods) — new. **F** = `--analyze-bounced-messages` — new.

| contract | mode | wall | results | cell-uf | user-err | int-ovf | int-oor | cell-ovf |
|---|---|---|---|---|---|---|---|---|
| registrar | D | 13s | 182 | 87 | 95 | 0 | 0 | 0 |
| registrar | E | 208s | 909 | 245 | 567 | 8 | 49 | 40 |
| registrar | F | 13s | 198 | 103 | 95 | 0 | 0 | 0 |
| collection | D | 8s | 128 | 45 | 83 | 0 | 0 | 0 |
| collection | E | 11s | 129 | 45 | 83 | 0 | 1 | 0 |
| collection | F | 12s | 135 | 52 | 83 | 0 | 0 | 0 |
| item | D | 11s | 72 | 34 | 38 | 0 | 0 | 0 |
| item | E | 15s | 81 | 34 | 42 | 5 | 0 | 0 |
| item | F | 13s | 77 | 39 | 38 | 0 | 0 | 0 |
| resolver | D | 6s | 46 | 18 | 28 | 0 | 0 | 0 |
| resolver | E | 7s | 47 | 18 | 28 | 1 | 0 | 0 |
| resolver | F | 7s | 49 | 21 | 28 | 0 | 0 | 0 |
| `dns_parent` | A† | 5s | 10 | 8 | 2 | 0 | 0 | 0 |
| `dns_probe` | A† | 5s | 8 | 6 | 2 | 0 | 0 | 0 |
| `mock_registrar` | A† | 5s | 18 | 14 | 4 | 0 | 0 | 0 |

† the three helpers have no wrapper-built c4, so they ran with unconstrained storage —
smoke tests, listed for completeness, not audited.

Coverage (method 0): registrar 58.6% (transitive 47.0%), collection 63.7%, item 97.1%
(transitive 90.8%), resolver 73.1%. The registrar's number is the one to hold in mind:
**SHA256U truncates the issuance paths**, which is where the money is.

Deltas against round 8, same method:

| contract | r8 | r21 | cell-uf r8→r21 | user-err r8→r21 |
|---|---|---|---|---|
| registrar | 197 | **182** | 102 → **87** | 95 → 95 |
| collection | 72 | **128** | 41 → 45 | 31 → **83** |
| item | 33 | **72** | 21 → 34 | 12 → **38** |
| resolver | 46 | **46** | 18 → 18 | 28 → 28 |

The registrar's −15 cell-underflow is R18's seven body-length guards showing up in the
bytecode. The collection's and item's large user-defined-error growth is R18 and R19/R20
converting silent or structural failures into typed ones — findings moving from the
`cell-underflow` column to the `user-defined-error` column is the shape of an improvement,
not a regression.

## Triage

TSA emits one result per failing *path*, so raw counts overstate. Deduped by
(method, instruction, code-cell, bit-offset): registrar 182→161, collection 128→74,
item 72→40, resolver 46→37 unique sites. Of those:

| # | finding | TSA's claim | verdict | severity |
|---|---|---|---|---|
| **R21-1** | `Reveal`'s R18 guard checks the envelope, not the refs | exit 9 at `LDSTDADDR`/`LDOPTSTDADDR`/`ENDS`, offsets 384/400/416, witness body **exactly 704 bits / 4 refs** | **REAL — confirmed in sandbox** | **MEDIUM** |
| **R21-2** | short body on permissionless arms keeps the value | exit 9 on `AdoptItem`, `PushTerm` (32/96-bit bodies) and item `AskTransfer` | **REAL — confirmed; known class (R17-7), new measurements** | LOW |
| **R21-3** | `get_nft_address_by_index(-1)` throws exit 5 | `integer-out-of-range` at `STU`, method 92067 | **REAL — confirmed** | LOW |
| A1 | 97 arithmetic findings in registrar mode E | exit 4/5/8 in "methods" 5, 8, 12–17 | **ARTEFACT** | — |
| A2 | the bulk of cell-underflow under symbolic c4 | exit 9 inside `Storage.load()` | **ARTEFACT** — resolver 230→36 results once `-d` is supplied (84%) | — |
| A3 | 244 user-defined-error results (mode D, four contracts) | exits 401–477, 65535 | **BY DESIGN** — the contracts' own typed refusals | — |
| A4 | exit 9 on admin-only arms | `StartAuction`, `AdminMint`, `AdminImport`, `UpdateSigner`, `SetRoyalty`, … | **REAL but self-inflicted** by a privileged caller | INFO |

### R21-1 — `Reveal`'s body guard counts the envelope, not the refs — MEDIUM

R18 shipped, on the most expensive handler in the system:

```tolk
if (in.body.remainingBitsCount() != BODY_REVEAL          // 704
    || in.body.remainingRefsCount() != BODY_REVEAL_REFS) // 4
    { refundAndStop(in.senderAddress, 0, ERR_BAD_BODY); return; }
```

That counts the envelope. `msg.parties.load()` (line ~3010) then deserialises ref 0 as
`RevealParties { newOwner: address, referrer: address? }`, and **nothing has checked that
ref**. TSA's four witnesses carried ref-0 lengths of 266 / 533 / 534 / 704 bits behind a
perfectly conformant 704-bit / 4-ref envelope.

Measured (`audit/round21/tsa/tests/R21TsaReveal.spec.ts`, 7/7 green):

```
parties ref =    0 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
parties ref =  266 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
parties ref =  533 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
parties ref =  534 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
parties ref =  704 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM   (over-long: ENDS)
--- controls ---
703-bit envelope         -> exit 0,  0 GRAM kept          (R18's guard works where it looks)
well-formed reveal       -> exit 0                        (the arm is otherwise healthy)
```

This is R17-7's exact harm — "a short body on a known opcode throws exit 9 *before* any
handler code, defeating six rounds of refund-conversion work" — surviving on the one arm
R18 specifically hardened, because the hardening stopped at the envelope. Exit 9 aborts the
compute phase, so `refundAndStop` never runs; on a non-bounceable reveal (a bounce-stripping
wallet, which is the scenario R18 itself measured at "29.9998 of 30 GRAM") the payment stays.

Of the seven guarded paid arms — Commit, Reveal, RenewName, MakePermanent, PlaceBid,
SettleAuction, SweepCommitment — **only `Reveal` carries refs at all**, so this is a
singleton, and the fix is one predicate: validate the `parties` cell before loading it, or
move the load inside the guard's failure path.

### R21-2 — the short-body class on arms a third party can send — LOW

Structural count, measured rather than asserted:

```
emoji_registrar_v4.tolk    7 per-arm `remainingBitsCount() != BODY_*` guards
emoji_nft_item.tolk        0   (only the V7-26 `< 32` opcode-presence guard)
emoji_nft_collection.tolk  0
emoji_resolver_v2.tolk     0
```

R18 guarded the *paid* arms of the *registrar*. Everything else in the system still throws
exit 9 on a truncated body. Most such arms are admin-only or collection-only (A4 above).
The ones that are not, measured (`R21TsaShortBody.spec.ts`, 9/9 green):

```
AdoptItem  32-bit body  bounce=false -> exit 9, kept 0.249803 of 0.25 GRAM
AdoptItem  32-bit body  bounce=true  -> exit 9, kept 0.000000   (value returns)
PushTerm   32-bit body  bounce=false -> exit 9, kept 0.099807 of 0.10 GRAM
item AskTransfer 64/256/512/640-bit  -> exit 9, kept ~0.0998 GRAM each
```

`0x5fcc3d14` is the standard TEP-62 transfer, so the item line is on the op every
marketplace and wallet sends. The loss is bounded by what the sender attached and is only
reachable by sending a malformed body yourself — you cannot inflict it on a third party —
and a bounceable send (what conformant marketplaces use) gets the value back. Hence LOW.
Worth noting rather than fixing: closing it means a guard on every arm of three contracts.

### R21-3 — `get_nft_address_by_index(-1)` throws exit 5 — LOW

```tolk
get fun get_nft_address_by_index(index: uint256): address
```

A TVM stack integer is 257-bit **signed**, and the `uint256` declaration does not
range-check it; `calcItemDeploy` then does `storeUint(index, 256)` and `STU` throws.
Measured (`R21TsaGetMethods.spec.ts`, 4/4 green):

```
index = 0, 1, 2^256-1  -> exit 0     (control)
index = -1, -2         -> exit 5
index = 2^256          -> not representable on the stack; never reaches the contract
```

`-1` is not an arbitrary hostile value: it is what this very collection reports from
`get_collection_data` as "no sequential index" (`.ton`-domains style), so an indexer
echoing that back is a realistic caller. Round 8 checked `dnsresolve` empirically with 800
hostile calls and found it clean; it did not check this method, because round 8 ran
receivers only. This is the single genuine finding mode E produced.

### A1 — the 97 arithmetic findings are a `--analyze-all-methods` artefact

The registrar's mode-E run reported 8 × exit 4, 49 × exit 5, 40 × exit 8. Every one lands
in "method" 5, 8, 12, 13, 14, 15, 16 or 17. Those are not get-methods:

- all **50** declared `get fun`s on the registrar hash to ids in **[65560, 130051]**;
- there is no `@method_id` annotation anywhere in `contracts/`;
- so ids 1–17 are compiler-assigned internal procedure slots.

`--analyze-all-methods` invokes each code-dictionary entry as an entry point with a fully
symbolic stack, so internal helpers get called with arguments their real call sites would
never pass. Confirmed by exclusion: the genuine get-methods that *were* reached
(`referrerRate`, `partnerBpsOf`, `ownerOf`, `emojiUnitsOf`, `checkName`, `dnsresolve`)
produced **zero** arithmetic findings. The one real-get-method arithmetic hit in the whole
matrix is R21-3.

## The arithmetic question, answered

The brief asked TSA to independently confirm or extend R15-1 (`AdminImport.syncNonce`, the
only reachable integer overflow found by hand in twenty rounds, fixed in R18).

**On every message-reachable path TSA covered, across all four production contracts and all
three modes: zero integer overflow (exit 4), zero integer out-of-range (exit 5), zero cell
overflow (exit 8), zero division by zero.** Receivers mode D and bounced mode F are clean
in all 12 cells of the matrix. That independently corroborates the R18 fix and finds no
successor to it — including on the `coins`/varuint16, `uint32` expiry, basis-point and
price-tier arithmetic the brief singled out.

**The caveat that must travel with that sentence:** the registrar's covered fraction is
58.6% of method 0 (47.0% transitive), and the uncovered part is not random — `SHA256U` is
unimplemented in TSA v0.5.3, and `assertCanonicalName` sits near the top of all four
issuance handlers. So this is "no arithmetic fault in the covered 47–59%", and the
issuance path is precisely what is least covered. Its coverage comes from the 1,405-test
sandbox suite instead. The same caveat is recorded in `docs/V7_FINDINGS.md` §V7-26b.

## Blueprint test generation

Not usable here. `test-gen` needs `-p <blueprint project>` plus `func`/`fift` on `$PATH`,
and its output is a `.spec.ts` per *FunC* contract; this project is Tolk with a vitest
suite and no Blueprint layout. The three specs under `audit/round21/tsa/tests/` are
hand-written from TSA's SARIF **witnesses** (the concrete `msgBody` bit strings and ref
shapes), which is the part of test-gen that carried value. 20/20 green.

## Should this go in CI?

**Yes, but as a gate on a small number, not as a finding feed.** Modes D and F cost 6–13s
per contract — ~50s for the whole system, which is cheaper than the existing suite. The
useful assertion is a **regression bound, not zero**:

```
cell-underflow <= 87 / 45 / 34 / 18   (registrar / collection / item / resolver)
arithmetic (exit 4/5/8) == 0          on receivers, all four contracts
```

**As wired (R21-I8), the numbers are not these.** The line above is mode D on the
PRE-FIX build. The gate holds `max(D, F)` on the R21 build — **93 / 52 / 28 / 21** —
because mode F (bounced inputs) reaches further than D on every contract, and a
ceiling that only covers D would fire on the first F-only path anybody looked at.
The `arithmetic == 0` line is unchanged and is asserted on both modes. See
`audit/round21/tsa/tsa-baseline.json` (it records the code hash each ceiling was
measured against, so a stale baseline is visible without a re-run) and
`scripts/tsa-gate.mjs`.

The second line is the one worth having: it is currently true, it is cheap, and it would
catch an arithmetic regression the moment it lands. The first is a ratchet against new
unguarded parse paths.

**Do not put mode E in CI.** 208s on the registrar for one real finding and 97 artefacts is
a bad trade; run it by hand when get-methods change. And record the two caveats next to any
green tick, or the tick will be read as more than it is: `-d` must be driven c4, and
`SHA256U` means issuance is under-covered.

## Artefacts

```
audit/round21/tsa/
  TSA_ROUND21.md          this file
  run-driven.sh           the round-8-comparable matrix (D/E/F)
  run-tsa.sh              unconstrained-c4 baseline runner (kept: it produced the 230-vs-36 number)
  gen-c4.mjs              wrapper-built genesis c4 (superseded by scripts/tsa-state.ts; kept for the resolver A/B)
  triage.py               raw paths -> unique defect sites
  witness.py              group findings by the message opcode their witness carries
  methods.py              TVM method id -> get-method name (crc16), arithmetic breakdown
  vitest.r21.config.ts    scoped config; the root one only includes tests/**
  tests/R21TsaReveal.spec.ts      R21-1, 7 tests
  tests/R21TsaShortBody.spec.ts   R21-2, 9 tests
  tests/R21TsaGetMethods.spec.ts  R21-3, 4 tests
  boc/  c4/  sarif/  logs/        inputs, storage, raw SARIF, run logs + timings + env
```

Nothing under `contracts/`, `wrappers/`, `tests/` or `scripts/` was modified.
