# Integration & Scaling Flexibility — Architecture Review
**Emoji Name Service · July 22, 2026**

A review of how the contracts accommodate future integrations and partnerships
(Telegram surfaces, TON wallets, TON Foundation roots, marketplaces, indexers)
**without redeployment or migration of existing names**. Written as a design
record so future work doesn't accidentally break these properties.

---

## The three-rung integration ladder (from `backend-standard-and-input-ux.md`)

| Rung | What users type | Requires | Contract change needed? |
|---|---|---|---|
| 1 — launch | `🚀🌙.emojiverse.ton` | buying the domain (permissionless) | none |
| 2 — governance | `🚀🌙.emoji` | TON config #4 **and** wallets dropping their non-`.ton` input filter | **none** |

**`.gram` is dropped** (July 2026) — crowded, operated by others, and it added a
dependency without adding reach. Full reasoning in `ROOT_STRATEGY.md`.

**Why no contract change is needed at any rung:** the resolver keys resolution on
the bare label hash and never references its parent. The same deployed contract
serves a `.ton` subdomain, a recognised alternate root, or the canonical root.
This is a load-bearing invariant — see "Invariants" below.

---

## What is already flexible (verified in code, this review)

### 1. Record categories are open-ended — the key integration surface
The resolver stores `map<uint256 category → record cell>` with **no whitelist**.
Any future integration is a new category, not a new contract.

This is the Fragment analogue. Fragment binds a username to a Telegram account;
our equivalent is a `telegram` category record on the name. If a Telegram or
wallet partnership ever materialises, the on-chain side already exists.

Conventions now committed to (see `wrappers/EmojiResolverV2.ts` → `CATEGORY`):
- `wallet` — send-to-name resolution **[live, proven on-chain]**
- `dns_next_resolver`, `site`, `storage` — standard TON DNS interop
- `telegram`, `profile`, `avatar` — **reserved** for future integrations

### 2. Multi-resolver set — partnership scaling without holder action
The registrar holds a *set* of resolvers (`AddResolver` / `RemoveResolver`), and
every registration/re-registration/transfer syncs ownership to **all** of them.
So acquiring a second root is: deploy a resolver under it → `AddResolver` → done.
Existing names keep working in both places. No re-registration, no holder action.

### 3. Collection metadata is repointable
`SetContent` updates `collectionContent` and `commonContent`. Because item
metadata is the TEP-64 off-chain concat `commonContent + individualContent`,
changing `commonContent` **repoints every minted item's metadata at once** — new
CDN, richer schema, animated assets, marketplace verification fields — without
touching a single item contract.

### 4. Standards compliance = free integration
TEP-62 (NFT), TEP-64 (metadata), TEP-66 (royalty), TEP-81 (DNS). Wallets,
marketplaces, and indexers integrate off the standards without bespoke work.

### 5. Ownership conveys cleanly to a partner or acquirer
The registrar implements a two-step admin transfer, so control of the system
moves atomically to a partner's or buyer's multisig.

### 5b. Secondary market is external by design
The project does **not** operate a marketplace. Secondary trading happens on
third-party venues (Getgems et al.), and the collection exposes TEP-66
`royalty_params` / `report_royalty_params` so compliant venues pay the royalty to
the collection's royalty destination (admin-settable via `SetRoyalty`, bounded by
the `numerator <= denominator` invariant). This keeps the project a naming
protocol rather than a trading intermediary — a deliberate legal posture — at the
cost of royalties being honoured voluntarily by each venue rather than enforced
on-chain.

### 6. Self-describing contracts (added this review)
`version()` on registrar (3), collection (2), resolver v2 (2), plus
`contractInfo()` and `traction()`. Integrators and indexers can identify and
introspect deployments programmatically.

---

## Deliberately immutable (these are features, not gaps)

- **`itemCode`** — item addresses are derived from it; changing it would move
  every NFT. Immutability is the trust property.
- **Renewal prices** — no setter exists; holders' carrying cost can never rise.
- **All economic bounds** (price floors/ceilings, referral caps, commit min-delay,
  admin timelock range) — a compromised or acquiring admin cannot exceed them.

---

## Known migration cost (honest limitation)

**Records do not auto-migrate between resolvers.** The registrar syncs *owner
bindings* to every resolver, but a name's actual records (wallet address, etc.)
live in whichever resolver the owner wrote them to. If a second resolver is added
under a new root, holders must re-set their records there.

- Why not automatic: TON has no synchronous cross-contract read, so a resolver
  cannot pull another's records.
- Practical mitigation: the mini-app prompts a one-tap re-set when a new root
  goes live. Cheap in UX, no contract complexity, no new attack surface.
- Rejected alternative: an on-chain record-copy protocol — significant added
  complexity and audit surface for a one-off event.

---

## Invariants future work must preserve

1. **Resolver stays root-agnostic.** Never hard-code a parent domain in
   resolution logic. This is what makes rungs 2 and 3 free.
2. **Keep `.emojiverse.ton` alive permanently** as a fallback, even if native
   `.emoji` ever lands — belt and braces that never stops working.
3. **Never whitelist record categories.** The open map is the integration surface.
4. **Keep economic bounds immutable.** Flexibility belongs in *what* can be
   configured, never in *how far* it can be pushed.
5. **New capabilities ship as standalone contracts**, not as edits to the
   audited core.

---

## What this does NOT change

The marketing red line stands: **native emoji `@usernames` and t.me links are a
Telegram product decision** no amount of architecture forces. Telegram does not
natively resolve even `.ton`. Everything above makes the project *ready* to be
integrated if a partnership happens; none of it makes that partnership likely on
its own. Traction remains the lever — the architecture just ensures no technical
work blocks the door when it opens.
