# EmojiNS vs the published TON vulnerability taxonomies

A class-by-class benchmark of this codebase against the TON ecosystem's two
authoritative checklists — the TON Foundation's own security guidelines and
SlowMist's *Toncoin Smart Contract Security Best Practices* — plus CertiK's
survey of recurring TON audit findings.

The point of this document is not to restate general advice. It is to answer, for
each published class: **does this codebase have that class, is it tested, and if
it is clean, what specifically makes it clean.** A well-evidenced "not
applicable" is a result.

Legend: **✔ defended** · **✔ tested** (a regression test exists) · **⚠ gap found
in V7** · **— not applicable, with reason**

---

## The asynchronous classes — where TON findings actually cluster

These are the ones that separate TON from EVM, and they are where every serious
finding in this codebase has landed, across both the previous audit round (F-10,
F-11, F-12) and this one (V7-1).

| # | Class | Status here |
|---|---|---|
| A1 | **Carry-value pattern** — never read a value that could be stale; carry it with the message | ✔ tested. Applied to *ownership*, not just value: `syncNonce` is bumped on every owner write and travels mint → item → `SyncOwner` → registrar. This is F-12 and it is the single best piece of design in the codebase. `AsyncRaces.spec.ts` covers it. |
| A2 | **Message race conditions** — a property checked at message start may not hold later | ✔ tested for the one-hop-vs-two-hop race that motivated F-12. ⚠ V7-1 is a *different* race in the same flow: not ordering, but funding. |
| A3 | **Partial execution / non-atomic multi-message flows** — part of an action takes effect, part reverts | ⚠ **V7-1, Critical.** The `item → collection → registrar → N resolvers` chain was funded by a compile-time constant sized for one resolver. Past two, the registrar subsidised the difference; at the balance floor `freeBalance()` sanctioned, the action phase failed (exit 37) and rolled back the compute phase. The NFT moved, the registry did not. This is CertiK's *"Part of the action will take effect and another part will be reverted"* almost verbatim. |
| A4 | **Transaction phases: action-phase failure after a successful compute phase** | ⚠ Same finding. The V7 fix is layered: `SEND_MODE_IGNORE_ERRORS` on the resolver fan-out so a shortfall degrades instead of reverting; a resolver-count-scaled reserve in `freeBalance()`; and a relay value that follows what the sender actually paid. |
| A5 | **Bounced-message handling** | ✔ by design, documented. Both `onBouncedMessage` handlers are deliberate no-ops with a written rationale: the item's ownership write is authoritative and reverting it would strand the NFT; recovery is the permissionless `ResyncOwner`. Reviewed and agreed. Worth noting the consequence: a desync is **silent**, which is what let V7-1 hide. |
| A6 | **Cannot pull data from other contracts** | ✔ The whole multi-resolver push architecture exists because TVM cannot do ENS's synchronous registry lookup. Correctly identified and correctly solved. |
| A7 | **Gas excesses not returned** | ✔ `refundExcess` on every paid path; `Excesses` (`0xd53276db`) on NFT transfer. |
| A8 | **Insufficient gas allocation for a multi-message flow** | ⚠ V7-1 again, plus **V7-10**: `MakePermanent` omitted the partner-forwarding allowance that F-7 added to `RenewName` — the same class, the same audit, one path missed. |

---

## Authorisation, replay and signatures

| # | Class | Status here |
|---|---|---|
| B1 | **Missing replay protection** | ✔ `sigValidUntil` is inside the signed payload; commitments are single-use and deleted on reveal. |
| B2 | **Front-running via signature reuse** — signed data must bind recipient and critical parameters | ⚠ **Known and still open, correctly documented.** The attestation binds `(nameHash, emojiCount, contentHash, sigValidUntil)` — not the registrar address, not the chain, not the operation. The mitigation is operational (a distinct signer key per deployment). This is exactly the class TON's own docs call out; the telemint `subwallet_id` pattern is the standard answer and the changelog already names it as the fix. **Do it before mainnet.** |
| B3 | **Front-running of registration** | ✔ tested. Commit–reveal with the commitment bound to the committer's address; direct one-step registration was removed rather than left as a fallback. I traced every write to `st.names` — there is no bypass. |
| B4 | **Unconditional external-message acceptance / unguarded `ACCEPT`** | — Not applicable. No `recv_external` handler exists on any contract; everything is internal-message driven. |
| B5 | **Unprotected code updates (`SETCODE`)** | ✔ **Absent by design, and this is the strongest security decision in the project.** No `SETCODE` anywhere. Immutability is what makes "renewals can never rise" and "the cap is one number, forever" true rather than aspirational. `AdminImport` + `LockImports` is the migration answer, and it can only ever create, never overwrite. |
| B6 | **Privileged-function authorisation** | ✔ Every admin op checks `in.senderAddress == st.admin`. Two-step transfer with a bounded timelock. Note there are **three separate admins** (registrar, collection, resolver) plus the collection's `minter`; the collection accepting `Mint` from its own admin as well as the minter is a real, if intended, widening of the trust surface. |
| B7 | **Cross-contract sender authentication** | ✔ Best-practice implementation. The collection authenticates `SyncOwner` by recomputing the item's deterministic address from `(itemCode, index, collection)`. A rogue item deployed at any other address fails; a rogue item at the *right* address is byte-identical to the real one. |

