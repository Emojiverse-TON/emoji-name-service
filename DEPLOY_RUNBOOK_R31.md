# Emojiverse — mainnet deploy runbook (R31 build)

**Build:** registrar `429B0BC5A0DABB93` · collection `5906AEC77F285718` ·
item `AA2B986243C3679A` · resolver `F361D2B140F00C86`
**Environment:** Windows + WSL · **Written:** 2026-08-19

---

## Read this before you start

**Three things are irreversible, and they are irreversible in this order.**

1. **The mined collection address.** Every NFT item address is
   `hash(itemCode, nameHash, collection)`. Once the first name is minted, the
   collection address is fixed forever. It is derived from 22 config inputs
   *including both metadata URIs*.
2. **`LockHandover()` on the collection.** After this, `SetContent`,
   `SetResolver` and `SetRoyalty` cost 48 hours each. Before it, they are
   instant. This is your entire margin for error on metadata.
3. **`LockNormalizationPolicy()`.** One-way. After this the namespace rules are
   frozen.

**Nothing else on this list is scary.** Deploying the contracts is cheap and
reversible in the sense that matters — you can deploy again to a different
address if you have not minted. It is the *mint* that closes the door.

**Registration is live from the block the registrar is deployed.** `Commit` and
`Reveal` are permissionless. The only thing standing between a deployed
registrar and a paying stranger is that **the signer service is not running**.
Do not start it until Phase 7.

---

## What I found when I checked your metadata host

| URL | Result |
|---|---|
| `https://emojiverse.xyz/` | **live** — landing page, "[tap in]" CTA, working |
| `https://emojiverse.xyz/item/<enc>` | **live, correct JSON** (R9-3 keycap case passes) |
| `https://emojiverse.xyz/img/<enc>.png` | **live** |
| `https://emojiverse.xyz/collection.json` | **404 — the one missing route** |
| `https://api.emojiverse.xyz/*` | 404 — **not used**, see below |

**The host is the APEX, decided 2026-08-19** — `emojiverse.xyz`, not
`api.emojiverse.xyz`. The repo said `api.` in 30 places; all of them are now
corrected (R31-M5). Rationale and the tradeoff we accepted are in
`docs/VERCEL_NFT_PIPELINE.md` §2, along with a section on the IPFS plan — read
that before you schedule the migration, because an IPFS *directory* base needs a
`SetContent` on every new mint and is not a workable steady state while
registration is open. Images on IPFS work today with no chain operation at all.

**Two routes are live and the hard problem is solved.** `/item/` handles the
R9-3 keycap case correctly — `/item/%F0%9F%9A%80%23%EF%B8%8F%E2%83%A3` returns
`🚀#️⃣` and not `🚀`, which is the collision that silently serves a different real
name. `/img/` renders.

### What still has to land before the first mint

| # | Item | Where |
|---|---|---|
| 1 | `name` and `description` → the **FQDN** `🚀🌙.emojiverse.ton`, not the bare label | spec §3, R30-M1 |
| 2 | Tier value → the canonical `TIER_NAMES` (2 emoji is **Legendary**, not "Exotic") | `wrappers/EmojiRegistrarV4.ts`, R31-M4 |
| 3 | `Length` attribute + `external_url` | spec §3 |
| 4 | `Expires` attribute + `buttons` array | spec §3, R31-M2 |
| 5 | **`/collection.json` — it 404s** | spec §5, template `docs/collection.json` |
| 6 | `/img/` headers: `cache-control: public, max-age=31536000, immutable` and CORS `*` | spec §4 |

Items 1 and 5 are the ones that cost real money if missed. The bare label is
**trivially impersonated** — nothing downstream appends the zone, so any
collection can mint an NFT whose metadata name is also `🚀🌙`. And a missing
`collection.json` is a collection with no name, cover or links on GetGems and
tonviewer.

All six are recoverable after deploy, but items 1–4 and 6 are front-end-only
(no chain operation, change them any time) while **5 must be live before the
first mint** and the *base URI* itself is the thing that hardens.

---

## Phase 0 — get it on your machine and prove the build

Open **WSL**, not PowerShell. Work inside the Linux filesystem (`~`), not
`/mnt/c` — npm is roughly ten times slower across the mount.

```bash
node -v          # WSL has its own Node. Needs >= 20; 22 or 24 is fine.
                 # If this errors, install Node in WSL first.

mkdir -p ~/emj && cd ~/emj
cp /mnt/c/Users/<YOUR-WINDOWS-USER>/Downloads/emoji-ns-R31-launch.zip .
unzip -q emoji-ns-R31-launch.zip
cd emoji-ns-backend

npm ci                    # package-lock.json is committed; use ci, not install
node build.mjs
node verify-hashes.mjs
```

