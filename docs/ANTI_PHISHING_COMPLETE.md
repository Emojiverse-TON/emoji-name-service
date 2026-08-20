# Anti-Likeness and Anti-Phishing — the complete picture

**Emoji Name Service · July 30, 2026 · build `45381edf…`**

An emoji namespace has one serious objection, and it is a good one: *emoji look
alike, so people will be tricked into sending money to the wrong name.* TON has
published this objection by name. This document is the whole answer — what we do,
where each defence lives, what we measured, and what we deliberately do **not** do.

Nothing here is aspirational. Every claim names the file that enforces it and the
test that would fail if it stopped being true.

---

## 0. The objection, verbatim

`dns.ton.org/about.html`, the TON Foundation's own site:

> *"technically, a domain name could depict an emoji, but they're unavailable
> because a lot of them look the same — e.g., 😗 and 😙 — which scammers would use
> to trick unsuspecting users easily."*

TEP-81's Rationale:

> *"**Why only ASCII domains are allowed?** If we support UTF-8, it would be
> possible to create domains which will look same, but still will be different
> domains (example.ton and ехаmрlе.ton)."*

ICANN SSAC **SAC095** (2017):

> *"SSAC recommends that the ICANN Board reject any TLD (root zone label) that
> includes emoji."*

**😗 and 😙 are refused by our registrar contract, in bytes, with exit code 450.**
Not warned about in a front end — refused, before anything is minted. That is the
first thing to say in any conversation about this, because an argument that a zone
should police its own names is worth nothing if the published example is not
already policed.

And the crucial legal point, from TEP-81 itself:

> *"Note that a particular smart contract implementation **may impose additional
> name limits when creating subdomains (for example, to avoid similar characters to
> protect against phishing)**. But the `dnsresolve` get-method must support the
> domain names in the format described above."*

The ASCII rule is `.ton` **zone policy** (`dns-contract/func/dns-utils.fc:61`,
`check_domain_string`, thrown as 203), not a protocol rule. We are not asking anyone
to relax anything. We are doing the thing the standard anticipates.

---

## 1. The threat model

Three attacks, and they need different answers.

| # | Attack | Where it must be stopped |
|---|---|---|
| **A** | **Invisible substitution.** Two byte strings that render *identically*. `❤` vs `❤︎`, `👍` vs `👍🏽`, a zero-width joiner spliced in. The victim cannot see a difference even in principle. | **Registration.** A warning is useless against something invisible. |
| **B** | **Imperceptible substitution.** Two *different* glyphs that are indistinguishable at the size a wallet actually draws them. `🕐` vs `🕑`. `😕` vs `😐`. | **Registration**, when the difference is below the pixel budget. |
| **C** | **Visible impersonation.** Genuinely different glyphs a careless user might confuse. `🇷🇴` vs `🇹🇩`. `😍` vs `🤩`. | **Display and send time.** Blocking these would destroy real namespace to prevent a mistake the user *can* catch. |

Everything below follows from that split. **A and B are contract problems. C is a UI
problem.** Conflating them produces either a useless namespace or a false sense of
safety.

---

## 2. The layers

Nine of them, four on chain.

### Layer 1 — One encoding per rendered name *(on chain)*

The root cause of homograph attacks in ASCII DNS is that many byte strings render
the same. We eliminate that class rather than police it.

`normalizeEmojiName()` strips **every** variation selector, then puts back exactly
the one Unicode requires for emoji presentation. The result is that a rendered name
has **exactly one** legal byte encoding. Measured, not asserted:

```
homographMultiplicity = { 2:1, 3:1, 4:1, 5:1, 6:1, 7:1 }
```

One encoding per name at every length from 2 to 7 emoji. `tests/V7AntiSpoof.spec.ts`
recomputes it on every CI run.

The chain enforces the same thing independently: `assertCanonicalName` in
`emoji_registrar_v4.tolk` re-derives the hash from the raw bytes, so a name whose
bytes are not canonical cannot be minted even with a valid signature.

### Layer 2 — A frozen, enumerated allow-list *(on chain)*

The namespace is **not** "emoji" as an open category — that would inherit every
future Unicode release, sight unseen. It is an enumerated set:

```
1333 code points · 722 sequences · sha256 ee0cd2110cdaa110…
```

`wrappers/emoji-table.json`, fingerprinted by `policyHash()` and checked in CI
(`npm run check:table`). Anything outside it is `not_emoji` and is refused.

### Layer 3 — Invisible characters *(on chain)*

Each of these is a SAC095-named risk, closed structurally rather than mitigated.

