# Launch Readiness — Final Status
**August 13, 2026 (R22) · `tests/**` 1,419 tests across 79 suites, all green ·
`audit/**` 646 tests across 104 files, all green (633 run + 13 conditional
`describe.runIf` skips on optional prototype artifacts) · `npm run ci` exit 0 ·
22 audit passes** ·
see `ROUND9_FINDINGS.md`, `AUDIT_R17_WIDE_ANGLE.md`, `audit/QUARANTINE.md`

> **R21-I's one red pin is CLOSED (R22-1).** Wiring `audit/**` into `npm run ci`
> (it had never been executed by any CI step) turned up one live regression on
> the first run: a fully-populated 8-record item on the R21 build was 91 cells /
> 50,515 bits and froze at **9.96 years on the pessimistic param-18 row, inside
> the 10-year `MAX_TOTAL_TERM`**. R22-1 re-derived the worst case from the bounds
> the contracts enforce — a 111-byte name (3-cell percent-encoded suffix), eight
> records at the full 4 cells / 4,092 bits, spread sha256 category keys: **93
> cells / 55,637 bits, 0.049148444 GRAM/yr, ten-year break-even 0.3915** — and
> raised `ITEM_FULL_RENT` 0.36 → **0.48** with `MINT_VALUE_FUNDED` 0.366 →
> **0.5**. Horizon **11.80 y (+1.80 y, +18.0%)**, ~18.9 cells of future item
> growth absorbed. The pin itself was hardened rather than satisfied: it now
> asserts `horizon ≥ MAX_TOTAL_TERM × 1.10` and prints the measured cell/bit
> count, so the round that grows the item goes red with ~11 cells still in hand.
> See `audit/round18/item/C_reserve_and_rent.spec.ts` and
> `audit/round20/item/M1_mint_funding_and_rent.spec.ts` (M2).

> The two red tests are `R9NamespaceFloor` "generated multi-unit names …" and
> `R9SegmenterFuzz` "500 random adversarial strings …". R17-E1 added an on-chain
> refusal for four UTF-8 byte lengths (`470`, the opentonapi HTTP-400 landmine)
> and `wrappers/normalization.ts` was not given the mirror rule, so the off-chain
> oracle the SIGNER imports still blesses names the chain refuses. Fixing it
> moves `policyHash()`, which is a deploy-time commitment — a deliberate
> re-baseline, not a test fix. See README_BACKEND.md § "Known red".

> **Deploying to a private network: `docs/LOCALNET_DRESS_REHEARSAL.md`** (R13;
> supersedes `docs/LOCALNET_STEPS.md`, which is pre-R12). Step 1 below is
> executable — `scripts/deploy-localnet.ts` deploys, wires and runs a 42-check
> preflight; `scripts/preflight-check.ts` re-runs that preflight against a live
> deployment at any time and exits non-zero on any failure. Two of the 42 (`J-1`,
> `M-1`) are `SKIP` until their inputs are supplied, and a `SKIP` is not a pass —
> see step 1 of the deployment sequence.

Honest assessment of what is done, what is outstanding, and what must be decided
before mainnet. Written to be handed to a technical reviewer or acquirer.

## Contract hashes (this build)
| Contract | Code hash |
|---|---|
| `emoji_registrar_v4.tolk` | `429B0BC5A0DABB93` |
| `emoji_nft_item.tolk` | `AA2B986243C3679A` |
| `emoji_nft_collection.tolk` | `5906AEC77F285718` |
| `emoji_resolver_v2.tolk` | `F361D2B140F00C86` |

> ### ⚠ R30-D3 — THIS TABLE HAD GONE STALE FOR THE SECOND TIME (fixed 2026-08-19)
> It published the R24 row (`684350F263ED6161` / `4C003EEAD3783C52` /
> `83BF3A15E5CC2C9E` / `7BFE19CF5355A12E`) while `build/` compiled the R26 row
> above — all four wrong, in the one document an operator follows on launch day
> and the one that tells them which hashes the **vanity salt** must be mined
> against. The R13 correction six rounds earlier records the identical failure and
> its stated remedy was "`scripts/preflight-check.ts` now derives these from
> `build/` … so the table cannot be the authority again"; that closed the runtime
> path and not the document. `npm run verify:hashes` reads **only**
> `README_BACKEND.md`, so nothing was watching this table or
> `INTEGRATION_READINESS.md` (which had the collection row stale and the other
> three correct — a half-updated table, which is worse).
>
> `verify-hashes.mjs` now checks every document that publishes a hash table, and
> `audit/round30/admin/DOC1_launch_doc_drift.spec.ts` pins it in CI.

