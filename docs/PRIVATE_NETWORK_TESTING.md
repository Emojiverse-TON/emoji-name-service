# Private Network Testing — methodology

**Target: MyLocalTon, already running. Scope: contracts, signer service, wallets, DNS root.**

---

## Why this document exists

There are 614 tests across 40 suites and they all pass. That is worth something,
but it is worth exactly one thing: **the contract logic does what the contract
logic is supposed to do, under an emulator's model of TON.**

An emulator is a model. Everywhere the model differs from the network, a green
test is not evidence. This document is organised around those differences, and it
starts with the one that already bit us.

### The worked example

`scripts/ops-check.ts` flagged that a swept NFT item holds 0.05 GRAM and pays
basechain storage rent for **5.7 years** — under a 10-year term. Items would
freeze mid-term, `get_nft_data` would stop answering, and every marketplace would
show the NFT as gone while the registrar still recorded the owner correctly. That
reads like a serious defect, and the arithmetic was right.

The conclusion was wrong, because config param 18 is a **schedule**, not a
constant, and it changed on mainnet at `utime_since = 1777500000` (2026-04-29):

| row | `bit_price_ps` | `cell_price_ps` | 0.05 GRAM buys |
|---|---|---|---|
| `utime 0` — what `@ton/sandbox` prices with | 1 | 500 | **5.7 years** |
| `utime 1777500000` — what mainnet runs today | 0 | 135 | **35 years** |

Same contract, same account state, same arithmetic, opposite conclusion. The
"defect" was an artifact of the emulator's price table.

**And then it turned out even the 5.7-year figure was the wrong question.** Writing
P2 forced the distinction between three thresholds TON actually has:

| threshold | what happens | on the old schedule |
|---|---|---|
| balance exhausted | keeps state, keeps answering get methods, accrues debt — but cannot fund processing of its own messages | ~5.7 years |
| **FROZEN** (debt > `freeze_due_limit`) | **state replaced by a hash; get methods fail; the NFT looks gone** | ~17 years |
| deletable (debt > `delete_due_limit`) | account may be removed | ~119 years |

So a swept item survives a 10-year term on **both** schedules, and my first two
scripts overstated the severity by labelling the balance-dry point as "would
freeze". They now say "balance dry" and defer to
`scripts/p2-rent-freeze.ts --selftest` for the real thresholds.

Two corrections, in opposite directions, on the same number — that is what
measuring instead of reasoning buys.

**Nothing was wrong with the contract. Something was wrong with trusting a number
an emulator produced.** That is the thesis of this document, and it generalises:
every GRAM figure in `V7_FINDINGS.md`, `PRICING.md` and the gas benchmark is
account state × a price table the tests got from the emulator.

> The residual risk is not the number, it is the **schedule**. Param 18 is
> governance-settable and has moved once. If `cell_price_ps` returns above **~472**
> (with `bit_price_ps` 0), a 0.05 GRAM reserve stops covering a 10-year term — and
> there is no `SETCODE` to raise it. **Add param 18 to the monitoring list.**
>
> Derivation, so it can be re-checked rather than trusted: a deployed item is
> ~22 cells, the reserve is 5e7 nanoton, ten years is 3.1536e8 seconds, and rent
> is `cells x cell_price_ps / 2^16` per second. So the break-even cell price is
> `(5e7 / 3.1536e8) x 2^16 / 22 ≈ 472`. `scripts/net-config.ts` recomputes this
> from the item's measured cell count and prints it alongside your network's
> actual row.

---

## The five classes of thing an emulator cannot tell you

| # | Class | Why sandbox can't | Phase |
|---|---|---|---|
| 1 | **Prices** | carries a config snapshot, not your network's | P0 |
| 2 | **Time** | `bc.now +=` is free; no storage is ever charged, no account ever freezes | P2 |
| 3 | **Topology** | one virtual shard, single-threaded, deterministic delivery. TON only guarantees ordering per `(src, dst)` pair | P4 |
| 4 | **The edges** | no external messages, no real wallet, no DNS root, no indexer | P1, P5 |
| 5 | **Scale** | the suite's largest state is ~300 names against a ~32,766 ceiling | P3 |

---

## Before you start

### Get the right checkout

If you have an older `~/emoji-ns` from a previous round it will not have the
`ci` script or the new `scripts/`. Confirm you are on the current tree:

