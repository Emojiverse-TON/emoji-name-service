# R17 — the wide-angle round, cross-referenced against the real TON audit corpus

Twelve independent specialists on twelve angles, then **two adversarial refuters in clean
contexts whose brief was to kill the round's HIGH candidates**. The refuters did their job:
they downgraded five findings, refuted one headline outright, corrected two counts by an
order of magnitude, and proved one proposed fix would have broken 16 legitimate names.
That disagreement is reported in full rather than resolved silently.

**261 new tests / 12 spec folders, all green, all additive** under `audit/round17/`.
Nothing in `contracts/`, `wrappers/`, `tests/` or `scripts/` was modified — verified by
timestamp after every agent.

**Baseline re-verified on this build:** `npm run build` reproduces all four pinned hashes;
`npm run typecheck`, `npm run verify:scan` and `npm run check:table` exit 0.

| contract | hash | status |
|---|---|---|
| `emoji_registrar_v4.tolk` | `C4158D2EB4D807B4` | R16 fix batch 2 |
| `emoji_nft_collection.tolk` | `A275977FCAA5ADCE` | unchanged |
| `emoji_nft_item.tolk` | `328EAD3576E03664` | unchanged |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` | unchanged |

## What made this round different

R7–R13 imagined attacks. R14 changed the method (fuzzing, economics, differential
conformance). R16 ran five surfaces with three refuters. **R17 changed the yardstick:**
before any code was read, a researcher compiled a corpus of *real, published* TON audit
findings — Trail of Bits and Zellic on TON multisig v2, the 233-finding/29-project empirical
survey, CertiK's eight named Tact mistakes, the SlowMist and TonBit incident record, TON Hack
Challenge #1, and the actual source of `ton-blockchain/dns-contract` and
`TelegramMessenger/telemint`. That corpus is saved at
`audit/round17/TON_CORPUS_REFERENCE.md` and every angle was briefed against it.

The single most useful thing it produced is a piece of context this project did not have:

> `ton-blockchain/dns-contract`'s `check_domain_string()` allows **only** `a-z`, `0-9`, `-`,
> with the source comment *"we can do it because additional UTF-8 character's octets >= 128"*.
> **TON DNS deliberately bans every multi-byte UTF-8 sequence.** There is no audited
> reference implementation past that guardrail. This project is operating in the space the
> reference excluded on purpose.

Also worth stating plainly, because it changes how the "compare against audited codebases"
request should be read: **`dns-contract`, `telemint` and `token-contract` ship no public
audit report.** The only TON Foundation contract repo with audits committed in-tree is
`multisig-contract-v2`. The reference implementations are battle-tested, not audited.

---

## Verdict

**No CRITICAL. Three HIGH, all with a working fix, none attacker-reachable without an
operator error first.**

The shape of this round is different from R16's. R16 found value-destruction bugs in the
auction path. R17's severe findings are all **irreversibility** findings: states the system
can enter, cheaply and plausibly, that no shipped mechanism can leave. That is the class the
Trail of Bits multisig audit is mostly about (MSIG-1 permanent brick, MSIG-4 optimistic
commit, MSIG-5 no escape hatch), and it is the class this codebase has the least coverage of.

| # | finding | severity |
|---|---|---|
| R17-1 | A registered name can become **permanently NFT-less** — and `AdoptItem`, the documented repair, cannot repair it | **HIGH** |
| R17-2 | The only deploy script writes the **signer private seed** to an un-gitignored file and defaults it to the published test-fixture key; preflight H-7 tautologises | **HIGH** (operational) |
| R17-3 | A permissionless 0.25 GRAM `AdoptItem` **reverses a completed NFT sale** on any nonce-0 item | **MEDIUM-HIGH** |
| R17-4 | The metadata a marketplace renders is **not bound to the name** — two names, one card | MEDIUM |
| R17-5 | Hard capacity wall at **~32,627 names** where `Commit` fails silently with no refund message | MEDIUM |
| R17-6 | `escrowAndCount` walks every auction lot: the anti-bloat **sweeper market dies at 30 lots**, `WithdrawFees` at 853 | MEDIUM |
| R17-7 | A short body on a **known** opcode throws exit 9 *before* any handler code, defeating six rounds of refund-conversion work | MEDIUM |
| R17-8 | The collection admin can **irreversibly inflate any live item's term**; a marketplace buyer then loses the NFT | MEDIUM |
| R17-9 | `SetNftCollection` has no zero/workchain/self guard; a self-pointer is a 26-message loop and is unrecoverable after one sale | MEDIUM (operational) |
| R17-10 | The rent reserve is sized against one param-18 row; a full-record item **freezes at 3.70 years inside a 10-year term** | MEDIUM |
| R17-11 | Genesis `adminTimelock` is unbounded and permanently bricks admin rotation (TOB-MSIG-1 class) | MEDIUM |
| R17-12 | **16 of 24 genesis fields are looser than the setter that maintains them** | MEDIUM |
| R17-13 | R16-1's clamp bounds the loss by the *float deficit*, not `MIN_STORAGE` — and it deleted the alarm | MEDIUM |
| R17-14 | Resolution never canonicalises: **26.4% of the namespace cannot survive a conformant hostname pipeline** | MEDIUM |
| R17-15 | `normalization.ts` and `antispoof.ts` **cannot load** under `npm ci --omit=dev` (R16-9, now proven) | MEDIUM |
| R17-16 | `scripts/verify-send.ts` prints "✓ CONFIRMED" for a **fully bounced** send (SlowMist false-top-up class) | MEDIUM |
| R17-17 | The published attestation preimage is still missing the purpose byte (R16-11 confirmed) | MEDIUM |
| R17-18 | The attestation binds **no buyer**, so a harvested signature completes a front-run with no signer round-trip | LOW-MEDIUM |
| R17-19..34 | sixteen LOW findings (details below) | LOW |
| R17-35..42 | eight INFORMATIONAL | INFO |
| — | **all eleven R15 findings measured still open on this build** | — |

---

## R17-1 — a registered name can become permanently NFT-less, and the documented repair cannot repair it — HIGH

**Found independently by three specialists** (the bounce angle, the off-chain angle, and — as
a bonus finding while refuting something else — one of the refuters). Convergent discovery
from three unrelated starting points is the strongest signal this round produced.

**What.** Three facts compose:

1. Every registrar→collection message is `BounceMode.NoBounce` (`emoji_registrar_v4.tolk:1703-1718`,
   `:2661`, `:2766`, `:3259`). When `cfg.nftCollection` and `storage.minter` disagree, the
   collection throws `402 ERR_NOT_MINTER`, **keeps** the attached value, and the registrar
   returns exit 0 to the buyer.
2. `AdoptItem` and `PushTerm` — the only two repair ops — go through **the same door** and
   die at the same 402.
3. When an operator therefore reaches for the collection-admin `Mint`, or when a stranger
   simply deploys the item shell for 0.06 GRAM, the item's adopt branch
   (`emoji_nft_item.tolk:380-384`) asserts `storage.owner != null` **first** and answers
   `405 ERR_NOT_INIT` — forever.

**Measured.** Registrar exit 0, buyer charged, no NFT, no repair:

```
buyer       -> REGISTRAR   op=0x00000011 bounce=YES value=21.134 bodyBits=704
REGISTRAR   -> COLLECTION  op=0x1f04537a bounce=no  value=0.080
registrar exit: 0   collection exit: 402 (ERR_NOT_MINTER)
registry isRegistered = -1, totalNames = 1, syncNonce = 1
ITEM ACCOUNT STATE: uninit   (balance 0)
buyer spent 20.240062802 GRAM
MINT_VALUE fate: collection balance 5.198608199 -> 5.278086575 (it KEPT the 0.08 and threw)
AdoptItem: registrar exit 0, collection exit 402 -> item still uninit
PushTerm:  registrar exit 0, collection exit 402
```

And through the second door, with the pointers in perfect agreement:

```
item before adopt           : uninit
registrar tx                : {"exit":0,"aborted":false,"sent":1}
ITEM tx                     : {"exit":405,"aborted":true}
item after adopt            : active  balance 0.078448
registrar balance delta     : 0.219495
STRICT TEP-62 reader        : stack decode threw: Not a cell: null
registrar ownerOf           : EQB4Md…rsBa (the buyer)
2nd AdoptItem, item tx      : {"exit":405}
PushTerm, item tx exit      : 405
holder AskTransfer exit     : 405 (ERR_NOT_INIT)
```

**Why this is HIGH.** `wrappers/EmojiRegistrarV4.ts:591-595` documents `AdoptItem` as
handling exactly this — *"the registry on nonce N and the item on nonce M **(or with no item
at all)**"* — and `emoji_registrar_v4.tolk:2126-2131` repeats the claim. **The claim is
false.** The holder paid, the registry says they own the name, and they can never sell,
never set a record, and never be repaired. The registrar keeps the 0.219 GRAM.

Two further consequences fall out. The item account is now *active* with a null owner, so a
conformant TEP-62 reader (`readAddress()` on `owner_address`, which is what tongo/tonapi and
every copy-paste from the TEP does) **throws** — this is the literal GetGems `.ton`
mis-attribution shape, where an indexer must decide between skipping the item, erroring the
crawl, and attributing it to the collection. And the shell can be deployed **permissionlessly
for 0.06 GRAM at the derived address of any name**, registered or not.

**Fix.** In the item's `InitOrReassign` adopt branch, treat `owner == null` as a first-init
rather than 405 — the nonce guard is vacuous when there is nothing to seize. That single
change also removes R17-3's main entry point at the source, because it is the reason an
operator reaches for the collection-admin `Mint` at all. Separately, make `sendMint` and
`UpdateExpiryReqFwd` **bounceable** with `BounceMode.RichBounce` (they carry only gas, never
user funds, so this does not reintroduce the R8-12 confiscation class) — measured: with
`Only256BitsOfBody`, `op(32) + queryId(64)` leaves no room for a 256-bit `nameHash`, so 96
bits of it are lost and `newOwner`/`syncNonce` are truncated away entirely.

---

## R17-2 — the deploy script writes the signer private seed to an un-gitignored file, defaulted to the published test key — HIGH (operational)

**What.** `scripts/deploy-localnet.ts:70` exports `DEFAULT_SIGNER_SEED = '07'.repeat(32)`;
`:88` uses `process.env.SIGNER_SEED ?? DEFAULT_SIGNER_SEED`; `:242`/`:251` write `signerSeed`
into `deploy-localnet.json` unconditionally.

```
.gitignore is exactly: ["node_modules/","build/","*.log"]
  covers deploy-localnet.json? false
  default OUT: const OUT = process.env.OUT ?? 'deploy-localnet.json';

