# Anti-Phishing & Anti-Spoofing — what the protections are, and how far they reach

Every number in this document is **computed**, not asserted. Reproduce with:

```bash
npx tsx scripts/confusability-matrix.ts     # the measurement
npx tsx scripts/invisible-audit.ts          # exhaustive invisible-character sweep
npx vitest run tests/V7AntiSpoof.spec.ts    # 54 tests pinning the behaviour
```

---

## The threat, stated precisely

A user is about to send funds to an emoji name. The attacker does not need to
break a contract — they need a **different name the user believes is the right
one**. Everything below is measured against that one outcome.

This is the homograph problem, and Unicode already has an answer for scripts
(UTS-39: a confusables table plus a "skeleton" function). It does not transfer
directly to emoji — there are no scripts to mix — but its central idea does:
*collapse every visually-equivalent character to one representative; two strings
that share a skeleton are mutually spoofable.*

Emoji confusability turns out to be **attribute-structured**, and Unicode names
the families systematically:

```
"red circle"  / "blue circle"    -> one colour attribute changed
"up arrow"    / "down arrow"     -> one direction attribute changed
"green book"  / "blue book"      -> one colour attribute changed
```

That regularity is what makes the risk *measurable* rather than a matter of
taste, and it is what the V7 defence is built on.

---

## 1 · The five tiers, and who enforces each

The single most important property of this design is **where each rule lives**,
because names are content-hashed: a rule that changes which names are valid is
unfixable after the first mainnet mint.

| Tier | Rule | Enforced by | Reversible? | Effect |
|---|---|---|---|---|
| **0 · FLOOR** | Codepoint must be in the emoji namespace at all; ASCII keycap bases must carry U+20E3 | **TVM** (`isNamespaceCodepoint`) | ❌ permanent | R9-2. No Latin, Cyrillic, Greek, CJK, kana, invisible or bidi codepoint can be minted. |
| **1 · BLOCK** | 63 confusable variants across 23 groups; skin-tone modifiers | **TVM** (`assertCanonicalName`) | ❌ permanent | Unregistrable. Survives a fully compromised signer. |
| **2 · CANONICALISE** | VS-16 stripped; only RGI emoji; only RGI ZWJ sequences | Signer (`normalization.ts`) | ❌ permanent | One encoding per rendered name. Frozen by `policyHash()`. |
| **3 · DETECT** | Skeleton collision against the live registry | Indexer / mini-app (`antispoof.ts`) | ✅ **evolvable** | Flags a new name that impersonates an existing one. |
| **4 · WARN** | Per-name risk band + per-position explanation | Wallet / mini-app (`antispoof.ts`) | ✅ **evolvable** | Shown at registration **and at send time**. |
| **5 · CLEAN** | Zero confusable neighbours | — | — | Nothing looks like it. |

**Tiers 1–2 are welded shut. Tiers 3–5 are deliberately not.** The set of things
that look alike is a moving target — new emoji ship annually and vendors redraw
existing ones — so it must never be welded to an immutable namespace.

That is why `wrappers/antispoof.ts` is a **separate module** and contributes
nothing to `policyHash()`. There is a test pinning exactly that:

> `policyHash()` is unchanged by the anti-spoof layer existing
> — `tests/V7AntiSpoof.spec.ts`

---

## 2 · Enforcement split — how much survives a compromised signer

The project's strongest claim is that the TVM checks hold even if the signer is
fully compromised. Here is the honest accounting of how much that covers.

| Rule | TVM-enforced | Signer-trusted |
|---|---|---|
| Skin-tone modifiers rejected | ✅ | |
| 63 blocked confusables rejected | ✅ | |
| Raw name bytes proven against `nameHash` | ✅ | |
| 111-byte TEP-81 budget | ✅ | |
| `emojiCount` (sets the price and the singles lock) | ✅ V7-28 | |
| **Codepoint is in the emoji namespace at all** | ✅ **R9-2** | |
| Keycap base validity | ✅ **R9-2** | |
| RGI *sequence* membership (kills non-RGI ZWJ joins) | | ⚠️ |
| VS-16 canonicalisation | | ⚠️ |

