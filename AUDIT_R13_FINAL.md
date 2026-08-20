# R13 — the final blackhat sweep

Four independent adversarial passes over the whole system, then every finding
fixed and pinned. This is the round that closed the last money-losing paths and
the last cross-contract seam.

**Build after this round**

| contract | hash |
|---|---|
| `emoji_registrar_v4.tolk` | `B2DEDFE58C63CEB3` |
| `emoji_nft_collection.tolk` | `96B8D5989981D5E2` |
| `emoji_nft_item.tolk` | `AE09D3B8E0FA7796` |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` (legacy, not deployed) |

Nine defects fixed. Two of them were mine, introduced by the R12 fixes one round
earlier — which is the argument for auditing your own patches with the same
hostility as someone else's code.

---

## The two I introduced

### R12-1-FIX — HIGH · the grace guard destroyed a *paying* holder's records

`contracts/emoji_nft_item.tolk`, `UpdateExpiry`.

R12-1 moved R8-2's "an extension must not resurrect a dead holder's records" rule
into the item, where the data now lives. Correct instinct, wrong authority.

The registrar rules on grace at **acceptance**, against the record it owns. The
item re-rules at **delivery** — two hops and several seconds later — against its
own, still-old `expiresAt`. A renewal submitted in the last seconds of grace is
therefore accepted and paid for, and then lands on an item that has meanwhile
decided the name is dead. Exit 0 at every hop, term extended correctly on both
sides, holder's records silently gone. Measured: wiped in **11 of 24** timing
configurations. `MakePermanent`, at roughly 1000 GRAM, sits in the same window.

This is R7-10's problem one message type over — the item's replica of the term is
stale by construction, so it must not be the authority on a question the registrar
has already answered. Same remedy: `UpdateExpiry` and the collection's
`UpdateExpiryFwd` now carry `authoritative: bool`, set from the existing
`fromMinter`, and the wipe is gated on `!msg.authoritative && !isWithinGrace()`.

The original property survives intact. The resurrection R12-1 closed is an
extension arriving on a name the *registrar* considers lapsed, and the registrar
refuses to originate one — so an authoritative extension is never a resurrection.
An admin-originated extension still wipes; a reassignment to a new holder still
wipes unconditionally.

### R12-3-GAP — MEDIUM · closing the opcode was not closing the class

`contracts/emoji_nft_item.tolk`, `SetRecord`.

R12-3 gave the item its own opcode so the resolver's prefix-compatible body would
fail loudly instead of being silently misread. That closed *old opcode + old
shape*. It did not close **new opcode + old shape** — and changing one opcode
constant while keeping the builder is the obvious, wrong response to a rejected
message. Reproduced: exit 0, one of the eight category slots burned, the wallet
category empty.

Tolk's `lazy` union parsing never asserts full consumption, so shape confusion can
only be ruled out by measuring. The body is exactly 32+64+256+1 = **353 bits**;
anything else is now refused with exit **418**. Four tests that used to reproduce
the hole are kept, inverted, as its regression pins, with a fifth proving the
legitimate shape — both write and delete — still passes.

---

## Cross-contract findings

### R13X-1 — HIGH · the registrar's writes into the NFT layer were fire-and-forget

`emoji_registrar_v4.tolk` (`sendMint`, and the `UpdateExpiryReqFwd` after
`RenewName` / `MakePermanent`), `emoji_nft_collection.tolk` (`UpdateExpiryReq`
sends without stateInit, so it can never create a missing item).

`names` is written first, then one unacknowledged `BounceMode.NoBounce` message
goes at the collection. If that hop refuses — `ERR_NOT_MINTER` after a minter
rotation — or the item does not exist yet, the registrar never learns. There is
no bounce. `ResyncOwner` already re-drives the **owner** upwards; nothing re-drove
the **term** downwards, and `issueName` is gated behind `assertAvailableForIssue`,
so a name that is live in `names` can never re-mint itself to repair the gap.

Two reachable triggers, both operational rather than adversarial, and both real:
the documented v5 minter rotation (handover is unlocked at deploy, so `SetMinter`
applies instantly), and names sold in the window before `SetNftCollection` is
wired.

Measured on the rotation path: alice pays 10.078 GRAM to renew. Registrar exit 0,
term extended. Collection exit 402. Item unchanged. No bounce. Two renewals put
the two contracts **two years** apart. Walk the clock to the item's *stale* grace
boundary and the name is in a state with no exit: the registrar says it is alice's
and current so nobody else can buy it (405), while the item says it is dead —
`dnsresolve` returns 0 bits, `AskTransfer` 410, `SetRecord` 406. Every repair the
registrar offers is closed: `RenewName` 442, `MakePermanent` 442, and the admin's
own `UpdateExpiryReq(PERMANENT_EXPIRY)` 408. `MakePermanent` at 1000 GRAM lands in
exactly the same hole.

**Fixed** with `PushTerm` (op `0x28`) — the missing mirror of `ResyncOwner`.
Permissionless, writes no state, re-asserts only the term `names` already holds,
arrives at the item minter-originated so it is `authoritative` and does not wipe
records, and is a no-op on replay because the item's `UpdateExpiry` is extend-only.
The caller pays; there is nothing to grief. `pushTermBody()` is in the wrapper with
`PUSH_TERM_MIN_VALUE` (0.07 GRAM); underfunding and unknown names refund rather
than throw, including from a bounce-stripping wallet.

### R13X-2 — HIGH · a registered name with no item yet was seizable by the collection admin

`emoji_nft_collection.tolk` `Mint`, `emoji_registrar_v4.tolk` `OwnerSynced`.

V7-18 hardened `SetNftCollection` precisely to close *"point `cfg.nftCollection` at
a wallet you control, send one hand-crafted `OwnerSynced`, take any name."* The
same primitive was still reachable through the **real** collection for any name in
the R13X-1 cohorts, because the item's reassign guard is skipped entirely when
`owner == null` — an uninitialised item accepts anything.

Everything the attack needs is a public getter: `ownerOf`, `expiryOf`,
`emojiCountOf`, `syncNonceOf`. Read the nonce, echo it back in an admin `Mint`,
then let *anyone* fire the permissionless `ResyncOwner`. Measured: collection exit
0, item exit 0, and `registrar.owner` becomes the attacker. Control, against a name
whose item exists: item 411, registry unchanged.

**Fixed**, one line each in two contracts. An admin-originated `Mint` now stamps
`syncNonce: 0`. `issueName` starts nonces at 1 and only increments, so 0 can never
match a live record and the F-12 guard drops the relay on the floor. The registrar
rejects nonce 0 independently, so the property does not rest on the collection
alone being correct. Foundation seeding — the admin `Mint`'s one legitimate use,
for names the registrar has no record of — is unaffected and verified.

### R13X-5 — LOW · a permissionless handler could discard staged admin state

`emoji_nft_collection.tolk` `ApplyMinter` / `CancelMinter`.

R8-6's clear exists to stop a *successor* inheriting the outgoing admin's staged
changes, and `AcceptAdmin` is where that belongs. Copying it into `ApplyMinter` —
which is permissionless — turned it into a free grief: a stranger could destroy an
admin's matured resolver migration for the price of one message. Measured: staged
`SetResolver` plus staged `SetMinter`, 48h+10s later a stranger fires
`ApplyMinter`, exit 0, `pendingResolver` gone.

Removed from both handlers. `AcceptAdmin`'s copy stays exactly as it is, and a
test pins that it still clears.

### R13X-6 — LOW · the registrar confiscated any payment it could not interpret

`emoji_registrar_v4.tolk`, the `else` arm.

The other three contracts throw `0xffff` on an unknown body, so a bounceable sender
gets everything back. The registrar returned silently — "treat as top-up" — and
kept it. Measured at 1 GRAM, across unknown-opcode and text-comment bodies,
bounceable and not: **0.9996 kept every time.** A genuine top-up carries no opcode
and never reaches this arm; it returns at the `remainingBitsCount() < 32` guard.
So the only bodies here are mis-addressed messages and wrong-version front ends.

Now refunded, with op 0 (the wallet text-comment convention) still treated as a
top-up. Pinned in both directions, including that a refund cannot be turned into a
drain: 20 junk messages leave the registrar's balance delta at exactly zero.

---

## Money-path findings

### R13-1 — HIGH · a completed registration could leave the registrar poorer

`emoji_registrar_v4.tolk`, `opsBudgetRegister`.

The flat `20000000` in the ops budget is the only gas money in a registration, and
at mainnet's 400 nanoton/gas it buys 50,000 gas. `assertCanonicalName` alone walks
the name at ~3,215 gas/byte, so a 111-byte name costs ~424,566 gas — 0.17 GRAM,
**eight times the allowance**. The shortfall does not fail. It is quietly taken
out of the registrar's float.

Invisible on a 20 GRAM tier-2 name. Not invisible at the bottom of the price
surface with both revenue shares at their ceilings: tier-7 at its hard floor
(0.375 GRAM), four partners at the combined 30% cap, a KOL referrer at the 33%
cap — 63% of the fee promised out before any gas is paid. Measured at mainnet
gas, the registration **completes**: buyer owns the name, the NFT mints, partners
and referrer are paid in full, and the registrar ends the transaction with less
than it started.

This is R10-2's lesson arriving from the other direction. There the fix was to
budget admin compute honestly. Here the cost is genuinely proportional to the
name, and it is the same kind of mechanical cost `MINT_VALUE` and `SYNC_VALUE`
already are — so it is priced the same way: **0.0016 GRAM/byte**, paid by the
buyer, on top of the license fee. That is 4,000 gas/byte at the mainnet schedule
against a measured 3,215, giving 16% margin at the 111-byte worst case. A typical
8-byte two-emoji name pays 0.0128 GRAM. Unspent allowance stays with the
registrar, and the new `registerOpsBudget(nameBytes)` getter lets a front end
quote the exact minimum instead of guessing.

### R13-2 — MEDIUM-HIGH · the last throwing guard on the most expensive paid path

`emoji_registrar_v4.tolk`, `Reveal`.

R8-12 and R10-1 converted the paid handlers to `refundAndStop`, because a `throw`
only returns value when the **sender** set the bounce flag and real wallets strip
it. `ERR_SIG_EXPIRED`, one line above, was converted. `ERR_BAD_SIGNATURE` was not
— and it is reachable without the buyer doing anything wrong.

`ApplySigner` is permissionless: once the timelock matures, anyone may fire it. A
buyer holding a correctly-formed, honestly-obtained attestation against the old key
loses to a rotation that lands between their signing and their reveal. Measured
with a bounce-stripped reveal on a tier-2 name: the registrar kept **29.99 of 30
GRAM**. Nothing about that is the buyer's fault, and the rotation is not even the
admin's act.

Converted to a refund. Nothing is persisted at that point, so the early return
leaves state untouched.

### R13-3 — MEDIUM · every bid cost the contract money and nothing reserved for it

`emoji_registrar_v4.tolk`, `PlaceBid` / `opsReserve`.

`PlaceBid` escrows the full incoming value and then refunds the outbid leader with
`PAY_FEES_SEPARATELY` — F-3, so being outbid does not cost that bidder the
forwarding fee. Correct for them; it means the gas and the forward fee come out of
the registrar's float while escrow accounting records the whole incoming value as
owed. Per bid the solvency delta is exactly −(gas + fwd): small, one-directional,
unbounded in the number of bids.

Measured on one lot with the float first stripped by `WithdrawFees`, at mainnet
gas: balance minus escrow crosses zero at **bid #22**. Refunds stayed whole through
bid #39 only because F-1's `spare` clamp is computed against a balance that still
holds the incoming bid. Past that, the clamp starts under-refunding an outbid
leader — the F-3 promise breaking.

The precondition is a stripped float, which makes this the same class V7-1 fixed
for the resolver fan-out: `freeBalance()` reserved the obligations it could see and
not this one. Every live lot now reserves **0.5 GRAM** of outbid-refund float, so
the admin can no longer withdraw the money that funds it. That buys ~100 outbid
cycles per lot at mainnet gas, and lots are admin-created, so the total is bounded
by inventory rather than by attacker action.

Bid semantics are deliberately unchanged — what you send is what you bid and what
you get back. Netting fees out of a bid is the wrong surprise on a path where lots
open at 150 GRAM.

**One follow-on, worth recording because it was nearly shipped.** The first cut
counted lots in a *second* walk of the auctions map on top of `totalEscrowed`, and
that cost a third of R11-2's already-known withdrawal ceiling: 500 lots went from
534,527 gas to 781,542 (53% → 78% of the message budget) and the crossing fell from
921/922 lots to **634/635**. The reserve is worth having; paying for it twice is
not. `escrowAndCount()` now collects the total and the count in a single pass and
the crossing is back to **886/887** — the ~1.05x residual is the counter increment
itself. R11-2's recommended running-counter fix would remove the remaining walk
entirely and is unchanged in priority.

---

## Also noted, not changed

**F-12's nonce orders issuances but not transfers.** Every transfer relays the
same nonce, so within one tenure the registrar cannot distinguish a fresh
`OwnerSynced` from an older one; what actually prevents an old relay landing is
TON's same-`(src,dest)` FIFO delivery. Replaying a captured relay reverts the
registry to a previous owner (a subsequent `ResyncOwner` restores it). Stated
honestly: this could only be produced by impersonating the collection address, not
from any attacker-controlled sequence of real messages, because `AskTransfer` and
`ResyncOwner` both read the item's live owner and the two hops are same-pair. It
is a latent dependency on a chain guarantee, not a demonstrated exploit, and the
fix touches a load-bearing guard. Pinned as a characterisation test.

**`SetRecord` guards on the item still throw rather than refund.** It is a free op,
so it never got the R8-12 treatment. Measured: a wrong-shape write with bounce
stripped leaves 0.298 GRAM in the item. The value is not destroyed — it lands in
the holder's own item and pays its rent — and refunding the not-the-owner case
would let a stranger make the item pay a forward fee. Left as is, deliberately.

**A collection-admin pre-mint makes DNS resolve a name the registrar reports as
available.** Converges correctly on a legitimate registration. Recorded because an
indexer trusting `isRegistered` will disagree with the zone while the pre-mint
stands.

---

## Verified clean, with the measurement

- **Opcode/shape collision matrix, exhaustive.** 22 canonical bodies × 4 targets ×
  2 authorised senders = 176 sends. Foreign opcodes accepted *and* mutating state:
  **zero**. The three-way `0x3c81aa02` collision is closed in both directions —
  the collection-shaped body at the item throws 402, the item-shaped body at the
  collection underflows with no state change and no forward.
- **Item body-length policy.** `SetRecord` at 354 bits → 418; at 353 → 0; at 353
  with 4 refs → 0 with only ref 1 stored, no state bloat.
- **Mint value chain at mainnet gas.** `MINT_VALUE` 0.08 → item born at 0.0708
  against a 0.05 floor, 41% headroom. The 6× gas price does not flip it.
- **Transfer chain at the item's exact asserted floor, mainnet gas.** 0.21 GRAM in,
  0.1575 reaches the registrar, registry follows the NFT, item ends at exactly
  0.05 — the V7-15 reserve holds. One nanoton less → 412, ownership unchanged.
- **Maximum resolver fan-out is funded.** 3/3 `SyncNameOwner` emitted at mainnet
  gas. No silent truncation.
- **Bounce handling.** No rollback exists anywhere, so no stale-rollback class
  exists: hand-delivered bounced bodies to all four contracts leave state
  unchanged in every case.
- **F-10 grace boundary is exactly aligned.** Measured at −2/−1/+0/+1 seconds,
  `registrar.isAvailable` and `item.withinGrace` are exact complements at every
  second and `dnsresolve` flips 8 → 0 at the same instant. No one-second window.
- **Reordered `UpdateExpiry` cannot shorten a term** (414). **Transfer racing
  renewal converges in both orders.**
- **Router derivation is sound.** Never-registered labels return
  `dns_next_resolver` matching the wrapper-derived item address — the same
  behaviour as mainnet `.ton`.
- **The value ledger inverted with margin, not marginally.** At the tier-6 hard
  floor, 111-byte name, 30% partners + 33% KOL, mainnet gas: the registrar goes
  from NET −0.0757 to NET **+0.1507**. Every tier at its hardcoded floor is now
  positive, and the 3-resolver worst case went from −0.00000007 to positive.

---

## Suite state

`npm run ci` green: `check:table` → `build` → `verify:scan` → `typecheck` → `test`.

```
Test Files  76 passed (76)
     Tests  1311 passed (1311)
```

Every fix above is pinned by a test that states the measured BEFORE number in its
comment, so a regression reads as a story rather than a bare inequality. Four
suites had tests that reproduced these findings; those are kept and inverted
rather than deleted. No assertion was weakened to get here — two were strengthened
(`R10WrapperGuards`' perturbation loop moved from "not zero" to exactly 402, and
`R11Operability` C2 gained a money assertion it did not have), and four tests that
were passing for the wrong reason — asserting `NET < 0` and `exit == 0`, both of
which a *refund* also satisfies — were fixed so they actually measure what they
claim.