---

## Arithmetic, types and encoding

| # | Class | Status here |
|---|---|---|
| C1 | **Signed/unsigned confusion; negative values reversing an operation** | ✔ Every quantity is an explicit unsigned width (`uint16` counts, `uint32` timestamps, `coins`, `uint128` revenue). No `int257` defaults anywhere — the Tact class CertiK flags does not arise in Tolk here. |
| C2 | **Incorrect serialization types** | ✔ verified. `ItemInitState` (collection), `ItemStorage` (item) and `itemInitStateCell` (wrapper) match field-for-field and in order — a mismatch there would silently move every NFT address. |
| C3 | **Read/write type mismatch corrupting state** | ✔ Tolk's typed struct serialization removes the hand-rolled `load_*`/`store_*` pairing that causes this in FunC. |
| C4 | **Missing bounds on a parameter** | ⚠ **V7-8.** `AdminMint` and `AdminImport` both assert `emojiCount >= 1`; `StartAuction` asserted only the upper bound. A lot settled with `emojiCount = 0` writes tier 0 into the registry and the NFT — cheapest renewal tier, no marketplace tier, permanently ineligible for `MakePermanent`. |
| C5 | **Invalid throw exit codes (0/1)** | ✔ All error codes are in 401–453. |
| C6 | **Integer overflow / truncation at a cast** | ✔ checked. `PERMANENT_EXPIRY = 0xFFFFFFFF` fits `uint32` exactly; `MAX_TOTAL_TERM` binds renewal before the uint32 ceiling can be reached. |

---

## Addresses and workchains

| # | Class | Status here |
|---|---|---|
| D1 | **Workchain confusion / masterchain fee amplification** | ✔ **Already found and fixed as F-11**, which is a genuinely sophisticated catch: the referrer is buyer-supplied and paid with `PAY_FEES_SEPARATELY`, and basechain → masterchain costs ~25×, so a buyer could bleed the contract on every cheap registration. Referrals are now basechain-only. Worth extending the same check to `SetPartner` and `SetFeeDestination`, which are admin-set and therefore lower risk but the same shape. |
| D2 | **Optional / `addr_none` addresses not handled** | ✔ partly. `InitiateAdminTransfer` explicitly refuses `addr_none`. ⚠ `AskTransfer` does **not** validate `newOwner`; a transfer to `addr_none` bricks the name. TEP-62 reference implementations generally don't either, so this is consistent with the ecosystem rather than worse than it — but for a *name* service a bricked name is worse than a bricked collectible. |
| D3 | **Bounceable vs non-bounceable message mode** | ✔ deliberate throughout: `BounceMode.Only256BitsOfBody` on the sync relays that must surface failure, `NoBounce` on payouts and refunds that must not strand value. |

---

## Data structures, gas and denial of service

| # | Class | Status here |
|---|---|---|
| E1 | **Unbounded data structures** | ⚠ **V7-5 / V7-6.** `SetRecord`'s size guard inspects only the **root cell**: a root sitting exactly at 1023 bits and 4 refs passed while carrying a 21-distinct-cell tree beneath it, and the number of categories per name was unbounded. Worse, write access never expired — a holder whose name lapsed a year earlier still wrote freely. The shared resolver has **no eviction path** (`DeleteName` exists but no registrar code path sends it). One 1.5-GRAM name bought permanent unbounded write access to shared storage. |
| E2 | **Unbounded loops** | ✔ **known, documented, and correctly assessed as not attacker-reachable.** `totalEscrowed()` walks auctions, `countResolvers()` walks resolvers, the partner helpers walk partners — all admin-controlled, and partners are hard-capped at 4. The changelog already flags the first two as needing a documented working limit; that remains the right call. |
| E3 | **Storage-fee draining / storage bloat by an attacker** | ⚠ **V7-11**, minor. `Commit` is permissionless and asserted no minimum value while the front-end docs specify 0.1 GRAM. Confirmed: 25/25 commits accepted at 0.005 GRAM. Honest economics — the attacker's 0.005 covers roughly 35 years of that entry's rent, so it is not a viable drain; the finding is the missing bound, not an exploit. |
| E4 | **Gas-limit griefing on a permissionless entry point** | ✔ The permissionless ops (`SettleAuction`, `RenewName`, `SweepCommitment`, `ResyncOwner`) all do bounded work. |
| E5 | **Cell overflow / depth** | ⚠ minor: `dnsresolve` builds the label into a single builder, so a subdomain longer than 127 bytes throws exit 8 rather than returning `(0, null)` as the reference root resolver does. Off-chain only, but a wallet doing a DNS walk sees an error instead of "not found". |

