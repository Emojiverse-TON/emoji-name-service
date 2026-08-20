# R24 — Closing the open findings, using patterns TON already proved

**Date:** 2026-08-14
**Predecessor:** `AUDIT_R23_FRESH_SLATE.md`, which fixed 11 findings and documented 12 more with a reasoned decision not to patch. This round closes those, with two constraints set explicitly: **cross-reference the TON ecosystem rather than invent**, and **maximise synergy** — a fix should not create the next finding.

**Method:** every design below was checked against live TON source before it was written. Two research passes read `ton-blockchain/dns-contract`, `ton-blockchain/token-contract`, `ton-blockchain/stablecoin-contract`, `ton/crypto/smartcont/dns-manual-code.fc`, `TelegramMessenger/telemint`, `getgems-io/nft-contracts` and the TEPs — compiling the reference contracts and executing them in a TVM sandbox, and reading the **deployed mainnet bytecode** of the config-#4 root. Then the design was handed to an adversarial reviewer whose job was to break it before it shipped. **It did** — see §4, which is the most important section here.

---

## 1. Verification

| | R23 | R24 |
|---|---|---|
| `vitest run` | 81 files / 1462 tests | **82 files / 1484 tests, 0 failed** |
| `npm run test:audit` | 107 files / 660 passed | **107 files / 661 passed, 13 skipped, 0 failed** |
| `typecheck` · `build` · `verify:hashes` · `verify:scan` | clean | **clean** |

### Code hashes

| Contract | R23 | R24 |
|---|---|---|
| `emoji_registrar_v4` | `BFA6D6F4191F568C` | `684350F263ED6161` |
| `emoji_nft_collection` | `6AF661032059E9A7` | `83BF3A15E5CC2C9E` |
| `emoji_nft_item` | `4C003EEAD3783C52` | unchanged |
| `emoji_resolver_v2` | `7BFE19CF5355A12E` | unchanged |

The item and resolver did not move, so **no NFT item address changes** — item addresses derive from `(nameHash, collection code)`. That is the frozen artifact people usually fear in a change of this size, and it is safe.

---

## 2. The fixes, and the TON precedent each one copies

### R24-1 · The attestation binds the payer *(closes N1, the only live name-theft primitive)*

**Precedent:** telemint v2's `force_sender_address` (`TelemintRestrictions`), made **mandatory** rather than telemint's `Maybe` — an optional binding means an unset field silently means no protection.

**Two corrections to the obvious design**, both from reading the code rather than the summary:

- **Bind the payer, not the recipient.** `StartAuction` attests a lot whose eventual owner is `auc.highBidder` — a stranger who bids later and is issued the name by a *permissionless* settle. The recipient is unknowable at attestation time on that path, so a recipient-binding is not implementable uniformly. The payer is also the only principal in a `Reveal` the spender cannot choose at spend time.
- **Put it in the domain cell, not the message body.** The binding is hashed, never transmitted — the contract already knows its sender. So `BODY_REVEAL` (704 bits), every R17-7 / R21-1 / R21-2 envelope guard, every wrapper builder and every integrator's serialiser are **untouched**. Domain cell 563 → 830 bits of 1023; top cell stays 592. No new cell, no new check, no new error code — a wrong sender simply fails the existing signature check and gets the existing refund.

`parties.newOwner` stays unsigned, so **gifting still works** (measured: pay from A, deliver to B, exit 0). Telemint needs a second field (`rewrite_sender_address`) for this only because there `sender_address` *is* the beneficiary; our wire format already separates the two, so we get it free.

**Externality that mattered most:** the wrapper parameter was made **required**, not optional. That is what turns 641 call sites across 225 files into a `typecheck` failure instead of 641 runtime 402s. A clean typecheck is the proof none was missed.

**Stated plainly:** this does *not* close the admin re-listing a lot with the same attestation after `CancelAuction`. Same admin both times; no sender-binding can separate them.

### R24-2 · A lot with stakes is untouchable *(closes N4)*

**Precedent, and it is the strongest available:** `ton-blockchain/dns-contract`'s `op::process_governance_decision` — *validator-voted seizure, the highest authority on TON* — refuses outright while an auction is in flight (`throw_unless(413, cell_null?(auction))`). telemint reaches the same place from the other side: `auction_config` is snapshotted into item state at start and the global config is never re-consulted; cancellation is refused once there are stakes.

