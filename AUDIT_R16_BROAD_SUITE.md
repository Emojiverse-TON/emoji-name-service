# R16 — the broad suite round

Five independent specialists on the five surfaces, then **three adversarial
verifiers in clean workspaces whose brief was to refute** — including one whose
only job was to kill the round's single HIGH candidate, because that rating was
the gate on whether this project proceeds to a live-network test.

**131 new tests / 8 spec folders, all green, all additive** under
`audit/round16/`. Nothing in `contracts/`, `wrappers/`, `tests/` or `scripts/`
was modified.

**Baseline re-verified on this build:** `npm run build` reproduces all four
pinned hashes; `npm run typecheck`, `npm run verify:scan` and
`npm run check:table` exit 0; the suite is **78 files / 1,403 tests green**
(24m32s).

| contract | hash (audited build) | after the R16 fixes |
|---|---|---|
| `emoji_registrar_v4.tolk` | `BBE1E98F85E9A0D4` | **`AB78CC6F292C47DB`** (R16-1 + R16-2) |
| `emoji_nft_collection.tolk` | `7CF94061444275C5` | **`A275977FCAA5ADCE`** (R16-2 relay) |
| `emoji_nft_item.tolk` | `BC2C3326515DD0BE` | **`328EAD3576E03664`** (R16-2 gate) |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` | `80F5745235B51CAD` (untouched) |

> **The item hash moved, so every item address moved and the collection vanity
> salt must be re-mined before the first mainnet mint.** See the fix log at the
> end of this document.

> **R15's eleven findings are still open in this build.** R16 does not restate
> them. `CLEANUP_R15.md` was cleanup only — verified directly: `AdminImport`
> still passes `msg.syncNonce` through unbounded (R15-1).

---

## Verdict

**No CRITICAL. No HIGH that survived refutation.**

One finding was escalated to HIGH by an independent severity assessor and then
brought back to MEDIUM by a dedicated refuter who found the gate the escalation
missed. That disagreement is reported in full below rather than resolved
silently, because the mitigation it rests on is an **operator action, not a code
property** — and in any window where that action has not been taken, HIGH is the
correct reading.

| # | finding | severity |
|---|---|---|
| R16-1 | `SettleAuction`'s policy-abort refund can silently destroy a four-figure escrowed bid | **MEDIUM** (HIGH while policy unlocked) |
| R16-2 | An authoritative `UpdateExpiry` resurrects a lapsed holder's DNS records on a re-issued name | **MEDIUM** |
| R16-3 | `AddResolver` is missing the basechain guard its three siblings have | LOW |
| R16-4 | `AskTransfer` lets a large `forward_payload` eat the item's rent floor | LOW |
| R16-5 | `AdoptItem` does not carry `isReserved`, so a repair can lock a buyer's NFT | LOW |
| R16-6 | `SetCommitTiming` retroactively expires live commitments and pays a stranger to delete them | LOW |
| R16-7 | `StartAuction` is the only attestation path with no funding assert | LOW |
| R16-8 | `matchEmojiZone` rejects an uppercase suffix | LOW |
| R16-9 | `normalization.ts` cannot be loaded by a production install | LOW |
| R16-10 | Preflight passes 31/31 with the normalization policy never published or locked | LOW |
| R16-11 | The published attestation preimage is missing the R14-1 purpose byte | LOW |
| R16-12 | The wrapper's attestation clock is module-global | LOW |
| R16-13..18 | six INFORMATIONAL items (getter type, doc drift, error-code ordering) | INFO |

---

## R16-1 — `SettleAuction`'s abort refund has no clamp and carries `IGNORE_ERRORS`, so a short float destroys the whole bid — MEDIUM

**What.** `contracts/emoji_registrar_v4.tolk` ~3529. When `SettleAuction` finds
the lot invalid, it deletes the lot and refunds the high bidder. That send is the
**only escrow release in the contract with no `spare` clamp**, it carries
`IGNORE_ERRORS`, and it fires *after* `st.auctions.delete()`. The structurally
identical outbid refund in `PlaceBid`, 100 lines above, *does* clamp to
`balance − MIN_STORAGE` (F-1). If the balance is short at that instant the action
is skipped, the lot is gone, escrow accounting goes to zero, and the winner gets
nothing — with `exit 0`, `aborted=false`, `actionPhase.success=true`.

**Measured** (`audit/round16/refute-high/P3_drop.spec.ts`, `P6_clean_operator.spec.ts`,
mainnet fee schedule, real funded treasuries, no `setBalance` poking):

```
exit=0 aborted=false actionPhase.success=true actionCode=0
totalActions=1 skippedActions=1
winner owed 1,720.109967782 GRAM    received 0.000000000
lot deleted, totalEscrowedBids -> 0, re-settle -> 429
freeBalance() -0.8777 -> +1,719.824242296
WithdrawFees -> feeDestination paid 1,719.823842296 GRAM, exit 0
```

The escrow the 449 guard exists to protect becomes admin-withdrawable float in
one message. Threshold bisected independently by both verifiers: slack
**−0.043593886 → paid in full**, slack **−0.048593886 → paid 0**. A 5 mGRAM float
difference decides a 3,576 GRAM payment.

**How the float goes short.** `auc.highBidder` is user-supplied and has **no
basechain guard**, unlike the referrer payout (F-11) and `payPartner` (R7-17).
A masterchain bidder makes each outbid refund cost the registrar **0.0141736 vs
0.0045736 — 3.10×**. `AUCTION_OPS_RESERVE` = 0.5 GRAM/lot was sized as "~100
outbid cycles"; that is the basechain number, and masterchain buys **35**. The
reserve is also one shared pool across lots, and `StartAuction` asserts no
minimum value, so it is a withdrawal *restriction* on money that need never have
been deposited. Measured on a clean operator who lists at 0.5, takes the first
bid, then withdraws exactly `freeBalance()` per the runbook: 65 masterchain
cycles still eat the protection (slack −0.3194 against a 3,575.99 hammer).

**The disagreement, in full.** The severity assessor rated this HIGH: real escrow,
silently destroyed, no bounce, no event, nothing the winner can observe, and a
stated invariant (V7-16 / F-1b, "the only shape that cannot strand a bid")
broken. The refuter agreed with every structural claim and reproduced the drop
independently — then found the gate:

- The `!freeS` door is **dead**. All five `names` writers were enumerated and
  driven against a live bidded lot over a lapsed record: `RenewName` 408,
  `MakePermanent` 408, `AdminMint` 428, `AdminImport` 405/428, `Reveal` 427,
  `CancelAuction` 431. Already pinned by `tests/R13BlackhatValue.spec.ts` H1.
- The `!okPolicyS` door is the **only** one, and only `SetNormalizationPolicy`
  opens it. After `LockNormalizationPolicy()` it throws **438 forever** — the
  branch is permanently unreachable.
- `docs/LAUNCH_READINESS.md` step 5 pulls that lock **before** step 8 opens
  registration; `PRIVATE_NETWORK_TESTING.md` step 5 and `LOCALNET_STEPS.md` agree.

So on the documented launch sequence the branch is welded shut before the public
can bid. **That is why this is MEDIUM.** Two things keep it on the list at
MEDIUM rather than lower: `LockNormalizationPolicy` is item 1 of STATUS.md's
"MUST do before mainnet" and is *not yet done*; and `tests/R14Batch2Fixes.spec.ts`
E2 performs `SetNormalizationPolicy` + `Lock` **with a bidded lot live**, so the
exact sequence is one the project has written down as normal. The actor who
profits is the admin — it converts bidder escrow into float that 449 otherwise
refuses.

**Not already pinned.** `R14Batch2Fixes.spec.ts` E2 runs this exact path with a
*healthy* float and asserts ≥299.999 of 300 back. `tests/R10RefundBlackhat.spec.ts`
is the dedicated "skipped refund = confiscation" file and asserts `skipped==0` on
ten paths — never this one, never at a deficit. R13-2 is the same class on the
reveal path, found and fixed; the abort refund was not revisited.

**Fix — one line, copied from the sibling send 100 lines above:**

```tolk
val spareS = (contract.getOriginalBalance() as int) - MIN_STORAGE;
val refundS = (auc.highBid as int) > spareS ? spareS : (auc.highBid as int);
if (refundS > 0) { createMessage({ ... value: refundS as coins ... }).send(...); }
```

`getOriginalBalance()` there already includes the settle's own value, so the send
can no longer fail: a total loss becomes a ≤0.05 GRAM shortfall. Separately, and
cheaply, refuse a non-basechain `auc.highBidder` in `PlaceBid` — that removes the
deficit itself and keeps the invariant "an accepted bid is always refundable at
basechain cost."

---

## R16-2 — an authoritative `UpdateExpiry` resurrects a lapsed holder's records on a name someone else now owns — MEDIUM

**What.** R12-1-FIX exempts *minter-originated* `UpdateExpiry` from the item's
record wipe, on the stated ground that "the registrar refuses to originate an
extension on a lapsed name, so an authoritative extension is never a
resurrection." That is true only while the registry and the item agree about
*which issuance* is live. When they have diverged — the registrar re-issued the
name to a new owner but the mint never landed — any authoritative extension
writes the **new** owner's expiry onto the **old** owner's item, flipping
`isWithinGrace()` back to true and re-arming the old owner's DNS records.

**Measured** (`audit/round16/verify-dns/R16D1_refute.spec.ts`, rebuilt from
scratch in the *production* posture — `LockHandover` pulled, both minter moves
staged 48h + permissionless `ApplyMinter`, no bootstrap shortcut):

```
bob's Reveal: registrar exit 0, bob paid 20.285498 GRAM
  names  = bob,   nonce 2, exp 1871021060
  item   = alice, nonce 1, exp 1831536120, 1 record, inGrace=false