```bash
cd <repo>
node build.mjs        # must print: registrar F5D4D0AA207C59E5
ls scripts/ops-check.ts scripts/rent-model.ts scripts/net-config.ts
```

If `build.mjs` prints a different registrar hash, or those three scripts are
missing, you are on an old copy.

### The harness was rotted; it is repaired

- **`scripts/` was not in `tsconfig.json`**, so three live-network scripts had
  been broken for several rounds with nothing to notice. Now included, so
  `npm run typecheck` covers them.
- **`@ton/ton` was never a declared dependency.** Added, pinned **`15.3.1`** —
  `15.4.0+` requires `@ton/core >= 0.62` and this repo pins `0.61` for
  `@ton/sandbox`. Do not bump it casually; it moves the whole test stack.
- **Stale APIs**: `setPartnerShareBody` → `setPartnerBody` (**and its arguments
  are reversed**), `DEFAULT_MAX_EMOJI` / `setMaxEmojiCountBody` /
  `lockMaxEmojiCountBody` are gone — the emoji cap is now a compile-time constant
  with no setter, which is strictly stronger.
- **The white-hat phase attacked ops that no longer exist.** Repointed at the
  R7-11/R7-12 handover surface, which is the newest authority in the system.

### Smoke test

```bash
npm ci
npm run ci          # check:table -> build -> verify:scan -> typecheck -> test
npx tsx scripts/ops-check.ts
npx tsx scripts/rent-model.ts
```

`ops-check` and `rent-model` are emulator-side. They produce the *model* that P2
and P3 exist to falsify.

---

# P0 — Record the network's actual prices

**Question.** What does this network charge, and how does that differ from what
every number in the repo assumes?

**Why sandbox can't answer it.** It answers with its own snapshot, confidently.

First prove the decoders work, which needs no node at all:

```bash
npx tsx scripts/net-config.ts --selftest
```

Then point it at the API BASE — note `/api/v2`, not `/jsonRPC`, and note the
port. On MyLocalTon docker the JSON-RPC service is `ton-http-api-v2`, and its
host port is whatever the LEFT side of its mapping says (`8123:8081` means
**8123**). Port 8081 belongs to `ton-indexer-api`, a different service that does
not answer these calls:

```bash
mkdir -p artifacts
TON_ENDPOINT=http://localhost:8123/api/v2 npx tsx scripts/net-config.ts \
  | tee artifacts/p0-config-localnet.txt

# and again against mainnet, before you deploy there
TON_ENDPOINT=https://toncenter.com/api/v2 TON_API_KEY=... \
  npx tsx scripts/net-config.ts | tee artifacts/p0-config-mainnet.txt
```

If MyLocalTon answers `getMasterchainInfo` but every param reads unreadable, that
build has `getConfigParam` disabled — use the lite-client fallback below.

**Sanity-check the containers first.** Docker Desktop will happily list stopped
containers as though they were running; `docker ps` is the truth. `genesis` must
be up and healthy BEFORE `ton-http-api-v2`, or the API crash-loops in
`MultiClient::~MultiClient()` — that backtrace means "no liteserver", not a bug.

If the HTTP API won't return config params, use lite-client:

```bash
for n in 18 20 21 24 25 43; do
  lite-client -C <your-global.config.json> -c "getconfig $n"
done
```

**Param 18 is a schedule.** Read the row with the **latest `utime_since` that is
≤ now**, not the first one. This is exactly the mistake that produced the false
item-rent finding.

**Pass/fail.** Not pass/fail — this phase produces the ruler everything else is
measured with. Done when you have both files and have diffed them.

> ⚠️ **MyLocalTon's config will differ from mainnet's**, which is a feature for P2
> (you *want* compressed rent) and a trap everywhere else. Prefer recording **gas
> units and cell counts**, which are config-independent, and converting at the end.

---

# P1 — Does an emoji name actually resolve? *(highest product risk)*

**Question.** Can a person type `🚀🌙.emojiverse.ton` into a wallet and have funds
arrive at the right address?

**Why sandbox can't answer it.** `tests/DnsResolution.spec.ts` calls `dnsresolve`
with a suffix slice **the test builds itself**. It has never involved the `.ton`
root DNS contract, the `emojiverse.ton` domain NFT, the `dns_next_resolver`
delegation record, or the byte layout a real parent hands down. The product rests
on a chain of three contracts and the suite tests the last one in isolation with
synthetic input.

