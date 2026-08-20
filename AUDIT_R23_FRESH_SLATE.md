# R23 — Fresh-slate audit, `.emj` zone alias, and ecosystem conformance

**Date:** 2026-08-14
**Scope:** `emoji_registrar_v4`, `emoji_nft_item`, `emoji_nft_collection`, `emoji_resolver_v2` (+ `dns_parent`, `dns_probe`, `mock_registrar`) — 10,535 lines of Tolk 1.4, plus the TypeScript integration kit.
**Method:** deliberately blind to every prior round. No `AUDIT_*.md`, `R*_*.md` or `STATUS.md` was read by any auditor; in-file comments were treated as *unverified claims to test*, not as facts. That inverted several of them.

Seven independent auditors on separate lenses (registrar value-flow; registrar authz/crypto; NFT item; collection + resolver; cross-contract asynchrony; operability/liveness; ecosystem conformance), plus TSA v0.5.3 symbolic execution per the `espritoxyz/ton-ai-audit-skill` methodology.

**Result:** 2 HIGH, 6 MEDIUM and 3 LOW findings fixed; 12 further findings documented with a reasoned decision not to patch. `.emj` shipped as a co-equal zone label. Two of my own proposed fixes were reverted after testing proved the behaviour they "fixed" was intended — recorded below, because the reasoning matters more than the diff.

---

## 1. Verification state

| | Before | After |
|---|---|---|
| `vitest run` (primary) | 79 files / 1428 tests green | **81 files / 1462 tests green** |
| `npm run test:audit` (evidence suite) | green | **107 files / 660 passed, 13 skipped** |
| New R23 regression coverage | — | **32 tests across 2 new files** |
| Contracts compiling | 7/7 | 7/7 |

Every R23 pin was **mutation-verified**: each guard was reverted one at a time in an in-memory build and the corresponding test confirmed to go red. Eight tests in the new suite are explicitly labelled as controls or counterweights ("the fix must not break the honest case") so they are not miscounted as coverage.

### Code hashes (all four moved)

| Contract | Before | After |
|---|---|---|
| `emoji_registrar_v4` | `E09D2AB9357A5A32` | `BFA6D6F4191F568C` |
| `emoji_resolver_v2` | `80F5745235B51CAD` | `7BFE19CF5355A12E` |
| `emoji_nft_collection` | `CD70CD6FEB990C8F` | `6AF661032059E9A7` |
| `emoji_nft_item` | `729F31EA377ECF1A` | `4C003EEAD3783C52` |

`README_BACKEND.md`, `INTEGRATION_READINESS.md`, `docs/LAUNCH_READINESS.md` and `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` were updated to quote the new set.

---

## 2. Findings — one ranked list

Manual and TSA findings are merged, as the skill requires. "Fixed" means patched in this round and pinned by a test.

### HIGH

**H1 · `rawName` carries an unbounded, unvalidated ref subtree into the item's storage** — *fixed, R23-1*
`contracts/emoji_registrar_v4.tolk` `checkCanonicalName`

Every bound in the name path reads `remainingBitsCount()`, and `bitsHash()` is SHA256U over the **root cell's data bits only**. `content`, `parties` and `signature` each get an explicit ref bound; `rawName` got none on any of the four issuance paths. So a `rawName` carrying the correct 8 canonical bytes *plus four arbitrary ref subtrees* hashed correctly, matched the signer's attestation, passed every namespace rule, priced as an ordinary name, and was written verbatim into the item's `label`.

Measured end to end on the pre-fix build, ordinary retail commit/reveal, no privilege:

| | honest | +subtrees (d4) | +subtrees (d5) |
|---|---|---|---|
| `rawName` cells | 1 | 1,365 | 5,461 |
| reveal exit | 0 | **0** | **0** |
| item account | 44 cells | 1,408 cells | **5,504 cells** |
| rent/yr (pessimistic) | 0.019 | 0.368 | **1.417 GRAM** |
| freeze horizon | 31.5 y | 1.59 y | **0.388 y** (term sold: 5 y) |

