# Emoji Name Service — backend (combined, post R9/R10/R11 audit)

Consolidated backend: the round-9 codebase plus every fix and test suite from the
security sweep (R9) and the operability/wrapper/scale sweep (R10/R11).

## State
- **R23 — THE HARNESS WAS PRICING GAS ON A SCHEDULE MAINNET STOPPED CHARGING IN
  APRIL.** Basechain gas and forward fees were cut **exactly 6x on 2026-04-29**;
  eleven spec files carried a byte-identical `mainnetFees()` patch writing the
  PRE-cut row (400 nanoton/gas, lump 400,000) and calling it mainnet. Every round
  from R16 to R22 reported figures "at mainnet fees" on a schedule six times more
  expensive than the real one. Verified against `getConfigParam` 21/25 and
  recorded as base64 BOCs in `docs/config-baseline.txt`.
  **The direction was safe** — over-funded, never under-funded — and the useful
  half of the finding is that the `@ton/sandbox` zerostate **is** the live mainnet
  row byte for byte, so ~90% of the suite had been measuring real prices all
  along and mislabelling them. Both rows now live in `tests/_chainfees.ts` with
  their provenance, and `R10-10a–e` fails the build if a chain constant is
  re-typed anywhere, if anything but the module patches ConfigParam 21/24/25, or
  if the chain moves away from the recorded baseline.
  **Two constants were re-derived, and they moved in opposite directions.**
  `REGISTER_COMPUTE_PER_BYTE` 0.002 → **0.003** (the marginal cost of a name byte
  had grown to 0.002377 on the pessimistic row — a **0.84x** allowance, under
  water, R13-1 arriving for the third time) and `NOTIFY_MAX` 0.39 → **0.05**
  (sized as "one hundredth under basechain `max_tx_gas_price`", a chain constant
  that fell 6x — and because TEP-62 §1.3 SUBTRACTS it, the cheaper chain made
  that clause six times STRICTER, so transfers above ~0.09 GRAM were routing up
  to 0.373 GRAM of the sender's money into the registrar instead of returning
  it). Nothing else moved: `audit/round23/calibration/` re-measured every funding
  constant on both rows and found them at **1.26x–2.01x** on the pessimistic row,
  which is floor-with-headroom, not slack. The census is
  `docs/WAITING_PERIOD_PLAN.md` §4.1.
- **`npm run ci` now runs `tests/**` AND `audit/**`.** Until round 21 the gate was
  `tests/**` only — ~1,405 tests across 78 suites — and the per-round evidence
  suites under `audit/` (~180 files, ~1,205 `it()` blocks, every per-finding pin
  from rounds 8 to 21) were run by **no CI step at all**. The R21
  regression-integrity meta-audit measured the cost: of the six mutations the
  `tests/**` gate failed to catch, **five were caught by pins under `audit/`**, and
  four of those pins had themselves rotted — red or uncollectable on a clean
  checkout, for three rounds, unobserved. See `audit/QUARANTINE.md` for the
  reasoned list of `audit/` files the gate deliberately excludes (finding
  demonstrations whose redness is the fix working) and `npm run ci:quarantine` to
  drive them. `npm run typecheck`, `npm run verify:hashes`, `npm run verify:scan`
  and `npm run check:table` are clean.