**7 of 9 normative rules are TVM-enforced.** The last two cannot be: RGI is a
2055-entry table and grapheme segmentation does not fit in TVM. That is a
property of the chain, not an oversight.

> **R9-2 — what this row used to say, and why it was wrong.** "RGI membership"
> and "Keycap base validity" were both listed as signer-trusted, which understated
> the problem: the chain did not merely fail to check *which* emoji, it did not
> check that a codepoint was an emoji **at all**. `paypal`, `binance`, `wallet`,
> `аррӏе` and `abcdefg` each minted with exit 0 and resolved to a wallet, given a
> signature. The metrics table below claimed *"Non-emoji admitted: 0"*; that was
> true of `normalization.ts` and false of the chain. `assertCanonicalName` now
> carries a 41-range whitelist derived from the frozen table, so what remains
> signer-trusted is only which *sequences* of admitted emoji are RGI.

The mitigations that *do* apply to the signer-trusted remainder:

- `policyHash()` publishes the exact ruleset and `LockNormalizationPolicy()`
  freezes it one-way, so a silent rule change is detectable by anyone.
- `emojiTableFingerprint()` pins the accepted codepoint set by SHA-256, so an
  ICU upgrade that shifts the namespace fails CI rather than shipping.
- Both are asserted in `tests/V7Namespace.spec.ts`.

> **This was broken before V7 and is worth naming.** The old `policyHash()`
> payload was `{version, blocked, warn}` — it covered the confusable *tables* and
> nothing else. Proven empirically: the V7 rewrite that made `🚀‍🚀🌈` and
> `A⃣D⃣I⃣D⃣A⃣S⃣` unregistrable produced a **byte-identical hash**. A signer
> reverted to the old segmentation would still have verified against a locked
> on-chain commitment. Fixed in V7-21.

---

## 3 · Homograph multiplicity — the metric that went to zero

**Definition.** For a name of *k* emoji, how many *distinct byte strings* render
identically on screen? The ideal is exactly 1.

Measured by enumeration over every ZWJ insertion mask:

| Name length | V6 accepted | V7 accepts |
|---|---|---|
| 2 emoji | 2 | **1** |
| 3 emoji | 4 | **1** |
| 4 emoji | 8 | **1** |
| 5 emoji | 16 | **1** |
| 6 emoji | 32 | **1** |
| 7 emoji | **64** | **1** |

V6 accepted `2^(k-1)` encodings of every name because `isEmojiCluster` admitted
**any** ZWJ join. Fonts only ligate *RGI* sequences, so a ZWJ between two emoji
that do not form a real sequence renders as **nothing at all** — `🚀‍🚀🌈` was a
different name, at a different price tier, that was pixel-identical to `🚀🚀🌈`.
Sixty-three invisible impostors for every 7-emoji name.

V7 requires the whole cluster to be RGI. **Multiplicity is now 1 at every
length** — there is exactly one way to spell any rendered name.

Two related surfaces closed at the same time:

