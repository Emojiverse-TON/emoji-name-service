# Status — read before auditing or deploying

## Verified
- 189 sandbox tests
- 46/47 wide-view on-chain audit (the one ✗ was a rent-sensitive assertion, since fixed)
- 28/28 revenue + escrow audit, nanoton-exact
- **Mainnet, three wallet surfaces:** 🧪🧪.emojiverse.ton resolves and delivers funds on
  **Telegram Wallet (@wallet)**, the **Tonkeeper web app** and the **Tonkeeper phone app** —
  confirmed in use, founder-verified, not source-inferred.
  - **`.emojiverse.ton` only.** `.emoji` still 404s everywhere and still needs the tonapi
    `ZoneAliases` patch; whether @wallet would take the `.emoji` form is untested and unknown.
  - Tonkeeper's client-side `< 8` UTF-16 length gate is **unaffected** — the verified name is 19
    units, so it could not have tripped it. `☀.emoji` at 7 units would still be rejected.
  - **This resolves through the LEGACY resolver, not the NFT collection.** `emojiverse.ton`'s
    `dns_next_resolver` still points at the pre-R12 `emoji_resolver_v2` at `0:ff4142e8…04f5`,
    which serves 🧪🧪 from its own `names` dict. That contract is not a collection
    (`interfaces: []`, `get_collection_data` → exit 11, `/v2/nfts/collections/…` → 404), so the
    NFT layer does not exist yet. Re-pointing at the collection is therefore a **migration of a
    working production surface** — 🧪🧪 must be minted under the new collection first or it stops
    resolving in all three wallets. Checklist and rollback:
    `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` § P1.

## Bugs found by testing this session (all fixed, all with regressions)
1. **Auction settle forced every lot to tier 1** — a 2-emoji drop lot would have
   been billed the single renewal rate permanently.
2. **Referrers underpaid by the forward fee on every sale** — `PAY_FEES_SEPARATELY`
   was applied to auction refunds but not referral payouts. Only surfaced because
   the audit asserts on message values, not balance deltas.
3. **`aux` serialized as an inline dict instead of a ref** — every registrar op
   failed with exit 9. Caught before shipping.
4. **dns_probe returned a bare record for category 0** — real clients need a
   dict. Found against tonapi, not in sandbox, because the test asserted the same
   wrong thing the contract did.

## MUST do before mainnet
1. **Freeze §5.1 and `LockNormalizationPolicy()`** — the confusable tables moved
   repeatedly; the policy hash is only final once they stop. Everything
   downstream (reserved set, drop batches) derives from it.
2. **Admin → multisig.** `AdminMint`, `StartAuction`, `SetPartner`,
   `MakePermanent` and `SetFirstYearPrice` all mint inventory or move value.
3. **F-5** — bind the registrar address into the attestation (telemint's
   `subwallet_id` pattern). Until then: **a distinct signer key per deployment.**
4. **Paid third-party audit.**

## Disclose to the auditor rather than let them find
- **The signer is a trusted single key.** Emoji segmentation cannot run in TVM,
  so pricing tiers and normalization rest on it. Rotatable and expiry-bound, but
  it is the deepest trust assumption in the system. A design decision, not an
  oversight — better framed by you than discovered.
- **Reverse contract × wipe-on-transfer** has never been audited together.
- **Async sync window:** ownership propagates over several messages; the
  permissionless `ResyncOwner` heals a stuck transfer.

## Judgement calls, not defects
- At GRAM's ATH the 5–7 tier is ~2× ENS's volume tier, and renewals cannot be
  lowered.
- Permanent at 1,000 vs a 50/yr renewal is 20 years — closer to fair value than
  premium, so expect high uptake. Exclusivity comes from eligibility, not price.
- Tiers 2 and 3 sit 14% apart for a 1,270× supply difference. Tier 3 can move
  down to 3.75 without touching tier 2 if uptake concentrates oddly.
- `LockPrices()` exists but **should not be pulled at launch** — it forfeits your
  only response to GRAM volatility across a 16× historical range.

## Deploy order (order-dependent, irreversible)
1. Freeze normalization tables → `SetNormalizationPolicy(hash)`
2. Mine the vanity address (contracts must be final first)
3. Deploy collection at the mined address, then registrar and resolver, then wire
   - **The `emojiverse.ton` re-point is a migration, not a wiring step.** It is live in three
     wallets against the legacy resolver right now. Mint 🧪🧪 under the new collection first,
     verify the collection's `dnsresolve` at its own address before touching the root, and keep
     the old `dns_next_resolver` value as a rollback token.
4. `LockNormalizationPolicy()` — before public registration opens
5. Set first-year prices
6. Transfer admin to the multisig
7. Open registration; singles stay locked for drops
