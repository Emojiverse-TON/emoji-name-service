# V7 Audit — Findings Register

Adversarial review of EmojiNS V6 (`build` green, **324 tests**, 20 suites).
Every finding below was **reproduced against the actual compiled contracts in
the sandbox**, not inferred from reading. Probe output is quoted verbatim.

Severity uses the project's own threat model, which explicitly includes a
compromised admin key and a compromised signer key — so "admin-only" lowers
severity but does not disqualify a finding.

**Status: 50 findings, all 50 fixed in this branch.** Build green, typecheck clean,
**481 tests** across 29 suites. Round 7 turned the same adversarial standard on the
**collection, item and resolver** — the concentration of risk round 6 named as the
largest remaining — and found ten more, including two Critical single-message
paths that were permanent and unrepairable. See **Round 7** below, and **Still
open** at the end for the honest boundary of this audit.

`drain-check` — TSA's *"can anyone withdraw TONs"* — now **runs and passes**, on
an audit build that over-approximates the real contract, with a positive control
proving the harness can fire. That was the one check earlier rounds of this
register listed as out of reach.

New code hashes — **re-mine the collection vanity address before deploying**, and
note that every NFT item address derives from the collection:

| Contract | V6 | V7 |
|---|---|---|
| `emoji_registrar_v4` | `1EF9EA4FF233BDB7` | `1057174AAE65B9BC` |
| `emoji_resolver_v2` | `AA56D734E6E9637D` | `AC3086803246345F` |
| `emoji_nft_item` | `ED53A1C37D08FFA7` | `431909F9BC427D44` |
| `emoji_nft_collection` | `E2EA137D02FF2FDF` | `E2EA137D02FF2FDF` (unchanged) |

---

## Summary

| ID | Finding | Severity | Reproduced |
|---|---|---|---|
| **V7-1** | NFT transfer silently desyncs the registry once the registrar is at its rent floor | **Critical** | ✅ |
| **V7-2** | Non-RGI ZWJ sequences produce visually identical impostor names | **High** | ✅ |
| **V7-3** | The "emoji-only" namespace accepts Latin letters, digits and punctuation | **High** | ✅ |
| **V7-4** | 431 unassigned codepoints are registrable; the namespace is ICU-version-dependent | **High** | ✅ |
| **V7-5** | `SetRecord`'s size bound inspects only the root cell | **Medium** | ✅ |
| **V7-6** | Resolver write access outlives ownership forever | **Medium** | ✅ |
| **V7-7** | Resolver grace boundary is one second wider than registrar and NFT | **Medium** | ✅ |
| **V7-8** | `StartAuction` is the only issuance path with no lower bound on `emojiCount` | **Medium** | ✅ |
| **V7-9** | Item `UpdateExpiry` guard is inverted relative to its own comment | **Low** | ✅ |
| **V7-10** | `MakePermanent` omits the partner-forwarding allowance (F-7's twin, unfixed) | **Low** | ✅ |
| **V7-11** | `Commit` has no minimum value; commitment storage is unbounded | **Low** | ✅ |
| **V7-12** | Self-referral guard checks the wrong address — 5% is a universal discount | **Low** | ✅ |
| **V7-14** | Any stranger can erase any holder's resolver records, repeatedly, for ~0.11 GRAM | **High** | ✅ |
| **V7-15** | An NFT item funds its own transfers out of its rent floor | **Medium** | ✅ |
| **V7-16** | An unbounded resolver set strands auction escrow permanently | **High** | ✅ |
| **V7-17** | `AdminImport(expiresAt=0)` divorces the NFT from the registry forever | **High** | ✅ |
| **V7-18** | `SetNftCollection` was unbounded — admin could forge `OwnerSynced` and take any name | **High** *(admin)* | ✅ |
| **V7-19** | Lowering the admin timelock retro-accelerated an already-pending transfer | **Medium** *(admin)* | ✅ |
| **V7-20** | `SetFirstYearPrice` validated in the wrong order — wrong error, unvalidated tier | **Low** | ✅ |
| **V7-21** | `policyHash()` committed to none of the §5.1 rules — byte-identical across the V7 rewrite | **Critical** | ✅ |
| **V7-1b** | The V7-1 fix was incomplete: `IGNORE_ERRORS` turned a loud failure into a *silent partial* sync | **High** | ✅ |
| **V7-22** | The per-name resolver category count was unbounded — ~21 GRAM fills the shared resolver's state | **High** | ✅ |
| **V7-18b** | V7-18's guard made a deploy-ordering slip permanent — the NFT layer could never be attached | **Medium** | ✅ |
| **V7-23** | The Unicode drift detector asserted the count but ignored the SHA-256 it computes for that purpose | **Medium** | ✅ |
| **V7-24** | `normalization.ts` did not compile under the repo's own tsconfig — the module the signer must import | **Medium** | ✅ |
| **V7-25** | VS-16 was stripped, so 206 emoji stored no presentation selector and let the viewer's font decide their appearance | **High** | ✅ |
| **V7-19b** | V7-19's timelock fix was bypassable by reordering two messages — cancel window still zero | **High** | ✅ |
| **V7-17b** | V7-17's import bound over-shot by 90 days and refused the migration the runbook prescribes | **Medium** | ✅ |
| **V7-21b** | The policy fingerprint covered only single codepoints — the RGI *sequence* half was uncommitted | **Medium** | ✅ |
| **V7-26** | `isEmpty()` misses a refs-only body: opaque exit 9, and a legitimate top-up rejected *(found by TSA)* | **Low** | ✅ |
| **V7-27** | The moon block was partitioned against its own purpose — it kept the one mirror pair | **Medium** | ✅ |
| **V7-27b** | `verify-scan.mjs` kept its own copy of the byte ranges, and it had already drifted | **Medium** | ✅ |
| **V7-13** | Documentation drift: wrong error code, wrong gas budget, stale attachments | **Info** | ✅ |

**Verified clean** (hypotheses tested and refuted — see the end of this document):
auction escrow invariant, TVM confusable/skin-tone byte scan, get-method-id
collisions, item-address struct alignment.

---

## V7-1 · NFT transfer silently desyncs the registry — **Critical**

`contracts/emoji_registrar_v4.tolk:1254` · `contracts/emoji_nft_item.tolk:28`

**The defect.** Three constants disagree about who funds an ownership sync.

- `emoji_nft_item.tolk` forwards a **compile-time constant** `NOTIFY_VALUE = 0.06 GRAM`
  to the collection on every transfer.
- The registrar's `OwnerSynced` handler then fans out `SYNC_VALUE = 0.04 GRAM`
  **per registered resolver**, with `PAY_FEES_SEPARATELY`.
- With two or more resolvers the registrar sends more than it received and
  covers the difference from its own balance. `freeBalance()` — the getter the
  docs tell operators to read before withdrawing — knows nothing about this
  obligation and reserves only `MIN_STORAGE` (0.05 GRAM).

Measured registrar balance delta per NFT transfer:

```
1 resolver :  +18,960,664 nanoton
2 resolvers: −21,322,470 nanoton
4 resolvers: −101,893,738 nanoton
```

**Why it is Critical.** Once the registrar is drained to what `freeBalance()`
sanctions, the next transfer fails **in the action phase**, which rolls back the
compute phase. The NFT moves; the registry and resolver do not:

```
freeBalance() said 26,072,072,471; registrar balance after max withdrawal = 99,670,466
registrar OwnerSynced tx: compute exit=0  action success=false  resultCode=37
NFT owner    = BOB (buyer)
registry     = ALICE (seller!)
resolver     = ALICE (seller!)
```

Exit 37 is "not enough TON". The buyer holds the NFT; **the name still resolves
to the seller's wallet.** Anyone who sends funds to that emoji name pays the
seller. Both `onBouncedMessage` handlers are deliberate no-ops, so nothing
anywhere records that this happened.

**There is no user-side remedy.** The seller cannot pay their way out — the item
forwards a fixed amount regardless:

```
seller pays  0.2 GRAM -> registrar receives the same 18,960,664 nanoton
seller pays  1   GRAM -> registrar receives the same 18,960,664 nanoton
seller pays 10   GRAM -> registrar receives the same 18,960,664 nanoton
```

**Reachability is ordinary operation, not an edge case.** Multi-resolver is a
shipped headline feature — the contract header advertises "running resolver v2 +
a future v3 in parallel and gradual migration" — and withdrawing exactly
`freeBalance()` is the documented procedure in `FRONTEND_TOUCHPOINTS.md §12`.
Recovery needs someone to notice, top up the registrar, *and* call the
permissionless `ResyncOwner`. Until then the name points at the seller.

**Fix (three layers, all needed).**

1. `syncAllResolvers` / `pushExpiryToResolvers` must send with
   `SEND_MODE_IGNORE_ERRORS` so an underfunded resolver push is skipped rather
   than aborting the action phase and reverting the registry write. Losing one
   resolver's view is recoverable; losing the registry write is not.
2. `freeBalance()` (and the `WithdrawFees` check) must reserve a working buffer
   proportional to resolver count, not a flat `MIN_STORAGE`.
3. `NOTIFY_VALUE` must scale, or the registrar must cap its fan-out to what the
   inbound message actually funds.

Repro: `tests/_lead_probe2.spec.ts` (L-5, L-6).

---

## V7-2 · Non-RGI ZWJ sequences are invisible impostors — **High**

`wrappers/normalization.ts:60`

`isEmojiCluster` accepts **any** ZWJ-joined cluster whose parts are individually
emoji. Fonts only ligate *RGI* sequences, so a ZWJ between two emoji that do not
form a real sequence renders as **nothing at all**:

```
🚀🚀🌈    count=3  bytes=12  hash …6ef27daeb2b37ab8
🚀‍🚀🌈    count=2  bytes=15  hash …1f0464232399b81c   <- identical on screen
🚀🚀‍🌈    count=2  bytes=15  hash …0b54ee853d41e5ca   <- identical on screen
```

Measured: for one 7-emoji name, **64/64 ZWJ insertion masks are valid and fit
the 111-byte cap** — 63 visually identical impostors for every real name.

This also breaks the tier system, which is the whole economic model: a name that
displays as seven glyphs registers as `emojiCount = 2` and reports **"Legendary"**
from `get_tier()` to every marketplace and indexer.

The on-chain byte scan cannot catch this — ZWJ (`E2 80 8D`) is not blocked, and
must not be, or `👨‍👩‍👧` dies with it.

**Fix.** `isEmojiCluster` must accept a ZWJ cluster only if the whole cluster is
in the Unicode **RGI emoji-ZWJ-sequence** list (ship it as data, the way
`BLOCKED_GROUPS` is shipped). Reject rather than strip: no keyboard produces
`🚀‍🚀`, so its presence is adversarial and the user deserves a clear error.

Repro: the table above is `normalizeEmojiName` output.

---

## V7-3 · The namespace accepts Latin letters — **High**

`wrappers/normalization.ts:67`

```ts
if (cps.length === 2 && cps[1] === 0x20e3) return true;   // keycap
```

The keycap branch checks the *combining mark* but never the **base character**.
Any base passes:

```
base "A" -> ok=true n=2      base "$" -> ok=true n=2
base "Z" -> ok=true n=2      base "." -> ok=true n=2
"ADIDAS" keycapped -> ok=true emojiCount=6 (Common tier) bytes=24
```

`A⃣D⃣I⃣D⃣A⃣S⃣` is a valid registrable name. Most fonts have no keycap glyph for a
letter, so it renders as plain letters. This directly contradicts the module's
own stated policy — *"Any non-emoji character (letters, digits, punctuation,
space) → REJECTED"* — and opens brand-squatting in a namespace sold as emoji-only.

**Fix.** Restrict the keycap branch to the ten digits, `#` and `*` (`0-9 # *` +
`U+20E3`), which is the complete RGI keycap set.

---

