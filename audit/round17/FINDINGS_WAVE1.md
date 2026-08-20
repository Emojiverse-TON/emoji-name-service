# R17 wave-1 candidate findings (do not restate; extend or refute)

Four specialists have run. Their specs are under `audit/round17/{bounce,sendmode,gas,tolk}/`.
Read those reports' specs if you need the harness patterns.

## Bounce / failure-path specialist
- **B1 HIGH** registrar→collection legs are all `NoBounce`; when `cfg.nftCollection` and
  `storage.minter` disagree the collection throws 402 and **keeps** the value while the
  registrar returns exit 0. Both repair ops (`AdoptItem`, `PushTerm`) die at the same 402 wall.
  R15 #373's refutation used a heal that requires the item to exist; for names sold during the
  divergence there is no item.
- **B2 HIGH** R13X-2 stamps `syncNonce: 0` on collection-admin `Mint`. A nonce-0 item is still
  transferable, its transfer relay is silently dropped at `reg:2714`, and a permissionless
  0.25 GRAM `AdoptItem` then pushes the registry's stale owner down — **reversing a completed
  NFT sale**. Reachable with no admin misbehaviour via the V7-18b `SetNftCollection`-after-sale
  allowance. Fix: `assert(storage.syncNonce != 0)` in `AskTransfer`.
- **B3 MEDIUM** A paid `RenewName` whose term push dies leaves the registry paid and the item
  expired → `AskTransfer` 410, holder cannot sell. Auction variant: winner pays, gets no NFT,
  and the hammer becomes withdrawable `freeBalance`.
- **B4 MEDIUM** `SetFeeDestination` accepts the zero address (siblings all refuse it);
  `WithdrawFees` then sends the treasury there non-bounceable + IGNORE_ERRORS.
- B5 LOW `AddResolver`/`SetPartner`/`SetReferrerRate` also accept a zero destination.
- B6 LOW `UpdateExpiryReq` relays without StateInit while `Mint` carries it.
- B7 INFO registrar's bounce handler is dead code; `Only256BitsOfBody` cannot carry a nameHash.
- B8 LOW collection + item still confiscate on unknown-op from a bounce-stripping wallet.

## Send-mode / action-phase specialist
- **S1 MEDIUM** R16-1's clamp bounds the loss by the **float deficit**, not by `MIN_STORAGE` —
  the in-code claim and AUDIT_R16 line 142 are both false. Worse: pre-fix the loss carried
  `skippedActions=1`; post-fix `skipped=0, actionSuccess=true` — the alarm was deleted.
  In-band loss today is sub-GRAM (0.0046 GRAM/cycle drain vs 0.5 GRAM/lot reserve).
  Proposed fix measured: `assert(spareS >= highBid) throw` so the lot and escrow survive.
- **S2 LOW** `SetFeeDestination` unvalidated + `WithdrawFees` mode 2 ⇒ wc-5 destination gives
  `exit 0, skipped=1, paid 0` — a scripted withdrawal "succeeds" forever. (overlaps B4)
- **S3 LOW-MED** `SetNftCollection` has **no workchain guard**. An unroutable collection makes
  every `Reveal` `aborted=true, actionCode 36`, no bounce, buyer's full 23.19 GRAM absorbed,
  `registered=false` so `totalNames` never moves and the V7-18 gate never closes.
  A masterchain collection costs +0.0188 GRAM/mint and puts items where storage is 1000×.
- **S4 LOW** R16-4's stated fix has NOT landed. Measured band: `excesses` silently skipped from
  **145** payload cells, rent floor breached from **146**, loud revert from 260.
- **S5 INFO** **Zero uses of `+16` (BOUNCE_ON_ACTION_FAIL) in all seven contracts.** Action-phase
  failure ⇒ compute exit 0, aborted true, **no bounce**, caller's value absorbed — regardless of
  the sender's bounce flag. Every `refundAndStop` comment in the registrar assumes otherwise.
