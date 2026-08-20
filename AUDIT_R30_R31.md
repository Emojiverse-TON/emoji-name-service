# R30 / R31 — deep integration dive, eight-hour contract sweep, and the fix round

**Build shipped:** registrar `429B0BC5A0DABB93` · collection `5906AEC77F285718` ·
item `AA2B986243C3679A` · resolver `F361D2B140F00C86`
**Compiler:** Tolk 1.4.2 · **Date:** 2026-08-19 · **Round:** R31 over R26

> **ALL FOUR CODE HASHES MOVED.** Every item address derives from the collection
> address; the collection address derives from the collection code plus its
> genesis storage, which carries the registrar address. **The vanity salt must be
> re-mined before deploy, and it cannot be mined until the production config —
> admin wallet, signer key, both URIs, the price table, royalty split and
> destination, fee destination, commit timing, referral bps, permanent price and
> admin timelock — is frozen.** All 22 of those inputs are now enumerated,
> mutation-proven and bound into a single config file (see R31-F8).

---

## What this round was

Six independent agents ran the investigation the previous round could not:
three on integration (Gram/TON Space, GetGems, scanners and indexers) and three
on the contracts (an exhaustive state × op × sender matrix, an economic and
griefing sweep, an admin/deploy-window sweep, a race and scale sweep, and a
cold fresh re-read). Then every patch written in response was handed to a
separate agent whose only instruction was to break it.

That last step is the one that matters. **It caught a patch of mine that would
have bricked the launch permanently**, and it is the only mechanism that has
ever caught an under-scoped fix in this project.

---

## R31 — what changed in the contracts

| # | Contract | Change | Why |
|---|---|---|---|
| R30-1 | registrar | `checkCanonicalName` refuses a ZWJ followed by a continuer (`ZWJ`, VS-16, keycap) | A joiner that joins nothing left the unit count — and therefore the tier and the price — untouched, so `🚀🌙 ZWJ VS16` was a tier-2 impostor of 🚀🌙 **at 🚀🌙's price**. R26 §4 accepted a residual of this shape on the grounds that a join collapses two units into one and lands the impostor in the expensive singles tier. These shapes collapse nothing, so that fence was never there. |
| R30-2 | registrar | `CancelAuction`'s body-shape guard hoisted above the `isAdminCancel` branch, unconditional | R24-6b fixed this exact shape for strangers and gated the fix on `!isAdminCancel`, so the admin — the one sender the house rule says should get a loud refusal — got a bare exit 9 with the value kept. Semantic refusals (429, 431) still throw. |
| R31-1 | item | `SetRecord`'s 353-bit guard and `ChangeDnsRecord`'s 352-bit and ref-count guards refund instead of throwing | `change_dns_record` is the standard TEP-81 op, reachable from any wallet or dApp, and the gate sits above the owner check. Three shapes real builders produce (value inline, no `queryId`, two refs) absorbed the whole attachment on a bounce-stripping wallet. R26-3 and R26-4 had already given the same event a refund two and eight lines away. |
| R31-2 | item, collection, resolver | `rejectAndRefund` declines a self-addressed send; the terminal `else` arms decline an incoming `RejectedRefund` | R25-6b established this rule and shipped it **only in the registrar**. The item's comment carried the opposite conclusion — "it needs a mis-wiring, not an attacker" — and both halves were wrong. One ordinary TEP-62 transfer naming a peer as `response_destination` burned the item's entire above-reserve balance: measured 123 / 1,647 / 4,696 transactions at 0.5 / 1.0 / 2.0 GRAM, worst case 6,179 transactions and 1.497 GRAM. Now 5–8 transactions. |
| R31-3 | collection, resolver | `ChangeAdmin` and `SetMinter` / `SetRegistrar` throw `ERR_SELF_REFERENCE` (467) on a self-address | `ChangeAdmin(self)` returned exit 0 and left the contract **permanently unadministrable** — every later admin op answers 401 and `AcceptAdmin` cannot rescue it because nothing is staged. `ChangeAdmin` is instant during the bootstrap window, which is exactly when a deploy script is typing addresses. |

### The patch that was caught

I first added the same self-reference guard to the collection's **`SetResolver`**.
That would have refused the deploy plan's own wiring message: `deployPlan.ts:412`
sends `setResolverBody(collection)`, labelled *"points at ITSELF"*;
`docs/LAUNCH_READINESS.md` step 1 says so in words; preflight D-2 FAILs on
mainnet if the resolver is anything else; and R8-1 is the reason — MyTonWallet
reads `zone.resolver` both as the `dnsresolve` target and as
`zone.resolver === nft.collectionAddress`.

Measured on the bad build: `SetResolver` exit 410, `collection_resolver()` stuck
on the deployer's wallet forever. `dns.resolver` has exactly two writers, and the
second only copies what the first stages, so there was no second path. It cannot
be baked into genesis either, because the collection's address derives from that
storage. **A mandatory launch step, bricked permanently, on an immutable
contract.** The guard is gone and the contract now carries a comment saying why
it must not come back.

### The rule that was narrowed

