# R26 — pre-mainnet audit, fixes, and the launch verdict

**Date:** 2026-08-18 · Round **R26**, over R25 · Compiler Tolk **1.4.2**

---

## Verdict

**The contracts are ready. The launch is not — but for the first time the
remaining list is short, mechanical, and each item has one command.**

R25 concluded "no contract defect was found by any suite." **R26 found six**, all
verified against the shipped bytecode rather than argued from source, and all six
are now fixed. Two were namespace-floor holes that let an *invisible* variant of
any name be blessed by the on-chain oracle while the signer refused it. Four were
message arms that ate a bounce-stripping wallet's whole attachment.

**All four code hashes moved.** That cost is close to zero right now and infinite
in a week: nothing is deployed, and the vanity salt had to be re-mined anyway.
After the first mint these fixes are impossible — there is no `SETCODE` anywhere
in this system.

| | R25 | R26 | why |
|---|---|---|---|
| `emoji_registrar_v4` | `EB32B1E63089E2BA` | **`B14FE09011DBA7E4`** | R26-1/1b tag characters · R26-2 dangling ZWJ |
| `emoji_nft_item` | `6BDFC95F0726B9FB` | **`61C10A364B38EF07`** | R26-3 SetRecord ref guard · R26-4 renew refund |
| `emoji_nft_collection` | `83BF3A15E5CC2C9E` | **`650EAADF5DFC425A`** | R26-5 SyncOwner shape guard |
| `emoji_resolver_v2` | `7BFE19CF5355A12E` | **`5313741FF4CCE412`** | R26-6 SetRecord shape guard |
| `policyHash()` | `0xfb9bc936…f252de8` | **`0x402b2df3…1b77dd78`** | dead behaviour vectors replaced |

Every item address derives from the collection address, and the collection
address derives from the collection code plus its genesis storage (which carries
the registrar address). **Every address in the system moves. Re-mine the salt —
but not until the whole deploy config is frozen; see §5.**

**Two of the six were found by a fuzzer, and a third fix was corrected by an
independent review of it.** That is the round's real lesson, so it goes at the top. R26-5 and
R26-6 came out of a 17,492-input shape/arithmetic campaign built *after* the
hand-audit had declared itself finished. R26-1b came out of handing a fresh
reviewer the R26-1 patch with instructions to break it — and they did: the first
cut closed "a tag character needs a base" without closing "the run must be
well-formed and terminated", which left ~9²⁶ invisible variants of any 🏴 name
still passing. Reading found four defects; measuring found two more and corrected
a fifth.

---

## 0 · Gates, after every change

Figures below are from the final run, on the final build, after every fix in
this document.

| Gate | R25 | R26 |
|---|---|---|
| `vitest run` | 82 files / 1,485 / 0 failed | **86 files · 1,534 passed · 6 skipped · 1 failed** (`R10-10c`, blocker 1) |
| `npm run test:audit` | 143 / 830 passed / 13 skipped | **147 files · 861 passed · 13 skipped · 0 failed** |
| R26 fuzz campaign | — | **6 files · 14 properties · 17,492 inputs** · 0 arithmetic faults, 0 invariant violations |
| `npm run typecheck` | clean | **clean** |
| `npm run check:table` | ok | **ok** — 1,333 codepoints, 722 sequences |
| `node build.mjs` (clean tree) | 4 ok | **4 ok** |
| `npm run verify:hashes` | 4/4 | **4/4 match a fresh compile** |
| `npm run verify:scan` | ok | **ok** |
| `npm run bench:gas:check` | — (no gate existed) | **green**, bound to the four R26 hashes |
| signer `npm run check` | — (not in repo) | **typecheck + 9/9 + 35/35 + vendored-sync ✓** |
| preflight | 31→33 checks | **39 checks**, strict/permissive tables |
| `npm run ci:tsa` | ratchet baselined | **STALE — skips, does not pass** |

**The one expected main-suite failure is `R10-10c`**, the config-baseline gate —
blocker 1 below, with a one-command remedy. It is red on purpose: the file it
reads was hand-edited and lost nine params, and the test refuses to bless a
calibration it cannot witness.

**The contract diff is 78 added lines and 1 replaced line, across all four
contracts** — registrar +47, item +8/−1, collection +4, resolver +19, comments
included. Verified line-by-line against the uploaded archive with comments
stripped; no collateral edits.

---

## 1 · The six contract defects

Each was reproduced against compiled bytecode in a sandbox before it was touched,
and each fix carries an over-fix control.

### R26-1 · HIGH — the namespace floor admitted invisible tag characters

`contracts/emoji_registrar_v4.tolk`, `checkCanonicalName`

`isNamespaceCodepoint` narrows the tag block to the ten letters RGI's three
subdivision flags need, and its own comment gives the reason: *"the wider
E0020..E007F block is invisible by construction, so admitting it would allow
unlimited invisible variants of the same rendered 🏴."* Narrowing the **whitelist**
does not deliver that. The ten survivors were free continuers — no companion rule,
no cap, no position constraint — so they opened no unit, changed no tier, and
changed only the bytes, and therefore only the `nameHash`.

Measured on the pre-R26 build, `checkName(…, 2)`:

