# Local testing — the actual run, step by step (R16 build, WSL + Docker)

Every command below runs **inside WSL**, not PowerShell. Work through it in
order; stop at the end of each phase and check the output before moving on.

Companion docs: `LOCALNET_DRESS_REHEARSAL.md` (the reasoning behind each step)
and `LOCALNET_R16_ADDENDUM.md` (what R16 changed, plus the auction legs).

---

## Phase 0 — get the R16 build into WSL

**Do not run the project from `/mnt/c/...`.** WSL2's filesystem bridge to Windows
is roughly 10–20× slower for the thousands of small file reads `npm ci` and
`vitest` do, and it mangles file modes. Copy into the WSL-native home directory.

Extract `emoji-ns-R16-COMPLETE.tar.gz` (the one I just sent — it is the whole
repo with both fixes applied) into WSL:

```bash
mkdir -p ~/ens && cd ~/ens
# adjust the filename if your browser saved it elsewhere
cp "/mnt/c/Users/scipi/Downloads/emoji-ns-R16-COMPLETE.tar.gz" .
tar -xzf emoji-ns-R16-COMPLETE.tar.gz
cd emoji-ns-backend
```

If you would rather use the folder you already have on the Desktop, note the
spaces in that path — every reference to it must be quoted:

```bash
cp -r "/mnt/c/Users/scipi/Desktop/Emoji Name Service/Backend Contracts/emoji-ns" ~/ens/emoji-ns
```

…but then you must confirm which build it is (Phase 2 does that) and, if it is
the R15 build, overlay the fixed `contracts/`, `wrappers/` and `tests/` from the
tarball. The complete tarball avoids all of that.

Install and confirm the toolchain:

```bash
node -v          # want 22.x
npm ci
```

---

## Phase 1 — stand up the node

```bash
mkdir -p ~/ens/localton && cd ~/ens/localton
wget https://raw.githubusercontent.com/neodix42/mylocalton-docker/refs/heads/main/docker-compose.yaml
wget https://raw.githubusercontent.com/neodix42/mylocalton-docker/refs/heads/main/.env
```

Turn the faucet's reCaptcha off before starting, or you cannot get funds from the
command line:

```bash
echo "FAUCET_USE_RECAPTCHA=false" >> .env
docker compose --profile faucet --profile explorer up -d
```

Give genesis a minute. **`docker ps` is the truth** — Docker Desktop's UI lists
stopped containers as running:

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
```

`genesis` must be **healthy before** `ton-http-api-v2` is useful. If the API log
ends in `MultiClient::~MultiClient()`, that means "no liteserver yet" — restart
genesis, wait for healthy, then restart the API.

### 1.1 Find the API port — do not assume it

Your repo docs say `8123`; the current upstream compose file publishes the v2 API
on **`8082`** and the v3 indexer on `8081`. Probe rather than guess:

```bash
for p in 8082 8123 8081 8080; do
  printf "%s -> " "$p"
  curl -s --max-time 3 "http://127.0.0.1:$p/api/v2/getMasterchainInfo" | head -c 90
  echo
