# R14 — the broad sweep

Ten independent specialists, each on an angle the previous seven rounds never
took, then every finding triaged, fixed and pinned.

R7–R13 were all the same methodology pointed at different code: a person imagining
an attack and writing it down. That method has sharp diminishing returns — by R13
it was mostly finding the fixes from R12. This round changed the *method* instead
of the target.

**Build after this round**

| contract | hash |
|---|---|
| `emoji_registrar_v4.tolk` | `6F732039BAD49113` |
| `emoji_nft_collection.tolk` | `7CF94061444275C5` |
| `emoji_nft_item.tolk` | `BC2C3326515DD0BE` |
| `emoji_resolver_v2.tolk` | `80F5745235B51CAD` (legacy, not deployed) |

Suite: **78 files / 1,400 tests**, `npm run ci` green.

**The item hash moved, so every item address moved. The collection vanity salt
must be re-mined before the first mainnet mint.**

---

## The ten angles

| angle | method | what it was for |
|---|---|---|
| Property-based invariant fuzzing | 49 predicates re-checked after every step of 7,820 random operations, with a seeded PRNG and a shrinker | find what nobody thought to imagine |
| Economic solvency | the price surface across GRAM's full historical band, rent modelled over 10 years and 32k names | is the business coherent, not just safe |
| TEP conformance | 62/64/66/81 differentially against the reference FunC implementations | will marketplaces and indexers actually work |
| Independent integrator | build a client from the **docs alone**, no wrappers | the failure mode is documentation, not code |
| Concurrency | every pair of operations raced, message reordering | what breaks between blocks |
| Unicode / normalization | the full RGI set, adversarial codepoints, frontend-divergence | the hash-determining rule |
| Governance | the whole timelock lattice, every handover permutation, key compromise | what an admin can do, and what a thief can |
| Signer attestation | the trust model, replay, key compromise, the policy hash | the one off-chain dependency |
| Griefing economics | cost to attacker vs damage done | availability, not theft |
| Migration | **execute the v4→v5 runbook at scale, then break it** | the highest-consequence untested procedure |

---

## The findings that mattered

### The attestation did not bind the issuance path — HIGH, exploitable

The signer commits to `(nameHash, emojiCount, contentHash, sigValidUntil,
policyHash)` and the registrar's address — but **not to which handler consumes
it**. `Reveal`, `StartAuction`, `AdminMint` and `AdminImport` all verified against
the same preimage, so a signature minted for one was valid for all four.

That is severe during a migration and needs no key leak: `AdminImport`
attestations are generated in bulk for the entire registry and handed to an
operator's script. Anyone who saw one — in a log, a queue, a repo — could spend it
in a **public `Reveal`** and take the migrant's name. Reproduced: exit 0, name
issued to the replayer.

Fixed with a purpose byte in the domain-separation preimage. A signature for one
path is now structurally invalid for the other three, pinned as a full 4×4 matrix.

### `sigValidUntil` had no upper bound — HIGH

The wrapper's own default was `4102444800` — the year 2100 — making every
attestation a **73-year bearer credential**. Measured: a signature harvested from a
*successful* reveal re-registered the same name after it lapsed a year later, with
the signer never contacted. Now bounded at one hour on all four signing paths.

### Commitment bloat closed registrations for everyone — HIGH, availability

`Commit` is permissionless and a commitment cost **0.02 GRAM for the same two
cells of state a 1.5 GRAM name buys** — a 75× discount on the scarce resource,
never reclaimed unless somebody swept. Measured: **~721 GRAM fills the registrar to
TON's 65,536-cell account ceiling**, after which every state-writing message aborts
in the action phase — registrations, renewals, settlements and admin ops alike.
`totalNames()` does not move, so monitoring built on it is blind to the attack in
progress.

`SweepCommitment` existed but **paid nothing**, so nobody ran it. It now pays a
bounty out of the swept commitment's own deposit, so cleanup is economically
automatic rather than dependent on the operator noticing. With the deposit also
raised, the numbers invert:

| | before | after |
|---|---|---|
| one-off fill to the ceiling | ~721 GRAM | **~1,704 GRAM** |
| *holding* it full | free, forever | **~1,704 GRAM per window** — ~40,900/day at the 1h floor |
| sweeper economics | −0.0009/sweep → nobody sweeps | **+0.0122/sweep** |
| registrar per commit+sweep | +0.02 | **+0.03 — the spam funds its own cleanup** |

### The documented migration destroyed every holder's records — HIGH

The v4→v5 runbook had never been run. Executing it literally, at 253 names across
every tier and lifecycle state: **two steps are refused outright by the contracts,
one step is missing entirely, its reconcile condition can never be satisfied on a
real book, and its closing claim that holder records survive is false.**

- Step 10 funds imports at `ops + 0.1 GRAM`; the contract asserts `ops + 0.3`, so
  **every import fails with 406**.
- Step 8 omits `ApplyMinter` — with `LockHandover` pulled, as the launch checklist
  instructs, `SetMinter` only *stages* behind 48 hours. Followed literally, every
  import writes a registry record with no NFT.
- Step 11 reconciles `totalNames == snapshot`; lapsed names are correctly refused
  (455), so any registry over a year old can never satisfy it.
- "v4 is inert at this point" is false — measured `AdminMint` exit 0 with a record
  written, and registration, renewal and auctions all still taking money.