```
1f680 1f319            exit 0    <- the real 🚀🌙
1f680 1f319 e007f      exit 0    <- an invisible cancel-tag appended
e007f 1f680 1f319      exit 0    <- prepended
1f680 e007f 1f319      exit 0    <- between the glyphs
e0067 1f680 e0062 1f319 exit 0   <- two tag letters woven through
trailing tag characters accepted: 10 of 10
spare bytes under MAX_NAME_BYTES: 102  ->  25 invisible slots
```

All render identically. All hash differently.

### R26-2 · HIGH — a name could end on a dangling joiner

Same function. A ZWJ in the middle or at the front collapses two units into one,
so the `units != emojiCount` equality catches it — both answer 456. A ZWJ at the
**end** has nothing to join: unit count, tier and rendering are all untouched.
`1f680 1f319 200d` was accepted at exit 0.

### Why these two mattered more than their attack story

The attacker half needs a compromised signer. **The half that needs no attacker at
all is the oracle.** The off-chain normalizer refuses all six classes with
`not_emoji`, and `checkName` is the oracle this contract tells integrators to
trust instead of reimplementing the policy — *"There is no cheaper honest
oracle."* So a user who pasted a poisoned `🚀🌙` from a hostile page was told the
name was registrable, paid `COMMIT_MIN_VALUE` for a `Commit`, and could then never
construct a `Reveal`. Deposit burned, name unbuyable, no diagnostic. That is
R14B1-8 verbatim, recurring on a codepoint class its sweep never covered.

**The fix** is the R14B1-6 pattern in its third application: a tag character is
legal only while a U+1F3F4 base is open, and the terminator closes the run; a name
may not end on a joiner. Both answer **462**, a code already published in
`CHECK_NAME_ERRORS`.

**Over-fix control, measured against the shipped bytecode:**

```
frozen units driven through checkName        2055
  units containing tag characters               3   (all opened by 1F3F4)
  units ending in ZWJ                           0
  REFUSED BY THE NEW RULES                      0
three RGI subdivision flags                  exit 0
bare 🏴 U+1F3F4                              exit 0
flag beside an emoji, both orders            exit 0
invisible-variant classes now refused         8 of 8
trailing tag characters still accepted        0 of 10
```

Pinned in `tests/R26NamespaceInvisibles.spec.ts` (13 tests, including the R26-1b
cases below).

### R26-3 · MEDIUM — `SetRecord` checked its bit count and not its ref

`contracts/emoji_nft_item.tolk`

`record: cell?` serialises as `Maybe ^Cell`. A body of exactly 353 bits with the
Maybe bit **set** and **zero refs** satisfied `assert(remainingBitsCount() == 353)`
and then underflowed on the eager load. Measured: **exit 9** — a bare
cell-underflow, in no error table, untranslatable by any front end, fired *before
any owner check* so any sender reached it. Its sibling `ChangeDnsRecord` checks
its ref count on the very next line, and the R23-4 note in the contract claims
both arms were closed. One was.

### R26-4 · MEDIUM — the Tonkeeper Renew button threw instead of refunding

R20-4 identified the caller exactly: Tonkeeper's `nft-encoder` sends
`op|queryId|0:256`, no ref, at 0.02 GRAM, aimed at the **item**; tonapi renders it
as "Domain Renew" in every explorer. The contract must refuse it — a holder
tapping Renew must not silently wipe every record they own — but the refusal was a
`throw`, and R17-35's rule everywhere else in that same file is that a refusal to
a **wallet-originated** message must be `rejectAndRefund`, because a throw returns
the attachment only if the sender set the bounce bit.

```
pre-R26  bounceable      exit 477, 0.019764 of 0.02 returned
pre-R26  NON-bounceable  exit 477, 0.000000 returned      <- the whole attachment
R26      both            refunded, RejectedRefund reason 477
```

R8-12 measured a real wallet stripping the bounce bit. The semantics are unchanged
— the message still does nothing, for R20-4's stated reason. Only the receipt
changed. Consequence for integrators: the compute phase now exits 0 and 477 rides
in the `RejectedRefund` body (`0x7e3a11c5`), which is the shape the registrar has
used for every refusal since R10-1. `audit/round19` T3 and T7 were updated to
assert both halves.

Pinned in `tests/R26ItemShapes.spec.ts` (8 tests).

### R26-1b · HIGH — the first cut of R26-1 under-fixed, and a review of it found out

Worth recording in full, because the shape of the miss is the interesting part.
The first patch was `if (newUnit) { tagOpen = cp == 0x1F3F4; }` — it only ever
reassigned the flag when a **new unit** opened. Every continuer (ZWJ, VS-16, a
ZWJ-joined base) leaves `newUnit` false, so the run stayed open across a whole
cluster, and nothing constrained its *contents*. Measured against that build, all
at exit 0, `emojiCount 1`:

```
1f3f4 e0067                     🏴 + one tag letter, never terminated
1f3f4 e007f                     🏴 + a bare terminator
1f3f4 200d 2620 fe0f e0067      🏴‍☠️ + an invisible tag letter
1f3f4 e0067 200d 2620 fe0f      ...woven in before the join
1f3f4 + 26x e0067               26 tag letters, 110 bytes — accepted
```

Nine letters are whitelisted and 26 fit under `MAX_NAME_BYTES`, so that is on the
order of 9²⁶ ≈ 6×10²⁴ invisible impostors of one Mythic single-emoji name. Closing
"a tag character needs a base" without also closing "a run must be well-formed and
terminated" bought almost nothing.

