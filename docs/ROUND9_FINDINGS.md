# Round 9 — two findings, both on the path a user actually walks

**July 31, 2026 · 731 tests green · 51 suites**

This round started as a testability question — *can `.emoji` be exercised on
OpenMask against a private network?* — and the answer required checking whether
`.emoji` resolves for OpenMask-class clients at all. It does not, or did not.
Chasing that produced a second, larger finding on a completely different surface.

| ID | Finding | Severity | Reachable by | Test |
|---|---|---|---|---|
| **R9-1** | `.emoji` did not resolve for any root-walking client | **High** | anyone, no keys | `R9ZoneWalk.spec.ts` (21) |
| **R9-2** | The chain never checked that a name was emoji at all | **High** | compromised/buggy signer | `R9NamespaceFloor.spec.ts` (16) |

Contract hashes after both:

| contract | hash |
|---|---|
| `emoji_registrar_v4` | `B584B121BCF8F275` |
| `emoji_nft_collection` | `DC7A1A5440C7EAFF` |
| `emoji_resolver_v2` | `80F5745235B51CAD` (unchanged) |
| `emoji_nft_item` | `3FF8D685D50E6310` (unchanged) |

---

## R9-1 — the collection did not recognise its own zone label

### The two models

Production TON has two client resolution shapes, and we served one.

**A · zone-table clients.** MyTonWallet (`ALL_TON_DNS_ZONES`), tonapi
(`DomainSuffixes`), Tonkeeper. They match the suffix themselves, **strip it**, and
ask the zone address `"\0<label>\0"`. This always worked.

**B · root-walking clients.** tonweb's `Dns.resolve()`, **OpenMask** (built on
tonweb, and its root DNS address is user-editable in Settings → Network), and
anything else that walks the internal name from a configured root. They send the
whole name: `"\0emoji\0<label>\0"`.

Under model B our collection consumed only the leading self byte and handed
`emoji\0<label>\0` to the resolver, which read the label `emoji`, found a
remainder, and returned `(0, null)` from its *"sub-subdomains not supported in
v2"* branch. **Not found.** For every model-B client, for every name.

### What the reference contracts actually do

Not argued from TEP-81 — measured against mainnet bytecode
(`scripts/_rootbytes.ts`, fixtures in `tests/fixtures/mainnetDns.ts`):

```
ROOT       "\0ton\0foo\0"        bits=  32  ate="\0ton"        left="\0foo\0"
ROOT       "\0ton\0"             bits=  32  ate="\0ton"        left="\0"
ROOT       "ton\0foo\0"          bits=  24  ate="ton"          left="\0foo\0"
.ton COLL  "\0foundation\0"      bits=  88  ate="\0foundation" left="\0"
.ton COLL  "\0foundation\0sub\0" bits=  88  ate="\0foundation" left="\0sub\0"
```

A zone contract consumes the self byte **and its own label**, and leaves the
trailing separator. Ours consumed 8 bits in every case. That is the whole bug.

### The fix

`emoji_nft_collection.tolk` — if the query opens with `"\0emoji\0"`, consume
`"\0emoji"` (48 bits) and leave the separator; otherwise consume 8 as before. The
resolver then sees `"\0<label>\0"`, which its conditional leading-`\0` skip
already accepts, and both models converge on hop 2:

```
MODEL A   "\0❤️❤️❤️\0"          coll bits=8  -> resolver bits=152  RESOLVED
MODEL B   "\0emoji\0❤️❤️❤️\0"   coll bits=48 -> resolver bits=160  RESOLVED
```

### What was checked before shipping it

- **`resolved_bits` can never exceed the query.** The branch requires ≥56 bits
  and consumes 48. Fuzzed 600 hostile queries plus every truncation of the zone
  prefix: only exit 0 or throw 70, never an over-claim.
- **No name can shadow the zone label.** `emoji` is five ASCII letters. Proving
  that properly is what surfaced R9-2 below.
- **Near misses fall through**: `emoj`, `emojis`, `EMOJI`, `xemoji`, `emoji ` all
  take the 8-bit path.
- **A doubled zone label does not loop.** The collection eats one label and hands
  off to the resolver, which refuses; the walk never returns to the collection.
- **`"\0emoji\0"` alone** answers resolved-with-no-records, exactly as the
  mainnet root answers `"\0ton\0"`.
- **Category-independent** — the stub reads no records, so every category gets
  the same answer.
- **F-6 survives**: a lapsed name still stops resolving under model B; the
  collection forwards, the resolver remains the authority.