- **Holder records: 8 → 0.** The documented ordering makes the import authoritative
  at the item, which wipes records by design. Also lost: `syncNonce` (so a
  transferred name's registry and NFT disagree *permanently* after migration),
  `isReserved` (a reserved single silently becomes transferable), revenue counters,
  outstanding commitments, and any live auction's escrow.

Fixed by carrying `syncNonce` and `isReserved` through `AdminImport`, which makes
a migration record-lossless, and by rewriting the runbook against measured
behaviour — 136 → 427 lines, every change flagged inline, with the cost and
duration at 10k and 32k names (14,951 GRAM working capital, ~11 min via
highload-v3, plus 48h for the timelock).

### Two unrepairable registry↔NFT divergences — HIGH

Both were states where the two layers disagree permanently with **no op able to fix
it**: rotating `SetMinter` silently discards ownership relays for names the new
minter does not know, and R13X-2's own nonce-0 seizure fix made an admin-minted
item's link permanently dead. Closed with `AdoptItem`, a permissionless repair that
re-mints the item from the record the registrar already holds. It grants no new
authority — every field comes from `names` — and the guard against using it to
reverse a genuine sale lives on the **item**, which refuses unless its nonce
differs, so `AdoptItem` and `ResyncOwner` partition the divergence space and
neither can do the other's job.

### The account freezes long before anyone expected — HIGH

`opsReserve` never scaled with state, so R11-3's published "~1,700 name" crossing is
really **253 names**. Following the runbook's own "withdraw only `freeBalance()`"
and then going quiet: at 10,000 names the balance is gone on day 28 and the account
**freezes on day 56**; at 32,000 it freezes on **day 21**. A later 50 GRAM top-up
did *not* revive it — state stays frozen and every getter throws. The reserve now
scales with `totalNames`, which needed no storage-layout change.

### The keycap rule was one-directional — MEDIUM-HIGH

R9-2 asserts an ASCII keycap base must be *followed* by U+20E3. Nothing asserted
U+20E3 must *follow* a keycap base. So `🚀` + U+20E3 was accepted as one unit — a
keycap-decorated impostor of a real name, hashing differently. Verified the fix
rejects **0 of 1,855 canonical units** before shipping it.

### Value still being confiscated on eight paths — MEDIUM

R8-12/R10-1/R13-2 converted the paid handlers to refund rather than throw, because
a TVM throw only returns value when the sender set the bounce flag and real wallets
strip it. The invariant fuzzer found the misses by asserting refund-vs-throw
**universally over every refusal** rather than path by path — 16 refusal reasons
refunded correctly, and the exceptions stood out. Worst: a double-tapped `Commit`
kept 0.15 GRAM from a user double-clicking a button, and a reveal rejected by the
on-chain floor kept **30.10 of 30.10 GRAM** — on exactly the event the floor exists
for.

### Also fixed

A truncated TEP-62 transfer moved ownership while emitting an unparseable
notification, so a conformant escrow contract would receive a name it could never
learn it held. `checkName` blessed the empty name, 0-unit strings and out-of-range
tiers, and its real limit was 165 bytes rather than the documented 135. A
successor admin inherited `adminTimelock = 0` from a predecessor, collapsing the
entire staged layer. `SetRoyalty` was instant and retroactive to every item ever
minted. `LockNormalizationPolicy` could freeze the hash at its "not yet published"
sentinel, permanently. A holder could publish a resolver cycle that hung a naive
client. The register budget's margin was 0.4%, not the 1.24× its comment claimed.
And `isAvailable()` reported *true* for a single with a live auction lot — found by
the fuzzer in a single operation, and the getter integrators are told to gate the
Buy button on.

---

## What did not need fixing

The invariant fuzzer ran 7,820 operations across 27 seeded sequences, at sandbox
gas, at mainnet gas, and with a resolver wired. **47 of its 49 predicates never
fired.** Conservation of value, escrow safety, permanence one-way, resolution
soundness, slot accounting, nonce monotonicity, availability exclusivity and the
no-side-effects family all held throughout.

That is the useful half of a fuzzing result, and it is worth reading with the
caveat the author gave: `@ton/sandbox` drives every message tree to completion
inside one `send()`, so the async-divergence invariants — the ones that motivated
`ResyncOwner` and `PushTerm` — held *trivially*. Their green means "no settled
divergence exists", not "the repair paths are proven".

---

## Open, deliberately

- **R11-1** — the registrar's `names` map still caps near 32.6k. Going past it
  means the full item-centric model, which makes availability and tier pricing
  async. Separate decision.
- **R11-2** — `WithdrawFees` walks the auctions map, so it runs out of gas past
  ~887 concurrent bidded lots. The standing fix is a running counter in storage,
  which changes the storage layout and should land with the R11-1 decision.
- **A leaked admin key cannot be rotated away** — the thief holds the same key and
  can cancel the transfer. The answer is a multisig admin, which is an operational
  decision rather than a contract change.
- **The never-minted cohort** — a name sold before `SetNftCollection` was wired has
  no item, and `AdoptItem` cannot repair it: the registrar holds no TEP-64 suffix,
  so a first mint driven from there would deploy an item with permanently null
  content. Supplying it would mean a caller-supplied content cell on a
  permissionless op, which lets a stranger nail a wrong URI onto a holder's name
  for its whole term. The cure is worse; the boundary is pinned and explained
  rather than faked.
- **`SetRecord` on the item still throws rather than refunds.** Free op, and the
  value lands in the holder's own item and pays its rent.
- **The VS-16 typed-vs-pasted question** remains a policy decision to settle before
  `LockNormalizationPolicy()`.
