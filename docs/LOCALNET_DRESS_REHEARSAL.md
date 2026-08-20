# MyLocalTon Dress Rehearsal — the whole system, once, before anyone else sees it

**Written 2026-08-04, re-based 2026-08-05 against build `registrar
BBE1E98F85E9A0D4 · collection 7CF94061444275C5 · item BC2C3326515DD0BE ·
resolver 80F5745235B51CAD` (R15 cleanup, on top of R14 batch 1).**

> **R14 batch 1 moved three of the four hashes again**, including the ITEM
> (`B84142402B8A297C` → `BC2C3326515DD0BE`, because a truncated TEP-62 `transfer`
> is now refused with 708), so **every item address moved again** and the vanity
> salt must be re-mined before the first mint — see `docs/VANITY_ADDRESS.md`. The
> collection moved too (`B3E08C1446F9ED34` → `7CF94061444275C5`, the
> `CancelResolver` "nothing pending" guard), which moves item addresses a second
> way. (Batch 2, earlier the same day, had moved the item
> `AE09D3B8E0FA7796` → `B84142402B8A297C` and the collection
> `96B8D5989981D5E2` → `B3E08C1446F9ED34`.)
>
> **Three operational changes land with batch 1 and matter to this runbook.**
> (1) An attestation is now valid for at most **3600 seconds** (`MAX_SIG_WINDOW`)
> — a signer issuing long-lived windows will see every issuance refused with 425,
> including the migration batch. (2) `LockNormalizationPolicy` **fails with 466 if
> the policy hash has never been published**, so step 4's two ops must run in the
> documented order. (3) An `AcceptAdminTransfer` **resets `adminTimelock` to 48h**
> rather than inheriting the predecessor's value, so an operator who deliberately
> lowered it for a live handover must lower it again afterwards.
>
> Two operational changes in this rehearsal: **`Commit` now costs 0.05 GRAM**
> (R14-2 raised `COMMIT_MIN_VALUE` from 0.02), and every attestation is
> **domain-separated by ISSUANCE PATH** (R14-1) — a signature minted for
> `Reveal` is refused with 402 on `StartAuction`, `AdminMint` and `AdminImport`,
> and vice versa. A signer that ignores the purpose byte produces signatures that
> fail closed, which is the intended failure mode, but it does mean an ops script
> that reuses one signature across ops stops working.
>
> Historical: the registrar hash moved from `8857758B17FF92F5` (R12) to
> `B2DEDFE58C63CEB3` when R13-1/R13-2/R13-3/R13X-6 landed.

This supersedes `docs/LOCALNET_STEPS.md`, which is pre-R12: it tells you to
`AddResolver`, to expect `resolverCount=1` and `bits=48`, and quotes R9 code
hashes. Every one of those is now wrong. Follow this file.

Everything below is verified in `tests/R13LocalnetRehearsal.spec.ts`, which runs
the same modules against `@ton/sandbox` — including at MyLocalTon's measured fee
schedule. Where the sandbox structurally cannot reproduce something, §0.3 says so.

---

## 0. Before you start

### 0.1 What you are proving

The resolution chain, end to end, with real messages and a real wallet:

```
.ton root  ->  .ton collection  ->  emojiverse.ton ITEM
           ->  OUR COLLECTION (the router)  ->  our per-name ITEM  ->  wallet record
```

The last two hops are the ones this rehearsal exercises. The first three are
mainnet contracts and are covered offline against their real bytecode in
`tests/R12ExtensionPaths.spec.ts` (8 tests, all green).

**The one architectural fact that governs everything here:** since R12 the
`.ton` parent is delegated to the **COLLECTION**, never to the resolver, and the
registrar has **zero** resolvers. `emoji_resolver_v2.tolk` is legacy and is not
deployed at all by default.

### 0.2 Prerequisites

| thing | version | check |
|---|---|---|
| Node | 22.x | `node -v` |
| npm deps | as locked | `npm ci` |
| Tolk | 1.4.2 (`@ton/tolk-js`) | in `package.json` |
| MyLocalTon | running, genesis healthy | §1 |
| A 24-word mnemonic | any | §2 |