DEFAULT_SIGNER_SEED pubkey  ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c
tests/_fixture.ts pubkey    ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c
identical? true

Does any preflight check compare against the published default? false
scripts that actually DEPLOY from a plan: deploy-localnet.ts   (exactly one)
docs/LAUNCH_READINESS.md:151 names it, under heading "## Deployment sequence"
```

**Preflight H-7 is a tautology in exactly the way it looks.** In `deploy-localnet.ts` the plan
key is derived from `SIGNER_SEED ?? DEFAULT`; in `preflight-check.ts` it is read out of the
JSON that deploy just wrote from the same seed. H-7 can detect "the chain was deployed with a
different key than the summary claims"; it categorically cannot detect "the key is the
published one". **31/31 green with the published test key is a real outcome.**

**The honest sticking point**, from the refuter: the script is *named* localnet, headed
"Test networks only", and says "NEVER use the default on mainnet" — but its `TON_ENDPOINT` is
user-overridable, it is the **only deployer that exists in the repo**, and the launch
runbook's own "Deployment sequence" step 1 points at it. The refuter declined to downgrade on
"localnet-only" grounds and I agree.

**Priced honestly.** Singles are refused on chain regardless of signature; canonical form,
the 63 confusables, tier equality and byte binding are all re-checked in
`assertCanonicalName`. So this is **not** fund theft. What a leaked/default signer buys is
self-issued `Reveal` attestations for any canonical 2–7-emoji name — bypassing whatever the
signer enforces off chain (the WARN-tier look-alike list, any reserved multi-emoji list, rate
limits, referral attribution) while still paying the on-chain price. Throughput measured at
**5 tier-2 names in one 60-second window for 101.2 GRAM**, and 2,880 sequential commit rounds
fit inside the 48h rotation window. Recovery exists, so the blast radius is a
namespace-integrity window, not a drain.

**Fix.** Four one-liners: write only `signerPublicKey` to the summary; `die()` when
`SIGNER_SEED` is unset and the endpoint is not localhost; add a preflight `H-9` that FAILs on
`signerKey() == 0xea4a6c63…`; add `deploy-localnet.json` to `.gitignore`.

---

## R17-3 — a permissionless `AdoptItem` reverses a completed NFT sale — MEDIUM-HIGH

**Verdict after refutation: mechanism CONFIRMED, the finder's reachability claim REFUTED.**
Reported here as the refuter corrected it.

**What.** `emoji_nft_collection.tolk:553` stamps `syncNonce: 0` on any collection-admin
`Mint` (R13X-2's intended defence). The unnoticed other side: a nonce-0 item is still
**transferable** — `AskTransfer` has owner/sender/`isReserved`/grace/workchain/value/payload
checks and **no nonce check** — its transfer relay is **silently dropped** at
`emoji_registrar_v4.tolk:2714`, and `AdoptItem` then sees `itemNonce != recordNonce`,
concludes "not this issuance", and pushes the registry's stale owner down onto the item.

```
item nonce=0 (registry nonce 1)
item exit 0, item owner now EQC_ZrgVvR… (bob, the buyer)
relay reached the registrar: true, registrar exit 0 (silent drop at reg:2714)
REGISTRY owner after the sale: EQDKbv_N1J…  (still alice, the seller)
ResyncOwner (the documented heal): registrar exit 0, registry owner unchanged
AdoptItem: ITEM OWNER: bob -> EQDKbv_N1J… (alice)   nonce 1
attacker's total spend: 0.252149200 GRAM
AdoptItem replay: item exit 421 (ERR_ALREADY_IN_SYNC)
```

The seller of a nonce-0 item can take payment, then spend 0.25 GRAM — or have anyone spend
it — and get the NFT back. One-shot: after the adopt, nonce matches and a replay is 421.

**What the finder got wrong.** The claimed entry point was V7-18b's "`SetNftCollection`
allowed after the first sale". That clause is `nftCollection == null || totalNames == 0`
(`:2951`) — it permits the *first* wiring at any `totalNames`, not a re-point after a sale
(measured: exit 0 when null, **405** when set). The two specialists who disagreed were both
measuring correctly under different preconditions.

**The complete provenance is one source, exhaustively enumerated:**

```
route: normal Reveal                 item nonce=1
route: AdminImport nonce=0           item nonce=1   <- issueName clamps 0 -> 1
route: collection-ADMIN Mint         item nonce=0   <- THE ONLY SOURCE
route: admin Mint over a LIVE item   item exit 411, nonce still 1
route: never-minted item address     AskTransfer 405
```

Every route needs one collection-admin `Mint` with `isReserved: false`. **And the reason an
operator performs that Mint is R17-1** — the sanctioned repair fails on a never-minted item.

**Fix.** `assert(storage.syncNonce != 0) throw ERR_NOT_IN_SYNC;` in `AskTransfer`. Verified
against a patched build (`740A2D8D3E7C901D`): no over-fix on in-sync transfers, reserved
seeds, or orphan adoption. **One over-fix cost the refuter found and the finder did not:** an
admin-minted non-reserved item for a nameHash the registrar has no record of becomes
permanently non-transferable, because `AdoptItem` answers 407 and nothing can re-stamp the
nonce. Pair the fix with R17-1's, or force `isReserved: true` on the admin-Mint path.

---

## R17-4 — the metadata a marketplace renders is not bound to the name — MEDIUM

**Found independently by three specialists** (namehash, signer, off-chain).

**What.** The attestation binds `content.hash()`; **nothing binds `content` to `rawName`**.
`checkUriSuffix` (`emoji_registrar_v4.tolk:1334-1424`) is a byte filter only — printable
ASCII, one cell, no `# ? / \` — with no relation to the name being minted.

```
registered name     : 🐶🐱  nameHash 0xe55d64c40c16…
composed URI        : https://emojiverse.example/item/🚀🌙
marketplace card    : {"name":"🚀🌙","image":".../img/%F0%9F%9A%80%F0%9F%8C%99.png",
                       "attributes":[{"Tier":"Legendary"},{"Emoji Count":2}]}

🐶🐱  item EQCat6…ra8g  ->  https://emojiverse.example/item/🚀🌙
🦄🐸  item EQDFGN…qE1a  ->  https://emojiverse.example/item/🚀🌙
identical URIs: true
```

Compounding it, the `/item/[name]` route in `docs/VERCEL_NFT_PIPELINE.md` §3 derives `name`,
`image` and `Tier` **purely from the URL path** — `get_tier()` and `get_name_data()` are never
consulted. So the card is a pure function of a signer-chosen string, the individual content is
immutable at the item, and the entire anti-phishing layer (which operates on name strings)
cannot see it. This is the wallet-comment-display-spoofing class from the incident record,
one layer up.

**Fix.** The encoded suffix is already a deterministic function of `rawName`, and the loop at
`:4134-4139` already walks the bytes computing its length — compare byte-for-byte instead of
only measuring. Off chain, have the route read `get_nft_data`'s `index` and refuse to serve
when `index != sha256(canonical(name))`.

---

## R17-5 — a hard capacity wall at ~32,627 names where `Commit` fails silently — MEDIUM

**Downgraded from HIGH by refutation.** The finder claimed a paid `Reveal` keeps the buyer's
20 GRAM. It does not: **`Reveal` deletes the commitment and adds the name, so its net cell
delta is zero.** It is `Commit` that fails, for ≤0.1 GRAM. Reported as corrected.

```
registrar state cells, wired, 0 names: 281 ; marginal 2.000 cells/name
(65536 - 281) / 2 = 32,627  <- the wall

REVEAL at the ceiling: {"exit":0,"actionResult":0,"skipped":0,"sent":2}  isRegistered=-1
COMMIT 0.1 GRAM at the ceiling: {"exit":0,"aborted":true,"actionSuccess":false,
                                 "actionResult":50,"sent":0}
  bounce=true  -> committer NET LOSS 0.005010800
  bounce=false -> committer NET LOSS 0.102149200 of the 0.1 sent
```