**The closure is exact.** RGI has three tag sequences and they are frozen —
`emoji-table.json` contains those three and no other tag-bearing unit — so the
rule now matches the five letters against `gbsct` / `gbeng` / `gbwls` byte for
byte, any non-tag codepoint closes the run, an unterminated run is refused at the
next codepoint and at end of name, and a bare terminator is refused. That takes
the family from ~9²⁶ to **zero**, and the over-fix control still measures 0 of
2,055 frozen units broken, with the three flags and the bare 🏴 passing.

### R26-5 · MEDIUM — the collection's `SyncOwner` was an exit 9 for any sender

Found by the fuzz campaign, not by reading. `msg.index` is the first field read on
the arm, and Tolk's `lazy` load fires at first field access, so a 32-bit body
underflowed *before* the sender check. Measured on `83BF3A15`, plain treasury
wallet, 0.1 GRAM:

```
bounceable      exit 9, 0.099852599 returned
NON-bounceable  exit 9, 0.000000000 returned      <- absorbed
```

Worse here than anywhere else in the system: the collection has six sends, all
mode 64 with `value: 0`, no withdraw op, no `RAWRESERVE` and no `setCode`, so what
it absorbs is **burned**, not misplaced. And its immediate neighbour
`AskRoyaltyParams` took exactly this guard in R23-4, for exactly this reason.

### R26-6 · LOW — the resolver's `SetRecord`, same class

`ERR_BAD_BODY = 468` was declared in that file and never thrown. R23-3 swept the
contract's `else` arm and not its known ops. The resolver is legacy and inert
(preflight D-1 pins `resolverCount() == 0`) but it ships as one of the four, so it
is fixed rather than excused.

**These two are the fifth and sixth arms of one bug** — a `lazy` load firing on
the first field access with no length guard in front of it — after R21-2, R23-4
and R26-3. The fuzzer found them because it bucketed cell underflows **by sender**,
which is the distinction every fix in this class has turned on and the one a
path-count ceiling cannot express.

Both pinned in `tests/R26ShapeGuards.spec.ts` (7 tests), including the
well-formed-body controls that prove the guards are not over-fixes.

---

## 2 · Off-chain defects fixed

### The normalizer — `wrappers/normalization.ts`

**N1 · HIGH — `policyHash()` was blind to three of its own normative rules.**
`policyHash()` folds in `behaviourWitness()`, a digest of the normalizer's answers
over `BEHAVIOUR_VECTORS`. Three of those vectors were **dead**: the "tier counting
at the boundaries" vectors used U+1F600 and U+1F60C, which are *blocked
confusables*, so all three short-circuited at `confusable_variant` before reaching
the tier counter. The "length bound" vector was 90 bytes against a 110-byte limit.
Reproduced, then proved by mutation:

| mutation | before the fix | after |
|---|---|---|
| `MAX_NAME_BYTES` 110→111 | **hash identical** | moved |
| `MAX_EMOJI_COUNT` 7→8 | **hash identical** | moved |
| `MAX_EMOJI_COUNT` 7→6 | **hash identical** | moved |
| delete the R8-10 byte scan | **hash identical** | moved |
| comment / whitespace only (control) | identical | identical |

The docstring above `policyHash()` explicitly claimed the witness covered "the
tier count that selects the price" and "the length and unit-count bounds". It did
not. **This is the single most time-critical finding in the round**: the policy
hash is published write-once-nonzero and then locked forever, so a fingerprint
that cannot see its own bounds is permanent the moment `LockNormalizationPolicy`
lands.

**N2 · HIGH — a Node/ICU upgrade could widen the namespace with the fingerprint
unchanged.** `normalizeEmojiName` decided cluster membership from the *runtime's*
`\p{RGI_Emoji}`. `emoji-table.json` was hashed but never consulted as an
accept-set — it had no causal role in any decision. Simulated an ICU upgrade
(accept U+1FAF9, absent from the frozen table): pre-fix the normalizer accepted
it with `policyHash`, `behaviourWitness` and `frozenTableFingerprint` all
byte-identical. The frozen table is now load-bearing. Current drift measured:
**zero** — all 1,333 codepoints + 722 sequences accepted at runtime, nothing extra.

**N3 · MEDIUM — no input-length precondition.** The byte bound was checked *after*
`Intl.Segmenter` had materialised every cluster.

| input | before | after |
|---|---|---|
| a 2-emoji name | 94 µs | 96 µs |
| 400 KB | 1.15 s | 583 µs |
| 1.6 MB | **4.61 s** | **2.49 ms** (1,850×) |

Sound because VS-16 restoration only *adds* bytes, so the stripped input is a
lower bound on the canonical length.

**N6 · INFO** — `restorePresentation` folded its own strip in; it doubled VS-16
when applied twice (557 of 2,055 canonical forms).

### Anti-phishing — `wrappers/antispoof.ts`

**N4 · HIGH — the send-time gate was blind to 57 of the 175 look-alike pairs the
project itself declares, including every pair it ranks `high`.** `sendTimeWarning`
is documented as *"the only check that stands between a user and a lost payment"*.
It keyed on `CHAR_TO_FAMILY`, in which regional indicators appear nowhere — so
`assessSpoofRisk('🇹🇩')` returned band `clean`, 0 neighbours, while
`normalization.ts` separately declares 🇹🇩/🇷🇴 `high` under the comment *"Flags are
the highest real-world risk."* All ten `high` pairs were flags. Chad and Romania
are pixel-identical on several vendors at 16 px.

