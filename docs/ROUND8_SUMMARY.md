# Round 8 — findings, amendments, and what changed

**July 31, 2026 · 694 tests green across 49 suites · typecheck and table check clean**

This round started as a question about how Fragment's `.t.me` names resolve and
ended up rewriting the integration strategy, fixing a funds-misdirection bug, and
nearly doubling the blocked-confusable tier on measured evidence.

## Contract hashes (this build)

| Contract | Code hash | moved this round |
|---|---|---|
| `emoji_registrar_v4.tolk` | `8D600261C6EFDB8B` | yes — R8-3, R8-4, R8-7, R8-12 |
| `emoji_nft_collection.tolk` | `94C259AAB7939635` | yes — R8-1 |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` | yes — R8-2 |
| `emoji_nft_item.tolk` | `3FF8D685D50E6310` | yes — R8-11 |

`policyHash()` = `45381edfaf5066c71d80bca440939eedee8d363583989976a30de4e06051cadd`
Emoji table: 1333 code points, 722 sequences, sha256 `ee0cd2110cdaa110…`

**The vanity address must be re-mined.** Every item address derives from the
collection's, and the collection hash moved.

---

## 1. The mainnet root, measured rather than argued

Pulled the real config-#4 root off mainnet with everything it points at and loaded
it into the sandbox. `tests/fixtures/mainnetDns.ts` + `tests/MainnetDnsChain.spec.ts`
(15 tests), readable trace via `scripts/mainnet-dns-walk.ts`. Offline, in CI.

- Root storage is **three addresses, 801 bits** — no dictionary, no owner key, no
  setter, and `recv_internal` drops everything. **Immutable.**
- Exactly three zones: `ton\0` (24 bits), `me\0t\0` (32), `ton\0www\0` (56).
  `emoji`, `emj`, `me`, `tg`, `vcard`, `eth` all return 0 = lookup failed.
- **`t.me` is a PEER of `.ton`, not a child.** A two-label entry in the root's own
  code, one hop, straight to Fragment's collection. So there is no client-side back
  door — but the zone list already carries a second commercial zone plus the
  editorial `www.ton`, which is the precedent that matters.
- **Acquiring `emoji.ton` cannot produce `🚀.emoji`.** The root returns 0 for
  anything under `emoji` before any `.ton` domain is consulted. Earlier phrasing
  that put `emoji.ton` "one dot from" `.emoji` was wrong and is retracted.
- Byte contract, both shapes in one chain: zone resolvers leave the trailing `\0`;
  the terminal item eats it and hands the remainder bare. That is why our
  leading-`\0` skip must be conditional.

Config param 4 is **not** in the critical list (param 10), so a change takes the
normal path: win 2 of at most 6 rounds, ≥3/4 of validators by stake weight each
round, ≥~11.6 days stored.

## 2. R8-1 — the one-address zone

Every third-party DNS zone the ecosystem recognises is one contract that is both
the TEP-62 collection and the TEP-81 responder. Five of five. Six integrations take
one address per zone and four compare it against `nft.collectionAddress`.

Our split meant **neither** of our addresses worked. Fixed: the collection now
answers `dnsresolve` with a delegating stub, mirroring
`dns-contract/func/nft-collection.fc:119`. One address, both jobs, and the stub
reads no records and holds no authority.

The resolver is now a **pointer** in collection storage with
`SetResolver`/`ApplyResolver`/`CancelResolver`, guarded exactly like `minter` —
instant while bootstrapping, staged behind 48h after `LockHandover`. One message
moves every name in the collection to a new record contract, with no per-item state
touched. `tests/R8OneAddress.spec.ts` (10 tests).

Free side effect: toncenter's `DetectInterface` will report us as
`["dns","nft_collection"]` with no outreach, because it probes get-method IDs.

**Adding a parent still costs nothing** — `emoji.ton` post-acquisition is one
`change_dns_record` on its NFT item, zero changes here.
`tests/R7RootAgnostic.spec.ts:259` pins it.

## 3. R8-2 — a renewal could resurrect a dead binding (HIGH)

Found by three independent audit lenses converging on one mechanism.

Past `expiresAt + GRACE` a name is nobody's, but its entry stayed in the dict with
the last holder's owner and records. `UpdateNameExpiry` re-armed whatever it found,
so **one ordinary renewal made that dead entry live again with the seller's owner
and the seller's wallet record.** The resolver answered with the seller's address
for a name the buyer owned; the buyer could not repair it (403); and the seller
regained `SetRecord` and could re-point the live name anywhere for 0.1 GRAM.

Fixed: a dead entry is **dropped**, not extended. The name reverts to unknown and
the registrar's authoritative `SyncNameOwner` re-creates it correctly. Deliberately
silent rather than a throw, because the registrar fans these out with
`IGNORE_ERRORS` and no bounce. `tests/R8StaleBinding.spec.ts` (8 tests) covers both
the fix and that live names and names inside grace still renew normally.

## 4. R8-3 / R8-4 — the confusable matrix, re-measured

**R8-3.** `dns.ton.org/about.html` states the Foundation's whole position on emoji
domains in one sentence and names 😗/😙. Those were only WARN-tier. Now blocked on
chain with exit 450, survivor 😘. Our argument that TEP-81 delegates name policy to
the zone contract only carries weight if their published example is one we already
refuse.

**R8-4.** A measured pass. Real vendor artwork (Apple, Google/Noto, Twemoji,
Facebook) rendered at **16px** — the height of a wallet address row — with mean RMS
distance across vendors. Calibration: the same emoji drawn by two vendors differs by
0.233 median, the **3rd percentile** of the distance between *different* emoji.
Shape is not a portable identity cue.

One uniform rule, so the tier cannot grow by taste:

> block if **d < 0.10**, or **d < 0.145** when a member is top-100 by use and the
> difference is not hue, or when the difference is **pure size**. Everything else
> warns. **Hue is never a blocking reason** — that would delete the coloured
> namespace this project deliberately protects.

Twelve new groups, 23 emoji: 😐 😑 😶 🫤 (folded into the 😕 group) · 😀 😃 😄
(survivor 😆) · 😌 · 🫢 · 👿 · 😫 · 💞 · 🖐 🖖 · 🔂 · 📂 · 📥 · ◻ ◽ ▫ · ◼ ◾ ▪.

**The strongest single finding:** d(😕,😐) = **0.044**, tighter than ☹/🙁 = 0.054 —
a pair the frown group already blocked. The block had a hole closer to its own
survivor than its own members.

Weighting note that changed several calls: emoji popularity in *messaging* is
face-dominated, but in *identifiers* it is object-dominated — an analysis of 8,262
emoji domains found hearts, fire and rockets on top and "not a single emoji face in
the top 20". Faces are cheap impostors, not valuable targets. Which is why 💕/💞
(rank 7, hearts the most-registered class) outranks any face pair here.

**Measured outcome worth stating: the risk ceiling dropped a band.** Nothing in the
namespace now reaches `high` — the worst case is ⬆️⬇️ at 69/`elevated`. Blocked
tier is 63 of ~2000, about 3%.

Reviewed and **declined**, recorded so the decision is not re-litigated: hue-only
pairs (🧡/💛, 💵/💴, 📕/📙, 🚗/🚕, ⭐/🌟, 😍/🤩) → warn; ⬆️/⬇️ and ⬅️/➡️ (orientation is a
robust human cue, the metric is blind to it); ❕/❔ and ➕/➗ (low-ink artifacts); keycap
digits (real name value, and blocking them deletes a desirable class).

Two things to record but not act on: Unicode's `confusables.txt` asserts
🌒 ≡ 🌙 and 🍎 ≡ 🍏 — the only emoji-emoji equivalences in the whole file. Measured
at 0.510 and 0.275, i.e. plainly distinguishable; the mapping derives from
monochrome line art, not colour emoji. Do not import it, but expect it cited.

## 5. Typed-form gap — still open, still launch-blocking

`dnsresolve` hashes query bytes verbatim while the off-chain normaliser folds VS-16
**per emoji, in both directions**. Ordinary phone typing is fine; **paste is not** —
copy `⭐️⭐️` off a web page and the bytes do not match the stored `⭐⭐`.
`tests/TypedFormResolution.spec.ts` proves both directions. None of the other 663
tests could see it, because they all pass the same string to registration and
resolution.

Fix: strip variation selectors in `dnsresolve` and key on the stripped form. **This
must be decided before `LockNormalizationPolicy()`** — it changes the lookup key,
which that lock freezes forever.

## 6. Integration package

- `integration/emojiZone.ts` — the descriptor an integrator copies. Suffixes,
  address, categories, parent list, and the emoji-admitting `baseFormat` regex
  (validated against all 723 sequences and 1333 code points).
- `integration/README.md` — drop-in snippets for MyTonWallet, tonapi, tonweb.
- `tests/IntegrationDescriptor.spec.ts` (12) — pins the regex to the frozen table
  and asserts every parent suffix keeps the longest legal name inside tonapi's
  127-**byte** cap. Ours is 126. One byte of margin.
- `docs/TON_OUTREACH_BRIEF.md` — who to contact, in what order, with the objections
  quoted verbatim and answered, plus a reference index of the official TON resolver
  code and documents.
- `wrappers/tonDnsClient.ts` now prepends the TEP-81 self-reference byte, like every
  production client. It did not, which made it the odd one out.

## 7. Live on mainnet

`emojiverse.ton` is owned by `0:d804a9fe…8218`, expiring 2027-07-25, delegating to a
resolver at `0:ff4142e8…04f5` that predates this build. `🧪🧪.emojiverse.ton`
resolves through public infrastructure today. **The launch path needs no
integration work to RESOLVE** — every remaining blocker on it is input validation
and display.

## 7b. The security sweep — and what it found in my own round-8 work

Six adversarial lenses over the round-8 diff and the resolver, then independent
refutation. **Five defects survived, and all five were introduced BY round 8.** That
is the argument for auditing a diff rather than a release.

**R8-6 · the worst one, and it is mine.** R8-1 gave the DNS pointer "the identical
R7-11 treatment" — and left out the half of that pattern which lives in a different
handler. `AcceptAdmin` cleared `pendingMinter` but not `pendingResolver`. So:

```
t0          outgoing admin sends ChangeAdmin(successor)
t0+48h-1m   outgoing admin, still in the chair, stages SetResolver(evil)
t0+48h      successor accepts.  handover() reads completely clean.
t0+96h      ANYONE sends the permissionless ApplyResolver.
            Every name in the zone now resolves through the revoked admin's contract.