- **S6 INFO** Deploy-time storage bypasses `MAX_PARTNERS`/`MAX_RESOLVERS`; 254 partners → action
  code 33, buyer's payment absorbed.
- **S7 INFO** `refundAndStop`'s mode-64 refund is skipped in a ~1 mGRAM window.

## Gas / limits / storage specialist
- **G1 HIGH** At the account cell ceiling (**32,600 names**, or 32,627 spam commitments for
  ~1,708 GRAM) a paid `Reveal` returns **exit 0, zero out-messages, action code 50**, issues
  nothing and **keeps the buyer's money**. `refundAndStop` is a compute-phase mechanism and the
  compute phase succeeded. `isAvailable()` still answers `true`. R11-1 is documented as a
  scaling decision; this failure mode is not documented.
- **G2 MED-HIGH** `SweepCommitment` calls `freeBalanceOf` → walks every auction lot. The
  anti-bloat sweeper market goes **loss-making at 30 live lots** and hard-fails (−14) at ~400
  at the documented funding. R14-2's entire answer to commitment bloat dies on an unrelated op.
- **G3 MEDIUM** `WithdrawFees` ceiling is **853 lots**, not R11-2's ~887, and it is an
  uncatchable −14 that more value cannot cure. All fee revenue frozen until lots drop.
- **G4 MEDIUM** The rent reserve is sized against one param-18 row. Param 18 still ships **both**
  rows; on the other, `RENT_RESERVE_PER_NAME` buys 2.08 years against a 10-year sellable term,
  and the registrar freezes at 413–756 days after a runbook-compliant withdrawal.
- **G5 MEDIUM** An item using its full 8-record allowance is 79 cells / 44,809 bits and
  **freezes at 3.70 years inside a 10-year term**. A transfer sweeps it to exactly 0.05 and
  `SetRecord` accepts a maximum record at 0.004 GRAM with **no value assert**.
- **G6 LOW-MED** Malformed body on a **known** opcode → exit 9 before any handler code, so
  `refundAndStop` never runs; a bounce-stripping wallet loses the whole payment.
- G7 LOW `freeBalance()` / `totalEscrowedBids()` getters cross 1M gas at ~857 / ~890 lots.
- G8 INFO `SetReferrerRate` accepts a masterchain referrer the reveal path always skips.

## Tolk language specialist (established semantics — rely on these)
- `lazy` **ignores `assertEndAfterReading`**; an unread trailing field need not exist on the wire.
- When **all** fields of an arm are read, Tolk emits one **eager contiguous load block at the
  first field access** — so a short body throws exit 9 *inside the first guard*, defeating
  `refundAndStop`. (**F1 MEDIUM**, same defect as G6, found independently.)
  Only 1 of 79 match arms has a body-length guard (`emoji_nft_item.tolk:763`).
- Tolk **statically rejects** the FunC `impure`-elision class and the `.` vs `~` dict class.
  `@pure` + `throw` is a compile error. But **`createMessage` is `@pure`** — a message built and
  never `.send()`ed is deleted silently (all 24 sites verified sound).
- `as uintN` / `as coins` emit **no runtime code**; the check is the serializing `STU`, failure
  is exit 5. A value cast but never serialized is never checked.
- Bounce-first is **compiler-enforced** (`INMSG_BOUNCED / 0 THROWIF` on every entry point).
- **F2 LOW** `WithdrawFees.to` is declared but **never loaded** — body may omit it entirely or
  carry 1023 bits of garbage; the wrapper makes it a required argument.
- **F3/F4 LOW** `build.mjs` discards stderr (4 of 7 contracts warn about a pragma mismatch);
  the CI step named "Code hashes match the published table" checks no code hash, and the only
  hash pin loads a **stale build artifact**, not a fresh compile.
- **F7** R15-1 confirmed still unfixed: `AdminImport.syncNonce` is unbounded — the only
  reachable integer overflow in the codebase.
- 84 distinct opcodes, **zero ambiguous collisions**; no error code in a reserved range; but
  **19 error numbers mean different things in different contracts** and the wrappers publish no map.