| Vector | Status | Where |
|---|---|---|
| Skin-tone modifiers `U+1F3FB–FF` | **Rejected** — twice: the signer refuses to attest, the contract refuses the raw bytes | `normalization.ts` `SKIN_TONE`; registrar `SKINTONE_B2` |
| VS-15 `U+FE0E` (text presentation) | **Rejected** | `VS15` |
| VS-16 `U+FE0F` | **Canonicalised**, never free-floating | `restorePresentation()` |
| Zero-width space, ZWNJ, BOM, other invisibles | **Rejected** | `FORBIDDEN_INVISIBLE` |
| ZWJ `U+200D` | **Allowed only inside enumerated sequences** — a ZWJ sequence exists only if it is in the frozen table | Layer 2 |
| Byte-vs-hash mismatch | **Rejected on chain** | `assertCanonicalName` |
| Signature replay | **Rejected** | `sigValidUntil` |
| Attestation bound to one registrar | **Enforced** | V7-29 |

### Layer 4 — The BLOCKED confusable tier *(on chain, exit 450)*

**63 emoji across 23 groups.** Each group keeps one survivor and refuses the rest.
Enforced by raw UTF-8 byte comparison inside `assertCanonicalName`, so it holds even
if the signer is compromised.

<details><summary>The full matrix</summary>

| survivor | blocked | why |
|---|---|---|
| 🕐 | 🕑🕒🕓🕔🕕🕖🕗🕘🕙🕚🕛🕜🕝🕞🕟🕠🕡🕢🕣🕤🕥🕦🕧 | clock faces differ only by hand angle |
| 🌒 | 🌘 | crescent mirror pair — reflection is the only difference |
| 🌓 | 🌗 | half-moon mirror pair |
| 🌔 | 🌖 | gibbous mirror pair |
| ❤ | ♥ | duplicate glyph, different code point |
| ✔ | 🗸 | duplicate glyph |
| 😕 | 🙁 ☹ 😟 😐 😑 😶 🫤 | frowns + neutrals — see §3 |
| 😮 | 😯 😲 😧 😦 | surprise |
| 💙 | 🩵 | light blue crowds blue |
| 🖤 | 🩶 | grey sits between black and white |
| 😘 | 😗 😙 😚 | **the pair dns.ton.org names** |
| 😆 | 😀 😃 😄 | grins, d=0.059–0.083 |
| ☺ | 😌 | d=0.090 |
| 🤭 | 🫢 | d=0.062 |
| 😈 | 👿 | d=0.077 |
| 😩 | 😫 | d=0.088 |
| 💕 | 💞 | d=0.137; 💕 is rank 7 |
| ✋ | 🖐 🖖 | d=0.117–0.139 |
| 🔁 | 🔂 | d=0.080 |
| 📁 | 📂 | d=0.084 |
| 📤 | 📥 | d=0.087 |
| ⬜ | ◻ ◽ ▫ | pure size duplicates |
| ⬛ | ◼ ◾ ▪ | pure size duplicates |

</details>

A blocked emoji is not merely unregistrable — `normalizeEmojiName()` returns
`confusable_variant` **plus a `suggestion`** naming the survivor, so a mini-app can
offer the user the name they probably meant.

### Layer 5 — The WARN tier *(advisory, off chain)*

**94 emoji across 29 groups.** Fully registrable; the front end shows a badge.

The flags are the clearest case for warning rather than blocking: 🇹🇩/🇷🇴,
🇮🇩/🇲🇨/🇵🇱, 🇳🇱/🇱🇺, 🇮🇪/🇨🇮, 🇦🇺/🇳🇿, 🇸🇮/🇸🇰/🇷🇺 are all near-identical at 16px. Refusing
🇷🇴 because 🇹🇩 was registered first would be arbitrary and politically absurd. Warn
loudly instead.

**This layer never feeds `policyHash()`** — deliberately. `tests/V7AntiSpoof.spec.ts`
asserts the boundary, because if the advisory layer fed the frozen spec then
improving a warning would become impossible after `LockNormalizationPolicy()`.

### Layer 6 — The impersonation-surface metric *(off chain)*

A number to show a buyer *before* they pay: **how many names could be mistaken for
this one?**

`confusableSkeleton()` collapses an attribute family (colour, direction, size) to
one representative, so `🔴🔵` and `🟠🟣` share a skeleton. `neighbourCount()` counts
the registrable names in that class. `assessSpoofRisk()` bands it and returns
`reasons` a wallet can display verbatim.

Current coverage: **132 families, 462 of 1852 namespace characters (24.9%) sit in
one.** The other 1390 have no look-alike at all — `🚀🌙` scores `clean`, count 0.