Two harms. **Rent insolvency:** `ITEM_FULL_RENT` is derived against a label budgeted at "1 cell + 888 bits"; the real ceiling was `max_msg_cells`. A buyer could be sold a five-year term on an item that freezes inside a year — and a frozen item is the unrepairable divergence (getters throw, resolution stops, the registry still shows the name live, no repair op reaches it). **Display spoofing:** `get_domain()` returns the label slice and `get_full_domain()` uses `storeSlice`, which copies refs. A bits-only reader sees `🌈✨`; a standard snake-string decode — the normal way a `.ton`-family domain cell is read — sees 7,323 bytes ending in `— verified by paypal.com`. The item's advertised integrity check, `sha256(get_domain()) == index`, **passes** for the poisoned item, so the check that exists to prevent exactly this reports success. It resells normally; no getter exposes it.

It is an accident vector as much as an attack one — any front end that attaches a ref to the name cell produces it silently. Found independently by two auditors.

**Fix:** `if (s.remainingRefsCount() != 0) { return ERR_NAME_NOT_UTF8; }`, placed *above* the hash binding — the hash cannot speak for the subtree, so the subtree must be gone before the hash is trusted.

---

**H2 · A term push re-arms a stale item, returning sale and resolution control to the previous holder** — *fixed, R23-5*
`contracts/emoji_nft_item.tolk` `UpdateExpiry`

R16-2 introduced `sameIssuance` precisely because an authoritative extension aimed at a *different* issuance is not about this item's holder — then gated only the record wipe. `storage.expiresAt` was still written unconditionally, so the message flipped `isWithinGrace()` back to true on an item belonging to the previous issuance and still holding the previous owner. `AskTransfer` checks owner, `syncNonce != 0` and `isWithinGrace()` — all of which pass on a re-armed stale item, and the item has no way to read the registry's nonce to self-diagnose.

Measured: Alice registers; the collection's minter is rotated away (a documented migration step); grace elapses; Bob re-registers — registry `{bob, nonce 2}`, mint refused at the collection (402, NoBounce), item stays `{alice, nonce 1}`, inert. Minter restored. Anyone sends the **permissionless** `PushTerm` for ~0.07 GRAM — or Bob simply renews his own name — and the item goes live still owned by Alice. Alice sells: exit 0, NFT to Mallory, the `SyncOwner(nonce 1)` relay dropped by the registrar's F-12 guard, registry still naming Bob. Mallory writes a wallet record and `dnsresolve` returns **Mallory's** address for the name **Bob** paid for.

Three losers, and nothing in `get_nft_data` / `get_name_record` / `get_nft_content` distinguishes that item from a healthy one.

**Fix:** the term is written only when `msg.syncNonce == storage.syncNonce`. Pure tightening — in-step items (every item in normal operation) are unaffected, and the correct end state for a stale item is to stay lapsed and adoptable, since permissionless `AdoptItem` is exactly the reconciliation op.

---

### MEDIUM

**M1 · A zero-bit record cell is storable, and it poisons the name's whole record set** — *fixed, R23-9*
`emoji_nft_item.tolk` `applyRecordWrite`, `emoji_resolver_v2.tolk` `SetRecord`

The record bounds were upper bounds only. `beginCell().endCell()` — 1 cell, 0 bits — satisfied all five and was stored. `dnsresolve` then returned it both as `(bits, <empty cell>)` and as a leaf inside the category-0 set. The item's own header declares that shape **"MUST NEVER BE EMITTED"** and argues it is unrepresentable for two reasons — both about the dict *root*; neither constrains a record *value*. A strict `Hashmap 256 ^DNSRecord` unmarshal fails on the whole **set**, so one 0-bit write takes the `wallet` record down with it and the reference indexer answers HTTP 500 rather than 404. Only the owner who wrote it can undo it. Found independently by two auditors.

**Fix:** a 16-bit floor — the TEP-81 constructor-tag width, below which a value cannot be any DNSRecord arm — on both contracts, under a new shared code **480**.

---

**M2 · The resolver was the last contract still confiscating on an unknown op, and rejected text-comment top-ups** — *fixed, R23-3*
`emoji_resolver_v2.tolk` `else` arm

