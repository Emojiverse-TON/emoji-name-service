# Testing `.emoji` on OpenMask against your private network

**Short answer: yes, and it is the single most valuable test left.**

OpenMask is the only wallet you can point at a `.emoji` zone today without asking
anyone's permission, because two of its settings are user-editable and the third
thing you need is a one-line change to a fork you already maintain.

Before R9-1 this test would have failed and the failure would have been ours, not
OpenMask's — see `docs/ROUND9_FINDINGS.md`. It passes in the sandbox now. What
your local net adds is the part `@ton/sandbox` structurally cannot answer: what a
real wallet puts on the wire, and whether a human can type an emoji name into a
send field at all.

---

## Why OpenMask and not the others

| wallet | how it resolves | can you point it at `.emoji`? |
|---|---|---|
| **OpenMask** | tonweb `Dns.resolve()` from a **configurable root** | **yes** — Settings → Network |
| MyTonWallet | hardcoded zone table (`ALL_TON_DNS_ZONES`) | only by patching a build |
| Tonkeeper | server-side, via tonapi | no — needs tonapi to add the zone |

OpenMask is a **model B** client: it sends the whole internal name from whatever
address you configure as its root. That is exactly the path R9-1 fixed, so this
test also verifies R9-1 against a real client rather than a reimplementation.

---

## What you change

**1 · Root DNS address → your deployed COLLECTION.**
Settings → Network, the same field where you already set
`Ef93bDjcDHxxkyxJFqvbRNpuYmURD92-5ttxiSAbagySrsve`. Replace it with your
collection address.

Store it in `src/libs/entries/network.ts:9`, editable at
`src/view/screen/settings/Network.tsx:106-108`.

> **Publish the `EQ` (bounceable) form.** Carried from round 8 and still open:
> the bounce flag is encoded in the address string, and OpenMask was verified on
> your own localnet to strip it. Use `EQ…` everywhere.

**2 · The suffix gate — the one code change.**
`src/view/screen/home/wallet/send/api.ts:62`:

```ts
if (toAddress.endsWith(".ton") || toAddress.endsWith(".t.me"))
```

Add `.emoji`. Without this, OpenMask never attempts resolution — it treats the
input as a raw address and fails before touching the chain.

**3 · Nothing else.** No contract change, no zone registration, no proposal.

---

## The three things this test settles

### A · does the chain resolve it — verified independently first

```bash
npx tsx scripts/emoji-root-live.ts --resolve <name>.emoji
```

Run this against your local node **before** touching the wallet, so that if the
wallet fails you already know which side is at fault.

### B · does OpenMask resolve it

Deploy per `docs/LAUNCH_READINESS.md` step 1 — **including `SetResolver` on the
collection**, without which the collection forwards to a null address and every
name silently fails to resolve. Register a name, set its wallet record, then type
`<name>.emoji` into OpenMask's send field.

**Expected:** the address resolves and the send screen shows the target.

The walk OpenMask performs, and what each hop should return:

```
   "\0emoji\0<label>\0"  -> COLLECTION  bits=48   dns_next_resolver -> resolver
   "\0<label>\0"         -> RESOLVER    bits=160  dns_smc_address   -> the wallet
```

If hop 1 returns `bits=8` you are running a pre-R9-1 collection.

### C · **can a human type the name at all** — the real unknown

This is the one nothing in the repo can answer, and it is the last untested
assumption in the project.

Type the name from a phone keyboard's emoji panel, then from a desktop emoji
picker, then paste it. Three different input paths produce three different byte
sequences for the same rendered name — the VS-16 question. Compare what you typed
against the canonical form:

```bash
npx tsx -e "import {normalizeEmojiName} from './wrappers/normalization'; \
  console.log(normalizeEmojiName(process.argv[1]))" '<paste here>'
```

**Any difference between "the chain resolves it" and "the wallet lets me type it"
is the integration gap**, and it applies equally to `.emojiverse.ton` and
`.emoji`. It is also the open item most likely to be irreversible: the typed-form
fold is welded shut by `LockNormalizationPolicy()`.

---

## What a failure means, by symptom

| symptom | cause | where |
|---|---|---|
| wallet never makes an RPC call | suffix gate | `send/api.ts:62`, step 2 |
| resolution returns nothing, chain works | root address not the collection | Settings → Network |
| hop 1 returns `bits=8` | pre-R9-1 collection | rebuild, `DC7A1A5440C7EAFF` |
| hop 2 returns `bits=0` | name not registered, lapsed, or no wallet record | `dnsresolve` on the resolver directly |
| resolves to the wrong address | resolver pointer stale | `collection_resolver` get method |
| you cannot type the name | **the finding** — record exactly what bytes the wallet produced | |

---

## What this does *not* prove

OpenMask is one client and a fork of it at that. A pass here means the contracts
are correct for the tonweb-derived family; it says nothing about MyTonWallet's
zone-table path (covered in the sandbox by `tests/R9ZoneWalk.spec.ts` model A) or
about tonapi, which has to add the zone server-side before Tonkeeper sees
anything. `docs/TON_OUTREACH_BRIEF.md` is the path for those.

Also still open from round 8 and worth doing in the same session, since the wallet
is already wired: send a `Reveal` before `commitMinDelay` elapses and check
whether the payment comes back. Round 8 could not settle it, and it is a
funds-loss-on-launch-day question.
