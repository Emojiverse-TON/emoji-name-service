# Private-network rehearsal — Docker + WSL, step by step

**What this is.** A full dress rehearsal of the mainnet deploy on your own TON
network: deploy, wire, mine a real vanity address, register a name, resolve it,
and run the R16 check suites — all against a real node with real gas, real block
times and real bounces, none of which a sandbox shows you.

**Build under test when this runbook was written (R26):** registrar
`B14FE09011DBA7E4` · collection `650EAADF5DFC425A` · item `61C10A364B38EF07` ·
resolver `5313741FF4CCE412`. **R31 moved all four** — the current build is
registrar `429B0BC5A0DABB93` · collection `5906AEC77F285718` · item
`AA2B986243C3679A` · resolver `F361D2B140F00C86`. The procedure is unchanged;
the hashes above are kept as the provenance of the recorded run.

**Two blockers were fixed before this runbook could exist.** Running the previous
`deploy-localnet.ts` would have spent ~25 TON and left `nftCollection()` null
forever — it never sent `AnnounceMinter`, the second half of the R24-4 handshake.
Details in `AUDIT_R25_BROAD_SWEEP.md` §2. Do not use an older checkout.

Total time: **~30 min of work**, plus 10–80 min of unattended salt mining.

---

## 0 · Prerequisites

On Windows, everything below runs **inside WSL2**, not PowerShell.

```bash
# in WSL2 (Ubuntu)
docker --version          # Docker Desktop with WSL2 integration enabled, or docker-ce in WSL
node --version            # v20+ ; v22 is what this was verified on
```

If `docker` is not found inside WSL: Docker Desktop → Settings → Resources → WSL
Integration → enable your distro, then restart the WSL shell.

Give Docker **at least 4 GB RAM and 2 CPUs** (Docker Desktop → Settings →
Resources). The validator is the hungry part.

---

## 1 · Start MyLocalTon

```bash
mkdir -p ~/mylocalton && cd ~/mylocalton
wget https://raw.githubusercontent.com/neodix42/mylocalton-docker/refs/heads/main/docker-compose.yaml
wget https://raw.githubusercontent.com/neodix42/mylocalton-docker/refs/heads/main/.env
docker compose up -d
docker compose ps          # wait until the genesis validator is healthy
```

Give it 2–3 minutes to produce its first blocks. Then confirm the HTTP API is up:

```bash
curl -s http://127.0.0.1:8082/api/v2/getMasterchainInfo | head -c 200
```

> ### ⚠ The port is 8082, not 8123
> Every script in this repo defaults to `http://localhost:8123/api/v2`, which is
> the **desktop** MyLocalTon's port. The **Docker** stack serves HTTP API v2 on
> **8082**. Export it once and every step below picks it up:
>
> ```bash
> export TON_ENDPOINT=http://127.0.0.1:8082/api/v2
> ```

Other services, useful while you watch: explorer `http://127.0.0.1:8080/last`,
admin portal `:8085`, web faucet `:88`.

---

## 2 · Get the code in and verify it

Copy the bundle into WSL (`~/emj`), then:

```bash
cd ~/emj/emoji-ns-backend
npm install
npm run build
npm run verify:hashes      # MUST print "all 4 published hashes match a fresh compile"
```

If `verify:hashes` disagrees, stop. Everything downstream — the mined salt, every
item address — is derived from those four hashes.

---

## 3 · Create the deployer wallet

```bash
npx tsx scripts/localnet-wallet.ts
```

It prints a fresh 24-word mnemonic and the same address in three forms. Save the
mnemonic, then:

```bash
export MNEMONIC="…the 24 words…"
export ADMIN=<the EQ… form it printed>
export DEPLOYER_UQ=<the UQ… form it printed>
```

**The UQ form matters.** A faucet send to the `EQ…` form of a wallet that does not
exist yet **bounces back** on a real node. The sandbox never shows this, and it is
the most common way a localnet run appears to silently lose its funding.

---

## 4 · Fund it

The web faucet on `:88` gives 10 TON and rate-limits for 24 h. That is not enough
— the deploy alone needs **28.6 TON**, and rehearsing an auction needs 150+ more.
Use the pre-loaded faucet wallet instead:

```bash
npx tsx scripts/fund-localnet.ts $DEPLOYER_UQ 500
```

Verify:

```bash
curl -s "http://127.0.0.1:8082/api/v2/getAddressBalance?address=$DEPLOYER_UQ"
```

---

## 5 · Generate a real signer key

```bash
export SIGNER_SEED=$(openssl rand -hex 32)
echo $SIGNER_SEED    # save it — it is NOT written to disk any more (R25-B2)
```

