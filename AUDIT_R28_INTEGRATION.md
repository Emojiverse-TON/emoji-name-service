# R28 — integration readiness, and the MyTonWallet question answered

**Date:** 2026-08-19 · Round **R28**, over R27 · Companion to
`AUDIT_R26_LAUNCH_READINESS.md` and `AUDIT_R27_OPERABILITY.md`

**No contract changed.** All four hashes are the R26 values and reproduce from a
clean compile. One contract fix was built, compiled and measured — and then
rejected on the evidence. Details in §3.

---

## 1 · MyTonWallet was never hard-blocked. Our own kit was the blocker.

Both repos were cloned and their real algorithms executed:
`mytonwallet-org/mytonwallet` @ `9e506b18` (v26.8.8) and `tonkeeper/tonkeeper-web`
@ `4942adcd`.

**There is no global ASCII gate.** The per-zone `baseFormat` at `src/config.ts:1011`
is the only thing that rejects emoji. Every validator in the app is a thin wrapper
over `getDnsDomainZone` (`src/util/dns.ts:24-49`), whose single filter is
`if (!baseFormat.test(base)) continue;`. Below the regex the stack is already
emoji-clean — `encodeDomain` rejects only charCodes ≤32 and 127–159, and
`Buffer.from(rawDomain)` defaults to UTF-8 and emits correct TEP-81 bytes. Verified
by running their verbatim `getDnsDomainZone` against their verbatim zone table:

```
UNPATCHED:  🚀🌙.emojiverse.ton  ->  NO MATCH (rejected before any RPC)
PATCHED:    🚀🌙.emojiverse.ton  ->  MATCH  base="🚀🌙"  zone=Emoji Name Service
```

**A zone-table entry genuinely is sufficient.** The ask is one array entry, not an
architecture change.

### And part of the zone already works in an unmodified MyTonWallet

The `.ton` row's `baseFormat` is `/^([-\da-z]+\.){0,2}[-\da-z]{4,126}$/i` — it
permits up to two dotted sub-labels. So:

```
alice.emojiverse.ton        ->  RESOLVES TODAY, no patch
rocket-moon.emojiverse.ton  ->  RESOLVES TODAY
```

It routes through the `.ton` collection and walks `dns_next_resolver` to us. **The
zone's plumbing is already reachable.** The patch buys exactly one thing: emoji in
the leaf label. That is a much easier conversation to open than "please support our
new namespace", and a reviewer can confirm the zone works before accepting a line.

### Three things in our kit would have shipped a broken PR

1. **`\p{Extended_Pictographic}` does not compile in Java.** Measured:
   `PatternSyntaxException: Unknown character property name`. Both Kotlin sites are
   `val`s evaluated at class init, so a literal copy of our JS regex is an
   `ExceptionInInitializerError` — **an app crash on the first DNS check**, not a
   rejected name. Our kit called this a "caveat". The kit now ships explicit
   code-point ranges for Kotlin and Swift, and the exact class shipped was compiled
   by `java.util.regex` and run against all 1,855 canonical units: **0 rejected**.
2. **Our zone-ordering rationale was wrong.** The kit claimed reverse iteration
   makes `emojiverse.ton` win over the `.ton` row. That reverse loop is *within one
   zone's suffixes*, not across zones; across zones it is first-match-wins and
   `ton` is index 0. Our row is reached only because the `.ton` regex rejects an
   emoji base and hits `continue`. It works — for a different reason, and with a
   consequence worth knowing: if they ever widen the `.ton` regex, our row becomes
   unreachable dead code.
3. **The native files are regex-only and a different shape than we described.**
   They never resolve — iOS runs the TS core through `JSWebViewBridge`. `resolver`
   and `collectionName` are meaningless there. iOS is four standalone
   `NSRegularExpression`s in a `private struct ZonesRegex`; `TonConfig.kt` is an
   inline `listOf(Regex(...))`. The four tables have **already drifted from each
   other**, so "one entry in four files" understates the review surface.

### Lead the PR with `.emojiverse.ton` alone