This is the single largest gap between "606 tests pass" and "the product works."

**Status: the byte-level question is ANSWERED, and it passes.**
`scripts/p1-dns-walk.ts --sandbox` deploys the stack plus a stand-in parent
(`contracts/dns_parent.tolk`), performs the TEP-81 client walk literally, and logs
the bytes at every hop. Result:

```
hop 0 @ parent      sent 00 f0 9f 9a 80 f0 9f 8c 99 00   -> resolved_bits=8, dns_next_resolver
hop 1 @ OUR RESOLVER sent    f0 9f 9a 80 f0 9f 8c 99 00   -> resolved_bits=72, dns_smc_address
                     -> resolved to the owner's wallet record
```

Our resolver receives **exactly** the bytes `suffix()` synthesizes in
`tests/DnsResolution.spec.ts` — `f0 9f 9a 80 f0 9f 8c 99 00` — and it holds under
both plausible parent behaviours. The DNS assertions rest on a correct premise.

What remains for a LIVE run: a real `.ton` root and collection above the parent
rather than our stand-in, a real wallet performing the walk (P5), and confirmation
an indexer agrees.

**Procedure for the live run.**

1. Deploy a root/parent domain on localnet (a `.ton`-style DNS collection plus one
   domain item), or use MyLocalTon's if it ships one.
2. Set the parent's DNS record to delegate: category `dns_next_resolver`
   (`sha256("dns_next_resolver")`), value = a `dns_smc_address` record pointing at
   our resolver.
3. Register `🚀🌙` through the full commit → reveal flow.
4. Resolve **from the root, not from our resolver**:

```bash
lite-client -C <cfg> -c 'runmethod <ROOT_ADDR> dnsresolve "<name-bytes>" <category>'
```

5. Walk the delegation by hand and compare each hop against what
   `tests/DnsResolution.spec.ts` assumes.
6. Then do it from a real wallet — see P5.

**What to check specifically.** These are the places the synthetic suffix could
have been wrong all along:

- Does the parent hand down the label **with** its trailing `\0`? The resolver
  requires the terminator and answers `(0, null)` without it — which a client
  renders as "name not found". `dnsQuery()` in `tests/R7UserJourneys.spec.ts`
  exists because I got this wrong myself during round 7.
- Does the parent strip its own labels, or pass the whole name? The resolver
  refuses anything with residue after the first label (no sub-subdomains in v2).
- The leading-`\0` self-reference case: our resolver answers `(8, null)`, matching
  the reference root. Confirm a real client reads that as "exists, no records"
  rather than a failure.
- Confirm the wallet's category for a TON address matches `CATEGORY_WALLET`.

**Pass/fail.** **PASS** = a real wallet, given only the emoji name, sends 1 GRAM
and it lands at the address the owner set. Anything less is not a pass.

**Record.** The exact suffix bytes at each hop, as hex. If they differ from what
the tests synthesize, that is a finding, and the **tests** must be corrected to
match reality — not the other way round.

---

# P2 — Time, rent, and freezing

**Question.** Does the rent model hold, and what actually happens when an account
runs out?

**Why sandbox can't answer it.** It never charges storage, so every lifecycle test
is economically silent. It also never freezes an account, so the failure mode has
never been observed.

**2a — measure real rent.** `scripts/p2-rent-freeze.ts` does this.

```bash
npx tsx scripts/p2-rent-freeze.ts --selftest        # the model, and the 3 thresholds

# then point it at any live account and leave that account alone
P2_ADDRESS=<EQ…> P2_MINUTES=30 npx tsx scripts/p2-rent-freeze.ts
```

It reads the live param 18 row and `freeze_due_limit`, counts the account's real
cells and bits off the node, samples the balance over your window, and prints
observed-versus-modelled rent plus all three projected dates.

Any live account works — rent is a function of state size and config, not of the
code. To measure an **item** specifically: deploy the stack (P6), register a name,
transfer it once with a response destination so it is swept to the 0.05 GRAM
reserve, then point the script at the item address.