You can skip this on localnet and the scripts will use the built-in public test
seed. Do it anyway: it exercises the same path mainnet will take, and it proves
the R25-B2 guard behaves. **The deploy now refuses the default seed against any
non-local endpoint.**

---

## 6 · Mine the vanity address

The collection address is the hash of (collection code + its genesis storage), and
**every NFT item address derives from the collection address.** So this must be
settled before the first mint, and it must be mined against the exact config you
will deploy.

```bash
export MNEMONIC="…24 words…"          # the DEPLOYER's — `admin` is derived from it
SUFFIX=Emoji WORKERS=8 ALLOW_PLACEHOLDER_CONFIG=yes \
    npx tsx scripts/mine-vanity-address.ts
```

This writes **`deploy-config.json`**, and §7's deploy reads that file and nothing
else (R31-F8). Before that round the two scripts read different environment and the
mined address was not the deployed one — measured at salt 12345: mined
`EQCxQ2ss…dZzLTMkh`, deployed `EQAD6Ksv…tlNUVdui`. `ALLOW_PLACEHOLDER_CONFIG=yes`
is what makes the rehearsal's `emojiverse.example` URIs acceptable to freeze; a
launch config passes the real `COLLECTION_URI`, `COMMON_URI`, `SIGNER_SEED`,
`ROYALTY_DEST` and `FEE_DESTINATION` instead and the miner refuses without them.

In a hurry? `MINE=0` freezes the config at salt 0 in one second, down the identical
code path:

```bash
MNEMONIC="…" MINE=0 ALLOW_PLACEHOLDER_CONFIG=yes \
    npx tsx scripts/mine-vanity-address.ts
```

Measured here: **~7,200 addresses/sec per core.** A 5-character case-insensitive
suffix averages ~33.5 M attempts → **~78 min on one core, ~10 min on 8**. It is a
geometric search, so an unlucky run can take 2–3×. `SUFFIX=Emj` finishes in
seconds if you just want to get through the rehearsal.

`WORKERS=8` splits the salt space by stride; run eight shells with
`WORKER_ID=0..7`, or just accept single-core and let it run while you read §11.

Nothing to export. **Do not set `VANITY_SALT`** — `scripts/deploy-localnet.ts`
refuses to run with it set, along with every other address-affecting env var,
because a value that reaches the plan without going through the frozen file is the
whole defect R31-F8 removed. If a stale shell still has it, `unset VANITY_SALT`.

The script re-derives the address through the full `buildDeployPlan` before
printing, so a mined salt is verified against the real deploy path, not a fast one —
and then it reads its own file back through the deploy script's gate, so a file the
deploy would reject fails here instead of after the hour.

---

## 7 · Deploy and wire

```bash
npx tsx scripts/deploy-localnet.ts
```

What you should see, in order:

```
  endpoint   http://127.0.0.1:8082/api/v2
  deployer   EQ…
  balance    500 TON
  registrar  EQ…
  collection EQ…  (vanitySalt=…)      <- MUST match §6 character for character

  -- deploying --
  registrar         deploying with 20 TON…    ok registrar active
  collection        deploying with 5 TON…     ok collection active

  -- wiring --
  SetNftCollection   -> registrar
  AnnounceMinter     -> collection
  waiting for ConfirmNftCollection to land ...
  ConfirmNftCollection ok — nftCollection() is live
  AddResolver        skipped (R12: records live in the item)  resolverCount=0
  SetResolver        -> collection (points at ITSELF)

  -- preflight --
  … 31 checks …
```

**`AnnounceMinter` and `ConfirmNftCollection` are the lines to watch.** If you do
not see them, you are on an old checkout and the run is already wrong.

The script is safe to re-run. It reads the chain first and sends only what is
missing — proved for all three resume points in
`audit/round25/G_deploy_cli.spec.ts`.

Re-check at any time, no mnemonic, sends nothing:

```bash
npx tsx scripts/preflight-check.ts
```

---

## 8 · Register a name, end to end

```bash
npx tsx scripts/localnet-name.ts 🚀🌙
```

Commit → wait out `commitMinDelay` → reveal → mint → write the wallet record →
walk the DNS chain three ways. Takes ~2 minutes, most of it the 65-second wait.

Three fixes landed here too (`AUDIT_R25_BROAD_SWEEP.md` §3, R25-L1/L2/L3):
`YEARS=2` used to under-fund and get a 406; a real `SIGNER_SEED` used to crash
with a `TypeError`; and the record write used to race the mint and bounce off an
item that did not exist yet. Try `YEARS=2 npx tsx scripts/localnet-name.ts 🚀🌙`
— it now works, and on the old build it did not.

**Expected ending:** all three walk models PASS and the name resolves to your
wallet. If model A passes but B and C fail, the collection is wired but the zone
label is wrong — check `SetResolver`.

---

## 9 · Run the R16 suites against the live node