R14-5's *risk* analysis was right and its *remedy* was an admin primitive. `SettleAuction` is unreachable with `endsAt == 0`, and `endsAt` stays 0 until the first bid — so the policy-abort branch was only ever reachable with a bidder's money custodied and, past `endsAt`, with the winner already determined. One untimelocked `SetNormalizationPolicy` voided every live lot, *after* the clearing price was public. Meanwhile `CancelAuction` twenty lines below refuses any lot holding a bid — "never strand a bidder" — so this was a second, unguarded door to exactly what the first door forbids.

If validator consensus defers to a live auction, an admin key certainly should. **This fix is a deletion**: one fewer branch, one fewer storage read, and the two doors that can destroy a lot now enforce one predicate.

### R24-3 · `MAX_NAME_BYTES` 111 → 110 *(closes N12)*

The old derivation forgot the leading self byte. The real root query is `"\0" + "ton\0" + "emojiverse\0" + label + "\0"` = 17 + N ≤ 127, so N ≤ 110. At 111 the client **cannot build the cell** — tonweb throws before anything is sent — so a 111-byte name was registrable, mintable and permanently unresolvable from the root.

The guard that should have caught it is the cause: tonweb and MyTonWallet prepend the self byte only `if (rawDomain.length < 126)`, and `length` counts **UTF-16 units** — a guard written for ASCII. A 111-byte emoji label measures ~55 units, so the guard never fires.

`.ton` has this same class of bug at its own cap (measured: registrable to 126 bytes, root-relative resolution impossible above 121). We can simply not have it. One constant, pre-launch, and **`.emj` widens the margin further** — `\0emj\0<110>\0` is 116 bytes.

### R24-4 · The collection acknowledges its own wiring *(closes N2)*

**Precedent:** `stablecoin-contract`'s `change_admin` / `claim_admin` (the target must claim, and the baseline `token-contract` single-write is what the stablecoin deliberately hardened), and getgems auction v4r1's `op::set_jetton_wallet`, which refuses unless the message arrives **from** the target. Notably, the research also established that **TON does not use time-delayed timelocks for this at all** — the idiom is two-phase claim plus a state precondition. Had we reached for a timelock we would have been inventing.

`SetNftCollection` now stages. `ConfirmNftCollection` promotes it only on a message from the staged address. The collection's new `AnnounceMinter` sends that message to `storage.minter` — **carrying no address argument**, so the two contracts verify each other using only state each already owns:

> registrar: *"I accept this only from the address I staged."*
> collection: *"I announce only to the address I already obey."*

A wrong pointer cannot complete the handshake, so it never goes live, so `totalNames` never closes the gate on it, so it stays re-stageable. **An unrecoverable brick became an ordinary retry.**

Honest scope: this defends against a fat-finger or a stale address — the actual finding. It does **not** defend against a hostile admin, who can stage a contract they control and have it acknowledge (measured: a plain treasury wallet promoted itself). That is why V7-18b's `totalNames == 0` gate stays exactly as it was. Two threats, two guards, neither replacing the other.

### R24-5 · A runtime cell budget, not a guessed cap *(closes N3)*

You asked for whatever is most resistant to faults and most flexible. A static name cap cannot be either, because the quantity that matters is **cells**, and cells are a function of three populations that move independently — names (paid, counted, never shrink), auction lots (counted), and commitments (0.05 GRAM, permissionless, up to 7 days, **counted by nothing**).

So the guard measures the actual budget: `liveCommitments` is now maintained at the three sites that mutate the dict, and `estimatedStateCells()` is O(1) arithmetic over three integers — no dict walk, no `calculateSize` over 60,000 cells on the hot path, constant gas at any registry size. Measured cost: **+706 gas on `Commit`** (+12.9%, ~0.00028 GRAM), trivially covered by `COMMIT_MIN_VALUE`.

This adapts to real composition rather than to a guess, does not shrink the namespace to buy safety, and turns an action-phase code 50 — which also disables the admin ops an operator would use to respond — into a legible refusal with the money returned.

