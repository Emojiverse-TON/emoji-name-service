# R27 — operability pass: NFT, resolvers, URI, transfers

**Date:** 2026-08-18 · Round **R27**, over R26 · Companion to `AUDIT_R26_LAUNCH_READINESS.md`

**Scope, as briefed:** maximum operability for an ordinary user. Only the critical
functions and integrations — the NFT layer, resolution, metadata/URI, and name
transfers. Invisible-name registration and other low-risk classes were explicitly
out of scope and were not pursued.

---

## Headline

**No contract changed in R27.** All four code hashes are the R26 values and
`verify:hashes` reproduces them from a clean compile. Every fix in this round is
off-chain: the signer service, preflight, the integrator kit, and documentation.
That was not a constraint imposed on the round — it is where the defects were.

| | |
|---|---|
| `emoji_registrar_v4` | `B14FE09011DBA7E4` — unchanged |
| `emoji_nft_collection` | `650EAADF5DFC425A` — unchanged |
| `emoji_nft_item` | `61C10A364B38EF07` — unchanged |
| `emoji_resolver_v2` | `5313741FF4CCE412` — unchanged |
| `policyHash()` | `0x402b2df3…1b77dd78` — unchanged |

**One thing was found that would have shipped broken and been unfixable
afterwards.** Everything else was either already correct — and there was a lot of
it — or a documentation and integration-kit repair.

---

## 1 · The one that mattered: the signer would have sold un-lookupable names

`opentonapi`'s `dns_handlers.go` rejects any domain name of **exactly 48 or 52
UTF-8 bytes**, and anything over 127. The registrar deliberately does not enforce
that on chain, and says so in as many words at `emoji_registrar_v4.tolk:1855`: the
rule *"is enforced where it belongs — in the mutable off-chain layer… and the
signer applies the same rule."*

**The signer did not apply the rule.** `assertTonapiSafe` existed in the kit, and
its only callers were `tonapiClient.ts` and two audit specs. Nothing on the
issuance path called it.

Measured on the R26 build — both of these register at exit 0, mint, go `active`,
and resolve correctly on chain:

```
©️🏴󠁧󠁢󠁥󠁮󠁧󠁿   2 emoji, canonical form 48 bytes  ->  tonapi HTTP 400
🐈‍⬛👨‍❤️‍💋‍👨   2 emoji, canonical form 52 bytes  ->  tonapi HTTP 400
```

A name in one of those buckets is permanently un-lookupable in Tonkeeper,
tonviewer, and everything else riding tonapi. **The registry is immutable, so a
name sold into that state can never be made whole.** Share of the namespace
affected, by unit count:

| units | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
|---|---|---|---|---|---|---|---|
| in a banned bucket | 0.00 % | 0.25 % | 1.74 % | 3.94 % | 10.75 % | 19.64 % | **22.16 %** |

**Fixed** in `emojiverse-signer/src/attest.ts`: the gate now runs on every request,
checking **all three spellings** (`.emojiverse.ton`, `.emoji`, `.emj`) because
tonapi length-checks the string the *user typed* — a name whose `.emoji` form is
48 bytes 400s even when its canonical form is fine. Refusal is a `400
TONAPI_UNRESOLVABLE` that says why. Measured after the fix: both names refused, a
normal 2-emoji and 7-emoji name sign unchanged, selftests 9/9 and 35/35 green.

`emojiNames.ts` was **vendored** into the signer rather than reimplemented — it has
zero imports, and a second copy of that rule is exactly the drift class this
project keeps paying for — and added to `npm run check:sync`.

---

## 2 · The second signer gate: never sell before the collection is wired

`Reveal` with `cfg.nftCollection == null` **registers the name and silently skips
the mint** (`emoji_registrar_v4.tolk:4202`). Exit 0, money taken, registry row
written, no NFT. The R24-4 wiring handshake is two messages, so there is a real
window on launch morning where this is the state.

