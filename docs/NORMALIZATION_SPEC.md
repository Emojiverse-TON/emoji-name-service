# §5.1 Normalization Spec — CANONICAL, FREEZE BEFORE MAINNET
**Emoji Name Service · v1 · 16 tests (X1–X13, N8–N10)**

This is the decision that has been blocking the reserved 33 and Drop 1. It
defines the one canonical answer to "what is 👍".

**⚠ IRREVERSIBLE after the first mainnet mint.** Changing any rule below once
names exist changes their hashes and orphans them.

## The policy

| # | Input | Ruling |
|---|---|---|
| 1 | **Skin-tone modifiers** U+1F3FB–U+1F3FF (👍🏻👍🏼👍🏽👍🏾👍🏿) | **REJECTED** — only the default yellow form is registrable |
| 2 | **VS-16** U+FE0F (⚡️) | **STRIPPED** — ⚡ and ⚡️ collapse to the same name |
| 3 | **VS-15** U+FE0E (text presentation) | REJECTED |
| 4 | **ZWJ sequences** (👨‍👩‍👧) | KEPT DISTINCT, count as **one** emoji |
| 5 | **Flags** (regional-indicator pairs 🇯🇵) | KEPT, count as **one** emoji |
| 6 | Other invisible/format chars (ZWSP, ZWNJ, BOM, word-joiner…) | REJECTED |
| 7 | Letters, digits, punctuation, whitespace | REJECTED |

Reference implementation: `wrappers/normalization.ts`. The signer MUST run it
and refuse to attest anything it rejects.

## Why skin tones are rejected rather than allowed

1. **Anti-fragmentation.** Allowing them creates six near-identical 👍 names
   competing for one identity and splitting its value across six holders.
2. **Anti-spoofing.** 👍🏿 could otherwise be registered specifically to be
   mistaken for 👍 at a glance. This is exactly the ENS confusable problem, and
   it is the strongest argument — it is a security property, not an aesthetic.
3. **Neutrality.** Unicode's default is deliberately non-human yellow. Canonical-
   ising to it privileges no tone; every user's input maps to the same name
   rather than one group holding "the real one".

**We deliberately diverge from ENS here** (ENS keeps tones distinct). Documented
divergence, made for the anti-spoofing property.

**UX note:** rejection is at *registration*. The mini-app should call
`stripSkinTones()` and offer the base form rather than surfacing a raw error.

## Why VS-16 is stripped

VS-16 is **invisible**. ⚡ and ⚡️ render identically in every client. If they
were distinct names, one could be registered purely to impersonate the other —
a pure homograph attack with no legitimate use. Stripping makes them one name
(test **X4** proves identical hashes).

## Resolver capability vs. namespace policy

These are different layers and the test suite covers both:

- The **resolver** can resolve *any* byte sequence, including skin-toned labels
  — that is TEP-81 correctness, and existing resolver tests assert it.
- The **policy** means such names can never be *registered*, because the signer
  will not attest them.

So typing 👍🏽.<parent>.ton in an external wallet correctly resolves to nothing:
the name does not exist. That is consistent, not a gap.

## Making it permanent — the on-chain commitment

Emoji segmentation cannot run in TVM, so the chain cannot *enforce* these rules;
the signer is the trust anchor by design. To stop that being a purely private
assumption, the registrar carries:

- `SetNormalizationPolicy(policyHash)` — publishes the hash of this document
  (or of the reference implementation), readable by anyone via
  `normalizationPolicy()`.
- **`LockNormalizationPolicy()` — ONE-WAY.** After this the policy hash can never
  change. No unlock op exists and no code path clears the flag (tests N9, N10).

That converts "we promise only yellow" into a public, irrevocable, auditable
commitment — the closest to "permanently disabled" that a chain which cannot
read emoji bytes allows.

**Recommended sequence at mainnet deploy:**
1. Freeze this document; hash it.
2. `SetNormalizationPolicy(<hash>)`.
3. Seed the reserved 33 via `ReserveBatch` (hashes computed with this policy).
4. `LockNormalizationPolicy()` — before opening public registration.
5. Decide separately whether to `LockMaxEmojiCount()` at 5 now or later.

## Test coverage
`tests/Normalization.spec.ts` — X1 all five tones rejected · X2 a tone anywhere
rejects the whole name · X3 anti-spoof + base-form suggestion · X4 **VS-16
collapse produces identical hashes** · X5 VS-15 rejected · X6 ZWJ family is one
emoji and distinct from its parts · X7 flags · X8 zero-width injection rejected ·
X9 non-emoji rejected · X10 counts match pricing tiers · X11 normalization and
the on-chain length cap are separate concerns · X12 deterministic, order-sensitive
· X13 rejected input throws rather than mis-hashing.
`tests/SinglesAuction.spec.ts` — N8 publish · N9 **lock is one-way** · N10 admin-only.

## Still to decide
- Whether to lock the policy immediately at deploy or after a short observation
  window. Locking early is the stronger commitment; locking late leaves room to
  fix a spec bug found in testing. **Recommendation: lock before public
  registration opens, after the 33 are seeded.**