> Your localnet runs `bit 1 / cell 500`, so an item's rent is ~0.28 nanoton/sec.
> A single nanoton takes ~4 seconds, so 30 minutes moves ~500 nanoton — plenty to
> measure. Just make sure nothing touches the account during the window.

*Faster if you can:* raising `cell_price_ps` on localnet turns a decade into an
afternoon. MyLocalTon does not document a config-param editor, so this likely
means editing the genesis config before first start, or driving a config-set from
the config-master key. If that is more trouble than it is worth, the passive
measurement above is sufficient — you are validating a **rate**, and a rate
extrapolates.

**2b — force a freeze on purpose.** The more valuable half, because it is a
failure mode nobody has seen. Note you are now aiming at the FREEZE threshold
(~17 years on your schedule), not the balance-dry point.

Two practical routes: MyLocalTon's **`time-machine` container (port 8083)** to
advance chain time past the projected freeze date, or deploy an account with a
deliberately tiny balance so the debt crosses `freeze_due_limit` in minutes.
`p2-rent-freeze.ts` detects an already-frozen account and prints the checklist.

1. Deploy an item and deliberately starve it.
2. Once frozen, check what breaks and in what order:
   - `get_nft_data` — expect failure. Does the explorer show the NFT as gone?
   - `get_name_record`, `get_tier` — same.
   - `ownerOf` on the **registrar** — must still be correct. The name still works
     even when its NFT does not; confirm that asymmetry holds.
   - `dnsresolve` on the resolver — must still resolve, same reason.
   - a `transfer` sent to the frozen item — what happens?
   - `ResyncOwner` — it attaches 0.21 GRAM, which should be enough to revive.
3. Revive it and confirm full recovery.

**Pass/fail.**
- **2a PASS**: observed rent within ~10% of the model at the same param 18.
- **2b PASS**: a frozen item is revivable by any party sending value, the
  registrar and resolver are unaffected, and the recovery is written into
  `docs/V7_INCIDENT_RUNBOOK.md`.

**Record.** Observed GRAM/year per item and per registrar-name. The registrar's
figure sets the real `opsReserve` adequacy at 30k names, which O-9 flags as
modelled by a constant.

---

# P3 — Scale

**Question.** Where does the namespace actually stop, and what degrades on the way?

**Why sandbox can't answer it.** The suite's largest state is ~300 names.
`ops-check.ts` extrapolates linearly to ~32,766 against the 65,536-cell ceiling,
but dict depth grows logarithmically so the real curve bends, and gas bends with it.

**Procedure.**

1. Bulk-load in increasing batches: 1k, 5k, 10k, 25k. Use `AdminImport` (it exists
   for exactly this) rather than full commit→reveal, then do a sample of real
   registrations at each plateau to measure the **user's** cost at that state size.
2. At each plateau record: account state cells, gas per `Reveal`, gas per
   `RenewName`, wall-clock for `runmethod ownerOf`.
3. Push until something breaks. Something will.

**What to watch.**

- **Reveal gas versus the block gas limit.** `ops-check.ts` measured 46,088 →
  51,788 (+12.4%) over the first 300 names. Extrapolate at each plateau; if it
  approaches `block_gas_limit`, the namespace has a *practical* ceiling well below
  the *structural* one.
- **The two unbounded loops.** `totalEscrowed()` walks every live auction and runs
  inside `WithdrawFees`, not just in a getter. `countResolvers()` runs on every
  registration. Neither is attacker-reachable, but both are O(n) inside a
  gas-metered message. Load up concurrent auctions and measure.
- **Get-method latency.** At 25k names, does `runGetMethod` on the registrar still
  return fast enough for a mini-app?
- **`max_acc_state_cells`.** Confirm the real value from P0 and the real
  cells-per-name from this phase; multiply.

**Pass/fail.** **PASS** = a stated, measured capacity figure with the binding
constraint named (state cells, gas, or get-method latency — whichever hits first).
The "~32,667" in the docs is a projection and should be replaced by what this
phase measures.

---

# P4 — Asynchrony and shards *(highest security value)*

**Question.** Does F-12's nonce guard hold when message ordering is real?

**Why sandbox can't answer it.** This is the sharpest one. `@ton/sandbox` delivers
messages deterministically, in one process, in one virtual shard. TON guarantees
ordering **only between the same `(src, dst)` pair** — and F-12 exists precisely
because a one-hop `ResyncOwner` can overtake a two-hop mint. **The fix has
therefore only ever been tested in the one environment that cannot produce the
race it defends against.**