**A measured outcome of the round-8 pass: the ceiling dropped a band.** Nothing in
the namespace now reaches `high`; the worst case is `⬆️⬇️` at 69/`elevated`. Pruning
the size-duplicate squares and the face clusters shrank the largest neighbourhoods.

### Layer 7 — The send-time gate *(off chain — the moment that protects funds)*

Registration-time defences protect the *namespace*. This protects the *payment*.

`sendTimeWarning(name, ctx)` returns `block` / `warn` / `notice` / `null`, given
what the client knows: the set of registered names, how long this one has existed,
and whether it is verified.

- collides with something already registered → **block**
- dense neighbourhood, registered days ago → **warn**
- same name, established for a year → **notice**
- verified → silent

A name registered three days ago that skeleton-matches an established one is the
actual attack. Age and registry context catch it; a static badge cannot.

### Layer 8 — Registry-aware impersonation detection *(off chain)*

`findImpersonations(candidate, registry)` — does this new name collide with
something that already exists? Never flags a name against itself, and does not flag
names that merely share a character. This is what turns Layer 6 from a property of
a *name* into a property of a *namespace*.

### Layer 9 — Freeze and bind *(on chain, one-way)*

- `SetNormalizationPolicy(policyHash())` commits the rules on chain.
- `LockNormalizationPolicy()` makes them immutable. **One-way, no setter, no undo.**
- Every issuance carries a signer attestation bound to the policy hash *and* to one
  specific registrar address, so a signature cannot be replayed across deployments.

After the lock, moving an emoji between tiers is impossible — which is why the
matrix is settled *before* launch, not after.

### Layer 10 — The resolution layer itself

Anti-phishing is not only about which names exist. It is also about a name never
answering with an address the user did not intend.

- **Wipe-on-transfer.** A sold name never resolves to the seller. Stricter than ENS.
- **Lapse means silence.** Past `expiresAt + GRACE`, `dnsresolve` returns
  `(0, null)` — not a stale address. The boundary matches the registrar and the item
  to the second (V7-7 was a one-character bug on exactly this).
- **R8-2.** A renewal can no longer resurrect a dead binding carrying the previous
  holder's owner and records. That was a live funds-misdirection primitive; see
  `tests/R8StaleBinding.spec.ts`.

---

## 3. How the blocked tier was decided

Not by opinion. By rendering the real vendor artwork.

**Method.** Apple, Google/Noto, Twemoji and Facebook glyphs rendered at **16px** —
the height of a wallet address row, which is the only size that matters — and
compared by mean RMS distance across vendors.

**The calibration result is the finding.** The same emoji drawn by two different
vendors differs by **d = 0.233 median**, which is the **3rd percentile** of the
distance between *different* emoji. Shape is not a portable identity cue. Anchors:
😐/😑 = 0.052 and 🕐/🕛 = 0.039 (obviously identical); 🔴/🔵 = 0.521 (obviously not).

**The rule, applied uniformly so the tier cannot grow by taste:**

> Block if **d < 0.10**, or if **d < 0.145** when a member is in Unicode's top-100
> by use and the difference is not hue, or when the difference is **pure size**.
> Everything else warns.

**Hue is never a blocking reason.** Blocking colour differences would delete the
coloured namespace — 🔴🟠🟡🟢🔵🟣, 🟥🟧🟨🟩🟦🟪, the coloured hearts — which is a large
and legitimate part of what people want. Colour is also the single most robust
difference at small sizes.

**The strongest single result:** d(😕,😐) = **0.044**, tighter than ☹/🙁 = 0.054 — a
pair the frown group already blocked. The block had a hole closer to its own
survivor than its own members. 🫤 was the dangerous one: Emoji 14, unranked, obscure
enough that nobody knows it exists and close enough to substitute.

**One weighting insight changed several calls.** Emoji popularity in *messaging* is
face-dominated, but in *identifiers* it is object-dominated — an analysis of 8,262
emoji domains found hearts, fire and rockets on top and *not a single emoji face in
the top 20*. Faces are cheap impostors, not valuable targets. That is why 💞/💕
outranks any face pair here.

---

## 4. What we deliberately do NOT block, and why

Recorded so it is not re-litigated.

| Not blocked | Reason |
|---|---|
| Hue-only pairs — 🧡/💛, 💵/💴, 📕/📙, 🚗/🚕 | colour is the most robust small-size cue; blocking it deletes the coloured namespace |
| ⭐/🌟 (d=0.163), 😍/🤩 (d=0.180) | above the rule's threshold; warn |
| ⬆️/⬇️, ⬅️/➡️ | orientation is a robust human cue that pixel metrics are blind to |
| ❕/❔, ➕/➗ | low-ink glyphs; the metric over-reports on sparse shapes |
| Keycap digits 0️⃣–9️⃣ | real name value (7️⃣7️⃣7️⃣); blocking deletes a desirable class |
| National flags | see Layer 5 |
| 😀/😃-class visible differences | Layer 5 — a user *can* catch these |