Verified reason, beyond the two above: `tonCore.ts:346` builds an NFT's display
name as `` `${getDomain()}.${zone.suffixes[0]}` ``, and their file requires
shortest-first ordering. Shipping `['emj','emoji','emojiverse.ton']` makes **every
one of our NFTs display as `🚀🌙.emj`**. Shipping `['emojiverse.ton']` alone makes
the canonical display correct by construction. Ask for the aliases in a follow-up.

### We already match every convention they use

Their `.ton` row's `resolver` **is the collection** (`EQC3dNlesg…`), so "publish the
collection, not the resolver" already matches. `isTelemint: false` puts us on the
standard `getDomain()` path. Setting `resolver` to the collection auto-adds us to
`VERIFIED_TON_COLLECTIONS`, so names survive "hide unverified NFTs" with no
allowlisting. **There is no getter we could expose that would shrink their diff,
because their diff contains no getter call** — it is a regex and an address.

Do **not** ask them to widen the `.ton` regex: fewer lines, but it is their most
sensitive validator, it changes behaviour for every `.ton` user, and it forfeits
our auto-verification and all the domain UI.

**Gram Wallet is the same repository under a build flag** (`build.gradle:59-61`,
`applicationId "io.gramwallet.app"`, `IS_GRAM_WALLET=1`). One PR, both wallets.

### The realistic path

We can open the PR ourselves, but the repo is a mirror — 334 of the last 400
commits are squashed release drops from one org account. Seven external authors
have landed commits, but **12 external PRs are open, the oldest at #83 against a
current #474**, and **no third party has ever landed a zone** — `.grm` and `.vip`
both arrived as core-team release squashes. Open the single-suffix PR *and* contact
the maintainers directly. **Do not let launch depend on it.**

---

## 2 · What a partner actually faces now

The kit was rewritten on the verified facts. `integration/README.md` now opens with
a table of what already resolves unmodified, then goes per client.

| target | time to integrate |
|---|---|
| **Tonkeeper** | **0** — nothing to do; its dependency is TonAPI, not its own code |
| tonweb / OpenMask / generic TEP-81 walker | 5 min — substitute one address |
| opentonapi `DomainSuffixes` | 15 min (+ ~1 h for the alias patch) |
| tonkeeper-web | 20 min |
| **MyTonWallet / Gram**, TS row only | **30 min** |
| MyTonWallet / Gram, all four sites + fixtures | 2–3 h, dominated by building the natives |
| ton-assets YAML | 20 min |

New in the kit: **`integration/zone.json`** (machine-readable — suffixes, addresses,
flags, a portable label class, DNS categories and tags, all three query shapes,
TEP facts, limits, the `checkName` error table, per-client status) and
**`integration/verifyZone.ts`** (`npx tsx integration/verifyZone.ts <name> [--live]`
— offline it checks the kit is filled in and prints the expected hop table with
byte counts; `--live` walks the real chain and checks the parent delegation, the
full walk, and that the target is active).

`zone.json` is a third hand-edited copy of the collection address, so it is now
gated by preflight **K-3** alongside K-1 and K-2 — INFO on a rehearsal, FAIL under
`MAINNET=1`. Preflight is **42 checks**.

Two false entries were deleted from the kit's "Known gaps we are closing" section.
They promised contract work that was decided against — VS-16 folding "being fixed
on chain" (there is no VS-16 handling in the collection or item; the client must
fold, which is why `emojiNames.ts` exists) and record validation "being fixed with
a tag check on write" (`applyRecordWrite` explicitly declines to sniff the `0xba93`
tag and ships a 16-bit floor instead). A partner-facing doc that promises abandoned
work is worse than one that admits a limitation.

### Both wire shapes, because a partner debugging a walk needs to know which they see

```
dedicated zone row (1 hop)   00f09f9a80f09f8c9900   "\0🚀🌙\0"   leading NUL
via the .ton walk  (2 hops)    f09f9a80f09f8c9900   "🚀🌙\0"     bare
```

Both already work — the R12 router serves both, verified.

---

## 3 · The deliberately-not-fixed list, revisited

### A · Self-transfer reserve floor — **NOT TAKEN, and the proposed fix was wrong**

The clamp was built, compiled (`16E76332C7A69824`) and run against the shipped
build. **Every user-visible column is identical** — compute exit 0, action 37,
aborted, ownership unchanged. Only *which action* failed moved: the reserve → the
`SyncOwner` send. The reserve is queued first, so the relay, notify and forward fees
still come out of what is left; measured need after the reserve is 0.030284370
(live) / 0.031303398 (legacy) against the 0.02 the clamp leaves.

