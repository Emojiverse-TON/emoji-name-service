> # SUPERSEDED — read `docs/LOCALNET_DRESS_REHEARSAL.md` instead.
>
> This file is the **R9-era** procedure and is wrong in three ways that matter:
> it quotes R9 code hashes, it tells you to run `AddResolver` and expect
> `resolverCount=1`, and it tells you to expect `bits=48` from the collection's
> `dnsresolve`. Since R12 the shipping config has **zero** resolvers, records
> live in each name's own NFT item, the collection is the router, and the R12
> router consumes `56 + 8L` bits on that query, not 48. Following this file
> produces a deployment whose names do not resolve through a `.ton` parent.
>
> Kept for the MyLocalTon infrastructure notes in stages 4 and 5.

# Local testing — the step by step

**Four concerns, in the order they should be settled.** Each stage is 2–3
commands. Stop at the end of a stage and check the output before moving on.

You are on WSL, so everything below is bash. Run it from the repo root.

| stage | settles | needs |
|---|---|---|
| **1** | is the build the R9 build? | nothing |
| **2** | does the stack deploy and wire? | MyLocalTon running |
| **3** | does `.emoji` resolve on a real chain, both client models? | stage 2 |
| **4** | does **OpenMask** resolve it, and can you **type** it? | OpenMask fork |
| **5** | does your wallet send bounceable? (funds-loss question) | stage 2 |

---

## Stage 1 — confirm you have the R9 build

No node needed. Two commands.

```bash
npm run build
npx vitest run tests/R9ZoneWalk.spec.ts tests/R9NamespaceFloor.spec.ts
```

**What you should see**

```
ok  emoji_registrar_v4  hash=B584B121BCF8F275
ok  emoji_nft_collection  hash=DC7A1A5440C7EAFF
...
Tests  37 passed (37)
```

**If the hashes differ**, you are not on the R9 files — re-extract the zip. Every
later stage will produce misleading results on an older build.

Then, if you want the whole thing:

```bash
npm test
```

Expect **731 passed**. Takes about two minutes.

---

## Stage 2 — deploy and wire the stack

Start MyLocalTon. Confirm it answers:

```bash
curl -s http://127.0.0.1:8123/api/v2/getMasterchainInfo | head -c 200
```

You need a funded 24-word wallet. If you do not have one:

```bash
npx tsx -e "import {mnemonicNew} from '@ton/crypto'; mnemonicNew().then(m=>console.log(m.join(' ')))"
```

Save those words, then run the deploy — it prints the deployer address and tells
you if the balance is short, so run it once, fund the address it names from the
MyLocalTon faucet, and run it again:

```bash
export MNEMONIC="paste your 24 words here"
npx tsx scripts/deploy-localnet.ts
```

**What it does:** deploys the registrar, collection and resolver, sends the three
wiring messages, verifies every link with get methods, and writes
`deploy-localnet.json`.

**Safe to re-run.** Every step checks the chain first and skips what is done, so
if it dies halfway (node restart, laptop closed) just run it again.

**What you should see at the end**

```
  ── verifying ──
  ✓ registrar -> collection   EQ…
  ✓ registrar -> resolvers    count=1
  ✓ collection -> resolver    EQ…
  ✓ R9-1 zone-label walk      dnsresolve("\0emoji\0…") -> bits=48

  ── put these in OpenMask ──
  Settings -> Network -> Root DNS address:
     EQ…
```

**`bits=8` instead of `bits=48`** means the deployed collection is pre-R9-1. Go
back to stage 1.

> **The third wiring message is the one that gets forgotten.** `SetResolver` on
> the collection was missing from `LAUNCH_READINESS.md` step 1 for a whole round.
> Without it the collection forwards to the *admin* address and nothing resolves,
> with no error anywhere. The script sends it and verifies it.

---

## Stage 3 — register a name and prove both client models resolve

```bash
npx tsx scripts/localnet-name.ts 🚀🌙
```

Pick a **2-or-more emoji** name. Singles are auction-only (exit 427) and the
script will tell you so rather than wasting a transaction.

It takes about 90 seconds — most of that is waiting out `commitMinDelay`.

**What it does:** checks the name against the chain's own `checkName` before
spending anything, commits, waits, reveals with a signed attestation, sets the
wallet record, then walks the name back both ways.

**What you should see**

```
  ── pre-flight (R9-2 checkName) ──
  ✓ the chain accepts this name (units=2)
  ...
  MODEL A — MyTonWallet / tonapi / Tonkeeper (suffix stripped)
     hop 1  @EQ…  bits=8    next_resolver  EQ…
     hop 2  @EQ…  bits=72   smc_address    EQ…
     ✓ RESOLVED -> EQ…

  MODEL B — tonweb / OpenMask (whole name from the root)
     hop 1  @EQ…  bits=48   next_resolver  EQ…
     hop 2  @EQ…  bits=80   smc_address    EQ…
     ✓ RESOLVED -> EQ…

  model A (zone table)  PASS
  model B (root walk)   PASS
```

