# Emojiverse — an emoji name service on TON

Emoji strings (`🚀🌙`, `🔥🐍💎`) as ownable, resolvable, tradable on-chain names.
A name is a TEP-62 NFT that answers TEP-81 DNS queries for itself, so
`🚀🌙.emojiverse.ton` resolves from the canonical TON DNS root and can receive
funds in any wallet that walks it.

**Live on mainnet since 2026-08-19.**

```
collection   EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji
             0:a056f96cd1c01e9902392ae5a5afe8f27e85de9e1c6888acc5a2d4a5ac02449a
registrar    EQChShhe8ylCH3lJ4QnP6HugcPYx1IjoqeTw8IOPwLTmGUq0
zone         emojiverse.ton
metadata     https://emojiverse.xyz/item/<name>
```

## It resolves from the real root — here is the walk

Five hops, all production bytecode, no special-casing anywhere. Reproduce with
`npx tsx scripts/live-dns-walk.ts 🧪🧪.emojiverse.ton`:

```
0. Ef_lZ1T4NCb2mwkme9h2rJfESCE0W34ma9lWp7-_uY3zXDvq   TON DNS root (config param #4)
1. EQC3dNlesgVD8YbAazcauIrXBPfiVhMMr5YYk2in0Mtsz0Bz   .ton collection
2. EQDPKr2I97eZdr-5BQptE8mqFJhUigo3qOTUGA23bmZvomX-   emojiverse.ton domain item
3. EQCgVvls0cAemQI5KuWlr-jyfoXenhxoiKzFotSlrAJEmoji   our collection — routes sha256(label)
4. EQA-DZKTESQzym8GU9IU-XgV1B7VMlx6HcGunQryTZId35ae   the name's own NFT item
=> RESOLVED to EQDYBKn-wfkqO6l2D5P3gw12nxiQ1m_llVg2jxVgYo-CGATz
```

The collection is the zone's `dns_next_resolver`. It consumes the label, derives
the item address from `sha256(label)` and delegates; each name then answers out of
its own storage. There is no shared record table, so there is no per-zone state
ceiling.

## Contracts

Immutable — no `SETCODE` on any of them. Every defect is permanent, which is why
the audit trail below is the size it is.

| File | Role | Code hash |
|---|---|---|
| `contracts/emoji_registrar_v4.tolk` | economics, ownership, commit–reveal, auctions | `429B0BC5A0DABB93` |
| `contracts/emoji_nft_collection.tolk` | TEP-62 collection, TEP-81 router | `5906AEC77F285718` |
| `contracts/emoji_nft_item.tolk` | TEP-62 item, one per name, holds its own records | `AA2B986243C3679A` |
| `contracts/emoji_resolver_v2.tolk` | standalone TEP-81 resolver (legacy path) | `F361D2B140F00C86` |

Check the deployed code against this source:

```bash
npm install
npm run build
npm run verify:hashes     # fresh compile vs every published hash
npm run verify:scan       # the on-chain byte scan vs the off-chain normalizer
npm test                  # sandbox suite
```

An off-chain Ed25519 **signer** attests `(nameHash, emojiCount, contentHash)`
because emoji segmentation cannot run in TVM. The attestation is bound to the
registrar, the payer, the ruleset and the purpose, so a harvested signature is
useless to anyone else. `wrappers/normalization.ts` is the canonical
implementation the signer must run.

## Economics

| Count | Tier | Buy-in (year 1 included) | Renewal / yr |
|---|---|---|---|
| 1 | Mythic | auction, **150 GRAM reserve floor** | 50 |
| 2 | Legendary | 20 | 10 |
| 3 | Epic | 15 | 7.5 |
| 4 | Rare | 5 | 3 |
| 5 | Uncommon | 3 | 1.5 |
| 6–7 | Common | 1.5 | 0.75 |
| single → permanent | — | 1,000 one-off | — |

- **Renewals are immutable** — no setter compiles. A holder's carrying cost can
  never be raised.
- **Total term is capped at 10 years** as a rolling horizon: nobody loses a name
  at year 10, but the 2–7 tiers cannot be stacked into de-facto permanence.
- First-year prices adjustable within **±4× of launch**; those bounds are
  themselves immutable, and `LockPrices()` can freeze prices forever.
- **Referrals** 5% public, up to 33% per-address; never on renewals.
- Auctions: 24h from the first bid, +5% raise, every bid guarantees ≥1 more hour,
  permissionless settle.

Quote prices from the getters (`priceRegister`, `priceRenew`, `registerOpsBudget`),
never from constants — the ops budget is per-name-byte and has moved twice.

## Integrating

`integration/` is written to be copied, not just read:

- `integration/emojiZone.ts` — a drop-in zone descriptor
- `integration/zone.json` — the same data for non-TypeScript callers
- `integration/tonapi/` — artifacts and patches for tonapi / tongo
- `integration/README.md` — the walkthrough
- `npx tsx integration/verifyZone.ts` — checks all three copies agree

Name validation lives in `wrappers/normalization.ts`. It reads a frozen table off
disk and depends on stable Unicode tables, so run it server-side rather than in a
browser. The ruleset it implements is committed on-chain as
`normalizationPolicy()`:

```
0x402b2df3ab54a028a53fa8312b668485b8bfaa6d0a1bfc3928680e911b77dd78
```

`npx tsx scripts/policy-hash-explain.ts` decomposes that hash field by field, so a
mismatch between your build and the chain localises to a line rather than a
256-bit number.

## One thing worth knowing before you build a UI

**Records are erased whenever a name changes owner**, so a sold name never keeps
resolving to the seller. Every name acquired by purchase or transfer therefore
arrives pointing nowhere — and that state is easy to mishandle, because
`dnsresolve` returns `resolved_bits = 8` (*"I am authoritative for this name"*)
together with a **null record cell**. It does not return `0` and it does not error.

Treat `record == null` as "owned but not configured yet". It is the first state
every buyer meets.

## Audits

`AUDIT_*.md`, `docs/V7_FINDINGS.md` and `audit/` are the full trail across roughly
thirty adversarial rounds — including the findings that were **deliberately not
fixed**, with the reasoning. Those are published on purpose: an audit trail with no
open items is not one.

Two rounds describe defects that were closed later, in other files, and each now
carries a banner saying so — `AUDIT_R23_FRESH_SLATE.md` (N1, closed in R24-1) and
`AUDIT_R10_R11.md` (R11-1, superseded by R12 + R24-5). Read the banners before the
tables.

**No independent third-party audit has been commissioned.** Everything here is
internal review and is presented as such.

## Layout

```
contracts/      the four Tolk contracts
wrappers/       TypeScript ABI, normalization, the TEP-81 client
scripts/        deploy, preflight, diagnostics, admin ops
integration/    what an integrator copies
tests/          sandbox suites, including real mainnet DNS bytecode
audit/ docs/    the trail
```

Diagnostics worth knowing about:

| script | answers |
|---|---|
| `scripts/name-doctor.ts` | why is this one name not working |
| `scripts/live-dns-walk.ts` | walk a name from the real root, on mainnet |
| `scripts/preflight-check.ts` | 43 checks against a deployment |
| `scripts/policy-hash-explain.ts` | why do two builds disagree on the policy hash |

## License

MIT — see `LICENSE`. The integration kit exists to be vendored; take it.