> ### R24 — TWO OF FOUR MOVED, AND THE ITEM IS NOT ONE OF THEM
> Verified against a fresh compile on 2026-08-15 (`npm run verify:hashes`, Tolk
> 1.4.2, 4/4 match). Registrar `BFA6D6F4191F568C` → `AC1092413F566DA3` (round one,
> R24-1..R24-6) → `684350F263ED6161` (round two: R24-7 deletes the orphaned
> `Auction.policyHash`, which is what keeps the auction dict leaf under 1023 bits
> once a large bid lands; R24-5b moves the cell-headroom guard off `Reveal` — a
> reveal is cell-neutral — and onto `StartAuction`; R24-6b makes the now
> permissionless `CancelAuction` refund on every refusal arm instead of keeping
> the sender's value; R24-4b adds `CancelNftCollection` `0x0000002b` so the staged
> collection pointer has an exit). Collection `6AF661032059E9A7` →
> `83BF3A15E5CC2C9E` for R24-4's `AnnounceMinter`. **The item and the resolver are
> byte-identical to R23, so the vanity-salt re-mine below is NOT re-triggered by
> R24** — no item address moved.
>
> DEPLOY STEP CHANGED: wiring the collection is now two messages from two admins —
> `SetNftCollection` (registrar admin → registrar), then `AnnounceMinter`
> (collection admin → collection), which makes the collection send
> `ConfirmNftCollection` to its own minter. `nftCollection()` reads null until the
> second lands and the registrar mints nothing before it; re-staging while
> unconfirmed is free, and `CancelNftCollection` retracts a stage outright.