- **R21-I10 (the one red pin the first CI-shaped `audit/**` run found) is CLOSED
  by R22-1, and the pin that found it has been made stricter.** On the R21 build a
  fully-populated 8-record item was 91 cells / 50,515 bits and `ITEM_FULL_RENT`
  (0.36) covered only **9.96 years of the pessimistic param-18 row against a
  10-year `MAX_TOTAL_TERM`** — an item could freeze inside a term somebody paid
  for. Re-deriving the worst case from the bounds the contracts actually enforce
  made it worse, not better: the real maximum was then a **111-byte name** (3-cell
  percent-encoded suffix, not the 2-cell 84-byte name R20 called "worst") — R24-3
  has since lowered `MAX_NAME_BYTES` to **110**, so the current maximum is 110 and
  the sentence is left as R22-1's own figure rather than silently restated — eight
  records at the full **4 cells / 4,092 bits** `ERR_RECORD_TOO_BIG` allows (not
  R20's 3,117), on **spread sha256 category keys** (not sequential ones, which
  share a 245-bit hashmap prefix) — **93 cells / 55,637 bits, 0.049148444 GRAM/yr,
  break-even 0.3915**. `ITEM_FULL_RENT` is now **0.48** (`MINT_VALUE_FUNDED`
  **0.5**): a **freeze** horizon of **11.80 y, +1.80 y / +18.0% over the term**, and
  ~18.9 cells of future item growth absorbed — 1.6× everything R20 and R21 added
  together. **R30-C1: read "freeze" there literally.** That figure is
  `(balance + freeze_due_limit) / rent`; the horizon a paid-for term has to fit
  inside is the **dry** one, `balance / rent`, which on the same R22-1 numbers is
  **9.77 y** and on the current build (98 cells / 56,352 bits, re-measured by
  `audit/round25/R25_rent.spec.ts`) is **9.47 y — inside a 10-year term** on the
  pessimistic row, with freeze at 11.44 y. A dry item is not a lost item: it keeps
  its state and its get-methods and only freezes once its debt passes
  `freeze_due_limit`. But "+18.0% over the term" was the freeze number wearing the
  dry number's label, and the sentence above it — "an item could freeze inside a
  term somebody paid for" — is about freezing, so the two are not interchangeable.
  On the live param-18 row the same item is dry at 75.40 y. The pin no longer
  asserts the term: it asserts **horizon ≥ 11 y**
  (`MAX_TOTAL_TERM × 1.10`) and prints the measured cell/bit count on failure, so
  the next round that grows the item goes red with ~11 cells still in hand instead
  of at the edge. Buyer-facing: `opsBudgetRegister` rises 0.404 → 0.538 — +8.9% of the
  1.5 GRAM tier-6/7 price; the prepaid rent is 32% of it, and 128% of the
  immutable 0.375 floor price. (R23 left that base untouched and raised only the
  per-byte term on top of it, 0.002 → 0.003 GRAM/byte.) It is not a fee — it is the holder's own rent in
  the holder's own item.
  The two deliberately-red tests are green again: R18 reverted the on-chain
  DNS-length rule that caused them (see below), so the normalizer and the chain
  agree once more.
- Contract hashes (`node build.mjs`, verified 2026-08-19, **R31 round**): registrar
  **`429B0BC5A0DABB93`**, resolver **`F361D2B140F00C86`**, collection
  **`5906AEC77F285718`**, item **`AA2B986243C3679A`**.
  **ALL FOUR MOVED AGAIN IN R31** (they also all moved in R26). Every item address
  derives from the collection address, and the collection address derives from the
  collection code plus its genesis storage (which carries the registrar address).
  So **every address in the system moves and the vanity salt must be re-mined
  before the deploy.**

| Contract | Code hash | Moved in R31? |
|---|---|---|
| `emoji_registrar_v4.tolk` | `429B0BC5A0DABB93` | **yes** (was `B14FE09011DBA7E4`) — R30-1 ZWJ-continuer rule, R30-2 CancelAuction shape guard hoisted |
| `emoji_nft_collection.tolk` | `5906AEC77F285718` | **yes** (was `650EAADF5DFC425A`) — R31-2 peer-loop guards, R31-3 self-reference guards |
| `emoji_nft_item.tolk` | `AA2B986243C3679A` | **yes** (was `61C10A364B38EF07`) — R31-1 record doors refund, R31-2 peer-loop guards |
| `emoji_resolver_v2.tolk` | `F361D2B140F00C86` | **yes** (was `5313741FF4CCE412`) — R31-2 peer-loop guards, R31-3 self-reference guards |

**R26 — what moved and why.** Six defects, each measured against the shipped
bytecode before and after:

- **R26-1** `checkCanonicalName` admitted the ten whitelisted TAG characters
  (U+E0062…U+E007F) in any position with no companion rule, so `🚀🌙` plus one
  invisible tag character was accepted at exit 0, `emojiCount 2`, rendering
  identically and hashing differently. All ten worked, in any position, and 25
  fit under `MAX_NAME_BYTES`. A tag character is now legal only while a U+1F3F4
  base is open, and the terminator closes the run.
- **R26-2** a name ending in a dangling U+200D was accepted for the same reason —
  a trailing ZWJ has nothing to join, so it moves no unit count and no tier.
  (Leading and interior ZWJ were already caught by the `units != emojiCount`
  equality; only the trailing position was open.)
- Both were the worse half of one bug: `checkName` is the oracle this contract
  tells integrators to trust, and the off-chain normalizer refuses all of these
  with `not_emoji`. A user pasting a poisoned name was told it was registrable,
  paid for a `Commit`, and could never construct a `Reveal`.
- **R26-3** `SetRecord` checked its 353-bit body length but not its ref, so a
  body with the `Maybe` bit set and no ref passed the assert and then underflowed
  on the eager load — **exit 9**, uncatalogued, before any owner check.