before: full walk from the real config-#4 root -> resolved_bits=0   (fails SAFE)
one permissionless message, 0.120358 GRAM: registrar 0, collection 0, item 0
after:  item inGrace false -> true, records=1, owner still ALICE
  >>> the name resolves to ALICE's wallet, for a name BOB paid 20.29 GRAM for
also: alice's AskTransfer goes 410 -> 0 — she can sell an NFT bob will adopt away
```

The walk was performed with unmodified `wrappers/tonDnsClient.ts` across five
hops through **mainnet `.ton` bytecode**, in the shipped launch wiring
(`emojiverse.ton → the collection`). The registrar's record never participates in
resolution; the collection routes on `sha256(label)` alone.

**The finder blamed `PushTerm`. The verifier found that is the cheapest door, not
the only one** — `RenewName` emits the identical authoritative
`UpdateExpiryReqFwd`, and so does `MakePermanent`. Measured: bob renewing *his
own* name, with no attacker anywhere in the loop, makes it resolve to alice.

**Precondition.** The collection admin must move `minter` off the registrar and
later back, with issuance open across the window, *and* a post-grace
re-registration must land inside it. `numYears >= 1` and `GRACE = 90d`, so no
name can enter this cohort until **455 days** after its first registration —
structurally impossible during launch or any near-term live-network test. Not
attacker-reachable; `MIGRATION_RUNBOOK.md` Phase A freezes issuance before
touching anything. But the project's own `AUDIT_R13_FINAL.md:88` calls both
R13X-1 triggers "operational rather than adversarial, and both real."

**Not already pinned.** `tests/R13XFixes.spec.ts` X1a–X1g cover this heal, and
**all of them use a single owner throughout** — X1b asserts `recordCount === 1`
after the heal as a *feature*. The owner-changed cohort has never been executed.
`AdoptItem` fully repairs it (0.20 GRAM, permissionless, wipes and rebinds) but
nothing fires it automatically, no shipped tool checks registry↔item divergence,
and **bob's own renewal re-arms it**.

**Fix.** Carry the registry record's `syncNonce` down the `UpdateExpiry` chain and
gate the exemption on it matching the item's own — the nonce is the only fact that
separates "stale term, same holder" from "not this issuance at all", and
`AdoptItem` already carries exactly that nonce for exactly that reason. One
expression in `emoji_nft_item.tolk:564`:

```tolk
val trusted = msg.authoritative && msg.syncNonce == storage.syncNonce;
if (!trusted && !storage.isWithinGrace()) { storage.records = null; storage.recordCount = 0; }
```

plus the field on `UpdateExpiryReqFwd` and its three senders. A pure tightening:
in-step items and the R12-1-FIX last-seconds-of-grace renewal are unaffected.
**If a wire change is unacceptable before launch, the stopgap is process only:**
the runbook must say *AdoptItem first, PushTerm never* on any name whose
`syncNonceOf` differs from the item's, plus a divergence check in
`scripts/ops-check.ts`.

---

## The LOW findings

**R16-3 — `AddResolver` has no basechain guard.** The fourth member of a family
whose other three (`payReferrer` F-11, `payPartner` R7-17, and by implication
`PlaceBid`) all got one. A masterchain resolver's ~25× forward fee is paid out of
the registrar's float on every registration, renewal, settle and relay, while
`opsBudgetRegister` charges the buyer a flat `SYNC_VALUE` regardless. Measured at
R13-1's worst case: registrar net `0.162799927` basechain vs `0.112371127`
masterchain. **R13-1's "every tier at its floor is positive" property survives** —
this is the pattern's missing member, not a value bug. `LAUNCH_READINESS` says
`AddResolver` — NEVER, and preflight D-1 is FAIL-severity. One line, mirroring
`SetPartner`.

**R16-4 — a large `forward_payload` eats the item's rent floor.** `AskTransfer`'s
`ownership_assigned` is `PAY_FEES_SEPARATELY`, so the item pays a fee sized by an
unbounded payload, *before* `reserveGramsOnBalance(ITEM_MIN_STORAGE, AT_MOST)` —
and `AT_MOST` clamps rather than guarantees. Measured: a **successful** transfer
leaving the item at `0.0037332` GRAM against a 0.05 floor, with the TEP-62
`excesses` message silently dropped. The finder called this self-griefing; the
verifier corrected that — the harmed party is the **buyer**, and a marketplace
relaying the seller's transfer produces the same. But the verifier also refuted
escalation on measurement: rent is 0.00214 GRAM/yr so that balance is **636 days**
not 62; the account stays *active* at zero balance through +20y; **any ordinary
`RenewName` refills it** (measured 0.0037 → 0.0505) and a non-permanent name must
be renewed yearly; a permanent single clamps to exactly 0.05 with no starvation;
a 0.05 top-up from anyone repairs it; and at ≥280 payload cells the action phase
reverts the whole transfer, so the seller cannot leave the item at zero.
Three statements in the repo are measurably false in this state, including R15's
"the item never breaches its rent floor". Fix: make the reserve exact and first,
so the *excesses* message shrinks instead of the rent.

**R16-5 — `AdoptItem` does not carry `isReserved`.** The repair restores `owner`,
`expiresAt`, `emojiCount` and `syncNonce` but leaves `isReserved`, which is the
item's transferability. Measured: a paying registry holder ends up on an item
somebody first-inited as reserved, cannot ever move their NFT (403), and a replay
is 421. Recoverable only by a collection-admin re-mint that destroys content and
records. Needs two operator errors in a specific order. Not the R15 refuted
"`MakePermanent` on a reserved single" — there 403 is the point; here the flag
lands on a public holder who never had a reserved name.

**R16-6 — `SetCommitTiming` is retroactive.** `commitMaxAge` is evaluated at read
time, so lowering it inside the contract's own bounds instantly invalidates every
older commitment *and* makes it sweepable — a sweep bot then collects the bounty
out of the victim's own deposit. Measured: reveal 0 → 415, stranger sweeps, freed.
No grandfathering, no signal, no getter that warns.

**R16-7 — `StartAuction` has no funding assert.** R10-2 added one to `AdminMint`
and `AdminImport` precisely so an under-funded call is a legible refusal rather
than an out-of-gas abort; `StartAuction` runs the per-byte name walk with no guard.
Measured at mainnet gas: `exit=-14`, no lot, value not returned, against
`AdminMint`'s clean 406.

**R16-8 — `matchEmojiZone` rejects an uppercase suffix.** `integration/emojiZone.ts`
gates every client lookup and its own doc says "a false reject is a name that
silently will not resolve" — then only `.trim()`s. `🚀🌙.EMOJI`, `🚀🌙.Emoji`,
`🚀🌙.emojiverse.TON` and a trailing dot all return `null`. DNS labels are
case-insensitive and every `.ton` client folds case first.

**R16-9 — `normalization.ts` cannot load in production.** It statically imports
`unicode-emoji-json`, declared **only in `devDependencies`**. Any
`npm install --omit=dev` signer deployment fails at module load. Verified there is
**no degraded path** — ESM static import fails atomically, nothing wraps it, and
the symbol's only consumer (`emojiTableFingerprint`) was displaced from
`policyHash()` by V7-21c, so it is dead weight. Fails loudly, costs a deploy.

**R16-10 — preflight cannot see the normalization policy.** `DeployedConfig` has
no `policyHash` field, so none of the 31 checks reads `normalizationPolicy()`.
Measured: **31/31, 0 FAIL, 0 warn with the policy hash still 0 and unlocked**, and
a name mints under it exit 0. Also passes clean when locked to a *wrong* digest,
which is then permanent (438). `LAUNCH_READINESS` step 1 requires 31/31; steps 3
and 5 publish and lock, and nothing re-gates before step 8 opens registration.
This is the freeze the whole design rests on.

**R16-11 — the published attestation preimage is missing the purpose byte.**
R14-1 was a HIGH (one signature valid on all four doors), fixed in code and never
written down: **no document in the repo contains the string `ATT_PURPOSE`**.
`FRONTEND_TOUCHPOINTS` §11 publishes a preimage without `purpose:8` and shows a
six-argument call that silently defaults to `reveal`. Measured: a signer built
from the published page produces 402 on every path, and `MIGRATION_RUNBOOK`
phase C — where `AdminImport` attestations are generated in bulk — says nothing.
Fails closed; it is a 100%-broken signer and a stalled migration.

**R16-12 — the wrapper's attestation clock is module-global.** `signAttestationV2`
writes `_lastAttested` and every body builder defaults `sigValidUntil` to *the
most recent* signature's window. Sign A, sign B, build A's body → A ships B's
window. Measured 1s delta, signature no longer verifies. Invisible in the sandbox
because `bc.now` is frozen, which is why 1,403 tests never see it. Any concurrent
or batching signer hits it. Fix: return `{ signature, sigValidUntil }` together.

## INFORMATIONAL

- `get_nft_data` returns TVM `null` for `owner_address` instead of `addr_none`, on
  a permanently-`active` owner-less item that `AdoptItem` creates at a canonical
  `get_nft_address_by_index` address — a conformant TEP-62 reader throws.
- A **permanent** name issued in the deploy window can never get an item in either
  direction (adopt 405, every re-issuance 434, still 434 forty years on).
  Runbook line, not a code change.
- The item's 0.21 GRAM transfer floor appears in no integrator doc, and the
  refusal is a `throw` — a bounce-stripping wallet loses its whole attachment.
- `SetPermanentPrice` reports 444 where locked; V7-20 fixed exactly this on its
  twin `SetFirstYearPrice`. Its error constant's comment is also copy-pasted from
  `ERR_BAD_KOL_BPS`.
- `WithdrawFees.to` is decoded off the wire and discarded — the wrapper publishes
  `withdrawFeesBody(amount, to)` and the handler always uses `feeDestination`.
- `STATUS.md`'s F-5 must-do is stale (done by V7-29), and the real residual is a
  different property: the binding is on an **address**, and identical genesis
  yields an identical address, so the signer key — not the domain cell — is what
  separates deployments. Plus: R8-8's byte count is off by one,
  `collection_resolver()`'s docstring is false since R12, and
  `segment-reference.ts`'s header over-claims to be the chain's exact algorithm.

---

## Measured and found sound

This is where the confidence comes from.

- **The authority matrix is clean.** All **38** incoming registrar opcodes driven
  from a stranger against a state where each would otherwise succeed, storage cell
  hashed before and after. 26/26 admin ops → 401, `changed=false`. No odd one out.
  <br>*R21-I4: this claim is now a STANDING PIN rather than a one-shot measurement,
  and it had to be — R21's mutation campaign deleted the admin check from
  `SetNftCollection` and the entire 1,405-test `tests/**` suite stayed green,
  because all 87 `setNftCollectionBody` sends in `tests/` come from the admin. The
  claim lives in two places now, both inside `npm run ci`: `tests/RedTeam.spec.ts`
  RT-9 drives all 26 from a stranger and asserts 401 with the c4 hash unchanged, and
  `audit/round17/authz/A_registrar_matrix.spec.ts` does the wider 38-opcode sweep.
  Neither hand-lists the ops: both derive them from `contracts/emoji_registrar_v4.tolk`
  via `tests/_opcodes.ts`, so a 39th arm fails the coverage assertion by name instead
  of silently escaping. `M2` in the nightly mutation smoke keeps it honest.*
- **The attestation purpose byte is complete.** Exactly four consumers; the fifth
  signature check (`UpdateSigner`'s proof-of-possession) is a separate domain, a
  different cell shape and verifies against the *incoming* key, so it cannot cross.
  `sigValidUntil` bounded both ways on all four paths.
- **The lock and timelock lattices cannot be bypassed.** No handler writes back a
  stale config copy; `applyPendingTimelock` has one caller; a staged decrease
  cannot be laddered to beat the timelock in force; `AcceptAdminTransfer` clears
  everything staged.
- **Commit-reveal windows are exactly complementary at the second.** No second
  where a commitment is both revealable and sweepable, and none where it is
  neither. Commitment binding recomputes from `in.senderAddress` (413 on replay).
- **Escrow accounting is exact under a 120-step randomised lifecycle** at mainnet
  fees — 12 lots, 4 partners at the cap, interleaved start/bid/settle/cancel/
  commit/sweep/withdraw plus clock jumps. `totalEscrowedBids()` matched an
  independent model to the nanoton at every step; `balance ≥ escrow` never broke.
  **0 violations.**
- **Splits at the adversarial cap**: referrer *is* a partner, KOL 3300 + four
  partners at the 3000 combined cap, tier-7 name at the floor → 63.00% paid out,
  `sum(shares) ≤ price` holds, registrar ends +0.611 GRAM. R13-1 survives.
- **Bidding, lapse and settle boundaries to the second**: same-amount bid 432,
  `minNextBid−1` 432, bid at `endsAt` 430, anti-snipe extends by exactly 3599s,
  double settle 429, cancel on a bidded lot 431, renew at `expiry+GRACE−1` exit 0
  and at `+GRACE` 408 refunded.
- **Only one net-negative permissionless op exists in the whole system.** Every
  contract's float delta measured per op at mainnet fees: NFT transfer → registrar
  +0.114, collection **exactly 0.000000000**, `PushTerm` +0.0175, `AdoptItem`
  +0.0170, `Commit` +0.048, sweep net +0.028, every refused op exactly zero. The
  outbid leg is the sole drain — which is what makes R16-1's lever the real one.
- **Action-phase aborts on the item roll back atomically** — R15's named blind
  spot. At ≥2,200 payload cells: compute exit 0, `aborted=true`, action code 37,
  ownership does not move, records not wiped, zero notifications. No half state.
- **Wipe-on-transfer is exhaustive**, and the reverse-contract interaction
  STATUS.md flags as never audited holds: a wallet record planted one message
  before a sale is gone in the same transaction that moves ownership
  (`bits=8 record=present` → `bits=8 record=null`). A seller cannot leave a
  forward-verifiable claim behind. The one field not wiped is registrar-supplied.
- **TEP-81 conformance**: 15 subdomain shapes on the collection, 6 on the item —
  `bits ≤ n` and `bits % 8 == 0` in every case, every partial resolution carried
  `dns_next_resolver`, ragged slices throw 70. Category 0 *can* be made to start
  with the `dns_smc_address` tag; the R8-9 267-bit floor rejects it with 18 bits of
  structural margin.
- **Honest lifecycle resolution**: sale wipes, grace resolves at `expiry+1s` and
  `expiry+GRACE−1s`, **dark exactly at `expiry+GRACE`**, re-registration wipes.
  Unknown labels match production `.ton` bytecode exactly.
- **Forged `stateInit` is unreachable**; `itemCode` has no setter; index derivation
  is injective and the 111-byte cap keeps every router query ≤ 904 bits.
- **Normalization is deterministic and the chain agrees with it exhaustively.** All
  2,055 frozen units idempotent and NFC/NFD-stable; a full TS mirror of
  `checkCanonicalName` run over 1,855 units and **all 3,441,025 ordered pairs** —
  zero divergence.
  <br>*R21-I7: this claim IS runnable — it is
  `audit/round16/offchain/offchainTrust.spec.ts` "the on-chain segmenter agrees with
  the normalizer on every unit and every pair", which asserts `pairs === 1855*1855`
  and `divergences === []`. Until R21 it had never executed: the file read its repo
  root from a hardcoded `/home/claude/audit/emoji-ns-backend` and died at collection,
  and no CI step ran `audit/**` anyway. Both fixed; it is in `npm run ci` now.
  <br>R21-I10: it very nearly was not. The quarantine list was generated from a
  results file taken BEFORE the repair in the same round, so this file — the only
  runnable home of the 3,441,025-pair claim — was excluded from the gate while this
  paragraph said it was in it. Re-verify a file's current state before quarantining
  it; `npm run ci:quarantine` runs nightly to catch the drift.* All 1,384 reachable codepoints admitted by
  `isNamespaceCodepoint`. Blocked-confusable lists match byte-for-byte both ways.
  An exhaustive 2-component ZWJ search (1,438 codepoints, Unicode 17.0) finds
  exactly one RGI sequence outside the frozen table — `😶‍🌫️`, the deliberate R8-10
  exclusion. Depth-3 and depth-4: zero.
- **Wrapper ↔ contract serialization is clean.** Every `struct (0x…)` layout lifted
  from the `.tolk` sources and round-tripped against **all 74 body builders** (71 at
  R16), both Maybe-branches where one exists. Zero leftover bits, zero leftover refs,
  all values recovered, all opcode tables match.
  <br>*R21-I7: "all N body builders" was not checked by anything. The file
  (`audit/round16/offchain/wireRoundTrip.spec.ts`) had never run — dead repo-root path,
  plus no CI step for `audit/**` — and its only exhaustiveness assertion was
  `structNames.length > 50`, which is a statement about the struct EXTRACTOR and would
  pass with 51 of 71 builders untested. It now DERIVES the builder set from the wrapper
  modules' exports and fails by name on any that is not round-tripped. Running it for
  the first time found the count is 74 and that exactly one — `registerStubBody` — was
  covered by nothing; it is covered now (`mock_registrar.tolk` added to the struct
  extractor's file list). **74 exported, 0 uncovered.**
- **Compiler pinning is sound.** `@ton/tolk-js` pinned exactly at `1.4.2` with
  lockfile integrity, and `tests/R13LocalnetRehearsal.spec.ts` pins all four build
  hashes, so no bytecode movement can land silently.

## Supply chain

`npm audit`: 6 vulnerabilities (1 critical, 2 high, 3 moderate). **None reachable
in build, test or deploy.**

| package | sev | reachable? |
|---|---|---|
| `vitest` ≤3.2.5 | critical | **No** — the advisory requires the Vitest UI server; `package.json` runs `vitest run`, no `--ui`, no `api` in config |
| `vite`, `esbuild`, `@vitest/mocker`, `vite-node` | high/moderate | **No** — dev-server only, never started |
| `fast-uri` 3.0.0–3.1.4 | high | The **only one in the production tree**, via `@ton/sandbox → table → ajv`. It is there only because `@ton/sandbox` is in `dependencies`; nothing under `wrappers/` imports it. Moving it to `devDependencies` empties the production audit entirely. |

`unicode-emoji-json` is the one dependency whose *contents* feed a frozen artifact
and the one with a floating range (`^0.9.0`) — see R16-9 and the freeze-script
note.

---

## Suggested order of work

1. **R16-1's clamp** — one line, no storage change, and it restores the V7-16 /
   F-1b invariant the contract claims. Do this before any auction runs anywhere.
2. **R16-3 and the `PlaceBid` basechain guard** — one line each, same family,
   removes R16-1's deficit at the source.
3. **R16-11 and R16-9** — the signer is the deepest trust assumption and both of
   these break a from-scratch signer deployment. Pure doc + packaging.
4. **R16-2's nonce gate** — a wire change, so it needs a build; but the process
   stopgap (*AdoptItem first, PushTerm never* on a diverged name, plus an
   `ops-check.ts` divergence check) covers the window.
5. **R16-10** — two preflight checks, and it guards the freeze everything derives
   from.
6. The remaining LOWs and the INFORMATIONAL doc set at leisure.

---

# Fix log — R16-1 and R16-2 applied

Both MEDIUMs were fixed after the report above was written. The report body is
left as it was measured, so the "before" evidence stays readable.

## What changed

| file | change |
|---|---|
| `contracts/emoji_registrar_v4.tolk` | R16-1: `SettleAuction`'s policy-abort refund now clamps to `getOriginalBalance() - MIN_STORAGE`, mirroring F-1's outbid clamp 100 lines above. R16-2: `syncNonce: uint32` added to `UpdateExpiryReqFwd` and filled from the registry record at all three senders (`RenewName`, `MakePermanent`, `PushTerm`). |
| `contracts/emoji_nft_collection.tolk` | R16-2: `syncNonce` added to `UpdateExpiryReq` and `UpdateExpiryFwd`; the collection is a pure relay and does not rule on it. |
| `contracts/emoji_nft_item.tolk` | R16-2: the R12-1-FIX wipe exemption is now gated on `msg.authoritative && msg.syncNonce == storage.syncNonce`. |
| `wrappers/EmojiNft.ts` | `updateExpiryBody` and `itemUpdateExpiryBody` carry the new field, defaulting to `0` for the same conservative reason `authoritative` defaults to `false`. |
| `tests/R12ItemRecordsAdversarial.spec.ts` | four hand-built `UpdateExpiryReq` bodies gained the trailing field. |
| `tests/R10WireFormat.spec.ts` | the `0x3c81aa02` shape catalogue updated, with the reason the field appears on all four shapes. |
| `tests/R13LocalnetRehearsal.spec.ts` | the four build-hash pins updated. |
| `README_BACKEND.md`, `docs/LAUNCH_READINESS.md` | hash tables updated with the re-mining warning. |

## Measured after the fix

**R16-1** — same deficit, same policy roll, same settle at the documented 0.05
GRAM floor:

```
settle: exit=0 aborted=false actionSuccess=true actionCode=0
        totalActions=1 skippedActions=0          <- was 1
hammer      1720.109967782 GRAM
winner paid 1719.833159096 GRAM
>>> SHORTFALL 0.276808686 GRAM                   <- was 1720.109967782, the whole bid
freeBalance() -0.831608686 -> -0.009450000       <- was a +1720.655803382 jump
WithdrawFees(hammer) -> 449, payout 0.000000000  <- the till stays shut
```

The shortfall is exactly `-slackAtSettle` to the nanoton, which is the clamp
behaving as designed: it pays what is payable and no longer silently pays
nothing. **It is bounded by the deficit, not by the bid.** Note this is a
shortfall, not zero — the deficit itself is R13-3's ground, and the cheap
follow-up remains a basechain guard on `auc.highBidder` in `PlaceBid`, which
removes the deficit at source.

**R16-2** — the diverged state, all three doors:

```
diverged: item nonce 1 vs registry nonce 2
PushTerm (permissionless)        -> records 1 -> 0, walk ok=false, address=NOTHING
bob renewing his OWN name        -> records 1 -> 0, walk ok=false
bob MakePermanent (1000 GRAM)    -> records 1 -> 0, walk ok=false
admin-originated UpdateExpiryReq -> records 1 -> 0  (unchanged, never had the exemption)
```

## Over-fix controls — the part that matters

R12-1-FIX exists because the first cut of R12-1 destroyed a *paying* holder's
records. The gate must not re-open that.

```
renewal accepted at grace-2, delivered at grace+2, IN-STEP item:
  records 1 -> 1, walk ok=true -> resolves to the holder who paid
ordinary live in-step renewal:  records 1 -> 1, walk ok=true
in-step PushTerm:               records 1 -> 1
in-step MakePermanent:          records 1 -> 1, sentinel lands
healthy-float policy abort:     winner refunded 300.000000000 of 300.000000000
ordinary (non-abort) settle:    mints normally, owner = the winner
```

**Negative controls were run**, by compiling patched copies outside the tree:
reverting both fixes fails exactly the five vulnerability pins and none of the
seven controls; simulating an over-tight gate (`RenewName` sending `syncNonce: 0`)
fails the R12-1-FIX control while the vulnerability pins still pass. So the
controls are load-bearing in both directions.

One honest caveat recorded by the test author: the everyday-renewal control does
not discriminate an over-tight gate, because its name is still in grace and the
wipe branch never runs. The last-seconds-of-grace control is the one that does.

## Suite state after the fixes

```
npm run build      all 7 contracts compile
npm run typecheck  exit 0
npm run verify:scan exit 0
npm run check:table exit 0 (1333 cp / 722 seq, sha ee0cd2110cdaa110...)
regression specs   audit/round16/fixes/  12/12 green
```

## Still open

Everything else in this report, plus all eleven R15 findings. The two cheapest
remaining items are both one-liners in the same family as R16-1: the basechain
guard on `auc.highBidder` in `PlaceBid`, and the same guard on `AddResolver`
(R16-3).

---

# Localnet results — the R16 build on a real node

Everything above was measured in `@ton/sandbox`. This section is the same build
exercised against a **real MyLocalTon node** (Docker, `ton-http-api-v2` on 8123,
gas 1000 nanoton/gas — 15× the sandbox and 2.5× mainnet; basechain forward lump
1000000, bit 1000, cell 100000 against mainnet's 400000 / 400 / 40000).

Deployed hashes verified on chain by preflight B-1/B-2: registrar
`AB78CC6F292C47DB`, collection `A275977FCAA5ADCE`. 31/31 preflight, 0 FAIL,
`resolverCount()` 0.

## Tally

| suite | result |
|---|---|
| `r16-localnet-checks.ts` — lifecycle, R16-2 control, wipe-on-transfer | **16 pass** |
| `r16-renewal-checks.ts` — pricing, terms, permanence | **66 pass**, 1 warn, 6 skip |
| `r16-auction-checks.ts --settle` — settlement, **R16-1** | **12 pass** |
| `r16-nft-checks.ts` — TEP-62/64/66, sync protocol | **45 pass**, 2 warn, 10 skip |
| `r16-records-checks.ts` — record CRUD, TEP-81 | **82 pass**, 1 warn, 1 skip |
| `r16-revenue-checks.ts` — partners, referrals, accounting | **92 pass** |

**313 checks passing on a real chain**, plus 35 from auction phase 1 (run before
two script bugs in that file were fixed; phase 1 has not been re-run since).

## Both fixes verified outside the emulator

**R16-1** (`P2-6`) — policy rolled on a live bidded lot, settled at the
documented 0.05 GRAM floor:

```
skippedActions 0 · actionPhase.success true · exit 0
hammer owed          150.000000000 GRAM
winner wallet delta  149.998990321 GRAM
difference            -1009679 nanoton  (the winner's own recv_internal gas)
```

Before the clamp this path measured 1,720.109967782 GRAM owed and 0 received.

**R16-2** (`R16-3` in `r16-localnet-checks.ts`) — a renewal on an in-step name
leaves `recordCount` **unchanged**, under real gas and real async delivery. That
is the R12-1-FIX property the nonce gate had to not break, and it is the single
thing that would have made the fix worse than the bug.

## Measured, not assumed

- **The transfer floor is exactly 210000000 nanoton.** Bisected to the nanoton
  over 29 probes: 209999999 refused (412), 210000000 accepted. Equals
  `NOTIFY_VALUE + MIN_TRANSFER_GAS`. It appears in no integrator document
  (R16-5).
- **An action-phase abort reverts atomically on a live node** — ownership does
  not move, records survive. `AUDIT_R15_ADVERSARIAL.md` names failure and bounce
  paths as its own blind spot, because the sandbox completes a whole message
  tree inside one `send()` and never puts a block boundary between compute,
  action and bounce. First measurement of that property against real delivery.
- **A self-referral and a masterchain referrer are IGNORED, not refused** — the
  sale succeeds and simply pays no cut.
- **`SetPartner(bps=0)` on a non-member refuses 445, not 446**, when the map is
  full, because both asserts precede the delete branch.
- **Fee splits are exact at both ceilings.** 3000 bps of partners plus a 3300 bps
  KOL — 63% of the fee promised away — every cut exact to the nanoton,
  `sum(shares) ≤ price`, and the registrar still net positive (R13-1 holds).
- **41 `dnsresolve` calls** across the records suite, every one holding
  `resolved_bits ≤ n` and `% 8 == 0`, with 70 the only exit code thrown.

## Open findings reproduced on chain

Each behaved exactly as the audit described. A PASS on these means *reproduced*,
not fixed.

| finding | evidence |
|---|---|
| R16-7 `StartAuction` has no funding assert | exit −14, no lot, 0.018452003 GRAM lost — against `AdminMint`'s clean 406 refund |
| R16V-1 no basechain guard on `auc.highBidder` | basechain 12059031 vs masterchain 21059044 nanoton/cycle. 1.75× here; projected to mainnet params, **2.99×**, against the audit's 3.10× |
| R16-13 `get_nft_data` returns TVM `null` | `[int, int, cell, null, null]` — a conformant `readAddress()` throws |
| R16-5 undocumented 0.21 floor, refusal is a `throw` | measured above; a bounce-stripping wallet loses its whole attachment |
| `WithdrawFees.to` decoded and discarded | withdrawal naming a decoy paid `feeDestination` regardless |

## Not reachable on this stack

- **Anything clock-dependent** — grace boundaries, lapse, the R16-2
  mismatched-nonce branch, `AskTransfer` past expiry. MyLocalTon has no clock
  control, the shortest issuable term is one year and `GRACE` is a further 90
  days. These stay in `@ton/sandbox`, where `bc.now` is writable.
- **R16-4's starve window did not reproduce here.** The node's forward prices are
  2.5× mainnet's, so the action-phase abort (the safe outcome) arrives before the
  window where a *successful* transfer leaves the item under its rent floor.
  Measured: 200 cells aborted at an item balance of 0.055, 250 cells succeeded at
  0.664 and left exactly 0.05, 313 aborted at 0.144 — the item's balance is the
  axis, not the payload size.

## One operational note about the node, not the contract

A TEP-62 `transfer` carrying a **26 KB external message** (200 full payload
cells) caused `ton-http-api-v2` to accept the request and never answer. The node
stayed healthy and kept producing blocks throughout; only that one call hung, and
the client had no request timeout, so the script blocked indefinitely rather than
failing. Not a contract defect — but if any tooling points at that API with large
messages, bound the client.

---

# Fix log, batch 2 — R16V-1 and R16-3

The two one-line basechain guards, applied after the localnet campaign.

| contract | before | after |
|---|---|---|
| `emoji_registrar_v4.tolk` | `AB78CC6F292C47DB` | **`C4158D2EB4D807B4`** |
| `emoji_nft_collection.tolk` | `A275977FCAA5ADCE` | unchanged |
| `emoji_nft_item.tolk` | `328EAD3576E03664` | unchanged |

**The item did not move in this batch**, so item addresses are stable relative to
the R16-2 build. That build's re-mining requirement still stands.

## R16V-1 — `PlaceBid` refuses a non-basechain bidder

First guard in the handler, above the auction lookup:

```tolk
val (bidWc, _bidHash) = in.senderAddress.getWorkchainAndHash();
if (bidWc != BASECHAIN) {
    refundAndStop(in.senderAddress, msg.queryId, ERR_BAD_PARTNER_WC);
    return;
}
```

`refundAndStop`, not a throw: `PlaceBid` is a permissionless **paid** path and a
bid is the largest single payment in the system, so R8-12 / R10-1 apply — the
money returns even from a bounce-stripping wallet. Measured: 149.987485200 of 150
refunded, registrar balance exactly unmoved, lot completely untouched.

Guarding the **bid** rather than the two sends is both cheaper and stricter. It
preserves the invariant *an accepted bid is always refundable at basechain cost*,
so R16-1's clamp never has to absorb this. Fixing only the sends would have
broken F-3, which exists precisely so being outbid costs the bidder nothing.

Ordering is pinned: a masterchain bid at a `nameHash` with **no lot** answers 461,
not 429. Measured 6,287 gas against the cheapest other refusal's 6,571 — the new
guard is 284 gas cheaper than anything it precedes (R10-2).

## R16-3 — `AddResolver` refuses a non-basechain resolver

```tolk
assert(rWc == BASECHAIN) throw ERR_BAD_PARTNER_WC;
```

Admin-only, so it throws — same shape, same error and same reasoning as
`SetPartner`. `ERR_BAD_PARTNER_WC` (461) now has three consumers and its comment
says so; the referrer (F-11) remains the family's fourth member but deliberately
does not use it, because a masterchain referrer is silently ignored rather than
refused, and refusing would fail a sale the buyer got right.

Pinned by symmetry: one test asserts `SetPartner(masterchain)` **and**
`AddResolver(masterchain)` both answer 461, so a future edit to the constant or to
`BASECHAIN` breaks them together rather than leaving one silently unguarded.

## What this does NOT do — and it matters

**R16V-1 removes the fastest route to a float deficit. It does not remove the
deficit.** Measured: an ordinary basechain bidding war still drains the float at
5,294,480 nanoton per outbid cycle, so `AUCTION_OPS_RESERVE` buys **94.4 cycles**
rather than the ~35 a masterchain war bought. R16-1's clamp is therefore still the
thing standing between a short float and a destroyed bid, and this fix must not be
read as making R16-1 unreachable.

That is not a deduction — it is now pinned. `R16_1_clamp.spec.ts` builds its
deficit with basechain bidders and still reaches slack −0.305090800 in 150 cycles,
measuring a 0.258961042 GRAM shortfall against a 226,196.624395971 GRAM bid.

**One near-miss worth recording.** That spec originally built its deficit with
*masterchain* treasuries. The moment R16V-1 landed, every bid in its 200-iteration
loop was silently refused — and the loop's own `expect(exit).toBe(0)` stayed
**green**, because `refundAndStop` returns compute exit 0. No deficit formed, so
R16-1's three vulnerability pins stopped executing, and nothing went red. A fix in
one place quietly disarmed the regression test for another. The loop now asserts
`totalEscrowedBids()` moved, because an exit code alone does not prove a bid was
accepted.

## Suite state

```
npm run build       registrar C4158D2EB4D807B4, others unchanged
npm run typecheck   exit 0
npm run verify:scan exit 0
npm run check:table exit 0
baseline            78 files / 1,403 tests green
audit/round16/fixes 4 files / 25 tests green
```

Negative controls run against reverted copies compiled outside the repo tree:
reverting R16V-1 fails its three vulnerability pins while all four over-fix
controls still pass; reverting R16-3 fails its pin and **half** the symmetry
test — `SetPartner` still 461, `AddResolver` no longer — which is exactly the
asymmetry that test exists to catch.