MyLocalTon port map, from the P0 measurement pass — **this trips people up**:

- **`8123` is `ton-http-api-v2`**, the JSON-RPC service. This is the one every
  script here talks to, at base `http://127.0.0.1:8123/api/v2`.
- `8081` is `ton-indexer-api`. A different service. It will not answer
  `getMasterchainInfo` and the scripts will report the node as down.
- `8083` is the `time-machine` container, if you started it.
- **`docker ps` is the truth.** Docker Desktop's UI lists stopped containers as
  running.
- **`genesis` must be healthy BEFORE `ton-http-api-v2` starts**, or the API
  crash-loops in `MultiClient::~MultiClient()`. That backtrace means "no
  liteserver", not a bug in the API.

### 0.3 What MyLocalTon will do that the sandbox does not

Read this before you interpret any surprise.

| | sandbox | **MyLocalTon** | mainnet |
|---|---|---|---|
| basechain gas | 66.67 nanoton/gas | **1000** | 400 |
| fwd `lump_price` | 0.0004 GRAM | **0.001** | 0.0004 |
| storage `cell_price_ps` | 500 | **500** | 135 |
| storage charged? | **no** | **yes** | yes |
| message ordering | deterministic, single-threaded | real shards, reorderable | same |
| wallet | none — messages are injected | real v4 wallet, real seqno | same |

Consequences, measured:

- **MyLocalTon gas is 15x the sandbox and 2.5x mainnet.** One registration
  (commit + reveal + mint + item deploy) costs **0.0047 GRAM** of fees in the
  sandbox, **0.0284** at mainnet params, and **0.0709** on MyLocalTon. Verified
  in `R13LocalnetRehearsal` §D.
- Every hardcoded value constant in the contracts is *also a gas ceiling*: a
  message carrying V nanoton buys `V / gas_price` gas. `MINT_VALUE` is 0.08 GRAM,
  which buys 1.2M gas in the sandbox but only **80,000 gas** on MyLocalTon. It
  still works (verified), but that is where a failure would show up first.
- The measured minimum `Reveal` value for a 2-emoji name at MyLocalTon gas is
  **between 20.078 and 20.117 GRAM** against a 20 GRAM tier price. The scripts
  send `price + 3`, which is comfortable.
- **The sandbox never charges storage rent and never freezes an account.** If you
  want to see a freeze, that is `scripts/p2-rent-freeze.ts`, not this runbook.
- **Real message delay.** Everything here is asynchronous. Every script polls the
  wallet seqno and sleeps; if you check a get-method by hand immediately after a
  send you will read stale state. Give it two blocks.
- **Real wallet seqno.** Two scripts running at once against the same mnemonic
  will collide on seqno and one will silently do nothing. Run them one at a time.

---

## 1. Confirm the node

```bash
curl -s http://127.0.0.1:8123/api/v2/getMasterchainInfo | head -c 300
```

**Pass** — JSON with `"ok":true` and a `last` block:

```json
{"ok":true,"result":{"@type":"blocks.masterchainInfo","last":{"@type":"ton.blockIdExt","workchain":-1,"shard":"-9223372036854775808","seqno":1834,...
```

**Fail — connection refused.** The API container is not up, or you are on 8081.
`docker ps`, then read the `ton-http-api-v2` log; if it ends in
`MultiClient::~MultiClient()`, restart `genesis` first and wait for it to be
healthy before starting the API.

**Fail — `"ok":false`.** The API is up but has no liteserver. Same remedy.

---

## 2. Build, and confirm you have THIS build

```bash
cd emoji-ns-backend
npm ci
node build.mjs
```

**Pass** — exactly these four hashes:

```
ok  emoji_registrar_v4  hash=BBE1E98F85E9A0D4
ok  emoji_resolver_v2  hash=80F5745235B51CAD
ok  emoji_nft_collection  hash=7CF94061444275C5
ok  emoji_nft_item  hash=BC2C3326515DD0BE
```