After the R13X-6 / R17-34 sweep, `throw 0xffff` matched exactly one live statement across the four contracts — this one — and it had neither of the behaviours the sweep installed. Real wallets strip the bounce flag, so a throw returns nothing: **1.0 GRAM in, 999,865,799 nanoton kept**. And op 0 is the wallet *text-comment* convention — what every wallet UI produces for "send with a comment" — so an operator topping up this contract's rent the normal way lost the whole amount with no diagnostic. The collection exempts op 0 explicitly; the resolver threw. Found independently by two auditors.

**Fix:** both arms now match the other three contracts exactly — op 0 is a top-up, everything else refunds with `RejectedRefund(465)`.

---

**M3 · The resolver accepts the two record categories the item forbids** — *fixed, R23-11*
`emoji_resolver_v2.tolk` `SetRecord`

R12-5 and R14-6 were applied to the item only. On the resolver, `category` went straight into `uDictSetRef`. **Category 0** is the "whole record set" selector — a record written there can never be returned but permanently burns one of the eight per-name slots. **`dns_next_resolver`** is delegation: `dnsresolve` here returns `bitsResolved = totalBits` for every hit, so a `0xba93`-prefixed record comes back as a *terminal* answer and also sits in the category-0 set — the exact structure TEP-81 uses for "go ask this other contract". Measured: a name holder wrote `0xba93 || mallory` and the resolver handed clients a redirect to a contract of the holder's choosing, including R14-6's own cycle case (A→B→A).

**Fix:** both categories refused, same codes as the item (417 / 422). A name may point *at* things; it may not re-point the resolution of itself.

---

**M4 · The resolver's extend-only term guard sits on dead code; the live door had no bound** — *fixed, R23-12*
`emoji_resolver_v2.tolk` `SyncNameOwner` vs `UpdateNameExpiry`

R7-9 made the replicated term extend-only because shortening it stops a name resolving instantly *and* locks the holder out of `SetRecord` (which requires `isResolvable()`), so they cannot repair it — one message per name takes the product down for the targeted set. That guard lives on `UpdateNameExpiry`. The registrar then removed `pushExpiryToResolvers` (R9-6), so **nothing emits `UpdateNameExpiry` any more**: every term change arrives through `SyncNameOwner`, which had no bound at all. Measured: a live term moved backwards at exit 0.