What survives, restated honestly: a **permanent capacity wall** where new commitments fail
with `exit 0, aborted=true, actionCode 50, zero out-messages and no `RejectedRefund`** — so
the front end sees success. `st.names` has no delete anywhere in the contract, so the wall
never recedes; the only exit is `AdminImport` into a v5 registrar, which moves every item
address. `isAvailable()` still answers `true`. R11-1 is documented as a scaling decision;
this failure *mode* is documented nowhere.

The spam route is real but self-cleaning — sweeping is profitable (0.0114 GRAM per
commitment at 0 lots), so holding the wall costs ~1,644 GRAM/day against a paid cleaner.
Note that R17-6 turns the sweeper off.

**Fix.** A `NAMES_SOFT_CAP` a few hundred below 32,627, gating `Commit`/`Reveal`/`AdminMint`/
`AdminImport` with `refundAndStop(..., ERR_NAME_UNAVAILABLE)`. The c4 root has 400 spare bits
(623/1023 at deploy), so no layout change is needed.

*Caveat recorded:* mainnet's live config param 43 could not be independently verified — the
sandbox reads `max_acc_state_cells = 65536` and enforcement was proven by lowering it, but
egress policy blocked the toncenter lookup. 65,536 is TON's `1<<16` default and is what every
prior round used.

---

## R17-6 — `escrowAndCount` walks every auction lot, and it takes the anti-bloat defence with it — MEDIUM

**What.** `freeBalanceOf` (`:1636`) → `escrowAndCount` (`:1557`) is the one unbounded loop in
the system, at 1,168 gas/lot. Three consumers inherit it, and one of them is
`SweepCommitment` — whose entire purpose is to make commitment cleanup a market.

```
| lots | sweep exit | freed? | sweeper net    |
|   0  |     0      | true   | +0.012377687   |
|  20  |     0      | true   | +0.004191687   |
|  29  |     0      | true   | +0.000338487   |
|  30  |     0      | true   | -0.000086313   <- nobody sweeps
|  37  |   -14      | FALSE  | -0.022150268   <- stake lost, commitment not freed
| 400  |   -14      | FALSE  | -0.169522313   |