```
declared pairs missed by the gate   57 of 175  ->  0 of 175
high-severity missed                10 of 55   ->  0
sendTimeWarning('🇷🇴', {registered:['🇹🇩']})   null  ->  warn
```

**N5 · MEDIUM — `block` fired on distinctions users can plainly see.** With an
ordinary 20-name registry, 6 of 20 sends were blocked, including ❤ vs 💙 and ⬆ vs
⬇. The module's own doc warns *"a binary safe/unsafe flag trains users to ignore
it."* `block` is now reserved for skeleton collisions and the mirror / ornament /
glyph axes.

```
20-name registry            block 6 warn 0 notice 1 null 13
                        ->  block 0 warn 10 notice 1 null 9
full 1,467-pair population  block 1186 -> 979, warn 156 -> 413, 0 regressions
                            all 15 shape/exact cases still block
```

### The signer service — `emojiverse-signer/`

This service was **not in the repository at R25**, where `AUDIT_R25` §7 named its
two invisible bindings as *the single highest-risk unknown for launch*. It is here
now and it has been audited.

**S1 · HIGH — `attest()` never compared the chain's policy against this build's.**
`preflight()` made the comparison; `attest()` only refused the `0n` sentinel. So a
service whose table or rule set differed from what the chain published would
normalize a name under ruleset A and bind `hash(B)` — and the contract would
accept, because it can only compare the *bound* hash with its *stored* hash; it
cannot re-normalise on chain. That silently defeats V7-29's revocation mechanism
and issues names canonicalised under an unpublished ruleset. Now a
`503 POLICY_MISMATCH` printing both hex values.

**S2 · HIGH — the Vercel handler never ran the boot preflight.** `src/server.ts`
runs it and exits 1 on failure. `api/attest.ts` — the serverless path, and the one
its own docstring says is deployed — constructed the `Signer` at module scope and
never called it. So on Vercel *nothing ever checked that the chain's `signerKey()`
equals this service's public key*: the one check that catches "we deployed the
wrong seed", which is the failure the whole service exists to prevent. Now a
memoised per-cold-start gate returning 503 with the preflight notes.

**S3–S6 · MEDIUM/LOW** — request-body validation moved into the shared path (a
1.6 MB name is now a 400 in 12.5 ms instead of 4.8 s in the normalizer); a
dependency-free dual token bucket keyed on the raw address form, plus a
`SIGNER_DISABLED` kill switch so issuance can be halted without a redeploy; the
TTL clamped to the contract's signature window; a clock-skew check against the
registrar's last transaction time.

**S7 · HIGH — and it happened inside this round, which is the point.** The signer
does not import from the backend; it **vendors** four files into `src/`, which is
the right choice for a standalone Vercel deploy and the wrong thing to leave
unchecked. When R26 moved `policyHash()`, the vendored `normalization.ts` was not
updated with it — so for a window this service computed the R25 hash against a
chain that would publish the R26 one. The only reason that was not silent is S1,
added minutes earlier. The copy is now re-synced *and* there is a build-time
guard, `npm run check:sync`, wired into `npm run check`:

```
vendored-sync: against /root/emj/emoji-ns-backend
  ok src/EmojiRegistrarV4.ts    ff0383a047f79fc6
  ok src/EmojiNft.ts            6e295d6271f613f5
  ok src/EmojiResolverV2.ts     fcd4c1ef0573c9d5
  ok src/normalization.ts       6357f26a0d92c233
  ok src/emoji-table.json       ee0cd2110cdaa110
  ✓ every vendored file matches the backend.
```

Two independent guards on purpose: the runtime one catches it even if the build
one never runs, and the build one catches it before anyone deploys.

### Preflight — `scripts/preflightCore.ts`, `scripts/preflight-check.ts`

**P1 · HIGH — the mainnet launch blocker exited zero.** H-9's severity was `WARN`
when the chain policy is the `0n` sentinel, and the CLI only exits 1 on `FAIL`. So
a mainnet deploy at the sentinel printed *"deployment is coherent (1 warning)"* and
exited 0 — and because `SetNormalizationPolicy` refuses `0` with 466, a registry
launched at the sentinel **can never publish a ruleset**, permanently disabling
attestation revocation.

**P2 · HIGH — six money and security fields were WARN.** H-8 `feeDestination` wrong
= all protocol revenue to the wrong address. I-1 `royalty_params` wrong = all
secondary royalties to the wrong address. H-5 `adminTimelock` at 0 = the 48 h
staged-handover guard simply absent. Meanwhile H-1 `firstYearPrices` was already
`FAIL`, which made the set inconsistent.

Both are fixed by a real **strict / mainnet mode**, selected from `MAINNET=1` or
inferred from the endpoint host against an allowlist, and printed loudly in the
header so an operator can never be unsure which table ran.