done
```

The one that answers `{"ok":true,...,"blocks.masterchainInfo",...}` with a `last`
block is your endpoint. Export it — **every later script reads this**:

```bash
export TON_ENDPOINT=http://127.0.0.1:8082/api/v2      # substitute the port that answered
```

A rising `seqno` on repeated calls means blocks are being produced. If seqno is
stuck, the validator is not running and nothing below will work.

---

## Phase 2 — confirm you have the R16 build

```bash
cd ~/ens/emoji-ns-backend
node build.mjs
```

Expected, exactly:

```
ok  emoji_registrar_v4    hash=AB78CC6F292C47DB
ok  emoji_resolver_v2     hash=80F5745235B51CAD
ok  emoji_nft_collection  hash=A275977FCAA5ADCE
ok  emoji_nft_item        hash=328EAD3576E03664
```

If you see `BBE1E98F85E9A0D4` / `7CF94061444275C5` / `BC2C3326515DD0BE`, you are
on the **R15 build** and neither fix is present — go back to Phase 0.

Pin it with the test that asserts those hashes, then run the fix regressions:

```bash
npx vitest run tests/R13LocalnetRehearsal.spec.ts --reporter=basic
npx vitest run --config audit/round16/fixes/vitest.config.ts --reporter=basic
```

Second one must be **12/12**. That is the proof both fixes are live in the build
you are about to deploy.

*(Optional, ~25 min: `npm run ci` for the whole 1,403-test suite.)*

---

## Phase 3 — deployer wallet and funds

Generate a 24-word mnemonic (any wallet will do; this is a throwaway):

```bash
node -e "const {mnemonicNew}=require('@ton/crypto');mnemonicNew().then(m=>console.log(m.join(' ')))"
export MNEMONIC="…the 24 words…"
```

First run of the deploy script only derives and prints the address to fund:

```bash
npx tsx scripts/deploy-localnet.ts
```

Fund the printed `UQ…` address from the faucet. Either open
`http://127.0.0.1:88` in a browser, or use the pre-loaded faucet wallet the
compose stack ships with (its address and key are in the mylocalton-docker
README). **Send at least 40 TON** — the plan needs ~25.4 for two contracts plus
wiring, and the auction leg later needs headroom.

Confirm it landed:

```bash
curl -s "$TON_ENDPOINT/getAddressBalance?address=<the UQ… address>"
```

---

## Phase 4 — mine, deploy, wire, preflight

**The item code changed in R16, so any vanity salt mined against the old build is
stale.** For a localnet rehearsal you can skip mining entirely — the collection
just gets an ordinary address. Skip it now; re-mine before mainnet.

```bash
npx tsx scripts/deploy-localnet.ts
```

It is safe to re-run: every step checks the chain first and skips what is already
done, so a partial run (out of gas, node restart, laptop closed) is fixed by
running it again. It ends with the full 31-check preflight and writes
`deploy-localnet.json`.

**Want 31/31 with 0 FAIL.** Re-checkable at any time, no mnemonic needed:

```bash
npx tsx scripts/preflight-check.ts
```

§5.1 of the dress rehearsal explains how to read a failure. Two known gaps worth
knowing about now: preflight does **not** check `normalizationPolicy()` at all
(R16-10), and `resolverCount()` must stay **0** (D-1 is FAIL-severity — never run
`AddResolver`).

**Do not run `LockNormalizationPolicy()` yet.** Phase 6's auction test needs the
policy-abort path, which that lock closes permanently. It is the last step.

---

## Phase 5 — the first name, and resolution

```bash
npx tsx scripts/localnet-name.ts 🚀🌙
```

This does the whole journey against the real node: normalise → commit → wait out
`commitMinDelay` → reveal with a signed attestation → set the wallet record →
then walk the name back the three ways a real client does.

**All three walks must end at your wallet address:**

| model | who sends this shape | shape |
|---|---|---|
| A | MyTonWallet / tonapi / Tonkeeper | `\0<label>\0` |
| B | tonweb / OpenMask | `\0emoji\0<label>\0` |
| C | a `.ton` domain item parent | `<label>\0` |

C is the one that matters — it is the shape the production chain produces. Then
re-verify with the live walk:

```bash
NAME=🚀🌙 npx tsx scripts/preflight-check.ts
```

### 5.1 The R16-2 checks

**The over-fix control, which matters most.** Register a second name, set a
wallet record, renew it normally — the record **must survive**. If a routine
renewal wipes records, stop and tell me: that means the new nonce gate is too
tight and has re-opened R12-1-FIX (which once destroyed a paying holder's
records).

**Wipe on transfer.** Set a wallet record, transfer the item to a second wallet,
resolve again. The record must be gone in the same transaction that moves
ownership — a seller must not be able to leave a forward-verifiable claim behind.

The full diverged-state test (B3 in `LOCALNET_R16_ADDENDUM.md`) needs a minter
rotation and a lapse past grace; skip it on the first pass.

---

## Phase 6 — the auction leg