Two things to record but not act on: Unicode's own `confusables.txt` asserts
🌒 ≡ 🌙 and 🍎 ≡ 🍏 — the only emoji-emoji equivalences in the whole file. Measured at
0.510 and 0.275, i.e. plainly distinguishable; the mapping derives from monochrome
line art, not colour emoji. Do not import it, but expect it cited.

---

## 5. Accepted limits — the honest part

- **WARN-tier look-alikes are advisory.** A user who ignores the badge can still be
  fooled by 🇹🇩 vs 🇷🇴. Accepted, to keep the namespace whole.
- **Rendering is a moving target.** Vendors redesign emoji. A pair distinguishable
  today may converge in a future release, and `LockNormalizationPolicy()` means we
  cannot respond by blocking. Layers 5–8 are where that is absorbed — which is
  precisely why they are outside the frozen spec.
- **Screen-reader accessibility is not solved.** SAC095 raises it and we do not have
  an answer. Concede it rather than hand-wave.
- **The typed-form gap is open.** `dnsresolve` hashes query bytes verbatim while the
  normaliser folds VS-16 per emoji, so a *pasted* name carrying a different selector
  spelling returns not-found. Ordinary typing is unaffected. Being fixed on chain
  before the lock; `tests/TypedFormResolution.spec.ts` proves both directions.
- **This is not a substitute for user care**, and no name service is. It narrows the
  attack surface and puts a number on what is left.

---

## 6. Comparison

| | `.ton` | ENS | this |
|---|---|---|---|
| Namespace | ASCII `a-z0-9-` | UTF-8, ENSIP-15 normalisation | enumerated emoji allow-list |
| Confusable policy | avoided by excluding non-ASCII | script-mixing rules, confusable warnings off chain | two tiers, the blocking one **on chain** |
| Encodings per rendered name | 1 | 1 after normalisation | 1, measured every CI run |
| Records on transfer | retained | retained | **wiped** |
| Lapsed name resolves | no | no | no, to the second |
| Impersonation surface shown to buyer | no | no | yes, a number and reasons |

The row we would put in front of a reviewer is the third-from-last: **wiping records
on transfer is stricter than ENS**, and it closes an attack ENS accepts — a seller
whose old wallet record survives the sale.

---

## 7. Where it lives, and what proves it

| Concern | Code | Test |
|---|---|---|
| Canonicalisation, allow-list, tiers | `wrappers/normalization.ts` | `Normalization.spec.ts`, `V7Namespace.spec.ts` |
| On-chain byte enforcement | `contracts/emoji_registrar_v4.tolk` `assertCanonicalName` | `Confusables.spec.ts`, `SkinTonePolicy.spec.ts`, `V7AntiSpoof.spec.ts` |
| Skeletons, surface metric, send-time gate | `wrappers/antispoof.ts` | `V7AntiSpoof.spec.ts` |
| Segmenter agreement, chain vs TypeScript | registrar + `normalization.ts` | `V7TierBinding.spec.ts` |
| Policy freeze and attestation binding | registrar | `V7Namespace.spec.ts`, `V7Attestation.spec.ts`, `V7SignerRotation.spec.ts` |
| Wipe-on-transfer, lapse, resurrection | `emoji_resolver_v2.tolk` | `ResolverSync.spec.ts`, `LapsedLifecycle.spec.ts`, `R8StaleBinding.spec.ts` |
| Typed-form gap (open) | — | `TypedFormResolution.spec.ts` |

**676 tests across 46 suites. `policyHash()` = `45381edfaf5066c71d80bca440939eedee8d363583989976a30de4e06051cadd`.**

---

## 8. The one-paragraph version, for a reviewer

We treat invisible and imperceptible substitution as contract problems and visible
confusion as a UI problem. Invisible substitution is eliminated structurally — one
byte encoding per rendered name, enforced twice, measured every CI run — rather than
policed. Imperceptible substitution is blocked on chain for 63 emoji chosen by
rendering four vendors' real artwork at 16px under a published rule, including the
exact pair the TON Foundation cites as the reason emoji domains do not exist. Visible
confusion is warned about, quantified as a number shown to the buyer before purchase,
and gated again at send time using registry and age context. The blocking rules are
frozen one-way on chain before launch; the advisory rules are deliberately outside
that freeze so they can improve forever. What remains is stated rather than hidden.