### What R9-1 deliberately does *not* fix

A TEP-81 domain **item** eats the `\0` and hands the remainder **bare**. So if an
operator points `emojiverse.ton`'s `dns_next_resolver` at the **collection**, the
collection is asked `"<label>\0"` with no leading separator — and a pass-through
stub cannot serve that. It has nothing to consume that is not part of the label it
must forward, and TEP-81 reads `resolved_bits == 0` as *not found*.

This is a property of the delegating design, not a patchable bug, and it is a real
foot-gun because the address we tell integrators to publish is the collection.

> **Operational rule: a `.ton` parent's `dns_next_resolver` must point at the
> RESOLVER. A wallet zone table must point at the COLLECTION.**

Pinned by three tests so it cannot be quietly forgotten.

---

## R9-2 — `assertCanonicalName` never required emoji

### The finding

The function proves the raw bytes against `nameHash`, bounds the length,
refuses skin tones, refuses 38 confusable variants, decodes UTF-8 and segments
the tier. It never asks whether a codepoint is an emoji. A codepoint below 0x80
decoded cleanly, opened a unit, and was counted.

Measured on the pre-fix build (`scripts/_asciiname.ts`), each with a valid
attestation, each minted **and pointed at a wallet**:

| name | off-chain normalizer | on-chain exit | resolves? |
|---|---|---|---|
| `emoji` | `not_emoji` | **0** | **yes** |
| `paypal` | `not_emoji` | **0** | **yes** |
| `binance` | `not_emoji` | **0** | **yes** |
| `wallet` | `not_emoji` | **0** | **yes** |
| `ton` | `not_emoji` | **0** | **yes** |
| `аррӏе` (Cyrillic) | `not_emoji` | **0** | **yes** |
| `ΑΒΓ` (Greek) | `not_emoji` | **0** | **yes** |
| `abcdefg` | `not_emoji` | **0** | **yes** — at the *cheapest* tier |

Only the single-character cases were stopped, and by `ERR_SINGLE_LOCKED` (427) —
a pricing rule, not a namespace one.

### Why it matters even though the signer would refuse

`normalizeEmojiName` returns `not_emoji` for every row above, so nothing mints
while the signer behaves. That is precisely the dependency the function documents
itself as having removed:

> *"Both are enforced HERE, in TVM, after the raw bytes have been proven against
> nameHash — so neither depends on the off-chain signer. A compromised signer can
> no more mint 🙁 than it can mint 👍🏽."*

True of 🙁. False of `paypal`. Three audit rounds went into blocking 38 emoji over
sub-0.15 perceptual distance, and `docs/ANTI_PHISHING.md` published *"Non-emoji
admitted: 0"* — true of `normalization.ts`, false of the chain. A Latin-script
phishing name in an emoji namespace does not need to resemble anything.

V7-4 established the standing principle: **the namespace must not be whatever the
signer's ICU build happens to accept.** This was the same principle with a much
larger hole behind it, and it was two lines from the code that stated the rule.

### The fix

A codepoint whitelist, **derived rather than guessed**. `scripts/_cpranges.ts`
walks `wrappers/emoji-table.json` — the same frozen artifact `policyHash()`
commits to — collects every codepoint any legal name can contain (1,384), and
merges them across gaps of at most 24:

**41 ranges · 2,077 codepoints admitted · 693 more than are strictly legal.**

It is deliberately an over-approximation: RGI is a 2,055-entry table and cannot
live in TVM. This is the *floor* beneath the normalizer, not a replacement — tight
enough that the 693 extras are all symbols and dingbats, never letters.

The gap was tightened from 128 to 24 specifically to keep the bidi block
(U+202A–U+202E) out. At 128 the merge swept in LRO and RLO, which are textbook
spoofing primitives.

Plus a companion rule: `0-9`, `#` and `*` have to be admitted because RGI keycaps
are built on them (`1️⃣` = `0031 FE0F 20E3`). Admitted bare they hand most of the
namespace straight back — `1234567` would be a legal 7-unit name. So an ASCII base
**opens an obligation**: the unit it starts must contain U+20E3 before it closes.
That also closes **V7-3** (`A⃣D⃣I⃣D⃣A⃣S⃣`) in TVM rather than only in the normalizer.

### What was checked before shipping it

A whitelist has exactly one dangerous failure mode: **rejecting something legal.**
`assertCanonicalName` runs on Reveal, AdminMint, StartAuction and AdminImport
alike, so a name it wrongly refuses is unregistrable *forever* — there is no
correction path even after a signer rotation.