R30-1's first cut listed all five continuers. Two were dead: a skin tone after a
ZWJ already dies in the byte scan (440), and a tag character already needs
`tagOpen`, which is always false after a ZWJ. Verified across three builds and
38,646 inputs — narrow, eager-wide and short-circuit-wide agree on **every one**,
including the differential class exhaustively. The dead clauses cost 754 gas per
codepoint against 230, enough to push 26 legal ZWJ-heavy names over the
300,000-gas liteserver ceiling `checkName` must answer under. The narrow form
puts **one** name over (5× 🏳️‍🌈) and brings the other 25 back.

---

## R31 off-chain — the launch blocker

**R31-F8 · the vanity miner and the deploy script read different configuration.**
Following the miner's own printed instruction produced a *different address than
the one that was mined*. Measured at salt 12345: miner
`EQCxQ2ssw…dZzLTMkh`, deployer `EQAD6Ksvf…tlNUVdui`. Eleven address-affecting
inputs had no env var in either script at all, and the miner's `ADMIN` was
free-form while the deployer's admin is the deploying wallet.

Since the salt cannot be changed after the first mint, this was unrecoverable.

Fixed structurally rather than by documentation. The 22 address-affecting inputs
are now derived from `DeployPlanOptions` by a spec that parses the interface, so
adding a field without a mutation row fails CI. The miner writes a
`deploy-config.json` carrying every resolved input, the salt, the expected
addresses and the four code hashes; the deployer contains **no `buildDeployPlan`
call at all**, refuses all 22 env vars by name, and aborts unless the digest,
the round-tripped config, all three addresses and all four on-disk code hashes
match. Verified end to end this round: a single edited field (`referralBps`
500→600) exits 1 naming the digest and both moved addresses, having sent
nothing.

**R31-F3 · the public signer endpoint issued admin-door attestations.** `purpose`
was caller-supplied and validated only as `[1,2,3,4]`. Purposes 2, 3 and 4 are
`StartAuction`, `AdminMint` and `AdminImport` — so a stolen **admin key alone**,
with no signer compromise, obtained free attestations for the entire unsold
namespace, including permanent names that can never be re-issued. That collapses
the two-key separation V7-30 exists to create. The public endpoint now signs
`reveal` and only `reveal`; admin purposes moved to an operator CLI. Gates S1–S10
now all have tests that prove they fire (four of them had none).

---

## Integration — verdict by counterparty

**Scanners and indexers: no blocker, no contract change.** Every indexer whose
source is public — toncenter's `ton-index-worker` (the production copy vendored
inside `ton-indexer`, not the standalone repo, whose `main` is 17 months stale),
tongo/opentonapi, and dton by its documented predicate — recognises the
collection and every item in **all nine lifecycle states**, stores the full
256-bit index, and renders from our metadata. What we do not get is the DNS
side-table: toncenter's `dns_entries` and tonapi's `DomainSuffixes` are
hardcoded allowlists of two and five addresses. Not fixable by any contract
change; tonapi's map already carries a non-core zone (`.vipx.ton`), which is the
precedent to cite upstream.

**GetGems: works, and the audit trail was wrong.** `min_gas_amount` is **0.1, not
1.0** — a previous round transcribed a *deprecated* contract and the error
propagated to eleven places. All real legs clear our floors (v3r3 buy delivers
0.098933 against 0.070 needed). Corrected everywhere, with the deprecated value
kept as an explicit control row so the mistake cannot be made twice.

**Gram Wallet: same codebase, full zone table, same release train** — and the
critical correction is that there are **five zone tables, not one**. Native
Kotlin and Swift gates run before the JS core, so patching `config.ts` alone
yields a Gram mobile build that rejects the name in the send field.
`🚀🌙.emojiverse.ton` needs its own zone entry even as an FQDN.

**TON Space: closed source**, run by The Open Platform, documented for `.ton` and
`.t.me` only, no public submission path.

Two things that would actually hurt a holder, both off-chain, both now handled: a
refused "Renew" rendering as a green successful *Domain Renew* (fixable on tonapi
via the ABI patch already in the kit; **no fix exists** on toncenter, which
matches on the opcode alone with no interface gate — own it in the UI), and
metadata whose `name` was the bare label `🚀🌙` rather than the FQDN, trivially
impersonated on every marketplace card. The second was fixed this round.

---

## Corrections to this project's own record

Every one of these was a stated fact that measurement contradicted.