**P3 · MEDIUM — and a check that was a tautology.** `num()` returns `null` on any
exception and `Number(null) === 0`, so H-5 and H-6 read green when the getter was
unreadable and the planned value happened to be 0 — and `referralBps: 0` is a
plausible launch choice. C-4 and H-10 were satisfied when their getter was
unreadable. Worse: **`policyLocked()` is not one of the registrar's get-methods** —
the lock is the second element of the `normalizationPolicy()` tuple — so H-10 has
been a tautology on every deployment ever checked, and H-9 never printed the lock
state. All now read from one tuple and require an explicit read-succeeded flag.

**P4 — five new checks.** J-1 the parent domain's `dns_next_resolver` points at the
collection (the single wiring whose failure takes the whole zone dark); K-1/K-2
the integration kit's two independent placeholder addresses are substituted and
*equal*; L-1/L-2 the lockdown gate. `SKIP` is now a distinct severity — "we could
not look" is not "we looked and it was fine" — and strict mode refuses to call a
deployment coherent on a check that never ran.

**Check count 33 → 39.** Rehearsal `{FAIL 21, WARN 8, INFO 8, SKIP 2}`; mainnet
`{FAIL 32, WARN 1, INFO 4, SKIP 2}`. The 39th is **M-1**, config param 44. Every promoted check has a negative control
in `audit/round16/offchain/deployTrust.spec.ts` — the repo's own rule is that a
check nobody has watched fail is not a check.

**P5 — `config-snapshot.mjs` printed the wrong field.** The param-43 decoder read
six `uint32`s (192 bits) where the header is 160 — `max_vm_data_depth` and
`max_ext_msg_depth` are `uint16` — landing one field late and reporting
`max_acc_state_cells 2048`. That is `max_acc_state_bits`. Believing it puts the
registry ceiling near 1,000 names instead of 30,208. The true value is 65,536,
which is what `stateBudget()`'s hardWall already assumed: **the contracts were
right and the tool was wrong.** The script also gained `--check` and a trailing
"params captured" manifest line, because a hand-edit silently dropping params is
exactly what happened to the config baseline.

### The integrator kit — `integration/`

**I1 · MEDIUM — `matchEmojiZone` was case-sensitive.** Its local was *named* `lower`
and only trimmed, so `🚀🌙.EMJ` returned undefined while `emojiNames.ts` resolved
it via `asciiLower`. TEP-81 requires case-insensitive lookup; iOS auto-capitalises
and address-bar/QR paths upper-case. Two files in one kit answering differently
for the same user input is the exact class R25-10 was about — in the same two
files. Fixed ASCII-only and length-preserving, so the emoji label is never
case-folded and `base` still echoes what the user typed.
`audit/round16/dns/E_wiring.spec.ts` E2, which had recorded this as a known
defect, is inverted in place.

**I2 · MEDIUM — "replace in exactly one place at mainnet deploy" was false.** There
are **14 address sites** in two spellings, of which 8 are hand-edits. `emojiZone.ts`
cannot import the descriptor (zero imports is its whole point) and carries its own
`PLACEHOLDER`. Now: an exhaustive `LAUNCH_DAY_ADDRESS_SITES` table, a
`zoneDeploymentProblems()` / `assertZoneDeployed()` self-check that also catches
"both substituted but *different*", a documented grep, and the new K-1/K-2
preflight gates referenced by name.

**I2b — `isZoneDeployed()` was broken.** It was `!EMOJI_COLLECTION_ADDRESS.includes('_')`.
Base64url's alphabet *is* `[A-Za-z0-9_-]`, so roughly **51 % of real mainnet
addresses contain `_`** — the gate would have reported `not_deployed` for a
correctly substituted address about half the time, and `tonapiClient` refuses
every call on that flag. Now a shape check.

**I3/I4/I6 · LOW** — a label folding to empty (`"️.emj"`) no longer returns
`label: ''` for a client to hash into `sha256("")`; the two parsers now agree on
which suffixes exist (`emoji.ton` is a planned third-party parent and is refused
by both); and the README documents that the router resolves *any* label, so a
resolved address for an unregistered name is an uninit account and the `0xba93`
tag must be checked.

**Differential re-verification after all edits: 462,775 inputs where both parsers
accept, 100.0000 % byte-identical labels, 0 disagreements** — across the frozen
table, mixed-case variants of every suffix, the degenerate inputs, and 600 k fuzz.

---

## 3 · Cross-check against the official TON audit surface

A current (August 2026) checklist was assembled from primary sources — docs.ton.org
security guidelines, the TEP texts on `ton-blockchain/TEPs`, `GlobalVersions.md`,
published audit-firm methodologies, and real post-mortems — then this codebase was
verified against **99 numbered items**, one verdict each.

| Group | PASS | FAIL | N/A | UNVERIFIED |
|---|---|---|---|---|
| A entry points | 6 | 0 | 0 | 0 |
| B sender authentication | 5 | 0 | 0 | 0 |
| C external messages / signatures / replay | 3 | 0 | 3 | 0 |
| D value / gas / fees | 6 | 1 | 0 | 0 |
| E send modes and reserve | 8 | 0 | 0 | 0 |
| F bounce handling | 5 | 0 | 2 | 0 |
| G storage / serialization / growth | 9 | 0 | 1 | 0 |
| H arithmetic and types | 6 | 0 | 0 | 0 |
| I asynchrony / races / idempotency | 7 | 0 | 0 | 0 |
| J randomness and time | 2 | 0 | 2 | 0 |
| K upgrades / admin / code execution | 3 | 0 | 5 | 0 |
| L TEP conformance | 7 | 0 | 1 | 0 |
| M DNS / TEP-81 | 10 | 0 | 0 | 0 |
| N mainnet operational readiness | 3 | 2 | 0 | 2 |
| **Total** | **80** | **3** | **14** | **2** |

