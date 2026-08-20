# R12 review — auditing the item-records change and everything around it

Three independent adversarial passes over the just-landed R12 change (records
moved into each name's NFT item), plus a dedicated verification of the two
resolution extensions.

**The two changed contracts came back sound.** The router's parsing, address
derivation and over-claim behaviour survived ~4,800 differential queries; the
item's storage, bounds and wipe semantics survived a full-ceiling stress. What did
not survive was **everything around them** — the operational surface still
described the pre-R12 architecture, and one instruction would have taken the entire
namespace dark on launch day.

---

## The one that would have broken launch

### R12-0 — CRITICAL (operational) · every runbook delegated `emojiverse.ton` to the wrong contract

`docs/ROOT_STRATEGY.md`, `docs/PRELAUNCH_RESOLVER_CHECK.md`, `docs/WALLET_INTEGRATION.md`,
`integration/PR_KIT.md`, `integration/emojiZone.ts`.

Every one of them said: point the `.ton` parent's `dns_next_resolver` at the
**resolver**, explicitly "NOT collection", justified as *"structural, not a bug to
be fixed later."* That was true before R12 — a `.ton` domain **item** hands the
remaining label bare, and the collection was then a pass-through stub that could
not serve it.

R12 inverted both halves. The collection became a router that consumes the label
itself (so the bare shape works), and records left the resolver (so the resolver
answers `resolved_bits = 0`). Following the instruction as written would have made
**every name in the zone unresolvable**, silently — no bounce, no exit code.

**Reproduced** against real mainnet bytecode, and now pinned:

```
delegate → COLLECTION :  32 → 88 → 8 → 64 → 8   RESOLVED to the holder
delegate → RESOLVER   :  32 → 88 → 8 → 0        dark
```

Fixed in all five files. `tests/R12ExtensionPaths.spec.ts` asserts both the working
chain **and** the failure of the old instruction, so it cannot drift back.

---

## Contract fixes

### R12-3 — HIGH · the item accepted the resolver's `SetRecord` body and wrote garbage

`emoji_nft_item.tolk`. The item's `SetRecord` originally reused the resolver's
opcode `0xd4255c7a`, on the same reasoning that lets the collection and item share
`0x3c81aa02` for `UpdateExpiry`. That reasoning does not hold here, and the
difference is **who builds the message**: `UpdateExpiry` is internal (only the
collection sends it), while `SetRecord` is built by a front end.

The two shapes are prefix-compatible — the resolver's carries a leading
`labelHash:256` — and Tolk's `lazy` parsing does not reject trailing bits. So a
front end that half-migrated (aimed at the item, kept the old builder) was
**accepted**: the item read `labelHash` as the category and the top bit of the real
category as the Maybe flag. Measured: **exit 0, recordCount 1, the wallet category
empty.** The UI reports success, the item pays rent on an unreachable record, the
name never resolves, and each mis-write burns one of the eight slots.

Fixed: the item's op is now `0x7e5a9c02`, so the old body fails loudly on the first
attempt. `tests/R10WireFormat.spec.ts` no longer lists SetRecord as a shared opcode,
with a note that a new user-facing entry there is a red flag.

### R12-1 — an expiry extension on a lapsed name revived the ex-holder's records
Past expiry+grace `dnsresolve` *masks* records but they remain in storage. Extending
the term un-masked them, bringing back the former holder's wallet record. The
registrar refuses to renew a lapsed name, so nothing reached it — which is exactly
the objection: the guard lived in a *different contract*, the coupling R12 exists to
remove. The item now clears stale records on its way through (R8-2's rule, moved to
where the data lives).

### R12-2 — a self-transfer wiped records
The wipe fired on every transfer, including one to your own address. The property is
about a name **changing hands**, so it is now conditioned on `newOwner != owner`. A
genuine sale still wipes.

### R12-4 — exit-code collisions on the new op
`403` meant both "not your name" and "reserved, non-transferable"; `405` meant both
"never minted" and "record too big". Pinned to the resolver's numbers for client
parity — correct there, wrong here, because the resolver had no `NOT_INIT` or
`RESERVED` to collide with. Owner-failure now reuses this contract's own
`ERR_NOT_OWNER` (401), the identical condition `AskTransfer` raises;
`RECORD_TOO_BIG` took a fresh 416.

### R12-5 — category 0 was writable but unreadable
Category 0 is TEP-81's "return the whole dict" selector, so `dnsresolve` intercepts
it before any lookup. A record stored there consumed one of the eight slots and
charged rent for data unreachable by construction. Now refused (417).

---

## Tooling and coverage

### R12-6 — the vanity miner could not run at all
`scripts/mine-vanity-address.ts` read `build/<Name>.compiled.json` and decoded a
`.hex` field; `build.mjs` has only ever emitted `build/<snake_name>.boc.b64`, and
the contract names passed to it never existed. It died on ENOENT before mining a
single salt. `docs/ROOT_STRATEGY.md` already documents the identical dead loader in
another script; the fix was never carried across.

That mattered acutely: **R12 changed `ItemInitState`, so every item address moved
and the vanity address must be re-mined before the first mint** — and the one
instruction on that critical path was unexecutable. Fixed and verified end to end;
it now mines against the current collection hash.

### The coverage illusion — 58 tests exercised only the legacy resolver
The flagship `tests/MainnetDnsChain.spec.ts` delegated the real mainnet domain item
to the **shared resolver** and asserted a 4-hop walk ending there. That is the suite
`LAUNCH_READINESS.md` cites as *"the last place where our tests pass and the product
works were different claims."* The shipping chain is five hops ending at the item,
and it had **zero coverage** — which is precisely why R12-0 could sit in five
documents unchallenged.

`tests/R12ExtensionPaths.spec.ts` closes it (8 tests, below).

### Other operational fallout, fixed
- `scripts/deploy-localnet.ts` asserted `resolverCount() === 1` and a 48-bit zone
  walk; a correct R12 deploy is 0 and a full-label consume, so the script always
  exited non-zero and never printed its instructions. It also sent `AddResolver`,
  which R12 says not to.
- `scripts/localnet-name.ts` wrote the wallet record to the resolver, then failed
  its own walk — the script the OpenMask demo depends on.
- `wrappers/EmojiResolverV2.setRecordBody` now carries an `@deprecated` marker
  explaining where to write instead; it sits in the module everything imports
  `CATEGORY_WALLET` from and was the path of least resistance for a front-end dev.
- Stale code hashes and hop tables in `LAUNCH_READINESS.md`, `VANITY_ADDRESS.md`,
  `FRONTEND_TOUCHPOINTS.md`, `MIGRATION_RUNBOOK.md`.

---

## Both extensions, verified end to end

`tests/R12ExtensionPaths.spec.ts` drives real mainnet root / `.ton` collection /
`.ton` domain item bytecode, in the configuration we actually ship.

**`.emojiverse.ton` — 5 hops**
```
mainnet root → .ton collection → emojiverse.ton ITEM → our collection → our item → wallet
       32              88                  8                  64              8
```
The domain item hands us the label **bare** — the shape R9-1 recorded as
unserveable. R12b's consume-the-separator-if-present is what makes the production
chain work at all.

**`.emoji` — 3 hops**, via a config-#4-style native root (`dns_parent` mode 3):
```
.emoji root → our collection → our item → wallet
```

Also pinned: a client entering **at** our collection resolves under all three query
shapes (zone-table `\0<label>\0`, root-walking `\0emoji\0<label>\0`, item-style
bare `<label>\0`) and all three land on the same item; both extensions answer the
**same** wallet for one registration; a transfer re-points both at once with no
per-zone work; and a lapsed name goes dark on both, dying **at the item** — the
contract that owns the term is the authority.

---

## Verified clean (measurements behind each)

- **Router.** ~4,800 differential queries against an independent model: `0 ≤ bits ≤
  input`, byte-aligned, and whenever a `dns_next_resolver` is returned the remainder
  is exactly one `\0`. Only exit 0 or throw 70 ever escapes — stricter than mainnet
  `.ton`, which throws 201 on `\0\0`. Address derivation is exact for every shape ×
  label including all six off-by-one hash variants. Builder overflow unreachable
  (127-byte slice cap → ≤1016 bits). No input makes the collection point at itself.
  Gas 11,152 vs mainnet `.ton`'s 9,455 for the same query.
- **Item storage.** Worst case **873 bits / 2 refs** — the arithmetic maximum, so no
  brick path. Tested with 8 × 4-cell records *plus* a 1023-bit/4-ref content tree:
  transfer, UpdateExpiry and ResyncOwner all exit 0.
- **`recordCount` never drifts** from the dict across set/delete/overwrite
  interleavings; the 8-cap cannot be exceeded or underflowed.
- **The wipe fires exactly where it must.** Does not fire on renewal, MakePermanent,
  `AskStaticData`, a bare top-up, a refused transfer, or a stranger's permissionless
  `ResyncOwner` (V7-14 stays closed).
- **`dnsresolve` on the item is total.** 18 subdomain shapes × 4 categories; the only
  throw is 70 on ragged input; lapsed → `(0,null)` for every category.
- **`tonDnsClient`** follows `dns_next_resolver` generically and needs no change —
  verified on both the 2-hop and the 5-hop chain. `verifyPrimaryName` still works
  with the forward record in the item.
- **`opsReserve()`/`freeBalance()` at 0 resolvers** are correct, and registration is
  cheaper without the fan-out.

## Known behaviour change (matches `.ton`)

An **unregistered** name now delegates to an uninitialised item address, so a client
gets "no such contract" at the last hop rather than a clean `(0, null)`. Mainnet
`.ton` behaves identically for unregistered domains, so every walker that handles
`.ton` handles this — but monitoring that reads a hop-2 exception as an outage needs
updating, and `tonDnsClient` should collapse it into `not found` for UI purposes.

## Still open (unchanged by this round)

The registrar's own `names` map remains a ~32.6k-name trie — the R11-1 remainder.
Going past it means the full item-centric model, which makes availability and tier
pricing async. Separate decision, documented in `AUDIT_R10_R11.md`.