- **Invisible characters that can be STORED in a name: 0.** Not sampled —
  **exhaustively swept**. `scripts/invisible-audit.ts` walks all 954,528
  codepoints in ten invisible/markless classes and probes each in leading,
  middle and trailing position:

  | class | candidates | accepted | stored |
  |---|---|---|---|
  | Default_Ignorable_Code_Point | 4,174 | 1 | **0** |
  | Cf format | 170 | 0 | **0** |
  | Cc control | 65 | 0 | **0** |
  | Co private use | 137,468 | 0 | **0** |
  | Cn unassigned | 814,730 | 0 | **0** |
  | Zs/Zl/Zp separator | 19 | 0 | **0** |
  | Mn nonspacing mark | 2,059 | 1 | **0** |
  | Me enclosing mark | 13 | 0 | **0** |
  | Variation selectors | 256 | 1 | **0** |
  | Tag characters | 128 | 0 | **0** |

  Exactly one invisible character is *accepted* — **VS-16 (U+FE0F)** — and it is
  **stripped**, so it never reaches storage and can never distinguish two names.

  > **Why VS-16 is stripped rather than banned, and why that is stronger.**
  > RGI *requires* VS-16 on text-presentation emoji: `❤` and `✔` — both
  > designated confusable survivors — are only RGI as `❤️` and `✔️`. Every emoji
  > keyboard emits the VS-16 form. Banning it would reject exactly what users
  > type while the bare form stayed valid, which is a UX cliff and a support
  > burden. Stripping maps *both* spellings to one stored name: the same
  > multiplicity-1 guarantee, without the cliff. The property that matters —
  > *no two stored names differ by something invisible* — holds either way, and
  > stripping is the one that also works.

  > **ZWJ (U+200D) is banned in every position except inside a genuine RGI
  > sequence.** Verified: bare, leading, trailing and doubled ZWJ are all
  > rejected. Inside an RGI sequence it is not invisible *in effect* — it
  > produces a different single glyph (`👨‍👩‍👧` is one family, not three people).
  > Banning it outright would delete every family, profession, flag and
  > `❤️‍🔥`-style sequence from the namespace to prevent an attack that the RGI
  > restriction already prevents.
  >
  > One residual, and it belongs to the cross-vendor problem in §8: an RGI
  > sequence rendered on a font that lacks it falls back to its components, so
  > `🧑‍🤝‍🧑` can look like `🧑🤝🧑` on an old font. No offline analysis catches that.
- **Non-emoji characters admitted: 0.** V6's keycap branch checked the combining
  mark and never the base, so `A⃣D⃣I⃣D⃣A⃣S⃣` was a valid 6-emoji name.
- **Unassigned codepoints admitted: 0.** V6 admitted **431** in U+1F000–1FBFF
  alone (`\p{Extended_Pictographic}` deliberately covers reserved codepoints).
  Every one renders as the same tofu box, so any two were a perfect homograph.

---

## 4 · The confusability map — measured, not curated

The old model had two hand-written tables. The V7 model **derives** families from
CLDR names, so it covers clusters nobody thought to list and stays correct as new
emoji arrive.

**133 families · 471 characters · 25.1% of the namespace.**

That is up from 27 / 99 / 5.27%, across two further audit rounds. Three additions
got it there: a **gender axis** (🧑‍⚕️ / 👨‍⚕️ / 👩‍⚕️ are the same drawing with the figure
swapped — 232 registrable names in 88 families, previously zero coverage), and a
small **curated table** for classes whose CLDR names share no attribute token and
so cannot be derived (squared buttons, zodiac signs, prohibition circles, pure
mirror pairs, timepieces, person/child/older-person bases); and a **block-grade
set** from a dedicated confusability measurement — decorative hearts, radial
starbursts, letter marks, medals, speaker volume, mailbox state, globes, chick
stages, the see-hear-speak monkeys, media buttons, ZWJ hair swatches and gender
signs.

The last group is the interesting one: each is a class where a *warning cannot
help*, because the only differentiator is below the ~14px glyph budget of a
wallet row. Blocking them would delete real namespace, so they are **detected**
instead — which is the whole reason the advisory layer exists.

The curated table lives in `antispoof.ts`, **never** in the frozen spec. Adding a
class costs nothing and breaks nothing — that is the whole reason for the split.