WithdrawFees:  850 -> exit 0 (995,784 gas) | 853 -> exit 0 | 854 -> exit -14 at the 1M limit
getters freeBalance()/totalEscrowedBids() cross 1M gas at ~857 / ~890 lots
```

R14-2's whole answer to commitment bloat — *"sweeping now PAYS, so cleanup is a market rather
than a chore"* — is switched off by an unrelated op at **30 live lots**. `WithdrawFees`'s
real ceiling is **853**, not R11-2's published ~887, and it is an uncatchable −14 that more
message value cannot cure: all fee revenue is frozen until lots drop back under 854. Per-lot
ops still work at 1,200 lots, so an operator can dig out one at a time.

Note the lot count is **monotone** — nothing removes a lot but settle or cancel, and a
won-but-unsettled lot never leaves on its own (see R17-24).

**Fix, one change closing all four:** keep `escrowedTotal: coins` and `liveLots: uint16` in
the c4 root (400 spare bits), maintained incrementally by `StartAuction`/`PlaceBid`/
`SettleAuction`/`CancelAuction`, and drop the walk. This is also the standing R11-2 fix.

---

## R17-7 — a short body on a known opcode defeats six rounds of refund-conversion work — MEDIUM

**Found independently by three specialists** (gas, Tolk, namehash). It is a *language-level*
defect, which is why logic review never caught it.

**Mechanism, established by disassembly.** When every field of a `lazy` match arm is read,
Tolk emits one **eager, contiguous load block at the point of the first field access** —
which, on every paid handler here, is inside the first guard's own condition. `refundAndStop`
is therefore unreachable for any body short of the *last* field. Verbatim Fift from
`emoji_registrar_v4.tolk:2333`:

```
x{00000011} SDBEGINSQ
IFJMP:<{
  16 s() POP
  s0 s15 XCHG
  // 2333: if (msg.emojiCount < 1)
  64 LDU  256 LDU  256 LDU  16 LDU  16 LDU  64 LDU  LDREF LDREF LDREF PLDREF
  s6 PUSH  1 LESSINT
  IFJMP:<{ ... refundAndStop ... }>
```

```
MALFORMED BODY, BOUNCE FLAG STRIPPED
  Reveal, op+queryId only       exit 9  sent 20.000000000  returned NOTHING
  Reveal, 703 of 704 bits       exit 9  registrar KEPT 29.999870462 of 30.000000000
  Commit / PlaceBid / SettleAuction / MakePermanent / SweepCommitment, bare 32-bit body
                                exit 9  all confiscated
  unknown op 0xdeadbeef         exit 0  refunded correctly
```

A ragged `rawName` (bits % 8 ≠ 0) is the same class through a different door:
`bitsHash()` is `SHA256U`, which throws cell-underflow, and `checkCanonicalName:985-987` has
no `%8` guard even though R10-3 added one to the *getter* at `:4084`. Measured: the getter
answers 457 correctly; the reveal with the same cell is exit 9 and the buyer loses 120.13 GRAM.

**Reachability is version skew, and it happened inside this repo one round ago.** R16-2
appended `syncNonce: uint32` to `UpdateExpiryReq`, and `AUDIT_R16` line 450 records that four
hand-built bodies had to gain the trailing field. A front end built against a pre-R16 struct
emits a body 32 bits short. **The project already recognised this class and fixed it in
exactly one place** — `emoji_nft_item.tolk:763`, R12-3-GAP, whose comment reads *"Tolk's
`lazy` union parsing does not assert the body was fully consumed."* **1 of 79 match arms has
that guard.**

**Fix.** Generalise it: `assert(in.body.remainingBitsCount() == <exact bits>) throw ERR_BAD_BODY;`
before the first field read, using `refundAndStop` on the paid paths. Plus one line before
`:987`: `if (s.remainingBitsCount() % 8 != 0) { return ERR_NAME_NOT_UTF8; }`.

---

## R17-8 — the collection admin can irreversibly inflate any live item's term — MEDIUM

**What.** `emoji_nft_collection.tolk:569` — `UpdateExpiryReq` is admin-reachable, **instant,
un-timelocked, and not covered by `LockHandover`** — and the item's write is extend-only
(`emoji_nft_item.tolk:510`, guard at `:527`). R9-5 gated only the `PERMANENT_EXPIRY` sentinel
on minter origin; the finite `now + MAX_TOTAL_TERM + GRACE` horizon is still admin-writable.

```
registry expiry 1831536120   item expiry 1831536120
UpdateExpiryReq(now+10y) from COLLECTION ADMIN: exit 0, 1831536120 -> 2115360120 (+9.00y)
PushTerm heal: registrar exit 0, item exit 414, item expiry UNCHANGED
past registry expiry+grace: registrar isAvailable=true, item still isWithinGrace=true
lapsed holder can still SELL the NFT: item exit 0
carol registers the lapsed name: reveal 0; the NFT bob just bought is reassigned to carol
```

So: the item resolves and trades for a name the registry has already released; a buyer pays
for it; the next honest registrant takes it via the authoritative re-mint. There is no heal —
`PushTerm` answers 414 because the write is extend-only.

**Fix.** Gate the admin arm to items with `owner == null` (its only legitimate use is
seeding), or stage it behind `HANDOVER_TIMELOCK` like the collection's other six writes.
**This is the highest fix-value-per-line item in the whole round** — it removes an
irreversible per-name write and costs nothing the system uses.

---

## R17-9 — `SetNftCollection` has no zero, workchain or self guard — MEDIUM (operational)

```
SetNftCollection(self (the registrar))  exit 0
SetNftCollection(masterchain (wc -1))   exit 0
SetNftCollection(wc 5 (unroutable))     exit 0
SetNftCollection(zero hash, wc 0)       exit 0
SetNftCollection(addr_none)             exit 9   <- serialization, not a check
```

Three distinct harms, all measured:

- **self** — a registration produces 29 transactions, of which 26 are a registrar→registrar
  `MintFwd`→`RejectedRefund` loop; the registrar retains 20.128 GRAM of the buyer's 20.24;
  no item; `totalNames = 1`; the repair `SetNftCollection(real)` then answers **405** because
  V7-18b's gate has closed behind the mistake. `AdoptItem` (28 tx) and `PushTerm` (18 tx)
  both re-enter the loop. `st.totalNames` is only ever `+= 1`, so the gate can never reopen.
- **wc 5/127** — every `Reveal` is `aborted=true, actionCode 36`, **no bounce**, the buyer's
  full 23.19 GRAM absorbed, `registered=false` so `totalNames` never moves and *every*
  subsequent buyer loses the same way until an operator notices.
- **masterchain** — the mint succeeds and costs +0.0188 GRAM/mint, with items deployed where
  storage is **1000×** basechain and `ITEM_MIN_STORAGE = 0.05` is meaningless.

**Likelihood, honestly:** low. `deploy-localnet.ts:180-192` derives the address and dies if
the registrar points elsewhere; preflight C-1 is FAIL severity and runs in the same
invocation. Three guards must be bypassed and there is no attacker in the loop. It stays on
the list because the outcome is unrecoverable and the guard is one line:
`assert(collection != contract.getAddress() && hash != 0 && wc == BASECHAIN)`.

---

## R17-10 — rent reserves are sized against one param-18 row, and a full-record item freezes inside its own term — MEDIUM

Param 18 still ships **both** rows in the config dictionary and has moved once already:
`utime 0 → bit 1 / cell 500` and `utime 1777500000 → bit 0 / cell 135`. A revert is a **5.85×**
increase, not the ~2× the reserve comment claims to absorb.

| contract / scale | rent/yr (bit 1/cell 500) | rent/yr (bit 0/cell 135) | FROZEN (worse row) |
|---|---|---|---|
| registrar n=0 | 0.132483 | 0.018254 | **413 d** |
| registrar n=1,000 | 0.904868 | 0.148114 | **706 d** |
| registrar n=32,000 | 24.778758 | 4.175768 | **756 d** |
| item, 0 records | 0.013441 | 0.002079 | 4,073 d (11.2 y) |
| **item, 8 distinct MAX records** | **0.040570** | 0.005132 | **1,351 d (3.70 y)** |

`RENT_RESERVE_PER_NAME = 1,600,000` buys **2.08 years** on the worse row against a
`MAX_TOTAL_TERM` of 10 years. `scripts/rent-model.ts` concludes a swept item survives a
10-year term on both rows — it only ever modelled a **0-record** item.

The item path needs no exotic step: a transfer sweeps the item to exactly 0.05
(`reserveGramsOnBalance … AT_MOST` + `CARRY_ALL_BALANCE`), and **`SetRecord` accepts a maximum
record at 0.004 GRAM with no value assert**, so the buyer refills the state without refilling
the rent. Frozen means `get_nft_data` throws and `dnsresolve` stops while the registrar still
shows the name live — a divergence with no repair op.

**Fix.** `MIN_STORAGE ≥ 0.15`, `RENT_RESERVE_PER_NAME ≥ 0.008` (10 × 0.00077), and either a
per-category rent deposit on `SetRecord` or scale `ITEM_MIN_STORAGE` with `recordCount` in the
reserve call at `emoji_nft_item.tolk:723`. All pure reserve-side numbers — no layout change,
no user-visible price change.

*Standing caveat:* `@ton/sandbox` never charges storage fees. Every figure above is real
measured account state × a price table read from the config dictionary, not observed decay.

---

## R17-11 — genesis `adminTimelock` is unbounded and permanently bricks admin rotation — MEDIUM

The TOB-MSIG-1 shape exactly: a governance parameter with a bound on the setter and none on
the constructor. `wrappers/EmojiRegistrarV4.ts:255` writes `adminTimelock` as a raw `uint32`;
`SetAdminTimelock` bounds it to `[0, 2592000]` (`:3148`).

```
genesis adminTimelock: 4000000000  (SetAdminTimelock CEIL = 2592000)
  SetAdminTimelock(48h) repair: exit 5, changed=false   <- uint32 overflow in pendingTimelockAt
genesis adminTimelock: 2000000000
  SetAdminTimelock(48h): exit 0, the decrease lands in 63.4 years
  accept ten years later: exit 420
```

At 4e9 the only repair op dies with an uncatalogued arithmetic **exit 5**. Either way the
contract can never change admin.

---

## R17-12 — 16 of 24 genesis fields are looser than the setter that maintains them — MEDIUM

R17-11 is one instance; this is the sweep. Every one measured deploying successfully:

- `prices` unbounded — `priceRegister(2,1)` = **1 nanoton** with a genesis `p2` of 1;
  `LockPrices` then freezes it (447 forever).
- `referralBps 9999` (setter ceiling 2000) and two 2500-bps partners (combined ceiling 3000):
  one 20 GRAM sale pays out **16.6 GRAM = 83%**, against the contract's own documented 63%
  worst case. Only the KOL rate is clamped at read time; the partner cut is not.
- `commitMinDelay=86400 > commitMaxAge=3600` — registration impossible from block one.
- `admin = 0:000…0` — permanently admin-less; every admin op 401.
- Collection `admin`/`minter`/`royalty.destination` = zero, and `minter` = masterchain, all
  deploy **active**, while `ChangeAdmin`/`SetMinter`/`SetResolver` all throw 410 on zero.
- 254 deploy-time partners → `actionCode 33` (TVM's 255-action limit), buyer's payment
  absorbed. `MAX_PARTNERS`/`MAX_RESOLVERS` are setter-side only.

`assertDeployableCollection` already states the right premise — the constructor must not
accept what the setter refuses — and applies it to `commonContent` and the royalty *ratio*
only. Extend it to `registrarV2StorageCell`, `configCell`, `pricesCell`,
`resolverStorageCell`, and add preflight assertions.

---

## R17-13 — R16-1's clamp bounds the loss by the float deficit, not `MIN_STORAGE`, and it deleted the alarm — MEDIUM

The in-code claim at `emoji_registrar_v4.tolk:3621-3622` and `AUDIT_R16_BROAD_SUITE.md:142`
both say "a total loss becomes a ≤0.05 GRAM shortfall". **Both are false.** `spareS =
getOriginalBalance() − MIN_STORAGE` compares **one lot's bid against the whole contract's
balance**, so the shortfall is the float deficit, unbounded above.

```
[balance] registrar=100.0  exit=0 skipped=0 | winner owed 150.0 got 100.0 SHORT 50.0
[balance] registrar= 10.0  exit=0 skipped=0 | winner owed 150.0 got  10.0 SHORT 140.0
```

**Worse than the wrong number:** pre-fix the loss carried `skippedActions=1`; post-fix
`skipped=0, actionPhase.success=true, totalActions=1`. A short-changed winner is now
byte-identical in the transaction record to a fully-paid one, and any alarm on skipped
actions no longer fires.

In-band realised loss today is sub-GRAM (0.0046 GRAM/cycle drain against a 0.5 GRAM/lot
reserve), and the refuter confirmed the abort branch is unreachable after
`LockNormalizationPolicy`, which *is* in the runbook. So this is a **correctness and
observability** finding, not a live drain. It stays MEDIUM because the invariant the contract
claims is false and the signal that would have caught it was removed by the fix.

**Fix, measured on a patched build (`22A10CE66F1145F6`):** refuse to under-pay rather than
silently pay part —
`assert(spareS >= (auc.highBid as int)) throw ERR_ABORT_REFUND_SHORT;`. A compute-phase throw
rolls back `st.auctions.delete()`, the lot and escrow survive, the settler's message bounces,
and anyone can top up and re-settle. Over-fix control: a healthy settle still issues.

*Related, and now decisively refuted:* the claim that `balance >= totalEscrowedBids` breaks
at cycle 129 with a realised 94M-nanoton short-pay. The refuter measured the crossing at
**cycle 141**, at a **138,865 GRAM bid** requiring ~700,000 GRAM of working capital across two
wallets to buy a **0.001 GRAM** deficit, with **0 short outbid refunds** and no short-pay on
the happy path (the hammer *buys* the name; there is nothing to refund). Downgraded to INFO:
the test-suite assertion is not literally true; no money is at risk.

---

## R17-14 — resolution never canonicalises, and 26.4% of the namespace cannot survive a conformant hostname pipeline — MEDIUM

`emoji_nft_collection.tolk:1225` hashes the query bytes verbatim.
`wrappers/tonDnsClient.ts:41-44` justifies this: *"A client resolving it just sends the UTF-8
bytes the user typed… There is no client-side ruleset to keep in sync, ever."* **The analogy
to `.ton` is false**: `a-z 0-9 -` admits exactly one byte spelling per rendered name, so a
miss really is a typo. Here the user typed the right name and a standards-conformant
intermediary rewrote the bytes.

Measured with `node:url` (ICU UTS-46 — what browsers, curl and every hostname library use),
over all 1,855 names:

```
{ total: 1855, keep: 1365, vsOnly: 202, folded: 21, rejZwj: 248, rejOther: 19 }
vsOnly  00A9 FE0F -> 00A9 · 2194 FE0F -> 2194
folded  203C FE0F -> "!!" · 2122 FE0F -> "tm" · 2139 FE0F -> "i" · 3297 FE0F -> "祝"
rejZwj  1F344 200D 1F7EB · 1F3C3 200D 2640 FE0F   (domainToASCII returns "")
```

End to end, honest signer, no attacker:

```
canonical [260E FE0F 1F680] -> bits=88 EQDXkWqcFFH0…  LIVE
typed     [260E 1F680]      -> bits=64 EQB6X6RynTMM…  alive=false
```

The router reports **RESOLVED** and hands the client an address with no code; only the second
hop fails. And `checkName(typed, 2) = 0` — the unqualified spelling is itself registrable as a
*second* name.

**Fix.** `tonDnsClient.toInternalName` and `emojiZone.matchEmojiZone` should fold VS-16
(strip, re-insert per V7-25) before building the internal name, and the descriptor should
publish "clients MUST fold" instead of "no client-side ruleset, ever". The 248 ZWJ + 21
folding names are unreachable from any URL context — that belongs in the launch namespace
decision, not a client note.

---

## The remaining MEDIUMs, compressed

**R17-15 — `normalization.ts` and `antispoof.ts` cannot load in production.** R16-9, now
proven rather than argued. Fresh `/tmp` clone, `npm ci --omit=dev` (exit 0, 66 packages):

```
FAIL  ./wrappers/normalization.ts   Cannot find package 'unicode-emoji-json'
FAIL  ./wrappers/antispoof.ts       Cannot find package 'unicode-emoji-json'
OK    ./integration/emojiZone.ts    OK  ./wrappers/tonDnsClient.ts
```
This is the module `FRONTEND_TOUCHPOINTS` §11 tells the signer service *and* the mini-app to
import. Move the dependency, or drop the import — it feeds only the fingerprint and metrics
denominators, both of which the frozen `emoji-table.json` already covers.

**R17-16 — `scripts/verify-send.ts` prints "✓ CONFIRMED" for a fully bounced send.** The
SlowMist false-top-up class, mirrored to the outbound side; the predicate is
`sender.outMessages` only.
```
verify-send.ts predicate     : hit = true  value 5.000000  -> would print "CONFIRMED"
destination account state    : none/uninit
value BOUNCED back to sender : 4.999933
```
This is the artifact `LAUNCH_READINESS.md` cites as the "funds reach the address behind the
name" proof, and a `wallet` record pointing at an un-activated address is the everyday case.
Assert on the destination's **balance delta**. (Same shape, lower impact:
`revenue-escrow-audit.ts`'s `paidOutTo()` has no pagination past 40 transactions.)

**R17-17 — the published attestation preimage is still missing the purpose byte.** R16-11
confirmed on this build; the wrapper and all 14 signing scripts are byte-correct, but
`docs/FRONTEND_TOUCHPOINTS.md:312-320` publishes a 563-bit domain cell without `purpose:8` and
a six-argument call that silently defaults to `reveal`. A signer built from the published page
measures **402 on all four doors**. `MIGRATION_RUNBOOK.md` phase C — where `AdminImport`
attestations are generated in bulk — says nothing. Fails closed: a 100%-broken signer, not an
exploit. (R16's absolute claim that *no* document contains `ATT_PURPOSE` is now stale —
`LOCALNET_RUN_R16.md:238` does — but §11 is the only doc that publishes a preimage.)

**R17-18 — the attestation binds no buyer.** The preimage covers
`nameHash | emojiCount | contentHash | sigValidUntil | {DOMAIN, registrar, policyHash, purpose}`
— no committer, no payer, no recipient. This is the corpus rule *"signed data must include the
recipient"*. Measured: a bot lifted `sigValidUntil` + `signature` verbatim out of a victim's
**failed** reveal (which does not consume the commitment) and completed the registration under
its own commitment — **exit 0, signer never contacted**. R14B1-16 bounded the window to 3600s;
it did not bind the signature. Consequence: the signer cannot rate-limit or deny-list a
front-runner who never asks for a signature. Fix: `.storeUint(committerHash, 256)` in the
payload cell.

---

## The LOW findings

**R17-19 `AdoptItem` cannot repair a never-minted item** (item 405 `ERR_NOT_INIT`) — listed
separately from R17-1 because it is the specific line to change, `emoji_nft_item.tolk:380-384`.

**R17-20 `SetFeeDestination` validates nothing.** The last unguarded member of the
basechain-payout family (F-11 referrer ✓, R7-17 partner ✓, R16-3 resolver ✓, R16V-1 bidder ✓,
R9-5 item newOwner ✓). Zero address accepted → the treasury goes to an unspendable account,
NoBounce + IGNORE_ERRORS. A sibling contract accepted → 35.16 GRAM stranded in the collection,
which has no op to send its own balance out. Workchain 5 accepted → `exit 0, skipped=1, paid
0`, so a scripted withdrawal "succeeds" forever. `addr_none` is already refused (exit 9).

**R17-21 `AddResolver`/`SetPartner`/`SetReferrerRate`/`InitiateAdminTransfer` accept a zero
hash** where the workchain of the same argument *is* checked. `SetPartner(0:0…0, 30%)`: the
buyer is charged the cut, the payout lands on an unspendable account, `actionOk true skipped
0`.

**R17-22 `resolver.registrar` is rotatable by a different admin, instantly, and the registrar
never learns** (Zellic 3.1). The registrar's fan-out is `IGNORE_ERRORS | NoBounce`, so its
transaction reports success while the resolver answers with the **seller** — the GetGems
mis-attribution shape. `RemoveResolver` is equally silent: the de-registered resolver stays
live and no op can evict it. Latent only because `deployPlan.ts` ships `resolvers: []`.

**R17-23 R16-4's stated fix has not landed.** The reserve is still `RESERVE_MODE_AT_MOST` and
still queued **third**, after two `PAY_FEES_SEPARATELY` sends. Sharper band than R16
published: TEP-62 `excesses` silently skipped from **145** payload cells, rent floor breached
from **146**, loud revert from 260. Fix measured on a patched build (`3D3E8E216A0EAB28`):
move the reserve first and make it `RESERVE_MODE_EXACT_AMOUNT` — the silent-starvation band
becomes a loud revert and the invariant holds at every size.

**R17-24 a won-and-unsettled lot leaks term.** `emoji_registrar_v4.tolk:3645` computes
`expiry = nowTime + numYears * YEAR`, so the clock starts at **settle**, not at the hammer:
settled two years late, `expiry − hammer = 7 years` for a 5-year purchase. The finder's
headline — a free perpetual squat — was **refuted**: settle is permissionless and pays the
*operator* +150.47 GRAM for 0.062 GRAM, so nobody can hold a lot open against a project that
wants the revenue; and the escrow is **not** recoverable (`CancelAuction` 431, every other op
407/427/430), so it is a sunk purchase price, not a refundable deposit. The proposed fix
(`expiry = auc.endsAt + numYears*YEAR`) is **wrong** — measured, it issues an already-lapsed
name that anyone can immediately re-register. Use a `max()` floor or a settle deadline. The
zero-code mitigation is a settle bot.

**R17-25 `SetCommitTiming` bounds each field but not the derived window.** `(3599, 3600)` and
`(3600, 3601)` are legal and give every commitment a two-second reveal window (both ends
inclusive — the finder said one second). Instant, un-timelocked, un-lockable. The refuter is
right that this is the *mildest* and the only fully reversible member of a six-lever instant
admin set, so it belongs in the admin-power table rather than as a standalone finding.
**R16-6 is separately confirmed unfixed**: lowering `maxAge` retroactively expires live
commitments and pays a stranger 0.0347 GRAM out of the victim's own deposit.

**R17-26 `LockImports` has no precondition.** Exit 0 on a completely empty registry; every
later `AdminImport` → 452; idempotent and unclearable. `AdminImport` is the documented escape
from an NFT-layer divergence and from R17-9. `LockNormalizationPolicy` got exactly this guard
in R14B1-11 (466 on hash 0); `LockImports` and `LockPrices` did not.

**R17-27 `SetNormalizationPolicy` can un-publish the ruleset back to the `0` sentinel.**
R14B1-11 refuses to *lock* the sentinel; nothing refuses to *write* it. Every attestation then
binds `policyHash = 0`, which binds nothing.

**R17-28 `SetRoyalty`'s destination is unvalidated for zero and workchain**, while the three
sibling setters on the same contract all throw 410 on zero. `royalty_params` is what every
marketplace reads to split a secondary sale.

**R17-29 the VS-16 homograph family.** `emoji_registrar_v4.tolk:1196` makes U+FE0F a pure
continuer with no obligation and no cap, while **R14B1-6 closed the structurally identical
stacked-continuer case for U+20E3** (463) and left this one open:
```
| 30 20e3 20e3   | 0️⃣ with a SECOND keycap stacked | 463 |
| 2764 fe0f fe0f | ❤️ with a SECOND VS-16 stacked   |  0  |
| fe0f 2764      | VS-16 OPENING the name          |  0  |
```
Corrected by refutation on three counts: the family size is **7,770**, not 66,045 (❤️🚀 has 3
insertion slots, not 4); `NORMALIZATION_SPEC.md`'s "STRIPPED" is stale (V7-25 canonicalises
*to* the VS-16-bearing form, and 557 of 2,055 frozen forms contain FE0F, so a blanket ban is
unavailable); and **the proposed fix is wrong** — clause (c), "no second FE0F in one unit",
breaks **16 of 2,055** legitimate names (`👁️‍🗨️ 🏋️‍♀️ 🕵️‍♂️ 🏳️‍⚧️ …`), which would put names in
the frozen policy-hashed table that no issuance path can mint. Clauses (a) and (b) are safe
and free but shrink ❤️🚀 from 7,770 to 4, not 1. A complete rule needs the Emoji_Presentation
table on chain: measured at **212 must-take / 1,171 must-not / 0 ambiguous, 117 contiguous
ranges**. What survives is real but narrower than claimed — the contract's comments assert a
byte-level homograph floor that holds *against a compromised signer*, and it does not.

**R17-30 the collection's admin `Mint` has no name policy and bypasses `checkUriSuffix`.**
Skin-tone (registrar 440), blocked confusable (450), ASCII `paypal` (462) and Cyrillic `аррӏе`
(462) all mint, resolve end to end through the shipped wiring, and can serve a `wallet`
record. Downgraded to LOW by the refuter on the decisive point: `deployPlan.ts` uses **one**
`admin` for registrar, collection, resolver and `feeDestination`, and `LAUNCH_READINESS.md`
step 7 hands all three to the same multisig — so there is no separate principal, and the same
key holds strictly larger levers. The residual worth fixing is that **the two admin issuance
doors disagree about the namespace floor, and the one that does not enforce it is the one no
runbook step uses.** The URI half is independent and sharper: NUL-tagged, dot-segment escape
(`.../item/../../evil`), raw-`#` truncation and ref-carrying payloads all mint through this
door, falsifying the claim at `:1380` that "a front end cannot reintroduce it later".

**R17-31 `matchEmojiZone` false-rejects case variants and fully-qualified names.** R16-8
confirmed unfixed: `.EMOJI`, `.Emoji`, `.emoji.` and `.EMOJIVERSE.TON` all return null; the
local is named `lower` but is `typed.trim()` with no `toLowerCase()` anywhere. The file's own
contract: *"a false reject is a name that silently will not resolve."*

**R17-32 the anti-phishing gate is off by default.** `sendTimeWarning('🔵🚀', {})` with 🔴🚀
registered returns **null (proceed quietly)** — the block only appears when the optional
`registeredNames` is supplied, while `ANTI_PHISHING.md` §7 presents the block as a property of
the function. `assessSpoofRisk` returns `band:'clean', score:0` for every input the normalizer
rejects, including skin tones and non-names, so a UI rendering the band shows "clean" for a
name that cannot exist. And `wrappers/antispoof.ts` is imported by **exactly one file in the
repo** (its own test) — nothing in the integration package wallets are asked to adopt has any
anti-phishing surface at all.

**R17-33 list-then-delist on an escrow marketplace destroys the seller's records.**
Wipe-on-transfer is correct and stricter than TON DNS — but it is documented only in the
project's own mini-app touchpoints. `emojiZone.ts`, `PR_KIT.md`, `integration/README.md` and
`tonDnsClient.ts` say nothing, so a seller who lists and cancels finds the name resolving
nowhere. One field on `ZoneDescriptor` fixes the disclosure.

**R17-34 the collection and item still confiscate on unknown-op from a bounce-stripping
wallet.** R13X-6 converted only the registrar. The item is the contract a *holder's own
wallet* talks to, which is exactly the population R8-12 was written for.

---

## INFORMATIONAL

- **R17-35 Zero uses of `+16` (`BOUNCE_ON_ACTION_FAIL`) in all seven contracts.** Measured
  side by side: a compute throw bounces (sender net −0.0037); an action-phase failure gives
  `exit 0, aborted=true, no bounce`, and the caller's value is absorbed **regardless of their
  bounce flag**. All 46 `refundAndStop` call sites carry a comment asserting the opposite.
  Adding `+16` to `sendMint` and the two expiry pushes is free on the happy path and a no-op
  on the `+2` sites.
- **R17-36 `refundAndStop` self-amplification.** Five outbound-only opcodes (`RejectedRefund`,
  `OutbidNotification`, `SweepBounty`, `MintFwd`, `SyncNameOwnerFwd`) have no ingress arm, so
  the `else` arm answers a message the contract itself emitted: 4/16/64/**317** transactions
  for 0.01/0.05/0.2/1 GRAM. Downgraded from MEDIUM to INFO by refutation — it is **not**
  externally triggerable (amplification needs the registrar in the sender slot, reachable only
  via R17-9), it is value-bounded and self-terminating, and a real event is ~25 transactions
  burning the 0.08 GRAM `MINT_VALUE`.
- **R17-37 `WithdrawFees.to` is declared but never loaded.** The Fift shows `64 LDU / NIP /
  LDGRAMS / DROP` — so the field is structurally optional (a 140-bit body works, and so does
  1023 bits of garbage) on the one op that moves money, while the wrapper makes it a
  **required** argument. An operator writing "withdraw to the multisig" gets it wherever
  `feeDestination` points.
- **R17-38 `build.mjs` discards `res.stderr`** — 4 of 7 contracts emit a `tolk 1.4` vs
  compiler `1.4.2` pragma warning nobody sees (measured hash-neutral, so cosmetic today). And
  the CI step named **"Code hashes match the published table" checks no code hash** —
  `verify:scan` validates the emoji confusable scan and never opens `build/`; the only hash pin
  loads `build/*.boc.b64`, an **artifact**, not a fresh compile.
- **R17-39 19 error numbers mean different things in different contracts** (401 is "not admin"
  three times and "not owner" once) with no published map; the wrapper's `Err` map ships three
  ambiguous codes. Per-contract namespaces are normal on TON; the hazard is any integrator or
  explorer building one global table.
- **R17-40 the mid-auction state is invisible to every TEP-62 reader.** Unlike `.ton` (which
  reports `zero_address` during auction) there is no item at all, and the lot lives only in
  registrar storage — no marketplace or explorer can surface a live singles auction. Related:
  `RESERVED` and `LAPSED` items present a normal owner while the transfer a marketplace will
  attempt fails 403/410.
- **R17-41 `antiSpoofMetrics().homographMultiplicity` is a hardcoded constant.** The headline
  security property in `ANTI_PHISHING.md` §8 is reported by a literal, not a measurement, in
  the very function the doc offers for CI. Same shape as V7-21.
- **R17-42 `EMOJI_ZONE.PLACEHOLDER` is not a parseable address**, so an integrator who merges
  `emojiZone.ts` before deploy gets a crash rather than a clean "not deployed yet".

---

## R15's eleven — all still open, measured on `C4158D2EB4D807B4`

R16 said so; this round verified it by driving each one rather than reading a changelog.

| # | finding | measured on this build |
|---|---|---|
| R15-1 | `AdminImport.syncNonce` unbounded | `syncNonce=0xFFFFFFFF` exit 0; after lapse, `Reveal` **exit 5 aborted**, buyer −0.064 GRAM. **The only reachable integer overflow in the codebase.** |
| R15-2 | genesis `referralBps` unvalidated | `referralBps()=10000` deploys; `SetReferralBps(10000)` correctly refuses 423. Referrer received **100% of the fee**. |
| R15-3 | published register budget too low | doc 0.11 GRAM vs contract floor **0.118 @0B, 0.134 @8B, 0.174 @28B, 0.340 @111B** — covered=false at every size |
| R15-6 | `contractInfo()[5]` diverges from `adminTimelock()` | after a matured decrease: ci[5]=172800, actual=3600, **permanently** |
| R15-8 | `SetFirstYearPrice` can invert vs renewal | tier-2 first year → 5 GRAM against an immutable 10 GRAM renewal; invert(1y)=true |
| R15-9 | uint32 expiry ceiling throws exit 5 | at `now=4137287296`, a paid 5-year renewal is **exit 5 aborted**, holder loses gas on a 50 GRAM payment |
| R15-10 | royalty ceiling truncates | `17106/57001 = 30.0099998%` accepted; `17107/57001` refused 405 |
| R15-11 | `version()` | registrar 4, collection 2, resolver 3 |
| R15-4/5/7 | (see `AUDIT_R15_ADVERSARIAL.md`) | not re-driven this round — see gaps |

---

## Cross-reference: the TON audit corpus vs this codebase

The point of the corpus was to check the **negative space** — classes this project has never
been tested against — not only to find new bugs. Coverage matrix:

| corpus class | source | status here |
|---|---|---|
| Optimistic commit before async confirmation | TOB-MSIG-4 | **PRESENT** — R17-1, and `SettleAuction` books the hammer into `totalRevenue` before the issuance lands |
| No escape hatch for dead state | TOB-MSIG-5 | **PRESENT** — R17-1, R17-9, R17-11, R17-26 |
| Governance parameter with no lower/upper bound | TOB-MSIG-1 | **PRESENT** — R17-11, R17-12, R17-25 |
| Confused deputy via self/sibling-addressed messages | TOB-MSIG-6/7 | **ABSENT as an authority bug** — every field on every wire is read from the emitting contract's own storage; 6 permissionless ops driven, no privileged effect. **PRESENT as self-addressing** — 14/14 self-referential setter writes accepted (R17-9, R17-20) |
| Stale authorization copy in a child | Zellic 3.1 | **PRESENT** — R17-22 (`resolver.registrar`), and the `minter`/`nftCollection` pair (R17-1) |
| Branch asymmetry deploy vs steady-state | Zellic 3.2 | **PRESENT** — `Mint` carries StateInit, `UpdateExpiryReq` does not (R17-19 family) |
| Missing bounced handlers | CertiK 5, Zellic | **PARTIAL** — bounce-first is *compiler-enforced* in Tolk; but only 2 of 24 sends are bounceable, and the registrar's handler is provably dead code |
| Unreliable delivery assumptions | CertiK 8 | **PRESENT** — R17-35 (no `+16` anywhere), R17-1 |
| Insufficient gas → partial execution | CertiK 7 | **PRESENT** — R17-6 (−14 at 854 lots), R17-5 (action code 50) |
| Signed data must include the recipient | docs.ton.org | **PRESENT** — R17-18 |
| Signature replay across chains | corpus §4.13 | **PRESENT** — no `global_id`; identical genesis yields an identical address, so the *signer key* is the only separator, and R17-2 destroys that by default |
| Carry-value violation | SlowMist | **ABSENT** — no contract reads a remote balance and acts |
| Missing `impure` / compiler-elided check | Hack Challenge #1, EVAA | **UNREPRESENTABLE in Tolk** — `@pure` + `throw` is a compile error; verified by disassembly that every source error code appears in the Fift |
| `.` vs `~` dict mutation dropped | Hack Challenge #2 | **UNREPRESENTABLE in Tolk** — `mutate self` on a `val` receiver is a compile error; 23 discarded-result sites all sound |
| Bounce arriving with a colliding op | Hack Challenge #6 | **ABSENT** — 48 collision cases (12 opcodes × 4 contracts), all exit 0, 0 messages, storage hash unchanged. The `bounced` bit is not forgeable (the action phase re-serialises it) |
| Randomness / `randomize_lt` | Hack Challenge #4, TRS 404 | **ABSENT** — no randomness anywhere |
| External-message replay / `accept_message` burn | corpus §4.12, §C | **ABSENT** — **no external entry point in any of the seven contracts**, so the gating rule is genuinely N/A |
| Signed-integer injection | CertiK 3 | **ABSENT** — no signed integer field exists in the tree |
| `Int`→int257 serialization mismatch | CertiK 2 | **UNREPRESENTABLE** — plain `int` is not serializable in a Tolk struct |
| Workchain confusion | docs.ton.org `force_chain` | **MOSTLY CLOSED** — 5 of 6 payout paths guarded (R16-3/R7-17/R16V-1/F-11/R9-5); `SetFeeDestination`, `SetNftCollection` and `SetRoyalty` remain (R17-9, R17-20, R17-28) |
| Unbounded dict iteration | corpus §4.26 | **PRESENT, exactly one** — `escrowAndCount` (R17-6). Every other loop is bounded by a compile-time constant the contract enforces |
| Cell/bit/ref limits, deep parsing | Zellic, corpus §4.27 | **ABSENT** — 9 malformed-body probes all clean throws, zero state change; a 400-deep ref chain is ignored because every parse is root-only. TON DNS's `read_domain_from_comment` and unbounded `\0` scan classes do not exist here |
| Storage-fee freeze/delete | corpus §C, `unfreezer` | **PRESENT** — R17-10 |
| Attacker-driven storage growth | corpus §4.28 | **PRESENT but priced** — R17-5, and R14-2's bounty makes it self-cleaning until R17-6 turns the sweeper off |
| Exit-code-0-with-skipped-actions | PositiveSecurity | **PRESENT** — R17-13 (and the fix *removed* the signal) |
| `+2` / `+16` semantics misunderstood | PositiveSecurity | **PRESENT** — R17-35 |
| Reserve as a first-class action | PositiveSecurity | **PRESENT** — R17-23 (`AT_MOST` queued third) |
| Tolk lazy-validation bypass | PositiveSecurity | **PRESENT, inverted** — the risk here is not unread fields (audited: only `queryId` and a TEP-62-legal `custom_payload`) but the **eager load block** the compiler emits when all fields *are* read (R17-7) |
| `query_id` as authorization | PositiveSecurity | **ABSENT** |
| False top-up / indexer reads `in_msg` | SlowMist | **PRESENT off chain** — R17-16 |
| `get_nft_data` owner mis-attribution | GetGems `.ton` issue | **PRESENT** — R17-1's null owner; `full-onchain-audit.ts` correctly uses balance deltas |
| Op-code collisions | corpus §4.24 | **ABSENT** — 118 declarations, 84 distinct opcodes, zero ambiguous collisions, no clash with TEP-62/66/74 |
| Exit codes 0/1 or reserved ranges | docs.ton.org | **ABSENT** — no contract declares or throws 0, 1, 2–13 or 32–38 |
| `128+32` DESTROY with messages in flight | docs.ton.org | **ABSENT** — zero mode-32 sends anywhere |
| Division before multiplication | corpus §4.20 | **ABSENT** — every fee is `x * bps / 10000`, multiply-first, floor, so the contract never over-pays |

---

## Against the reference implementations

Decision-by-decision, where this codebase is better, worse, or differently-wrong.

**Better than both TON DNS and telemint:** typed bid messages with a basechain guard (vs TON
DNS's bare `op == 0` transfer); range-validated lot config; outbid refunds that make the
bidder **whole** rather than net-of-fee; a hard 63% enforced revenue-share ceiling; records
**wiped** on transfer (TON DNS passes `content` through unchanged, so a seller can leave a
`wallet` record and receive the buyer's inbound funds after the sale); a real registry with
grace and renewal rather than "any owner op renews for a year at gas cost".

**Worse:** no settle bounty and no deadline, where **telemint's `recv_external` settle is the
pattern to copy** — it returns *before* `accept_message()` if `now < end_time`, so anyone can
close a finished auction for free and nobody can burn the balance poking a live one. No
duration decay with namespace age (TON DNS: 1 week → 1 hour). `StartAuction` has no funding
assert where telemint's deploy path carries the comment *"Do not throw errors here!"*. Error
codes overloaded across contracts where telemint's 201–223 are documented and non-overlapping.
And the bid ladder's gas is paid by the **contract**, not the bid — the root of the float
drain.

**Differently-wrong, immune by accident:** the bid step is `h + floor(h/20)`, algebraically
identical to TON DNS's flooring `muldiv(bid,105,100)`, so the zero-step region exists — and is
unreachable only because `MIN_AUCTION_START_BID` is 150 GRAM with no setter. telemint's
`max(bid + 1 TON, ceil 5%)` is still the more robust construction.

**Same defect as both:** mode `+2` on the escrow-release path. TON DNS and telemint both pay
winning bids and refunds with IGNORE_ERRORS. The difference that matters: in TON DNS each
domain is its own contract, so `balance − 1 TON` is *that bid's own money*; here escrow is one
shared pool clamped against one shared balance. That is precisely R17-13's mechanism.

---

## Operability

**What an operator can see today is not enough to notice most of what this round found.**
Silent-failure inventory: `exit 0` with the buyer's money kept (R17-1, R17-9); `exit 0,
skipped=1, paid 0` on a withdrawal (R17-20); `exit 0, actionCode 50, no refund message` at the
capacity wall (R17-5); `skippedActions=0` after R16-1's fix removed the alarm (R17-13);
`isAvailable()` answering `true` at the ceiling; a scripted send-verification printing
"CONFIRMED" for a bounced send (R17-16).

**Preflight, check name vs behaviour.** 31/31 green on a clean deploy, but: B-1/B-2 compare
only the **first 64 bits** of two of four artifacts (item and resolver hashes are never read);
D-2 ("names an address queries actually reach") is an equality test that **sends no
`dnsresolve`**; A-1/A-2 check `state === 'active'` with no balance floor; H-8 and five siblings
are pure plan-equality, so **a zero-address `feeDestination` in both plan and chain passes with
0 FAIL**. Never checked at all: item code hash, resolver liveness, registrar balance vs rent
reserve, workchain of any address, live auction count, whether the signer key is the test seed.
And **C-5 and H-4 are inverted for production** — measured on a correctly hardened deployment:
**29/31**, the two reds being the locks the runbook told you to pull.

**Minimum alarm set**, derived from what this round found:
1. `collection.minter() == registrar` and `registrar.nftCollection() == collection` — every
   runbook step and continuously (R17-1).
2. Registry↔item divergence: any name where `syncNonceOf(name) != item.syncNonce`, plus any
   registered name whose item account is `uninit` (R17-1, R17-3).
3. `totalNames` against a soft cap, alerting well below 32,627 (R17-5).
4. Live auction lot count against 30 / 850 thresholds (R17-6).
5. Registrar and collection balance vs `opsReserveWithCount` projected forward one year on the
   **pessimistic** param-18 row (R17-10).
6. `signerKey()` ≠ the test-fixture key; `normalizationPolicy()` published and locked before
   registration opens (R17-2; R16-10 is still open).
7. Any transaction with `skippedActions > 0` **or** `aborted && exitCode == 0` (R17-13, R17-35).

**Docs-vs-code drift is the most consistent finding in the round: 27 of 34 quantitative claims
checked are false or stale.** A sample: the published register budget is 0.11 GRAM against a
0.134–0.340 contract floor; `MAX_RESOLVERS` is 3 where the doc says 8; `PRICING.md`'s
ten-year horizon is unreachable (`MAX_YEARS = 5`, and `priceRegister(2,10)` returns **0**);
`LAUNCH_READINESS.md` names three ops that **do not exist** (`ReserveBatch`,
`ReleaseReserved`, `LockMaxEmojiCount`) and its published walk transcript describes a
**pre-R12 build**; `WALLET_INTEGRATION.md`'s copy-paste regex omits the TAG range, so three
subdivision flags are false-rejected; `INTEGRATION_FLEXIBILITY.md` recommends `AddResolver`,
which `README_BACKEND.md` forbids and preflight D-1 FAILs on; `STATUS.md`'s F-5 must-do was
shipped in V7-29. An integrator building from these docs writes a broken client, and this
project's own history shows that happening.

**Honest launch-readiness verdict.** The contract layer is in better shape than the operational
layer, and it is not close. Every HIGH this round is either an irreversible state with no
repair path (R17-1, R17-9) or a key-handling default (R17-2) — none is an attacker walking off
with funds, and the properties that protect funds are genuinely strong: escrow survives a fully
compromised admin (449), names and NFTs and records cannot be seized, the authority matrix is
clean across all four contracts and ten principal classes, and the namespace floor holds
against a compromised signer for skin tones, the 63 confusables, non-emoji, and tier lies.

**The single most likely way a real launch goes wrong** is not an attack. It is: the collection
and registrar pointers are out of step for a window during wiring or a later rotation, some
names sell into that window, the sanctioned repair (`AdoptItem`) fails with 405, an operator
reaches for the collection-admin `Mint` because it is the only thing that works, and that
stamps nonce 0 — at which point those names are transferable, adoptable, and reversible. R17-1
and R17-3 are one incident, not two, and the whole chain is set off by a repair op that
doesn't do what its own documentation says.

---

## Ordered remediation

1. **R17-1's adopt branch** — `owner == null` is a first-init, not 405. One condition. It
   restores the repair path the wrappers already document, and it removes R17-3's entry point
   at the source. Do this before anything else.
2. **R17-3's transfer guard** (`assert(syncNonce != 0)`) and **R17-8's admin-arm gate** — one
   line each, both irreversible-state removals, both with over-fix controls already measured.
3. **R17-2's four one-liners** — seed handling, `.gitignore`, the `die()` guard, preflight
   H-9. Pure operational, zero code risk, and it is the deepest trust assumption in the system.
4. **R17-9 / R17-20 / R17-21 / R17-28's address guards** — one `assert` each, same family, and
   they complete a pattern five of six members already follow.
5. **R17-6's lot counter** — `escrowedTotal` + `liveLots` in the c4 root's 400 spare bits.
   Closes R17-6, the 853-lot `WithdrawFees` ceiling, both getters, and the standing R11-2 item
   in one change.
6. **R17-7's body-length guards** — generalise the R12-3-GAP pattern to the paid arms, plus the
   `%8` check before `:987`.
7. **R17-15 / R17-17 / R17-16 / R17-31** — packaging and docs. A from-scratch signer deployment
   is broken three independent ways today, and none of the fixes touches a contract.
8. **R17-12's genesis validation** and **R17-11's clamp** — extend
   `assertDeployableCollection`'s stated premise to the other four builders.
9. **R17-10's reserve constants** — pure numbers, no layout change, sized against the
   pessimistic row.
10. **R17-13's `assert(spareS >= highBid)`**, R17-23's reserve reordering, R17-35's `+16` on
    the three mode-1 sends, and the remaining LOW/INFO set.

Two things deliberately **not** recommended: the VS-16 clause (c) fix, which breaks 16
legitimate frozen names (R17-29); and the auction `expiry = endsAt + numYears*YEAR` swap,
which issues an already-lapsed name (R17-24).

---

## Measured and found sound

This is where the confidence comes from, and this round widened it considerably.

- **The authority matrix is clean across all four contracts.** R16 proved 26/26 registrar admin
  ops → 401 from a stranger; this round reproduced it independently with a corrected oracle
  (R16's helper takes the *last* delivery, which reports exit 0 for a principal that receives
  the reply) and extended it to **75 opcode × principal families** across registrar, collection,
  item and resolver, and to ten principal classes including the contracts themselves. **No odd
  one out.**
  <br>*R21-I4 caveat, then correction: `audit/round17/authz/A_registrar_matrix.spec.ts` holds the
  registrar half of this, and until R21 no CI step ran `audit/**`, so the 38-opcode sweep was a
  one-shot measurement dated to R17 — during which the R21 campaign showed that deleting
  `SetNftCollection`'s admin check went undetected by everything that DID run. Both halves are
  standing pins now: this file is in `npm run ci` via `vitest.audit.config.ts`, and
  `tests/RedTeam.spec.ts` RT-9 carries the 26-op core with a c4-unchanged assertion. Both derive
  the opcode list from the contract source (`tests/_opcodes.ts`) rather than hand-listing it. The
  wider 75 opcode × principal families across the other three contracts remain a one-shot R17
  measurement — `B_nft_matrix.spec.ts` and friends are in the gate, but the cross-product number
  itself is not asserted anywhere.*
- **No confused deputy.** Six permissionless ops driven by an attacker; every field on every
  induced privileged emission is read from the emitting contract's own storage.
- **Escrow, names, NFTs, records and live auctions survive a fully compromised admin key.**
  Measured `changed=false` on: repointing a live collection (405), seizing a live name (434 /
  405), transferring a holder's NFT (401), writing a holder's record (401), shortening a term
  (414), cancelling a bidded auction (431), sweeping a live commitment (426), touching escrow
  (449).
- **The timelock lattice holds.** With a matured-but-uncommitted decrease, 24 other opcodes
  leave `pendingTimelockAt` intact (including `UpdateSigner`, the R14B1-10 regression);
  nominate-then-lower is 420; re-staging resets to a full window; `AcceptAdminTransfer` clears
  everything staged and a stranger's `ApplySigner` afterwards is 459. Collection `AcceptAdmin`
  clears all four staged slots and all four permissionless applies then answer 412.
- **Cross-domain attestation separation is complete.** 4 purposes × 4 doors, real transactions,
  perfect diagonal: `0` on the match, `402` on all twelve mismatches. **R14-1 is closed.**
  Rotation is a separate domain (`0x454E5302`, 555 bits/0 refs vs 592/1 ref) and cannot collide
  — driven both ways.
- **The tier cannot be lied about in either direction.** `checkName("🚀🌙", k)` = 456 for every
  k ≠ 2, and a valid signature over 3-unit bytes attested as tier 7 returns 456. V7-28 removed
  the entire economic-lie surface — which is the single biggest correction to `STATUS.md`'s
  "pricing tiers rest on [the signer]".
- **A leaked signer key has zero rotation-facing power**, and a lost one freezes issuance only
  and is recoverable in 48h **without the old key**. Admin→signer seizure is exactly 172,800s;
  `SetAdminTimelock(0)` is itself staged, so it cannot be shortened.
- **The name→hash→resolution seam is sound on the honest path.** All **1,855** names driven
  register → collection `dnsresolve` → item second hop → `get_nft_data.index`: **0 misses, 0
  wrong items, 0 index mismatches**. R16's mirror claim was reproduced against an
  independently transcribed mirror (1,855 units, **all 3,441,025 ordered pairs**, 0 divergence)
  and **extended to the hash layer R16 did not cover: 3,441,025 distinct sha256, 0 collisions.**
  *R21-I7 caveat: the pair sweep is a RUNNABLE test — `audit/round16/offchain/offchainTrust.spec.ts`,
  now in `npm run ci` (R21-I10 removed the stale quarantine entry that was keeping it
  out; it asserts `pairs === 1855*1855` and `divergences === []` and is green on
  `585BCE1297C6EE77 / CD70CD6FEB990C8F / F334498CD0B916BF / 80F5745235B51CAD`).
  The R17 mirror-and-hash extension is NOT: it lives in
  `audit/round17/namehash/B_mirror_vs_chain.ts`, a top-level-await script with no
  `.spec.ts` suffix, so no vitest config has ever collected it and no assertion in it
  can fail a build. **ONE-SHOT EVIDENCE, MEASURED 2026-08-10** against the R17 build —
  not a standing pin, and not re-measured since. Quote it with that date attached, or
  convert it to a `.spec.ts` under a collected config.*
  All four TS hash sites agree for all 1,855. NFC and NFD move zero canonical names.
- **Bounce ingress is correct in all four contracts** and it is *compiler-enforced* —
  `INMSG_BOUNCED / 0 THROWIF` is the literal first instruction of every entry point. The
  `bounced` bit is not forgeable: a hand-built header parsing as `bounced=true` is re-serialised
  by the action phase and delivered as false.
- **Only one net-negative permissionless op exists**, and the R13-1 tier-floor property holds at
  the true adversarial maximum: 4 partners at the 3000-bps cap + a 3300-bps KOL = exactly
  63.00% paid out, `sum(shares) ≤ price`, registrar still net **+0.171 GRAM** at the tier-7
  floor with a 28-byte name. At the 111-byte worst case the registrar keeps **+0.053 GRAM above
  its own net-fee entitlement** — the 0.002 GRAM/byte allowance is a genuine 1.248× over the
  measured 0.001603 marginal.
- **Escrow accounting is exact under adversarial fuzz.** 260 steps / 8 lots / 6 bidders at seed
  20260810 plus six more seeds, with masterchain-bidder injections, settle races, clock jumps
  across grace, and runbook-compliant withdrawals: **0 invariant violations**, escrow drains to
  exactly 0, every accepted bid refunded or converted.
- **`Reveal`, `RenewName` and `MakePermanent` are fully self-funding** — driven at registrar
  balance **0** with a 3 GRAM overpay: exit 0, skipped 0, refund 2.9996, name registered.
  Partner and referral payouts also survive a zero balance.
- **Refusal spam is free for the protocol** — registrar balance delta exactly 0.000000000 on
  refused `PlaceBid`, `SettleAuction`, `SweepCommitment` and under-funded `Commit`.
- **`NOTIFY_VALUE = 0.16` genuinely funds three resolvers end to end** at the minimum transfer
  value, with 0 skipped actions and the registrar *gaining* 0.114 GRAM.
- **No cell overflow or slice underflow is reachable as a half-write** — nine malformed-body
  probes, clean compute throws, zero state change. Action-count max observed is 9 against
  TVM's 255.
- **The commitment binds the sender** (413 for any other sender holding the correct salt) and a
  losing reveal costs gas only (20.1356 of 20.1540 refunded under a real race).
- **Wrapper ≡ contract preimage, byte for byte**, all four purposes plus rotation; **all 13
  mirrored constants** match the contracts to the nanoton.
- **Tolk statically forecloses two of the corpus's most-cited classes** — the FunC `impure`
  elision (verified by disassembly: every source error code appears in the compiled Fift) and
  the `.` vs `~` dict mutation. `assertEndAfterReading` defaults true on every non-lazy path
  (175 `ENDS` in the registrar), and the signature ref compiles to `CTOS / 512 LDSLICEX / ENDS`
  — no trailing data can ride inside a signature cell.
- **Build determinism** — byte-identical across two clean runs; `@ton/tolk-js@1.4.2` pinned with
  lockfile integrity; `build/` gitignored.

---

## Gaps in this round — stated so the next one can close them

1. **The regression-integrity meta-audit did not finish.** The agent auditing whether the
   1,403-test suite is actually load-bearing was cut off by a session limit partway through
   mutation testing. Its R15-status spec completed and is reported above; its mutation harness
   (`audit/round17/ops/mutate.mjs`) is written but was never fully driven. **This is the highest
   priority for R18**, because R16 already recorded one near-miss where a fix silently disarmed
   another finding's pins while staying green, and wave-1 found the CI hash step checks no hash
   and the only hash pin loads a stale artifact. The question "would these tests go red on a
   broken build?" is currently unanswered for every invariant.
2. **R15-4, R15-5 and R15-7 were not re-driven** — the other eight were.
3. **Storage fees are never charged by `@ton/sandbox`.** Every freeze figure is real account
   state × a price table read from the config dictionary, not observed decay. Only a private
   validator closes this.
4. **Mainnet config param 43** (`max_acc_state_cells`) could not be verified independently —
   egress policy blocked the lookup. R17-5's wall assumes the 65,536 default.
5. **Real indexer behaviour was modelled, not driven.** STRICT and LENIENT readers were built
   from `@ton/core` and the published shapes; tonapi, ton-index-worker and GetGems were not
   pointed at a live deployment. Which of "skip / error / attribute to the collection" each does
   with a null `owner_address` is R17-1's open question.
6. **No signer service exists in the repo** — no `api/`, `signer/`, `server/` or `vercel.json`.
   Every claim about signer *behaviour* derives from `wrappers/normalization.ts` and
   FRONTEND_TOUCHPOINTS §11. Its key custody, logging and concurrency are unaudited, and that is
   the largest unexamined surface in the system.
7. **No shard/validator concurrency.** `@ton/sandbox` is single-shard with deterministic
   in-order delivery, so every race in this round was *staged*, not raced. The measurable half —
   that the loser is refunded in full and ordering alone decides — is measured.
8. **Misti, tonsec.dev and the Tolk fuzzer were not run** — no network access to those
   toolchains from this environment. Worth pointing at the repo.
9. **Emulator limits:** forward payloads ≥500 cells crash the wasm before reaching the contract,
   so the 300–8,192-cell band is untested.

---

*Specs: `audit/round17/{bounce,sendmode,gas,tolk,namehash,econ,signer,authz,offchain,ops,
refute-high,refute-econ}/`. Corpus reference: `audit/round17/TON_CORPUS_REFERENCE.md`.
All additive; `contracts/`, `wrappers/`, `tests/` and `scripts/` verified unmodified by
timestamp after every agent.*