Any clamp that actually works needs a **new immutable constant sized against gas and
forward fees on both fee rows** — precisely the constant class this repo has watched
rot three times (R20-5b, R21, R23) — or `keep = min(rentFloor, held)`, which deletes
the sale-path top-up and breaks R17-23.

Three measurements settle it:

| path | floor | years @ pessimistic param-18 | @ live param-18 |
|---|---|---|---|
| SALE, any record count | 0.05 | 9.33 y | 54.60 y |
| SELF, 1 record | 0.085 | 17.60 y | 102.97 y |
| SELF, 8 records | 0.33 | **3.51 y** | 20.55 y |

- ~~**No marketplace leg can hit it.** GetGems' 1.0 GRAM leg clears even the 0.33
  floor from a zero balance.~~ **RETRACTED BY R29 — WRONG TWICE OVER. See the
  correction immediately below.**
- **The holder loses 0.0014 (live)** — `+16` works, the attachment goes home.
- **The abort is the repair signal.** At 0.32 the transfer succeeds and tops the
  item *up* to 0.33 at the sender's expense. A clamp that lets a 0.20 item through
  leaves it rent-insolvent with 8 records, drifting toward a freeze, which has no
  repair op. And an annually-renewed item does not decay at all — a 1-year renewal
  delivers 0.049641132 against 0.048082/y worst-case pessimistic rent.

Note the R27 figure of "year 9.01" was the *sale* boundary; the real self-transfer
number is worse (3.51 y) but only on a param-18 **revert**, and only on the
pessimistic row. On the live row nothing is reachable inside the 10-year term.

#### R29 CORRECTION — the "no marketplace leg can hit it" bullet was wrong

Two independent errors, and they pull in opposite directions, which is why the
conclusion has to be rebuilt rather than renumbered.

**1 · The 1.0 GRAM figure was transcribed from a contract GetGems has
deprecated.** It comes from `nft-fixprice-sale-v3.fc`, which
`getgems-io/nft-contracts`' own `readme.md` files under *"Deprecated sale
contracts"*. The two that readme lists as actual both use
**`min_gas_amount = 0.1 TON`**. R29/GG-1 ran our item against those contracts'
production bytecode — hash-verified against the hashes that readme publishes,
`24221FA5…CFA1EB4D` (v3r3) and `6B95A641…FB1FEB86` (v4r1) — and measured what
each leg actually delivers to our item:

| leg | delivered to our item |
|---|---|
| v3r3 buy | **0.098933** |
| v3r3 cancel | 0.149257 |
| v4r1 buy | 0.148562 |
| auction v3r3 settle / no-bid | 0.252130 / 0.248811 |

**2 · At the real numbers the claim does not hold.** R29/GG-5 re-ran A5's
deciding rows at 0.098933 and R29/GG-7 ran the same shape end to end through the
real v3r3 contract, with the item already listed. A **v3r3 buy into an item whose
own balance is at or below 0.030 GRAM aborts: compute exit 0, action code 37,
`aborted`, and the NFT is not delivered — while the sale contract has already
completed and paid the seller.** Bisected boundary:

```
item balance at the moment of the buy     outcome
  0 / 0.020 / 0.030                       exit 0, action 37, aborted, NFT NOT delivered
  0.035 / 0.05 / 0.48                     exit 0, action 0, delivered
  measured at 0.030: seller received 9.049727731, buyer paid 10.100305137,
                     sale.is_complete set, owner still the sale contract
```

**What survives, and it is the load-bearing half.** On a *funded* item every real
leg clears our funding floor with margin: the buy body needs
`0.03 fwd + 0.02 NOTIFY + 0.02 MIN_TRANSFER_GAS = 0.070` and receives 0.098933,
so +0.028933, and the cancel/auction legs are larger still (R29/GG-1's value
sweep puts the first success at 0.070 exactly). Items are minted holding
`ITEM_FULL_RENT` **0.48**, so reaching 0.030 takes ~0.45 GRAM of storage decay —
decades on the live param-18 row (see §the rent model), and a renewal resets it.

