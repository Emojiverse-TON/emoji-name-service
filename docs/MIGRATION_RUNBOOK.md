# Migration Runbook — what to do if a defect surfaces after launch

## The design commitment this protects

None of these contracts carry `SETCODE`. They are immutable, and that is
deliberate: it is the only reason "renewals can never rise", "the cap is one
number, forever", `LockPrices()` and `LockNormalizationPolicy()` are *true*
rather than aspirational. An upgradeable registrar quietly voids every one of
those promises, because admin could rewrite the rule behind the promise at any
time. **Do not add `SETCODE`.** An auditor will flag it harder than anything it
would fix.

The cost of that choice is that a post-launch defect is answered by deploying a
**new registrar**, not by patching the old one. This document is that procedure.

---

## What survives a migration, and what does not

| Contract | On migration | Why |
|---|---|---|
| **NFT collection** | **Never redeploy** | Item addresses derive from `(nameHash, collection)`. Redeploying it orphans every NFT ever minted. |
| NFT items | Survive untouched | Their address does not depend on the registrar at all. |
| Resolver | Survives; re-point it | `SetRegistrar` (admin-only) accepts the v5 address. |
| Registrar | Replaced | The thing being fixed. |
| Reverse contract | Survives | Never referenced the registrar directly. |

**The collection is the permanent anchor.** That reframes the vanity-address
mining step in `docs/VANITY_ADDRESS.md`: it is not cosmetic. It is the one
address you are committing to for the life of the project, and the contract that
most needs to be right before you deploy it.

---

## Why `AdminImport` exists

`AdminMint` could carry ~90% of a migration on its own — any name, any tier, any
owner, permanent included. The gap is exactly one thing: it computes
`expiry = now + numYears * YEAR`, so every holder would be rounded to a whole
year. Some would gain time, some would lose time they had paid for. For a rental
namespace that is not acceptable.

`AdminImport` takes an explicit `expiresAt`, `isPermanent`, **`syncNonce`** and
**`isReserved`** and nothing else changes. It grants **no authority `AdminMint`
does not already have**, and is deliberately *stricter* in one respect:

```
AdminMint    may re-issue a name that is past grace   (assertAvailableForIssue)
AdminImport  may only ever CREATE                     (refuses any existing name)
```

It is bound by every namespace rule — attestation, skin tones, confusables,
byte budget — and by `MAX_TOTAL_TERM`, so migration cannot be used to grant a
term the namespace would not otherwise allow.

### R14-4 — the two fields that make an import *lossless*

Both were added because the procedure below, driven against the real contracts in
a sandbox, produced permanently-broken names — and neither failure was visible
from the reconcile step this document already prescribed. The measurements are
pinned in `tests/R14Batch2Fixes.spec.ts` D1-D3.

**`syncNonce` — carry it, always.** The nonce is not a counter of the registrar's
writes. It is the token the **item** echoes back through `OwnerSynced`, and the
F-12 guard drops any relay whose nonce does not equal the registry record's. The
item survives a migration untouched, so it keeps whatever nonce it was last
minted with. Before this field existed, `issueName` hardcoded `1` for any name it
had not seen, so **every name that had ever been transferred** (item nonce ≥ 2)
imported into a state where the item and the new registry could never agree
about ownership again: the holder sells, the NFT moves to the buyer, the relay is
dropped, and v5 keeps the **seller** — forever, with `AdminImport` unable to
overwrite and no `SETCODE`.