```

Reproduced end to end: a name alice owns, with alice's own record intact in the
honest resolver, paid mallory. Recovery cost a further 48 hours, because the new
admin's own `SetResolver` stages behind the same timelock. This is the same class as
R7-12, on the most load-bearing slot round 8 added, and I made exactly this mistake
once before in round 7. Fixed, plus a new `handover_dns()` getter, because the
warning window a successor is told to read had no DNS field.

**R8-7** · a renewal in the last seconds of grace could delete the name from the
resolver: the registrar cleared the grace check at T, the term-only push landed past
`expiresAt + GRACE`, and R8-2's drop fired on a name the holder had just paid for.
The renewal push now carries the owner, so it is authoritative rather than
incremental. **Side effect, recorded rather than hidden:** a renewal now also seeds a
late-added resolver, which narrows O-5. Records still do not migrate.

**R8-8** · the unconditional `\0` prepend pushed the longest legal name's query to
128 bytes / 1024 bits — one over a cell — so the names a buyer pays most for could
not be resolved by the client we hand to integrators. tonweb has the same guard but
measures UTF-16 units, so on an emoji name it never fires. Ours counts bytes.

**R8-9** · a record cell carrying the right tag and nothing else made `parseRecord`
throw outside `resolve()`'s try/catch — an uncaught exception on an integrator's
send screen instead of a clean miss. Any name owner could do it to their own name.

**R8-10** · the chain refuses blocked emoji by BYTE as it walks a name, so 😶‍🌫️ FACE
IN CLOUDS — whose base is the newly-blocked 😶 — sat in the frozen, policy-hashed
table while no issuance path could mint it. The V7-32 class exactly: the buyer pays
for a commit, then the reveal throws 450. The normaliser now mirrors the chain's byte
test, so the two agree **by construction** rather than by a list someone remembers to
update. Exactly one sequence out of 2056 was affected.

Refuted after independent checking: two claims about the zone pointer that turned out
to be documentation imprecision rather than defects.

Raw reproduction tests: `audit/round8-security/`. Fixes and regressions:
`tests/R8Security.spec.ts` (13 tests).

## 7c. The full-surface sweep — the registrar, auctions, NFT layer, issuance, ops

Six lenses over the surfaces no prior audit reached. All six hunt lenses completed;
**the verification phase died on a session limit**, so everything below except
R8-11 is REPRODUCED BUT NOT INDEPENDENTLY REFUTED. Raw tests:
`audit/round8-full/`.

**R8-11 · `isReserved` was a one-way trap (HIGH, two lenses, verified and fixed).**
R7-5 pinned the flag at first init to kill a mid-life flip that both froze a live
asset and handed the admin a standing re-take right. Correct — and it left no way to
CLEAR the flag. So a foundation single later released, by AdminMint or by being won
at auction, stayed non-transferable forever. One lens paid a **300.5 GRAM hammer
price** for an asset its winner could never sell. That is the reserved 33 — the
highest-value inventory in the namespace.

Fixed by making the two directions asymmetric, because they are: **write-once ON,
always clearable OFF.** Setting it mid-life is a seizure primitive and stays
refused; clearing it releases an asset into the market and is always safe. R7-5's
property is preserved exactly.

The fix turned out to close a second hole in the same motion. `isReserved` was also
an *unconditional reassignment licence*, so an admin could re-take a released single
outright and the permissionless heal would then propagate the theft to the registry
and the resolver. With the flag cleared on release, that mint is refused 411 like any
other live name, and the resolver never names the seizer.
`tests/R8NftLayer.spec.ts` (12 tests, promoted from the sweep with its
bug-asserting expectations inverted, including a 120-op cross-contract fuzz).

**Also fixed: the deploy sequence was missing a step I added.** R8-1 made the
collection the zone's `dnsresolve` responder, shipping with a placeholder pointer —
and `LAUNCH_READINESS.md` step 1 never gained `SetResolver`. Miss it and every name
in the zone delegates to the wrong address, while direct queries to the record
contract still work, so it reads as a wallet bug rather than a wiring one. Step 1 now
names it and says to confirm with `handover_dns()`.

**Verified by me on 2026-07-31** (the workflow's verifier phase died on a session
limit, so I read the code and re-ran every reproduction myself). All eight still
reproduce. Two of them cannot be settled in sandbox at all — they turn on what a
REAL WALLET puts on the wire — and those are written up as a local-net protocol in
`docs/LOCALNET_VERIFY_R8.md`. Carried into the next round:

| finding | severity | why it is not fixed here |
|---|---|---|
| ~~A failed acquisition confiscates the payment when the inbound message is non-bounceable~~ **FIXED, R8-12** | high | **needs the local net.** Every `Reveal` guard is `assert…throw`; a bounceable inbound refunds, a non-bounceable one does not, and `onBouncedMessage` is a deliberate no-op. Mitigation available today with no contract change: publish the registrar's `EQ…` (bounceable) address form everywhere, since TON Connect encodes the flag in the address string |
| `AdminImport` resets `syncNonce` to 1, divorcing registry from item if the mint is refused | high | **confirmed by reading** — `issueName` sets `nonce = 1` whenever the registrar has no prior record. Do not import into a namespace with pre-existing items until fixed |
| An unrecognised opcode absorbs the payment at exit 0 | medium | **confirmed by reading** (`else => { return; }`). Deliberate, so the fix is a product call: throw on unknown ops and add a dedicated `TopUp`, making client mistakes loud instead of expensive |
| `freeBalance()`'s rent reserve is constant against a storage obligation linear in `totalNames` | medium | needs a rent model, not a constant |
| Self-referral survives R7-13 with one extra wallet | medium | **confirmed and not fixable on chain** — no check distinguishes a sybil from a real referral. Treat the public rate as a standing discount and price for it |
| `totalEscrowed()` is an unbounded admin-controlled loop | low | V7-16 bounded the other two loops; same treatment |
| `SettleAuction` has no `refundExcess` | low | one-line, but batch it with the above |
| The winner's term runs from settle, not from close | low | product decision, not a defect |

## 7d. R8-12 — confirmed on a live network, and fixed

**Verified on the user's MyLocalTon instance, 2026-07-31.** OpenMask — the wallet
this project forked for its own demo — was handed the `EQ` (bounceable) form of a
throwaway address and sent the message **non-bounceable anyway**. The probe address
came back:

```
"balance":"50000000"      the 0.05 TON, still there
"state":"uninitialized"   at an address with no contract
```

Bounceable to an empty address always bounces. The money staying is proof the flag
was stripped.

Consequence: every `assert … throw` in the paid handlers **confiscated the buyer's
whole payment** — 20-110 GRAM per registration, 300+ per bid — on the most likely
failure in the system, from the wallet most likely to be used.

**"Require bounceable" cannot fix this.** The throw that would enforce it is
defeated by the same bit. The only fix is not to throw.

So the four realistic user failures in `Reveal` (no commitment, too new, expired,
signature expired) and the three in `PlaceBid` (no auction, ended, bid too low) now
**refund the inbound value and return**, carrying a `RejectedRefund` (op
`0x7e3a11c5`) whose body holds the exit code that would have been thrown. The buyer
gets their money AND a machine-readable reason; an indexer can tell a rejection from
a top-up. Every call site is before any state write.

`tests/R8NonBounceable.spec.ts` (4 tests) drives the registrar with `bounce: false`
exactly as OpenMask does. Eleven assertions across seven existing suites moved from
"throws code N" to "refunds with reason N" — the behaviour change is real and the
suite now states it.

**Still to decide:** whether to extend this to `RenewName` and `MakePermanent`. The
scope chosen was the four likely failures plus bids; those two are lower-traffic and
lower-value but the same hazard.

## 8. Outstanding, in priority order

1. **Variation-selector fold.** Launch-blocking, irreversible after lock.
2. **Record shape validation on `SetRecord`.** A holder can store a wallet-category
   record with a wrong tag and make a strict client throw rather than return
   not-found — confirmed against MyTonWallet's parser, whose caller only swallows
   errors containing `exit_code`.
3. **`dnsresolve` + `get_domain` + `get_last_fill_up_time` on the item.** toncenter's
   indexer calls the first two on the item; without them we produce no index row.
4. Anycast wallet record: stored address ≠ address a `@ton/core` client sends to.
5. Category-cap state exhaustion: past the dict limit `SyncNameOwner` for a new name
   fails in the action phase, but `IGNORE_ERRORS` + no bounce means registration
   succeeds and the name silently never resolves.
6. `ApplyRegistrar` race: a registrar staged by the outgoing admin lands under the
   successor.
7. Re-mine the vanity address.
8. Full re-audit against the changed contracts.

Items 4–6 are unverified — the adversarial pass did not run. Their reproduction
tests are preserved in `audit/round8-swarm/`, deliberately outside the CI glob
because several assert a bug and go red once it is fixed.
