# Emoji Name Service — Technical Overview
*Source document for GitBook. Written for developers, integrators and technical
diligence. Contains no forward-looking claims about Telegram.*

## What it is
Emoji strings (🚀, 🌈✨, 🔥🐍💎) as ownable, resolvable, tradable on-chain names
on TON, surfaced inside Telegram via a mini-app and bot.

## Why it can exist
TON's `.ton` registry accepts only English letters, digits and hyphens — emoji
are excluded. Telegram usernames use the same restricted charset. But TON DNS
has a permissionless escape hatch: a domain owner can set
`sha256("dns_next_resolver")` to any contract, delegating all subdomain
resolution to custom logic.

Owning a parent domain and deploying a TEP-81 resolver therefore makes
`🚀🌙.<parent>.ton` resolvable by **any compliant TON client**, with no
permission required from anyone. Verified live: an emoji name resolved in a real
wallet and delivered funds.

## Architecture
| Contract | Role |
|---|---|
| Registrar | Economic + ownership core. Registration, renewals, auctions, referrals, admin. |
| Resolver | TEP-81 `dnsresolve`. Emoji label → records, byte-exact, root-agnostic. |
| NFT collection + item | TEP-62. One tradable NFT per name; the ownership object. |

An off-chain Ed25519 **signer** attests `(nameHash, emojiCount, contentHash,
validity)` because emoji segmentation (ZWJ, variation selectors, skin tones)
cannot run in TVM. The registrar verifies the signature before pricing, so
pricing tiers cannot be spoofed.

## Name policy
- **2–5 emoji** publicly registrable (cap raisable to 8, or lockable at 5 forever).
- **Single emoji** are never publicly registrable — released only through curated
  auction drops or promotional mints. 33 are permanently reserved.
- Skin-tone modifiers rejected; only the default form is registrable.
- VS-16 stripped, so ⚡ and ⚡️ are the same name.
- ZWJ sequences (👨‍👩‍👧) and flags (🇯🇵) are single, distinct emoji.

## Economics
| Emoji count | First year | Renewal / yr |
|---|---|---|
| 1 | auction only | 10 GRAM |
| 2 | 12 GRAM | 3 GRAM |
| 3 | 6 GRAM | 1.5 GRAM |
| 4 | 4 GRAM | 1 GRAM |
| 5+ | 3.3 GRAM | 1 GRAM |

ENS-style rental: buyer-selectable term up to 5 years, permissionless renewal,
90-day grace, term conveys with the name on sale. **Renewal prices are immutable
constants** — a holder's carrying cost can never be raised. First-year prices are
admin-adjustable only within hardcoded floor/ceiling bounds.

## Security properties
- **Commit–reveal registration.** Front-running is defeated by binding the
  commitment to the committer's address — a copied reveal fails.
- **Wipe-on-transfer.** Selling the NFT wipes the resolver records, so a sold
  name never resolves to the seller. Stricter than ENS.
- **Bounded admin.** Pricing, referral rates, commit timing, auction duration and
  namespace length are all admin-tunable *only* within immutable bounds. A fully
  compromised admin key cannot raise renewal costs, drain fees via referrals,
  disable front-run protection, or seize a live name.
- **Two-step ownership transfer** with timelock, for secure project handover.
- **Anti-spoofing:** skin tones blocked at both the signer and the contract byte
  level; invisible characters rejected; signature expiry; a normalization policy
  hash publishable and permanently lockable on-chain.

## Integration
Record categories are an **open map** — new integrations need no contract change.
Conventions: `wallet` (live), `dns_next_resolver`, `site`, `storage`, and
reserved `telegram`, `profile`, `avatar`.

The registrar syncs to a **set** of resolvers, so adopting an additional DNS root
requires no action from existing holders. Resolution is root-agnostic: the same
contract serves a `.ton` subdomain, an alternate root, or the canonical root.

## Front-end obligations
Look-alike emoji (😀/😃, near-identical flags) remain registrable by design. The
interface must surface a spoof-risk badge — at registration, on the name page,
and **on the send-confirmation screen**, which is where spoofing actually pays
off. Helper: `lookalikeWarnings(name)` and `spoofRisk(name)`.

## Status
All contracts compile; 172 sandbox tests pass; the full stack has been verified
on a private local TON network including live wallet resolution, NFT sale
lifecycle, auction bidding and settlement. Four internal security audit passes
completed. **Independent third-party audit pending.**

## Scope boundary
Emoji cannot be used as native Telegram `@usernames` or in `t.me` links. That is
a Telegram product decision; Telegram does not natively resolve even `.ton`.
Nothing in this project claims or depends on that changing.