Read it from the source item's `get_tier()` (which returns `(emojiCount,
syncNonce)`) or the source registrar's `syncNonceOf(nameHash)`. They agree unless
that pair is already broken; if they disagree, take the **item's**, because the
item is what will be echoing it back. Pass `0` only for a name that has never had
an NFT item — `0` means "no history, derive one".

**`isReserved` — carry it for foundation singles.** `sendMint` used to hardcode
`false`, so importing a reserved single silently **released it into the market**:
measured `true → false`, and the item deployed transferable. R7-5 forbids
flipping the flag back ON mid-life (that is a seizure primitive), so there was no
way back.

---

## Procedure

### Phase A — before anything moves

1. **Snapshot the registry off-chain.** For every `nameHash`: `owner`,
   `expiresAt`, `emojiCount`, `isPermanent`, **`syncNonce`**, **`isReserved`**.
   Getters: `ownerOf`, `expiryOf`, `emojiCountOf`, `isPermanent`,
   `syncNonceOf` on the registrar, and `get_name_record()` /
   `get_tier()` on each **item** for `isReserved` and the item's own nonce. Take
   it at a known block and record the seqno.

   Snapshot the item's nonce, not just the registrar's, and use the **item's** if
   they differ — the item is the party that will echo it back. See R14-4 above
   for what happens when this field is wrong.
2. **Freeze issuance on v4.** There is no pause op by design, so this is an ops
   action: stop the mini-app from producing attestations. Names already held are
   unaffected; renewals should keep working during the window.
3. **Settle or cancel every live auction lot.** A lot in flight cannot be
   migrated — the bid is escrowed in the v4 balance. Let each one settle
   naturally, or `CancelAuction` while unbid.
4. **Withdraw only `freeBalance()`.** Never the full balance; the difference is
   bidder escrow (F-5) — and, since R14B1-14, the **per-name rent reserve**.
   Before that fix this step was the finding: the reserve was a flat 0.05 GRAM in
   the shipping zero-resolver config, so `freeBalance()` over-reported by
   ~16 GRAM at 10,000 names, and an operator who followed this line and then went
   quiet saw the account run dry on day 28 and **FREEZE on day 56** (day 21 at
   32,000 names). A later 50 GRAM top-up did **not** revive it — state stays
   frozen and every getter throws. `freeBalance()` now reserves
   `totalNames * 0.0016 GRAM` and agrees with the `WithdrawFees` check to the
   nanoton, so following this line is safe again.

### Phase B — deploy v5, **without wiring it to the NFT layer yet**

5. Deploy the v5 registrar. **Do not redeploy the collection.**
6. **Do NOT call `SetNftCollection` yet.** Leave `nftCollection` unset through
   the whole import. See "Import before the cutover" below — this single ordering
   choice is what makes the migration lossless, and it is free.
7. `~~AddResolver(existing resolver)~~ — R12: DO NOT. Records live in each name's item; wiring the legacy resolver re-creates the shared-state ceiling and a split brain` on v5.
8. **Do NOT call `SetMinter(v5)` yet either.** The collection stays pointed at v4
   until the import is reconciled.

### Phase C — import (v4 is still the minter, v5 is not yet wired)

9. For each name in the snapshot, send `AdminImport` with the **recorded**
   `expiresAt`, `isPermanent`, `syncNonce` and `isReserved`. Batch these; each
   needs the ops budget plus headroom (see gas note below).
   **R14B1-16: sign the batch AS IT IS SENT, not in advance.** `MAX_SIG_WINDOW`
   is 3600 seconds, so an attestation is refused with 425 once it is more than an
   hour old. That is deliberate and it lands hardest here: a migration is the one
   place signatures are produced in bulk and handed to a script, which is exactly
   why they were a 73-year bearer credential before the bound existed. Size each
   sub-batch so it clears well inside the window, and re-sign anything that does
   not.
10. **Reconcile.** Re-read every name from v5 and diff against the snapshot —
    `owner`, `expiresAt`, `isPermanent` **and `syncNonceOf`**. `totalNames` on v5
    must equal the snapshot count. Any mismatch is a name that silently failed;
    investigate before proceeding. A nonce mismatch is as serious as an owner
    mismatch and is invisible to a diff that does not look for it.

### Phase C′ — the cutover, once and only once the import reconciles

11. `SetNftCollection(existing collection)` on v5. V7-18b allows the **first**
    wiring unconditionally, so a registry full of imported names is fine; what it
    forbids is re-pointing a live one.
12. `SetMinter(v5)` on the collection — v5 can now mint and reassign items.
13. `SetRegistrar(v5)` on the resolver, if one is wired — v5 can now bind owners
    and terms.
14. Re-point the front end and signer service at v5. Remember that the signer's
    attestations are **domain-separated to one registrar address and one issuance
    path** (V7-29 / R14-1), so nothing signed for v4 works on v5 and nothing
    signed for `AdminImport` works on any other door.

At this point v4 is inert: it can no longer mint (not the minter) and can no
longer sync (not the registrar), but it still holds the old records harmlessly.

### R14-4 — IMPORT BEFORE THE CUTOVER. The ordering is the fix.

The previous version of this procedure cut the minter over in Phase B and then
imported. That is **lossy in two ways at once**, and both are silent:

* Every import after the cutover re-mints the item, and `InitOrReassign` wipes
  `records` and overwrites `content` **unconditionally** — it has to, because a
  re-issuance must never let a new holder inherit the previous one's wallet
  binding. Applied to a migration, that destroys the TEP-81 records of every
  holder who had ever set one, at the exact moment they are least likely to be
  watching. The R12 note at the bottom of this document — "records survive a
  registrar migration untouched" — was true of the *contracts* and false of *this
  procedure*.
* The mint hop also costs `MINT_VALUE` (0.08 GRAM) per name for a write that
  changes nothing, because the item already holds the correct values.