---

## Get methods and integration

| # | Class | Status here |
|---|---|---|
| F1 | **TVM get-method id collisions** | ✔ **independently verified.** Recomputed crc16-XMODEM ids for all **61** get methods across all six contracts: no collisions, no clashes with reserved ids. (The changelog says "43 registrar getters"; it is 42.) |
| F2 | **A getter that disagrees with the code it describes** | ⚠ **V7-1's second half.** `freeBalance()` over-reported, and operators are told to read it before withdrawing. A getter that over-reports is worse than no getter. Now derived from the same expression `WithdrawFees` enforces. |
| F3 | **Standards conformance (TEP-62/64/66/81)** | ✔ largely. Opcodes, field order and the offchain-concat content pattern all match. ⚠ the `dnsresolve` long-label throw above. |

---

## Classes that do not apply here, and why

Recording these matters: an auditor who cannot say why a class is absent has not
checked it.

- **Fake jetton / fake token acceptance** (SlowMist #24) — no jetton integration; the contract only ever receives native GRAM.
- **Insecure randomness** (SlowMist #4) — no randomness anywhere. The auction is time-based, not lottery-based, and the commit salt is client-side and only needs unpredictability *to the front-runner*, which sender-binding already guarantees regardless of salt quality.
- **Account destruction race** (SlowMist #7) — no `SENDRAWMSG` mode 128+32 and no self-destruct path on any contract.
- **Third-party code execution** (SlowMist #8) — no `SETCODE`, no `RUNVM`, no dynamic code.
- **`impure` modifier omission / `.` vs `~` method confusion** (SlowMist #1, #2) — FunC-specific; Tolk does not have these footguns.
- **Sensitive data on chain** (SlowMist #5) — the commit–reveal salt is the only secret, it is short-lived, and revealing it after the fact is harmless by construction.
- **External-message replay** (SlowMist #19) — no `recv_external` on any contract.

---

## What the ecosystem checklists do *not* cover, and where this project's real risk sits

Both taxonomies are written for DeFi: they are about value moving between
contracts. A **name service** has a second asset class they do not model — the
*name itself*, and specifically **what a name looks like to a human about to send
funds to it**.

Every one of this audit's highest-severity findings outside V7-1 lives in that
blind spot, and none of them is on any TON checklist:

- **V7-2** — a ZWJ between two emoji renders as nothing, so `🚀‍🚀🌈` was a
  different name that displayed identically to `🚀🚀🌈`. 63 invisible impostors
  per 7-emoji name.
- **V7-3** — the keycap branch never checked the base, so `A⃣D⃣I⃣D⃣A⃣S⃣` was a
  valid name in a namespace sold as emoji-only.
- **V7-4** — `Extended_Pictographic` deliberately covers *reserved* codepoints,
  so 431 unassigned ones were registrable; each renders as the same tofu box, and
  which ones passed depended on the signer's ICU build.

The right comparison for these is not TON at all — it is **ENS's homograph and
normalization work (ENSIP-15)**, which exists precisely because a name that looks
like another name is a fund-theft vector. This project's on-chain confusable byte
scan shows the team already understands that class; the gap was that the *harder*
half of it lives off-chain in `normalization.ts`, where there is no TVM backstop.

That is also why **V7-2/3/4 must be closed before `LockNormalizationPolicy()` and
before the first mainnet mint.** Names are content-hashed. These rules are
unfixable afterwards without orphaning every name already sold.

---

## Sources

- [TON smart contract security best practices — TON Docs](https://docs.ton.org/blockchain-basics/contract-dev/techniques/security)
- [Secure smart contract programming — TON Docs](https://docs.ton.org/v3/guidelines/smart-contracts/security/secure-programming/)
- [SlowMist — Toncoin Smart Contract Security Best Practices](https://github.com/slowmist/Toncoin-Smart-Contract-Security-Best-Practices)
- [SlowMist — Best Practices for Toncoin Smart Contract Security (writeup)](https://slowmist.medium.com/slowmist-best-practices-for-toncoin-smart-contract-security-df209eb19d08)
- [CertiK — Secure Smart Contract Programming in Tact: Popular Mistakes in the TON Ecosystem](https://www.certik.com/blog/secure-smart-contract-programming-in-tact-popular-mistakes-in-the-ton)
- [From Paradigm Shift to Audit Rift: audit methodologies for asynchronous smart contract systems](https://arxiv.org/abs/2509.10823)
- [BugMagnifier: TON Transaction Simulator for Revealing Smart Contract Vulnerabilities](https://arxiv.org/html/2509.24444v1)
