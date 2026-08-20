# Audit Changelog — V1 → V5

Ten findings from a white-hat review, all closed in code, each with a regression
test. Every assertion states the CORRECT behaviour, so a green run is the gate.

| ID | Finding | Severity | Test |
|---|---|---|---|
| F-1 | Public registration and a live auction could both claim one name | **High** | `RedTeam.spec.ts` RT-1 |
| F-2 | Unbounded renewal term defeated singles-only permanence | **High** | RT-2 |
| F-3 | Confusable blocking was documented but not implemented | **High** | `Confusables.spec.ts` |
| F-4 | `AdminMint(numYears=0)` left `isPermanent = false` | Medium | RT-3 |
| F-5 | `WithdrawFees` unbounded, could reach auction escrow | Medium | `EscrowSafety.spec.ts` |
| F-6 | Resolver never expired a lapsed name | Medium | `DnsResolution.spec.ts` |
| F-7 | Renewal ops budget omitted partner forwarding fees | Low | RT-5 |
| F-8 | Dead `registerV2Body` wrapper referencing a missing opcode | Info | — |
| F-9 | Names could be minted that no client could resolve | Medium | `DnsResolution.spec.ts` |
| F-10 | Grace boundary differed by one second between registrar and NFT | **High** | `LapsedLifecycle.spec.ts` |
| F-11 | Buyer-supplied referrer could steer payouts off-workchain | Low | `AsyncRaces.spec.ts` |
| F-12 | Stale ownership sync could revert a re-registration | **High** | `AsyncRaces.spec.ts` |

## The two that mattered most

**F-1.** `Reveal` checked `st.names` but never `st.auctions`, and
`SettleAuction` overwrote unconditionally. A 3-emoji drop lot with live bids
could be bought at list price, leaving registry, NFT and resolver disagreeing.
Fixed with a guard in `Reveal` plus refund-and-abandon in `SettleAuction` —
throwing there would have stranded the bid, since `CancelAuction` refuses a lot
that has bids.

**F-10.** The registrar frees a name at `now >= expiresAt + GRACE`; the NFT item
used `now <= expiresAt + GRACE`. At exactly that second the registry and
resolver moved to the new owner while the NFT refused to reassign — and
`ResyncOwner`, being permissionless, would then push the old owner back and undo
the sale. One character (`<=` → `<`). **This was live in V1**
(`emoji_nft_item` `981E6C42B3E6BC69`) and is the only difference from the
original file.

## Round two — the TON-specific classes

Grounded in the published TON audit literature (233 real findings across 34
professional reports), which is dominated by **asynchronous** failure modes
rather than the EVM classics.

**F-12 — stale ownership sync.** `ResyncOwner` on the NFT item is permissionless
by design, since it heals desyncs. But `SyncOwner` carried only
`(queryId, index, newOwner)` and `OwnerSynced` wrote the owner with no staleness
check. A lapsed holder could therefore fire a **one-hop** message at the item
while a new registrant's **two-hop** mint was still in flight; TON orders
messages only between the same pair of contracts, so the shorter path can land
first. The item still held the old owner, so the relay reverted the registry and
wiped the buyer's resolver binding while the NFT ended up with the buyer.

Fixed by carrying state with the message — the carry-value principle applied to
ownership rather than value. A `syncNonce` bumps on every owner write and travels
mint → item → `SyncOwner` → registrar; a relay echoing an older nonce is provably
pre-issuance and is dropped. **Renewals deliberately do not bump it**, so a
transfer racing a renewal still syncs: the guard rejects staleness, not activity.

**F-11 — buyer-controlled payout address.** `getWorkchainAndHash()` was called on
the referrer but the workchain discarded. The referrer is buyer-supplied and paid
with `PAY_FEES_SEPARATELY`, so the contract covers the forward fee — and
basechain → masterchain costs roughly 25×. Referrals are now basechain-only.

