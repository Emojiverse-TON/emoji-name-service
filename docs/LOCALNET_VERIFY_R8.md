# What only your local TON + real wallet can settle

**July 31, 2026 · for the eight round-8 findings carried forward**

Six of the eight are decided by reading the contract or by more sandbox work, and I
have done that below. **Two are not.** They turn on what a *real wallet* actually
puts on the wire, which `@ton/sandbox` cannot tell you because the test harness
chooses the message flags itself. Those two are what your MyLocalTon instance and
your local wallet are for.

Do these two first. They are cheap, and one of them is potentially a
funds-loss-on-launch-day issue.

---

## TEST 1 — does your wallet send BOUNCEABLE? (the important one)

### Why it matters

Every guard in `Reveal` is an `assert … throw` — `ERR_COMMIT_TOO_NEW`,
`ERR_COMMIT_EXPIRED`, `ERR_SIG_EXPIRED`, `ERR_CONFUSABLE_VARIANT`, and the rest.
On TON that produces two completely different outcomes depending on one bit the
*sender* sets:

| inbound message | compute phase throws | what happens to the money |
|---|---|---|
| **bounceable** | yes | value bounces back to the buyer minus fees. **Safe.** |
| **non-bounceable** | yes | no bounce is generated. **The registrar keeps it.** |

`onBouncedMessage` in the registrar is a deliberate no-op, so there is no
compensating refund path either way.

The amount at risk is a whole registration (20–110 GRAM) or a whole bid (≥300
GRAM), on **the single most likely failure in the system** — an impatient user
hitting the commit min-delay on their first attempt.

### The protocol

1. Deploy the current build to your local net. Wire it per
   `docs/LAUNCH_READINESS.md` step 1 — **including `SetResolver` on the
   collection**, which was missing from that list until today.
2. From your local wallet, send a `Commit` for some name. Note the balance.
3. **Immediately** — before `commitMinDelay` elapses — send the `Reveal` with a
   full registration payment attached. This is guaranteed to throw
   `ERR_COMMIT_TOO_NEW`.
4. Look at the wallet balance and the explorer.

**Reading the result:**

- Money comes back (minus a small fee) → your wallet sends bounceable. The finding
  is inert for that wallet, and the remaining question is whether *every* wallet
  does. Note which wallet and which version you tested.
- Money does not come back → **confirmed, and it is a launch blocker.** The fix is
  ours, not the wallet's: catch the failure and refund explicitly rather than
  relying on the sender's flag.

5. Repeat from a **second** wallet if you have one — this is exactly the kind of
   thing that differs between clients, and one safe wallet does not clear the
   design.

### What I already know without your net

TON Connect's `sendTransaction` takes a TEP-2 user-friendly address, and the
**bounceable flag is encoded in that address string** (`EQ…` = bounceable,
`UQ…` = non-bounceable). So the answer depends on which form of the registrar
address your front end hands the wallet. **Publish the `EQ…` form everywhere** —
in the mini-app, the docs, the integration descriptor — and this hazard mostly
goes away by construction. That is a one-line front-end rule and it should be
adopted regardless of what the test shows.

---

## TEST 2 — what does a stale client's bad opcode cost?

### Why it matters

`emoji_registrar_v4.tolk`, the last branch of the message match:

```tolk
else => {
    return;   // unknown opcode -> treat as top-up
}
```

**Exit code 0, value kept, no trace distinguishing it from a deliberate top-up.**
That is intentional — it lets anyone fund the contract's rent — but it also means a
front end running an outdated op code sends 110 GRAM and the buyer gets nothing,
silently, with a green transaction in their history.

### The protocol

1. Send the registrar a message from your wallet with a deliberately wrong 32-bit
   op (`0xDEADBEEF`) and 1 GRAM attached.
2. Confirm on the explorer: exit code 0, no outbound message, registrar balance up
   by ~1 GRAM.
3. Confirm nothing else moved — `totalNames`, traction counters, your name.

That reproduces it in about a minute. The question it settles is a product one, not
a technical one: **is a silent accept the behaviour you want on your busiest
contract?** The alternative is to throw on unknown opcodes and keep a dedicated
`TopUp` op for funding, which costs one op code and makes every client mistake
loud instead of expensive.

---

## The other six — already decided, no local net needed

| # | finding | status after review |
|---|---|---|
| 3 | `AdminImport` resets `syncNonce` to 1 | **Confirmed by reading.** `issueName` sets `nonce = 1` whenever the registrar has no prior record, so importing a name whose ITEM already exists at a higher nonce hits the item's F-12 stale-sync guard and the mint is refused — leaving registry and item permanently divorced. Migration-path only; needs a design pass, not a patch. Do not run an import against a namespace with pre-existing items until this is fixed. |
| 4 | `opsReserve()` has no `totalNames` term | **Confirmed by reading.** `MIN_STORAGE + resolvers × SYNC_VALUE × SYNC_RESERVE_TRANSFERS` — constant in the number of names, while the `names` dict and therefore the rent grow linearly. `scripts/rent-model.ts` and the P2 localnet measurement are the right tools; this is a parameter to derive, not a bug to patch. |
| 5 | self-referral with a second wallet | **Confirmed and probably not fixable on chain.** R7-13 blocked `referrer == buyer` and `referrer == payer`; a second wallet defeats that, and no on-chain check can distinguish a sybil from a real referral. Treat the public referral rate as a **standing discount** rather than a marketing cost, and price accordingly. That is an economics decision, and it should be written into the pricing doc rather than chased in code. |
| 6 | `totalEscrowed()` is an unbounded loop | Confirmed. V7-16 bounded the other two admin-controlled loops and missed this one. Same treatment; do it in the next contract round. |
| 7 | `SettleAuction` has no `refundExcess` | Confirmed by reading — it is the only priced handler without one. One line. Batch it with #6. |
| 8 | winner's term runs from settle, not close | Confirmed and **not a defect.** Settlement is permissionless and the buyer has already paid; the cost is inventory turnover, not theft. A product decision about whether to backdate. |

---

## One more thing worth doing on your local net

You already have the harness for it, and it answers a question nothing in this
repo can: **does a real wallet accept an emoji name in its send field at all?**

`scripts/emoji-root-live.ts --resolve` walks a name against a live node using the
same generic client we hand integrators. Run it against your local net after
deploying, then type the same name into your local wallet's send field and compare.
Any difference between "the chain resolves it" and "the wallet lets me type it" is
the integration gap, and it is the one thing standing between the contracts being
finished and the product working.

That risk applies equally to `.emojiverse.ton` and `.emoji`, and it is the last
untested assumption in the whole project.