**So the verdict on Candidate A is unchanged and its justification is not.** The
clamp is still not taken, for the reason A4 gives — it is short by 0.0103/0.0113
GRAM and merely moves the failing action. But "no marketplace leg can reach this
failure at all" is false: a marketplace leg reaches it on a *storage-starved*
item, and the money outcome there is the worst shape in the audit — seller paid,
buyer charged, NFT not moved. It is bounded by the 0.48 mint balance and the
decay rate, not by the size of the leg.

Pinned by `audit/round29/getgems/GG5_r28_clamp_recheck.spec.ts` (GG-5, GG-6,
GG-7) and re-encoded in `audit/round28/A5_clamp_control.spec.ts`, whose last two
rows used to assert the retracted claim.

### B · The tonapi "Domain Renew" label — **TAKEN**, no contract change

The custom ABI **does** override the heuristic. Verified from tongo's source:
`DNSRenewStraw` gates on a **string compare of the decoded op name**
(`bath/dns.go:28`), and `InternalMessageDecoder` tries the destination's
**detected-interface** decoders before the global opcode table. Nothing claims
`0x4eb1f0f9` at interface level today. With `emojiverse_nft_item` detected, the
Renew body decodes as `EmojiverseDeleteDnsRecord` and the straw dies.

Worth stating how bad the current rendering is: the refusal is `rejectAndRefund`, so
`tx.success` is **true** and today it renders as a **green** "Domain Renew" for a
term that did not move.

**A new risk was found and closed:** the interface decoder loop has no
`completedRead` check — that exists only in `multipleMsgsDecoder`. So inside
`<msg_in>`, SET must precede DELETE or every "link domain to wallet" decodes as a
delete. The shipped order is correct and is now documented and pinned.

### C · Error-map gaps — **TAKEN**

`ErrCollection` 15→17, `ErrResolver` 13→18. `ErrRegistrar` (77/77) and `ErrItem`
(23/23) were already complete. Also found: the tongo ABI patch's **collection**
error table had 3 rows for 17 codes — R27 rebuilt the item's and the registrar's and
skipped this one. Rebuilt to 17/17.

### D · Bare trailing slash — **TAKEN**

Both parsers now strip `scheme://`, then one `/`, then one `.`, in that order, so
`https://🚀🌙.emj./` works. Ten accept spellings agree across both parsers; ten
refuse spellings stay refused by both. `emojiZone.ts` still has zero imports.

### E · `get_domain` on reserved singles — **NOT TAKEN, but the runbook was wrong**

Measured on both fee rows:

| door | `get_domain` | registry row | transfer by the holder |
|---|---|---|---|
| collection admin `Mint` | `""` | none | 403 reserved |
| registrar `AdminImport` (isReserved) | `"💎"` | PERMANENT | 403 reserved |
| registrar `AdminMint` (numYears 0) | `"💫"` | PERMANENT | **exit 0 — it MOVES** |

`docs/LAUNCH_READINESS.md` said inventory is "admin discretion via `AdminMint`".
`AdminImport` is the only registrar op carrying `isReserved`; **`AdminMint` yields a
permanent single anyone holding it can sell on day one.** Corrected in the runbook.

Trap found: `isReserved` reads as clearable, but the only release path is the
collection's admin `Mint` — the door that nulls `label` and forces `syncNonce: 0`.
Measured: both hops exit 0 and the released single is left with `get_domain ""` and
**423 ERR_NOT_IN_SYNC** on transfer, which `PushTerm` does not repair. Treat it as
one-way and choose the door once.

---

## 4 · The one strategic option worth naming

The highest-leverage idea surfaced by the MyTonWallet research is **an ASCII alias
label for every emoji name**. Because `alice.emojiverse.ton` already resolves in an
unmodified MyTonWallet, if each emoji name also answered at an ASCII label, then
MyTonWallet, Gram and OpenMask would all work on day one with **zero third-party
code changes** — the emoji spelling becomes the upgrade rather than the gate.

**It is not a launch-eve change.** The registrar refuses non-emoji labels with 462,
so supporting it means a namespace-policy change in an immutable contract, plus
product decisions about who owns the alias and whether it transfers with the name.
Recording it as the strongest post-launch option, not proposing it now.