So the acceptance side is measured against the shipped bytecode, not a TypeScript
copy that could drift. A new get method, `checkName(rawName, emojiCount)`, runs the
real `assertCanonicalName` and throws the exit code a reveal would:

- **All 2,055 frozen units** accepted. Zero rejections.
- **Generated 2–7 unit names** strided across the whole table. Zero rejections.
- **The hard cases**: 🇺🇸 flags, 5️⃣ #️⃣ *️⃣ keycaps, 👨‍👩‍👧‍👦 and 👩‍💻 ZWJ families,
  🏳️‍🌈, all three subdivision-tag flags, ❤️ ✔️ ©️ ®️ ™️ ℹ️ ⏏️ Ⓜ️ 〰️ ㊗️ 🀄 🃏.
- **Every writing system rejected**: Latin, Cyrillic, Greek, Hebrew, Arabic,
  Hiragana, Katakana, CJK, Hangul, Devanagari, Thai, fullwidth, Armenian,
  Georgian.
- **Every invisible rejected**: ZWSP, ZWNJ, word joiner, BOM, soft hyphen,
  Mongolian separator, LRM, RLM, LRO, RLO, LRE, invisible-times, combining
  enclosing marks.
- **Tag characters narrowed** to the ten letters RGI's three subdivision flags
  use. The wider U+E0020–U+E007F block is invisible by construction, so admitting
  it allowed unlimited invisible variants of the same rendered 🏴.
- **Reveal refuses `paypal` end to end** with a real signature over it — 462, not
  just the get method.

### Gas

The floor runs per codepoint on every issuance path.

| | before | after |
|---|---|---|
| slope | ~2,489 gas/byte | ~3,057 gas/byte |
| at MAX_NAME_BYTES=111 | ~306k gas | ~367k gas |
| 100-byte ZWJ family, total fee | 0.0202 GRAM | 0.0239 GRAM |

**+0.0037 GRAM on the largest name in the namespace**, against a 20–110 GRAM
registration. Re-run `scripts/gas-benchmark.ts` after any further change here.

### A side effect worth having

`checkName` is a public get method, so a front end or integrator can ask **the
chain** whether a name is registrable before a user pays, instead of
reimplementing the policy and getting a different answer. There is no cheaper
honest oracle, and the divergence it prevents is exactly the class R9-2 was.

---

## How R9-2 was found

It was not on the plan. R9-1's safety argument needed one claim — *no registered
name can equal the zone label `emoji`* — so rather than assert it, the test tried
to register `emoji` and expected a non-zero exit.

It got exit 0.

The test that catches a finding is usually the one written to confirm something
already believed.

---

---

## R9-4 / R9-5 — the audit of the changed surfaces

Run after the singles reserve moved 300 → 150 GRAM. Four adversarial passes over
the NFT layer, the URI path and the auction change. Triage rule applied, from the
owner: *an admin-only discrepancy is acceptable unless it impedes operability* —
so the question for each finding was **does it reach a holder?**

### Fixed — these reach holders