The `stateBudget()` getter reports `(used, ceiling, hardWall, names, commitments, lots)`. That follows the arc getgems took between auction v3r3 and v4r1: **v3r3 threw at tooling when its config was unsound; v4r1 reports the same condition as a getter field and throws only where money is at stake.** A monitor can alarm weeks before a user sees a refusal, and the three counts show *which* population is growing.

### R24-6 · Permissionless reclaim of an unbid lot *(closes N8)*

**Precedent:** `.ton`'s `op::dns_balance_release` — anyone may call it once the timelock has elapsed and no auction is in flight. telemint reaches the same property from the other side, running settlement on `recv_external` so the *contract* pays and no key is needed.

An unbid lot blocked its name against every issuance path and had exactly one exit: an admin-only op. Key loss made that name unregisterable by anyone, forever, with no timeout. Now the admin keeps its unconditional door and **anyone** may free a lot 30 days after listing (`= AUCTION_MAX_DURATION`, so a lot always gets at least as long to attract its first bid as the longest window it could ever run).

`.ton` charges its reclaimer a price floor to prevent griefing; **we need no payment floor**, because the precondition already carries it — the `highBidder == null` assert proves the lot holds no bid, so cancelling strands nobody and returns nothing to anyone. There is nothing to steal, so there is nothing to pay for.

---

## 3. Synergy — where one change paid for another

This was the explicit goal, and it happened three times:

1. **R24-2 paid for R24-6.** Deleting the policy comparison orphaned `Auction.policyHash` — 256 bits nothing read. Removing that orphan (R24-7) is exactly what made room for R24-6's `listedAt`, and left the struct bounded **by construction** (910 bits worst case, 113 spare at `coins` = 2^120−1) rather than by the one bit of luck it had before.
2. **R24-4 reused `AdoptItem` instead of adding a refusal.** Because a mis-staged pointer never goes live, names registered during the window are recoverable through the *existing* permissionless repair once the real collection is confirmed. No new "refuse issuance while unwired" path was needed.
3. **R24-6 needed no anti-grief pricing**, because the predicate it already asserts supplies the property `.ton` had to buy with a fee.

And one place synergy was *refused*: the cell guard deliberately does **not** bind `AdminMint` or `AdminImport`. Those are the recovery and migration doors, and a capacity bound that can block repair is worse than the capacity problem it prevents. `StartAuction` is issuance, not recovery, so it *is* guarded. That line — **a bound that stops issuance must never stop repair** — is the one design rule this round is built on.

---

## 4. What the adversarial review caught in my own work

Two independent reviewers were pointed at these changes with instructions to break them. They did, and the round is better for it. Recording this because the failures are more instructive than the successes.

**BLOCKER — R24-6 overflowed the `Auction` dict-value cell.** Found independently by both reviewers, with measurements. `listedAt` added 32 bits to a struct that sat at **1,022 of 1,023** at the top of the reachable `coins` range. Past that, `PlaceBid` throws *after* accepting the value — and real wallets strip the bounce flag, so the bidder lost the entire bid (measured: 144,115,188 GRAM in, 0 returned). Fixed by R24-7 above. **The audit suite's own A5 test caught it**; had I shipped on the primary suite alone I would have missed it.

**HIGH — my cell guard on `Reveal` was a denial-of-service primitive.** A reveal is cell-*neutral*: it deletes a commitment (−2 cells) and writes a name (+2). Measured `stateBudget().used` is 1,026 before and 1,026 after. So the guard could never prevent growth — it could only refuse a purchase that was already safe, and the refused op is precisely the one that would have released a commitment cell. At 30,000 names an attacker needed ~208 concurrent commitments (~10 GRAM/day) to freeze the entire public purchase path. **Removed from `Reveal`, kept on `Commit`** — the only permissionless op that actually grows the account. Guarding the op that shrinks the account is how a capacity check becomes an attack.

**MEDIUM — making `CancelAuction` permissionless left it confiscating.** Six prior rounds converted every permissionless paid handler from `throw` to `refundAndStop`; this one was exempt only because it was admin-only, and I removed that reason without re-applying the sweep. Measured: truncated body → exit 9 with the whole payment kept; one second early → 483, kept; **losing the reclaim race to another bot → 429, kept** — and R24-6 *creates* that race. Now refunds on all three arms for non-admin senders; the admin path still throws, matching house rule.