**Gate:** `build.mjs` must print exactly these four, and `verify-hashes.mjs` must
say *"all 4 published hashes match a fresh compile."*

```
emoji_registrar_v4    429B0BC5A0DABB93
emoji_nft_collection  5906AEC77F285718
emoji_nft_item        AA2B986243C3679A
emoji_resolver_v2     F361D2B140F00C86
```

If a hash differs, stop — your Tolk version is not 1.4.2 and everything
downstream is built on sand.

---

## Phase 1 — clear the one red test

`docs/config-baseline.txt` carries only network config params 18 and 43. Every
funding constant in the contracts is calibrated against those parameters, and a
silent config move is the one class of change that can invalidate a calibration
*after* the contracts are immutable. This is the launch blocker we have been
carrying.

Get a free toncenter API key from **@tonapibot** on Telegram first — the
unauthenticated rate limit will make this flaky.

```bash
export TON_API_KEY=<your toncenter key>

node scripts/config-snapshot.mjs > docs/config-baseline.txt
npx vitest run tests/R10WireFormat.spec.ts
```

**Gate:** `R10-10c` passes. That is the last red test in the suite.

**Then read the output before moving on.** Three things, in this order:

- **param 8** — the global version. If unchanged, you can usually stop reading.
- **param 43** — first data byte should be `02`. A flip to `03` means the network
  size-limit increase has landed and the item-freeze analysis needs redoing.
- **param 18** — storage prices. The script warns if any row is dated in the
  future. Newest should be 2026-04-29. A *pending* row is a scheduled change you
  would be deploying immutable contracts into.

If any of those three surprise you, stop and tell me. The rent horizons in the
audit (75.4 years at the live row, 9.5 if it reverts) depend on param 18.

Optional but cheap, since you are now on a real network:

```bash
npx vitest run        # ~25 min. Expect 1534 passed / 0 failed.
```

---

## Phase 2 — the metadata service (recommended before Phase 3)

Build it from `docs/VERCEL_NFT_PIPELINE.md`. The spec is exact — route layout in
§2, the metadata route in §3, art in §4, collection.json in §5. The percent-
encoding rules in §1 (R9-3 and R20-6) are the part that goes wrong; read those
twice.

Minimum to satisfy the gate:

```
https://emojiverse.xyz/collection.json    TEP-64 collection metadata   ← MISSING, add this
https://emojiverse.xyz/item/<name>        TEP-64 item metadata          ← live, payload needs 4 fixes
https://emojiverse.xyz/img/<name>.png     the art                       ← live, confirm headers
```

**Gate:** all three answer 200, with CORS open, and the item payload carries the
FQDN. Browser-side marketplace front ends fail silently when CORS is closed —
you will see art in curl and blank tiles on GetGems.

`scripts/verify-metadata.ts` now checks every one of these, including the
`collection.json` route and the `external_link` spelling, which nothing in the
launch gate touched before this round.

Tell me when it is up and I will verify all three from here before you mine.

---

## Phase 3 — freeze the config and mine the address

This is the careful one. Nothing is sent to the chain.

**Generate the signer seed and save it somewhere you will not lose it.** It is
not recoverable and rotating it is a 48-hour timelocked operation.

```bash
openssl rand -hex 32          # save this. This is SIGNER_SEED.
```

Then mine. `ADMIN` is **derived from the mnemonic** — do not pass it. The multisig
handover is Phase 8, not a value you mine against.

```bash
export TON_ENDPOINT=https://toncenter.com/api/v2
export TON_API_KEY=<your toncenter key>

MNEMONIC="…your 24 words…" \
SIGNER_SEED=<the 64 hex you just generated> \
COLLECTION_URI=https://emojiverse.xyz/collection.json \
COMMON_URI=https://emojiverse.xyz/item/ \
ROYALTY_DEST=EQ… \
FEE_DESTINATION=EQ… \
SUFFIX=Emoji WORKERS=8 \
  npx tsx scripts/mine-vanity-address.ts
```

Roughly 33.5 million attempts for a 5-character case-insensitive suffix — about
10 minutes on 8 workers, up to an hour on one core. Shorten `SUFFIX` if you want
it faster; `SUFFIX=Emj` is seconds.

This writes **`deploy-config.json`** containing all 22 address-affecting inputs,
the salt, the expected registrar and collection addresses, and the four code
hashes it mined against.

**Gate:** the last line reads *"verified — scripts/deploy-localnet.ts's own gate
accepts this file."*

> **ARCHIVE `deploy-config.json` IMMEDIATELY.** It is the only record of the 22
> inputs your collection address was derived from. `.gitignore` covers
> `deploy-*.json`, and nothing on chain can reproduce the salt. Put a copy
> somewhere that is not this machine.