The documented repair does not work. Measured: an `AdoptItem`-repaired item has
0-bit individual content and an empty `label`, so its metadata URI is the bare
collection prefix — `https://…/item/` — **the same URI for every adopted item**,
matching no route. Blank tile in Tonkeeper, GetGems and tonviewer, `get_domain`
empty. The remedy the contract comments name ("the collection's admin `Mint`
supplies both afterwards") answers **411 ERR_STILL_VALID** on an adopted item, and
every other issuance door refuses it as taken. The only measured exit is lapse
plus 90 days of grace — up to ten years of blank tile for someone who paid.

**Fixed** by preventing the state rather than repairing it: the signer's boot
preflight now reads `nftCollection()` and **refuses to serve** while it is null,
with an explanation. No attestation can be issued before the handshake completes.

---

## 3 · The launch-day footguns preflight could not see

**The placeholder metadata URI shipped by default and preflight was GREEN on it.**
`deployPlan.ts` defaults both URIs to `https://emojiverse.example/…` (RFC 2606).
I-2 only ever compared the chain's composed URI against *the plan's own* base — so
a plan carrying the placeholder agreed with itself and passed a FAIL-severity
check. Every NFT minted before someone noticed would be a blank tile everywhere.

Fixed as new check **I-3** (WARN on rehearsal, FAIL under `MAINNET=1`), covering
both `commonUri` and `collectionUri` — preflight had never read the latter at all.
`deploy-localnet.ts` now refuses placeholder URIs against a non-local endpoint,
mirroring the existing signer-seed guard. The predicate is the union of the two
that already shipped, not a third invention.

**A base URI containing `#` or `?` passed every rule.** `https://…/item#/` ends in
`/`, is byte-aligned, ref-free and under 900 bits — and then **every name in the
collection collides on one URL**, because everything after `#` is the fragment.
Measured: 3 distinct names → 1 distinct request. Fixed as a byte scan in
`buildDeployPlan` (a throw) plus new check **I-4** (FAIL in both tables), which
scans the plan *and* the chain-composed URI so a later `SetContent` is caught too.

Preflight is now **41 checks**. Rehearsal `{FAIL 22, WARN 9, INFO 8, SKIP 2}`;
mainnet `{FAIL 34, WARN 1, INFO 4, SKIP 2}`.

---

## 4 · The integrator kit told tonapi the wrong thing

`tongo-abi-emojiverse.xml` stated that TEP-81 `change_dns_record` (`0x4eb1f0f9`)
*"is not accepted by this item"*. **It has been accepted since R20-3** — measured
exit 0 at Tonkeeper's 0.02 and MyTonWallet's 0.015 — and three other kit files
ship `isLinkable: true`. The patch also declared no `msg_in` entry, so tonapi and
tonviewer would not have decoded or labelled a "link domain" transaction on our
items at all.

Fixed, including two constructors under the one tag (set carries `value:^Cell`,
delete does not — the ref's presence is the discriminator, and a single
`(Maybe ^Cell)` would be 353 bits and fail to decode every real client's message).

Both error tables were rebuilt from the contract constants. The item table had
`403` labelled "Not authorised" (it is `ERR_RESERVED`) and `410` as "Not the
owner" (it is `ERR_EXPIRED`), with 16 codes undeclared including `401
ERR_NOT_OWNER`. The **registrar** table — not in the brief, found while there —
had **six actively wrong labels**, each an item meaning written against a
registrar number.

`wrappers/EmojiNft.ts`'s `ErrItem` gained the three codes it could not translate
(`468`, `477`, `480`); `477` is Tonkeeper's Renew button, the single most likely
wallet-originated refusal. `ErrCollection` and `ErrResolver` have known remaining
gaps, reported and not fixed.

**Ordinary input that produced a misleading error:** `🚀🌙.emj.` (a valid FQDN
spelling) and a pasted `https://🚀🌙.emj` both answered *"that name belongs to a
different zone"*. Both parsers now strip one optional `scheme://` and one trailing
dot before matching, and agree on all 22 tested spellings. `emojiZone.ts` still
has zero imports.

---

## 5 · Written down, not changed — three real behaviours users will hit

**A name held in a marketplace escrow across `expiresAt + GRACE` is forfeited, not
frozen.** The prior round's note said "frozen until someone renews"; that is
wrong. Measured: the escrow's release is refused **410** and `RenewName` is
refused **408** on the same second — both doors shut together. There is no
recovery: escrow cancel 410, seller 401, `AdoptItem` 421. A stranger then
re-registers it at list price, and the mint reassigns the item out of the escrow.
Modelled at a 500 GRAM hammer, the **buyer** can be the loser for the full sale
price, because TON settlement is not atomic.

**Recommendation: launch with it, do not change the contract.** Every public
issuance path enforces `numYears >= 1`, so the earliest any mainnet name can reach
this state is **launch + 1 year + 90 days**. And the 410 is load-bearing —
removing it re-opens the R7-2/R23-5 class where a lapsed holder sells an NFT the
registry has already reissued. The mitigations are: say it plainly in the
integrator docs (done), put `expiresAt` into the item's off-chain metadata so
GetGems and tonapi render an expiry badge (the only change that reaches the actual
buyer and seller), and run a keeper on `inGracePeriod()`. Renewal is
**permissionless** — anyone, including the escrow or a bot, can renew someone
else's name, and it never moves ownership. The reason nobody does is that every
expiry warning on TON is keyed on holding the NFT, and the registry names the
escrow.

Exposure formula: `listing_duration > remaining_term_at_listing + 90 days`.

**Cancelling a listing wipes the seller's records.** List → cancel is two genuine
owner changes, so the wipe fires and the name stops resolving to the seller's
wallet even though nothing sold. Correct security behaviour; users must be told to
re-set their record after delisting.

**`.emj` loses most one-emoji names to a client-side gate.** Tonkeeper's
`seeIfInvalidDns` starts `value.length < 8` in UTF-16 units, before any network
call. Measured over all 1,855 canonical units: `.emj` drops **1,345**, `.emoji`
drops **58**, `.emojiverse.ton` drops **0**. Publish the FQDN wherever we control
the string.

---

## 6 · What was measured and is correct

This is the larger half of the round and it is worth stating, because it is what
"100% operational" actually rests on.

**Transfers** — Tonkeeper `0.05`, MyTonWallet `0.1`, GetGems buy and cancel legs:
all exit 0, owner moves, registry agrees, on **both** fee schedules. (R29
correction: this round ran the GetGems legs at `1.0`, transcribed from GetGems'
**deprecated** `nft-fixprice-sale-v3.fc`. The supported v3r3/v4r1 contracts use
`min_gas_amount = 0.1`, delivering **0.098933** on a buy and **0.149257** on a
cancel — re-measured in R29/GG-1 against production bytecode. Still exit 0 on a
funded item; the margin over the 0.070 the buy body needs is 0.028933, and on a
storage-starved item it goes negative — see R29/GG-7.) The
transfer floor is exactly where the comment says (0.040000000; 0.039999999 → 412,
nothing moved). TEP-62 §1.3 holds at every real value on both rows. No transfer
reports success without moving, and none moves without reporting — self-transfer,
no response destination, zero forward, a 200-cell payload, masterchain
destination, under-floor, all checked. The buyer inherits the term, an item at
exactly `ITEM_FULL_RENT`, and no records; the seller's wallet record cannot
survive a sale.

**Resolution** — the full mainnet walk `root → .ton collection → emojiverse.ton
item → our collection → our item` closes with `m = 32/88/8/64/8` summing exactly
to the query length. All three router shapes reach the identical item. Mixed case,
leading/trailing space, NBSP, tab, newline, and VS-16-stripped spellings all agree
across both kit parsers — **0 divergence in 1,855 units**, and
`sha256(kit label) == regNameHash` **1,855/1,855**. A lapsed name returns bits=0,
a clean not-found, never a stale address. An unregistered name behaves **exactly**
as `.ton` and `.t.me` do on mainnet bytecode, byte-identical walker output — so
every client already handles it.

**URI** — 177,254 generated names driven through URI construction: **0 collisions**
on suffix, full URI or origin pathname; 0 `new URL()` throws; 0 fragment or query
leaks; 0 decode round-trip mismatches. `#️⃣` → `/item/%23%EF%B8%8F%E2%83%A3` with no
fragment. The encoding is provably injective here because a name can never contain
`%`. The worst registrable name — 7 units, 312 encoded bytes, 3 cells — registers
and composes an exact pathname.

**NFT** — `get_nft_data` presents tongo's stack gate on all nine item states.
Record writes from both dominant wallets succeed at their hardcoded values on
every live state, all 8 categories. `get_nft_address_by_index` round-trips.
Royalty reports correctly. `get_nft_content` is byte-identical to the getgems
reference shape.

---

## 7 · Deliberately not fixed

- **Invisible-name registration and related classes** — out of scope by instruction.
- **The Renew button** costs 0.000313 GRAM and does nothing, by design (R20-4).
  tonapi renders it as "Domain Renew", so the one surface the holder checks says
  the word. Cheapest mitigation is a zone-entry relabel, not a contract change.
- **A maximal 8-record item goes un-transferable at year 9.01** on the *pessimistic*
  storage row — 52.66 years on the live row, cured by any stranger's 0.1 GRAM
  top-up. Monitoring item.
- **`get_domain` is empty on adopted and collection-admin-minted items.** The
  runbook consequence is the actionable half: **do not sell a single name before
  the wiring handshake completes** — now enforced by the signer gate in §2.
- **`ErrCollection` / `ErrResolver` map gaps**, and a bare trailing slash
  (`https://🚀🌙.emj/`) — both parsers agree, so it is a coverage gap rather than a
  divergence. Reported, one-line fixes, not taken on launch eve.

---

## 8 · Integration asks, and whether we can ship without them

| client | the ask | ship without? |
|---|---|---|
| **Tonkeeper** | nothing for `.emojiverse.ton`; the short forms ride tonapi | **yes** |
| **tonapi / opentonapi** | merge the zone-alias patch (2 map lines + 1 call) for `.emj`/`.emoji`; 1 line in `DomainSuffixes` for NFT titles | **yes** for the FQDN, **no** for the short forms |
| **MyTonWallet / Gram Wallet** | one `ALL_TON_DNS_ZONES` entry in **four** files, resolver = the collection | **no — hard-blocked today**, their ASCII `baseFormat` rejects emoji before any RPC |
| **Telegram Wallet / TON Space** | nothing for `.emojiverse.ton` | **yes** |
| **toncenter / tonviewer** | indexing only; the collection answers `dnsresolve`, so the probe passes | **yes** |
| **tonscan** | hardcodes `.ton`, no public route | accept the gap |

**The highest-leverage item is not a partner.** `emojiverse.ton`'s
`dns_next_resolver` must name the **COLLECTION**. Measured: pointed at the legacy
resolver, hop 3 returns bits=0 and **every name in the zone goes dark, silently**;
absent, the walk dies at the parent. Preflight `J-1` checks it but SKIPs unless
`PARENT_DOMAIN_ITEM` is set — **set it on the launch run**, and note that strict
mode now exits non-zero on any SKIP.