`StartAuction` is admin-only and needs a `startAuction`-purpose attestation
(`ATT_PURPOSE.startAuction` — **not** the reveal purpose; R14-1 made them
structurally non-interchangeable). See §4 of `LOCALNET_R16_ADDENDUM.md` for the
full leg. The short version:

**C1 happy path** — list a single, first bid at the start bid, outbid it, settle
after the window. The outbid leader must be refunded **in full** (they should not
pay the forward fee), the winner gets the name and the NFT mints, and
`totalEscrowedBids()` returns to 0.

**C2 boundaries** — same amount again → 432; `minNextBid − 1` → 432; bid at
exactly `endsAt` → 430; bid at `endsAt − 1` → accepted and the close extends by
exactly one hour; settle twice → 429; `CancelAuction` on a bidded lot → 431.

**C3 the R16-1 fix** — the one worth doing on a real node, because MyLocalTon's
gas is 15× the sandbox and 2.5× mainnet:

1. list a lot, take a bid
2. `SetNormalizationPolicy` to a different hash while the lot is live
3. settle at the documented 0.05 GRAM floor
4. **expected:** winner refunded, `skippedActions == 0`, shortfall at most the
   float deficit. On the R15 build the winner received **nothing** and the escrow
   became admin-withdrawable.
5. confirm `WithdrawFees(hammer)` answers **449** afterwards

**C5 last** — pull `LockNormalizationPolicy()` and confirm `SetNormalizationPolicy`
then answers **438**. That is the launch posture and it closes C3's door for good.

---

## Phase 7 — the Tonkeeper leg

**This is the part that does not work out of the box, and it is worth
understanding why before you spend time on it.** Tonkeeper resolves names
through tonapi, which has no idea your local node exists. Pointing the wallet at
your network means running Tonkeeper's own backend against your liteserver.

Get the liteserver's `ip:port:base64-pubkey` from the config the stack serves:

```bash
curl -s http://127.0.0.1:8000/global.config.json | head -60
```

Read `liteservers[0]` — `ip` (an int32), `port`, and `id.key` (base64). The
compose stack publishes the liteserver on **40004**. Then:

```bash
docker run -d --name opentonapi --network host \
  -e LITE_SERVERS="127.0.0.1:40004:<base64-pubkey-from-the-config>" \
  -e PORT=8090 \
  tonkeeper/opentonapi

curl -s http://127.0.0.1:8090/v2/blockchain/masterchain-head
```

Once that answers, point Tonkeeper's API base at `http://<your-WSL-IP>:8090`.
Note two practical constraints:

- **The mobile app does not let you set a custom API base.** You need the
  Tonkeeper **desktop/web** build, or a self-hosted build, to override it.
- **WSL networking.** The phone or desktop app must reach the WSL host, so use
  the WSL IP (`ip addr show eth0`) and confirm Windows Firewall allows it. From
  Windows, `netsh interface portproxy` forwards a Windows port into WSL if
  needed.

If that is more setup than you want right now, the honest fallback is: the chain
side is fully provable without Tonkeeper (Phase 5's three walks are exactly what
a wallet does), and the wallet-specific risks — bounce flags, the 0.21 GRAM
transfer floor, NFT display — are §8.2 and §8.3 of the dress rehearsal. Tonkeeper
proves the *last mile*, not the protocol.

Your four checks, once it is wired:

| # | check |
|---|---|
| A1 | typing the name in the send field resolves to `ownerOf(nameHash)` |
| A2 | a real transfer to that name arrives |
| A3 | the NFT shows in collectibles with image, name and collection grouping |
| A4 | after transferring the NFT, the name resolves to the **new** owner and the old records are gone |

---

## When something disagrees

Three lines are enough for me to diagnose: the command you ran, its full output,
and what `npx tsx scripts/preflight-check.ts` says at that moment. Preflight is
always safe to re-run and usually tells you whether the thing you are about to
blame is actually broken.

Two things that look like bugs and are not:

- **Everything is asynchronous.** Reading a get-method immediately after a send
  returns stale state. Give it two blocks.
- **Real wallet seqno.** Two scripts running at once against the same mnemonic
  collide on seqno and one silently does nothing. Run them one at a time.
