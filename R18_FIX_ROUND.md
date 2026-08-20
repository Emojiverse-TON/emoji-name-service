# R18 — the fix round, and the tonapi integration layer

Every R17 finding with a working fix, applied. Plus the integration work that makes this
system legible to tonapi.io, Tonkeeper and MyTonWallet.

**Suite: 78 files / 1,405 tests green, exit 0.** `npm run build`, `typecheck`, `verify:scan`
and `check:table` all clean.

## Build

| contract | R16b | R18 |
|---|---|---|
| `emoji_registrar_v4.tolk` | `C4158D2EB4D807B4` | **`741344583456551E`** |
| `emoji_nft_collection.tolk` | `A275977FCAA5ADCE` | **`641A35DF60106A1D`** |
| `emoji_nft_item.tolk` | `328EAD3576E03664` | **`F4A9AE6E69E6BD7E`** |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` | `80F5745235B51CAD` (untouched) |

> **The item hash moved, so every item address moved, and the registrar's c4 layout
> changed. The collection vanity salt must be re-mined before the first mainnet mint.**
> The c4 change is the reason to do this now: R17-6's fix cannot be shipped after launch
> without a migration.

**New c4 occupancy:** 719/1023 bits at deploy, 984/1023 with a pending admin — 39 bits
spare in the worst case, refs unchanged. The two new counters are fixed-width `uint64` +
`uint32` rather than `coins` precisely because a var-uint16 `escrowedTotal` reaches 124 bits
and `888 + 124 + 32 = 1044` would make `toCell()` throw on a large escrow with a nomination
pending. Measured, not computed.

---

## The three HIGH fixes

**R17-1 — a registered name could become permanently NFT-less.** The item's adopt branch
asserted `owner != null` *first*, so the documented repair failed on exactly the state it is
documented to fix. Now `owner == null` is a first-init. Measured: `AdoptItem → item exit 405`
becomes `exit 0`, owner = the registry's owner, nonce 1, and the repaired item transfers with
the registry following. Second adopt still 421. Also proven on the permissionless 0.06 GRAM
stranger-deployed shell — and the owner written is always the registry's, never the deployer's.

**R17-2 — the signer seed.** Handled in tooling: the deploy script no longer writes
`signerSeed` to disk, refuses the published default unless the endpoint is localhost, the
summary file is gitignored, and preflight gained a check that FAILs on the test-fixture key.

**R17-3 — a permissionless `AdoptItem` reversed a completed sale.** `AskTransfer` now refuses
a nonce-0 item (423). The interaction that makes this safe is R17-1: with the adopt branch
fixed, `AdoptItem` can re-stamp an orphan's nonce, so the guard blocks the divergence without
stranding anyone. Measured end to end.

## The layout change

**R17-6.** `escrowedTotal: uint64` + `liveLots: uint32` in the c4 root, maintained
incrementally; the unbounded walk is gone from `freeBalanceOf` and both getters.

Verified by differential fuzz — a re-implementation of the deleted walk, run against the raw
c4 dictionary and diffed after *every* step (including refused ops) of a 240-step seeded
lifecycle: **0 divergences**. The ceilings are gone:

```
WithdrawFees     exit 0 at 400 / 854 / 1500 lots, gas 6,469 FLAT   (was -14 from 854)
freeBalance()    <2,000 gas between 0 and 400 lots                 (was ~1,168/lot, 1M at ~857)
SweepCommitment  net POSITIVE at 400 lots                          (was -0.000086 at 30, -14 at 37)
```

That last line is the one that matters: R14-2's entire answer to commitment bloat was
switchable off by an unrelated op at 30 lots. It isn't now.

## The rest

Applied in full: the address guards (`SetNftCollection` zero/wc/**self**, `SetFeeDestination`
zero/wc/sibling, zero-hash on `AddResolver`/`SetPartner`/`SetReferrerRate`); `WithdrawFees.to`
honoured as a cross-check rather than left half-wired; body-length guards on the seven paid
arms plus the `%8` guard before `bitsHash()` (a 703-of-704-bit `Reveal` from a
bounce-stripping wallet was `exit 9` keeping 29.9998 of 30 GRAM — now 468 with >29.9
returned); `assert(spareS >= highBid)` so a short float rolls back instead of silently
short-paying; the `refundAndStop` self-guard; `+16` on four mode-1 sends; `NAMES_SOFT_CAP`;
`MIN_STORAGE` 0.05→0.15 and `RENT_RESERVE_PER_NAME` 0.0016→0.008; `LockImports` and
`LockPrices` preconditions; `SetNormalizationPolicy != 0`; the `SetCommitTiming` window bound;
the genesis `adminTimelock` clamp; **R15-1's `AdminImport.syncNonce` bound — the only reachable
integer overflow in the codebase, open since R15**; `SetFirstYearPrice` may no longer invert
against renewal; the uint32 expiry ceiling is a domain error, not a bare exit 5.

Collection: the admin `UpdateExpiryReq` door is **removed** (R17-8, the highest
fix-value-per-line item in R17 — an irreversible per-name term write with no lock, no timelock
and no heal); the URI floor is ported to the admin `Mint` arm; the royalty destination is
validated and the ceiling no longer truncates at 30.0099998%; the term relay is bounceable.

Item: the reserve is exact and **first** and scales with `recordCount`, so a full-record item
no longer freezes at 3.70 years inside a 10-year term; `SetRecord` charges for the rent it
creates; the unknown-op arm refunds instead of confiscating.

## Three fixes deliberately **not** shipped

Judgement calls where a proposed fix was measured to be worse than the defect. Recorded so
nobody re-adds them.

1. **The VS-16 "no second selector in one unit" clause.** Refuted: it breaks **16 of 2,055**
   legitimate frozen names (`👁️‍🗨️ 🏋️‍♀️ 🕵️‍♂️ 🏳️‍⚧️ …`), which would put unmintable names in the
   policy-hashed table. Clauses (a) and (b) shipped and were verified against the whole
   corpus: **0 of 2,055 refused**, and the ❤️🚀 insertion family collapses 7,770 → 4.
2. **The auction `expiry = endsAt + numYears*YEAR` swap.** Refuted: it issues an
   already-lapsed name anyone can immediately re-register. Shipped a `max()` floor instead.
3. **The DNS-hostile length rule (48/52 bytes), reverted after being applied.** This is the
   one worth reading. It is one vendor's input-validation quirk, not a property of TON or this
   namespace — and an immutable contract must not carry another party's bug, because the day
   tonapi relaxes the check those four byte-lengths stay dead forever. It cost **11.4% of the
   adversarial multi-unit names** in this repo's own fuzz corpora. And `normalization.ts` did
   not mirror it, so the signer attested names the chain then refused — the exact V7-32 class
   the mirror exists to prevent, and a worse defect than the one being closed. The constraint
   is real and is now enforced where it belongs: in the mutable off-chain layer, with a typed
   error, in `integration/tonapi/emojiNames.ts`. `ERR_BAD_DNS_LENGTH = 470` is held reserved
   so the number is never reused.

## tonapi.io integration

The headline: **`get_nft_data` returning a TVM `null` owner was not a conformance nit — it was
fatal.** `tlb.MsgAddress` is a struct, so tongo's stack gate rejects `VmStkNull`, the
`GetNftDataResult` decode fails, and tonapi therefore **does not detect the contract as an NFT
at all** — no indexing, no `NftItemTransfer` action, no `DomainRenew` action, no `verified`, no
Tonkeeper risk card. Same root as R17-1. Now `addr_none` via `createAddressNone()`, which is
what TON DNS's own root collection ships in production.

Verified in sandbox against the built BOCs: `get_nft_data` passes tongo's
`[TinyInt, TinyInt, Slice, Slice, Cell]` gate on a minted item, an unminted 0.06 GRAM shell,
and an `AdoptItem`-repaired item; the `verified` round-trip closes; `get_collection_data` is a
3-slot non-null stack; `dnsresolve` never produces the empty-record-set shape that returns
**HTTP 500** rather than 404; `resolved_bits` is always `%8 == 0` and within the query length
(tongo slices `dom[bits/8:]` with no bound check — over-reporting is a Go panic).

**Shipped under `integration/tonapi/`:**

- `emojiNames.ts` — the one place that knows the name-form rules. Canonicalises any input to
  `<name>.emojiverse.ton`, folds VS-16 before any hash or API call, gates the 48/52/127-byte
  cases with typed errors, exposes the label hash as **hex** (never a number). Zero
  dependencies, because `wrappers/normalization.ts` still can't load under
  `npm ci --omit=dev`.
- `tonapiClient.ts` — canonicalises `.emoji` transparently, so it works today without any
  upstream change; handles `next_resolver: ""` (which the TS SDK types as `Address` and will
  throw on); batches via `_bulk`; paces the 1-req/4s free tier; models "not indexed yet"
  distinctly from "does not exist".
- `zoneDescriptor.ts` — a copy-pasteable MyTonWallet `TON_DNS_ZONES` entry.
- `patches/opentonapi-zone-alias.patch` — the Go diff that makes `.emoji` resolve in tonapi.
  Applies cleanly to upstream `master`, gofmt-clean, with table tests.
- `patches/tongo-abi-emojiverse.xml` — 3 interfaces, 10 get-methods, 27 opcodes, so registrar
  calls render as `operation: "Reveal"` with a decoded payload instead of
  `SmartContractExec / 0x…`. Parses with tongo's own ABI structs; no collisions with its 337
  registered opcodes.
- `TONAPI_INTEGRATION.md` — the operator checklist.

## The `.emoji` answer

`🚀🌙.emojiverse.ton` **already resolves through tonapi today.** `.emoji` does not, because the
walk starts at the on-chain root, whose contract has a literally empty `recv_internal` and is
immutable. A real `.emoji` TLD is closed — one TLD has ever been added (`.t.me`, by TON core,
2022, via a root replacement plus a validator supermajority).

But `.emoji` **is** achievable without touching the blockchain, three ways, in priority order:

1. **MyTonWallet** — highest probability, and there is something to fix there regardless:
   their `baseFormat` is `[-\da-z]`, so **emoji fail in every zone and your canonical
   `.emojiverse.ton` names do not resolve in MyTonWallet today.** One zone entry with
   `suffixes: ['emoji', 'emojiverse.ton']` fixes the alias *and* the canonical form. They
   already ship `.vip`/`.grm` aliases for third-party zones, and they merge outside PRs.
2. **tonapi zone alias** — the patch above. Lead with the security property: an alias entry
   **cannot point the resolver at an arbitrary contract**, only at a name already owned
   on-chain under a real TLD. Note that opentonapi has 483 merges and **zero from external
   forks**, and both hand-added zones were committed directly by a Tonkeeper core dev — so
   send it as an ask with code attached, not a cold PR. Tonkeeper Web needs no client change
   (`seeIfInvalidDns` has no suffix gate).
3. **Self-host the patched opentonapi** (MIT) as your own gateway. Byte-compatible response
   schema, so integrators switch a base URL only. This is also the credibility artifact for
   conversations 1 and 2.

Then: `DomainSuffixes` (unlocks `backresolve` and the `dns` field), and `ton-assets`/GetGems
listing (you are `graylist` until then, and Tonkeeper de-emphasises graylist).

## Still open

- **The regression-integrity meta-audit from R17 never finished** — whether the 1,405-test
  suite would go red on a broken build is still unanswered, and R16 already recorded one
  near-miss where a fix silently disarmed another finding's pins. This round added ~40 asserts
  and inverted ~26 tests, which makes the question more pressing, not less. Harness is at
  `audit/round17/ops/mutate.mjs`.
- **Documentation debt**: 5 items fixed this round, 11 open TODOs listed in
  `docs/LAUNCH_READINESS.md`.
- **The item does not accept `change_dns_record` (0x4eb1f0f9)** — only `SetRecord`
  (0x7e5a9c02). This forces `isLinkable: false` in MyTonWallet and means no TEP-81-standard
  client can write a record. Worth a decision before launch.
- **Emoji names are invisible to tonapi's search index** — `unidecode` maps `"🚀🌙" → ""`, so
  every name collides on one key. Mitigation is an ASCII shadow name in metadata; not shipped,
  because it is a metadata-schema decision.
- The four collection getters that still return TVM `null` for unstaged `address?` slots
  (`handover`, `collection_resolver`, `handover_royalty`, `handover_dns`). Core detection is
  unaffected; worked around in the ABI schema with `nullable="true"` and pinned so a contract
  change surfaces as a test failure.