**Fail — different hashes.** You are not on the R13 tree. Everything downstream
will be misleading, including the item addresses. Stop and fix this first.
(If the registrar reads `8857758B17FF92F5` you are on R12, i.e. before the
per-byte register budget, the BAD_SIGNATURE refund, the auction ops reserve and
the unknown-opcode refund. `docs/LAUNCH_READINESS.md` and `README_BACKEND.md`
are kept in step with this table by `tests/R13LocalnetRehearsal.spec.ts`.)

Then confirm the rehearsal harness itself passes:

```bash
npx vitest run tests/R13LocalnetRehearsal.spec.ts
```

**Pass** — `Tests 28 passed (28)`, and a printed 31-check preflight report with
`31/31 checks passed   0 FAIL   0 warn`.

---

## 3. Make and fund a deployer wallet

```bash
npx tsx -e "import {mnemonicNew} from '@ton/crypto'; mnemonicNew().then(m=>console.log(m.join(' ')))"
export MNEMONIC="…the 24 words…"
```

Ask the deploy script where to send money — it prints the address and the exact
amount before it sends anything:

```bash
npx tsx scripts/deploy-localnet.ts
```

**Expected on an unfunded wallet:**

```
  endpoint   http://localhost:8123/api/v2
  deployer   EQAW0rfFMTbuHW6xUTOH_W6EurAQP2l1ZKoZ4RuGfAK9GcWN (v4)
  balance    0 TON

  x deployer has 0 TON, needs ~28.4 TON to deploy and wire.
    Fund this address from the MyLocalTon faucet, then re-run:

        UQAW0rfFMTbuHW6xUTOH_W6EurAQP2l1ZKoZ4RuGfAK9Gbdz

    (non-bounceable UQ form — a faucet send to an EQ address of a wallet that
     does not exist yet BOUNCES BACK on a real node. The sandbox never shows this.)
```

**Fund the `UQ…` address it prints, not the `EQ…` one.** Send 50 GRAM. Then:

```bash
curl -s "http://127.0.0.1:8123/api/v2/getAddressBalance?address=UQAW0rfF…" 
```

**Pass** — a number ≥ `50000000000`.
**Fail — 0 after a faucet send.** The faucet bounced it. You sent to the
bounceable form of an uninitialised account. Re-send to the `UQ…` form.

---

## 4. (Optional) Mine the vanity collection address

**Skip this for the rehearsal.** Reasons to skip, explicitly:

- The salt changes the **collection address**, and every item address derives
  from it. Mining is only meaningful once the contracts are final; if you touch
  a `.tolk` file afterwards, the salt is worthless.
- The rehearsal's purpose is the wiring and the walk, neither of which the salt
  affects.
- It costs 10–70 minutes of CPU.

Do it **before the first mainnet mint**, not before the rehearsal. When you do:

```bash
MNEMONIC="…24 words…" \
SIGNER_SEED=$(openssl rand -hex 32) \
COMMON_URI=https://emojiverse.xyz/item/ \
COLLECTION_URI=https://emojiverse.xyz/collection.json \
ROYALTY_DEST=EQ… FEE_DESTINATION=EQ… \
SUFFIX=Emoji WORKERS=8 WORKER_ID=0 npx tsx scripts/mine-vanity-address.ts
```

`ADMIN` is derived from `MNEMONIC` (R30/D1-d: the deploy script's admin IS the
deploying wallet, and every wiring message is admin-only). The run writes
`deploy-config.json`, which is the only thing `scripts/deploy-localnet.ts` reads —
it refuses `VANITY_SALT`, `COMMON_URI`, `ROYALTY_DEST` and eighteen more, and
aborts unless it can re-derive the mined address from the file (R31-F8).

**Pass:**

```
mining a collection address ending in "Emoji" (case-insensitive)
collection code 7CF94061444275C5  item code BC2C3326515DD0BE
admin    EQ…
minter   EQ…   (the registrar, derived)
common   https://emojiverse.xyz/item/
worker 0/8

  250,000 tried · 7,700/s · last …
FOUND

  vanitySalt : 50841
  address    : EQ……Emoji
  attempts   : 33,551,203 in 4,357.6s
  verified   : buildDeployPlan agrees
```