**Checked and clean:** auction bid/settle boundaries are properly disjoint
(`< endsAt` vs `>= endsAt`), `numYears` is bounded `[1, MAX_YEARS]` on both
`StartAuction` and `RenewName` so there are no zero-term lots, partner rounding
is consistent between `partnerCutOf` and `payPartner`, and no TVM get-method ID
collisions exist across all 43 registrar getters.

## Round three — function coverage and leanness

Coverage analysis first: of **34 inbound ops and 43 getters**, only
`RemoveResolver` and six getters were untouched by any test. All are now covered
by `BusinessFlows.spec.ts`, alongside four end-to-end journeys (retail purchase,
singles drop, revenue period, bridge/migration).

**Revenue accounting made consistent.** `SettleAuction` was booking
`hammer − partnerCut − opsBudget` while every other path left gas out entirely,
so `traction()` — the investor-facing number — mixed two conventions and
understated auction income by the budget (0.148 GRAM per lot), which is a
forward-looking *estimate*, not actual spend. Revenue is now gross of gas
everywhere.

**Dead code removed.** `registerV2Body` (referenced a non-existent opcode and
would have thrown on first use — this was F-8, previously unfixed); eleven
`DEFAULT_*` constants in the registrar that were never read, so the deploy
storage cell was the real source of truth while the contract appeared to state
otherwise; three declared-but-never-thrown error codes, including
`ERR_WRONG_WORKCHAIN` — a ghost of exactly the check F-11 later added elsewhere;
one duplicated opcode constant; and `adminAddress2`, a byte-identical duplicate
of `adminAddress` whose four call sites were repointed.

Three of the four contracts kept **byte-identical code hashes** through that
cleanup, which is the proof it was behaviour-neutral: unused constants never
reached codegen. Only the registrar moved, and only because it lost one get
method.

## On-chain tier metadata

The NFT item now stores its own `emojiCount`, exposed as `get_tier()` and
`get_name_data()`, so marketplaces and indexers can render rarity from the item
alone without a second call to the registrar.

## Design decisions taken during the review

**Confusables are enforced in the VM, not by attestation.** The first attempt
had the signer attest a class id. That worked but left the rule signer-trusted
and required a signer redeploy. The blocked list collapses into 13 contiguous
codepoint ranges — 23 clock faces are one of them — so it fits in the byte walk
that already runs for skin tones. A compromised signer can no more mint 🙁 than
it can mint 👍🏽.

**`MAX_TOTAL_TERM` is a rolling horizon, not a lifetime cap.** Measured from
`now`, so nobody loses a name at year 10 and every passing year frees more
runway. A lifetime cap would have been a serious mistake.

**`MAX_NAME_BYTES = 111`, fixed.** TEP-81 caps the whole DNS name at 127 bytes
(one cell). Budgeted for the longest planned parent, `ton\0emojiverse\0`. Raising
it later for a shorter native root would gain one emoji count for one emoji
class while silently splitting the namespace into names that resolve everywhere
and names that only resolve on the native root.

**No `SETCODE`; `AdminImport` instead.** Immutability is what makes the
guarantees real. `AdminMint` could carry ~90% of a migration but rounds every
holder to a whole year. `AdminImport` takes an explicit `expiresAt`, grants no
authority `AdminMint` lacks, and is stricter — it can only ever create, never
overwrite. `LockImports()` ends the window permanently.

## New surfaces

| Op / getter | Purpose |
|---|---|
| `AdminImport` (0x45) | migrate a name with its true remaining term |
| `LockImports` (0x4f) | one-way close of the migration window |
| `UpdateNameExpiry` (0x9f81b3d2) | push a new term to resolvers **without** wiping records |
| `freeBalance()` | balance minus live bid escrow minus rent floor |
| `totalEscrowedBids()` | what the contract owes bidders right now |
| `maxNameBytes()` | 111 |
| `maxTotalTerm()` | 10 years |
| `importsLocked()` | is the migration door shut |
| `name_term(labelHash)` | resolver-side `(expiresAt, resolvableNow)` |