Before R31 the miner and the deploy script read *different* environment, so
following the miner's own printed instruction produced a different address than
the one mined. That is fixed — the config now travels in the file and the
deployer has no plan of its own — but it is why you should still read the
address the deployer prints in Phase 4 and compare it to the one printed here.

---

## Phase 4 — deploy, wire, and gate

```bash
SIGNER_SEED=<the same 64 hex> \
MNEMONIC="…your 24 words…" \
  npx tsx scripts/deploy-localnet.ts
```

Despite the filename this is the mainnet deploy script — it reads
`TON_ENDPOINT`. It refuses every address-affecting env var, re-derives all three
addresses from `deploy-config.json`, re-hashes `build/`, and **aborts before
sending anything** if any of it disagrees. I tested that this round: a
single edited field exits 1 and names the digest and both moved addresses.

It deploys the registrar and the collection and sends the wiring messages. It
does **not** deploy the resolver — `emoji_resolver_v2` is legacy since R12 and
`resolverCount()` must stay 0.

**The order inside this phase is load-bearing:**

| # | Message | Why |
|---|---|---|
| 1 | deploy registrar | genesis carries admin, signer key, prices, timing |
| 2 | deploy collection | `minter` = the registrar, set at construction, no wiring message |
| 3 | `SetNftCollection` → registrar | stages the pointer. Without it a Reveal charges the buyer and mints nothing |
| 4 | `AnnounceMinter` → collection | collection confirms from its own address. **Must come after 3** — announcing with nothing staged strands ~0.2 TON in the collection, which has no withdraw op |
| 5 | `SetResolver(collection)` → collection | points the collection **at itself**. This is correct and required — MyTonWallet reads `zone.resolver === nft.collectionAddress` |

Then the gate:

```bash
PARENT_DOMAIN_ITEM=EQ… MAINNET=1 \
  npx tsx scripts/preflight-check.ts
```

**Gate: `0 FAIL` and `0 SKIPPED`.** Not a ratio. There are 42 checks; two (`J-1`,
`M-1`) report SKIP unless you supply their inputs, and **a SKIP is not a pass**.
`J-1` needs `PARENT_DOMAIN_ITEM` = the `emojiverse.ton` NFT *item* address.
`M-1` fetches config param 44 itself.

---

## Phase 5 — prove the metadata actually answers

```bash
npx tsx scripts/verify-metadata.ts 🚀🌙
```

**Gate: exit 0.**

This is a separate requirement because **preflight cannot do its job here**.
Preflight `I-2` compares the chain's composed URI against the plan's own base —
and a placeholder plan agrees with itself, so `I-2` reports green while the chain
composes `https://emojiverse.example/item/🧪🧪`. This script reads the URI *out of
the chain*, fetches it, and fetches the image it names, with a marketplace's
`Origin` header.

If it fails: `SetContent` repoints every item ever minted, retroactively and
instantly — **but only while `LockHandover` is unpulled.** Fix it here. Do not
proceed to Phase 6 with this red.

---

## Phase 6 — lock down, in this exact order

```
1.  LockHandover()                      → collection   (one-way)
2.  SetNormalizationPolicy(policyHash())→ registrar
3.  seed reserved inventory             → registrar
4.  LockNormalizationPolicy()           → registrar    (one-way)
```

**Step 1 must come after Phase 4 step 5 and after Phase 5.** `LockHandover` has
no precondition — nothing stops you pulling it early — and once pulled,
`SetResolver`, `SetContent` and `SetRoyalty` each cost 48 hours plus a
permissionless `Apply*`. Confirm with `handover()`: the seventh return value must
read `true`.

**Step 2 revokes every attestation in flight.** The preimage binds the policy
hash, so any signature issued while the chain still read `0` answers 402 the
instant this lands — refunded, but the buyer gets a failure instead of a name. Do
it before any traffic, and restart the signer afterwards so its cached policy is
re-read.

**Step 3 — seed inventory through the REGISTRAR, never the collection.**

| Want | Use |
|---|---|
| sellable single | registrar `AdminMint` with `numYears 0` |
| hold forever | registrar `AdminImport` with `isReserved` |
| **anything** | **never** the collection's admin `Mint` |

The collection's admin `Mint` door forces `syncNonce: 0` (the item answers 423 on
transfer, forever), nulls `label` (empty `get_domain`, no toncenter `dns_entries`
row), and — measured this round — leaves `expiresAt == 0`, which is the third
disjunct of the item's reassign guard. That means **the collection admin can
re-mint that name away from its holder at any point in the future.** A buyer who
reads the contract will find that. Do not use that door.

---

## Phase 7 — the zone migration (the one that can go dark)

**Your zone is live right now.** `emojiverse.ton` delegates to the pre-R12
resolver at `0:ff4142e8…04f5`, and `🧪🧪.emojiverse.ton` resolves today in
Telegram Wallet, Tonkeeper web and Tonkeeper mobile.