| id | finding | why it is not admin-only |
|---|---|---|
| **R9-4a** | `SetContent` had no byte-alignment or trailing-slash check | fails **collection-wide and retroactively**: a ragged prefix makes `@ton/core`'s snake reader throw for every index at once; a missing `/` yields `…/item🚀🌙` for every name |
| **R9-4b** | `assertUriSuffix` admitted `/` and `\` | `../../evil` escapes `/item/` entirely, applied CLIENT-SIDE by the URL parser, so no origin hardening helps |
| **R9-4c** | `initOrReassignBody` had the wrong field order and no Maybe bit | 437 bits against the real 438 — the item's reassign guard, R8-11 monotonicity and R7-10 bypass could not be driven from this repo at all. A test using it got exit 9 and read as "correctly rejected" |
| **R9-5a** | `SetContent` applied **instantly** | `get_nft_content` reads `commonContent` at CALL time, so one message repoints the metadata *and image* origin of every NFT ever minted. Largest blast radius on the contract, and the only admin power on it without the 48h stage |
| **R9-5b** | `UpdateExpiryReq` took `PERMANENT_EXPIRY` from the **admin** | `Mint` has always required minter origin for it. The item's UpdateExpiry is EXTEND-ONLY, so the registry keeps lapsing the name while the old item says never-expires and keeps trading — two owners, one name, no path back |
| **R9-5c** | `AskTransfer` had no workchain check | reference `nft-item.fc` throws 333 (`force_chain`); a masterchain destination is unrecoverable, and the holder does it to themselves. F-11 / R7-17 already reached this conclusion for partner payouts |

`SetContent` now stages behind `HANDOVER_TIMELOCK` with a permissionless
`ApplyContent`, an admin `CancelContent`, and a `handover_content()` getter — the
sixth slot of the pattern the contract already runs five times. **And the R8-6
half:** a staged content change is cleared on `AcceptAdmin`, or a departing admin
keeps a delayed-action key over every holder's artwork. That half was omitted on
the first draft, which is exactly the mistake R8-6 itself was.

### Deliberately NOT fixed — genuinely admin-only

- **`SetRoyalty` still applies instantly.** Bounded by `ROYALTY_MAX_BPS` (30%),
  and the destination redirects *project* revenue, not holder funds. Admin-vs-
  project, not admin-vs-user.
- **`ApplyMinter` clears a staged resolver.** Reported as a bug; it is R8-6
  working as designed. Over-broad in the safe direction, costs a re-stage.
- **Nothing binds `content` to the name.** A compromised signer could mint name A
  carrying name B's suffix. Left as a signer-trust residue rather than paying an
  on-chain re-derivation per registration: the attestation already signs
  `(nameHash, content)` as a pair, the damage is metadata confusion rather than
  fund loss, and reserved lots legitimately carry a note instead of a name.

### The coverage finding, which was the most useful one

**Nothing pinned the auction reserve at all.** Editing the contract and the
wrapper together — exactly how 300 → 150 was done — ships **green at 1 GRAM**:

```
contract -> 1 GRAM, wrapper left at 150   ->  1 test fails
contract AND wrapper -> 1 GRAM            ->  747/747 GREEN
```

The existing boundary tests derived the boundary from the wrapper, so they proved
only that the contract agreed with the wrapper. `tests/R9PricePins.spec.ts` now
pins the reserve, the first-year table, the renewal table and the permanence
default against **literals**, plus the first test anywhere of the +5% raise at the
new floor (150 → 157.5, exact).

Two related staleness fixes: a RedTeam test read `GRAM('299')` as "below floor"
and an R7UserJourneys comment said "below the reserve" while sending 250 — both
green for the wrong reason after the move.

### Corrections to earlier round-9 work

- The Vercel spec's opening claim — *"the metadata URI is composed on chain at
  mint and is immutable for that item"* — was **wrong** about the prefix. The
  suffix is immutable; `commonContent` is read at call time. Corrected in place.
- `assertUriSuffix` briefly also banned `.`, justified by a comment claiming it
  "kills the `%2E%2E` form, since `%` alone cannot rebuild a dot". False — `%`,
  `2` and `E` are all legal bytes. The ban bought nothing and refused ordinary
  suffixes like `rocket-moon.json`. Reverted; the residual dot-segment set is
  enumerated in `tests/R9UriIntegrity.spec.ts` instead of half-closed.
- `R9UriIntegrity`'s "worst case" test measured the worst growth *ratio*, not the
  worst *length*. The real ceiling is 125 bytes against a 127-byte cell — **two
  bytes of slack**, and raising `MAX_NAME_BYTES` past 113 silently makes
  keycap-heavy names unmintable.

### Hashes after R9-4 / R9-5

| contract | hash |
|---|---|
| `emoji_registrar_v4` | `178706B7D3A245FB` |
| `emoji_nft_collection` | `61214E5B4352F3F9` |
| `emoji_nft_item` | `A6F891A07ADB9160` |
| `emoji_resolver_v2` | `80F5745235B51CAD` (unchanged all round) |

**774 tests, 54 suites, green.** Raw probes in `audit/round9-{nft,uri,bid}/`.

## Still open, carried from round 8

Unchanged by this round, listed so nothing is lost:

1. **The typed-form / variation-selector fold** — launch-blocking, irreversible
   after `LockNormalizationPolicy()`.
2. Extend the R8-12 refund treatment to `RenewName` and `MakePermanent`.
3. Publish the `EQ` (bounceable) address form everywhere.
4. `AdminImport` resets `syncNonce` — migration-path only, needs a design pass.
5. Unknown opcode absorbs payment silently — a product decision.
6. `opsReserve()` has no `totalNames` term — a parameter to derive.
7. Self-referral sybil — price it as a standing discount.
8. `totalEscrowed()` unbounded loop; `SettleAuction` missing `refundExcess`.
9. **Re-mine the vanity address** — the collection and registrar hashes both moved
   this round.
