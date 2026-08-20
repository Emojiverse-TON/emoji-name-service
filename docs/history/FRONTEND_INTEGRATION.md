# Backend Touchpoints — Front-End Integration Reference
*For Xaloc. Every on-chain surface the front end needs, with the exact call,
what it returns, and the failure cases to handle.*

Contract: `emoji_registrar_v4.tolk` · code hash `20BAC934B55CAB1E`
Wrappers: `wrappers/EmojiRegistrarV4.ts`, `wrappers/normalization.ts`

---

## 1. Before anything: normalize client-side

**Never send raw user input on-chain.** Run it through the normalizer first —
it is the same code the signer uses, so the front end and the signer always
agree on what a name is.

```ts
import { normalizeEmojiName, canonicalNameHash, spoofRisk,
         lookalikeWarnings, stripSkinTones } from './normalization';

const r = normalizeEmojiName(userInput);
if (!r.ok) {
  // r.reason: 'skin_tone' | 'text_presentation' | 'invisible_char'
  //         | 'not_emoji' | 'empty'
}
// r.canonical   -> the name as it will exist on-chain
// r.emojiCount  -> drives the price tier
```

**UX for each rejection reason:**
| reason | what to show |
|---|---|
| `skin_tone` | Not an error. Call `stripSkinTones(input)` and offer the base form: *"Skin-tone variants aren't available — did you mean 👍?"* |
| `invisible_char` | *"This name contains hidden characters and can't be registered."* |
| `not_emoji` | *"Emoji only — no letters, numbers, spaces or punctuation."* |
| `text_presentation` | Same as `not_emoji` in user-facing terms |
| `empty` | Disable the button |

---

## 2. Availability + price (read-only, no wallet needed)

```ts
const h = canonicalNameHash(name);

isRegistered(h)                  // bool
isAvailable(h)                   // bool — false while active or in grace
inGracePeriod(h)                 // bool — owner may renew, nobody else may take
expiryOf(h)                      // unix seconds (0xFFFFFFFF = permanent)
emojiCountOf(h)                  // tier
ownerOf(h)                       // address (throws if not registered)

priceRegister(emojiCount, years) // nanoton, first year + (years-1) * renewal
priceRenew(emojiCount, years)    // nanoton
firstYearPrices()                // (p2, p3, p4, p5) — live, admin can change
maxEmojiCount()                  // current namespace cap (launch 5)
maxEmojiCountLocked()            // bool — cap frozen forever
```

**Singles (`emojiCount === 1`) are never publicly registrable.** The UI should
show them as 🔒 locked with "released in drops" rather than offering a buy
button — the whole singles grid being visible-but-locked is the launch teaser.

**Always quote from `priceRegister`, never from a hardcoded table.** First-year
prices are admin-adjustable within bounds and will change.

---

## 3. Registration is TWO steps (commit → wait → reveal)

This is the front-running defence. There is no one-step path.

```ts
// STEP 1 — commit
const salt = randomBytes(32);                    // KEEP THIS LOCALLY
const cmt  = commitmentHash(h, salt, userAddress);
send(commitBody(cmt), { value: toNano('0.1') });

// STEP 2 — wait, then reveal
const [minDelay, maxAge] = await commitTiming(); // default 60s / 24h
// poll commitmentAt(cmt) -> timestamp; reveal is valid from ts+minDelay to ts+maxAge

send(revealBody({
  nameHash: h, salt, emojiCount: r.emojiCount, numYears,
  sigValidUntil,                 // from the signer
  newOwner: userAddress,
  referrer: referrerAddress ?? null,
  name: r.canonical,             // raw bytes, proven on-chain against nameHash
  content: contentCell,
  signature,                     // from the signer
}), { value: cost + opsBudget });
```

**Critical UX points:**
- **Persist the salt** (localStorage + ideally a downloadable backup). Lose it
  and the commitment is unusable — the user must wait out `maxAge` and redo it.
- **Show a countdown** for `minDelay`. A reveal sent early fails with 414.
- **Warn before `maxAge` expires.** After that the commitment is dead (415).
- The commitment is bound to the sender's address, so the same user must reveal.

**Payment must cover `cost + opsBudget`.** The ops budget funds the NFT mint and
resolver syncs the registrar forwards; sending exactly `cost` fails with 406.
Quote generously (cost + ~0.3 GRAM) and rely on the automatic refund of excess.

---

## 4. Signer service contract (off-chain, you call it)

The front end cannot produce attestations. Your signer endpoint must:
1. Run `normalizeEmojiName` and refuse anything it rejects.
2. Refuse if any member of a **blocked confusable group** is already registered
   (see `CONFUSABLE_POLICY.md` — clocks, crescents, exact duplicates).
3. Return `{ signature, sigValidUntil, emojiCount, canonical }`.

Issue **short-lived** attestations (5 minutes). They are replay-protected by
`sigValidUntil`, and a stale one fails with 425.

---

## 5. Renewal (permissionless — anyone can pay)