**No FAIL is in contract logic.** All three are process items, and all three are in
the blocker list below. Every TEP opcode and constant was verified *literally* —
`0x5fcc3d14`, `0x05138d91`, `0xd53276db`, `0x2fcb26a2`, `0x8b771735`, `0x693d3950`,
`0xa8cb00ad`, DNS tags `0xba93`/`0x9fd3`, `change_dns_record` `0x4eb1f0f9`, and the
`dns_next_resolver` category `0x19f02441…a1d17ff` — all match.

The classic TON pitfalls were checked structurally rather than assumed: the
registrar contains **zero** `RAWRESERVE` and **zero** `CARRY_ALL_BALANCE`, so the
"reserve then send mode 128" bug is absent by construction; every one of the 12
`createMessage` sites is `NoBounce` with an `onBouncedMessage` no-op that keeps a
bounced body out of the opcode dispatcher; every dict value was recomputed at
worst case against the 1023-bit / 4-ref limits (the widest, `Auction`, is 910/2 —
no sibling of the R24-7 overflow exists). The **TAC Bridge (2026-05-11, $2.85 M)**
wallet-impersonation class was checked directly against the item/collection
handshake: the collection re-derives the item address for the claimed index, the
item code is immutable and unwritable, and a genuine-code shell at the real init
state has `owner == null` and is refused.

### Three corrections to assumptions this project was operating on

1. **There is no TON `v2026.08` node release.** The latest tagged release is
   **v2026.07**, and global version 15 was activated by **v2026.06**. So the update
   `docs/WAITING_PERIOD_PLAN.md` §5 makes the launch conditional on does not
   exist, and the before/after config diff §5 asks for was never going to show
   anything. **The waiting period was waiting for something that is not coming.**
2. **Basechain storage prices were cut ~7.4× effective 2026-04-29** (config 18 row
   `1777500000`: `cell_price_ps` 500→135, `bit_price_ps` 1→0). Confirmed
   independently from the captured BOC and from a live read. This moves in the
   **safe** direction and it retires the item-freeze horizon as a launch concern:
   `ITEM_FULL_RENT` 0.48 now buys **102.6 years** at maximum record state, against
   a 10-year maximum term. It comes back if a config vote restores the old row,
   which is exactly why `MAINNET_LEGACY_6X` is kept rather than deleted.
3. **Param 21 is basechain, not masterchain** (20 is masterchain; 24/25 split the
   same way). Worth correcting wherever it is written down.

---

## 4 · Open items — deliberately not fixed, with the reasoning

Every one of these was found, verified, and *decided against*. Changing an
immutable contract is not free: each edit is a new code path that 25 rounds of
tests were not written for.