**This is R9-1 verified against a real chain rather than the sandbox.** Model B
failing while A passes is the exact bug R9-1 fixed.

While you are here, prove R9-2 on the live chain too — the chain should refuse
every one of these:

```bash
npx tsx -e "
import {TonClient} from '@ton/ton'; import {Address, beginCell} from '@ton/core';
const D=require('./deploy-localnet.json');
const c=new TonClient({endpoint:D.endpoint.replace(/\/\$/,'')+'/jsonRPC'});
for (const n of ['emoji','paypal','binance','wallet','аррӏе','1234567']) {
  try { await c.runMethod(Address.parse(D.registrar),'checkName',[
    {type:'cell',cell:beginCell().storeBuffer(Buffer.from(n,'utf8')).endCell()},
    {type:'int',value:BigInt([...n].length)}]);
    console.log(n.padEnd(10),'ACCEPTED  <-- BAD'); }
  catch(e){ const m=/exit_code[\":\s]*(-?\d+)/.exec(e.message); console.log(n.padEnd(10),'refused',m?m[1]:'?'); }
}"
```

Every line should read `refused 462` (or `463` for `1234567`). An `ACCEPTED`
means the deployed registrar predates R9-2.

---

## Stage 4 — OpenMask: does the wallet resolve it, and can you type it?

**This is the stage that matters most**, because it is the only one testing
something no test suite in the repo can reach.

Two changes to your OpenMask fork:

**4a · Root DNS address.** Settings → Network → Root DNS address. Paste the
**collection** address the deploy script printed. Use the `EQ…` form exactly as
printed — the bounce flag is encoded in that string.

**4b · The suffix gate.** `src/view/screen/home/wallet/send/api.ts`, line 62:

```ts
if (toAddress.endsWith(".ton") || toAddress.endsWith(".t.me"))
```

Add `.emoji`. Without this OpenMask never attempts resolution at all — it treats
the input as a raw address and fails before touching the chain.

Rebuild the extension, reload it.

**Then, three separate tests, in this order:**

| # | do this | what it proves |
|---|---|---|
| i | **paste** `🚀🌙.emoji` into the send field | the wallet resolves what the chain resolves |
| ii | type it from a **desktop** emoji picker | the bytes a picker produces are the bytes we registered |
| iii | type it from a **phone** keyboard | same, for the input path most users will actually use |

**(i) is the integration test. (ii) and (iii) are the open question.** Three input
paths can produce three different byte sequences for the same rendered name —
that is the VS-16 / typed-form fold, and it is welded shut by
`LockNormalizationPolicy()`, so it must be settled before launch.

If (ii) or (iii) fails, **capture the bytes** rather than describing what you saw:

```bash
npx tsx -e "import {normalizeEmojiName} from './wrappers/normalization';
const s=process.argv[1];
console.log('codepoints:', [...s].map(c=>'U+'+c.codePointAt(0).toString(16).toUpperCase()).join(' '));
console.log('utf8 bytes:', Buffer.from(s,'utf8').toString('hex'));
console.log(normalizeEmojiName(s));" '<paste exactly what you typed>'
```

Compare that against the same output for the name you registered. **The
difference is the finding.**

### If something fails

| symptom | cause | fix |
|---|---|---|
| wallet makes no RPC call at all | suffix gate | step 4b |
| resolution empty, but stage 3 passed | root address wrong | step 4a — must be the **collection** |
| hop 1 returns bits=8 | pre-R9-1 collection | stage 1, then redeploy |
| resolves to the wrong address | stale resolver pointer | `collection_resolver` get method |
| cannot type the name | **the finding** | capture bytes as above |

---

## Stage 5 — the bounceable probe (carried from round 8)

**This is a funds-loss-on-launch-day question** and it is cheap to answer now
that a stack is deployed.

Every guard in `Reveal` is an `assert … throw`. On TON that means:

- inbound **bounceable** + throw → the money comes back. Safe.
- inbound **non-bounceable** + throw → **the registrar keeps it.**

From OpenMask, send a `Commit` for a name, then **immediately** — before
`commitMinDelay` (60s) elapses — send the `Reveal` with a full registration
payment. That is guaranteed to hit `ERR_COMMIT_TOO_NEW`.

Watch the balance:

- **money comes back** → your wallet sends bounceable. Note the wallet and
  version. Then repeat with a second wallet, because this differs between
  clients.
- **money does not come back** → confirmed, and it is a launch blocker. The fix
  is ours, not the wallet's: catch the failure and refund explicitly rather than
  relying on the sender's flag.

R8-12 already did exactly that for the four realistic timing failures, so what
you are testing is whether the *remaining* throwing paths still carry the risk —
and whether publishing the `EQ` form everywhere is sufficient on its own.

---

## What to send back

Whatever happens, these three lines are the useful report:

1. Stage 3 — `model A` and `model B` PASS/FAIL.
2. Stage 4 — which of (i)/(ii)/(iii) worked, and the byte dump for any that did not.
3. Stage 5 — did the money come back, and from which wallet and version.
