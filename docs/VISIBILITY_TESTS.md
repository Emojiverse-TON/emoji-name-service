# Visibility Testing — Private Wallet & Explorer

The sandbox proves *logic*. It cannot prove that a name is **legible and correct
on a screen a user is about to send money from**. That is the gap this closes,
and it is the one class of testing that only your private OpenMask fork and
MyLocalTon explorer can do.

Prerequisite: the on-chain audit (`full-onchain-audit.ts`) has run, so you have a
registrar, collection and resolver deployed with real names on them. Their
addresses are written to `scripts/localnet-state.json` as `auditRegistrar`,
`auditCollection`, `auditResolver`.

---

## V1 — Confusability, on your own fonts  ⭐ do this one first

Open `confusability-render-audit.html` in a browser.

This is the only test that checks a **product decision** rather than code. We
block 35 emoji as imperceptibly similar and leave hundreds sellable with a
warning. That split assumes people can tell 😀 from 😃 at 16px but cannot tell
🕐 from 🕔. Nobody has verified it.

Judge each row at 12px and 16px only. Expected outcome:
- every BLOCKED row → **Identical** (justifies removing them)
- every WARN row → **Distinguishable** (justifies keeping them sellable)

**Any row that disagrees is a policy bug**, and that group's tier should move
*before* `LockNormalizationPolicy` freezes the tables forever.

Note the result is font-dependent — Segoe UI Emoji (Windows), Apple Color Emoji
and Noto differ. If you and Xaloc disagree, that itself is a finding: it means
the safety of the WARN tier varies by platform, and the front-end badge has to
carry more weight than we assumed.

---

## V2 — Emoji name resolution in the wallet (regression)

You proved this once on the old resolver. The resolver, registrar and collection
have all changed since, so re-prove it.

1. In your OpenMask fork: Settings → Network → set the DNS root address to your
   MockRoot.
2. Type a registered name into the send field: `🌈✨.emoji.ton`.
3. Send 1 GRAM.

**Pass:** the field accepts the emoji, resolves, and the funds arrive at the
address bound in the resolver.
**Watch for:** the field silently stripping or normalising the emoji. That would
be a client-side finding worth documenting — it affects which wallets can be
claimed as compatible.

---

## V3 — Skin-tone name must NOT resolve (negative test)

Type `👍🏽.emoji.ton` into the send field.

**Pass:** resolves to nothing / "name not found". The name genuinely does not
exist — the signer refuses to attest it and the contract rejects the bytes.

This is the visible half of the policy. Confirm the failure is *graceful* (a
clear "not found") rather than a crash or a confusing error, because real users
will type toned emoji by habit.

---

## V4 — The vanity collection address

Open `auditCollection` in the explorer (`:8080`).

**Check:** the address renders with your chosen suffix, and the collection loads
as a collection (not an unrecognised contract). Copy it and paste it somewhere
else to confirm the suffix survives a round-trip — some UIs abbreviate the middle
of an address, which is exactly why a memorable tail is worth having.

---

## V5 — NFT item rendering

Open `nftItemExample` / the item address printed by the audit script.

**Check:**
- the item is recognised as an NFT item of the collection
- `get_nft_content` resolves to your metadata
- the emoji renders in the item name rather than showing as tofu (□) or escapes

Then import the **buyer's** key into OpenMask and look at the collectibles tab.
An emoji name appearing as a real collectible in a real wallet is the single most
demonstrable artifact this project has — worth a screenshot.

---

## V6 — Auction state in a real client

While a lot is live (phase 5 of the audit leaves one open), check that bids and
refunds appear sensibly in transaction history.

**Specifically:** the outbid refund carries opcode `0x557cea20`. Confirm it shows
as an ordinary incoming transfer and not something alarming. If your front end
can decode it, label it "outbid refund" — an unexplained large incoming payment
looks like a scam to a cautious user.

---

## V7 — Look-alike side-by-side, in context

Register two visually similar names that are both legal (e.g. `⭐🌙` and `🌟🌙`),
bind them to different addresses, then view them one after another in the wallet.

This is the attack, staged. Ask honestly: **would you notice?** If not, the
send-confirmation badge is not optional — it is the entire mitigation, and it
needs to be visually loud rather than a grey footnote.

---

## What to record

For each: pass/fail, a screenshot, and the client + OS + font. The font matters —
these results do not transfer between platforms.

Findings that change the plan:
- a BLOCKED pair you *can* distinguish → consider moving it to WARN (recovers namespace)
- a WARN pair you *cannot* distinguish → consider moving it to BLOCKED, **before the lock**
- a wallet that strips emoji from the send field → affects compatibility claims
- an emoji that renders as tofu → affects which Unicode version you pin

---

## Other gaps worth testing later (not visibility)

- **Gas benchmark.** Nobody has measured what a registration actually costs in
  gas. It validates the ops-budget constants and gives the front end a real
  number to quote. Straightforward: read `totalFees` from the transaction.
- **Grace-period expiry on-chain.** Sandbox covers it; a Time Machine jump past
  `expiresAt + 90d` would prove it live.
- **Multi-resolver fan-out live.** `AddResolver` with two resolvers deployed,
  then confirm a registration syncs to both.
- **Storage growth.** Register a few hundred names and watch gas per registration
  as the names dict deepens. Relevant to whether the ops budget holds at scale.
