# Irreversibility Audit

Verified against the contracts, not asserted from memory.

## The DNS probe test — FULLY REVERSIBLE

Nothing in the test you are about to run is one-way.

| Action | Reversible? | How |
|---|---|---|
| Deploy the probe | n/a | It holds no value and no information. Abandon it; it costs nothing to leave. |
| Set `dns_next_resolver` on `emojiverse.ton` | **yes** | A DNS record on a domain you own. Overwrite it with the production resolver at launch, or clear it. |
| `SetTarget` on the probe | **yes** | Admin-settable, unlimited times. |
| The 0.05 GRAM spent | no, but trivial | Gas. |

**You are not committing to anything.** The delegation is a mutable record on an
asset you control.

## One thing to verify AFTER delegating, not before

A `.ton` domain NFT can hold both a `wallet` record (what `emojiverse.ton`
itself resolves to) and `dns_next_resolver` (what `*.emojiverse.ton` delegates
to). In the standard implementation these are independent — a query for the bare
domain returns its own records; only deeper labels delegate.

**Confirm it behaved that way on your domain:** after the delegation lands,
check that `emojiverse.ton` itself still resolves as before. Not because it is
expected to break, but because "expected" is not "verified", and if it does
change you want to know immediately while the fix is one record write.

## The genuinely irreversible things — none of which are in play today

Verified: **no code path anywhere clears a lock** (grep returns 0 matches).

### Locks — one-way by construction
| Op | Freezes | Notes |
|---|---|---|
| `LockNormalizationPolicy()` | the §5.1 policy hash, forever | No unlock op exists. Do it **after** the tables are final and **before** public registration. |
| `LockMaxEmojiCount()` | namespace length at its current value | Binds admin too. Locking at 5 forecloses a 6–8 emoji long tail permanently. |

### Fixed at deploy — no setter compiles
- **Renewal prices** (10 / 3 / 1.5 / 1 GRAM). Deliberate: a holder's carrying
  cost can never be raised. Decide before deploy or live with it.
- **All economic bounds** — price floors/ceilings, referral caps (20% / 33%),
  partner cap (30%), commit min-delay floor, admin-timelock range.
- **Contract code.** There is no upgrade mechanism. A logic change means a new
  deployment and a migration.

### Fixed by first use
- **The vanity collection address.** Item addresses derive from it, so once the
  first name is minted the collection address is frozen in practice. Mine →
  deploy collection → then mint. Never reorder.
- **Admin transfer.** `AcceptAdminTransfer` moves control. Recoverable only if
  the new admin cooperates — which is exactly the point in a sale.

## Ordering that matters at launch
1. Freeze the normalization tables → `SetNormalizationPolicy(hash)`
2. Mine the vanity address (contracts must be final)
3. Deploy collection at the mined address
4. `LockNormalizationPolicy()` — before public registration opens
5. Open registration
6. `LockMaxEmojiCount()` whenever you want the scarcity commitment
7. Transfer admin to the multisig

Steps 1–4 are order-dependent and irreversible once done. Everything before
today's probe test is not.