Measured throughput on this hardware: **~7,700 addresses/sec per core**. A 5-char
case-insensitive suffix averages 33.5M attempts — ~72 min on one core, ~9 min on
eight. The run then writes **`deploy-config.json`** and reads it back through the
deploy script's own gate, so a file the deploy would reject fails here rather than
after the hour.

Then just run the deploy. **Do not set `VANITY_SALT`** — it is refused, along with
every other address-affecting env var.

> **R31-F8. "Feed the two the same environment" was the whole problem.** The miner
> derives the registrar (= the collection's `minter`) from the same
> `buildDeployPlan` the deploy script uses, which is necessary and was not
> sufficient: the two read *different* env vars. The miner refuses to run without
> `ROYALTY_DEST`; the deploy script never read it, so royalty fell back to `admin`
> and the address moved. Measured at salt 12345: mined `EQCxQ2ss…dZzLTMkh`,
> deployed `EQAD6Ksv…tlNUVdui`. Eleven more inputs — `feeDestination`,
> `referralBps`, `adminTimelock`, both commit windows, `permanentPrice`, the five
> prices — move the collection address through the registrar and neither script
> could set them at all.
>
> The deploy script no longer builds a plan. It reads `deploy-config.json`,
> re-derives the registrar, collection and resolver addresses, re-hashes the four
> `build/` artifacts against the ones recorded in the file, proves the config
> round-trips through `buildDeployPlan`, prints the whole thing with its digest,
> and **only then** sends. The character-for-character check is now the machine's
> job, not yours.

---

## 5. Deploy and wire

```bash
export MNEMONIC="…"
npx tsx scripts/deploy-localnet.ts
```

Takes 1–3 minutes; most of it is waiting for blocks.

**Pass — the shape of a good run:**

```
  endpoint   http://localhost:8123/api/v2
  deployer   EQ… (v4)
  balance    50 TON

  registrar  EQA0zbqoB8IDClwCs0-eD7kHuBQm7EcJD0O0_X8vGq81MOZg
  collection EQBmsppW2GL2tNTakCQpylj-PSdLr4Za6nDSy9QQ-gBbLKXp
  resolver   not deployed (R12)
  item code  BC2C3326515DD0BE

  -- deploying --
  registrar         deploying with 20 TON…
     ok registrar active
  collection        deploying with 5 TON…
     ok collection active

  -- wiring --
  SetNftCollection   -> registrar
  AddResolver        skipped (R12: records live in the item)  resolverCount=0
  SetResolver        -> collection (points at ITSELF; R12 — see preflight D-2)

  -- preflight --

[  ok  ] A-1  registrar account is active
…
[  ok  ] I-2  get_nft_content() composes <base>/<name> with the slash
         https://emojiverse.example/item/🧪🧪

  31/31 checks passed   0 FAIL   0 warn

  wrote deploy-localnet.json

  -- the one address, for every integration role --
     EQBmsppW2GL2tNTakCQpylj-PSdLr4Za6nDSy9QQ-gBbLKXp
```

**The three lines that must be exactly right, and what they mean:**

| line | must read | if it does not |
|---|---|---|
| `resolver` | `not deployed (R12)` | you set `WITH_LEGACY_RESOLVER=1`. Harmless — it is never `AddResolver`'d — but it is not the shipping config. |
| `AddResolver` | `skipped … resolverCount=0` | if it says anything else, preflight `D-1` will FAIL. See §5.1. |
| final count | `31/31 … 0 FAIL 0 warn` | see the check id in §5.1. |

**Fail — `x deployer has N TON, needs ~28.4`.** Go back to §3.

**Fail — `wallet seqno never advanced after 90s`.** Either the node stalled, or
the wallet ran out of balance to pay the external-message fee, or another script
is sending from the same mnemonic and took your seqno. Check
`getAddressBalance`, then re-run — the script is idempotent.

**Fail — `x registrar.nftCollection() is EQ<other>, not EQ<this>`.** You are
re-running against a registrar that was wired to a *different* collection — most
often because you re-mined `deploy-config.json` with a different salt, URI or
price table, or rebuilt a contract, between runs. Deploy a fresh registrar (change
any registrar-affecting config, or use a fresh mnemonic); do not try to re-point
the old one.

**Fail — one contract active, the other not.** Re-run. Every step checks the
chain first and skips what is done.

### 5.1 Reading a preflight failure

Each check has a stable id. The ones you are most likely to see:

| id | means | do |
|---|---|---|
| `B-1` / `B-2` | on-chain code ≠ `build/` | you rebuilt after deploying. Rebuild to the deployed revision, or redeploy. **Do not debug behaviour until these agree.** |
| `C-1` | `SetNftCollection` never landed | re-run the deploy. Until it lands a Reveal **charges the buyer 20 GRAM and mints nothing** — measured. |
| `C-2` | `collection.minter() ≠ registrar` | the collection was built against a different registrar address. Redeploy the collection. |
| `D-1` | `resolverCount() ≠ 0` | somebody ran `AddResolver`. There is no clean undo — redeploy. |
| `D-2` (warn) | `collection_resolver()` names something no query reaches | send `setResolverBody(collection)`. Cosmetic, but integrators read this getter. |
| `E-1` | the collection's `itemCode` is not `build/emoji_nft_item.boc.b64` | every item address is wrong and every mint lands where nothing looks. Redeploy the collection. |
| `F-1/2/3` | one of the three router shapes is wrong | `bits=48` = pre-R12 build; `bits=8` = pre-R9-1. Rebuild + redeploy. **`F-3` failing alone means `emojiverse.ton` cannot be delegated to this collection** — that is the launch config. |
| `H-7` | on-chain signer key ≠ the plan's | the single most common "registration silently does nothing". Every Reveal will be refused with exit 402. Use the same `SIGNER_SEED` for deploy and registration. |
| `I-2` | base URI missing its trailing `/` | affects every name's metadata, retroactively. |

---

## 6. Re-check at any time, without a mnemonic

```bash
npx tsx scripts/preflight-check.ts
```

Reads `deploy-localnet.json`, rebuilds the deploy plan from the config recorded
in it against the **current** `build/`, and re-runs all 31 checks. Sends nothing.
Exits non-zero on any FAIL.

**Pass:**

```
[  ok  ] O-1  registrar address derives from the CURRENT build
[  ok  ] O-2  collection address derives from the CURRENT build
[  ok  ] O-3  emoji_nft_item code hash matches the summary
[  ok  ] O-4  emoji_registrar_v4 code hash matches the summary
[  ok  ] O-5  emoji_nft_collection code hash matches the summary

  5/5 checks passed   0 FAIL   0 warn
…
  31/31 checks passed   0 FAIL   0 warn

  deployment is coherent
```

The `O-*` block runs offline and is printed first on purpose: it answers "am I
even looking at the right build" without needing the node.

**Fail — `O-1`/`O-2` mismatch.** `build/` no longer holds the bytecode this
deployment came from. Every observation from here compares two different systems.

Add `NAME=🚀🌙` to also walk a registered name live and print every hop.

---

## 7. The first registration, end to end

```bash
npx tsx scripts/localnet-name.ts 🚀🌙
```

Pick a **2-or-more emoji** name. Singles are auction-only (exit 427) and the
script refuses them before spending anything. Takes ~90 seconds, most of it
waiting out `commitMinDelay` (60s).

**Pass:**

```
  name      🚀🌙
  bytes     8  (2 codepoints, 2 emoji)
  tier      2 — Legendary, 20 TON first year
  sending   23.00 TON
  owner     EQ…

  ── pre-flight (R9-2 checkName) ──
  ✓ the chain accepts this name (units=2)

  ── commit ──
  ✓ commit sent
  waiting out commitMinDelay (65s) …

  ── reveal ──
  ✓ registered to EQ…

  ── set the wallet record ──
  item      EQDdU2SbQEjLAUtRJ-cxdJI2uql8cNkk0G329wTEfe2vqGjl
  ✓ record set

  ══ RESOLUTION, ALL THREE PARENT SHAPES ══

  MODEL A — MyTonWallet / tonapi / Tonkeeper (suffix stripped)
     query  "\0🚀🌙\0"
     hop 1  @EQBmsppW…  bits=72  next_resolver  EQDdU2Sb…
     hop 2  @EQDdU2Sb…  bits=8   smc_address    EQ…your wallet
     ✓ RESOLVED -> EQ…

  MODEL B — tonweb / OpenMask (whole name from the root)
     hop 1  @EQBmsppW…  bits=120  next_resolver  EQDdU2Sb…
     hop 2  @EQDdU2Sb…  bits=8    smc_address    EQ…
     ✓ RESOLVED -> EQ…

  MODEL C — a .ton domain-item parent (emojiverse.ton), label handed BARE
     hop 1  @EQBmsppW…  bits=64   next_resolver  EQDdU2Sb…
     hop 2  @EQDdU2Sb…  bits=8    smc_address    EQ…
     ✓ RESOLVED -> EQ…

  ══ RESULT ══
  model A (zone table)     PASS
  model B (root walk)      PASS
  model C (.ton parent)    PASS

  metadata  https://emojiverse.example/item/🚀🌙
```

**The bit counts are the diagnosis.** For a name of L bytes the collection must
consume:

| model | query | expected bits |
|---|---|---|
| A | `\0<label>\0` | `8 + 8L` (72 for a 8-byte name) |
| B | `\0emoji\0<label>\0` | `56 + 8L` (120) |
| C | `<label>\0` | `8L` (64) |

and the item must then answer the lone `\0` with `bits=8` and a `0x9fd3`
`smc_address`.

**Fail — `bits=48` on model B.** Pre-R12 collection: it consumed only its own
zone label. Rebuild and redeploy.
**Fail — `bits=8` on model B.** Pre-R9-1 collection.
**Fail — model C only, `bits=0`.** Pre-R12b collection: it cannot serve a label
handed bare, which is exactly what a `.ton` domain item hands it. **This is the
launch configuration and it would fail silently on mainnet.**
**Fail — hop 2 `THREW`.** The item account does not exist — the name was never
minted. Go back and check preflight `C-1` and `C-2`.
**Fail — `⚠ that is NOT your wallet`.** The record on the item points somewhere
else. A prior run, or a transfer.

**Fail — `reveal did not register the name`.** In order of likelihood:
1. `SIGNER_SEED` differs between the deploy and this run → exit 402. Preflight
   `H-7` catches it.
2. Value below the tier price → the registrar **refunds** rather than throwing
   (R8-12), so nothing looks like an error. Check your balance moved back.
3. The commitment expired (`commitMaxAge` 86400s) or you revealed too early.

**Fail — `SetRecord did not land on the item`.** The item **throws** here; it is
not a paid path and has no `refundAndStop`. Read the exit code off the node log:
`418` wrong body shape, `401` not the owner, `406` name past expiry+grace,
`417` category 0.

---

## 8. The Tonkeeper leg

### 8.1 What a wallet must do to resolve an emoji name

One get-method, on **one address**: the collection.

```
runGetMethod(<COLLECTION>, "dnsresolve", [
    slice  subdomain,        // TEP-81 internal name, see the table in §7
    int    category,         // sha256("wallet") =
                             // 0xe8d44050873dba865aa7c170ab4cce64d90839a34dcfd6cf71d14e0205443b1b
])
-> (int resolved_bits, cell? record)
```

Then the standard TEP-81 loop: `resolved_bits == 0` → not found;
`resolved_bits == query_bits` → the record is the answer; otherwise read
`dns_next_resolver` (tag `0xba93`) out of the record and re-query **that**
address with only the unresolved remainder. `wrappers/tonDnsClient.ts` is a
120-line generic implementation with no emoji logic in it — it is what you hand
an integrator.

**The one address goes in every slot.** Zone-table `resolver`, zone-table
`collection`, OpenMask's *Settings → Network → Root DNS address*, and a `.ton`
parent's `dns_next_resolver` are all the **collection**. That is what R12 bought.

For the local Tonkeeper: Tonkeeper does **not** walk TEP-81 in-app on any
platform — it delegates to tonapi's `GET /v2/dns/{name}/resolve`. So a **local**
Tonkeeper cannot resolve a name on MyLocalTon at all unless you also run an
opentonapi pointed at your local node with a zone override. **Use OpenMask for
the resolution demo** (its root DNS address is user-editable in Settings, and one
`endsWith` patch at `src/view/screen/home/wallet/send/api.ts:62` adds `.emoji`);
use Tonkeeper for the *sending* half, where its message construction is what
matters.

### 8.2 What a wallet sends for a registration, and the bounce-flag landmine

Two messages to the **registrar**, from the buyer's own wallet:

| | op | value | body |
|---|---|---|---|
| commit | `0x00000010` | 0.1 GRAM | `op(32) queryId(64) commitment(256)` |
| reveal | `0x00000011` | tier price + ~0.15 | `commitBody`'s counterpart, `revealBody()` |

`commitment = sha256(nameHash ‖ salt ‖ senderAddressHash)` — **bound to the
sender**, so the wallet that commits must be the wallet that reveals.

**LANDMINE (a): some wallets strip the bounce flag.** OpenMask does; this was
measured, not assumed. A TVM `throw` only returns the message value when the
sender set `bounce`, so on a bounce-stripped message a thrown rejection **keeps
the buyer's money**. R8-12 and R10-1 converted every paid handler to
`refundAndStop`, which sends the value back explicitly and returns exit 0.

Verified from Tonkeeper-shaped (bounce-stripped) messages, at MyLocalTon gas —
`tests/R13LocalnetRehearsal.spec.ts` §E:

| rejected paid op, `bounce: false` | reason code | sent | refunded | **lost** |
|---|---|---|---|---|
| Reveal, underpaid (5 vs a 20 GRAM tier) | 406 `INSUFFICIENT_PAYMENT` | 5.000000 | 4.952601 | **0.047399** |
| Reveal, before `commitMinDelay` | 414 `COMMIT_TOO_NEW` | 25.000000 | 24.993652 | **0.006348** |
| Reveal, name already taken (the launch-day race) | 405 `NAME_TAKEN` | 25.000000 | 24.954953 | **0.045047** |

The residue in every case is transaction fees, not the payment. **A
bounce-stripped commit + reveal also registers normally** — verified.

**What is NOT covered by `refundAndStop`:** the NFT item's `SetRecord`. It is a
free op, so it still `throw`s, and a bounce-stripped wallet loses the attached
value:

```
item SetRecord, wrong body shape, bounce STRIPPED
  exit 418 (ERR_BAD_RECORD_BODY)
  refunded to sender 0.000000 GRAM of 0.3 GRAM
  item balance 0.057154 -> 0.355460  (the item absorbed it)
```

Same for `401` (not the owner). Attach little — **0.05 GRAM is enough at
MyLocalTon gas** (verified) — and get the body right. Note the money is not
destroyed; it lands in the holder's own NFT item and pays its rent. For a
stranger sending `401`, it is a small donation to someone else's item.

**LANDMINE (b): `#` in a name is percent-encoded in the metadata URI.** `#` is a
legal name character (it is the RGI keycap base for `#️⃣`) and it is a URI
**structural delimiter**, not an unsafe character an HTTP client escapes for you:

```
🚀#️⃣  raw     ->  https://…/item/🚀#️⃣    origin sees  https://…/item/🚀
🚀#️⃣  on chain->  https://…/item/🚀%23️⃣   origin sees  the whole name
```

Unencoded, that is not a 404 — it is a **metadata collision with a different real
name**. `uriSuffixCell()` percent-encodes `#` and `?` before they go on chain and
the registrar refuses the raw bytes (`ERR_BAD_CONTENT`), so nothing can write an
unencoded one. Your metadata route must apply `decodeUriSuffix()` (i.e.
`%23`→`#`, `%3F`→`?`) to the path. Verified end to end from the chain's own
`get_nft_content` in `tests/R13LocalnetRehearsal.spec.ts` §F.

### 8.3 The wallet demo, step by step

1. In OpenMask: **Settings → Network → Root DNS address** = the collection
   address printed in §5.
2. Patch the suffix gate (one `endsWith`) at
   `src/view/screen/home/wallet/send/api.ts:62` to accept `.emoji`.
3. Type `🚀🌙.emoji` into the send field, send 1 GRAM.
4. **Pass:** the funds arrive at the address §7 resolved to.
   **Fail:** the chain resolved it (§7 passed) and the wallet did not — that is a
   **client finding, not a contract bug**. Record which wallet and where it
   stopped; `docs/OPENMASK_LOCALNET_EMOJI.md` has the traces.

---

## 9. Delegating a `.ton` parent (when you have one)

One message to the **domain NFT item** of `emojiverse.ton`:

| field | value |
|---|---|
| op | `0x4eb1f0f9` (`change_dns_record`) |
| key | `sha256("dns_next_resolver")` = `0x19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ff` |
| value cell | `0xba93` (16 bits) then the **COLLECTION** address |
| attach | ~0.05 GRAM |

**Point it at the COLLECTION. Not the resolver.** Delegating to the resolver
resolves `bits=0` for every name in the zone — the whole namespace goes dark,
silently, with no bounce and no exit code. Pinned both ways against real mainnet
bytecode in `tests/R12ExtensionPaths.spec.ts`.

---

## 10. Order of operations, in one block

```bash
curl -s http://127.0.0.1:8123/api/v2/getMasterchainInfo | head -c 200   # 1
node build.mjs                                                          # 2
npx vitest run tests/R13LocalnetRehearsal.spec.ts                       # 2
export MNEMONIC="…24 words…"
npx tsx scripts/deploy-localnet.ts        # 3 -> prints the address to fund
#   fund the UQ… address from the faucet
npx tsx scripts/deploy-localnet.ts        # 5 -> deploys, wires, 31/31
npx tsx scripts/preflight-check.ts        # 6 -> re-checkable any time
npx tsx scripts/localnet-name.ts 🚀🌙      # 7 -> commit, reveal, record, walk
NAME=🚀🌙 npx tsx scripts/preflight-check.ts   # 6 -> live walk, every hop
```

Between any two steps, `npx tsx scripts/preflight-check.ts` is always safe and
always tells you whether the thing you are about to blame is actually broken.

---

## 11. Known limits of this rehearsal

Honest list of what a green run here does **not** establish.

- **Tonkeeper resolution.** It resolves via tonapi, which does not know your
  local node. The rehearsal proves the chain answers; it cannot prove Tonkeeper
  asks. That needs an opentonapi with a zone override, or mainnet.
- **The first three hops.** `.ton` root, `.ton` collection and the
  `emojiverse.ton` item are mainnet contracts. Covered offline against their real
  bytecode, not on your localnet.
- **Shard reordering (P4).** MyLocalTon can produce it; nothing in this runbook
  deliberately provokes it. The `F-12` sync-nonce defence is untested against a
  real reorder.
- **Storage freeze.** Needs `scripts/p2-rent-freeze.ts` and either the
  time-machine container or a deliberately tiny balance.
- **Scale.** The largest state exercised here is one name.
- **The VS-16 typed-form question** (`docs/WALLET_INTEGRATION.md`) is a policy
  decision, not something this rehearsal settles: a user who *pastes* `⭐️⭐️` with
  variation selectors sends different bytes than the stored `⭐⭐` and gets
  `resolved_bits=0`. Typing on a phone keyboard is fine. Decide before
  `LockNormalizationPolicy()`.