> ### ⚠ R23 MOVED ALL FOUR — RE-MINE THE VANITY SALT
> R23's fee-recalibration half changed exactly two constants —
> `REGISTER_COMPUTE_PER_BYTE` (registrar, 0.002 → 0.003 GRAM/byte) and
> `NOTIFY_MAX` (item, 0.39 → 0.05 GRAM). Its SECURITY SWEEP then changed
> behaviour in all four contracts (the `R23-*` tags in `contracts/`, listed per
> contract in README_BACKEND.md), so every hash moved: registrar
> `46B217DE3E706844` → `BFA6D6F4191F568C`, item `49C95BD48490DA65` →
> `4C003EEAD3783C52`, collection `CD70CD6FEB990C8F` → `6AF661032059E9A7` (first
> move since R21) and resolver `80F5745235B51CAD` → `7BFE19CF5355A12E` (first
> move since R7). No storage layout changed. The item code hash is hashed into
> every item ADDRESS regardless of why it moved, so the re-mine below applies
> again — and the collection hash moving moves the collection address for a
> given salt, which moves every item under it.
>
> Both constants were re-derived after R23 found the test harness pricing gas on
> a schedule mainnet stopped charging on **2026-04-29**, when basechain gas and
> forward fees were cut exactly 6x. See `docs/config-baseline.txt` for the
> captured config, `tests/_chainfees.ts` for the single source of truth, and
> `audit/round23/calibration/` for the re-measurement of every funding constant
> on both fee rows. **Do this re-mine after R23, not before** — that is item 6 of
> `docs/WAITING_PERIOD_PLAN.md` §4 and the reason it was sequenced last.
>
> ### R22 MOVED TWO OF THE FOUR
> R22-1 changed `ITEM_FULL_RENT` (item, 0.36 → 0.48) and `MINT_VALUE_FUNDED`
> (registrar, 0.366 → 0.5), moving the registrar `585BCE1297C6EE77` →
> `46B217DE3E706844` and the item `F334498CD0B916BF` → `49C95BD48490DA65`.
> **R23 did not touch either of them:** `ITEM_FULL_RENT` is sized against the
> pessimistic ConfigParam-18 storage row, storage prices were NOT part of the
> 2026-04-29 cut, and the cut is the one thing that could revert.
>
> ### R21 MOVED THREE OF THE FOUR
> Previous values were registrar `DF6B8A11047069C7`, item `9E9F0B3791770749`,
> collection `FAFF3635BB85F94E`. The resolver is byte-identical and has been
> since R7.
>
> **R21 is CODE ONLY — no storage layout changed.** `ItemStorage`,
> `ItemInitState` and the registrar's c4 are exactly what R20 left, so there is
> nothing new to migrate. But the item code hash is hashed into every item
> address regardless of why it moved, so the re-mine below is unchanged.
> The three fixes are TSA round-21 findings: R21-1 (`Reveal`'s body guard
> validated the envelope but not the REFS — 29.999750 of 30 GRAM kept on a
> malformed `parties` cell and 29.999428 on a malformed `signature` cell, the
> second found by auditing the arm's other refs; both now refunded with a new
> **478**), R21-2 (the same class on
> `PushTerm`, `AdoptItem` and the item's TEP-62 `transfer` — 0.0998–0.2498 kept,
> now refunded with **468**), R21-3 (`get_nft_address_by_index(-1)` raised a bare
> exit 5; now **479**).
>
> ### R20 MOVED THE SAME THREE, AND CHANGED THE ITEM'S STORAGE LAYOUT
> Previous values were registrar `741344583456551E`, item `F4A9AE6E69E6BD7E`,
> collection `641A35DF60106A1D`.
>
> R20 changed the ITEM'S STORAGE LAYOUT as well as its code: `ItemStorage`
> gained `label: cell?` so the item can answer `get_domain`, and that field is
> mirrored in `ItemInitState`, which is hashed into every item address. This is
> the third consecutive round in which the item hash has moved, and — as in R18
> — it can only be done before there is deployed state to migrate.
>
> **The item hash moved, so every item address moved.** The collection hash moved
> too, which moves the collection address for a given salt, which moves every
> item under it a second time. Re-mine before the first mainnet mint (deploy
> order step 2; `docs/VANITY_ADDRESS.md`) — it is the only moment this can be
> fixed.
>
> **The registrar's c4 layout changed** (R17-6 added `escrowedTotal: uint64` and
> `liveLots: uint32` before `names`), so an R17-era data cell is not loadable by
> this code. Any hand-built storage cell, migration tool or fixture that writes
> the registrar's root must add those 96 bits.
>
> What moved each one: R17-1 (`AdoptItem` first-inits a never-minted item — the
> round's HIGH), R17-3 (a nonce-0 item is not transferable, `423`), R17-4
> (metadata bound to the name, `472`), R17-5 (`NAMES_SOFT_CAP` with a clean
> refund), R17-6 (the auction counters), R17-7 (body-length guards, `468`),
> R17-8 (the collection admin can no longer write an item's term, `402`),
> R17-9/20/21/28 (address guards, `467` / `461` / `410`), R17-10
> (`MIN_STORAGE` 0.05 → **0.15**, `RENT_RESERVE_PER_NAME` 0.0016 → 0.008 → **0.010** (R22-4), and
> a per-record rent reserve on the item), R17-13, R17-24 (the auction term runs
> from the hammer), R17-29 (VS-16 clauses a+b, `471`), R17-30 (the URI floor on
> the collection's admin `Mint`), R17-34 (unknown-op refunds at the item and the
> collection), R17-35 (`+16` on the mode-1 sends), R17-37 (`WithdrawFees.to` is a
> cross-check, `476`), plus R15-1/8/9 (`474` / `475` / `473`).

> **R16 moved three of the four.** R16-1 clamped `SettleAuction`'s policy-abort
> escrow refund (registrar only); R16-2 threaded the registry's `syncNonce` down
> the `UpdateExpiry` chain (all three). Previous values were registrar
> `BBE1E98F85E9A0D4`, item `BC2C3326515DD0BE`, collection `7CF94061444275C5`.
> **The item hash moved, so every item address moved and the collection vanity
> salt must be re-mined before the first mainnet mint** (deploy order step 2).

> **R13 correction.** The item and collection rows read `4FFE1FD8789C1CC7` and
> `52A961292F7F0C9D` until 2026-08-04 — the PRE-R12 values. Anyone checking their
> build against this table would have concluded they were on the wrong tree while
> being on the right one. `scripts/preflight-check.ts` now derives these from
> `build/` and compares them against the chain, so the table cannot be the
> authority again.

**R15 cleanup (2026-08-05) moved the registrar only**: `6F732039BAD49113` →
`BBE1E98F85E9A0D4`, from dead-code removal and de-duplication inside the
registrar. The collection and item are unchanged, so **item addresses are stable
and the vanity salt does not need re-mining for this change.**

**R14 batch 1 (2026-08-05) moved three of the four**: registrar
`65362CC1A09E964A` → `6F732039BAD49113`, collection `B3E08C1446F9ED34` →
`7CF94061444275C5`, item `B84142402B8A297C` → `BC2C3326515DD0BE`. The resolver is
unchanged. (R14 batch 2, earlier the same day, moved registrar
`B2DEDFE58C63CEB3` → `65362CC1A09E964A`, collection `96B8D5989981D5E2` →
`B3E08C1446F9ED34`, item `AE09D3B8E0FA7796` → `B84142402B8A297C`.) Both the collection AND the item moved, so **the vanity address must
be re-mined against these hashes** and every item address moved again — see
`docs/VANITY_ADDRESS.md`. This is still ahead of the first mainnet mint, which is
the only moment it can be fixed.

1,419 sandbox tests across 79 suites (`tests/**`), all green — **plus 646 tests
across 104 files under `audit/**`, which `npm run ci` now runs too** (R21-I1).
Until round 21 the sentence here read "the per-round evidence suites under `audit/`
… run from their own vitest configs", which was true and was the problem: no CI
step ran any of them, and five of the six deliberate contract breaks the
`tests/**` gate missed were caught only there. **Both trees are now fully green
and `npm run ci` exits 0**: the one red `audit/` pin this section used to record —
the rent-reserve regression in the box at the top of this file — was closed by
R22-1. 633 of the 646 execute; the other 13 are `describe.runIf` blocks in
`audit/round19/conformance/T3b_change_dns_record_prototype.spec.ts` (9) and
`audit/round17/sendmode/D_negctl.spec.ts` (4), gated on optional prototype builds
that are not in the tree. A further 76 `audit/` files are excluded by name and
reason — `audit/QUARANTINE.md`, driven nightly by `npm run ci:quarantine`.

The `tests/**` count moved 1,412 → 1,419 in R22-3/R22-4 without a contract
changing: **+5** for `R10-0`, the corpus guard that makes
`tests/R10WireFormat.spec.ts` fail loudly instead of vacuously if its comment
stripper ever loses a struct declaration again (R22-3 — a `/*` inside a `//` line
comment in `emoji_nft_item.tolk` had silently emptied the item's struct table, and
nine differentials went red without any wrapper or contract having diverged), and
**+2** for `R10-9`, a static census that reads every literal mirror of a contract
value constant in `tests/**` and `audit/**` (29 of them today) and compares it
against the `.tolk` declaration (R22-4). `ITEM_FULL_RENT` has gone stale twice and
`REGISTER_COMPUTE_PER_BYTE` once; nothing had ever compared the two sides.

## What is proven
- **`.emojiverse.ton` resolves on MAINNET in three production wallets, and funds
  arrive.** `🧪🧪.emojiverse.ton` was used to send on **Telegram Wallet (@wallet)**,
  the **Tonkeeper web app** and the **Tonkeeper phone app**. *Founder-verified in
  use, 2026-08-12 — a first-hand report, not a source reading and not a test in
  this repo.* Two scope limits and one caveat, all load-bearing:
  - **`.emojiverse.ton` only.** `.emoji` still 404s on tonapi and still needs the
    `ZoneAliases` patch. Untested in @wallet.
  - **Tonkeeper's `< 8` UTF-16 client gate is untouched.** The verified name is 19
    units; `☀.emoji` at 7 units would still be rejected before any network call.
  - **It resolves through the LEGACY resolver.** `emojiverse.ton` still delegates
    to the pre-R12 `emoji_resolver_v2` at `0:ff4142e8…04f5`, which holds 🧪🧪 in
    its own `names` dict. That contract is not a collection, so the NFT layer does
    not exist yet — see deployment sequence step 1, and treat the re-point as a
    migration of a live surface.
- **`.emoji` resolves in a real wallet, and funds reach the address behind the
  name.** Re-verified end to end on a private network on 2026-07-31 against the
  **R9 build**, which matters because R9-1 fixed the bug that made this
  impossible for every tonweb-derived client. Forked OpenMask, one-line suffix
  patch, root DNS set to the collection; typed `🚀🌙.emoji` into the send field
  and 1 TON arrived at the resolved address, twice. The walk, from toncenter's
  own `runGetMethod`:

  ```
  \0emoji\0🚀🌙\0  -> collection  bits=0x30 (48)  tag 0xba93 next_resolver -> resolver
  \0🚀🌙\0         -> resolver    bits=80         tag 0x9fd3 smc_address   -> wallet
  ```

  Reproduce with `scripts/deploy-localnet.ts`, `scripts/localnet-name.ts` and
  `scripts/verify-send.ts`. **No zone registration, no config-#4 change, no
  validator proposal** — the only client-side change is adding `.emoji` to one
  suffix check.
- **Emoji name resolution** — TEP-81, byte-exact, root-agnostic.
- **The production `.ton` path, end to end** — `tests/MainnetDnsChain.spec.ts`
  loads mainnet's config-#4 root, the `.ton` collection and a real `.ton` domain
  item into the sandbox, delegates that item to our resolver with the single owner
  message a holder would send, and walks an emoji name four hops to a wallet
  address. Three of the four hops are bytecode we do not control. This is the last
  place where "our tests pass" and "the product works" were different claims.
- **NFT ownership lifecycle** — mint at deterministic address, TEP-62 transfer,
  four-contract ownership sync, **wipe-on-transfer** (a sold name never resolves
  to the seller — stricter than ENS), permissionless desync heal.
- **Economic core** — commit–reveal registration, ENS-style rental pricing,
  renewals, 90-day grace, term conveys on sale, bounded admin pricing.
- **Singles by auction** — 36h lots from first bid, +5% raise, 1h soft close,
  permissionless settle, outbid refunds made whole.
- **Referrals** — 5% public, per-address KOL overrides to 33%, auto-paid.
- **Traction** — on-chain net revenue and lifetime counters.
- **Ownership handover** — two-step admin transfer with timelock (project sale).

## Anti-spoofing posture (the TON DNS objection)
| Vector | Status |
|---|---|
| Skin-tone modifiers | **CLOSED twice** — signer rejects; contract rejects the raw bytes |
| VS-16 invisible variant | **CLOSED** — stripped, identical hashes |
| VS-15 / zero-width / BOM | **CLOSED** — rejected |
| Non-emoji characters | **CLOSED on chain in R9-2** — was signer-only until then; `paypal`, `аррӏе`, `abcdefg` all minted and resolved. Exit 462 |
| Byte-vs-hash mismatch | **CLOSED** — on-chain `assertCanonicalName` |
| Signature replay | **CLOSED** — `sigValidUntil` |
| Policy drift | **CLOSED** — `LockNormalizationPolicy`, one-way |
| Imperceptible look-alikes | **CLOSED on chain** — 63 emoji across 23 groups, exit 450 in `assertCanonicalName`. R8-4 re-measured the whole matrix at 16px across four vendors under one uniform rule; the namespace risk ceiling dropped a band |
| Visible look-alikes (😀/😃, flags) | **By design registrable**, front end warns |

## MUST decide before mainnet (blocking)
1. **§5.1 normalization freeze.** The spec is written and implemented, but the
   confusable tables must be final before `LockNormalizationPolicy` — moving an
   emoji between tiers afterwards changes skeletons.
2. **The reserved 33.** Blocked on (1), since hashes depend on canonical form.
   Draft list in `PRICING_AND_RESERVED.md`.
3. **Xaloc's co-sign** on the singles-reservation reversal.
4. **2-emoji renewal price.** First-year is adjustable post-deploy; **renewal is
   an immutable constant** — 3 GRAM ships unless changed now.
5. **Admin → multisig.** `AdminMint`, `StartAuction` and `ReleaseReserved` issue
   namespace inventory from nothing. Single-key admin on mainnet is the largest
   residual risk in the system.

## SHOULD do before mainnet (strongly recommended)
6. **F-5 — bind the registrar address into the attestation.** Telemint does this
   via `subwallet_id`. Without it, a signer key reused across deployments makes
   signatures valid on both. Mitigation until then: **distinct signer key per
   deployment.**
7. **On-chain confusable enforcement.** The `skeletons` map is present in storage
   and unused; wiring is a contained change (add `skeletonHash` to the three
   issuance messages, bind into the attestation, claim on issue). Attempted once
   and reverted — add the field to ONE message first, test, then the rest.
   Interim: the signer can enforce it by checking the 35 blocked emoji.
8. **Paid third-party audit.** Four internal passes get you audit-*ready*, not
   audit-*substituted*. Scope should include the registrar (largest surface), the
   auction accounting, and the normalization boundary.

## Documentation debt — the R17 doc audit (OPEN, tracked)

R17 checked **34 quantitative claims across the doc set and found 27 false or
stale.** That is the most consistent finding of the round, and an integrator
building from these pages writes a broken client. Four were fixed in R18 because
the round touched them; the rest are listed here rather than half-fixed.

**Fixed in R18**
- [x] Contract hash tables (this file, `README_BACKEND.md`) → the R18 hashes,
      with the re-mining warning.
- [x] `docs/FRONTEND_TOUCHPOINTS.md` §2 register/renew/permanent ops budget —
      was `price + 0.15 + 0.04 x (resolverCount() - 1)`; the contract floor is
      `0.118 + 0.002 x nameBytes` at zero resolvers (**0.134** for a two-emoji
      name, **0.340** at 111 bytes) and the per-resolver term is **0.012**.
- [x] `MAX_RESOLVERS` is **3**, not 8 (V7-1b lowered it; the docs kept the old
      cap).
- [x] Test counts (was "745 tests / 52 suites" here and "1,400 / 78" in
      `README_BACKEND.md`; the real figure is 1,405 across 78 suites).
- [x] `MIN_STORAGE` **0.15** (was 0.05) and `RENT_RESERVE_PER_NAME` **0.010** (R22-4; R17-10 set 0.008)
      (was 0.0016), R17-10, wherever the two are quoted.

**Still open — do not trust these pages until each line is closed**
- [ ] `docs/PRICING.md` publishes a **ten-year** horizon that is unreachable:
      `MAX_YEARS = 5`, and `priceRegister(2, 10)` returns **0**.
- [ ] This file names three ops that **do not exist**: `ReserveBatch`,
      `ReleaseReserved`, `LockMaxEmojiCount`. (`ReleaseReserved` is quoted in
      "MUST decide" item 5 above.) Reserved-singles inventory is admin discretion
      via `AdminMint` since the July-23 simplification.
- [ ] **R28 — the line above names the wrong door, and the wrong one is sellable.**
      Measured on the shipping build, all three doors, both fee rows:

      | door | `get_domain` | registry row | transfer by the holder |
      |---|---|---|---|
      | collection admin `Mint` | **`""`** | none | 403 reserved |
      | registrar `AdminImport` (isReserved) | `"💎"` | PERMANENT | 403 reserved |
      | registrar `AdminMint` (numYears 0) | `"💫"` | PERMANENT | **exit 0 — it MOVES** |

      `AdminImport` is the only registrar op carrying `isReserved` (R14-4b).
      `AdminMint` produces a permanent single that **anyone holding it can sell on
      day one** — right for inventory you intend to distribute, wrong for anything
      meant to be held. The collection's admin door nulls `label`, so `get_domain`
      is empty and toncenter's indexer emits no `dns_entries` row for it.

      **Runbook: sellable single → `AdminMint`. Hold-forever → `AdminImport` with
      `isReserved`. Never the collection door.**

      One trap: `isReserved` reads as clearable, but the only release path is the
      collection's admin `Mint` — the same door that nulls `label` and forces
      `syncNonce: 0`. Measured: both hops exit 0, and the released single is left
      with `get_domain ""` and **423 ERR_NOT_IN_SYNC** on transfer, which the
      permissionless `PushTerm` does not repair. Treat `AdminImport isReserved` as
      one-way and choose the door once.
- [ ] This file's published resolution-walk transcript describes a **pre-R12**
      build — records live on the item now, not on the shared resolver.
- [ ] `docs/WALLET_INTEGRATION.md`'s copy-paste regex omits the Unicode TAG
      range, so three subdivision flags (`🏴󠁧󠁢󠁳󠁣󠁴󠁿`, `🏴󠁧󠁢󠁥󠁮󠁧󠁿`, `🏴󠁧󠁢󠁷󠁬󠁳󠁿`) are false-rejected.
- [ ] `docs/INTEGRATION_FLEXIBILITY.md` recommends `AddResolver`, which
      `README_BACKEND.md` forbids and preflight check D-1 FAILs on.
- [ ] `STATUS.md`'s F-5 "must do" was shipped in V7-29 (the attestation binds the
      registrar address) and should be struck. "SHOULD do" item 6 below is the
      same stale claim.
- [ ] `docs/NORMALIZATION_SPEC.md` says VS-16 is **STRIPPED**; V7-25
      canonicalises *to* the VS-16-bearing form, and 557 of 2,055 frozen forms
      contain FE0F.
- [ ] Nothing in `integration/` (`emojiZone.ts`, `PR_KIT.md`,
      `integration/README.md`, `tonDnsClient.ts`) discloses **wipe-on-transfer**
      (R17-33): a seller who lists on an escrow marketplace and then delists finds
      the name resolving nowhere.
- [ ] `docs/ANTI_PHISHING.md` §8's headline `homographMultiplicity` is a
      hardcoded literal, not a measurement (R17-41).
- [ ] `EMOJI_ZONE.PLACEHOLDER` is not a parseable address (R17-42).
- [ ] The new `470 ERR_BAD_DNS_LENGTH` namespace rule is not documented anywhere
      integrators read, and is not mirrored in `wrappers/normalization.ts` (see
      the two red tests noted at the top of this file).

## Known limitations (accepted, documented)
- **GRAM-denominated with no oracle.** If GRAM appreciates sharply, immutable
  renewals rise in real terms with no lever to soften it.
- **Records do not auto-migrate between resolvers.** Adding a second root means
  holders re-set records (mini-app prompt, not contract machinery).
- **Async sync window.** Ownership propagates over several messages; the
  permissionless `ResyncOwner` heals a stuck transfer.
- **WARN-tier look-alikes are advisory.** A user who ignores the badge can still
  be fooled. Accepted trade for keeping the namespace whole.
- **Secondary trading is external.** No marketplace contract (deliberate legal
  posture); TEP-66 royalties are honoured voluntarily by each venue.
- **R20-4 — renewal is not reachable from a wallet, and the item says so.** Every
  wallet's renew button sends `change_dns_record` with `key == 0` and no ref to
  the ITEM; renewal here is a REGISTRAR op priced 0.75-50 GRAM by tier, and the
  item cannot extend its own `expiresAt`. Two alternatives were assessed and
  refused. Accepting it as a top-up costs one line and buys a lie: tonapi's
  `bath/dns.go` detects exactly that body shape and renders a **"Domain Renew"**
  action, so a holder would see the word "renewed" in the one surface they check
  for a term that did not move — and lose the name after grace. Relaying it
  upward needs a new collection opcode and two extra hops, and the value that
  arrives is the wallet's hardcoded 0.02 against a 0.75 GRAM floor, so 100% of
  real renew clicks would travel four hops to be refunded. The item answers
  **477 `ERR_RENEW_AT_REGISTRAR`** instead: one hop, one meaning, mappable by a
  front end to "renewal is a registrar operation". Renewal is web-only, on
  purpose, and legibly so.
- **R20-7 — an `AdoptItem`-repaired orphan has no `get_domain` and no URI.** The
  registry stores `sha256(name)`, not the name, so a PERMISSIONLESS repair has no
  truthful source for either field and must not let its caller supply one. The
  collection's admin `Mint` supplies both afterwards. Unchanged from R17-1's
  accepted residual, now visible in one more getter. (A caller-supplied
  `rawName` verified against `nameHash` would be self-verifying and is recorded
  in the item's adopt branch as the option not taken.)

## Deployment sequence

Steps 2 and 7 are new in round 7 and are **not optional**. Step 2 in particular
is the one that is easy to skip, because everything works without it — the
collection and the resolver ship in bootstrap mode, where authority changes apply
instantly. That mode exists so wiring does not take 48 hours; leaving it on means
the R7-11 timelock never engages and O-1 … O-4 are effectively still open on a
live system.

1. **R12/R13 REPLACEMENT — the text below this step was written pre-R12 and is
   wrong in the one way that takes the whole zone dark. Run the four commands
   below, in order, and require all four.** What they do, and why each part:

   ```
   # 1a  FREEZE the deploy config and mine the collection address.
   #     Writes deploy-config.json: every input, the salt, the expected
   #     registrar/collection addresses and the four build/ code hashes.
   #     Minutes to an hour. Nothing is sent.
   MNEMONIC="…24 words…" SIGNER_SEED=$(openssl rand -hex 32) \
       COLLECTION_URI=https://emojiverse.xyz/collection.json \
       COMMON_URI=https://emojiverse.xyz/item/ \
       ROYALTY_DEST=EQ… FEE_DESTINATION=EQ… \
       SUFFIX=Emoji WORKERS=8 npx tsx scripts/mine-vanity-address.ts

   # 1b  DEPLOY that config, verbatim. Reads deploy-config.json and REFUSES
   #     every address-affecting env var; re-derives all three addresses and
   #     re-hashes build/ before sending anything.
   SIGNER_SEED=<the same 64 hex> MNEMONIC="…24 words…" \
       npx tsx scripts/deploy-localnet.ts

   # 1c  the launch gate
   PARENT_DOMAIN_ITEM=EQ… MAINNET=1 \
       npx tsx scripts/preflight-check.ts     # 0 FAIL *and* 0 SKIPPED

   # 1d  the one thing no preflight row can prove
   npx tsx scripts/verify-metadata.ts 🚀🌙    # exit 0
   ```

   > **R31-F8. THE CONFIG TRAVELS IN A FILE, AND 1a IS NOT OPTIONAL EVEN IF YOU
   > DO NOT WANT A VANITY ADDRESS.** The miner and the deploy script used to read
   > *different* environment — the miner refuses to run without `ROYALTY_DEST`,
   > which the deploy script never read — so following the miner's own printed
   > instruction produced a different collection address. Measured at salt 12345:
   > mined `EQCxQ2ss…dZzLTMkh`, deployed `EQAD6Ksv…tlNUVdui`. Nine more inputs
   > (`feeDestination`, `referralBps`, `adminTimelock`, both commit windows,
   > `permanentPrice`, the five prices) move the collection address through the
   > registrar — it is the collection's `minter`, baked into its genesis cell —
   > and **neither script had an env var for any of them**, so they sat at the
   > `scripts/deployPlan.ts` defaults.
   >
   > Every NFT item address is `hash(itemCode, nameHash, COLLECTION)`, so this
   > cannot be corrected after the first mint. The deploy script now has no plan
   > of its own: it calls `assertDeployConfigMatches` and aborts unless the
   > canonical digest, the round-tripped config, all three addresses **and** the
   > four on-disk code hashes reproduce from `deploy-config.json`. A recompile
   > between 1a and 1b therefore fails loudly instead of silently deploying to a
   > different address. Measured: `audit/round31/deploy/`.
   >
   > **Do not skip 1a on a rehearsal.** `MINE=0` freezes the config at salt 0 in
   > one second, down the identical code path, so the rehearsal exercises the same
   > gate the launch does:
   > `MNEMONIC="…" MINE=0 ALLOW_PLACEHOLDER_CONFIG=yes npx tsx scripts/mine-vanity-address.ts`
   >
   > **`ADMIN` is derived, not typed.** Pass `MNEMONIC` to the miner and let it
   > derive the admin from the deploying wallet. The deploy script refuses a config
   > whose `admin` is not the wallet it is sending from, because all three wiring
   > messages are admin-only *and* `admin` is hashed into both genesis cells.
   > Handing the collection to a multisig is step 7, not a value you mine against
   > (R30/D1-d).

   > **The gate is `0 FAIL` and `0 SKIPPED`, not a ratio.** This step used to say
   > "require `31/31 … 0 FAIL`". There have not been 31 checks since R25-L8 — there
   > are **42** (measured, `audit/round30/admin/P1_preflight_fires.spec.ts` P1-0) —
   > and more to the point a ratio cannot be the gate, because two
   > checks (`J-1`, `M-1`) are `SKIP` unless you supply their inputs, and a `SKIP`
   > is not a pass. Under `MAINNET=1` the CLI exits non-zero on any skip unless you
   > pass `ALLOW_SKIPPED=1` to accept the gap deliberately. `J-1`'s input is
   > `PARENT_DOMAIN_ITEM=<the emojiverse.ton NFT ITEM>`; `M-1` fetches config
   > param 44 from the endpoint by itself.
   >
   > **`verify-metadata.ts` is a separate requirement because preflight cannot do
   > its job.** Preflight `I-3` proves the base URI is not a placeholder; nothing
   > in it proves the host **answers**. Both `collectionUri` and `commonUri`
   > default to `https://emojiverse.example/…` (RFC 2606, reserved so that it can
   > never resolve), and measured on this build a default deploy composes
   > `https://emojiverse.example/item/🧪🧪` on chain while preflight `I-2` — a
   > FAIL-severity check — reports **green**, because `I-2` compares the chain's
   > composed URI against the plan's own base and a placeholder plan agrees with
   > itself. Every NFT minted before somebody notices is a blank tile in Tonkeeper,
   > GetGems and tonviewer. `verify-metadata.ts` reads the URI **out of the chain**
   > and fetches it, plus the image it names, with a marketplace's `Origin` header.
   >
   > That failure is **recoverable and only recoverable early**: `get_nft_content`
   > reads `commonContent` at call time, so one `SetContent` repoints every item
   > ever minted, retroactively — instantly while step 2's `LockHandover` is
   > unpulled, staged behind 48 h after it. Run both commands *before* step 2.

   - Deploy the **registrar** and the **collection**. Do **not** deploy the
     resolver: `emoji_resolver_v2.tolk` is legacy since R12 and the shipping
     config has `resolverCount() == 0`.
   - `minter` is the registrar and is set in the collection's storage **at
     construction** — there is no wiring message for it, and a mismatch means the
     collection was built against a different registrar. Preflight `C-2`.
   - `SetNftCollection` → registrar. Without it a Reveal charges the buyer and
     mints nothing. Preflight `C-1`.
   - **`AddResolver` — NEVER.** R12 moved records into each name's own NFT item.
     Wiring the legacy resolver re-creates the ~16k shared-state ceiling *and*
     creates a split brain: the holder can write a different address there and any
     client still pointed at it reads that one. Preflight `D-1`.
   - `SetResolver` → collection, pointing it **at itself**. `dnsresolve` no longer
     reads the field, but `collection_resolver()` is the getter integrators read
     to find the zone's delegation target, and it ships pointing at `admin`.
     Preflight `D-2`.
   - A `.ton` parent (`emojiverse.ton`) is delegated to the **COLLECTION**.
     Delegating to the resolver returns `resolved_bits = 0` for every name.
     Pinned in `tests/R12ExtensionPaths.spec.ts`.

     > **On mainnet this is a MIGRATION, not a first wiring.** `emojiverse.ton`
     > already delegates — to the pre-R12 `emoji_resolver_v2` at
     > `0:ff4142e8…04f5` — and `🧪🧪.emojiverse.ton` resolves through it today in
     > Telegram Wallet, Tonkeeper web and Tonkeeper mobile (founder-verified).
     > The collection routes `sha256(label)` to an item address whether or not
     > that item exists, so **re-pointing before minting 🧪🧪 under the new
     > collection takes a name that works in three wallets and kills it**, dying
     > one hop later at "get method on non-active contract" — the `durov.t.me`
     > failure in `mainnet-dns-walk-trace.txt` § 3.
     >
     > Pre-flight, rollback token and the nine-step order:
     > `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` § P1. Short version: the collection
     > answers `dnsresolve("<label>\0", cat)` **at its own address** — an
     > item-style parent leaves no leading separator — so the whole delegation
     > can be proven with two read-only get-methods while the live zone keeps
     > running, and the old `dns_next_resolver` value re-points back in one
     > message.

   These apply immediately — handover is unlocked at this point by design.

   > **R30-D4. THE ORDER INSIDE STEP 1 IS LOAD-BEARING AND STEP 2 MUST NOT MOVE
   > ABOVE IT.** `SetResolver`, `SetContent` and `SetRoyalty` all take the
   > `handoverLocked == false` bootstrap branch, so once step 2 lands each of them
   > costs 48 h plus a permissionless `Apply*`. Measured on this build
   > (`audit/round30/admin/D2_deploy_window.spec.ts` D2-5): with `LockHandover`
   > pulled first, `SetResolver(collection)` returns exit 0 and
   > `collection_resolver()` still reads the deployer's own address for two days.
   > `LockHandover` has NO precondition — unlike `LockImports` (R17-26) and
   > `LockNormalizationPolicy` (R14B1-11), nothing stops it being pulled early.

2. **Verify the wiring, then `LockHandover()` on the collection.** One-way, no
   undo, no setter. Confirm with `handover()`: the seventh return value must read
   `true`. From here every authority change on the collection is staged behind 48
   hours and visible in `handover()` the whole time.

   > **R30-D5.** This step used to read "on BOTH the collection and the resolver",
   > which contradicts step 1 ("do **not** deploy the resolver") and
   > `scripts/deployPlan.ts` (`withLegacyResolver` defaults to `false`, so the
   > resolver is not in `plan.deploys` at all). There is nothing at a resolver
   > address to send `LockHandover` to. If you DO deploy the legacy resolver —
   > which preflight `D-1` will then FAIL you for, because `AddResolver` is never
   > correct — lock its handover too.

3. `SetNormalizationPolicy(policyHash())`.

   > **R30-D6. THIS STEP REVOKES EVERY ATTESTATION IN FLIGHT.** The preimage binds
   > the policy hash (V7-29), so a signature issued while the chain still read `0`
   > answers 402 the instant this lands — refunded, but the buyer gets a failure
   > and not a name. Measured in `audit/round30/admin/S1_signer_blast_radius.spec.ts`
   > (S1-3). Do it before any traffic, and restart the signer afterwards so its
   > cached policy is re-read.

4. *(was `ReserveBatch` the 33 — **that op does not exist**.)* Seed the reserved
   inventory through the registrar, per the R28 table above:
   **sellable single → `AdminMint` `numYears 0`; hold-forever → `AdminImport`
   with `isReserved`. Never the collection's admin `Mint`** — it forces
   `syncNonce: 0` (item answers 423 on transfer, forever) and nulls `label`
   (`get_domain` empty, no toncenter `dns_entries` row), and R30/A1-3 measures a
   third consequence: an item minted through that door carries `expiresAt == 0`,
   which is the third disjunct of the item's reassign guard, so the collection
   admin can re-mint it away from its holder **at any point in the future**.
5. `LockNormalizationPolicy()` — **before public registration opens**.
6. Set first-year prices via `SetFirstYearPrice`. *(Optional: the genesis price
   table `deployPlan.ts` writes already matches `docs/PRICING.md`.)*
7. Transfer admin to the multisig — **three separate handshakes**, one per
   contract, each now two-step:
   - registrar: `InitiateAdminTransfer` → 48h → `AcceptAdminTransfer`
   - collection: `ChangeAdmin` → 48h → `AcceptAdmin` *(sent by the multisig)*
   - resolver *(only if you deployed one)*: `ChangeAdmin` → 48h → `AcceptAdmin`

   The successor sends its own acceptance, so a mistyped multisig address fails
   safely instead of stranding the contract. Budget three days, not one.
8. Open registration (2+ emoji). Singles remain locked for drops.

   > **R30-D7. "OPEN REGISTRATION" IS NOT A CHAIN STATE.** `Commit` and `Reveal`
   > are live from the block the registrar is deployed; the only thing standing
   > between step 1 and a paying stranger is the SIGNER refusing to issue an
   > attestation. Measured (`audit/round30/admin/D2_deploy_window.spec.ts` D2-1): a
   > reveal that lands before `SetNftCollection`/`AnnounceMinter` complete returns
   > exit 0, takes 20.16 TON, writes the registry row and mints **no NFT** — and
   > `AdoptItem` repairs it into an item with an empty `get_domain` and the bare
   > collection prefix as its URI. The signer's S9 boot gate is the whole control:
   > do not start the signer service until `nftCollection()` is non-null and the
   > policy is published and locked.
9. *(was `LockMaxEmojiCount()` — **that op does not exist**.)* `MAX_EMOJI_COUNT`
   is an immutable constant; `maxEmojiCount()` reads it. Nothing to decide.

**Post-handover check (R7-12).** After each `AcceptAdmin`, read `handover()` and
confirm both pending slots are empty. `AcceptAdmin` clears the sibling slot
automatically, so this should always pass — it is a two-second confirmation that
no staged change is waiting to fire under the new admin.