| Size | Family | Axis | Members |
|---|---|---|---|
| 15 | square | colour, size | ▪▫◻◼◽◾⬛⬜🟥🟦🟧🟨🟩🟪🟫 |
| 11 | arrow | direction | ↔↕↖↗↘↙➡⬅⬆⬇🔝 |
| 10 | heart | colour | ❤💙💚💛💜🖤🤍🤎🧡🩷 |
| 9 | circle | colour | ⚪⚫🔴🔵🟠🟡🟢🟣🟤 |
| 4 | backhand index pointing | direction | 👆👇👈👉 |
| 4 | arrow curving | direction | ↩↪⤴⤵ |
| 4 | diamond | colour, size | 🔶🔷🔸🔹 |
| 3 | book | colour | 📗📘📙 |
| 3 | button | direction | 🆙🔼🔽 |
| 2 | thumbs | direction | 👍👎 |
| 2 | question mark | colour | ❓❔ |
| 2 | exclamation mark | colour | ❕❗ |
| 2 | flag korea | direction | 🇰🇵🇰🇷 |
| 2 | apple | colour | 🍎🍏 |
| 2 | flag | colour | 🏳🏴 |
| 29 | squared button | glyph | 🅰🅱🅾🅿🆎🆑🆒🆓🆔🆕🆖🆗🆘🆚… — all a coloured box at 16px |
| 25 | family (ZWJ) | gender | 👨‍👦 👨‍👧 👨‍👩‍👧 … |
| 13 | zodiac sign | glyph | ♈♉♊♋♌♍♎♏♐♑♒♓⛎ — 1px strokes |
| 9 | prohibition circle | glyph | ⛔📵🔞🚫🚭🚯🚱🚳🚷 — the red annulus is most of the ink |
| … | 100+ more (hands, hair colour, clouds, magnifiers, triangles, mirror pairs, …) | | |

**Coverage gained: 71 of the 99 characters were in *neither* hand-written table.**
The derived approach nearly triples coverage over the 74-entry curated WARN list.

Three results worth calling out, all of which the hand list missed:

- **👍 / 👎** — the same drawing rotated 180°. A payment confirmation is exactly
  where that inversion costs money.
- **🇰🇵 / 🇰🇷** — North and South Korea. The algorithm found this flag pair on the
  *direction* axis with no flag-specific rule.
- **❓/❔ and ❕/❗** — red versus white. At 16px in a wallet row these are the same
  glyph.

---

## 5 · Attack surface per name — the number to show a buyer

**Definition.** How many *distinct registrable names* are reachable from this one
by changing only attributes a user cannot reliably read at wallet size.

| Name | Neighbours | Score | Band |
|---|---|---|---|
| 🟥🟦 | **224** | 78 | high |
| ⬆️⬇️ | **120** | 69 | elevated |
| ❤️💙 | **99** | 67 | elevated |
| 🔴🔵 | **80** | 64 | elevated |
| 📗📘 | 8 | 32 | low |
| 👍👎 | 3 | 20 | low |
| **🚀🌙** | **0** | 0 | **clean** |
| **🔥🐍💎** | **0** | 0 | **clean** |

This is the most communicative number in the whole system, and the headline is
not the large figures — it is the zeroes.

> **A name made of unrelated objects has no impersonation surface at all.**
> `🚀🌙` cannot be spoofed by substitution, because nothing in the namespace looks
> like a rocket or a moon. `🟥🟦` has 224 impostors, because coloured squares are
> a 15-member family and the whole point of the family is that only the colour
> differs.

That is a *product* insight, not just a security one: it should drive how names
are priced, promoted and marketed. Selling `🟥🟦` as a premium 2-emoji Legendary
without telling the buyer it has 224 look-alikes is selling them a liability.

Scoring is `log10(neighbours+1)/3 × 100`, banded clean / low / elevated / high.
Deliberately a **band, not a boolean**: the honest answer for most names is "some
risk", and a binary safe/unsafe flag trains users to ignore it.

---

## 6 · Detection — the cheapest protection, and the one that scales

Blocking confusable characters permanently destroys namespace **and still cannot
cover everything**. Detecting that a *new* name collides with an *existing*
valuable one costs nothing, damages nothing, and is reversible.

