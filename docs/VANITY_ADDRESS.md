# Vanity Collection Address

The NFT collection address is the one people see as "the Emoji Name Service
collection" on Getgems and in explorers. It can end in `Emoji`.

## How it works
A TON contract address is the hash of `(code, initial data)` — you cannot choose
one, you search for one. `CollectionStorage.vanitySalt` is an inert `uint64`,
never read by any handler, whose only job is to move that hash.

> **R14 batch 1 (2026-08-05): the collection code hash moved AGAIN, to
> `7CF94061444275C5`, and the ITEM code hash to `BC2C3326515DD0BE`.** (Batch 2,
> earlier the same day, had moved them to `B3E08C1446F9ED34` and
> `B84142402B8A297C`.) The collection changed because `CancelResolver` gained the
> "nothing pending" guard its three siblings already had; the item changed
> because a TEP-62 `transfer` body that stops before `forward_payload` is now
> refused with 708 instead of moving the name and emitting an unparseable
> `ownership_assigned`.
> Any salt mined against an earlier build is dead — re-mine against this one.
>
> Both halves moved, which is the worst case for this file: the collection hash
> changes the collection's own address, and the item hash changes every item
> address independently of it. R14-3 added the `adopt` bit to `Mint` /
> `InitOrReassign` and the item's repair branch; R14-7 added the staged
> `pendingRoyalty` slot to `CollectionOps`, which changes the collection's
> INITIAL DATA layout as well as its code — so, exactly as in R7-11, the storage
> cell the miner hashes is different too, not only the code.
>
> **This is still ahead of the first mainnet mint, which is the only moment it
> can be fixed.** Re-run `npm run build`, confirm both hashes above, then mine.
>
> Historical: Round 7 moved the collection hash to `52A961292F7F0C9D`; R12 moved
> every item address via `ItemInitState`; R14 batch 1 moved the item again.
>
> The R7-11 handover work also changed the collection's **initial data layout** —
> `CollectionStorage` gained a nested `ops` ref carrying royalty plus the pending
> admin/minter slots — so the storage cell the miner hashes is different too, not
> only the code. Re-run `npm run build` and confirm the hash above before mining;
> a salt found against a stale `wrappers/EmojiNft.ts` will produce an address the
> real deploy never lands on.

## Two hard constraints
1. **Mine only when the collection contract is FINAL.** The address depends on
   the code hash. Any later edit to `emoji_nft_collection.tolk` invalidates the
   salt.
2. **Mine before the first mint.** Every NFT item address derives from the
   collection address, so changing it afterwards moves every item.

## The salt is a function of TWENTY-TWO inputs, and the file is how they stay put

Measured, one mutation at a time, in `audit/round31/deploy/F8_input_set.spec.ts`
(F8-A2). Each of these moves the collection address:

| input | how it reaches the collection's genesis cell |
|---|---|
| `admin` `vanitySalt` | written into `CollectionStorage` directly |
| `collectionUri` `commonUri` | the two metadata cells |
| `royaltyNumerator` `royaltyDenominator` `royaltyDestination` | TEP-66, inside `CollectionOps` |
| `signerPublicKey` `feeDestination` `referralBps` `adminTimelock` | registrar genesis → `minter` |
| `commitMinDelay` `commitMaxAge` `permanentPrice` | registrar genesis → `minter` |
| `prices.p2` … `prices.p67` (five) | registrar genesis → `minter` |
| `emoji_registrar_v4` code | registrar address → `minter` |
| `emoji_nft_collection` code | the collection's own code hash |
| `emoji_nft_item` code | a ref inside `CollectionStorage` |

The only `DeployPlanOptions` fields that do **not** move it are
`emoji_resolver_v2`'s code, `withLegacyResolver` and the three per-message deploy
values. Both halves of that partition are asserted, and the field list is parsed
out of `scripts/deployPlan.ts`, so an input added to `buildDeployPlan` without a
measurement makes the spec red.