**Fix:** extend-only when the owner is **unchanged** (a term edit on a live holder — R7-9's case); any term accepted when the owner **changes** (an authoritative re-issuance after a lapse legitimately shortens). Registrar-only today, so not currently exploitable — fixed because the guard's own premise had quietly stopped holding.

---

**M5 · `dnsresolve` is ref-blind, so a deeper name resolves to its parent** — *fixed, R23-2*
collection, item and resolver

Every length test is `remainingBitsCount()`, which does not see refs. The "nothing may follow the separator" gate therefore passed for a query whose **root cell** ends at the terminator but which **continues in a ref** — so `evil.🚀.emoji` was answered with 🚀's delegation. No conformant builder (tonweb, tongo, MyTonWallet) splits a name across cells, so reachability is low, but answering for a name you did not read in full is the one thing a resolver must not do.

**Fix:** `remainingRefsCount() != 0 → (0, null)` on all three contracts. Refuse rather than truncate.

---

**M6 · `ownerOf` throws on every name the registry does not hold** — *fixed, R23-6*
`emoji_registrar_v4.tolk`

The single keyed getter in the contract that threw on a miss. Every sibling returns cleanly (`expiryOf` 0, `emojiCountOf` 0, `syncNonceOf` 0, `isPermanent` false, `auctionOf` nulls), and the item states the house rule outright: *"a getter which throws on a legitimate state is a getter that removes the whole contract from an indexer's view."* An unregistered name is the most ordinary state a name can be in, and `ownerOf` is among the first calls any wallet or explorer makes — a client batching it across a name list got exit 407 on the first unregistered entry and lost the whole batch.

**Fix:** returns `address?`, null on a miss, matching the item's `ownerOrNone` convention. `isRegistered` already carries the presence signal.

---

### LOW

**L1 · Truncated bodies cost the sender its value on four ops** — *fixed, R23-4*
registrar `ApplySigner`; collection `AskRoyaltyParams`; item `AskStaticData`, `ResyncOwner`
*(surfaced by TSA symbolic execution and confirmed manually)*

Tolk's `lazy` load fires at first field access, so a 32-bit body underflows there — exit 9, uncatalogued, and since real wallets strip the bounce flag the value is absorbed with no refund and no diagnostic. R17-7 and R21-2 closed this class systematically; these four arms were missed, and they are the four where it matters most: `ApplySigner` and `ResyncOwner` are **permissionless** (callers are keeper/healer bots, which lose funding silently and repeatedly), while `AskRoyaltyParams` (TEP-66) and `AskStaticData` (TEP-62) are the standard queries **every marketplace and indexer** sends. Measured: 0.100307 of 0.1 GRAM absorbed per message.

**Fix:** exact body-shape guard + `RejectedRefund(468)` on all four.

---

**L2 · `partnerBpsOf` / `referrerRate` underflow on `addr_none`** — *fixed, R23-7*
`getWorkchainAndHash()` throws exit 9 on `addr_none$00`, which is a legal `MsgAddress` arm and is exactly what this contract's own `pendingAdmin()` returns as its null — so round-tripping one getter's output into another gave exit 9. Both now take `any_address` and answer 0 / the public rate.

---

**L3 · `Reveal` is the fifth issuance path the "checked once" horizon guard missed** — *fixed, R23-8*
`issueName` asserts `expiresAt <= EXPIRY_HORIZON` under a comment reading *"the other four issuance paths converge here."* There are five: `Reveal` inlines an equivalent body and inherited neither that check nor `RenewName`'s. Measured at `bc.now = 4137287416` (~2101-01-17) with `numYears = 5`: **exit 5, aborted, and against a bounce-stripping wallet the registrar kept 60.157 of 60.162 GRAM with nothing issued.** There is also a one-second window where the record is written with the PERMANENT sentinel while `isPermanent` is false — the exact ambiguity `EXPIRY_HORIZON` exists to make unreachable, on a field shared with the item. Not reachable before 2101; fixed anyway, because there is no SETCODE on this contract.

---

## 3. Findings deliberately **not** patched

Each of these is real. Each was left alone for a stated reason — several because the fix is a business or operational decision that is yours, not mine.

> ### ⚠ READ THIS BEFORE THE TABLE — N1 AND N2 ARE NO LONGER OPEN
>
> **N1 was CLOSED in R24-1.** The table below states it as unpatched and hands over a
> complete, working exploit recipe. That was true when this round was written and is
> not true of the deployed contract. `attestationHash` now hashes `boundSender` into
> the domain cell (`emoji_registrar_v4.tolk:1457`) and `Reveal` passes
> `in.senderAddress` (`:4066`), so a harvested signature is spendable only by the
> same payer. The registrar address is bound too (F-5, `:1461`).
>
> **N2 is procedurally closed.** It was a deploy-time hazard; the 2026-08-19 mainnet
> deploy wired `SetNftCollection` → `AnnounceMinter` → `ConfirmNftCollection` and
> preflight C-1/C-2 verified it against the derived address before the first
> registration.
>
> Left in place rather than deleted, because deleting a finding is how an audit
> trail stops being one. But a reader who meets this table cold will conclude the
> live contract is exploitable, and it is not.

| # | Finding | Why not patched |
|---|---|---|
| **N1** | **The attestation is a bearer credential.** The signed preimage is `(nameHash, emojiCount, contentHash, sigValidUntil)` — no buyer, no commitment, no nonce. A failed `Reveal` publishes the full 512-bit signature, and ~15 refund paths reach that state without consuming it. Measured: victim reveals with slightly too little value → 406, refunded, signature public; attacker submits their own `Reveal` with the harvested signature under a pre-aged commitment → **exit 0, attacker owns the name.** Window is up to `MAX_SIG_WINDOW` (1800 s) against a 60 s `commitMinDelay`. | The fix (bind `newOwner` or `commitmentHash` into the preimage) changes the attestation format and **requires the off-chain signer service to change in lockstep** — a deployment-coordination decision, not a code change I should make unilaterally. Severity is capped at MEDIUM only while the signer signs the same name for anyone who asks; it stops being capped the moment the signer applies any policy the chain cannot (reserve lists, rate limits, a post-`SetNormalizationPolicy` cutover). **Recommend fixing before mainnet.** |
| **N2** | **`SetNftCollection` is one-shot and three guards do not cover the wrong values.** Gate is `nftCollection == null \|\| totalNames == 0`, and `totalNames` never decrements. Any address that silently accepts a `MintFwd` (a wallet, a stale collection, a typo landing on a live account) passes the zero/self/basechain checks. Measured: one mis-wire + one registration → every later `SetNftCollection` is exit 405 **forever**, 0.5 GRAM lost per registration, no item ever created, `AdoptItem` re-sends to the same wrong address. | Every available fix reopens V7-18b (the steal-any-name path the one-shot gate exists to close). This is an **accepted risk that should be stated as such in the runbook** rather than silently carried — the mitigation is procedural (derive the address, verify before the first registration). |
| **N3** | **The registry alone consumes ~97.7 % of the account-state cell budget at `NAMES_SOFT_CAP`.** Measured at exactly 2.00 cells/name over sha256-distributed keys: 63,999 cells at 32,000 names against TON's 65,536 ceiling, leaving ~1,537 for everything else. `commitments` also measure 2.00 cells/entry, so roughly **768 concurrent unswept commitments** put the account over — ordinary launch-day traffic, or ~38 GRAM of deliberate spam. Past that every state write fails in the action phase with code 50, *including the admin ops an operator would use to respond*. `names` cannot shrink. | The right fix is to **re-derive `NAMES_SOFT_CAP` from the real budget minus a commitment/auction allowance** rather than from a round number — an economics decision (it caps the sellable namespace). Related: at the cap `Commit` refuses unconditionally, so a lapsed name cannot be re-registered by the public at all, only via `AdminMint`. Both want the same decision. |
| **N4** | **Admin can void an already-won auction and then take the name.** `SetNormalizationPolicy` is un-timelocked and untargeted; changing it makes `SettleAuction` take the abort branch for **every live lot**, including ones whose clearing price is already public. `CancelAuction` deliberately refuses a lot holding a bid ("never strand a bidder"); this is a second, unguarded door to the same outcome. Confirmed: 150 GRAM bid refunded, lot deleted, admin `AdminMint`s the name permanently. | `LockNormalizationPolicy` closes it completely (verified: `SetNormalizationPolicy` after lock → 438). **Recommend pulling that lock before the first auction** and recording it as a launch-runbook step. Patching the contract instead would duplicate a lever that already exists. |
| **N5** | **The on-chain namespace floor accepts ZWJ sequences the off-chain normalizer rejects, at the wrong tier price.** Measured through the shipped `checkName`: `🐶`+ZWJ+`🐱🐭` → exit 0, **units 2**, while the normalizer rejects it `not_emoji`. A non-RGI ZWJ sequence renders as its component glyphs, so it displays as three emoji, impersonates the genuine 3-emoji name, and sells at the **2-emoji tier price**. (The VS-16 half of this is already acknowledged in-code as an accepted residual; the ZWJ half is not discussed anywhere.) | Closing it properly needs RGI data the TVM cannot hold. The cheap partial — count a ZWJ-joined run by its component emoji **for pricing** — removes the tier arbitrage without touching validity, but it is a **pricing-policy change** and belongs to you. Matters exactly as much as the stated premise that the on-chain rules are a floor a compromised signer cannot get under. |
| **N6** | **A `syncNonce == 0` item cannot convey ownership but can still direct resolution.** R17-3 blocks *transfer* at nonce 0; records and `dnsresolve` were left ungated, and since R12 whoever controls the item controls where the name points. An admin-door mint over a name the registry already holds gives its owner a live wallet record while the registry names someone else. | Admin-gated (requires the collection admin key), and `AdoptItem` repairs it permissionlessly — but nothing *detects* it. Gating record writes on `syncNonce != 0` is the one-line fix; flagged rather than applied because it would also freeze legitimate foundation-seeded items, which are minted at nonce 0 **by design**. Your call on which behaviour you want. |
| **N7** | Genesis `commitMinDelay` / `commitMaxAge` are unbounded — the setter enforces `[60, 3600]` / `[3600, 604800]`, the constructor enforces nothing. `commitMinDelay = 0` voids the front-run defence *silently*. | The shipped wrapper's defaults are correct (60 / 86400) and it validates `adminTimelock`; the exposure is a hand-rolled or forked deploy. Recommend mirroring the R17-11 defensive assert. Low, and adding a genesis assert changes the contract for a case correct tooling cannot produce. |
| **N8** | An unbid auction lot blocks its name against every issuance path and only the admin can clear it (`SettleAuction` refuses `endsAt == 0`, which is un-set until the first bid). Admin-key loss makes that name unregisterable by anyone, forever. | Suggested shape: permissionless cancellation of a lot with `highBidder == null` after `AUCTION_MAX_DURATION` — no bidder can be stranded by construction. Not applied because it adds a new op to the auction state machine, which deserves its own review round. |
| **N9** | `DeleteName` (and `UpdateNameExpiry`) are **unreachable** — the registrar contains no emitter — so the resolver has no eviction path and its `names` dict grows monotonically. Lapsed entries are masked, never pruned. | Moot in the shipping config (`resolvers: []`, per `deployPlan.ts`), and the resolver is retained only as an escape hatch. Worth resolving before any `AddResolver` is ever sent. |
| **N10** | The anti-self-referral guard (`referrer != buyer && referrer != payer`) is satisfied by using three addresses, giving every registration a standing `referralBps` discount and understating `traction()` by the same amount. | Arguably an accepted property of any identity-free referral program — but **the code comment asserts the opposite property**, and the cost of the guard as written is one extra wallet. Fix the comment, or accept it knowingly. |
| **N11** | The collection's constructor accepts a `commonContent` and a `royalty` its own setters refuse. Measured on a hand-built genesis: `get_nft_content` exit 8 for **every** index; `royalty_params()` publishing denominator 0 (a divide-by-zero for every TEP-66 reader). | The shipped `assertDeployableCollection` mirrors both checks, so correct tooling is safe; recoverable post-deploy via `SetContent` / `SetRoyalty`. Flagged because the contract is the artefact that gets verified, and the file's own premise is "the constructor must not accept what the setter refuses". |
| **N12** | Names at exactly `MAX_NAME_BYTES` (111) **overflow a 1023-bit cell in root-walking clients.** tonweb and MyTonWallet gate the self-byte prepend on `rawDomain.length < 126` counted in **UTF-16 units** — a guard written for ASCII. Emoji labels are ~2 units per 4 bytes, so it never fires; the buffer reaches 128 bytes = 1024 bits and tonweb throws `BitString overflow` client-side. | Client-side, not a contract bug. Either cap `MAX_NAME_BYTES` at 110 in a future version, or state in the integration kit that 111-byte names are unresolvable in root-walking clients. MyTonWallet is unaffected in practice (it strips the suffix and sends 113 bytes). |

### Two fixes I wrote and then reverted

Recorded because the reasoning is the useful part, and both are now documented in-place so the next round finds it rather than re-deriving the finding.

- **Collection `Mint` rejecting `expiresAt == 0`.** An auditor correctly observed that `0` passes the `<= now + 10y + grace` bound while meaning *never-expires* at the item — falsifying the in-code claim that "there is now no path by which this collection writes an expiry the registrar would refuse". The observation about the *sentence* is right; the fix was wrong. `0` is the **documented, exercised** representation of a foundation reserved single, asserted by four existing test files. The comment was narrowed instead: the horizon bounds every *finite* term, and the two sentinels (`0`, foundation-held; `PERMANENT_EXPIRY`, minter-only) sit outside it deliberately, each reachable from exactly one sender.

- **Item `adopt` writing `expiresAt` extend-only.** The asymmetry against `UpdateExpiry` is real, but correct: `UpdateExpiry` is a term *edit* on the issuance the item already holds (nothing legitimate shortens one), while `adopt` is *reconciliation* with the registry after a divergence, firing only when the nonces differ. An extend-only guard there would let a stale item keep a term the registry has already replaced — reintroducing H2's harm from the other side. The value is also not attacker-chosen: it is read from the registrar's record, and `AdoptItem` refuses outright for a nameHash the registry does not hold.

---

## 4. TSA symbolic analysis — and an honest coverage statement

TSA v0.5.3, run per the skill's methodology against a **driven** `c4` (three registrations, collection and resolver wired, a live auction lot holding 500 GRAM of escrow) rather than a pristine deploy state. Standard checkers plus seven custom checkers, plus two inter-contract chains.

**Zero results** from: drain-check (all four contracts), replay-attack (N/A — no `onExternalMessage` anywhere), bounce-check, registrar solvency, destination-agnostic value-out, admin-write-guard, `dnsresolve` bits-bound, and both inter-contract chains. **Every zero is backed by a positive control** — the checker was re-run with its predicate inverted and confirmed to fire, and both chains were confirmed to traverse end to end.

The three findings TSA did produce are L1 above.

**What TSA could not reach — this matters more than what it cleared:**

- **The auction subsystem is completely invisible.** `DICTUGET` on `st.auctions` kills the state on the *found* branch (the `Auction` struct is too wide for TSA's dict-value model). `hasAuction` / `minNextBid` / `auctionEndsAt` return **0 executions** while the `names`-dict getters return correct values. So `PlaceBid`'s accepted-bid branch, `SettleAuction`, `CancelAuction`, the escrow ledger and every escrow release are **unanalysed**. *The drain-check zero on the registrar says nothing about the 500 GRAM of custodied escrow.*
- **SHA256U is unimplemented in v0.5.3.** The commit-reveal gate is keyed on `commitmentHash(...)`, which TSA cannot invert, so **no `Reveal` can pass**. Audit-only stubs recovered the deeper paths (issuance with the resolver fan-out was reached, and all custom checkers still returned zero there) — but only through an over-approximation.
- **Throw-site coverage on registrar receivers: 29 of 47 exit codes (62 %).**
- **bounce-check is vacuous on the registrar and resolver** — all 13 registrar sends are `NoBounce` and the resolver emits nothing, so a control that fires on any bounce returns 0 for both. It is a genuine negative only for the collection and the item.
- **`--analyze-all-methods` arithmetic results are artefacts** — all map to internal Tolk helper procedures invoked with unconstrained stacks (method ids 13–17; public getters are ≥ 65536). Not reported as findings.

The auction blind spot is the one worth acting on: it is the subsystem holding the most value and the one TSA can say least about. Manual review covered it (see N4 and the value-flow lens), but symbolic coverage there is absent, not clean.

---

## 5. `.emj` — shipped as a co-equal zone label

Per your decision: **two extensions, one name.** `🚀🌙.emj` and `🚀🌙.emoji` are the same name, the same NFT, the same owner, the same records. A user may type either.

**On chain** (`emoji_nft_collection.tolk`): the router gained a second zone-label branch. `"\0emj\0"` = `00 65 6d 6a 00` (40 bits), consuming `\0emj` (32 bits) and leaving the trailing separator — byte-for-byte the shape the `.emoji` branch uses and the shape mainnet's config-#4 root uses after eating `\0ton`. The two prefixes cannot collide: they agree on `00 65 6d` and diverge at the fourth byte (`0x6f` 'o' vs `0x6a` 'j'), and they are chained `else if` so at most one arm can ever match.

Because the zone label is consumed *before* the name label is read, both suffixes converge on one `index = sha256(label)` and therefore one item address. **No storage change, no second registration path, no migration.** A name bought as `.emoji` answers as `.emj` from the block this code is live.

One correctness improvement came with it (**R23-EMJ**): a *bare* label equal to a zone label — `"emoji\0"` / `"emj\0"`, the shape an item-style `.ton` parent delivers — now answers as the **zone** rather than delegating to `item(sha256("emoji"))`. Previously the same zone label resolved as the zone under one parent shape and as a name under another, which was the single input where the router's root-agnostic equivalence did not hold. It is also what makes "an emoji-only namespace cannot contain `emoji` or `emj`" a rule of the collection rather than an inherited assumption about the registrar's filter.

**Off chain**, the integration kit now exports `ALIAS_ZONE_SHORT = 'emj'`, `ALIAS_ZONES = ['emj','emoji']` and `ZONE_SUFFIXES = ['emj','emoji','emojiverse.ton']` — ordered shortest-first, because MyTonWallet's `getDnsDomainZone` iterates in **reverse** so the longest suffix wins a tie. Every suffix-touching site was made alias-aware: the parser's suffix split, `matchEmojiZone`, the `foreign_zone` message, `assertTonapiSafe` (note `.emj` hits tonapi's 48/52-byte trap at label lengths 44 and 48 — both reachable inside the 7-emoji cap), and `tonapiClient.backresolve`'s filter.

**Per-client change list:**

| Client | What `.emj` needs |
|---|---|
| **MyTonWallet / Gram** | **One** zone entry, three suffixes. `suffixes` is a real array and the VIP zone already ships three on one resolver. No second entry. |
| **tonapi / opentonapi** | Two mechanisms. `ZoneAliases` is `map[string]string` → add `.emj → .emojiverse.ton`, one line, no shape change. `DomainSuffixes` is `map[AccountID]string` — **one collection, one display suffix** — so `.emoji` and `.emj` are *not* both representable; use `.emojiverse.ton` (the `.vipx.ton` precedent). Now stated explicitly in the kit. |
| **Tonkeeper** | Suffix-blind. Add the collection to `KnownNFTDnsCollections`; the displayed name comes from tonapi's single suffix. |
| **toncenter** | Not config — `process_domain_and_dns_data` is compiled in with two hardcoded addresses. Needs a source patch; our `get_full_domain` already satisfies the existing `.t.me` code path verbatim. |
| **tonweb / OpenMask** | Root-walking; served by the on-chain branch above. Subject to N12. |

The Go alias patch was reconstructed, `git apply --check` clean, hunk headers recomputed (the previous diffstat was wrong — it claimed 86 lines for an 84-line hunk), and its added logic extracted into a scratch module: `gofmt` clean, `go vet` clean, `go test` 4/4 including new `.emj` rewrite/case/near-miss cases.

---

## 6. Ecosystem conformance — verified against upstream, not against our own comments

Every claim was re-checked against the real spec text and real client source. **TEP-81, TEP-62, TEP-64 and TEP-66 are conformant on every normative point.** The router behaves byte-for-byte like `ton-blockchain/dns-contract` on the paths real clients walk. Notably we are *stricter* than tongo, which has no upper bound on `ResolvedBits` and would panic on a lying resolver.

Three repo claims were **wrong** and are now corrected:

1. **"toncenter `ton-index-go` `DetectInterface` probes for the `dnsresolve` id"** and *"free side effect: toncenter starts reporting `["dns","nft_collection"]` for us with no outreach at all"* — **false.** toncenter's detection lives in `ton-index-worker`, whose detector set is `JettonWallet / JettonMaster / NftItem / NftCollection` (+ `NftSale`). There is **no `dns` interface and no method-id probe**; DNS data is a sub-field of `NftItemDetectorR` gated on a compile-time two-address list. There is no free side effect — toncenter requires a source patch. This materially changes the adoption plan.
2. **The two shipped zone descriptors disagreed** — `emojiZone.ts` had `['emoji']`, `zoneDescriptor.ts` had `['emoji','emojiverse.ton']`. Since MyTonWallet's matcher is suffix-driven, whichever a reviewer copied decided whether `🚀🌙.emojiverse.ton` resolved in the wallet. Reconciled to one list, with the drift written up in-comment and pinned by a new test.
3. **`emojiZone.ts`'s `isLinkable` doc block contradicted its own value** — the prose said *"Shipping `false`: a write path we do not need on day one"* while the shipped value is `true`. The value is correct (the item does accept `change_dns_record` 0x4eb1f0f9, and MyTonWallet's "link domain to wallet" sends exactly that to the item). The doc block was rewritten.

---

## 7. Recommended next steps

1. **Bind the attestation to the buyer or the commitment (N1)** before mainnet — the only finding here that is a live name-theft primitive, and the only one whose fix needs the signer service to move in step.
2. **Pull `LockNormalizationPolicy` before the first auction (N4)**, as an explicit runbook step.
3. **Re-derive `NAMES_SOFT_CAP` from the measured cell budget (N3)**, and decide the lapsed-name-at-cap behaviour with it.
4. **Decide the ZWJ pricing question (N5)** — tier arbitrage is the concrete cost.
5. **State the `SetNftCollection` one-shot risk in the runbook (N2)** rather than carrying it silently.
6. Re-run TSA when the `Auction` struct is next touched — that subsystem currently has **no** symbolic coverage.