```ts
confusableSkeleton('🔴🔵')            // '⚪⚪'
confusableSkeleton('🟠🟣')            // '⚪⚪'  -> same skeleton
areSpoofable('🔴🔵', '🟠🟣')          // true
areSpoofable('🚀🌙', '🔴🔵')          // false

findImpersonations('🟠🟣', registry)
// [{ registered: '🔴🔵', skeleton: '⚪⚪', relationship: 'skeleton-collision' }]
```

Index every registered name by skeleton. A collision is a **report**, never a
rejection — the name stays valid, the risk becomes visible.

### The attribute skeleton alone is not enough

A third audit round measured the first implementation against real impersonation
attempts and it caught **0 of 6**. The skeleton catches *substitution* and
nothing else. Four further relationships were needed, each a distinct detector:

| Relationship | Attack | Example | Detected as |
|---|---|---|---|
| `skeleton-collision` | one attribute changed | 🔴🔵 → 🟠🟣 | **block** |
| `render-collision` | identical once the font falls back | ‼🚀 ≡ ❗❗🚀 · 👨👩👧🚀 ≡ 👨‍👩‍👧🚀 | **block** |
| `transposition` | same emoji, reordered | 🚀🌙 → 🌙🚀 | **block** |
| `prefix` / `suffix` | padding a valuable short name | 🚀🌙 → 🚀🌙✨ | **warn** |

Two of these are economic attacks as much as visual ones:

- **The ligature twin.** `‼` (U+203C) is *one* registrable emoji that draws as
  two exclamation marks. `‼🚀` is a 2-emoji **Legendary at 20 GRAM** that is
  pixel-identical to `❗❗🚀`, a 3-emoji Epic. Same for `⁉` / `❗❓`.
- **The ZWJ fallback twin.** An RGI ZWJ sequence is one priced unit, but a font
  lacking that ligature draws its components. `👨‍👩‍👧🚀` is a 2-emoji **Legendary
  at 20 GRAM**; `👨👩👧🚀` is a 4-emoji **Rare at 5 GRAM** — a **4× cheaper twin**,
  identical on any device without the family glyph. Every RGI ZWJ sequence has
  one.
- **Padding is the cheapest attack in the system**, because the tier ladder runs
  *backwards* against value: 2 emoji costs 20 GRAM, 7 emoji costs 1.5. Appending
  junk to a valuable short name is a **13× discount**, and a truncated wallet row
  shows the shared prefix. Rated `warn` not `block` — plenty of legitimate names
  share a leading emoji, and a gate that cries wolf gets trained away.

Result after the extension: **7 of 7 attack shapes detected, unrelated control
clean.** Pinned in `tests/V7AntiSpoof.spec.ts`.

---

## 7 · The send-time gate — the only check that protects funds

Warning at registration protects the *attacker's* experience. The user who loses
money is the one **sending**, and they never saw the registration flow.

```ts
sendTimeWarning(name, { registeredNames, firstSeenDaysAgo, verified })
```

| Condition | Level | What the user sees |
|---|---|---|
| Skeleton-collides with a registered name | **block** | "Visually almost identical to 🔴🔵, which is also registered." |
| Elevated/high risk **and** registered < 30 days ago | **warn** | "Registered recently and 99 similar names are possible. Confirm the address." |
| Elevated or high risk, established name | **notice** | "99 other registrable names could be mistaken for this one." |
| Clean, or verified | *silent* | nothing |

**Age is the strongest free signal.** The impostor is registered shortly before
the campaign that uses it; a name in a dense neighbourhood that appeared last
week is the classic setup. It costs nothing to compute and needs no curation.

`verified` short-circuits everything — an allow-list of confirmed names is the
correct escape hatch, and it is the wallet's to maintain, not the protocol's.

---

## 8 · Where this leaves the project

**Closed in V7**

- Homograph multiplicity `2^(k-1)` → **1** at every name length.
- Non-emoji characters in the namespace: eliminated.
- Unassigned/tofu codepoints: **431** → **0**.
- Namespace pinned by SHA-256 against silent ICU drift.
- `policyHash()` now actually commits to the rules that decide which names exist.
- Confusable coverage: 74 hand-listed → **99 derived, +71 newly covered**.
- A send-time gate exists at all, which it previously did not.