**MEDIUM — my own claim about the cap was false.** I wrote that `NAMES_SOFT_CAP` remained "a second, independent backstop". It does not: the cell guard binds at 30,207 entries, 1,793 *below* the name cap, so on `Commit` the name cap can never fire. The comment now states which bound actually binds on which op, and why the admin doors are deliberately on the other side of that line.

**LOW — two doctrine gaps.** `pendingNftCollection` shipped without a retraction op while every other staged field in the system has one (`CancelSigner`, `CancelAdminTransfer`) — added as `CancelNftCollection`. And R17-36's peer-loop guard reads only the *live* collection pointer, which R24-4 makes null for the entire staging window — i.e. blind exactly when the two contracts exchange their first messages. Now recognises the staged pointer too.

---

## 5. Still open, deliberately

| | Finding | Status |
|---|---|---|
| N5 | ZWJ tier arbitrage — a non-RGI ZWJ sequence renders as 3 emoji, sells at the 2-emoji price | **Yours to decide.** Closing it properly needs RGI data the TVM cannot hold. The cheap partial — count a ZWJ-joined run by its components *for pricing* — removes the arbitrage without touching validity, but it is a pricing-policy change. Note the research suggests a structural answer: shrink the signer's remit to canonical grapheme count only, since price is already derived on-chain from `emojiCount`. |
| N6 | A `syncNonce == 0` item can direct resolution though it cannot convey ownership | Gating record writes on `syncNonce != 0` would also freeze legitimate foundation-seeded items, which are minted at nonce 0 by design. Needs your call on which behaviour you want. |
| N9 | `DeleteName` unreachable; the resolver has no eviction path | Moot in the shipping config (`resolvers: []`). Resolve before any `AddResolver` is ever sent. |
| N10 | Referral guard bypassable with a third address | Arguably an accepted property of any identity-free referral program — but the code comment asserts the opposite. Fix the comment or accept it knowingly. |
| N11 | The collection constructor accepts a `commonContent` / `royalty` its own setters refuse | Shipped tooling mirrors both checks, so correct deploys are safe; recoverable post-deploy. Worth noting the reference `nft-collection.fc` is **worse** — a bad content cell bricks `get_collection_data` permanently with no repair op. |
| — | **TSA has no coverage of the auction subsystem** | Unchanged from R23 and now more relevant: `DICTUGET` on `st.auctions` kills the state, so `SettleAuction`, `PlaceBid`'s accepted-bid branch and the escrow ledger returned **zero executions**. The `Auction` struct changed twice this round. Re-run TSA when it is next touched, and treat the drain-check zero as saying nothing about custodied escrow. |

### Two things to do that need no code at all

The attestation research surfaced an **interim mitigation available today**, with no contract change and no signer change:

- set `commitMinDelay = 600` via `SetCommitTiming` (legal: bounds are `[60, 3600]`), and
- have the signer issue a **120-second** window instead of 1800.

That closes the *opportunistic* attacker — the one who learns the name from the failed reveal body and only then commits — because the harvested signature expires before their commitment matures. It does not close the targeted attacker with a pre-aged commitment; R24-1 is what closes that. Worth doing regardless, as defence in depth.

---

## 6. Recommended order

1. **Update the signer service** to emit `boundSender` (the raw `MsgAddressInt` via `storeAddress` — representation-invariant across raw/`EQ`/`UQ`, and it binds the workchain). `docs/FRONTEND_TOUCHPOINTS.md` §11 was rewritten; note it was *already* wrong before this round — it omitted the `purpose` byte, so a signer built from it was 100% broken.
2. **Wire the deploy in the new order:** `SetNftCollection` (stages) → `AnnounceMinter` on the collection → confirm `nftCollection()` is non-null before opening registration. `pendingNftCollection()` shows the staged value throughout.
3. **Pull `LockNormalizationPolicy` before the first auction** — still recommended, though R24-2 removed the primitive that made it urgent.
4. **Alarm on `stateBudget()`** — `used` approaching `ceiling`, with the three counts to show which population is moving.
5. Decide N5 (ZWJ pricing) and N6 (nonce-0 records).