## V7-4 · 431 unassigned codepoints are registrable — **High**

`wrappers/normalization.ts:71`

```ts
if (cps.length === 1) return /\p{Extended_Pictographic}/u.test(ch);
```

`Extended_Pictographic` **deliberately covers reserved, unassigned codepoints**
(UTS #51 designs it that way so future emoji work without a property update).
Measured in `U+1F000–1FBFF` alone:

```
431 codepoints are Extended_Pictographic but UNASSIGNED
e.g. U+1F02C U+1F02D U+1F02E U+1F02F U+1F094 U+1F095 U+1F096 …
a name built from the first two -> ok=true, emojiCount=2
```

Two consequences, both serious for a name service:

1. Every unassigned codepoint renders as **the same tofu box**, so any pair of
   them is a perfect homograph of any other pair. Nothing distinguishes them on
   screen, in a wallet, or in a marketplace listing.
2. **The accepted namespace depends on the signer's Node/ICU build.** I confirmed
   the boundary moves: `U+1F774` is rejected on this runtime while `U+1FA8F` is
   accepted, purely because of which Unicode version the engine ships. Two signer
   deployments on different Node versions would disagree about what is
   registrable.

That second point is the reason this blocks the `LockNormalizationPolicy()`
freeze: **you cannot freeze a spec whose behaviour is supplied by the runtime.**
And because names are content-hashed, none of this is fixable after the first
mainnet mint without orphaning names.

**Fix.** Validate against an explicit, versioned emoji table shipped with the
repo (RGI `emoji-test.txt` at a pinned Unicode version) instead of a regex
property lookup, and publish that version in the §5.1 policy hash.

---

## V7-5 · `SetRecord` bounds only the root cell — **Medium**

`contracts/emoji_resolver_v2.tolk:182`

```tolk
assert (rs.remainingBitsCount() <= MAX_RECORD_BITS
     && rs.remainingRefsCount() <= MAX_RECORD_REFS) throw ERR_RECORD_TOO_BIG;
```

The comment says *"bound record size so a name owner can't bloat the shared
resolver storage."* It bounds the **root cell only**. A tree whose root sits
exactly at both limits carries an arbitrary payload beneath it:

```
root bits = 1023 (limit 1023), root refs = 4 (limit 4)     <- passes the guard
DISTINCT cells in the tree = 21                            <- what is actually stored
5/5 fat records accepted
```

*(Correction: my first measurement of this said "13 cells / 13 KB". That was
wrong — the generator built identical cells, which a BoC deduplicates, so the
real stored size was ~3 cells. Rebuilt with unique payloads per cell, the number
is 21 distinct cells per record. `cell.calculateSize` counts the deduplicated
DAG, which is also what storage rent counts, so the fix is measured against the
same quantity the chain charges for.)*

Depth is limited only by the message-size ceiling, and the number of *categories*
per name is not bounded at all. The resolver has **no eviction path**:
`DeleteName` exists but no registrar code path ever sends it, so storage written
to the shared resolver is permanent and the resolver pays rent on it forever.

**Fix.** Bound the whole tree — walk it, or use the cell-size/depth builtins —
and cap categories per name. Give the registrar a reachable `DeleteName`, or drop
the dead op.

Repro: `tests/_lead_probe4.spec.ts` (L-11).

---

## V7-6 · Resolver write access outlives ownership — **Medium**

`contracts/emoji_resolver_v2.tolk:169`

`SetRecord` checks `found.isFound` and `sender == entry.owner`. It never checks
`entry.isResolvable()`. A holder whose name lapsed **a full year ago** still
writes freely:

```
5/5 fat writes accepted a YEAR after the name was released
```

The writes are inert *today* (`dnsresolve` refuses a lapsed entry), so this is
not a resolution bug — it is an authorisation bug and, combined with V7-5, a
storage-exhaustion vector: one 1.5-GRAM Common name buys permanent unbounded
write access to the shared resolver.

**Fix.** `assert(entry.isResolvable())` in `SetRecord`.

Repro: `tests/_lead_probe4.spec.ts` (L-12), `tests/_lead_probe3.spec.ts` (L-9).

---

## V7-7 · Resolver grace boundary is one second wider — **Medium**

`contracts/emoji_resolver_v2.tolk:63`

F-10 in the previous audit fixed exactly this class between the registrar and the
NFT item — *"the boundary MUST match the registrar's exactly"* — and the resolver
was not brought along:

| contract | predicate |
|---|---|
| registrar | `now >= expiresAt + GRACE` frees the name |
| NFT item | `now < expiresAt + GRACE` allows transfer |
| **resolver** | **`now <= expiresAt + GRACE`** still resolves |

At `now == expiresAt + GRACE` exactly:

```
registrar.isAvailable  = true   (the name is free for anyone to take)
item.isWithinGrace     = false  (F-10 fix — correct)
resolver.resolvableNow = true   <- still answering
resolver.name_owner    = ALICE (former holder)
```

For one second the registry has released the name while the resolver still
directs funds to the previous holder.

**Fix.** `return blockchain.now() < (self.expiresAt as int) + GRACE;` — one
character, exactly as F-10 was.

Repro: `tests/_lead_probe.spec.ts` (L-1).

---

## V7-8 · `StartAuction` has no lower bound on `emojiCount` — **Medium**

`contracts/emoji_registrar_v4.tolk:1536`

`AdminMint` (line 1688) and `AdminImport` (line 1720) both assert
`emojiCount >= 1`. `StartAuction` asserts only the upper bound. Confirmed: a lot
with `emojiCount = 0` is **accepted, exit 0**.

Settling that lot writes `emojiCount = 0` into the registry and onto the NFT,
which then: prices renewals at `RENEW_6_7` (0.75 GRAM/yr — the cheapest tier, for
what is sold as a Mythic single); reports tier `0` from `get_tier()`, a value no
`TIER_NAMES` entry covers, so marketplaces render nothing; and permanently
disqualifies the name from `MakePermanent`, which requires `emojiCount == 1`.

Reaching it needs an attestation for count 0, i.e. a compromised signer — which
is precisely the threat the TVM-side checks exist to defend against, and the
other three issuance paths do defend against it.

**Fix.** `assert(msg.emojiCount >= 1) throw ERR_BAD_EMOJI_COUNT;`

Repro: `tests/_lead_probe.spec.ts` (L-2).

---

## V7-9 · Item `UpdateExpiry` guard is inverted — **Low**

`contracts/emoji_nft_item.tolk:205`

```tolk
// "A never-expires item (expiresAt == 0) cannot be given a finite term."
assert (storage.expiresAt == 0 || msg.newExpiresAt >= storage.expiresAt)
```

`assert(A || B)` passes whenever `A` holds — so an `expiresAt == 0` item accepts
**any** new value, including one in the past. The code does the opposite of what
its comment claims. Confirmed:

```
item expiresAt after mint = 0 (never expires)
item expiresAt after UpdateExpiry(1) = 1, isWithinGrace = false, exit 0
```

The item is now reassignable to anyone via `InitOrReassign`. Reachable only by
the collection admin (who can mint directly anyway), so the practical severity is
low — but the guard advertises a protection that does not exist, and the
"shorten → wait → reassign" theft path it was written to close is open for
`expiresAt == 0` items.

**Fix.** `assert(storage.expiresAt != 0 && msg.newExpiresAt >= storage.expiresAt)`,
with an explicit allowance for `PERMANENT_EXPIRY`.

Repro: `tests/_lead_probe3.spec.ts` (L-8).

---

## V7-10 · `MakePermanent` omits the partner-forwarding allowance — **Low**

`contracts/emoji_registrar_v4.tolk:1415`

F-7 in the previous audit was *"renewal ops budget omitted partner forwarding
fees."* It was fixed in `RenewName` and in `opsBudgetRegister`. The identical
omission remains in `MakePermanent`, which also calls `payPartner`:

| path | `MAX_PARTNERS * 2000000` present |
|---|---|
| `opsBudgetRegister` | yes |
| `RenewName` (F-7 fix) | yes |
| `MakePermanent` | **no** |

The shortfall (0.008 GRAM at four partners) comes out of the contract balance.
Trivial in isolation; it matters because it is the same class of accounting slip
the audit already committed to closing, and because V7-1 shows what happens when
the registrar's balance is treated as free.

**Fix.** `var opsP = 20000000 + MAX_PARTNERS * 2000000 + countResolvers(...) * SYNC_VALUE;`

---

## V7-11 · `Commit` has no minimum value — **Low**

`contracts/emoji_registrar_v4.tolk:1022`

`Commit` is permissionless and asserts nothing about `in.valueCoins`, while
`FRONTEND_TOUCHPOINTS.md` documents 0.1 GRAM. Confirmed: **25/25 commits accepted
at 0.005 GRAM**, each writing a permanent map entry the contract pays rent on
until someone sweeps it after `commitMaxAge`.

Honest economics: the attacker's 0.005 GRAM covers roughly 35 years of that
entry's rent, so this is not a profitable drain — the finding is the missing
bound and the unbounded growth, not a viable attack. Rated Low accordingly.

**Fix.** `assert(in.valueCoins >= COMMIT_MIN_VALUE)`.

---

## V7-12 · The self-referral guard checks the wrong address — **Low**

`contracts/emoji_registrar_v4.tolk:1097`

```tolk
val (_bwc, buyerHash) = parties.newOwner.getWorkchainAndHash();
```

The guard compares the referrer to `parties.newOwner`, not to `in.senderAddress`
— and `newOwner` is arbitrary anyway. Either way a buyer supplies a second wallet
as referrer and receives the referral share back. `FRONTEND_TOUCHPOINTS.md §9`
states *"Self-referral pays nothing — the contract checks buyer ≠ referrer"*,
which is not what the code achieves.

This is inherent to open referrals rather than a bug to be closed — but the
economic reality is that the public rate is a **universal 5% discount**, not a
growth incentive, and a 33% KOL rate is a 33% discount for anyone holding that
address. Price accordingly, and correct the documentation.

---

## V7-13 · Documentation drift — **Info**

| Location | Says | Actually |
|---|---|---|
| `docs/PRICING.md:44` | renewing past the horizon fails with `453` | `448` (`ERR_TERM_TOO_LONG`); `453` is `ERR_BAD_IMPORT_TERM`, which only `AdminImport` can raise. The previous round fixed this in `FRONTEND_TOUCHPOINTS.md` and missed `PRICING.md` |
| `docs/FRONTEND_TOUCHPOINTS.md:57` | `register = price + 0.15 GRAM`; the per-resolver term is attached only to the renewal line | The per-resolver term applies to **every** op. At two resolvers a registration sent with `+0.15` fails with `406` — confirmed in the sandbox. A front end built to this page cannot register a name on a two-resolver deployment |
| same, §2 | "Renewal is the higher one because it now pushes the new expiry to every registered resolver" | Registration's budget (0.148) is **higher** than renewal's (0.118) — it mints the NFT as well. The stated reason is backwards |
| `docs/AUDIT_CHANGELOG.md:68` | "43 registrar getters" | 42 (61 across all six contracts) |

**Correction to my own first pass.** I initially reported the README's code-hash
table and test count as stale for 4 of 6 contracts. That was wrong: the repo's
`README.md` inside the zip is current for V6. The stale copy was the **standalone
`README.md` attachment** supplied alongside the zip, which is a V5-era document
(290 tests, the older hashes). Worth knowing which file is canonical — but it is
not a defect in the codebase, and I should not have counted it as one.

All four real items above are fixed in this branch, and the README hashes and
counts are re-synced to the V7 build.

---

## V7-14 · Any stranger can erase any holder's records — **High**

`contracts/emoji_resolver_v2.tolk:138`

`ResyncOwner` on the NFT item is **permissionless by design** — it heals
desyncs and can only ever re-assert the item's true owner, so it looks harmless.
But it routes through the registrar's `OwnerSynced` handler into
`syncAllResolvers`, and the resolver's `SyncNameOwner` **wipes every record
unconditionally**. Wipe-on-transfer, inherited by an op that is not a transfer.

Confirmed against V6:

```
record after alice sets it:        PRESENT
record after mallory ResyncOwner:  WIPED
round 0: WIPED   round 1: WIPED   round 2: WIPED
```

Mallory owns nothing. For roughly 0.11 GRAM she erases any holder's wallet
record, on any name in the registry, as often as she likes — and the holder pays
gas each time to restore it. **The name resolves to nothing**, which for a name
service is the product not working. She can run it across the whole registry.

**Fix.** Wipe on a real **owner change**, decided against what the resolver
itself currently holds — which keeps every case right, including the dangerous
one where a resolver missed the transfer sync and is still holding the *seller's*
records (owner differs → wipe, correctly). Verified: the DoS is dead and
wipe-on-transfer still fires on a genuine sale.

---

## V7-15 · An item funds transfers out of its own rent — **Medium**

`contracts/emoji_nft_item.tolk:241`

`AskTransfer` sends two messages with `PAY_FEES_SEPARATELY` (whose forward fees
come off the item's balance) and then an `Excesses` message with
`CARRY_ALL_REMAINING_MESSAGE_VALUE`, which hands back the remaining *inbound*
value without accounting for what the balance already paid. Measured: one
transfer left the item at **35,922,320 nanoton — below its 0.05 GRAM rent
floor**. Repeat transfers walk it toward frozen, and a frozen item is a name
nobody can move.

**Fix.** Reserve the rent floor (`RESERVE_MODE_AT_MOST`, so it can never fail on
a thin item) and send the excess with `CARRY_ALL_BALANCE`. TEP-62 still gets its
`Excesses` message — which the naive mode-64 send would have silently skipped
once the item was short — and the item keeps its storage.

---

## V7-16 · An unbounded resolver set strands auction escrow — **High**

`contracts/emoji_registrar_v4.tolk` · `AddResolver`

The resolver set had no ceiling. At a few hundred resolvers `SettleAuction` can
no longer complete — it exceeds TVM's 255-action limit and the gas the settle
value buys — while `CancelAuction` still refuses any lot holding a bid,
deliberately, *"never strand a bidder"*. The two together do exactly that: the
winner's **≥300 GRAM is locked with no op able to release it**. Confirmed at 300
resolvers: settle fails at 0.03, 1 and 20 GRAM; cancel returns 431; escrow stays
held.

**Fix.** `MAX_RESOLVERS = 8`, enforced in `AddResolver` (re-adding an existing
resolver stays a no-op update). This also closes the open item the previous audit
left — *"two admin-controlled loops have no ceiling … document a working limit"*
— with a bound rather than a document. `MAX_PARTNERS` is 4; there was no reason
for resolvers to be unbounded when the design case is "v2 and a future v3 in
parallel". The documented flat 0.05 GRAM settle interface is deliberately
preserved.

---

## V7-17 · `AdminImport(expiresAt=0)` bricks a name permanently — **High**

`contracts/emoji_registrar_v4.tolk` · `AdminImport`

The imported term was bounded **above** by `MAX_TOTAL_TERM` and not **below**.
The two contracts read `expiresAt == 0` with opposite meanings:

| | `expiresAt == 0` means |
|---|---|
| registrar | long expired → `isAvailable()` is **true**, anyone may register it |
| NFT item | the **never-expires** sentinel → `isWithinGrace()` is true forever |

So an import of `0` creates a registry record anyone can claim over an NFT that
can never be reassigned to them (`InitOrReassign` → `411 ERR_STILL_VALID`). The
two are then divorced permanently: `AdminMint` hits the same 411, there is no
`SETCODE`, and `AdminImport` cannot overwrite. Confirmed — the buyer pays, gets
the registry entry, and the NFT stays stranded.

**Fix.** A migrated name is by definition still live: `assert(impExpiry > nowTime)`.
Deliberately *not* re-asserted on the item, because the collection admin
legitimately seeds foundation singles with `expiresAt == 0` and that guard would
break the documented path.

---

## V7-18 · `SetNftCollection` was the master key — **High** *(admin)*

`contracts/emoji_registrar_v4.tolk` · `SetNftCollection`

`OwnerSynced` trusts whatever address sits in `cfg.nftCollection`, and nothing
bounded who or what that could become. An admin could point it at a wallet they
control, send one hand-crafted `OwnerSynced`, and take **any name** — with no
attestation, no payment, no availability check and no commit–reveal. Confirmed
including against a **permanent** name, which the contract otherwise guarantees
"can never lapse, be renewed, or be re-registered".

This is the single most powerful capability in the system, and it defeated every
other guard at once. Admin-only — but a compromised admin key is explicitly in
this project's threat model, and every other admin lever is carefully bounded by
immutable constants. This one was not bounded at all.

**Fix.** `assert(st.totalNames == 0)`. The collection is deploy-time wiring, not
an operating lever: its address is vanity-mined and must be settled before the
first mint because every item address derives from it. Allowing changes while the
registry is empty keeps deploy-time recovery from a fat-fingered address and
closes the path the moment there is anything to steal. It does **not** constrain
the documented v5 migration, which re-points the *collection's* minter.

---

## V7-19 · The admin timelock could be retro-accelerated — **Medium** *(admin)*

`contracts/emoji_registrar_v4.tolk` · `SetAdminTimelock`

`AcceptAdminTransfer` reads the timelock **live**, so lowering it collapsed the
window on a transfer that was *already pending*. A stolen key nominates itself,
sets the timelock to the floor (`ADMIN_TIMELOCK_FLOOR` is 0), and accepts — a
48-hour cancel window becomes zero. The two-step handover exists precisely to
give that window.

**Fix.** Refuse timelock changes while a transfer is pending;
`CancelAdminTransfer` is available first. The timelock in force when a nomination
was made is the one that governs it.

---

## V7-20 · `SetFirstYearPrice` validated in the wrong order — **Low**

`contracts/emoji_registrar_v4.tolk` · `SetFirstYearPrice`

`priceBounds(msg.emojiTier)` was called on an **unvalidated** tier, and both the
`pricesLocked` check and the tier-range check ran *after* the bounds assert.
Consequences: a locked contract reported `410` (price out of bounds) instead of
`447` (prices locked) — so an operator testing whether the lock held got the
wrong answer — and an out-of-range tier fell through `priceBounds()` to the
Common band instead of being rejected.

**Fix.** Check the lock, then the tier, then the bounds.

---

## V7-21 · `policyHash()` committed to nothing that matters — **Critical**

`wrappers/normalization.ts`

The §5.1 commitment is the mechanism by which the project turns *"trust our
signer"* into *"verify our signer"*: publish `policyHash()` on chain, pull
`LockNormalizationPolicy()`, and anyone can check the signer is applying the
ruleset that was frozen.

The payload was `{version, blocked, warn}`. It committed to the confusable
**tables** and to nothing else — not the segmentation rule, not skin tones, not
VS-16, not which codepoints are emoji. Proven by the sharpest possible test:

```
V6 policyHash = fba0f3ec…dc96
V7 policyHash = fba0f3ec…dc96     IDENTICAL
V6 accepts 🚀‍🚀🌈 (ZWJ impostor): true   | V7: false
V6 accepts A⃣D⃣I⃣D⃣A⃣S⃣          : true   | V7: false
```

The V7 rewrite changed *which names exist* and did not move the hash by one bit.
A signer silently reverted to the old segmentation would verify perfectly against
a **locked** on-chain commitment.

The inverse was also wrong: adding a purely advisory WARN pair — front-end
display data that changes no name's validity — **did** move the hash. So cosmetic
UI edits were frozen one-way while the rules that decide validity were not.

**Fix.** The payload now covers exactly what is normative — the rule set, the
segmentation model, and `emojiTableFingerprint()` (the accepted codepoint set) —
and deliberately **excludes** `WARN_CONFUSABLE_GROUPS`, because freezing advisory
data one-way would block adding a warning for a newly-noticed look-alike, which
is a safety regression rather than a commitment. Pinned in
`tests/V7Namespace.spec.ts`.

---

## V7-1b · The V7-1 fix was incomplete — **High**

`contracts/emoji_nft_item.tolk` · `contracts/emoji_registrar_v4.tolk`

Worth recording as its own finding because it is a lesson about the *shape* of
the first fix.

V7-1 added `SEND_MODE_IGNORE_ERRORS` to the resolver fan-out so an underfunded
push would be skipped instead of aborting the action phase and reverting the
registry write. That was the right direction — losing one resolver's view is
recoverable, losing the registry write is not — but on its own it converted a
**loud** failure into a **silent partial** one.

Reproduced on the patched build: at `MAX_RESOLVERS = 8`, a legitimate sale funded
at the item's own asserted minimum left **6 of 8 resolvers still answering with
the SELLER**, still serving the seller's wallet record, with the transaction
returning exit 0 and nothing recorded anywhere.

The root cause was an inconsistency between two constants in two different
contracts: the item's `NOTIFY_VALUE` floor funded **one** resolver while
`MAX_RESOLVERS` permitted **eight**. `IGNORE_ERRORS` is only an improvement if
the funded path is actually funded.

**Fix.** Make the floor and the cap agree: `MAX_RESOLVERS` 8 → **3** (the stated
design case — "v2 and a future v3 in parallel"), and the item's `NOTIFY_VALUE`
floor 0.06 → **0.16 GRAM**, sized to fund a full three-resolver fan-out across
all three hops. `IGNORE_ERRORS` stays as the backstop it should always have been.

**Interface change:** the minimum NFT transfer value rises to
`forwardTonAmount + 0.21 GRAM`. Documented, and the affected tests updated.

---

## V7-22 · Unbounded resolver category count — **High**

`contracts/emoji_resolver_v2.tolk`

V7-5 bounded the size of each record and stopped there. The **number of
categories per name** was still unbounded, so the storage-exhaustion vector
survived the fix in a cheaper form: register the lowest tier (1.5 GRAM), then
write max-size records under fresh categories at ~0.002 GRAM each. Roughly 10,900
writes — about **21 GRAM** — fills the shared resolver's account state
(`max_acc_state_cells` = 65,536).

Past that, every `SyncNameOwner` for a **new** name fails in the action phase with
code 50 — and the registrar sends that fan-out `NoBounce`, fire-and-forget. So the
registration succeeds, the name simply never resolves, and nobody is notified.

**Fix.** `MAX_CATEGORIES_PER_NAME = 8`, tracked by a `recordCount` field so the
bound costs no dict walk. Overwriting an existing category is always allowed (it
grows nothing) and deleting frees the slot — both asserted.

---

## V7-18b · V7-18's guard made a deploy slip permanent — **Medium**

`contracts/emoji_registrar_v4.tolk` · `SetNftCollection`

A regression introduced by V7-18's own fix, caught by the fan-out. Gating
`SetNftCollection` on `totalNames == 0` closed the steal-any-name path but also
meant that if a single name was registered *before* the collection was wired —
which is exactly the deploy order `tests/_fixture.ts` uses — the NFT layer could
**never** be attached. No heal exists: `ResyncOwner` needs an item that can never
be minted.

**Fix.** `assert(cfg.nftCollection == null || totalNames == 0)` — always allow the
first wiring, never allow repointing a live collection. Both properties tested.

---

## V7-23 / V7-24 · Drift detector half-pinned; the signer's module did not compile — **Medium**

`tests/V7Namespace.spec.ts` · `tsconfig.json`

`emojiTableFingerprint()` returns a count **and** a SHA-256, and V7 asserted only
the count — so an ICU bump that adds two emoji and drops two would leave it at
1400 and pass CI, silently shifting the namespace after
`LockNormalizationPolicy()`. Now both are asserted.

Separately, `wrappers/normalization.ts` did not compile under the repo's own
`tsconfig.json` (`TS1501`: `\p{RGI_Emoji}` needs an ES2024 target), and there was
no `typecheck` script, so CI never saw it. The signer is *required* to import this
exact module; the likely field fix under deploy pressure is to copy and edit it,
which is the "two copies will drift" outcome the module itself warns against.
Fixed: target ES2024, `npm run typecheck` added, and three genuine duplicate-key
bugs it surfaced in the existing test suite fixed along the way.

---

## V7-25 · VS-16 stripping left 206 emoji unpinned — **High**

`wrappers/normalization.ts` · §5.1 rule 2

Rule 2 stripped VS-16 to make `⚡` and `⚡️` the same name. Collapsing them is
right; **stripping** was the wrong direction to collapse in.

UTS-51 lets a renderer draw a bare text-presentation base in its **monochrome
text form**. Stripping meant 206 of the ~1,360 registrable emoji were stored
without the selector that requests emoji presentation — so the stored name did
not determine its own appearance. Two users could see materially different
glyphs for the same registered name, decided by their font stack. In a namespace
whose whole premise is that the name you see is the name you pay, appearance is
not a cosmetic property.

**Fix.** Canonicalise **to** the VS-16-bearing form: strip every selector, then
re-insert exactly where emoji presentation must be requested. Same
multiplicity-1 guarantee — `❤🚀` and `❤️🚀` still hash identically — and the name
now pins its own rendering. Costs 3 bytes per affected emoji; the worst realistic
name is unchanged at 100 of the 111-byte budget, because the binding case is
ZWJ-heavy and gains nothing.

**One trap this opened, and closed.** `BLOCKED_GROUPS` is written in bare form
while clusters now carry VS-16, so the confusable lookup had to be made
selector-insensitive. Without that, `♥`, `☹` and every other text-presentation
variant would have silently stopped being blocked — a security regression hidden
inside a rendering fix. Both directions are asserted in `tests/V7Namespace.spec.ts`.

`policyHash()` moved `7d84bbc2…` → `be580887…`, and `specVersion` 7 → 8.

**This rewrote every name hash — free today, impossible after the first mainnet
mint.**

---

## Round 4 — three of my own V7 fixes were incomplete

Recorded separately because the lesson is about the *shape* of a fix, not the
bug. Each was found by an adversarial round pointed at the V7 diff itself.

### V7-19b · The timelock fix closed one ordering — **High**

V7-19 added `assert(pendingAdmin == null)` to `SetAdminTimelock`, so the timelock
could not be lowered *after* a nomination. A stolen key simply does it in the
other order: **`SetAdminTimelock(0)` first**, while nothing is pending so the
guard never fires, then nominate, then accept. Measured at **0 elapsed seconds**
— the 48-hour cancel window was still exactly zero.

The durable property is not "don't change it while pending", it is: **raising
the timelock is safe and immediate; lowering it is itself subject to the timelock
currently in force.** A thief can still lower it — they just cannot benefit for
`adminTimelock` seconds, which is precisely the window the honest operator needs.

Implemented with a staged decrease (`pendingTimelock` / `pendingTimelockAt`,
applied lazily). Operational consequence, documented: **an expedited handover now
requires lowering the timelock one timelock-period in advance.** That is the
security property, not a side effect.

### V7-17b · The import bound over-shot by 90 days — **Medium**

V7-17 blocked `AdminImport` with `expiresAt == 0` because the registrar reads 0
as "expired" while the item reads it as "never expires". The sentinel collision
only ever required `!= 0`. Bounding at `> nowTime` also refused every **in-grace**
name — and `docs/MIGRATION_RUNBOOK.md` explicitly instructs the operator to
*"import them with their real expiresAt even if it is in the past … Do not
silently extend them."*

An in-grace name is a live holding with a real owner and a real renewal right.
Refusing it strands the holder and lets a stranger take the name at v5. Now
`impExpiry + GRACE > nowTime`, and a fully-lapsed import gets its own code
(**455**) instead of sharing 453 with "term too long".

### V7-21b · The policy fingerprint covers half the rule — **Medium, OPEN**

V7-21 added `emojiTableFingerprint()` to `policyHash()` so the frozen commitment
would move if the accepted namespace moved. But the fingerprint loops
`for (cp = 0; cp <= 0x10ffff; cp++)` — **single codepoints only**. The RGI rule
also admits flag pairs, keycaps, tag sequences and ZWJ sequences, and none are
enumerated. Proven: with the ZWJ sequences removed from the rule, `👨‍👩‍👧`
flips from valid to rejected and **both the fingerprint and `policyHash()` are
byte-identical**.

That is the exact defect V7-21 was written to close, surviving inside V7-21's own
fix. **Left open deliberately** — the right fix is to ship the RGI table as repo
data and fingerprint the file rather than the runtime, which is the same change
V7-4 already recommends and should be done once, properly, before the freeze.

---

## Round 4 — external validation with TSA

`espritoxyz/ton-ai-audit-skill` (TSA — the TON Symbolic Analyzer) was run against
the compiled contracts. **It applies to this project even though the sources are
Tolk**, because TSA analyses the compiled BoC: it read our output and extracted
the real opcode set unaided.

**The interpretation matters more than the raw count.** TSA explores `c4`
symbolically, so a run without realistic storage reports states no execution can
reach:

| registrar run | results |
|---|---|
| unconstrained storage | **4,810** (4,156 cell-underflow, 576 user-defined, 78 integer-out-of-range) |
| **realistic storage (`-d`)** | **2** |

All 78 `integer-out-of-range` findings were artifacts of an unconstrained
`totalRevenue` near 2^128. **A TSA run without `-d` is a smoke test, not an
audit** — reproducible via `scripts/tsa-audit.sh`, which passes real storage.

TSA did surface one genuine defect the three prior rounds missed (**V7-26**):
`isEmpty()` is `SEMPTY` — no bits *and* no refs — so a body with a stray
reference and zero data bits slipped past the guard and underflowed on the opcode
read. Three contracts had it; the registrar always used the stricter bit-count
guard. Beyond the opaque exit 9, it meant a legitimate **plain-GRAM top-up sent
with a stray ref was rejected**, which matters most for an item near its rent
floor.

Honest note: fixing V7-26 did **not** reduce TSA's cell-underflow count. Those
come from *truncated* bodies reaching the opcode decoder — a class that changes
no state, costs the contract nothing, and is present in every TON contract that
parses a body, including the reference implementations.

Not run here: the `drain-check`, `replay-attack` and `bounce-check` custom
checkers need `func`/`fift` locally, which this environment could not fetch.
**`drain-check` is the one worth running before mainnet**, because the registrar
custodies auction bids.

---

## V7-27 · The moon block was partitioned against its own purpose — **Medium**

`contracts/emoji_registrar_v4.tolk` · `wrappers/normalization.ts`

The moon family is three **mirror pairs** by lit area: crescents 🌒/🌘, halves
🌓/🌗, gibbous 🌔/🌖. The block kept **both crescents** — a pure reflection pair,
the most confusable relationship in the set — and removed four phases that are
plainly distinguishable from one another. Two independent audit passes reached
this by different routes.

**Fix.** Keep one moon per lit-area level (🌑 🌒 🌓 🌔 🌕) and block the mirrored
waning half (🌖 🌗 🌘 = U+1F316..18). Every blocked emoji is now the exact
reflection of a surviving one, which is as close to indistinguishable as this
family gets — consistent with the project's rule that only genuinely
indistinguishable forms are blocked outright, while colour and direction
differences stay registrable and get detection instead.

Strictly better on all three axes:

| | before | after |
|---|---|---|
| Mirror pair among survivors | 🌒/🌘 — **yes** | **none** |
| Emoji blocked | 4 | **3** |
| Emoji recovered into the namespace | — | **🌓 🌔** |
| TVM byte ranges | 2 | **1** |
| Blocked variants total | 38 | **37** (10 classes) |

`policyHash()` moved again, as it must.

---

## V7-27b · The scan verifier had its own copy of the rule, and it had drifted — **Medium**

`verify-scan.mjs`

`npm run verify:scan` is the project's independent check that the TVM byte scan
blocks exactly what the policy says. It reimplemented the byte ranges **as a
second hardcoded copy**. When V7-27 repartitioned the moons in the contract, the
verifier still enforced the old ranges and reported the corrected contract as
having **1 MISS and 2 FALSE POSITIVES**.

A verifier that can disagree with the thing it verifies is worse than no
verifier, because a green run is trusted. And it is the same duplicated-ruleset
failure this codebase keeps producing.

**Fix.** The verifier now **lifts the clauses out of `assertCanonicalName`
itself** — balanced-paren extraction of every
`if (<cond>) { throw ERR_CONFUSABLE_VARIANT; }`, evaluated directly, since the
conditions are plain integer comparisons in both Tolk and JS. There is no second
copy left to drift. Result after the fix: 37/37 blocked variants rejected, 10/10
survivors allowed, no false positives.


---

# Round 6 — ten fresh lenses, and the coverage claim that was not one

Round 5 ran ten independent audit angles over the patched V7 tree and returned
**44 findings**. The six that changed the contracts are written up below; the
rest are triaged in **"Still open"** at the end of this file. Two of them
invalidated a claim this document itself was making, which is recorded first
because it is the most important thing in this round.

## V7-26b · The TSA baseline was measuring almost nothing — **High (process)**

`scripts/tsa-audit.sh` said *"registrar, REAL storage (-d): 2 results"* and this
register presented that as symbolic execution clearing the contract. It cleared
almost none of it, for two independent reasons.

**One — TSA v0.5.3 does not implement `SHA256U`.** `assertCanonicalName` opens
with `s.bitsHash() == nameHash`, which compiles to exactly that instruction, and
it is called near the top of ALL FOUR issuance handlers. TSA logs
`NotImplementedError … dropping the state` and abandons the path. Everything
downstream — pricing, the referral and partner splits, escrow, the mint, the
resolver fan-out — was never symbolically executed.

The proof is a reached-exit-code census rather than an argument. Across 189
results on a live registrar, every exit code whose only throw sites are
downstream of that line is **absent**: 439 `ERR_NAME_BYTES_MISMATCH` (the line
itself), 440 `ERR_SKIN_TONE_BLOCKED`, 428 `ERR_AUCTION_EXISTS`, 402
`ERR_BAD_SIGNATURE`. Codes with a throw site outside the issuance paths are
present. That is the signature of a hard truncation, not a sampling gap.

**Two — the storage was the pristine deploy state.** The `-d` cell came from
`registrarV2StorageCell` at defaults: empty names, empty auctions, no collection,
no resolvers, zero counters. Most branches are unreachable by construction there.
The same command against a registrar carrying real names, a live auction and a
registered resolver returns **189 results, not 2**. The low number was the one
that got written down.

**Fix — both halves, plus the thing neither of them could give us.**

`scripts/tsa-state.ts` (new) drives the real stack in `@ton/sandbox` — three
registrations, an NFT collection, a resolver, and a live singles lot holding a
**500 GRAM custodied bid** — then exports the resulting `c4` verbatim. No more
hand-built storage.

For `SHA256U`, an **audit-only build** replaces the hash binding with nothing.
That is a sound OVER-approximation for a drain search: the attacker gains power
(any bytes for any `nameHash`), so no-drain on the stub implies no-drain on the
shipped contract. It is compiled from a temporary copy and never deployed.

And the check that matters — `drain-check`, *"can anyone withdraw TONs"*, the
one this register previously listed as the single thing it could not run:

| run | contract | states dropped | result |
|---|---|---|---|
| `drain-check` | production | 3 (all at `SHA256U`) | **0** |
| `drain-check` | audit stub | **0** | **0** |
| control (`value > 0` instead of `value > initial_value`) | audit stub | 0 | **1** |

The control line is the point. A 0 from a harness that cannot produce a 1 is
worth nothing, so the predicate was loosened to "did any value at all come back
to the sender" and the same harness fired immediately. The strict 0 is therefore
a real negative: on a sound over-approximation of the contract, with 500 GRAM of
escrow in storage and a 961 GRAM balance, **no message sequence returns more
value to its sender than the sender supplied.**

## V7-28 · The tier was signer testimony, and the singles lock rode on it — **High**

`emojiCount` selects the first-year price, the renewal annuity, whether
`ERR_SINGLE_LOCKED` refuses a public purchase outright, and whether
`MakePermanent` is available. The contract proved the raw bytes hashed to
`nameHash` and then took the tier entirely on faith.

A signer induced to attest `emojiCount = 2` for a ONE-emoji name handed over the
whole singles class — the most valuable inventory in the system, floor 300 GRAM
at auction — at the tier-2 shelf price, and the lock never fired. The other
direction was a 10× underpay: a genuine 2-emoji name attested as 7 registered for
1.5 GRAM instead of 20. Both are permanent — after rotating the signer key,
`AdminMint` refuses the correction with 434 and `AdminImport` with 405.

This contradicted the register's own standing rule, stated in the contract:
*"A compromised signer can no more mint 🙁 than it can mint 👍🏽."*

**The first fix was not enough, and that matters more than the fix.** V7-28
initially bracketed the claim by CODEPOINT count (`codepoints >= emojiCount`).
It killed 🚀-as-2 and nothing else: 🇺🇸 ❤️ 5️⃣ 👨‍👩‍👧‍👦 🏳️‍🌈 👩‍💻 are all single
emoji spanning 2–7 codepoints, and every one still walked past the singles lock.
Bracketing is the wrong shape for the problem.

**Shipped fix.** The byte scan that already runs on every issuance path now
decodes UTF-8 and counts emoji CLUSTERS — VS-16, ZWJ, keycaps, tag sequences and
regional-indicator pairs all continue the current unit — and the contract asserts
`units == emojiCount` exactly. Malformed UTF-8 is refused with 457 rather than
mis-counted. `emojiUnitsOf(rawName)` exposes the same computation as a getter so
the signer and the front end can ask the contract instead of re-deriving it.

Soundness is measured, not claimed. `scripts/segment-reference.ts` is the same
algorithm in TypeScript; `tests/V7TierBinding.spec.ts` proves it returns exactly
`normalizeEmojiName().emojiCount` for all **3,520** accepted units and **14,080**
generated multi-unit names, with **zero** disagreement, and drives 500+ names
through the TVM getter to prove the two implementations never diverge.

## V7-29 · The attestation named the name, but not the contract or the ruleset — **High**

Two properties fell out of one omission.

**Cross-deployment replay.** Any registrar trusting the same signer key accepted
the same signature. Testnet, staging, a v5 successor, a fork, a partner's second
instance — one harvested attestation registered the same name on all of them.
This is exactly what `subwallet_id` exists for in telemint and in every TON
wallet, and the registrar had no equivalent. Proven against a real second
deployment, not argued: same key, same name, both mints succeeded.

**The policy lock was decorative.** `normalizationPolicyHash` is published and
one-way lockable, and the contract says it *"publishes — and can permanently
FREEZE — which ruleset the signer is authorised to apply"*. Nothing consumed it.
A signature produced under policy v1 still minted after the admin had published
v2 **and locked it**.

**Fix.** `attestationHash` now carries a domain cell — a 32-bit tag, the
registrar's own address, and the live `normalizationPolicyHash`. Changing the
policy is now a revocation of every outstanding attestation, which is what a
freeze was always supposed to mean.

## V7-30 · `UpdateSigner` collapsed the admin/signer two-of-two — **Medium (admin)**

This register's threat model *"explicitly includes a compromised admin key and a
compromised signer key"* — two keys, two events. `UpdateSigner` was instant and
admin-only, so an admin could install a key it generated itself and use it in the
next message. Every "the signer must also attest this" control reduced to "the
admin says so". Admin *transfer* already sat behind a 48-hour timelock; the power
to become the signer did not.

**Fix.** Rotation is staged behind the same `adminTimelock`
(`UpdateSigner` → wait → `ApplySigner`, permissionless, plus admin
`CancelSigner`), and the incoming key must sign
`H(0x454E5302 ‖ registrar ‖ newKey)` to prove possession. The proof is not theatre
against the admin, who can generate a key; it exists because rotating to a key
nobody holds disables every issuance path permanently, and this is the one
message where a typo is unrecoverable. The zero key is refused outright.

**The trade-off, stated plainly.** Emergency rotation of a compromised signer now
takes `adminTimelock` instead of one block. That cost is much smaller than it was
before V7-28 and V7-29: a hostile signer can no longer lie about a tier, cannot
replay onto another deployment, and its attestations die on a policy change.

## V7-31 · Every name ever minted carried an unfetchable metadata URI — **High**

Two exported functions were both called `snakeCell`:
`EmojiRegistrarV4.ts` prepends the TEP-64 `0x00` ContentData tag,
`EmojiNft.ts` does not. Every issuance path passed the **first** as the item's
individual content, and `get_nft_content` concatenates that straight onto the
base URI. Probed against a real registration through the real collection:

```
individual content : 00 F09F9A80 F09F8C99          <- 0x00 tag + UTF-8 of 🚀🌙
URI                : "\u0000https://emojiverse.example/item/\u0000🚀🌙"
contains NUL       : true
```

A raw NUL at the front of the path and another in the middle of it. No
marketplace can fetch that, and it is written into the item at mint time where
nothing can edit it. The one test covering `get_nft_content` built BOTH halves
with the NFT-layer builder and never went through the registrar, so it passed.

`collectionContent` had the sibling defect: it is returned verbatim by
`get_collection_data` and nothing ever gave it the offchain tag — the fixture
produced `0x00` (the ONCHAIN dictionary tag, so a conformant parser tries to read
a Hashmap out of ASCII) and the deploy script produced `0x68`, which is no tag.

**Fix.** Role-named builders replace the collision: `uriSuffixCell` (raw bytes,
per item), `offchainContentCell` (`0x01` + uri, for `collectionContent`) and
`uriPrefixCell` (raw, for `commonContent` — the collection adds the tag itself,
and that asymmetry is exactly what got confused).

A TypeScript naming collision should not be able to corrupt on-chain metadata
permanently, so the chain checks it too: `assertUriSuffix` requires one cell,
non-empty, every byte `>= 0x21` and not DEL. That rejects NUL, every control
byte and the space, while leaving UTF-8 alone — so names stay readable in the
URI. Percent-encoding is the front end's job when it builds the fetch URL; a NUL
is nobody's. `tests/V7Metadata.spec.ts` asserts on the URI a marketplace would
actually receive, after a real registration.

## V7-32 · The signer's own module enforced neither length bound — **Medium**

`wrappers/normalization.ts` is documented as *"the single source of truth for
what is a valid emoji name"* and V7-24 established that the signer must import
it. It had no length check of any kind, while the registrar has two immutable
ones: `MAX_NAME_BYTES = 111` (derived from TEP-81's 127-byte cap on the whole
internal domain representation) and `MAX_EMOJI_COUNT = 7`.

The gap was created by V7-25 itself. Canonicalising TO the VS-16-bearing form
adds 3 bytes per non-`Emoji_Presentation` codepoint, and for eight accepted emoji
that takes one cluster from 10–11 bytes to 16–17:
👁️‍🗨️ 11→17, and 🕵️‍♂️ 🕵️‍♀️ 🏌️‍♂️ 🏌️‍♀️ 🏋️‍♂️ 🏋️‍♀️ 🏳️‍⚧️ each 10→16. Seven of any of
those measures 112–119 bytes against a cap of 111. The signer attested them
happily; the registrar refused them with 451, after the buyer had paid to commit.

**This register's V7-25 write-up claimed "the worst realistic name is unchanged
at 100 of the 111-byte budget". That was false.** The test backing it
(`V7Namespace.spec.ts`, "the byte budget still holds at the worst realistic
name") was a four-name hand-picked sample that excluded every affected class and
capped two of them at four emoji rather than the tier maximum of seven. It
asserted a sample and was read as a bound.

**Fix.** `normalizeEmojiName` now returns `too_long` / `too_many_emoji`, and the
replacement test is exhaustive over the accepted set: for every accepted emoji,
either seven of it fits the budget or the normalizer refuses it.

## V7-33 · The timelock getters reported the value that was not going to apply — **Medium**

V7-19b made a DECREASE of `adminTimelock` wait out the OLD timelock, so between
staging and maturity the stored field and the effective one differ.
`adminTimelock()` and `adminTransferReadyAt()` both read the stored field. An
operator watching for a hostile takeover after an admin had staged 48h→1h was
told it completes about 47 hours later than it does. A timelock is worth exactly
what the alarm on it is worth.

**Fix.** Both getters resolve the effective value, and three getters were added
for state that existed but could not be read: `pendingAdminTimelock()`,
`pendingSigner()` — V7-30's stated rationale is that the staged key is public for
the whole window, which required it to be readable — and `syncNonceOf()`, the
value F-12's stale-sync guard actually keys on.

---

## Verified clean

Hypotheses that were tested and did **not** hold up. Recorded because a
well-evidenced negative is worth as much as a finding.

- **Auction escrow invariant.** Twelve escalating bids across two bidders on a
  deliberately thin contract: `balance − totalEscrowedBids` stayed above
  `MIN_STORAGE` throughout. The per-bid gas drift I predicted is real but far too
  small to matter at any plausible bid count.
- **TVM confusable and skin-tone byte scan.** Full differential against
  `BLOCKED_GROUPS`: all 37 blocked emoji across 10 classes (V7-27 repartitioned
  the moons) are matched exactly by
  the byte ranges, every designated survivor is untouched, and the count is
  correct. The 4-byte window's `0xF0`/`0x9F` and 3-byte `0xE2` discriminators
  cannot produce a false positive, because `0xF0` and `0xE2` can never appear as
  UTF-8 continuation bytes — the design is sound, and the "a compromised signer
  cannot mint 🙁" claim holds.
- **TVM get-method id collisions.** Independently recomputed crc16-XMODEM ids for
  all **61** get methods across all six contracts: no collisions, no clashes with
  reserved ids.
- **Item address derivation.** `ItemInitState` (collection), `ItemStorage` (item)
  and `itemInitStateCell` (wrapper) match field-for-field and in order.
- **Name theft via the ownership chain.** Traced every write path to
  `st.names[].owner`. The item → collection → registrar chain authenticates by
  derived address at each hop, `ResyncOwner` can only ever re-assert the item's
  true owner, and a rogue item deployed at any other address fails the
  collection's check. No non-privileged path to another party's name.


---

# Round 7 — the collection and the resolver

Round 6 closed with a stated conclusion: *"the collection and the resolver have
not been hardened the way the registrar has — this is now the largest
concentration of remaining risk."* This round went there.

Twenty findings, all reproduced against the compiled contracts in the sandbox,
all fixed. **606 tests, 39 suites.** The two that matter most in the first half
were both reachable with a single message from the collection admin, and both
were **permanent**. The one that matters most in the second half needed no
special access at all: R7-13 was a standing discount on the list price available
to anyone with two wallets.

New hashes — the collection address must be re-mined, and every item address
derives from it:

| Contract | Round 6 | Round 7 (final) |
|---|---|---|
| `emoji_nft_collection` | `E2EA137D02FF2FDF` | `2FBE2C6ED0D326D6` |
| `emoji_nft_item` | `431909F9BC427D44` | `CE3DE1F68A52A34A` |
| `emoji_resolver_v2` | `AC3086803246345F` | `02157A1A024D71F1` |
| `emoji_registrar_v4` | `1057174AAE65B9BC` | `F5D4D0AA207C59E5` |

The registrar moved too, which it had not at the mid-round mark: R7-1 was closed
by changing a constant in it rather than by adding code to the resolver, and
R7-13 and R7-17 then changed its logic.

## How the second half of the round was run

R7-2 … R7-12 came from reading the contracts. R7-13 … R7-20 came from a
**coverage sweep first**: enumerate every message handler and every get method
across the four contracts, then ask which are reachable from TypeScript at all,
which are reached only by a happy-path test, and which have no test whatsoever.

That inverted question found things reading did not, because the gaps were in the
*test harness* rather than in the contracts:

- `updateExpiryBody` built the **collection's** layout for an opcode the **item**
  also accepts under a different shape. Every call site aimed at the collection,
  so the item's `ERR_NOT_COLLECTION` guard — the only thing between a stranger
  and an arbitrary expiry write — had never been attacked, and an ad-hoc attempt
  would have failed for the wrong reason and read as a pass.
- Every referral test used **one wallet** for payer, recipient and referrer. The
  exploit in R7-13 is a two-wallet arrangement, and no single-wallet test can see
  it.
- Every multi-resolver test registered plain **treasury wallets** as the extra
  resolvers. A wallet accepts any message and answers no get method, so those
  tests could prove N messages were sent and could not prove any resolver ended
  up holding the right state — or notice one holding the wrong state.
- `stack(8)` in `V7Contracts.spec.ts` swallowed the `454`s from a
  `MAX_RESOLVERS` of 3, so a test titled "1, 2, 4 and 8 resolvers" ran 1, 2, 3, 3.

The lesson is worth recording because it generalises: a green suite measures the
questions someone thought to ask. Enumerating the surface first is what turns up
the questions nobody asked.

## R7-13 · A referral could be paid to the person paying — **High**

The referral cut is meant for a third party who brought a buyer. It was enforced
with one comparison, against `parties.newOwner`:

```tolk
if (refWc == BASECHAIN && referrerHash != 0 && referrerHash != buyerHash) {
```

But `newOwner` is a free field in the reveal. The commitment binds the **sender**:

```tolk
val cmt = commitmentHash(msg.nameHash, msg.salt, in.senderAddress);
```

So payer and recipient are independent values and only the second was checked.
One person with two wallets pays from A, delivers to B, names A as the referrer —
two distinct addresses, guard satisfied, cut paid. The money lands back on the
wallet that spent it, because `refundExcess` also targets the sender, so it is
not even a round trip.

**Measured, on a 20 GRAM name:**

| Rate | List price | Actually paid |
|---|---|---|
| 5% default | 20 GRAM | **19.22 GRAM** |
| 33% KOL ceiling | 20 GRAM | **13.62 GRAM** |

Not a griefing cost — a standing discount available to anyone, on every
registration, forever, with `traction()` under-reporting revenue by the same
amount. The KOL case is worse than it looks: `SetReferrerRate` is an admin op, so
an address legitimately granted the ceiling rate for real referral work can turn
it inward and buy the namespace at a third off.

**Fix.** Check the payer too. The payer is the one identity in a reveal that
cannot be chosen freely at reveal time, which is exactly what makes it the right
thing to check:

```tolk
&& referrerHash != buyerHash && referrerHash != payerHash
```

A genuine gift — three distinct parties — still pays out, and there is a test for
that, because a fix that broke gifting would be a worse bug than the one it
closed.

## R7-14 · TEP-62 conformance was assumed, not tested — **Medium**

`transferBody` omitted TEP-62's `(Either Cell ^Cell)` prefix bit on
`forward_payload` and could not set `custom_payload` at all. The contract parses
the tail as `RemainingBitsAndRefs`, so it accepted the malformed body and nothing
broke — which is precisely why nobody noticed that **the shape a real Getgems or
Tonkeeper transfer carries had never been run through this contract**.

Fixed in the wrapper (`conformant` defaults to true; the legacy shape is kept
behind a flag and still tested, so no existing integrator breaks). Also added:
`itemUpdateExpiryBody` and `initOrReassignBody`, so the item's own authorization
guards can be attacked directly rather than only transitively.

The new suite additionally pins the branches nothing had asserted: that
`ownership_assigned` is **absent** when `forwardTonAmount == 0`, that `excesses`
is **absent** when there is no response destination, that the relay saturates at
`NOTIFY_MAX` rather than scaling forever, and that `excesses` uses
`CARRY_ALL_BALANCE` over a reserve — so any balance the item ever accumulated
leaves with the next transfer that names a response destination. That last one is
worth knowing before topping an item up.

## R7-15 · The collection constructor accepted what its setters refuse — **Medium**

R7-6 and R7-7 bounded royalty and `commonContent` on the two admin ops that
change them. Neither bound applies at **construction** — the contract reads its
genesis storage verbatim — so both rejected states were still reachable by
deploying into them:

- a `commonContent` carrying any ref makes every name in the collection resolve
  to the same metadata, collection-wide, with no `SETCODE`
- a 100% royalty is refused by `SetRoyalty` and was accepted by the constructor

A bad `SetContent` can be repaired by another `SetContent`. A bad genesis cannot
be repaired at all, so this is the more dangerous of the two doors. Enforced in
`collectionStorageCell`, which is the only place it can be enforced.

## R7-16 · The multi-resolver evidence was weaker than it read — **Medium (evidence)**

Three separate problems, all in the tests rather than the contracts:

1. `stack(8)` ignored `AddResolver`'s exit code against a `MAX_RESOLVERS` of 3,
   so "holds at 1, 2, 4 and 8 resolvers" ran 1, 2, 3, 3. The helper now throws on
   a non-zero exit and the sizes match the contract.
2. The extra "resolvers" were treasury wallets. `tests/R7ResolverFanout.spec.ts`
   deploys three real ones and asserts all three agree with the registry after
   registration, renewal and transfer.
3. **O-5 and O-6 are now executable tests rather than prose.** They assert the
   current, known-incomplete behaviour on purpose: a late-added resolver is empty
   and neither renewal nor `MakePermanent` fills it (a sale does, for that one
   name; `ResyncOwner` does, one paid message per name); a removed resolver keeps
   answering with the last owner it saw and nothing tells it to stop. Operators
   plan around these, so an undocumented change to them would be worse than the
   gap. If backfill or teardown is ever implemented, these fail loudly and the
   docs get updated in the same commit.

One mercy worth recording, found while writing them: a retired resolver
replicates `expiresAt` and refuses to answer past expiry + grace, so it goes
quiet on its own once the last term it saw runs out. O-6's damage is bounded to
one term.

## R7-17 · Partner payouts had no workchain guard — **Medium**

F-11 blocks a non-basechain **referrer** because payouts use
`PAY_FEES_SEPARATELY` — the contract covers the forward fee — and a masterchain
destination costs roughly 25× a basechain one.

`payPartner` has the identical send mode, fires on the identical events, and had
no such check. `opsBudgetRegister` reserves `MAX_PARTNERS × 0.002 GRAM` per sale;
a single masterchain forward exceeds that, so four of them overdraw the reserve on
every registration, renewal, permanent upgrade and auction settlement — paid out
of contract balance, silently, because the send is also `IGNORE_ERRORS`.

A partner address is admin-set rather than attacker-supplied, so this is a
footgun rather than an exploit. Still worth refusing: the failure mode is an
unexplained balance drift, not an error anyone would notice. Now exit **461**.

`feeDestination` deliberately keeps **no** such restriction — `WithdrawFees` sends
with `IGNORE_ERRORS` only, so that forward fee comes out of the withdrawn amount
and is the admin's own cost.

## R7-18 · The minimum-value asserts were decorative — **Low**

Every existing test over-funds by a wide margin, so the guards a real front end
sits exactly on top of had never been exercised at their boundary. Now tested at
±1 nanoton for registration, renewal and transfer, including that a refused
renewal extends nothing and pockets nothing.

The suite also pins the **send-mode asymmetry**, which is an integration fact
rather than a bug and had never been written down:

| Path | Mode | Who pays the forward fee |
|---|---|---|
| referral + partner payouts | `PAY_FEES_SEPARATELY` | the contract — the recipient gets the exact figure |
| refunds + withdrawals | `IGNORE_ERRORS` only | the recipient — "withdraw 5" means five *leaves* |

An admin sweeping an exact `freeBalance()` must expect the second shape.

## R7-19 · Invariants under a randomised walk — **new coverage**

`tests/R7Invariants.spec.ts` drives a seeded pseudo-random walk through the whole
action space — register, renew, transfer, resync, write a record, jump the clock
— and re-checks ten global properties after **every single action**. Seeds are
fixed constants and every action is logged, so a failure is exactly reproducible
from the seed in the message.

The properties are stated as promises to a user, not as internal checks: the
contract always holds at least what it owes bidders; `freeBalance()` never counts
a stake as income; a name is available exactly when unregistered or lapsed past
grace; permanence is one-way; the resolver never answers past expiry + grace;
where it answers it agrees with the registry; the NFT and the registry name the
same owner for a live name; the sync nonce never decreases; a live term is
extend-only; item and registry expiry agree.

A deep sweep of **24 seeds × 70 actions (1,680 random operations)** found no
violations. The committed suite runs four seeds to keep CI honest without making
it slow, plus a meta-test asserting the walk actually reaches interesting states —
a fuzz suite that silently stops exercising anything still reports green.

## R7-20 · Handlers and getters with nothing pointed at them — **Low**

- **`DeleteName`** on the resolver is emitted by no contract. It is a spare part
  for a future registrar and one line from being a way to erase a name.
  Characterised rather than removed: in a contract with no `SETCODE`,
  unreachable-and-tested is a documented capability while
  unreachable-and-untested is a liability.
- **`RemovePartner` / `RemoveReferrerRate`** were only ever driven as the admin,
  so the authorization line had never run. Deleting either guard would have left
  the whole suite green while letting anyone strip a partner of their revenue
  share.
- **`version()` and `registrar()`** on the resolver had no reader. `registrar()`
  now has to agree with `handover()` — two getters over the same slot, and every
  handover test read only the second.

## Exit codes are now identical across contracts

R7-8 and R7-11 are the same mechanism implemented on both the collection and the
resolver, and the two contracts had numbered them differently — the resolver was
dense from 409, the collection had an extra code at 409 and started at 410. A
wallet mapping an exit code to a human message would have shown the wrong text
for whichever contract it guessed wrong.

The resolver now **skips 409** so the four shared codes line up exactly:

| Code | Meaning | Both contracts |
|---|---|---|
| 410 | zero address refused (R7-8) | ✅ |
| 411 | accept/apply before the timelock elapsed (R7-11) | ✅ |
| 412 | nothing staged (R7-11) | ✅ |
| 413 | only the nominee may accept (R7-11) | ✅ |

A numbering gap costs nothing. Two contracts disagreeing about what `411` means
costs an integrator a support ticket per occurrence, forever.

## R7-2 · `expiresAt == 0` was a permanent reassignment lock — **Critical**

The item treats `expiresAt == 0` as the never-expires sentinel, so
`isWithinGrace()` returns true for it forever. The reassignment guard read

```tolk
assert(storage.isReserved || !storage.isWithinGrace()) throw ERR_STILL_VALID;
```

so an item carrying `(expiresAt == 0, isReserved == false)` failed that assert on
**every** future reassignment, by everyone, permanently. Measured: exit 411 on
every attempt, from the registrar, from the collection admin, with every flag
combination, and still 411 ten years later.

**As an attack.** Wait for a name to lapse past grace, send one collection `Mint`
naming yourself, and the item is yours for good. The registry still reports the
name available, so the next buyer pays the registrar in full and is recorded as
the owner — while the NFT, the object marketplaces actually trade, stays with the
attacker, who can still sell it. Confirmed end to end.

**As a footgun, which is worse.** The documented foundation-seeding path is
`(expiresAt 0, isReserved TRUE)` and is correctly recoverable. The
permanent-brick state is that same operation with **one boolean flipped**.

V7-9 found and fixed the exact mirror of this one handler below, in
`UpdateExpiry`, where the same sentinel made an extend-only guard
unconditionally true. The sentinel needed the same treatment here.

## R7-4 · `Mint` could pre-seize any name that had never been sold — **Critical**

The reassign guard only runs once an item **has** an owner. A `Mint` onto a
never-minted `nameHash` is therefore completely unguarded, and `Mint` accepts the
admin as a sender and forwards an attacker-chosen `expiresAt` verbatim. One
message per name — before launch, when no name has been sold — writes
`0xFFFFFFFF` and seizes it permanently. Nothing is observable: the registrar
reports the name unregistered and available the whole time.

R7-3 had bounded `UpdateExpiryReq` and left this door open, which was the more
dangerous of the two.

**Fix.** Both doors now carry the registrar's own bound: 10 years plus grace, and
the permanent sentinel **only from the minter**. The registrar writes the
sentinel when a single is upgraded to a permanent term, and that upgrade is
gated, priced and irreversible on its side; the admin's `Mint` exists to seed
foundation items and has no business minting a permanent term. Without that
split the bound is decorative — the attack just uses `0xFFFFFFFF`.

## R7-10 · The item's replica outranked the registrar's record — **High**

R7-3 and R7-4 bounded what can be written into the item's expiry. That shrank the
damage without removing the class: an item pinned to `now + 10 years` still
refuses reassignment for ten years while the registry record it mirrors lapses in
one. Every re-registration in between takes the buyer's money at the registrar
and fails to deliver the NFT.

The item was treating its own **replica** of the term as authoritative over the
registrar's **record** — and the replica is writable by a different key.

**Fix.** The registrar only mints after its own `assertAvailableForIssue()` has
passed, so on "may this name be issued to someone new" it is the authority and
the item is not. A mint originating at the minter now carries that ruling and the
item defers to it. Admin-originated mints do not, and keep the conservative clock
check.

**What this gives up, stated plainly.** The item no longer second-guesses a
*compromised registrar*. That is a real loss and a small one: a registrar able to
mint arbitrarily can already re-issue any name in the registry, so the guard only
ever preserved the NFT half of a name already lost. Against that, it was handing
a separate key a permanent, unrepairable divorce.

## R7-5 · `isReserved` could be flipped on an item somebody already owned — **High**

`isReserved` does two things at once: it makes the item permanently
**non-transferable** (`AskTransfer` throws 403) and it acts as an unconditional
reassignment licence in the guard above. Flipping it on a live item took the
owner's asset out of the market *and* handed the collection admin a standing
right to re-take it — while the registrar still recorded them as owner and still
charged them to renew it.

**Fix.** The flag exists to seed foundation singles, which is a first-mint
operation. It is now pinned at first init. The mid-life flip had no legitimate
use.

## R7-6 · A 100% royalty was accepted — **Medium**

`assertRoyaltyValid` required only `numerator <= denominator`, so `10000/10000`
to an arbitrary address was valid and took effect on the next block. TEP-66
`royalty_params` is what every TON marketplace reads to split a secondary sale:
the seller sees a completed sale and no money.

**Fix.** Bounded to 30% in basis points, so `1/1`, `100/100` and `10000/10000`
are all caught by one line. 30% mirrors the registrar's existing
`PARTNER_BPS_CEIL` rather than inventing a new limit.

## R7-7 · `SetContent` could brick metadata for the entire collection — **Medium**

`get_nft_content` builds `storeUint(0x01, 8) . storeSlice(commonContent) .
storeRef(individual)`, and `storeSlice` copies **refs** as well as bits. A
`commonContent` root carrying 4 refs overflows to 5; one carrying 1023 data bits
leaves no room for the tag. Either way the get method aborts with exit 8 for
**every index in the collection**, since `commonContent` is collection-wide —
names still mint and transfer correctly on chain, but no marketplace can render
any of them. Combined with R7-8 it was permanent.

**Fix.** `commonContent` is bounded to 2 refs and 900 bits. A base URI needs no
refs at all and cannot sensibly approach 1023 bits, so the bound refuses nothing
legitimate.

## R7-8 · The zero address was accepted where it is terminal — **Medium**

`ChangeAdmin` and `SetMinter` on the collection and `ChangeAdmin` and
`SetRegistrar` on the resolver all wrote the new address with no check. The
registrar refuses a zero successor (exit 422); these did not. That turns any of
the corruptions above into a permanent one — corrupt the state, then burn the key
on chain so nobody can ever repair it. `minter` is load-bearing twice over (mint
authority **and** the destination of the ownership relay) and `registrar` is the
resolver's only trust anchor.

**Fix.** Non-zero asserted on all four, using the registrar's own idiom.

## R7-9 · The resolver term could be shortened — **Medium**

`UpdateNameExpiry` wrote any value, including a past one, while the item guards
the same replicated field extend-only *precisely because* shortening is an
ownership-theft primitive — that contract's own words. The two halves of one
field were guarded asymmetrically.

Shortening here does not move ownership, but it stops the name resolving
instantly **and** locks the holder out of `SetRecord`, which requires
`isResolvable()`, so they cannot repair it themselves. One message per name takes
the product down for the targeted set.

**Fix.** Extend-only, with `NEVER_EXPIRES` outranking any real timestamp.

## R7-1 · The resolver is a one-way value sink — **Medium (operational)**

Proven at the bytecode level, not by reading: the resolver contains **zero** send
instructions — no `SENDRAWMSG`, no `SENDMSG`, no `RAWRESERVE`.

That is a strong property in one direction. It means the `drain-check` result
below is structural rather than lucky: a contract that cannot send cannot leak.

It also means nothing can ever come back out. The registrar pays the resolver
`SYNC_VALUE` on every registration and every transfer, and measurement puts the
net accumulation at **0.0397 GRAM per registration** against a real storage cost
of **0.00061 GRAM per name-year** — an endowment of roughly **65 years** of rent
for a name whose maximum possible term is ten.

| Names | Trapped |
|---|---|
| 1,000 | ~40 GRAM |
| 10,000 | ~397 GRAM |
| 32,667 (registry capacity) | ~1,297 GRAM |

Not a vulnerability — nobody can take it, including us. But it is irreversible
and grows with adoption, and there is no `SETCODE`, so it had to be decided
before deploy rather than deferred.

### The decision: right-size the payment, don't add a way out

The framing was "1,300 GRAM trapped versus the resolver's first-ever send path."
That framing was wrong, and noticing why is the whole finding. **The resolver is
not over-full; it is over-paid.** `SYNC_VALUE` was 0.04 GRAM per sync against a
measured requirement two orders of magnitude smaller. Adding a withdrawal op
would have built a drain to remove money the registrar should never have sent.

`SYNC_VALUE` is now **0.012 GRAM** (was 0.04), sized as roughly 20× the storage
rent for a maximum ten-year term plus the message fee — generous enough that no
name can ever run dry, small enough that the surplus stops being interesting.

| | Before | After |
|---|---|---|
| Per-registration accumulation | 0.0397 GRAM | ~0.0117 GRAM |
| Trapped at registry capacity | ~1,297 GRAM | **~383 GRAM** |
| Endowment vs. a 10-year term | ~65 years | ~19 years |
| Resolver send instructions | 0 | **0** |
| Cost to the user, per registration | — | **lower** |

Three things are true at once here, which is why this is the answer rather than a
compromise: the trapped total drops by **70%**, the by-construction "cannot
leak because it cannot send" property is **kept intact**, and users pay **less**.
An admin withdrawal op would have improved exactly one of those and weakened the
strongest security property either contract has.

What remains trapped is a deliberate, bounded, disclosed endowment: ~383 GRAM at
full registry capacity, funding storage for a namespace that cannot outlive it.
Verified by `tests/V7Contracts.spec.ts` (the free-balance test was rewritten to
measure the *reserve* — the old assertion's 0.2 GRAM deposit confound became
comparable to the effect once `SYNC_VALUE` dropped) and `scripts/_r7_rent.ts`.

## R7-11 · Three authority slots were one message from changing hands — **High**

The registrar has run a staged, timelocked admin transfer since V7-19. The
collection and the resolver had not caught up. Three slots changed **instantly**
on a single message:

| Slot | What the holder can do |
|---|---|
| `collection.admin` | rewrite collection-wide metadata, rotate the minter |
| `collection.minter` | the only sender `Mint` accepts, and the destination of the item → registrar ownership relay |
| `resolver.registrar` | rebind **any** name to **any** owner, wipe the real holder's records, change any term |

The third is the sharpest: whoever occupies `resolver.registrar` controls where
every name in the system points, and it was one un-timelocked message away.

**Fix.** All three now stage behind the same fixed **48-hour** delay the
registrar uses — one idiom across all four contracts. Fixed constant, no setter;
an adjustable timelock was the entire subject of V7-19b.

Three asymmetries in the design, each deliberate:

1. **Bootstrap is instant.** A one-way `LockHandover` gates the timelock. Before
   it is pulled, changes apply immediately. Without this, deploy-time wiring —
   standing the contracts up, then pointing them at each other once their
   addresses exist — would take 48 hours with a half-live system in between.
   This was caught by `ResolverSync.spec.ts` failing with exit 402 on the first
   implementation, which is exactly the UX regression it describes.
2. **Lock is one-way.** No op clears it. A contract that can leave timelocked
   mode does not have a timelock. A full admit handover does not clear it either:
   the property survives the people.
3. **The admin successor accepts; the minter/registrar is applied by anyone.** An
   admin is a keyholder and proves control by sending `AcceptAdmin` from the
   nominated address — so a handover to a **typo'd address can never complete**.
   A minter is a contract and cannot send anything, so its apply is
   permissionless; that is safe because only the admin can stage it.

**What this does not buy.** It is not a defence against a stolen admin key on its
own — the thief holds the same cancel and re-stage rights. What it buys is 48
hours of public notice in `handover()` before any authority actually moves, which
is what makes the V7-33 monitoring actionable rather than forensic.

`tests/R7Handover.spec.ts` runs the whole state machine twice, once per contract,
including hourly sampling across the full 48-hour window.

## R7-12 · A departing admin could leave a time bomb for their successor — **Medium**

Found while writing the R7-11 regression tests, in the code R7-11 had just added.

`ApplyMinter` / `ApplyRegistrar` are permissionless once their own timer expires.
So the outgoing admin could stage **both** their successor *and* a change to the
slot that actually holds the power, hand over, and have the second one land 48
hours later — fired by any passer-by, under an admin who never consented to it
and may not have been watching.

```
admin A:  ChangeAdmin(B)  +  SetMinter(M)      <- both staged
          ...48h...
admin B:  AcceptAdmin()                        <- B is now admin
          ...timer for M already expired...
anyone:   ApplyMinter()                        <- M lands. B never approved it.
```

**Fix.** `AcceptAdmin` clears the sibling pending slot on the same contract. The
rule is now one line: **only the sitting admin's own staged changes can
complete.** A genuinely coordinated handover just re-stages after accepting —
which is the party who should be approving it in the first place.

Two lines per contract, no new state, no new op. Scoped tightly: it clears the
sibling slot on the *same* contract and nothing else — the collection and the
resolver are independent authorities and a handover on one must never silently
mutate the other. Tested in both directions.

## V7-21c · `policyHash()` could not see the change it existed to detect — **High**

Carried forward and closed this round.

`policyHash()` is published on chain and permanently frozen by
`LockNormalizationPolicy()`. It folded in `emojiTableFingerprint()`, which
**enumerated the accepted set at runtime** by asking the host's ICU tables and
the installed `unicode-emoji-json`.

That makes the hash a function of the *environment*, not of the *repository*, and
the second consequence is the one that matters:

1. A Node upgrade could move the accepted set and therefore the hash, with no
   change to this repository at all.
2. Worse — a change to the **rule** could leave the hash **byte-identical**,
   because the enumeration was derived from the same predicates the rule uses. A
   rule change that flips 👨‍👩‍👧's validity produced the same hash.

A hash that cannot see the change it exists to detect is worse than no hash,
because it is trusted.

**Fix.** Enumerate once, commit the result as repo data
(`wrappers/emoji-table.json` — 1,359 codepoints, 728 sequences, 32 KB), and
fingerprint **that file**. The chain now commits to a committed artifact.
`scripts/freeze-emoji-table.ts --check` fails CI on drift, wired as the **first**
step of `.github/workflows/ci.yml` so a Unicode move is visible before a green
test run makes the build look fine.

policyHash moved as a result, which proves the fix:

```
before  7370241c…      after  aded9eb4c546bc7027bf06c172320cb67e70111fa84ff27cd38d78ab343717d4
```

## V7-27 revisited · the moon partition — **verified correct, no change**

Two independent audit passes flagged the moon partition as still keeping the
worst mirror pair (🌒/🌘) registrable. Both were reading the pre-V7-27 table.
Re-verified against the shipped code: 🌒 registrable, 🌘 blocked, and each of the
three mirror pairs blocks exactly one member.

Now pinned by `tests/R7NamespacePins.spec.ts`, which asserts the mirror
relationship directly rather than trusting the comment beside the table — because
after `LockNormalizationPolicy()` this is unfixable, and a false report is only
one refactor away from becoming a true one.

## Symbolic execution, with driven storage this time

Round 6 analysed these three with unconstrained storage, which by this project's
own rule is a smoke test and not an audit. `scripts/tsa-state.ts` now exports
driven `c4` for all four contracts from one live stack, and `scripts/tsa-round7.sh`
runs them.

| Contract | Results | Classes |
|---|---|---|
| collection | 50 | 39 cell-underflow, 11 user-defined |
| item | 30 | 19 cell-underflow, 11 user-defined |
| resolver | 35 | 18 cell-underflow, 17 user-defined |

All underflows sit at `LDU`/`PLDU`/`LDGRAMS` — truncated message bodies reaching
the field decoder, the documented universal class. No `integer-out-of-range`, no
new rule ids.

| Drain check | Result | Control |
|---|---|---|
| collection | **0** | **1** — harness live |
| resolver | **0** | **0** — *not applicable*, see R7-1 |

The resolver's control cannot fire because the contract has no send path at all.
That is a **structural** zero, not a clean one, and it is recorded as such.

---

# Still open

Round 6 returned 44 findings across ten lenses. Seven changed the contracts and
are written up above; the rest are recorded here **unfixed**, with why. This
section is the boundary of the audit — anything not listed above or here was not
looked at.

Nothing here is a live theft path in the registrar. The pattern is that the
**registrar** has been hardened over six rounds while the **collection and the
resolver have not**, and that several claims in the docs are ahead of the code.

## Contract-side, recommended before mainnet

> **Round 7 update — O-1 … O-4 are CLOSED.**
>
> *The value-writing half:* both expiry doors are bounded (R7-3, R7-4), the item
> defers to the registrar rather than to its own replica (R7-10), `isReserved` is
> pinned at first mint (R7-5), royalty and content are bounded (R7-6, R7-7), the
> zero address is refused (R7-8) and the resolver term is extend-only (R7-9).
>
> *The handover half:* R7-11 puts `ChangeAdmin`, `SetMinter` and `SetRegistrar`
> on the collection and the resolver behind the registrar's own two-step 48-hour
> standard, with a one-way `LockHandover` so deploy-time wiring stays instant.
> R7-12 then stopped an outgoing admin leaving a staged change that fires under
> their successor. `tests/R7Handover.spec.ts` covers both contracts.
>
> **O-1 ✅ O-2 ✅ O-3 ✅ O-4 ✅.** The rows below are kept **verbatim as written in
> round 6** — they are the record of what was found, not a live list. O-5 … O-16
> remain open and are unchanged.


| # | Where | What | Severity |
|---|---|---|---|
| O-1 | `emoji_nft_collection.tolk` `SetMinter` | One unbounded message repoints the minter. The registrar keeps selling names — buyer charged, `names[]` written, resolvers synced — and the collection refuses every `Mint` with 402. Silent, and the registrar never learns. | High (admin) |
| O-2 | `emoji_nft_collection.tolk` `UpdateExpiryReq` | No upper bound on `newExpiresAt`, and the item's guard is extend-only, so writing `0xFFFFFFFF` to an item is **irreversible even by the honest admin after key recovery**. One message per name permanently divorces the NFT from the registry. | High (admin) |
| O-3 | `emoji_nft_collection.tolk` / `emoji_resolver_v2.tolk` `ChangeAdmin` | One-step, no timelock, no cancel window — while the registrar, which holds strictly less power, has two-step plus 48h. The hardening stopped at the contract that was being audited. | High (admin) |
| O-4 | `emoji_resolver_v2.tolk` `SetRegistrar` | One admin message rebinds the resolver's only authorisation check, after which an arbitrary address can point any name at any wallet. `dnsresolve` is what wallets read to decide where funds go. Invisible to the registrar. | Medium (admin) |
| O-5 | `emoji_registrar_v4.tolk` `AddResolver` | A resolver added after launch starts empty and answers `dnsresolve` with "no such name" for every name registered before it. No backfill op exists, and renewal does not repair it. | High (operability) |
| O-6 | `emoji_registrar_v4.tolk` `RemoveResolver` | A retired resolver keeps its per-name bindings and goes on answering with the **previous owner's wallet** indefinitely. It stops receiving syncs but is never told to stop serving. | High (operability) |
| O-7 | `emoji_nft_collection.tolk` `get_nft_content` | `storeSlice(commonContent)` copies refs, so a base URI longer than one cell yields two refs and a standard snake decoder follows the wrong one — **every** item then resolves to the same metadata. Latent: today's base URIs are short. | High (latent) |
| ~~O-8~~ | `emoji_registrar_v4.tolk` attestation | ~~`sigValidUntil` is bounded only downward; the wrapper the signer imports defaults it to the year 2100.~~ **CLOSED in R14 batch 1 (R14B1-16).** `MAX_SIG_WINDOW = 3600` bounds it above on all four signature-verifying paths — `Reveal` refunds, the three admin paths throw 425 — and the wrapper default is now `now + 1800`. Measured before the fix: a signature harvested from a *successful* reveal's public message body re-registered the same name after it lapsed a year later, signer never contacted. | ~~High~~ closed |
| O-9 | `emoji_registrar_v4.tolk` `opsReserve` | The storage-rent obligation is O(names) and monotonic; `freeBalance()` models it as the constant `MIN_STORAGE = 0.05 GRAM`. Correct at 3 names, not at 30,000. | Medium |
| O-10 | `emoji_registrar_v4.tolk` `freeBalance()` | Over-reports by exactly the storage fee the `WithdrawFees` transaction will itself pay — a get method runs with no storage phase, the handler runs after one. So the documented "withdraw exactly `freeBalance()`" procedure reverts with 449. | Low |
| O-11 | `emoji_registrar_v4.tolk` `assertCanonicalName` | A `rawName` whose bit count is not a multiple of 8 trips `SHA256U`'s own precondition and reverts with exit 9 before the assert can produce 439. Publicly reachable, opaque. | Low |
| O-12 | `emoji_registrar_v4.tolk` `LockPrices` | Freezes `priceRegister()` but not `opsBudgetRegister`, which scales with the resolver count — so the admin can still raise what a buyer must attach. Also freezes `permanentPrice` in nominal GRAM forever. | Low |
| O-13 | `emoji_registrar_v4.tolk` | No index getter on `names`, `resolvers` or `auctions`. Every set-wide question — which names expire this week, what is the live resolver set — is unanswerable on chain. | Medium (ops) |
| O-14 | `emoji_nft_item.tolk` | The item implements none of the `.ton` DNS-item read interface, so a domain-aware marketplace renders an expiring lease as a plain collectible, and `get_nft_data` keeps reporting the last owner after the name has lapsed. | Medium (product) |

**O-15 — the design question, not a bug.** V7-18b's guard
(`SetNftCollection` requires `totalNames == 0`) correctly closed the master-key
path, and it also means that from the first registration onward the registrar is
bound to that collection address permanently. If O-1/O-2/O-3 are ever exploited,
or the collection is simply bricked, there is no severance. Closing O-1..O-3
matters more because of this, not less.

**O-16 — commit–reveal hiding is exactly the client's salt entropy.** The
preimage is `sha256(nameHash ‖ salt ‖ committerHash)`; the committer is public
and `nameHash` ranges over a small enumerable set, so the salt is the only
secret. The contract header and `docs/TON_AUDIT_BENCHMARK.md` both imply more
than that. The code is fine; the claim needs narrowing and the front end needs a
CSPRNG requirement in writing.

**O-17 — primary names have no reverse record.** `verifyPrimaryName()` is a
forward check only, so a name is attributed to whatever address its record points
at and that address never consents — the inverse of ENS. Anyone can point a name
at a stranger's wallet.

## Documentation drift

Each of these is a statement the repo makes that the code contradicts. V7-34
fixed the four that live inside the contract source; these are in the docs.

- `docs/PRICING.md` maximum prepay: 100/7.5 GRAM stated, **110/8.25** measured
  (both figures multiply the renewal rate by 10 and drop the first-year premium).
- `docs/SINGLES_AUCTION_ADMINMINT.md` auction table: "1–30 days" vs the enforced
  6h floor, and a "100 GRAM standard lot" that `MIN_AUCTION_START_BID = 300`
  rejects outright.
- `README.md` "Auctions: 24h from the first bid" — the window is per-lot admin
  input bounded to [6h, 30d]. Four different numbers for this knob appear across
  the repo.
- "33 curated singles stay RESERVED" — no on-chain representation exists; the
  `isReserved` flag was deliberately removed.
- `traction()` counts `AdminMint` in `totalNames` but not in `totalRegistrations`
  or `totalRevenue`, while `BUSINESS_CROSSREF.md` presents it as diligence-grade
  revenue.

## Test-evidence quality

- `tests/V7Contracts.spec.ts` — the headline V7-1 regression is titled "holds at
  1, 2, 4 and 8 resolvers" and loops `[1, 2, 4, 8]`, but V7-1b lowered
  `MAX_RESOLVERS` to 3 and the fixture never checks `AddResolver`'s exit code, so
  it silently exercises 1, 2, 3, 3. **V7-1 holds functionally** — the evidence is
  weaker than the title reads.

## Tooling limits, stated so they are not mistaken for coverage

- **TSA cannot execute `SHA256U`** (v0.5.3). The production BoC is therefore
  truncated at `assertCanonicalName` on all four issuance paths; the audit-stub
  build (V7-26b) is what recovers that coverage, and it is an over-approximation,
  not the shipped code. Re-run against production once
  `TvmAppCryptoSha256uInst` is implemented upstream.
- **`replay-attack` is not applicable** — no contract here has `recv_external`.
- **`bounce-check`** was run against the stub with `--analyze-bounced-messages`
  and returned 0. Both bounce handlers in this codebase are deliberate no-ops, so
  that is a weak negative: it says no bounced message corrupts state, not that
  losing a bounced message is harmless. O-5 and O-6 are the operational shape of
  the same concern.
- The resolver, item and collection were analysed with **unconstrained storage**,
  which by this project's own rule (`scripts/tsa-audit.sh`) is a smoke test and
  not an audit. Only the registrar has a driven, realistic `c4`
  (`scripts/tsa-state.ts`). Extending that to the other three is the obvious next
  step and is why O-1..O-4 are listed as recommended rather than cleared.
