# R12 — records moved into the per-name NFT item (`.ton`'s architecture)

Removes the lower of the two scale ceilings found in R11-1, by keeping **no
per-name record state in any shared contract**.

---

## Why the obvious fix was not the fix

The instinct is "shrink `NameRecord` so more fit." Measured, that cannot work.

A TON hashmap with 256-bit keys is a **Patricia trie**: N leaves plus N−1 branch
nodes, so the per-entry cost is ~2 cells *regardless of payload*.

| dict value | measured cells/entry |
|---|---|
| 8-bit inline | 1.998 |
| 64-bit inline | 1.998 |
| 348-bit inline (a full `NameRecord`) | 1.998 |
| value in a ref | 2.000 |

The cost is the **structure**, not the data. An account is capped at 65,536 cells
(`ConfigParam 43 max_acc_state_cells`), so the only lever is **fewer entries per
contract** — which is exactly what `.ton` does, and now what we do.

Reproduce: `npx tsx scripts/_dict-overhead.ts`.

## What changed

**Before** — one shared resolver held `map<labelHash → NameEntry>` for the whole
namespace. An entry carrying a wallet record measured **4 cells**, capping
resolution near **16,000 names**. The failure was silent and unrecoverable: the
abort happens in the **action phase**, so compute returns exit 0, `refundAndStop`
never fires, and past the ceiling **a registration succeeds while `dnsresolve`
answers NOT FOUND**.

**After** — every name's records live in that name's own NFT item, at an address
derived from the name (`index = nameHash`). The collection became a **router**: it
consumes the label, derives the item address, and returns `dns_next_resolver`
pointing there. No shared contract grows with the namespace.

```
root        "\0ton\0emojiverse\0<name>\0"  -> ate "\0ton"         -> .ton collection
.ton coll   "\0emojiverse\0<name>\0"       -> ate "\0emojiverse"  -> our zone
our coll    "\0<name>\0"                   -> ate "\0<name>"      -> THAT NAME'S ITEM
that item   "\0"                           -> resolved, records
```

- `emoji_nft_item.tolk` — gains `records` + `recordCount`, an owner-only
  `SetRecord`, and its own `dnsresolve`. Item cells measured: **2 bare → 4 with a
  wallet record**, but now in one account *per name* rather than one account for
  *all* names.
- `emoji_nft_collection.tolk` — `dnsresolve` parses the label, hashes it, and
  delegates to the derived item address.
- `emoji_registrar_v4.tolk` — **unchanged.** The money path, commit–reveal,
  auctions and renewals were not touched, so nine rounds of hardening on them
  stand as-is.

## Security properties — preserved, and now stronger

Both are enforced **locally**, by the contract that owns the data, instead of by a
cross-contract push that could be dropped:

- **A sold name never resolves to the seller.** The wipe happens in the same
  transaction that moves ownership. Previously it travelled item → collection →
  registrar → resolver with `IGNORE_ERRORS` on the last hop, so an underfunded
  fan-out could leave the buyer owning a name that still paid the seller (V7-1).
  That window is now structurally impossible.
- **A lapsed name stops resolving.** The expiry check reads this contract's own
  term, so it can no longer drift from a replica (the F-7/F-10/R8-2 class).
- Re-registration after grace clears records; **renewal does not** (a renewal is
  not a change of owner).
- Record size (4 cells / 4092 bits) and category count (8) bounds carried over
  verbatim — and now a holder can only bloat their *own* item, whose rent they pay.

## Bonus: R9-1's open case and R11-7 both closed

R9-1 documented one shape as unfixable: *"if an operator points
`emojiverse.ton`'s `dns_next_resolver` at the COLLECTION, the collection is asked
`<label>\0` with no leading separator... a pass-through stub CANNOT serve that...
a property of the delegating design, not a patchable bug."*

A **router** has no such problem — it consumes the label itself. All three parent
shapes now resolve against the single collection address:

| parent | hands us | result |
|---|---|---|
| zone-style (root / `.ton` collection) | `"\0<label>\0"` | resolved |
| root-walking client (tonweb, OpenMask) | `"\0emoji\0<label>\0"` | resolved |
| `.ton` **domain item** | `"<label>\0"` | **resolved (new)** |

That also resolves **R11-7**: the descriptor's `resolver: <collection address>` is
now correct rather than the trap it was, and one address serves every role.

## Capacity

| | before | after |
|---|---|---|
| resolver / records | **~16,000 names** | **no shared limit** |
| registrar `names` map | ~32,600 names | ~32,600 names (unchanged) |

The binding constraint is now the registrar's own trie — **~32,600 names** — which
is the R11-1 remainder. Going past it means removing that map too (the full
item-centric `.ton` model), which makes availability and tier pricing async and
rewrites the money path. That was scoped out deliberately; this change is the
prerequisite for it, since records are already where they would need to be.

## Deploy consequences

- **Item and collection code hashes moved, and `ItemInitState` gained two fields —
  so every item address changes. Re-mine the vanity address.** This must be settled
  before the first mainnet mint; item addresses derive from
  `(itemCode, index, collection)`.
- **Do not `AddResolver` on the registrar.** The shared resolver stays deployed and
  functional as a legacy contract, but it is no longer in the resolution path and
  should take no new per-name state. This also removes `SYNC_VALUE` per
  registration from the ops budget.
- `SetResolver` / `collection_resolver()` are retained but **inert for
  resolution** — kept as a published-address courtesy and as the escape hatch back
  to a shared record contract.
- Front ends and the signer service must write records to
  `itemAddress(itemCode, nameHash, collection)` using `itemSetRecordBody`, not to
  the resolver. `SetRecord` keeps opcode `0xd4255c7a`; the item's shape simply
  drops `labelHash`, since an item already knows which name it is.
- **Known behaviour change:** querying an *unregistered* name now delegates to an
  uninitialised item address, so a client gets "no such contract" rather than a
  clean `(0, null)`. This matches `.ton` exactly — its domain items behave the same
  way — and every walker that handles `.ton` already handles it.

## Verification

`tests/R12ItemRecords.spec.ts` — 16 tests: both client models reach the item, the
delegated address equals `get_nft_address_by_index`, category-0 vs specific
lookups, wipe-on-sale, owner-only writes, lapse behaviour, clean slate on
re-registration, record survival across renewal, the size/count bounds, hostile
subdomains, and a measurement proving the collection does **not** grow per name.