Everything the audit says about async safety is, strictly, an argument rather than
an observation.

**Procedure.**

1. Force the participants into **different shards**. Shard assignment follows the
   account address prefix, so mine addresses (or pick wallets) whose top bits
   differ. `scripts/mine-vanity-address.ts` already does prefix search — repoint
   it at the shard bits.
2. Reproduce the F-12 race for real: a lapsed holder fires `ResyncOwner` at the
   item in the same block as a new registrant's `Reveal`, from separate wallets,
   as close to simultaneously as the API allows.
3. Repeat 50–100 times. You are sampling a race; one trial proves nothing.
4. Assert after each: registrar, item and resolver all name the new registrant,
   and `syncNonceOf` never went backwards.
5. Repeat for transfer-versus-renewal (deliberately **not** nonce-guarded —
   renewals do not bump the nonce, so a transfer racing a renewal must still sync).

**Also worth racing:**

- two `Reveal`s for the same name from different wallets in the same block
- `SettleAuction` racing a final `PlaceBid` at the deadline boundary
- `WithdrawFees` racing an incoming bid (the escrow line under concurrency)

**Pass/fail.** **PASS** = zero invariant violations across ≥50 trials per race,
with the trials logged. A single violation is a Critical finding.

**Record.** Trial count, shard placement, and any observed reordering — including
the benign ones.

> **A zero needs a positive control.** Evidence that reordering genuinely occurred
> at least once is what makes a clean run meaningful; without it you have only
> proven the race never happened. This is the same discipline already applied to
> TSA in `scripts/tsa-drain.sh`.

---

# P5 — The edges: wallets, signer, indexers, marketplaces

**Question.** Does any of this work through the software people actually use?

**Why sandbox can't answer it.** No external messages, no wallet contracts, no
TonConnect, no indexer. The suite's `treasury` is a simplified stand-in that skips
seqno, `valid_until`, `subwallet_id`, and the wallet's own limits.

### 5a — Real wallet transactions

- Send every user-facing op from a **wallet v4R2 and v5** via external message:
  commit, reveal, renew, transfer, bid, settle, set-record.
- The reveal body is large (name bytes + content + signature). Confirm it fits a
  real wallet's external-message limits and that v5's batching does not reorder
  the commit/reveal pair.
- Confirm seqno handling under a rapid commit→reveal (they are 120s apart, but a
  front end may queue them).

### 5b — The signer service

The signer runs `wrappers/normalization.ts` off-chain and its answer must match
the chain's `policyHash()` exactly.

- Run `npx tsx scripts/freeze-emoji-table.ts --check` **on the signer host**, not
  just in CI. V7-21c moved the table into repo data precisely so the signer and
  the chain commit to the same bytes; a signer on a different Node/ICU build that
  regenerated the table would silently attest names the chain rejects.
- **Clock skew.** `sigValidUntil` is compared against *chain* time. Measure the
  offset between the signer host's clock and the validator's, and set the
  attestation window to comfortably exceed it. O-8 notes the window is uncapped on
  chain and the wrapper defaults to the year 2100 — that default is a test
  convenience. Pick a real window here and write it down.
- Attempt a replay: reuse an attestation for a second registration, and reuse one
  across two deployments (V7-29 binds the registrar address; confirm on a real
  network).

### 5c — Indexers and marketplaces

- Does an explorer render the collection and the items? `get_collection_data` now
  returns properly TEP-64-tagged content (the V7-31 fix reached this suite's own
  fixture only in round 7) — confirm a real indexer agrees.
- Send a transfer in the **exact shape a marketplace sends**: `custom_payload`
  set, `forward_payload` behind the Either bit, in a ref. R7-14 made
  `transferBody` conformant and covered it in the emulator; P5 confirms a real
  marketplace's body parses.
- Confirm TEP-66 royalty params are read by a venue that honours them.
- **O-14**: the item implements none of the `.ton` DNS-item read interface, so a
  domain-aware marketplace renders an expiring lease as a plain collectible.
  Observe what that looks like and decide whether it is acceptable.

