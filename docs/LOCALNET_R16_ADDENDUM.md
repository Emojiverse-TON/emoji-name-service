# Localnet dress rehearsal — R16 addendum

Read `docs/LOCALNET_DRESS_REHEARSAL.md` for the whole procedure. This file is the
**delta** for the R16 build, plus the two legs that document does not cover:
auctions, and the resolution behaviour R16-2 changed.

---

## 0. What is different about this build

Three of the four contracts moved.

| contract | R15 build | **R16 build** |
|---|---|---|
| `emoji_registrar_v4.tolk` | `BBE1E98F85E9A0D4` | **`AB78CC6F292C47DB`** |
| `emoji_nft_collection.tolk` | `7CF94061444275C5` | **`A275977FCAA5ADCE`** |
| `emoji_nft_item.tolk` | `BC2C3326515DD0BE` | **`328EAD3576E03664`** |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` | `80F5745235B51CAD` |

> **The item hash moved, so every item address moved.** Section 4 of the dress
> rehearsal ("Mine the vanity collection address") is **no longer optional if you
> mined a salt against the old build** — the salt is bound to the item code
> through the collection's data. Re-mine before you deploy, or accept a
> non-vanity collection address for the rehearsal. For mainnet it is mandatory.

Wire change to be aware of if you have any tooling that hand-builds bodies:
opcode `0x3c81aa02` (`UpdateExpiry` / `UpdateExpiryReq` / `UpdateExpiryFwd` /
`UpdateExpiryReqFwd`) gained a **trailing `uint32` syncNonce** on all four
shapes. The shipped wrappers already carry it.

Stage 2 of the rehearsal pins the hashes, so it will tell you if you are on the
wrong build:

```bash
node build.mjs
npx vitest run tests/R13LocalnetRehearsal.spec.ts
```

---

## 1. Order of operations for this run

Unchanged from §10 of the dress rehearsal except the re-mine:

```bash
curl -s http://127.0.0.1:8123/api/v2/getMasterchainInfo | head -c 200
node build.mjs
npx vitest run tests/R13LocalnetRehearsal.spec.ts          # pins the R16 hashes
export MNEMONIC="…24 words…"
ALLOW_PLACEHOLDER_CONFIG=yes \
  npx tsx scripts/mine-vanity-address.ts                   # RE-MINE + freeze deploy-config.json