The collection routes `sha256(label)` to an item address **whether or not that
item exists**. So re-pointing the parent before minting 🧪🧪 under the new
collection takes a name that works in three wallets and kills it — dying one hop
later at "get method on non-active contract", the exact `durov.t.me` failure in
`mainnet-dns-walk-trace.txt` §3.

**Follow `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` §P1.** Nine steps, with a
pre-flight and a rollback token. Short version: the collection answers
`dnsresolve("<label>\0", cat)` at its own address, so the whole delegation can be
proven with two read-only get-methods **while the live zone keeps running**, and
the old `dns_next_resolver` value re-points back in one message.

Delegate `emojiverse.ton` to the **COLLECTION**, not the resolver. Delegating to
the resolver returns `resolved_bits = 0` for every name.

---

## Phase 8 — open for business

1. **Start the signer service.** Its S9 boot gate requires `nftCollection()` to
   be non-null; do not set `ALLOW_UNPUBLISHED_POLICY`. This is the moment
   registration actually opens — there is no on-chain "open registration" state.
2. Verify a real registration end to end with your own wallet before announcing.
3. Set first-year prices with `SetFirstYearPrice` if you want to move off the
   genesis table. Optional — the genesis table already matches `docs/PRICING.md`.

---

## Phase 9 — hand admin to the multisig

Three separate two-step handshakes, one per contract. Budget **three days**, not
one.

| Contract | Step 1 | Wait | Step 2 |
|---|---|---|---|
| registrar | `InitiateAdminTransfer` | 48 h | `AcceptAdminTransfer` |
| collection | `ChangeAdmin` | 48 h | `AcceptAdmin` *(sent by the multisig)*  |

The successor sends its own acceptance, so a mistyped multisig address fails
safely instead of stranding the contract.

After each accept, read `handover()` and confirm both pending slots are empty.

---

## Monitoring — set these up in Phase 8, not later

**P1 — page someone:** `adminAddress()` on either contract changing ·
`pendingAdmin()` non-null *at any age* · any `SetAdminTimelock` · `signerKey()` ·
`pendingSigner()` non-zero · `nftCollection()` · `collection.minter()` ·
`resolverCount() != 0` · `normalizationPolicy()` vs the signer's build hash ·
**`partnerShare()` / `referrerRate()` any delta** · `freeBalance() < 0` · any of
the collection's four pending handover slots non-null.

That `pendingAdmin()` one is not paranoia: **staged changes never expire.**
Every pending slot has a maturity floor and no ceiling, and `Apply*` is
permissionless. Measured this round — a forgotten `SetRoyalty` was fired by a
stranger three years later, and an admin nomination was accepted after five.

**P2:** `freeBalance() < 5 TON` · `royalty_params()` delta ·
`get_collection_data()` content hash delta · signer 429/503 rate ·
`totalEscrowedBids() > 0` with no live lot.

**P3:** `totalNames()` at 19,600 / 26,100 / 29,400 · unbid lots older than 25
days · names entering grace.

---

## Things that will look like bugs and are not

- **A refused "Renew" renders as a green successful *Domain Renew*** on
  toncenter-backed explorers. Tonkeeper sends `op|queryId|0:256` with no ref at
  the item; our item refunds it and tells you to renew at the registrar, but
  toncenter matches on the opcode alone with no interface gate. Fixable on tonapi
  via the ABI patch in the kit. **Not fixable on toncenter** — own it in your UI.
- **`checkName` is not the name policy.** It is a coarse chain-side floor that
  accepts 693 non-emoji codepoints and ~2,863 invisible spellings an honest
  signer refuses. The **frozen normalizer** is the oracle. Also: it exceeds the
  300,000-gas liteserver ceiling on long ZWJ names, so it returns exit -14
  through tonapi, tonweb, MyTonWallet and Tonkeeper. Integrator kit §6 has this.
- **A non-sequential NFT index** (`-1`) is normal — the real `.ton` collection
  does the same thing.
- **An item that shows 0.48 TON balance** is holding its own rent, not a fee.

---

## If something goes wrong

**There is no pause.** Zero pause state across all four contracts. Setting
`SIGNER_DISABLED=yes` stops **new issuance only** — renewals, transfers, records,
bids, settles and withdrawals all keep running. If a defect is in resolution,
transfers or records, there is no lever at all.

The only user money a halt strands is a paid-but-unrevealed commit: 0.05–0.1 TON,
and after `commitMaxAge` (24 h) a sweeper takes a 0.02 TON bounty from it.
Bounded and small.

`docs/V7_INCIDENT_RUNBOOK.md` is cited from inside immutable bytecode and **does
not exist in the repo**. Worth writing before you need it.