| Claim | Was | Is |
|---|---|---|
| GetGems `min_gas_amount` | 1.0 GRAM (from a deprecated contract, 11 sites) | 0.1; real buy leg delivers 0.098933 |
| R28: a storage-starved item is safe on a marketplace leg | asserted false | **true** — at ≤0.030 balance, action 37, NFT not delivered, seller still paid |
| Item worst-case rent | 72 cells → 102.6 years | **98 cells → 75.4 years** (9.5 if param 18 reverts). `rent-model.ts` reported the same figure for all four cases including "WORST CASE" because it never wrote a record |
| `AUDIT_R25`'s 11.687-year horizon | quoted as the dry horizon | it is the **freeze** horizon; the dry one is 9.47, and the conflation appears in six places |
| `checkName` is the name-policy oracle (integrator kit §6) | "don't reimplement our policy — ask the chain" | wrong twice over: it exceeds the 300,000-gas liteserver ceiling on long ZWJ names (546 of 1,744 legal ones), and it is a codepoint-class over-approximation that accepts 693 non-emoji codepoints and 2,863 invisible spellings an honest signer refuses. The **frozen normalizer** is the oracle |
| toncenter recognises us via `DetectInterface` on `dnsresolve` + `get_domain` | in `zone.json` and the kit | **no such symbol exists**; recognition gates on `get_nft_data` alone |
| `CHECK_NAME_ERRORS` covers every reachable code | asserted, with a test | 471 was missing; the test passed because its probe list had no VS-16 case |
| Preflight check count | 41 in the runbook | 42 |
| Published hash tables | R24-era in `LAUNCH_READINESS.md`, half-updated in `INTEGRATION_READINESS.md` | current, and `verify-hashes.mjs` now checks all three documents |
| Namespace byte cap in `README.md` | 111 | 110, since R24-3 |

---

## Residuals accepted, with the reason

**The VS-16 invisible-spelling family.** 4,918 chain-acceptable spellings for
2,055 names — 2,863 invisible variants — plus 518 flag spellings where the
chain's tier and the normalizer's disagree. Needs no ZWJ, so R30-1 closes none of
them. Closing it needs the full presentation-selector rule, ~117 ranges of
immutable code. **Not taken**, deliberately: R9-2's own header says this floor is
a codepoint-class over-approximation and that *sequence* legality lives off chain
with the signer, and 693 codepoints in the floor are not emoji at all. Spending
immutable code to close one family while that remains is whack-a-mole. The honest
signer refuses all 2,863 today. The consequence that is real — `checkName`
telling a paying user a name is registrable when the signer will refuse it — is
fixed where it belongs, in the kit.

**Escrow forfeiture past grace.** An item sent into a marketplace escrow that
lapses is unrecoverable, because the rescue path is itself a transfer the item
throws 410 on — GetGems' own `op 555` escape hatch fails for the same reason.
Inside grace it is fully recoverable, and a *stranger* can renew to save it. The
name always returns to circulation; the escrow's locked funds do not. Correct for
a rental namespace.

**`NOTIFY_MAX` and TEP-62 §1.3.** The item diverts up to 0.05 to the collection
rather than to `response_destination`. Conformant down to 0.8× the live gas
price and violating at 0.75× — this constant breaks if gas gets *cheaper*, which
is the direction the chain has already moved once. Recorded as a known ceiling.

**`AnnounceMinter` before staging.** R31-2 moved ~0.199 GRAM of an operator's own
value from the registrar (withdrawable) to the collection (a one-way sink). The
documented deploy order stages first, so the correct sequence never hits it.
Accepted against a 6,179-transaction item burn.

**Transfer to a system contract or to the item's own address** loses the NFT
permanently. The reference `nft-item.fc` has no such guard either, and guarding
only *self* is arbitrary when the collection, the registrar and any dead address
are equally lossy. Documented, not guarded — every extra guard on the transfer
hot path is a chance to brick a real flow, which this round demonstrated.

**One legal name over the liteserver ceiling.** 5× 🏳️‍🌈 (70 bytes) at 300,674
gas, 674 over. 545 legal ZWJ-heavy names were already over before this round.

---

## Known blocker, unchanged

`docs/config-baseline.txt` carries only params 18 and 43. `npm test` is red on
`R10-10c` because of it, deliberately — the file's own header says so. Run
`node scripts/config-snapshot.mjs > docs/config-baseline.txt` from a network that
can reach toncenter before deploying. Every live-row figure in this report rests
on `MAINNET_LIVE`, which matches the sandbox zerostate but has not been checked
against a real mainnet BOC since the file was truncated.

---

## What the sweep did not find

Stated plainly, because a clean result is worth as much as a finding. Across the
state × op × sender matrix (79 ops, all four contracts, ~3,900 probes), the
economic sweep, the race sweep and two independent cold re-reads:

- **No third party can take a name, move an NFT, spend the registrar's escrow, or
  brick a holder.** All 61 sender-gated ops refused both impostor classes
  (masterchain twin, one-bit-off address). The registry follows every transfer; a
  sold name never resolves to the seller; a lapsed name stops resolving.
- **No half-commit on any paid public op.** Eight failure modes driven with the
  bounce bit stripped — every one returned ≥99.7% and registered nothing.
- **Two users racing one name:** winner registered, loser refunded, `totalNames`
  1. Two hundred of two hundred chain-legal permutations of a two-sale flow
  converge on the same owner.
- **Attestation replay is closed on every axis** — sender, name, count, expiry,
  policy change, purpose.
- **The records dict cannot brick a name:** bounded by construction at 8 × 4
  cells, 0.093% of the config-43 ceiling, every op still working at the maximum.
- **Registry size is not an attacker lever on victim gas:** +1.6% from empty to
  30,000 names.
- **Bounces are inert in all four contracts**, and `query_id` is used for
  security nowhere.