npx tsx scripts/deploy-localnet.ts                         # prints the address to fund
#   fund the UQ… address from the faucet
npx tsx scripts/deploy-localnet.ts                         # deploys, wires, 42 checks
#   the salt travels in deploy-config.json — do NOT set VANITY_SALT, it is refused
npx tsx scripts/preflight-check.ts
npx tsx scripts/localnet-name.ts 🚀🌙
NAME=🚀🌙 npx tsx scripts/preflight-check.ts
```

**Do not pull `LockNormalizationPolicy()` yet** if you intend to run the auction
leg below — leg C deliberately exercises the policy-abort path, which that lock
closes permanently. Pull it at the end, and confirm the abort path then answers
438, which is the launch posture.

---

## 2. Leg A — the four Tonkeeper checks

§8 of the dress rehearsal covers the mechanics and the bounce-flag landmine. Its
§11 caveat still stands and is the thing to solve first: **Tonkeeper resolves via
tonapi, which does not know your local node.** Point it at an opentonapi
instance backed by your localnet, or the wallet leg proves nothing about the
wallet.

| # | check | what proves it | what a failure means |
|---|---|---|---|
| A1 | the name resolves to the right wallet | type `🚀🌙.emojiverse.ton` (or your local zone) in the send field; the resolved address must equal `ownerOf(nameHash)` on the registrar | if it resolves to nothing, compare against `localnet-name.ts`'s model A/B/C walks — if all three pass on-chain, the gap is the wallet's resolver, not the chain |
| A2 | funds actually arrive | send a real transfer to the resolved name; confirm the balance moves | §8.2 is the one to read first — a bounce-stripping wallet is how value gets confiscated on a refused op |
| A3 | the NFT displays correctly | the name's item shows in collectibles with image, name and collection grouping | a blank or ungrouped item is usually the base URI's trailing slash (preflight covers it) or an indexer that cannot reach your node |
| A4 | transfer, then re-resolve | move the NFT to a second wallet; the name must resolve to the **new** owner, and the old owner's records must be **gone** | this is the R16-2 area — see leg B, which tests it properly |

---

## 3. Leg B — the resolver, and the R16-2 fix

`localnet-name.ts` already walks all three client models. The additions worth
running on a real node:

**B1 — lifecycle boundaries.** The sandbox agrees with the chain here, but the
clock does not, so it is worth seeing once:

- resolve while live → the owner's address
- resolve inside grace (`expiry + 1s` … `expiry + GRACE − 1s`) → still resolves
- resolve at exactly `expiry + GRACE` → **dark**
- re-register to a different wallet → resolves to the new owner, old records gone

**B2 — wipe on transfer.** Set a wallet record, transfer the item, then resolve.
The record must be gone **in the same transaction** that moves ownership. A
seller must not be able to leave a forward-verifiable claim behind. (This is
STATUS.md's "reverse contract × wipe-on-transfer" gap; it is now covered in the
sandbox, and this is its first run on a real node.)

**B3 — the R16-2 fix itself.** This needs the diverged state, which takes a
minter rotation, so it is optional on a first pass. The shape:

1. `SetMinter` the collection away from the registrar, wait the timelock,
   `ApplyMinter`.
2. Let a name lapse past grace with a wallet record set, then re-register it to a
   **different** wallet. The registrar accepts; the mint does not land.
3. Rotate the minter back.
4. Fire `PushTerm` (permissionless) — or just have the new owner renew.
5. **Expected on this build:** the item's records are wiped and the name resolves
   to nothing. On the R15 build it resolved to the *previous* holder.
6. `AdoptItem` then rebinds the item to the new owner.

**B4 — the over-fix control, which matters more than B3.** Renew a healthy,
in-step name in the last seconds of its grace window so the message *lands* past
grace. Its records **must survive** — that is R12-1-FIX, and the R16-2 gate was
built specifically not to re-open it. If B4 wipes, stop and tell me.

---

## 4. Leg C — the auction system

Not covered by the dress rehearsal at all. `StartAuction` is admin-only; bidding
and settling are permissionless.

**C1 — the happy path.** `StartAuction` a single (needs a `startAuction`-purpose
attestation — `ATT_PURPOSE.startAuction`, not the reveal purpose), take a first
bid at the start bid, outbid it, settle after the window. Check:

- the outbid leader is refunded **in full** (they should not pay the forward fee)
- the winner gets the name and the NFT mints
- `totalEscrowedBids()` returns to 0

**C2 — the boundaries.** Bid the same amount again → 432. Bid `minNextBid − 1` →
432. Bid at exactly `endsAt` → 430. Bid at `endsAt − 1` → accepted, and the close
extends by exactly one hour (soft close). Settle twice → 429. `CancelAuction` on
a lot that holds a bid → 431.

**C3 — the R16-1 fix.** This is the one worth doing on a real node, because it is
the finding the round turned on and the sandbox's gas schedule is not mainnet's.

1. List a lot, take a bid.
2. `SetNormalizationPolicy` to a different hash while the lot is live — this is
   what invalidates the lot.
3. Settle at the documented 0.05 GRAM floor.
4. **Expected on this build:** the winner is refunded, `skippedActions == 0`, and
   the shortfall is at most the registrar's float deficit. On the R15 build a
   short float meant the winner received **nothing** and the escrow became
   admin-withdrawable.
5. Confirm `WithdrawFees(hammer)` answers **449** afterwards — the escrow must not
   have been reclassified as revenue.

**C4 — the residual, which is not fixed.** `auc.highBidder` still has no basechain
guard, so a masterchain bidder costs the registrar 3.1× per outbid cycle. If your
localnet lets you fund a masterchain wallet, bid from it and watch
`freeBalance()`. The clamp means you can no longer lose a whole bid to it, but
the drain is real and the one-line guard in `PlaceBid` is still worth adding.

**C5 — after everything.** Pull `LockNormalizationPolicy()` and confirm
`SetNormalizationPolicy` then answers **438**. That is the launch posture, and it
closes C3's door permanently.

---

## 5. What to send me

For anything that does not match, the useful three lines are: the command you
ran, the full output, and what `npx tsx scripts/preflight-check.ts` says at that
moment. Preflight is always safe to re-run and usually tells you whether the
thing you are about to blame is actually broken.