**R31-F8: the miner writes all of them to `deploy-config.json` and the deploy
script reads nothing else.** Before that round the two scripts read *different*
environment — the miner refuses to run without `ROYALTY_DEST`, which the deploy
script never read — so following the miner's own printed instruction produced a
different address (salt 12345: mined `EQCxQ2ss…dZzLTMkh`, deployed
`EQAD6Ksv…tlNUVdui`), and eleven of the inputs above were not settable at all.
`scripts/deploy-localnet.ts` now refuses every one of those env vars and aborts
unless the canonical digest, the round-tripped config, all three addresses and the
four `build/` code hashes reproduce from the file.

## Running it
```bash
MNEMONIC="…24 words…"                        \
SIGNER_SEED=$(openssl rand -hex 32)          \
COLLECTION_URI=https://…/collection.json     \
COMMON_URI=https://…/items/                  \
ROYALTY_DEST=EQ...                           \
FEE_DESTINATION=EQ...                        \
SUFFIX=Emoji npx tsx scripts/mine-vanity-address.ts
```
`ADMIN` is **derived from `MNEMONIC`**, not typed: the deploy script sends every
wiring message from that wallet and all three are admin-only, so the admin baked
into genesis has to be it. Passing `ADMIN` as well is allowed and cross-checked;
passing a *different* one is refused (R30/D1-d). `MINTER` is not an env var at
all — the minter is the registrar, and it is derived.

Anything not passed takes its `scripts/deployPlan.ts` default and the **resolved**
value is what gets frozen, so a later change to a default cannot move the address
under a mined salt. `PRICE_P2` … `PRICE_P67`, `REFERRAL_BPS`, `ADMIN_TIMELOCK`,
`COMMIT_MIN_DELAY`, `COMMIT_MAX_AGE` and `PERMANENT_PRICE` are all settable here
and nowhere else.

Parallelise — every worker needs the identical env, or they are mining *different*
collections. Give each its own output file, keep the winner's, discard the rest:
```bash
for i in 0 1 2 3 4 5 6 7; do
  WORKERS=8 WORKER_ID=$i DEPLOY_CONFIG=deploy-config.$i.json \
    MNEMONIC="…" SIGNER_SEED=… COLLECTION_URI=… COMMON_URI=… \
    ROYALTY_DEST=EQ... FEE_DESTINATION=EQ... \
    npx tsx scripts/mine-vanity-address.ts &
done
```

## A rehearsal, without an hour of searching
`MINE=0` freezes the config at `VANITY_SALT` (default 0) without searching, down
the identical code path — so a localnet rehearsal exercises the same gate a launch
does. It is not a way around the file; there is no path that skips it.
```bash
MNEMONIC="…" MINE=0 ALLOW_PLACEHOLDER_CONFIG=yes \
  npx tsx scripts/mine-vanity-address.ts
```

## Expected cost
48-char base64url addresses over a 64-symbol alphabet. `Emoji` with free
capitalisation on all five letters = 2^5 = 32 acceptable strings out of
64^5 ≈ 1.07e9 → **~33.5 million attempts** on average.

Measured **~13,000 addr/sec** single-core → **~43 minutes**, or under 10 minutes
across 8 workers. Note this is an expected value, not a bound: it's a geometric
distribution, so an unlucky run can take 2–3× longer.

## Longer suffixes, for reference
| Suffix | Expected attempts | 1 core | 8 cores |
|---|---|---|---|
| `moji` (4) | ~1.05M | ~1.3 min | ~10 s |
| `Emoji` (5) | ~33.5M | ~43 min | ~5 min |
| `Emojis` (6) | ~1.07B | ~23 h | ~3 h |

## Before deploying
Nothing to do by hand any more, and that is the point. `scripts/deploy-localnet.ts`
re-derives the registrar, collection and resolver addresses from
`deploy-config.json`, re-hashes the four `build/` artifacts against the ones
recorded in it, and re-runs `buildDeployPlan` to prove the config round-trips —
then prints the whole config and the digest and **aborts before sending anything**
if any of it disagrees. A recompile between mining and deploying fails there, with
the code hash named as the cause rather than the address as the symptom.

The one value that is *not* in the file is `SIGNER_SEED`: it is a secret, so only
its public key is recorded, and the deploy script derives the key from the seed you
pass and refuses if it is not the one that was mined against.

## What this does not do
It doesn't affect security, resolution, or anything on-chain — the salt is inert
and the address is otherwise an ordinary contract address. It is purely a
branding surface. Worth doing because it's free and permanent; not worth
delaying launch for.