These are the substantive on-chain audits, and they only run against a real node:

```bash
npx tsx scripts/r16-localnet-checks.ts
npx tsx scripts/r16-nft-checks.ts
npx tsx scripts/r16-records-checks.ts
npx tsx scripts/r16-renewal-checks.ts
npx tsx scripts/r16-revenue-checks.ts
npx tsx scripts/r16-auction-checks.ts     # needs ~200 TON free; run it last
```

Each takes `SIGNER_SEED` from the environment. If you used a real one in §5 you
**must** export it here — it is deliberately no longer recorded in
`deploy-localnet.json`.

---

## 10 · The two things only this network can tell you

Everything above has a sandbox equivalent. These do not:

**Storage rent under a real validator.** `@ton/sandbox` never charges storage, so
every rent figure in this project — `ITEM_FULL_RENT` 0.48, `RENT_RESERVE_PER_NAME`
0.010, the 11.687-year freeze horizon — is account state × a price table, never an
observation. Let a registered name sit, then compare its balance against the
model:

```bash
npx tsx scripts/rent-model.ts
npx tsx scripts/ops-check.ts
```

**The real config params.** MyLocalTon runs its own genesis config at ~1,000
nanoton/gas — 15× live mainnet and 2.5× even the pessimistic legacy row. That is
a feature: it is the harshest of the three rows, so anything that funds correctly
here funds correctly on mainnet.

```bash
TON_ENDPOINT=http://127.0.0.1:8082/api/v2 node scripts/config-snapshot.mjs
```

This also gives you a working baseline capture to diff against, which is the
17-August gate this container could not evaluate (params 18 and 43 are still
uncaptured — `AUDIT_R25_BROAD_SWEEP.md` §2, R25-B5).

---

## 11 · What to watch for, and what it means

| Symptom | Cause | Fix |
|---|---|---|
| `cannot reach …` on deploy | wrong port | `export TON_ENDPOINT=http://127.0.0.1:8082/api/v2` |
| funds sent but balance 0 | faucet sent to the `EQ…` form and it bounced | re-send to the `UQ…` form |
| `refusing to deploy with the DEFAULT signer seed` | the R25-B2 guard, working | `export SIGNER_SEED=$(openssl rand -hex 32)` |
| preflight `C-1` fails | `nftCollection()` null — the handshake did not complete | re-run the deploy; if it still fails, check `minter()` on the collection |
| `nftCollection() is still null after AnnounceMinter` | collection's minter is not this registrar | the two were built from different plans — redeploy both |
| reveal returns 406 | under-funded | with the R25-L1 fix this should not happen; report the tier and `YEARS` |
| reveal returns 402 | signer key on chain ≠ your `SIGNER_SEED` | export the same seed the deploy used |
| reveal returns 425 | node clock behind your host clock | the R25-L5 fix gives 1800 s of margin; if you still see it, the clocks are far apart |
| `SetRecord did not land` | previously a race with the mint | R25-L3 now polls for the item first; if it still fires, read the exit code off the node log |
| name registers but resolves to nothing | no wallet record written | this is R25-B7, the migration blocker — send one `SetRecord` to the item |

Collect the node log for anything unexplained:

```bash
docker compose logs --tail 200 genesis > ~/localton.log
```

---

## 12 · Tear down

```bash
cd ~/mylocalton && docker compose down -v      # -v also drops the chain state
```

`-v` gives you a clean genesis next run, which is what you want between
rehearsals — a half-deployed registrar from a previous attempt is the one thing
the idempotence checks cannot distinguish from a fresh mistake.

---

## What this rehearsal does NOT prove

State it plainly, because the temptation is to read a green run as launch clearance:

- **MyLocalTon's config is not mainnet's.** Gas is 15× live. Funding proven here
  is conservative; *timing* proven here is not.
- **The signer service is not in this repo.** The rehearsal signs with a local
  key. Whether your production signer emits `boundSender` (R24-1) is untested and
  is the single highest-risk unknown for Monday — if it does not, every mainnet
  `Reveal` fails 402.
- **No wallet client is in the loop.** Tonkeeper's `< 8` UTF-16 gate, tonapi's
  `ZoneAliases`, GetGems indexing — none of it is exercised here, and none of it
  is under your control.
- **The `emojiverse.ton` migration** is a mainnet-only event. The corrected
  sequence is proved in sandbox at `audit/round25/N_migration_cutover.spec.ts`,
  including the negative case where the record write is skipped and the name goes
  dark while every hop still reports success.

Sources: [mylocalton-docker](https://github.com/neodix42/mylocalton-docker) · [MyLocalTon](https://github.com/neodix42/MyLocalTon) · [TON Docs — setting up a local blockchain](https://docs.ton.org/nodes/cpp/setup-mylocalton)