Importing while `nftCollection` is unset skips `sendMint` entirely
(`issueName` only sends when a collection is configured), so the items are never
touched, records and content survive, and the imports are cheaper. With
`syncNonce` carried, v5 and each item agree the moment the minter is cut over.

**The old bucket A/B/C split is gone.** It existed to separate names that could
be imported cleanly from names that would lose records and names that would lose
their sync link; with the nonce carried and the import ahead of the cutover,
every name is in one bucket and takes one path.

### Phase C″ — the transfer window

15. Anyone who transferred a name between the snapshot and the cutover has an
    item whose owner is ahead of what you imported. Fire the **permissionless**
    `ResyncOwner` on those items after step 12: the item re-drives its true owner
    up to v5, and because the import carried the nonce, F-12 accepts it. Without
    the carried nonce this relay is dropped and the divergence is permanent.
16. If the two ever disagree in the *other* direction — an item that is not from
    the current issuance at all, e.g. because a mint was dropped or a collection
    admin minted over it — the repair is the registrar's permissionless
    **`AdoptItem`** (R14-3). It re-mints the item from the record v5 holds and is
    refused by the item (exit 421) whenever the item is already in step, so it
    cannot reassign a live name. `ResyncOwner` moves the owner **up**;
    `AdoptItem` moves the issuance **down**; neither can do the other's job.

    **Send at least 0.52 GRAM** (`ADOPT_ITEM_MIN_VALUE`), not the 0.1 earlier
    rounds quoted. R25-4 made the repair fund the item with `MINT_VALUE_FUNDED` —
    the same value an issuance sends — because the old 0.08 leg landed a repaired
    item on 0.078, a **9.17-year freeze horizon against a term the registry sells
    for ten**, with every getter reading healthy. Under 0.52 the op refuses with
    **406 and refunds**, so an under-funded attempt costs fees only. Overpaying
    does *not* fund the item further; to add rent to an item, send the ITEM a
    plain GRAM transfer with an empty body — it accepts one from anyone, at any
    amount, and that is the cheap permissionless heal.

    R25-5: an adopt that CHANGES THE OWNER now also clears `isReserved`, so a
    foundation-seeded single that was later sold and then repaired is
    transferable by its rightful owner instead of stuck at 403 forever. It
    cannot clear the flag on a name the foundation still holds in the registry —
    the owner is read from the `names` record, so `ownerChanged` is false there.

### Phase D — close the door

17. **`LockImports()`.** One-way, no unlock, nothing clears it. After this,
    `importsLocked()` returns true forever and the ability to write an arbitrary
    expiry is gone.

Step 17 is the one that matters for your audit posture. Until it is pulled,
"admin can issue a name with any term" is true. After it, it is provably false
and an auditor can verify that from a get-method.

---

## Notes

**Gas.** `AdminImport` runs the same byte walk as every issuance path
(~1,250 gas per name byte). At 111 bytes that is ~163k gas ≈ 0.065 GRAM, and
unlike a registration there is no fee to absorb it. Send `ops + ~0.1 GRAM`
headroom per import.

**Names in grace.** Import them with their real `expiresAt` even if it is in the
past — the grace window carries over correctly, and the holder keeps their right
to renew. Do not silently extend them.

**Two admin-controlled loops worth a ceiling.** `totalEscrowed()` walks the whole
auctions map on every `WithdrawFees`, and `countResolvers()` walks the resolver
set on every registration. Neither is attacker-reachable, but a 100-lot drop
makes withdrawals expensive, and each resolver added raises the cost of *every
future registration* permanently. Document a working ceiling (say 20 concurrent
lots, 3 resolvers) even though nothing enforces it.

**Do not migrate for a non-defect.** A pricing change is `SetFirstYearPrice`. A
partner change is `SetPartner`. A resolver upgrade is `AddResolver` — the
registrar already supports running v2 and v3 in parallel. Migration is for
things that cannot be fixed any other way.


## R12 note — records survive a registrar migration untouched

Because the COLLECTION is not redeployed, every item address (derived from
`(itemCode, index=nameHash, collection)`) is unchanged, and records live in the
items. A v5 registrar migration therefore does **not** require holders to
re-set anything. Only the registry record moves.

**R14-4 amendment.** That is a property of the CONTRACTS. It is only a property
of the PROCEDURE if the import happens before the minter cutover — see Phase C
above. An import that runs while v5 is already the minter re-mints every item,
and `InitOrReassign` wipes records unconditionally, so the paragraph above was
true of the code and false of the runbook. Ordering, not a contract change, is
what makes it true of both.