**Deliberately not closed, and why**

- The 27 derived families are **not** blocked. Blocking 99 characters would
  delete the entire coloured-shape and arrow namespace permanently to prevent an
  attack the user can be *told* about. Detection plus warning is the right trade.
- Four of eight normative rules remain signer-trusted. TVM cannot segment
  graphemes. Mitigated by the published policy hash and the pinned table, not
  eliminated.

**Not solved by anything here**

- **Cross-vendor rendering.** The same codepoint is drawn differently by Apple,
  Google, Twemoji, Samsung and Microsoft. Two emoji that are clearly distinct on
  one vendor can be near-identical on another, and no offline analysis catches
  that. A namespace validated against one font set is not validated against the
  others. The right next step is a rendering audit across the major vendor sets —
  `tools/confusability-render-audit.html` is the existing starting point.
- **Semantic impersonation.** `🚀🌙` and `🌙🚀` are unrelated by every metric here
  and carry the same brand impression. Transposition is a naming/trademark
  problem, not a Unicode one, and belongs in a dispute policy.

**Recommended before mainnet**

1. Wire `sendTimeWarning()` into the mini-app's send flow, not just registration.
2. Index the registry by `confusableSkeleton()` and alert on collisions with
   high-value names.
3. Publish `policyHash()` and pull `LockNormalizationPolicy()` **only after** the
   §5.1 rules are final — they are unfixable afterwards.
4. Run the cross-vendor render audit before the first premium drop.

---

## Metric reference

| Metric | Definition | V6 | V7 |
|---|---|---|---|
| Namespace size | registrable single codepoints | 1,400 + 431 unassigned + non-emoji | **1,400** (pinned) |
| Homograph multiplicity (k=7) | distinct strings rendering identically | 64 | **1** |
| VS-16 canonicalisation | strip vs carry | strip (appearance unpinned) | **carry (appearance pinned)** |
| Invisible chars STORED | render as nothing, can distinguish names | ZWJ + others | **0** (954,528 codepoints swept) |
| Non-emoji admitted **off chain** | letters/digits/punctuation via keycap | unbounded | **0** |
| Non-emoji admitted **ON CHAIN** | what a compromised signer could mint | unbounded | unbounded until **R9-2**, now **0** |
| Unassigned admitted | tofu-rendering codepoints | 431 | **0** |
| Confusable families | derived + curated visual clusters | 0 (hand list only) | **133** |
| Characters covered | in a known confusable class | 74 (curated) | **471** |
| Namespace share at risk | % of registrable set in a family | unmeasured | **25.1%** |
| TVM-enforced rules | survive a compromised signer | 4 / 8 | **7 / 9** (R9-2) |
| Namespace pinned | detects ICU drift | ❌ | **✅ SHA-256** |
| Policy hash covers rules | commits to what decides validity | ❌ tables only | **✅** |
| Send-time gate | warns the payer | ❌ none | **✅** |
| Attack shapes detected | substitution, transposition, render, padding | 0 / 7 | **7 / 7** |

Fingerprint at time of writing — `count: 1400`,
`sha256: 5553dfb662c2104764091a102e4cb3a509c9057a1f86a8f56e438596a7546f24`
(node v22 · ICU 78.2 · Unicode 17.0). A change to either is a release-blocking
event, not a dependency bump.


---

## 9 · Frozen-layer decisions

Both live in the **frozen** layer. Changing either after
`LockNormalizationPolicy()` or the first mainnet mint is impossible.
**9.1 has been decided and applied. 9.2 is still open.**

### 9.1 · VS-16 — **DECIDED AND APPLIED (V7-25)**