- **R26-4** the `key == 0` no-ref arm (Tonkeeper's Renew button) threw instead of
  refunding. Measured: bounceable returns 0.019764 of 0.02; **non-bounceable
  returns 0**.
- **R26-5** the collection's `SyncOwner` read `msg.index` before any guard, so a
  32-bit body from **any** sender was **exit 9** — 0.099852599 returned
  bounceable, **0.000000000 non-bounceable**, and the collection has no path that
  can ever send its own balance out, so the absorbed value is burned. Its
  immediate neighbour `AskRoyaltyParams` took exactly this guard in R23-4.
- **R26-6** the resolver's `SetRecord`, same shape. `ERR_BAD_BODY = 468` was
  declared in that file and never thrown; R23-3 swept the `else` arm and not the
  known ops. The resolver is inert (`resolverCount() == 0`) but ships as one of
  the four.

**R26-5 and R26-6 were found by a fuzzer, not by reading.** The R26 shape/arithmetic
campaign (`audit/round26/arith`) drove 17,492 adversarial inputs — 79 message arms ×
11 body mutations × sender class × both fee schedules — and bucketed cell underflows
*by sender*, which is the distinction every fix in this class has turned on. Five arms
across four contracts have now had the same bug: R21-2, R23-4, R26-3, R26-5, R26-6.

Over-fix control for R26-1/R26-2: **0 of the 2,055 frozen units are broken**, and
all three RGI subdivision flags and the bare 🏴 still pass. Pinned in
`tests/R26NamespaceInvisibles.spec.ts`, `tests/R26ItemShapes.spec.ts` and
`tests/R26ShapeGuards.spec.ts`.

**Still open, deliberately: non-RGI ZWJ joins.** `🚀‍🌙` (U+1F680 U+200D U+1F319)
is accepted by the chain at `emojiCount 1` and refused by the normalizer. Closing
it needs Unicode's RGI table in TVM — the same namespace-versus-guard line the
file already draws for `Emoji_Presentation`. It is priced at the singles tier (the
most expensive), so there is no economic incentive; the residual is the
oracle-lies half. **Front ends must validate with the normalizer or the signer's
`/attest` before taking money for a `Commit` — `checkName` is a floor, not an
oracle.**

  **R24 moved TWO, and the item is not one of them** — so every item ADDRESS in
  the system is unchanged and the vanity salt does not need re-mining. R24 is a
  registrar round: R24-1 (the attestation binds the payer, `ATTESTATION_DOMAIN`
  `0x454E5301` → `0x454E5303`), R24-2 (`SettleAuction` no longer aborts on a
  policy-hash mismatch), R24-3 (`MAX_NAME_BYTES` 111 → 110, the TEP-81 self
  byte), R24-4 (the collection pointer is staged and target-acknowledged — new
  registrar op `ConfirmNftCollection` `0x0000002a`, new getter
  `pendingNftCollection()`, error 481), R24-5 (runtime account-state cell budget
  — `Aux.liveCommitments`, `stateBudget()`, error 482) and R24-6 (unbid auction
  lots are permissionlessly reclaimable after 30 days — `Auction.listedAt`,
  error 483). The collection moved for the other half of R24-4 only: the new
  admin-only `AnnounceMinter` op (`0x61b4dd3d`), which sends
  `ConfirmNftCollection` to `storage.minter`.

  **DEPLOY IMPACT — wiring the collection is now TWO messages, from two admins:**
  `SetNftCollection` (registrar admin → registrar) then `AnnounceMinter`
  (collection admin → collection). `nftCollection()` stays null until the second
  lands, and the registrar mints nothing before it. Re-staging is free while
  unconfirmed, so the step is retryable instead of one-shot.

  **R24 ROUND TWO moved the registrar a second time** (`AC1092413F566DA3` →
  `684350F263ED6161`) and moved nothing else — the collection is unchanged and
  R24-3's stale-comment sweep in `emoji_nft_item.tolk` was comments only, so no
  item ADDRESS moved *in R24*. **R25-5 then moved the item for real**, so the
  salt DOES need re-mining for the shipping build. The
  round-two changes:

  - **R24-7 — `Auction.policyHash` (uint256) and the `auctionPolicyHash()` getter
    are DELETED.** R24-2 had already removed the only thing that read the field,
    and `Auction` is a DICT VALUE whose key label plus struct must fit ONE
    1023-bit cell. Measured with R24-6's `listedAt` present: `leaf = 918 +
    coinsBits(startBid) + coinsBits(highBid)` — 741 bits unbid, 1,006 at the 150
    GRAM floor, and **1,054 bits (EXIT 8) for a lot listed at 800M GRAM**, thrown
    AFTER `PlaceBid` accepted the value, so a bounce-stripping bidder lost the
    whole bid. Dropping the orphan takes the worst case to **910 bits — safe for
    any `coins` up to 2^120-1, 113 bits spare** — so the struct is bounded by
    construction rather than by one bit of luck. Field order is now `listedAt,
    highBidder, highBid, startBid, duration, endsAt, numYears, emojiCount,
    content, label`.
  - **R24-5b — the cell-headroom guard is OFF `Reveal` and ON `StartAuction`.** A
    reveal is cell-NEUTRAL (it deletes a commitment and writes a name; `used` is
    1,026 before and after), so a guard there could only refuse purchases that
    were already safe — and at the ceiling it refused every in-flight buyer
    holding a paid, valid commitment, which turns a capacity check into a
    denial-of-service primitive (~208 concurrent commitments, ~10 GRAM/day). The
    guard stays on `Commit`, the one permissionless op that grows the account,
    and is added to `StartAuction` (admin-only, throws **482**
    `ERR_STATE_BUDGET`). `AdminMint` / `AdminImport` stay outside it on purpose:
    a bound that stops issuance must never be able to stop repair.
  - **R24-6b — permissionless `CancelAuction` REFUSES, it does not confiscate.**
    R24-6 made the op permissionless but the R8-12/R10-1/R13-2/R14-2/R14B1-1/R23-4
    refund sweep was not re-applied: measured non-bounceable, a truncated body
    kept the whole 1 GRAM (exit 9), one second early kept it (483), and losing the
    reclaim race to another bot kept 0.3 GRAM (429). Non-admin senders now get a
    `BODY_OP_QUERYID_HASH` shape guard and `refundAndStop` on all three arms. The
    ADMIN path still throws, deliberately.
  - **R24-4b — new op `CancelNftCollection` (`0x0000002b`, op32+queryId64,
    admin-only)** retracts a staged collection pointer. `pendingSigner` has
    `CancelSigner` and `pendingAdmin` has `CancelAdminTransfer`;
    `pendingNftCollection` shipped with nothing, so a pointer staged and then
    overtaken by the first registration was frozen non-null forever.
  - **R24-4 peer-loop guard** in the unknown-op `else` arm now also recognises
    `aux.pendingNftCollection`, not just the live pointer — `cfg.nftCollection` is
    null for the whole staging window, which is exactly the window in which the
    two contracts exchange their first messages.
  - **R24-3 stale-comment sweep** in `emoji_nft_item.tolk` and the registrar
    (111 → 110 derivations). No behaviour change, no hash change in the item.


  **R23 moved ALL FOUR** — the resolver for the first time since R7 and the
  collection for the first time since R21. The round has two halves and both
  changed code:

  *Calibration (constants only).* `NOTIFY_MAX` in the item (0.39 → 0.05) and
  `REGISTER_COMPUTE_PER_BYTE` in the registrar (0.002 → 0.003), re-derived after
  R23 found the harness had been pricing gas on a schedule mainnet stopped
  charging on 2026-04-29 — see `docs/config-baseline.txt` and
  `tests/_chainfees.ts`.

  *Security sweep (behaviour).* The `R23-*` tags in `contracts/` carry the full
  reasoning in place. The behavioural changes, by contract:
  registrar — **R23-1** a `rawName` carrying a ref subtree is refused (457);
  **R23-4** body-shape guards on `ApplySigner` (468 refund, not exit 9 +
  confiscation); **R23-6** `ownerOf` returns `address?` and answers null on a miss
  instead of throwing 407; **R23-7** `partnerBpsOf` / `referrerRate` take
  `any_address` and answer 0 / the public rate for `addr_none`; **R23-8**
  `Reveal` refunds 473 if the term would pass `EXPIRY_HORIZON`.
  collection — **R23-EMJ** `.emj` is a second, co-equal zone label, and a bare
  label equal to either zone label answers as the ZONE rather than delegating to
  `item(sha256("emoji"))`; **R23-2** a subdomain slice with refs returns
  `(0, null)`; **R23-4** `AskRoyaltyParams` body-shape guard.
  item — **R23-9** a record shorter than 16 bits (a TEP-81 constructor tag) is
  refused with a new **480** `ERR_RECORD_TOO_SMALL`; **R23-5** `UpdateExpiry`
  writes `expiresAt` only when `msg.syncNonce == storage.syncNonce`, so a term
  push naming a different issuance can no longer re-arm a stale item; **R23-2**;
  **R23-4** on `AskStaticData` / `ResyncOwner`.
  resolver — **R23-3** the last `throw 0xffff` in the system is gone: an unknown
  op refunds (465) and op 0 is a top-up, and `SetRecord` refuses category 0 (417)
  and `sha256("dns_next_resolver")` (422) to match the item; **R23-9**; **R23-2**;
  **R23-12** `SyncNameOwner` is extend-only (408) when the owner is unchanged.

  No storage layout changed. The item code hash is still hashed into every item
  address, so the vanity salt re-mine below applies again.

  **R21 (the TSA fix round) moved three of the four, CODE ONLY — no storage
  layout changed.** `ItemStorage`, `ItemInitState` and the registrar's c4 are
  byte-for-byte what R20 left. The item code hash is still hashed into every item
  address, so the vanity salt re-mine below still applies; nothing else does.
  Registrar: **R21-1** extends R18's `Reveal` body guard from the envelope to the
  REFS — a 704-bit/4-ref body with a malformed `parties` cell threw exit 9 and
  kept 29.999750 of 30 GRAM from a bounce-stripping wallet, and the `signature`
  ref (found by auditing the arm's other three refs, not reported by TSA) did the
  same for 29.999428. Both now refund with a new **478** `ERR_BAD_BODY_REF`.
  **R21-2** puts R18's body-length predicate on the two permissionless repair arms
  (`PushTerm` kept 0.099807 of 0.10, `AdoptItem` 0.249803 of 0.25 — both now
  refund 468).
  Item: **R21-2**'s `askTransferBodyIsWellFormed` walker in front of the TEP-62
  `transfer` — a truncated body kept ~0.0998 and now refunds **468** (the
  registrar's number, same predicate). A walker rather than a length compare
  because `AskTransfer` has no fixed length; proven by an exhaustive sweep of
  every prefix of a well-formed 660-bit body.
  Collection: **R21-3** names the negative-index refusal on
  `get_nft_address_by_index` — `-1` is what this collection's own
  `get_collection_data` reports as `next_item_index`, and it raised a bare exit 5
  at `STU`. Now **479** `ERR_BAD_ITEM_INDEX`.

  **R22-1 then re-opened one number from each of R20 and R21.** `ITEM_FULL_RENT`
  0.36 → **0.48** and `MINT_VALUE_FUNDED` 0.366 → **0.5**, because R21's own
  code growth had put the worst-case freeze horizon at 9.96 y inside a 10-year
  term, and because the worst case R20 sized 0.36 against was not the worst case
  the contracts allow (see the State note above). Nothing else in R22 touches a
  contract.

  **R20 (wallet compatibility) also moved three of the four, and the ITEM'S
  STORAGE LAYOUT changed then** — `ItemStorage` gained `label: cell?` (R20-7), which is
  mirrored in `ItemInitState` and therefore in every item ADDRESS. The vanity
  salt must be re-mined before the first mainnet mint, for the third round
  running; there is still no deployed state to migrate.
  Item: R20-1 cut `NOTIFY_VALUE` 0.16 → **0.02** and `MIN_TRANSFER_GAS` 0.05 →
  **0.02**, taking the transfer floor from 0.21 to **0.04** so Tonkeeper's 0.05
  and MyTonWallet's 0.1 both work; R20-2 cut `NOTIFY_MAX` 0.4 → 0.39, one
  hundredth under basechain `max_tx_gas_price`, which is what TEP-62 §1.3
  needed (**0.05** since R23 — `max_tx_gas_price` itself fell 6x, so 0.39
  stopped satisfying §1.3 on the live chain); R20-3 added `change_dns_record#4eb1f0f9` as an alias onto the
  `SetRecord` write path; R20-4 refuses the `key == 0` RENEW shape with a
  dedicated **477** rather than pretending; R20-5 charges `RECORD_RENT_RESERVE`
  at the MINT and carries the budget across a sale, with `ITEM_FULL_RENT`
  0.36 (**0.48** since R22-1); R20-7 stores the label and serves `get_domain` /
  `get_full_domain`.
  Registrar: R20-5b added `MINT_VALUE_FUNDED` 0.366 (**0.5** since R22-1) for issuance.
  **R25-4 deleted the split**: `MINT_VALUE` is gone, `sendMint` sends
  `MINT_VALUE_FUNDED` on the repair leg too, and `AdoptItem`'s floor is
  **0.52** (`MINT_VALUE_FUNDED + PUSH_TERM_GAS`), not 0.1. R20-6 percent-encodes
  the whole URI suffix across a ≤3-cell TEP-64 snake chain, in `checkUriSuffix`,
  `checkContentBindsName` and the `checkName` oracle.
  Collection: the R20-6 URI walk, and the R20-7 label relay (minter-gated).

  **R18 (the R17 fix batch) moved three of the four.**
  Registrar: R17-6 replaced `escrowAndCount`'s unbounded walk with
  `escrowedTotal: uint64` + `liveLots: uint32` in the c4 root — **a storage
  layout change**, so an R17-era data cell is not loadable by this code; R17-5
  added `NAMES_SOFT_CAP = 32000` with a clean `ERR_NAME_UNAVAILABLE` refund
  instead of a silent action-code-50 drop; R17-10 raised `MIN_STORAGE`
  0.05 → **0.15 GRAM** and `RENT_RESERVE_PER_NAME` 0.0016 → 0.008 GRAM/name
  (**0.010** since R22-4);
  R17-4/7/9/13/24/29/37 and R15-1/8/9 added the `467`–`476` refusals
  (`ERR_SELF_REFERENCE` … `ERR_WRONG_FEE_DESTINATION`).
  Collection: R17-8 removed the ADMIN arm from `UpdateExpiryReq` (term writes are
  minter-only, `402`), R17-28 added the royalty-destination guard, R17-30 ported
  the registrar's URI floor onto the admin `Mint` door, R17-34 converted
  unknown-op from a confiscating throw to a refund.
  Item: R17-1 lets `AdoptItem` first-init a never-minted item (the round's HIGH),
  R17-3 refuses the transfer of a nonce-0 item (`423`), R17-10 scales the rent
  reserve with `recordCount`, R17-34 converts unknown-op to a refund, and
  `get_nft_data` / `get_name_data` now answer `any_address` + a non-null content
  cell so a strict TEP-62 reader no longer throws on an un-minted item.

  > ### ⚠ RE-MINE THE VANITY SALT BEFORE THE FIRST MAINNET MINT
  > **The item hash moved, so every item address moved.** The collection hash
  > moved too, which moves the collection address for a given salt, which moves
  > every item under it a second time. `docs/VANITY_ADDRESS.md` explains the
  > mining; it can only be done before the first mint.

### Resolved: the off-chain normalizer red pair (was 2 tests)

`R9NamespaceFloor` "generated multi-unit names across the whole table are
accepted" and `R9SegmenterFuzz` "500 random adversarial strings: no
disagreement" were RED, and correctly so. R17-E1 had added an on-chain refusal
(`470 ERR_BAD_DNS_LENGTH`) for the four UTF-8 byte lengths `{33, 37, 42, 46}` —
opentonapi returns a hard HTTP 400 for a domain of exactly 48 or 52 bytes, and
both published suffixes (`.emojiverse.ton` +15, `.emoji` +6) map those onto
those four name lengths. `wrappers/normalization.ts` was **not** given the mirror
rule, so `normalizeEmojiName` returned `ok` for names the chain refused — the
V7-32 class that module exists to prevent.

**R18 resolved it by REVERTING THE RULE, not by adding the mirror.** An immutable
contract must not carry another party's input-validation quirk: the day tonapi
relaxes the check, those four byte-lengths would stay dead forever. It cost 11.4%
of the adversarial multi-unit names in this repo's own fuzz corpora. The
constraint now lives in the mutable layer that can retire it —
`integration/tonapi/emojiNames.ts`, `TONAPI_BANNED_BYTE_LENGTHS` — with a typed
error, and `ERR_BAD_DNS_LENGTH = 470` is held RESERVED so the number is never
reused. Both tests are green, and `audit/round18/registrar/E_namespace.spec.ts`
carries the inverted pins so the rule cannot come back by accident.

  **R16 moved three of the four.** R16-1 clamped `SettleAuction`'s policy-abort
  escrow refund to `getOriginalBalance() - MIN_STORAGE`, exactly as F-1 already
  clamps the outbid refund — that send carries `IGNORE_ERRORS` and fires after
  the lot is deleted, so on a short float it was a silently skipped action and
  the winner lost the entire bid (measured 1,720.109967782 GRAM to 0). R16-2
  added a `syncNonce` to all four `0x3c81aa02` shapes so the item can tell a
  stale-term-same-holder extension (still exempt from the record wipe, R12-1-FIX)
  from an extension for a different issuance entirely (must wipe) — without it,
  an authoritative extension on a diverged item un-masked the previous holder's
  wallet record on a name somebody else had just paid for.
  **The item hash moved, so every item address moved and the collection vanity
  salt must be re-mined before the first mainnet mint.**
  Previous build (R15 cleanup, registrar-only):
  **R15 cleanup moved the REGISTRAR ONLY** (`6F732039BAD49113` →
  `BBE1E98F85E9A0D4`): a dead `ops` local in `SettleAuction` that was emitting a
  real walk of the auctions map on every settle, plus the three-times-written
  free-balance expression folded into one `freeBalanceOf()` helper and the
  twice-inlined `effectiveTimelock` reader folded into the existing helper. Four
  further dead declarations were removed and are provably hash-neutral (the
  compiler was already eliminating them). **The collection and item did NOT move,
  so every item address is stable and the vanity salt does not need re-mining.**
  **R14 batch 1 moved THREE of the four again.** Registrar
  `65362CC1A09E964A` → `6F732039BAD49113` (the paid handlers stop confiscating —
  `Commit`, `SweepCommitment`, `ApplySigner` and the whole leading half of
  `Reveal` refund instead of throwing; the keycap rule became bidirectional;
  nothing above U+10FFFF decodes; `checkName` stops blessing the empty name, a
  0-unit string, `emojiCount > 7` and a URI suffix that cannot be built;
  `AcceptAdminTransfer` resets the admin timelock and `UpdateSigner` no longer
  persists one; `LockNormalizationPolicy` cannot freeze the 0 sentinel; the
  withdrawal reserve scales with `totalNames`; the register compute budget got a
  real margin; and every attestation is capped at `MAX_SIG_WINDOW` = 3600s);
  collection `B3E08C1446F9ED34` → `7CF94061444275C5` (`CancelResolver` gained the
  "nothing pending" guard its three siblings had); item
  `B84142402B8A297C` → `BC2C3326515DD0BE` (a TEP-62 `transfer` body that stops
  before `forward_payload` is refused with 708 instead of moving the name).
  The resolver is byte-identical and has been since R7.
  Historical: R14 batch 2 moved registrar `B2DEDFE58C63CEB3` →
  `65362CC1A09E964A`, collection `96B8D5989981D5E2` → `B3E08C1446F9ED34`, item
  `AE09D3B8E0FA7796` → `B84142402B8A297C`.
  **THE ITEM HASH MOVED, SO EVERY ITEM ADDRESS MOVED AGAIN — the vanity address
  must be re-mined before the first mainnet mint** (see `docs/VANITY_ADDRESS.md`).
  Historical: R13 moved the registrar only (`8857758B17FF92F5` →
  `B2DEDFE58C63CEB3`, from R13-1/R13-2/R13-3/R13X-6).
  **R12 changed `ItemInitState`, so EVERY ITEM ADDRESS MOVED — re-mine the vanity
  address before deploying, and settle this before the first mainnet mint.**
  (The collection/item hashes above were stale — `52A961292F7F0C9D` /
  `4FFE1FD8789C1CC7` are the PRE-R12 values and are what a reader would have
  checked their build against. Corrected in R13.)

## Read these first
- `AUDIT_R12_REVIEW.md` — **read first.** Three adversarial passes over R12 plus
  both resolution extensions verified end to end. Contains the launch-critical
  delegation-target correction.
- `AUDIT_R12_ITEM_RECORDS.md` — records moved into the per-name NFT item
  (`.ton`'s architecture). Removes the ~16k resolution ceiling.
- `AUDIT_R10_R11.md` — the prior round: 7 fixes, plus findings needing a product
  decision. R11-1's resolver half is now closed by R12; the registrar half
  (~32.6k names) remains open and is described there.
- `docs/LOCALNET_DRESS_REHEARSAL.md` — **the runbook for standing this up on
  MyLocalTon**: prerequisites, funding, deploy, the first registration, the
  wallet leg, and the exact expected output at every step. Supersedes
  `docs/LOCALNET_STEPS.md`, which is pre-R12.
- `docs/` — the pre-existing design and ops documentation.
- `STATUS.md` — the project's own pre-mainnet checklist.

## Standing it up on a private network
```
node build.mjs
MNEMONIC="…24 words…" MINE=0 ALLOW_PLACEHOLDER_CONFIG=yes \
    npx tsx scripts/mine-vanity-address.ts                   # R31-F8: FREEZE deploy-config.json first
MNEMONIC="…24 words…" npx tsx scripts/deploy-localnet.ts     # deploy + wire + 42-check preflight
npx tsx scripts/preflight-check.ts                           # re-check any time, no mnemonic, sends nothing
MNEMONIC="…"          npx tsx scripts/localnet-name.ts 🚀🌙   # commit -> reveal -> record -> walk
```
Step by step with expected output at every stage: `docs/LOCALNET_DRESS_REHEARSAL.md`.

## Quick start
```
npm install
npm run build        # compile all Tolk contracts to build/*.boc.b64
npm test             # tests/** only (~25 min; the scale suites build 30k+ names)
npm run test:audit   # audit/** regression pins, minus audit/QUARANTINE.md (~28 min)
npm run ci           # check:table + build + verify:hashes + verify:scan + typecheck
                     #   + tests/** + audit/**            (~55 min end to end)
npm run ci:tsa       # TSA modes D+F regression bound (~100 s; skips loudly with no jar)
npm run ci:full      # ci + ci:tsa
npm run ci:quarantine  # drive the excluded audit/ files; EXPECTED red, never a gate
```

`ci` is one gate, not two tiers: `ci:full` only adds the TSA step, which needs a
jar that is not vendored. If the ~55 minutes ever has to be split, split it by
adding a fast `ci:pr` — do not shrink `ci`.

## Audit suites added this session
| suite | what it covers |
|---|---|
| `tests/IndependentAudit.spec.ts` | full client lifecycle + safety invariants, written independently |
| `tests/R9SecurityFixes.spec.ts` | pins the 3 handover / MakePermanent fixes |
| `tests/R9SegmenterFuzz.spec.ts` | UTF-8 + segmenter fuzz (caught the overlong homograph) |
| `tests/R9EscrowAdversarial.spec.ts` | concurrent-auction escrow solvency |
| `tests/R9SyncResolverAudit.spec.ts` | cross-contract ownership sync + resolver |
| `tests/R10WireFormat.spec.ts` | parses `contracts/*.tolk` and proves every wrapper matches it |
| `tests/R10WrapperGuards.spec.ts` | builder-vs-setter parity |
| `tests/R11Operability.spec.ts` | gas budgets at **mainnet** fee params, deploy order, degradation |
| `tests/R11Scale.spec.ts` | account-cell ceilings, gas slopes at scale |
| `tests/R11ReadSurface.spec.ts` | integrator get-methods, TEP conformance, hostile input |
| `tests/R12ItemRecords.spec.ts` | records in the item: both client models, wipe-on-sale, lapse, no shared growth |
| `tests/R12ItemRecordsAdversarial.spec.ts` | item storage ceiling, record lifecycle, auth × every expiry sentinel |
| `tests/R12RouterAudit.spec.ts` | ~4,800 differential queries against the collection router |
| `tests/R12ExtensionPaths.spec.ts` | **.emoji and .emojiverse.ton end to end on real mainnet bytecode** |
| `tests/R12FalloutAudit.spec.ts` | scripts/docs/wrappers that assumed the pre-R12 architecture |
| `tests/R14Batch2Fixes.spec.ts` | **the R14 design round**: the attestation purpose byte (a signature for one issuance path refused at the other three), the self-funding commit sweep, `AdoptItem`, the lossless `AdminImport`, the policy-bound auction settle, the `dns_next_resolver` refusal + a provably-terminating TEP-81 walk, and the staged `SetRoyalty` |
| `tests/R13LocalnetRehearsal.spec.ts` | **the MyLocalTon deploy rehearsal, in a sandbox**: the same `scripts/deployPlan.ts` + `scripts/preflightCore.ts` the CLI runs, five negative controls, the full registration at MyLocalTon's measured 1000 nanoton/gas, and every paid step with the bounce flag stripped |

## Before mainnet
1. **Do not `AddResolver`.** R12 moved records into each name's item; the shared
   resolver stays deployed as a legacy contract but must take no new per-name
   state. Front ends write records to the ITEM (`itemSetRecordBody`).
2. The remaining scale ceiling is the **registrar's own `names` map (~32.6k)** —
   see `AUDIT_R10_R11.md` R11-1. Going past it means the full item-centric model,
   which makes availability/pricing async. A design decision, not a patch.
2. Pin the real mainnet fee params in CI — the sandbox default is 6x cheaper and
   hid a live gas bug for nine rounds.
3. Re-mine the vanity address — **`scripts/mine-vanity-address.ts` was unrunnable
   and is now fixed**; R12 moved every item address, so this is mandatory. R13
   also made it derive the collection storage cell from the same
   `scripts/deployPlan.ts` the deploy script uses (it previously had its OWN
   default URIs, so mining and deploying produced different addresses).
   **R31-F8 finished the job:** the miner now writes every input to
   `deploy-config.json` — the salt, the twenty-two address-affecting values, the
   expected addresses and the four `build/` code hashes — and
   `scripts/deploy-localnet.ts` reads that file and *refuses* `VANITY_SALT` and
   every other address-affecting env var. Passing the salt by hand was still a
   divergence: the two scripts read different sets of variables, so at salt 12345
   the miner produced `EQCxQ2ss…dZzLTMkh` and the deploy produced
   `EQAD6Ksv…tlNUVdui`. See `docs/VANITY_ADDRESS.md` and `audit/round31/deploy/`.
4. **Delegate `emojiverse.ton` to the COLLECTION, not the resolver.** R12 inverted
   this; the old instruction takes the whole zone dark. See `AUDIT_R12_REVIEW.md`.
   **On mainnet this is a MIGRATION, not a first wiring.** `emojiverse.ton`
   already delegates to the pre-R12 `emoji_resolver_v2` at `0:ff4142e8…04f5`, and
   `🧪🧪.emojiverse.ton` resolves through it **today in Telegram Wallet, the
   Tonkeeper web app and the Tonkeeper phone app** (founder-verified on mainnet;
   `.emojiverse.ton` only — `.emoji` still 404s). The collection routes
   `sha256(label)` to an item address whether or not that item is deployed, so
   re-pointing before minting 🧪🧪 under the new collection kills a name that
   works in three wallets. Pre-flight, nine-step order and rollback:
   `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` § P1.
4. `AdminMint`/`AdminImport` now require **0.444 GRAM** minimum — update ops scripts.
5. The rest of `STATUS.md`: freeze normalization + lock, admin → multisig,
   paid third-party audit.