**Pass/fail.** **PASS** = a person with a normal wallet can buy, point, sell and
renew a name without touching a script, and it renders correctly in an explorer.

---

# P6 — Deploy rehearsal

**Question.** Is the runbook right?

**Why sandbox can't answer it.** The runbook is prose. It has never been executed,
and it changed materially in round 7: `LockHandover` is a new, **one-way,
easy-to-forget** step, and the multisig handover is now three separate two-step
handshakes instead of one.

**Procedure.** Execute `docs/LAUNCH_READINESS.md` → *Deployment sequence* verbatim
on localnet, from a clean state, timing each step. Do not improvise; if a step is
wrong, that is the finding.

Most likely to be wrong:

1. **Mine the vanity salt LAST.** The collection's genesis data changed in round 7
   (the nested `ops` ref), so a salt mined against an older `wrappers/EmojiNft.ts`
   produces an address the real deploy never lands on. Rehearse
   mine → deploy → verify and confirm the deployed address equals the mined one.
2. **`LockHandover()` on both the collection and the resolver.** Everything works
   without it, which is exactly why it gets skipped — and skipping it means the
   R7-11 timelock never engages. Confirm `handover()` returns `true` in the
   seventh slot on both.
3. **Three two-step handovers**, each with its own 48h. Budget three days, not one.
   On localnet you can compress this only if you can move the clock; if not,
   rehearse the *messages* and verify the timelock rejects an early accept.
4. **R7-12 check**: after each `AcceptAdmin`, confirm both pending slots are empty.
5. `LockNormalizationPolicy()` **before** public registration opens, and confirm
   the on-chain policy hash equals `policyHash()` computed on the signer host.

**Pass/fail.** **PASS** = the runbook executes end to end with zero improvisation
and the final `handover()` / `normalizationPolicy()` reads match expectations.
Every deviation is a runbook edit.

---

## Suggested order and effort

| Phase | Value | Effort | When |
|---|---|---|---|
| P0 config | prerequisite | 1h | first, always |
| **P1 DNS resolution** | **highest product risk** | 1–2d | **next** |
| P6 deploy rehearsal | catches runbook errors cheaply | 1d | early — it gates the vanity mine |
| **P4 async/shards** | **highest security value** | 2–3d | before mainnet, no exceptions |
| P2 rent/freeze | resolves the open question | 1d passive | before mainnet |
| P3 scale | sets the real capacity claim | 2d | before public launch |
| P5 edges | product completeness | 2–3d | before public launch |

P1 and P4 are the two that would change a mainnet decision. If time is short, do
**P0 → P1 → P4 → P6** and defer the rest.

---

## Results template

Keep one file per phase in `artifacts/`. Minimum contents:

```
PHASE:        P<n> — <name>
NETWORK:      MyLocalTon <version> / mainnet
DATE:
CONTRACT HASHES:
  registrar   F5D4D0AA207C59E5
  collection  2FBE2C6ED0D326D6
  item        CE3DE1F68A52A34A
  resolver    02157A1A024D71F1
CONFIG (from P0):  param18=<...> param21=<...> param25=<...>

QUESTION:     <the one this phase answers>
PROCEDURE:    <what you actually did, including deviations>
OBSERVED:     <raw numbers / tx hashes — not conclusions>
VERDICT:      PASS / FAIL / INCONCLUSIVE
DELTA TO MODEL: <where reality differed from the emulator, and by how much>
ACTIONS:      <doc edits, contract findings, runbook changes>
```

**`DELTA TO MODEL` is the field that matters.** Every entry in it is a place the
test suite is confidently wrong, and each one should end as either a corrected
document or a new test.

---

## What this does not cover

Stated so it is not mistaken for coverage:

- **A private network is not mainnet.** Different config, no real adversaries, no
  real validator set, no MEV. P0 exists to keep you honest about the first.
- **None of this substitutes for the paid third-party audit**, which remains the
  top item in `docs/LAUNCH_READINESS.md`.
- **Open findings O-5 … O-16** are not addressed here except where a phase touches
  them incidentally (O-8 in P5, O-9 in P2, O-13/O-14 in P3/P5). They are design
  decisions, not test gaps.
- **TSA's `SHA256U` limitation** is unchanged: the production BoC is still
  truncated at `assertCanonicalName` on all four issuance paths. A private network
  does not help; an upstream fix does.