```ts
send(renewV2Body({ nameHash: h, numYears }), { value: cost + ~0.1 GRAM });
```
Extends from **current expiry**, not from now. Works during the 90-day grace.
Renewal prices are immutable constants — safe to cache.

---

## 6. Records: making a name resolve

Registration alone does **not** make a name resolve. The owner must set a
wallet record on the resolver.

```ts
setRecordBody({ labelHash: h, category: CATEGORY.wallet,
                record: walletRecordCell(targetAddress) });
```
Prompt for this immediately after purchase — otherwise the user owns a name
that resolves to nothing and will think it's broken.

**Categories** (`normalization.ts` → `CATEGORY`): `wallet` (live),
`dns_next_resolver`, `site`, `storage`, and reserved `telegram`, `profile`,
`avatar` for future integrations.

**Records are wiped on NFT transfer** — by design, so a sold name never resolves
to the seller. After buying on a marketplace, prompt the new owner to set theirs.

---

## 7. Auctions (singles drops)

```ts
hasAuction(h)          // bool
auctionOf(h)           // (highBidder, highBid, startBid, endsAt, numYears)
minNextBid(h)          // nanoton — start bid if unbid, else high +5%
auctionEndsAt(h)       // 0 = listed but NOT started (clock starts at first bid)

send(placeBidBody(h),   { value: bidAmount });   // must be >= minNextBid
send(settleAuctionBody(h), { value: toNano('0.1') }); // permissionless once ended
```

**Timing model the UI must reflect:**
- A lot has **no clock until the first bid**. `endsAt === 0` means "open, no
  countdown yet" — show "awaiting first bid", not a timer.
- Base window is **36 hours from the first bid**.
- **Every bid guarantees ≥1 hour remaining.** A bid in the final hour pushes the
  close out. So the countdown can *increase* — the UI must handle that and
  should explain it ("bidding extends the auction").
- Because each lot closes on its own quiet hour, **a multi-lot drop does not end
  at one predictable moment.** Show per-lot countdowns, not a single drop timer.
- Outbid bidders are refunded automatically and receive an
  **outbid-notification opcode** (`0x557cea20`) — label it in tx history rather
  than showing an unexplained incoming payment.

---

## 8. Referrals

```ts
referralBps()            // public rate (default 500 = 5%)
referrerRate(address)    // that address's effective rate (KOL override or public)
```
Pass `referrer` in `revealBody`. Paid automatically from the fee at
registration. **Self-referral is ignored** (referrer must differ from newOwner),
so don't offer users their own link.

---

## 9. Traction (public, useful for the site)

```ts
traction()      // (totalRevenue, totalNames, totalRegistrations, totalRenewals)
contractInfo()  // (version, names, registrations, renewals, referralBps,
                //  adminTimelock, maxEmojiCount, maxCountLocked)
version()       // 4
```
`totalRevenue` is **net** of referral payouts. Note that `AdminMint` increments
`totalNames` but **not** `totalRegistrations` — promo mints aren't sales.

---

## 10. Spoof-risk badge — REQUIRED in three places

Look-alike emoji (😀/😃, near-identical flags) are registrable by design.
The interface is the mitigation.

```ts
spoofRisk(name)          // 'none' | 'medium' | 'high'
lookalikeWarnings(name)  // [{ index, emoji, lookalikes[], severity }]
```
`index` is the position within the name, so highlight the specific emoji.

Show it at:
1. **Registration** — before purchase.
2. **Name / profile page** — so the holder knows.
3. **Send confirmation** — *the one that matters.* Anyone about to send funds to
   an emoji name must see the warning and the look-alike list. This is where
   spoofing pays off and where it's cheapest to stop.

High severity (flags) deserves stronger treatment than medium: colour, explicit
"verify the recipient" copy, and show the actual look-alike glyphs side by side.

---

## 11. Exit codes to handle

| Code | Meaning | UI |
|---|---|---|
| 402 | bad signature / content mismatch | "Verification failed, try again" |
| 404 | bad year count | validate 1–5 client-side |
| 405 | name taken | refresh availability |
| 406 | underpaid | re-quote and retry |
| 407 | name not found | |
| 408 | expired (renew) | |
| 413 | no matching commitment | salt lost or wrong wallet |
| 414 | reveal too early | show the countdown |
| 415 | commitment expired | restart from commit |
| 425 | attestation expired | re-request from the signer |
| 427 | single emoji — locked | show 🔒, "released in drops" |
| 430 | auction ended | |
| 432 | bid too low | show `minNextBid` |
| 435 | too many emoji | show `maxEmojiCount()` |
| 439 | name bytes don't match hash | client bug — normalize properly |

---

## 12. Things that will bite you
- **Async settlement.** Registration fans out to the NFT collection and every
  resolver over several messages. Poll `isRegistered` / `ownerOf` rather than
  assuming success at send time; allow ~10–15s.
- **Don't cache first-year prices.** They're admin-adjustable.
- **Don't hardcode "cheaper than ENS"** — that's true at ~$2/GRAM, not at $5.
- **Never claim emoji work as Telegram @usernames or t.me links.** They don't,
  and it's the one claim that would cost real credibility.