Rule 2 previously **stripped** VS-16. That gave multiplicity 1 — the property
that matters — but it left **206 of the ~1,360 registrable emoji** stored without
a presentation selector, and UTS-51 permits a renderer to draw a bare
text-presentation base in its **monochrome text form**. The stored name did not
pin its own appearance; it handed that to whatever font the viewer happened to
have. For a namespace whose security model is *"the name you see is the name you
pay"*, that was the wrong side of the trade.

**The canonical form is now the VS-16-BEARING one.** Strip every selector from
the input, then re-insert exactly where emoji presentation must be requested.

| | strip (V6/V7 initial) | **carry (adopted)** |
|---|---|---|
| Homograph multiplicity | 1 | **1** |
| Every spelling collapses to one name | ✅ | ✅ |
| Appearance pinned by the name itself | ❌ | **✅** |
| Byte cost | — | +3 bytes per affected emoji |
| Worst realistic name vs the 111-byte cap | 100 B | **100 B** (unchanged — the binding case is ZWJ-heavy, which gains nothing) |

Verified: `❤🚀` and `❤️🚀` hash identically; the canonical form of `❤🚀`, `✔🚀`,
`🏳‍🌈🚀` and `1⃣🚀` all carry the selector; `🚀🌙`, `👨‍👩‍👧🚀` and `🇮🇹🚀` correctly do
**not** gain one; canonicalisation is idempotent; every blocked confusable is
still blocked and every survivor still registrable.

One subtlety this required: `BLOCKED_GROUPS` is written in bare form, so the
confusable lookup had to be made selector-insensitive. Without that, `♥`, `☹` and
every other text-presentation variant would have silently stopped being blocked —
a security regression hidden inside a rendering fix. Pinned by a test.

`policyHash()` moved from `7d84bbc2…` to `be580887…`, which is exactly what an
on-chain commitment is for.

**This rewrote every name hash. It was free to do today and impossible after the
first mainnet mint.**

### 9.2 · The moon partition — **DECIDED AND APPLIED (V7-27)**

`BLOCKED_GROUPS` kept 🌒 and 🌘 and blocked 🌓 🌔 🌖 🌗. The moon family is three
**mirror pairs** by lit area — crescents 🌒/🌘, halves 🌓/🌗, gibbous 🌔/🌖 — so the
old partition kept *both* members of the crescent pair, the most confusable
relationship in the set, and removed four phases that are distinguishable from
one another.

Repartitioned onto the mirror pairs: keep one moon per lit-area level
(🌑 🌒 🌓 🌔 🌕), block the mirrored waning half (🌖 🌗 🌘, one contiguous range).

| | before | after |
|---|---|---|
| Mirror pair among survivors | 🌒/🌘 — **yes** | **none** |
| Emoji blocked | 4 | **3** |
| Recovered into the namespace | — | **🌓 🌔** |
| TVM byte ranges | 2 | **1** |

Consistent with the project's rule that only genuinely indistinguishable forms
are blocked outright: every blocked moon is now the exact reflection of a
surviving one, while colour and direction differences elsewhere stay registrable
and get detection instead.

---

## 10 · What is still not covered, honestly

- **Cross-vendor rendering** remains the largest unmodelled surface. `renderSkeleton()`
  now approximates the *fallback* case (ZWJ decomposition, tag stripping,
  ligature expansion), which is the most common divergence — but it cannot model
  that Apple's 🧐 and Google's 🧐 are different drawings. Only a render audit
  across the major vendor sets can. **Do this before the first premium drop.**
- **401 registrable emoji from recent Unicode blocks** render as an identical
  `.notdef` box on devices with stale fonts — the same tofu-homograph problem
  that unassigned codepoints created, reintroduced by *assigned but unsupported*
  ones. Mitigation is a minimum-Unicode-version policy for the namespace, which
  is a frozen-layer decision.
- **The TEP-64 content cell is never compared to the registered name.** The
  attestation binds `contentHash`, so the signer controls it — but nothing checks
  the artwork matches the name. A compromised signer could mint a name whose
  marketplace display shows different emoji entirely.
- **Semantic impersonation** (brand-adjacent naming) is a dispute-policy problem.