**Non-RGI ZWJ joins remain accepted.** `🚀‍🌙` (`1F680 200D 1F319`) passes the chain
at `emojiCount 1` and the normalizer refuses it. Closing it needs Unicode's RGI
table in TVM — the same namespace-versus-guard line the contract already draws for
`Emoji_Presentation` ("212 must-take / 1,171 must-not / 117 contiguous ranges;
that is a namespace decision with a real gas cost, not a guard"). It is priced at
the **singles tier, the most expensive**, so there is no economic incentive, and
minting one needs a compromised signer rather than a mis-built one. What remains
is the oracle half — hence the integrator rule below. Pinned as a *known gap* in
`tests/R26NamespaceInvisibles.spec.ts` so it cannot be forgotten.

> **Integrator rule, now in `README_BACKEND.md`:** validate with the normalizer or
> the signer's `/attest` **before taking money for a Commit**. `checkName` is a
> FLOOR, not an oracle.

**The collection is a one-way value sink.** All six sends are mode 64 with
`value: 0`; there is no withdraw op, no `RAWRESERVE`, no `setCode`. If the minter
is ever rotated away while the registrar still sells, each mint parks
`MINT_VALUE_FUNDED` 0.5 GRAM there permanently. **Not fixed:** a withdraw op is a
new admin surface on the contract that owns the whole namespace, added on launch
eve without the adversarial testing every other op received, and `.ton`'s own
collection has none either. Burned-not-stolen is the safe failure direction.
**Mitigate operationally:** never rotate the minter without first halting issuance
(the signer's new `SIGNER_DISABLED` kill switch does this in one env var), and do
not publish the collection address as a payment address.

**A frozen item cannot be re-minted.** Every issuance message carries the *genesis*
state init, whose hash is by construction not the frozen account's — so the
message is credited and skipped, and even `AdoptItem` cannot reach it. Deletion
self-heals; freezing does not. Reachability is horizon-limited and finding (2)
above pushes that horizon to ~100 years at the rate in force. **Monitor** item
balance against `freeze_due_limit` (0.1 GRAM); a plain top-up cures a *pre-freeze*
debt and nothing on chain can act after.

**`Reveal` has no early `msg_value` floor**, unlike `AdminMint`, `AdminImport` and
`StartAuction`, so a badly-funded reveal for a long name dies at `exit -14` inside
the byte walk rather than refunding. Bounded loss (~0.042 GRAM at live rates) and
only to a buyer whose front end ignored the contract's own
`registerOpsBudget()` getter. **Not fixed** because a wrong constant here would
reject *legitimate* reveals — a launch-breaking failure mode traded for a bounded
one. The R25-B4 formula correction already addresses the cause.

Also recorded and not fixed: the item's self-transfer reserve floor reaches 0.33
on a fully-loaded item (unreachable for ~100 years at current storage prices); the
item has no *local* bound on `label`/`content`, relying on the registrar's R23-1
guard (defence-in-depth only, matters only to a hypothetical v5); `dns_probe`
lacks a byte-alignment check (a private-network instrument, never deployed); the
resolver's `ERR_BAD_BODY = 468` is declared and never thrown (the resolver is
legacy and inert, `resolverCount() == 0`); and exit code 70 from `dnsresolve` sits
below the 100–65535 band deliberately, for parity with the reference `.ton` root.

---

## 5 · Launch blockers, in order

**Two blockers remain that cannot be closed from a machine without network egress
to the TON APIs — 1 and 2.** Everything else on the original list is done. Nothing
below is a code change; each is one command or one deliberate act.

| # | Blocker | State |
|---|---|---|
| 1 | Network config baseline (params 8/20-25/44/45) | **OPEN** — needs toncenter. One command. |
| 2 | TSA symbolic ratchet re-measure | **OPEN** — needs the TSA CLI. Partial cover built. |
| 3 | Freeze deploy config, re-mine the vanity salt | **OPEN** — a deliberate act, now guarded |
| 4 | Rehearsal on the R26 build | **sandbox stand-in green**; real-node run still owed |
| 5 | Publish the R26 policy hash | ready — the value is below |
| 6 | Verify the signer on both bindings | service ready; `boundSender` still sandbox-only |
| 7 | Config param 44 check | **DONE** — preflight `M-1` |
| 8 | On-chain source verification | post-deploy; artefacts ready |
| 9 | Substitute the collection address at all kit sites | **DONE** — inventoried, gated by K-1/K-2 |
| 10 | Gas snapshots in CI | **DONE** — `bench:gas:check`, green |

**1 · Re-capture the network config baseline.** `docs/config-baseline.txt` holds
params 18 and 43 only; a hand-edit that added them dropped 8/20/21/22/23/24/25/44/45.
`tests/R10WireFormat.spec.ts` R10-10c is **red** as a result, because
`tests/_chainfees.ts` cannot witness params 21 and 25 — so every funding constant
in the repo is calibrated against numbers no committed capture proves are live.
An independent read confirms the numbers are right; they are just unwitnessed.

```bash
node scripts/config-snapshot.mjs > docs/config-baseline.txt
node scripts/config-snapshot.mjs --check docs/config-baseline.txt
npx vitest run tests/R10WireFormat.spec.ts
```

**2 · Re-measure the TSA symbolic ratchet.** `scripts/tsa-gate.mjs` correctly
reports the ceilings were measured against the R25 bytecode and **SKIPS** — "a
skip, not a pass. The arithmetic==0 property is NOT checked on this run." Requires
the TSA CLI, which is not obtainable here (no egress to GitHub).

Partial cover was built instead, and it is partial on purpose: the R26 fuzz
campaign (`audit/round26/arith`) drove **17,492** adversarial inputs at both fee
schedules across six properties — arithmetic surface, escrow conservation,
registrar solvency, counter integrity, term arithmetic, message shapes — with
**0 arithmetic faults and 0 invariant violations**, and it is what found R26-5 and
R26-6. What it cannot do is what TSA exists for: symbolic execution reasons over
*all* inputs on a path, so a fault behind a 256-bit equality is unreachable by
sampling at any N. A green campaign licenses "no fault was observed across 17,492
concrete inputs", not "the build has no arithmetic faults".

```bash
npx tsx scripts/tsa-state.ts /tmp/tsa/state21
TSA_JAR=… node scripts/tsa-gate.mjs --rebaseline
```

**3 · Freeze the deploy config, THEN re-mine the vanity salt.** Every prior salt is
dead, and it cannot be changed after the first mint. This is not a standalone
step: the collection address is a function of the whole configuration, measured on
this build at a fixed salt —

```
baseline (placeholder URIs)     EQDjSJuJGU90NhjiTe-5Ej93Bg02wFhkAhct0-jdPi97aggs
different collectionUri         EQCHVdovX1lnq7VNhTiWU-bfg0kUzxLgWVr7eEzu8U7T7jxI
different commonUri             EQCuQUNzdYGbFbwsMH0PsT33CmA-4C83CqBEZ5LF29PsxlUG
different admin                 EQAFJp3PpCStUq3Himdq-21CMPfqvsGs55HW12ZUaPq1l8Zj
different signer pubkey         EQCUczSNnahaG1qQGo6XlIaW7K6NA8gH3PUfV3v96CD2AFy7
different royalty destination   EQAIYHuMFEpjJ7q4C3EkRKr032di6V-X9lI4kBTkkY9hUYxH
different p2 price              EQBVTH-UaTjrbP4fqh-mOKBqB9uE4wsXWo91jXMz-Mc1zjo4
```

Every one moves it. `scripts/mine-vanity-address.ts` now REFUSES to run against
placeholder URIs, the published test signer seed, or an unset royalty destination,
rather than spending an hour producing a dead salt — `ALLOW_PLACEHOLDER_CONFIG=yes`
is the rehearsal escape hatch and labels its output as such.

**4 · Re-run the MyLocalTon rehearsal on the R26 build.** R25's rehearsal —
including the auction hammer — was against the old bytecode.
`deploy-localnet.json` is marked `_STALE` and will correctly fail preflight B-1/B-2.

A full sandbox stand-in now exists and is green on the R26 bytecode at the mainnet
fee schedule — `tests/R26DressRehearsal.spec.ts`, 19 passed / 6 explicitly skipped:
deploy and the R24-4 wiring handshake, policy publication (including the 466
refusal at the sentinel), a real commit→reveal registration, the R25-L8 negative
control, the three-shape DNS walk, records, a TEP-62 transfer with the 0.04 floor
bisected on both fee rows, renewal on both paths, a three-lot auction settled to
escrow exactly 0, revenue reconciled to the nanoton, and a closing invariant sweep.
The six skips are the things sandbox cannot model and are named in the file: real
node routing, validators, storage-fee accrual over time, the HTTP layer, the three
mainnet DNS hops, and the one-way launch locks.

**5 · Publish the R26 policy hash**, not the R25 one:
`0x402b2df3ab54a028a53fa8312b668485b8bfaa6d0a1bfc3928680e911b77dd78`.

**6 · Verify the signer against the live registrar on both bindings.** The service
now refuses to start on a policy or key mismatch, and the Vercel path gates on the
same preflight — but the `boundSender` half is still only exercised in sandbox.

**7 · ~~Check config param 44~~ — DONE, as preflight `M-1`.** The check now exists
and covers the registrar, the collection and the probe item. It needs a param-44
source to run; supply one or it reports SKIP, and strict mode refuses to call the
deployment coherent on a check that never ran. Measured cost of the failure it
guards: the deploy transaction succeeds at the wallet, **5.000867803 GRAM leaves**,
the target stays `uninit`, and `@ton/core@0.61` cannot even parse the receipt
(`Unknown ComputeSkipReason: 3` — `cskip_suspended` is unimplemented).

**8 · Verify the four contracts on-chain after deploy** (verifier.ton.org /
TEP-91). For a system with no `set_code`, this is the one chance to bind the
deployed bytecode to source publicly.

**9 · Substitute the collection address at all 14 kit sites** and let strict-mode
K-1/K-2 confirm it. `assertZoneDeployed()` also catches "both substituted but
different".

**10 · Real metadata URIs live before `LockHandover`** (R25-11). ~~Add gas
snapshots to CI~~ — DONE: `npm run bench:gas:check` is wired into `ci:static` and
the workflow, with a committed snapshot bound to the four R26 hashes and a 1 %
per-handler tolerance. It refuses to diff against a snapshot from another build
or another toolchain rather than silently re-baselining. Rebuilding it also
surfaced that the old benchmark had been **measuring a refusal** — `uriSuffixCell('x')`
is not the name's suffix, so the reveal answered 472 and returned at exit 0. Real
registration gas is 82,620, not 45,654: the published table understated it by 81 %
and covered none of the collection/item/resolver hops.

---

## 6 · Launch-morning sequence

1. Re-mine the vanity salt against the current four hashes — the collection address
   derives from code plus genesis storage, every item address derives from the
   collection address, and it cannot be done after the first mint.
2. Deploy and wire. Watch for **both** `AnnounceMinter` and `ConfirmNftCollection`.
3. `SetNormalizationPolicy` with `0x402b2df3…1b77dd78` — **before** the first
   issuance and **before** `LockNormalizationPolicy`. It is write-once-nonzero:
   `policyHash == 0` is refused with 466 by design, so there is no walk-back.
4. `MAINNET=1 PARENT_DOMAIN_ITEM=EQ… npx tsx scripts/preflight-check.ts` —
   39 checks, strict table. H-9 green not amber; **J-1 and M-1 must not be SKIP**
   (M-1 is the config-44 suspended-address check; strict mode exits non-zero on
   any SKIP unless `ALLOW_SKIPPED=1`).
5. Start the signer and read its boot preflight: it refuses to serve on a policy
   mismatch, a key mismatch, or a clock behind the chain. Then verify `boundSender`
   with a real reveal.
6. Mint 🧪🧪 **and write its wallet record** before the root re-point (R25-B7) —
   without the record the name goes dark while every hop reports success.
7. Real metadata URIs live before `LockHandover` (R25-11).
8. Verify all four contracts on-chain, then `LockNormalizationPolicy`.

---

## 7 · What was verified, and how

Everything above was measured, not argued. Findings came from four parallel
adversarial reviews covering 100 % of the four contracts and the whole off-chain
surface; every finding that drove a code change was then independently reproduced
against **compiled bytecode in a sandbox** before anything was edited, and
re-measured after. The normalizer was differentially fuzzed over ~1.2 million
inputs against both a TVM transcription of the on-chain walk and the two
integration parsers. `policyHash()`'s blindness was proved by mutating a copy of
the module and recomputing, with a comment-only control.

Two things this round could not verify, stated plainly rather than assumed: the
TSA symbolic ratchet (no CLI available in this environment) and a live-network
config capture (no egress to toncenter). Both are blockers 1 and 2.