## Documentation corrected

- "43 confusables blocked" → **38 across 9 classes** (V7-27 repartitioned the
  moons onto mirror pairs: now **37 across 10**)
- Policy label "skin-tone rejected" → **rejected**; the signer refuses rather
  than rewriting, and `stripSkinTones()` is unused
- The storage comment describing first-come class claiming is gone; the policy
  is and always was a predetermined survivor
- "2–7 emoji" now qualified: the byte budget binds first on ZWJ-heavy names
- 🗸 (U+1F5F8) is a dingbat, not an RGI emoji — its group entry is
  belt-and-braces, not load-bearing

## Documentation corrected in round three

- `FRONTEND_TOUCHPOINTS.md` listed **453** for "renewal term too long". The
  correct code is **448** (`ERR_TERM_TOO_LONG`); 453 is `ERR_BAD_IMPORT_TERM`,
  which only `AdminImport` can raise. A front end built to the old table would
  have handled an error that never fires and missed the one that does.

## Round six — seven fixes, and one claim retracted

Full write-ups in `docs/V7_FINDINGS.md`. Breaking wire/ABI changes are marked.

- **V7-26b** the TSA baseline was measuring almost nothing — TSA cannot execute
  `SHA256U`, so all four issuance handlers were truncated at
  `assertCanonicalName`, and the `-d` storage was the pristine deploy state.
  Fixed with `scripts/tsa-state.ts` (driven c4) and an audit-only build. **The
  `drain-check` this changelog listed as open now runs and passes**, with a
  positive control proving the harness fires. `scripts/tsa-drain.sh`.
- **V7-28 · BREAKING (semantics)** the attested tier is now segmented on chain
  and must equal the raw bytes' emoji-cluster count. New: `emojiUnitsOf()`,
  exit 456, exit 457.
- **V7-29 · BREAKING (attestation preimage)** the attestation now carries a
  domain cell: tag, registrar address, live `normalizationPolicyHash`. **Every
  signer must be updated**; old signatures are invalid everywhere. This closes
  the "bind the registrar address (telemint `subwallet_id`)" item below and makes
  `LockNormalizationPolicy` enforcing rather than declaratory.
- **V7-30 · BREAKING (op)** `UpdateSigner` now stages behind `adminTimelock` and
  requires proof-of-possession from the incoming key. New ops `ApplySigner`
  (permissionless) and `CancelSigner` (admin). Exits 458, 459.
- **V7-31 · BREAKING (deploy + content)** every minted URI carried NUL bytes and
  the collection carried the wrong TEP-64 tag. New builders `uriSuffixCell`,
  `offchainContentCell`, `uriPrefixCell`; the chain now refuses non-URI content
  with exit 460. **Redeploy scripts must be updated before mining the vanity
  address.**
- **V7-32** `normalizeEmojiName` now enforces `MAX_NAME_BYTES` and
  `MAX_EMOJI_COUNT` (`too_long`, `too_many_emoji`). Retracts V7-25's claim that
  canonicalisation left the byte budget untouched — it does not, for eight emoji.
- **V7-33** `adminTimelock()` / `adminTransferReadyAt()` reported the pre-decrease
  values. New getters `pendingAdminTimelock()`, `pendingSigner()`, `syncNonceOf()`.
- **V7-34** four stale statements inside the contract source, including a 5×
  error on the singles renewal rate in the header, and `priceRegister()` quoting
  a Common price for a single.

## Round 7 — the collection and the resolver

Twenty findings, all fixed. **606 tests, 39 suites.** Full write-up in
`docs/V7_FINDINGS.md` → *Round 7*. The four decisions that closed the first half:

- **R7-11 · handover.** `ChangeAdmin` / `SetMinter` / `SetRegistrar` on the
  collection and the resolver now stage behind the registrar's own fixed 48-hour
  timelock. A one-way `LockHandover` keeps deploy-time wiring instant, so the
  bootstrap does not cost 48 hours with a half-live system. The admin successor
  accepts from their own address (a typo'd handover can never complete); the
  minter/registrar apply is permissionless because a contract cannot sign.
- **R7-12 · no inherited time bombs.** Found while testing R7-11. `AcceptAdmin`
  now clears the sibling pending slot, so only the sitting admin's own staged
  changes can complete.
- **R7-1 · trapped resolver rent.** Decided by right-sizing `SYNC_VALUE`
  0.04 → 0.012 GRAM instead of adding the resolver's first send path. Trapped
  capital at registry capacity drops 1,297 → **383 GRAM**, the resolver keeps
  **zero** send instructions, and users pay **less** per registration.
- **V7-21c · policyHash.** The emoji table is now committed repo data
  (`wrappers/emoji-table.json`) rather than a runtime enumeration of the host, so
  a rule change can no longer leave the published hash byte-identical.
  `npm run check:table` fails CI on drift.

Exit codes for R7-8 and R7-11 were renumbered on the resolver so **410/411/412/413
mean the same thing on both contracts**.

### The second half — found by a coverage sweep, not by reading

Enumerating every handler and get method, then asking which are reachable from
TypeScript at all, turned up eight more. The gaps were mostly in the **harness**:

- **R7-13 · a referral could be paid to the payer.** The self-referral guard
  compared the referrer against `newOwner`, but the commitment binds
  `in.senderAddress` — so paying from wallet A and delivering to wallet B earned
  A the cut. Measured on a 20 GRAM name: **19.22 GRAM at the 5% default, 13.62
  GRAM at the 33% KOL ceiling.** A standing discount for anyone with two wallets.
  Invisible to every existing referral test, all of which used one wallet for all
  three roles. Fixed by also checking the payer.
- **R7-17 · partner payouts had no workchain guard**, while F-11 blocks exactly
  that for referrers and both use `PAY_FEES_SEPARATELY`. Four masterchain
  partners overdraw the per-sale reserve on every sale, silently. Now exit 461.
  `feeDestination` deliberately keeps no such restriction — that fee comes out of
  the withdrawn amount.
- **R7-15 · the collection constructor accepted what `SetRoyalty` and
  `SetContent` refuse.** A bad `SetContent` is repairable; a bad genesis is not.
- **R7-14 · `transferBody` was not TEP-62 conformant** (no Either bit, no
  `custom_payload`), so the shape a real marketplace sends had never been run
  through the contract. Two item handlers also had no builder that could reach
  them, leaving the item's `ERR_NOT_COLLECTION` guard untested.
- **R7-16 · the multi-resolver evidence was weaker than it read** — `stack(8)`
  swallowed the `454`s and ran 1, 2, 3, 3, and the extra "resolvers" were
  treasury wallets. Now three real resolvers, with O-5 and O-6 pinned as
  executable tests.
- **R7-18/19/20 ·** value boundaries at ±1 nanoton, a seeded invariant fuzz
  (24 seeds × 70 actions in the deep sweep, four seeds committed), and the
  handlers and getters that had nothing pointed at them.

New hashes — the vanity address must be re-mined:
`registrar F5D4D0AA207C59E5` · `collection 2FBE2C6ED0D326D6` ·
`item CE3DE1F68A52A34A` · `resolver 02157A1A024D71F1`.

## Round 9 — the zone walk, and the floor that was missing

Full write-up: `docs/ROUND9_FINDINGS.md`.

| ID | Finding | Severity | Test |
|---|---|---|---|
| R9-1 | `.emoji` did not resolve for any root-walking client (tonweb / OpenMask) | **High** | `R9ZoneWalk.spec.ts` |
| R9-2 | `assertCanonicalName` never checked a codepoint was an emoji at all | **High** | `R9NamespaceFloor.spec.ts` |

**R9-1.** Two client resolution models ship in production. Zone-table clients
(MyTonWallet, tonapi, Tonkeeper) strip the suffix and ask `"\0<label>\0"` — that
worked. Root-walking clients send the whole name, `"\0emoji\0<label>\0"`, and our
collection consumed only the leading self byte, handing `emoji\0<label>\0` to the
resolver, which returned not-found. Measured against mainnet bytecode
(`scripts/_rootbytes.ts`), the config-#4 root consumes `"\0ton"` — the self byte
**and its own zone label** — and leaves the separator. Ours now does the same with
`emoji`. Both models resolve to the same wallet.

The unfixable half, documented rather than patched: a `.ton` parent's
`dns_next_resolver` must point at the **resolver**, never the collection. An item
hands the remainder bare, and a pass-through stub cannot serve a bare label.

**R9-2.** Found while proving R9-1 could not collide with a registered name. The
test tried to register the literal string `emoji` expecting a throw, and got exit
0 — then a mint, then a wallet record, then a successful resolve. `paypal`,
`binance`, `wallet`, `аррӏе` and `abcdefg` did the same. The byte scan validated
UTF-8, blocked skin tones and 38 confusables and segmented the tier, and never
asked whether a codepoint was an emoji; anything below 0x80 decoded cleanly and
counted as a unit. Two lines from the comment claiming *"a compromised signer can
no more mint 🙁 than it can mint 👍🏽."*

Closed with a 41-range codepoint whitelist derived from the frozen emoji table
(2,077 admitted, 693 over the 1,384 strictly legal), plus a rule making the ASCII
keycap bases illegal without U+20E3 — which also closes V7-3 in TVM. Every one of
the 2,055 frozen units and every generated multi-unit name still passes, verified
through the new `checkName` get method against the shipped bytecode. Cost:
+0.0037 GRAM on the largest possible name.

`docs/ANTI_PHISHING.md` corrected: the enforcement split was 4/8 TVM-enforced and
is now 7/9, and its *"Non-emoji admitted: 0"* metric was true of the normalizer
and false of the chain.

New hashes — the vanity address must be re-mined **again**:
`registrar B584B121BCF8F275` · `collection DC7A1A5440C7EAFF` ·
`item 3FF8D685D50E6310` · `resolver 80F5745235B51CAD`.

### R9-3 — a keycap `#` truncated its own metadata URI, onto another name

Found while specifying the Vercel pipeline. The NFT metadata URI is composed on
chain as `<commonContent><individualContent>` and is immutable per item, and the
suffix is the name's raw UTF-8. That is fine for every byte a client escapes
automatically — and wrong for `#`, which is not an unsafe character but a
**structural delimiter**. `#️⃣` is `U+0023 U+FE0F U+20E3`, and the `#` is an RGI
keycap base, so R9-2's whitelist admits it correctly.

| name | composed URI | origin receives |
|---|---|---|
| `#️⃣` | `…/item/#️⃣` | `/item/` |
| `🚀#️⃣` | `…/item/🚀#️⃣` | `/item/🚀` — **a different, real name** |

The second row is a metadata **collision**, not a 404. Closed by percent-encoding
`#` and `?` in `uriSuffixCell()` and refusing both raw in `assertUriSuffix`
(exit 460), so the broken form is unrepresentable rather than discouraged.
Encoding the whole name was never available — 111 bytes becomes 2,664 bits
against a 1,023-bit cell. Worst case `#️⃣`×7 goes 49 → 63 bytes.

`tests/R9UriIntegrity.spec.ts` (14) drives all 2,055 frozen units through a real
URL parser: zero delimiter leaks, zero round-trip failures. Registrar moves to
`EF9E0EB6148CC87D`. Spec: `docs/VERCEL_NFT_PIPELINE.md`.

## R14 batch 2 — the design-level round (2026-08-05)

Seven fixes, each with a regression pin in `tests/R14Batch2Fixes.spec.ts` stating
the number it produced before the change.

| ID | Finding | Severity | Fix |
|---|---|---|---|
| R14-1 | The attestation bound `(nameHash, emojiCount, contentHash, sigValidUntil, policyHash, registrar)` but **not the issuance path**, so one signature was valid on `Reveal`, `StartAuction`, `AdminMint` and `AdminImport` alike. An `AdminImport` attestation — generated in bulk for a whole migration and handed to a script — was spendable in a public `Reveal`. | **High, exploitable** | 8-bit purpose in the domain cell |
| R14-2 | A commitment is 2 cells of account state (a NAME's worth) at 0.02 GRAM against a name's 1.5 — a 75× discount on the finite resource. ~721 GRAM filled the account to TON's 65,536-cell ceiling, after which every state write aborts in the ACTION phase (code 50) while `totalNames()` never moves. `SweepCommitment` existed, was permissionless and paid nothing. | **High, availability** | 0.02 → 0.05 floor, 0.02 sweep bounty funded by the swept deposit, and a refund for the lost sweep race |
| R14-3 | Two registry↔NFT divergences with no repair op: a mint that never landed, and R13X-2's nonce-0 admin mint. | **High** | `AdoptItem` (0x29), permissionless, guarded on the item by a nonce mismatch |
| R14-4 | `AdminImport` carried neither `syncNonce` nor `isReserved`, so a migration permanently divorced every previously-transferred name from its NFT and released every reserved single into the market. | **High, migration** | both fields carried; runbook re-ordered to import **before** the minter cutover |
| R14-5 | `SettleAuction` verified nothing — a lot could mint months later under a policy that had been superseded and locked. | Medium | the lot carries the policy it was listed under; settle refuses and refunds the winner if it moved |
| R14-6 | A holder could store a `dns_next_resolver` record on their own name and point a naive client in a circle. | Medium | the item refuses that category; the client refuses an over-claimed `resolved_bits` and detects cycles |
| R14-7 | `SetRoyalty` was the last instant, retroactive setter and was not covered by `LockHandover`. | Medium | staged behind the 48h timelock, `ApplyRoyalty`/`CancelRoyalty`, cleared by `AcceptAdmin` |
| R14-8 | `normalizationPolicyHash` committed to the frozen table (an INPUT) and not to what the normalizer DOES with it. | Medium | behavioural witness folded into `policyHash()` |

Hashes: registrar `B2DEDFE58C63CEB3` → `65362CC1A09E964A`, collection
`96B8D5989981D5E2` → `B3E08C1446F9ED34`, item `AE09D3B8E0FA7796` →
`B84142402B8A297C`, resolver unchanged at `80F5745235B51CAD`. **The item moved,
so every item address moved — re-mine the vanity salt before the first mint.**

## R14 batch 1 — value safety, the floor, and the reserve (2026-08-05)

Applied on top of batch 2. Sixteen fixes, each with a regression pin in
`tests/R14Batch1Fixes.spec.ts` (52 tests) stating the number it produced before
the change. Every value-safety pin sends from a **bounce-stripped** wallet and
asserts the money came back, not merely that the exit code moved.

| ID | Finding | Severity | Measured before |
|---|---|---|---|
| R14B1-1 | `Commit`'s min-value and duplicate-commitment guards still threw. The only op a user can fire twice **by accident**. | **High, value** | double tap at 0.15 GRAM → exit 417, **0 returned** |
| R14B1-2 | `SweepCommitment`'s "not yet expired" arm still threw. R14-2 made sweeping a paid race; this is that race one block early. | Medium, value | 0.02 GRAM in, 0 back |
| R14B1-3 | `ApplySigner`'s "nothing staged" arm still threw, and the op is **permissionless by design**, so competing keepers are the expected caller. | Medium, value | **0.998943 of 1.0 GRAM kept** |
| R14B1-4 | `Reveal`'s four leading parameter guards (412/427/435/404) ran before everything and threw with the payment aboard. | **High, value** | 427 on a non-bounceable 0.0822 GRAM → **0.082054799 kept**; over 99 GRAM at a 100 GRAM quote |
| R14B1-5 | `assertCanonicalName` / `assertUriSuffix` ran **before** the funding check, so a name the SIGNER signed and the on-chain floor rejects carried the full price. | **High, value** | **30.10 of 30.10 GRAM kept** |
| R14B1-6 | The keycap rule was one-directional: a base must be followed by U+20E3, but U+20E3 need not follow a base. | Medium-High | `1F680 20E3`, `2764 FE0F 20E3`, `0030 20E3 20E3` all accepted at 1 unit |
| R14B1-7 | R9-7 bounded overlongs and surrogates and not the top: `F5`–`F7` leads and `F4 90..BF` decode above U+10FFFF. | Medium | `emojiUnitsOf` said **1 emoji** for all six probes while `checkName` said 462 |
| R14B1-8 | `checkName` blessed the empty name, any 0-unit string, `emojiCount > 7`, and names whose **encoded** URI suffix cannot be built. | Medium | R11-4 documented 135 encoded bytes; the real maximum was **165** |
| R14B1-9 | `AcceptAdminTransfer` cleared a *staged* timelock decrease (R9-6) but could not see one that had already landed. `ADMIN_TIMELOCK_FLOOR` is 0. | **High, governance** | successor inherited **0**; the V7-30 seizure ran in two messages at 0 elapsed |
| R14B1-10 | `UpdateSigner` called `applyPendingTimelock(mutate …)`, so an op unrelated to the timelock **committed** a matured decrease. | **High, governance** | `pendingTimelockAt 1800172800 → 0` while `SetAdminTimelock` correctly returned 420 |
| R14B1-11 | `LockNormalizationPolicy` could freeze `normalizationPolicyHash` at **0** — the documented "not yet published" sentinel — permanently. | Medium | exit 0, unrecoverable without a redeploy |
| R14B1-12 | `CancelResolver` was the only `Cancel*` on the collection without a "nothing pending" guard. | Low | exit 0 and a storage write on an empty slot |
| R14B1-13 | A TEP-62 `transfer` body ending right after `forward_amount` was accepted. | Medium-High, conformance | **exit 0, ownership moved**, `ownership_assigned` carried 0 bits / 0 refs |
| R14B1-14 | `opsReserve` did not scale with state (R11-3, quantified). Flat 0.05 GRAM in the shipping zero-resolver config. | **High, solvency** | R11-3's "~1,700 name" crossing is really **253**; at 10,000 names the account **FREEZES on day 56**, at 32,000 on **day 21**, and a later 50 GRAM top-up did not revive it |
| R14B1-15 | `REGISTER_COMPUTE_PER_BYTE` claimed a 1.24× margin. | Medium | measured marginal **0.001594 GRAM/byte** — a **0.4%** margin; the payout fan-out's ~12,400 gas was never budgeted |
| R14B1-16 | Nothing bounded `sigValidUntil` from above; the wrapper default was `4102444800`. Closes **O-8**. | **High** | a **73-year bearer credential**: a signature harvested from a *successful* reveal re-registered the same name a year later, signer never contacted |

**What changed, in one line each.** The five throwing guards became
`refundAndStop(...) + return` (all sit before `saveStorage`); `assertCanonicalName`
and `assertUriSuffix` were split into non-throwing `checkCanonicalName` /
`checkUriSuffix` twins with the old names kept as two-line re-throwing shims, so
`AdminMint`, `AdminImport`, `StartAuction` and the `checkName` getter are
byte-for-byte unchanged and only `Reveal` refunds; `verify-scan.mjs` re-points its
byte-scan parse at `fun checkCanonicalName`; the keycap obligation is tracked in
both directions; both UTF-8 decoders gained `cp <= 0x10FFFF`; `checkName` gained
the tier bounds **after** the floor walk (so `checkName('tonkeeper', 9)` still
answers 462, not 435) plus an encoded-suffix cell bound; `AcceptAdminTransfer`
resets to `DEFAULT_ADMIN_TIMELOCK` (172800); `UpdateSigner` reads the effective
timelock without persisting it; `LockNormalizationPolicy` asserts a published
hash (new code **466**); `CancelResolver` asserts 412; the item asserts **708**
on a payload-less transfer; the reserve gains `totalNames * 1,600,000`, wired
identically through `WithdrawFees`, `freeBalance()` and R14-2's sweep clamp; the
register budget goes 20,000,000 → 30,000,000 flat and 1,600,000 → 2,000,000 per
byte; and `MAX_SIG_WINDOW` = 3600 bounds all four signature-verifying paths.

`CHECK_NAME_ERRORS` grows to `{412, 435, 440, 450, 451, 456, 457, 460, 462, 463}`
everywhere it appears under `integration/`.

**Wrapper and test consequence.** `signAttestationV2`'s `sigValidUntil` default is
now `defaultSigValidUntil()`, resolved from a settable `setAttestationClock` that
`deployStack` points at the chain it creates; `attestedSigValidUntil()` lets a
body echo the window its signature committed to; `sigUntil(bc?)` in
`tests/_fixture.ts` takes an optional chain. 220 call sites carried the literal
`4102444800`. **A suite that builds a second stack and then signs for the first
will get 425 and needs `sigUntil(bc)`** — the clock tracks only the most recently
deployed stack.

Hashes: registrar `65362CC1A09E964A` → `6F732039BAD49113`, collection
`B3E08C1446F9ED34` → `7CF94061444275C5`, item `B84142402B8A297C` →
`BC2C3326515DD0BE`, resolver unchanged at `80F5745235B51CAD`. **The item moved
again, so every item address moved — re-mine the vanity salt before the first
mint.**

## Still open

`docs/V7_FINDINGS.md` → **Still open** is the full, itemised list (O-1 … O-17,
plus documentation drift and tooling limits). The short version:

- **Paid third-party audit — before mainnet, not after.**
- Freeze §5.1 and pull `LockNormalizationPolicy()`.
- Admin → multisig for `AdminMint`, `AdminImport`, `StartAuction`, `SetPartner`,
  `MakePermanent`, `SetFirstYearPrice`.
- ~~The collection and the resolver have not been hardened the way the registrar
  has~~ — **closed in round 7** (O-1 … O-4). The remaining gap is operational,
  not structural: `LockHandover` must actually be pulled on both contracts once
  deploy-time wiring is verified, or the timelock never engages.
- Resolver set changes have no backfill and no teardown: a resolver added late
  serves nothing, a resolver removed serves stale owners forever (O-5, O-6).
- ~~Cap `sigValidUntil` on chain (O-8)~~ — **closed in R14 batch 1**:
  `MAX_SIG_WINDOW` is 3600 seconds, enforced on `Reveal` (refund) and on
  `StartAuction` / `AdminMint` / `AdminImport` (throw), and the wrapper's
  year-2100 default is gone. **R14-5 note:** `SettleAuction`
  deliberately does NOT re-check the expiry. The lot's window runs for up to 30
  days and does not start until the first bid, so a settle-time expiry check
  would make every real auction unsettleable and, since `CancelAuction` refuses a
  lot holding a bid, would strand the winner's escrow with no op able to release
  it. Settle binds the POLICY instead.
- Reverse contract × wipe-on-transfer has never been audited together.
- Two admin-controlled loops have no ceiling: `totalEscrowed()` walks all
  auctions on every withdrawal, `countResolvers()` walks all resolvers on every
  registration. Neither is attacker-reachable; document a working limit.
