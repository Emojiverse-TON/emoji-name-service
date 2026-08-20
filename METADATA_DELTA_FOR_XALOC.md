# Metadata — what's live vs what the chain needs

Measured against `https://emojiverse.xyz` on 2026-08-19, build R31.

## Answers to your three questions

**1. `SetContent` called with the correct base?**
No — **nothing is deployed yet**. There is no collection on mainnet, so there is
nothing to call `SetContent` on. And if we mine the address with the right base,
`SetContent` is not needed at launch at all: the base is written into the
collection's genesis storage. `SetContent` is the *repair* path, not the setup
path.

Your base was the important part of the question, and it's now settled: **the
apex**, `https://emojiverse.xyz/item/`. The repo said `api.emojiverse.xyz` in 30
places and disagreed with your live deployment; all 30 are corrected. See §"The
host decision" below.

**2. Normalization policy published and locked on the real chain?**
No. Nothing is on chain. It cannot be — `SetNormalizationPolicy` is sent *to the
registrar*, which does not exist yet. It is phase 6 of the deploy, after the
contracts are up and wired.

Worth knowing when we get there: publishing the policy **revokes every
attestation in flight**. Any signature issued while the chain still read `0`
answers 402 the instant it lands — refunded, but the buyer gets a failure instead
of a name. So it happens before any traffic, and the signer restarts afterwards
to re-read its cached policy.

**3. `verify-metadata.ts` run against the live deployment and green?**
It cannot run yet — it reads the URI *out of the chain* via `get_nft_content` on
the deployed collection, and needs the deploy record to exist. It is phase 5.

But I went and checked your front end by hand, and I also found that **the script
itself was wrong** — see below.

---

## What's right, and it's the hard part

`GET /item/<percent-encoded name>` is **live and correct**, including the case
the spec spends a page warning about:

```
/item/%F0%9F%9A%80%23%EF%B8%8F%E2%83%A3   →   name "🚀#️⃣"
```

That is R9-3 — the keycap-hash collision, where a naive implementation decodes
early, hits the raw `#`, truncates, and serves **a different real name**. Yours
doesn't. The image URL comes back properly percent-encoded too.

`GET /img/<enc>.png` is live as well — `/img/%F0%9F%9A%80%F0%9F%8C%99.png`
renders the rocket and crescent moon (founder-confirmed; my fetch tool can't
display PNGs, so the earlier error on that URL was a tooling limit, not a 404).

So **two of the three routes are up and the hard encoding problem is solved.**
What's left is the payload shape and one missing route.

---

## What's missing

### The launch gate was checking the wrong thing — my fault

`scripts/verify-metadata.ts` asserted `name === "🚀🌙"` — the bare label. Round 30
changed the rule to the FQDN and updated the spec, but never updated the gate. So
the check an operator runs immediately before opening registration **would have
passed your current build and failed a spec-correct one.** Fixed now (R31-M1).

### The item JSON

| Field | Live now | Required | Why |
|---|---|---|---|
| `name` | `🚀🌙` | `🚀🌙.emojiverse.ton` | **Nothing downstream appends the zone.** tonapi rewrites `Metadata["name"]` to the FQDN only when the collection *is* the `.ton` root; toncenter's `get_ton_domain` appends `.ton` inside the same two-address gate; tonscan and GetGems render it verbatim. The bare label is ambiguous on every card and **trivially impersonated** — any collection can mint an NFT whose metadata name is also `🚀🌙`. |
| `description` | `🚀🌙 — an…` | `🚀🌙.emojiverse.ton — an…` | same |
| Tier value | `Exotic` | `Legendary` | `TIER_NAMES` in `wrappers/EmojiRegistrarV4.ts` is `{1:Mythic, 2:Legendary, 3:Epic, 4:Rare, 5:Uncommon, 6:Common, 7:Common}`, keyed by emoji **count**. `Exotic` is in no table in the repo. Import the constant, don't retype it. |
| `Length` attribute | absent | UTF-8 byte length | spec §3 |
| `external_url` | absent | `https://emojiverse.xyz/name/<enc>` | spec §3 |
| `Expires` attribute | absent | expiry unix ts | see below |
| `buttons` | absent | Renew + Manage | see below |

**On `buttons` and `Expires`:** GetGems renders its DNS-domain UI — the expiry
banner and the renew affordance — only for collections on a **hardcoded
allowlist**, in both open indexers. We cannot qualify by any contract change, at
any point, ever. These two fields are the entire substitute. Without them a name
looks like a permanent JPEG on the surface where most secondary buyers will meet
it, and nothing tells them it lapses. I've added both to
`docs/VERCEL_NFT_PIPELINE.md` §3 and to the launch gate, so there's one bar.

### `collection.json` doesn't exist anywhere

`emojiverse.xyz/collection.json` → **404**. This is the one route that does not
exist yet, and it is the only metadata item that must be live *before the first
mint* rather than fixable any time.

This is the collection header on GetGems and tonviewer — name, cover, banner,
social links. Nothing else in the launch gate touched it (preflight `I-3` only
proves the base isn't a placeholder; `I-2` compares the chain's composed *item*
URI against the plan's own base), so I added it to `verify-metadata.ts` too.

Template is at `docs/collection.json`, with one bug to fix when you use it: it
has **`external_url`**, and GetGems reads **`external_link`**. The gate now
checks for that specifically.

### Header requirements the gate enforces

- metadata route: `200`, `access-control-allow-origin: *`, `content-type` JSON
- image route: `200`, `content-type: image/*`, `cache-control` with `max-age` ≥ 6 digits, CORS `*`
- a VS-16-stripped variant spelling must **308 redirect** to canonical, not serve a second copy

The image renders, but **please confirm its headers** — I can see the bytes, not
the response headers. The gate wants `cache-control: public, max-age=31536000,
immutable` on `/img/` (the art for a given name never changes, so it should cache
for a year) and `access-control-allow-origin: *`.

CORS is the one that bites silently — browser-side marketplace front ends get
nothing and show a blank tile, while curl looks perfect.

The 308-redirect rule matters more than it sounds: if `/item/<name-without-VS-16>`
serves a **copy** instead of redirecting, indexers cache two entries for one name
and the collection looks like it has duplicate listings.

---

## The host decision — SETTLED: the apex

**`https://emojiverse.xyz/item/` and `https://emojiverse.xyz/collection.json`.**
Founder's call, 2026-08-19, and the reason is the IPFS plan — the HTTP host is a
waypoint rather than the permanent home, so the operational case for a separate
`api.` origin loses most of its weight. Your routes already worked there.

The repo said `api.emojiverse.xyz` in 30 places. All corrected — the spec, the
launch runbook, the localnet rehearsal, the deploy script's own error messages,
two wrapper comments and four test fixtures. Nothing in the repo says `api.`
anymore except the notes recording that it used to.

**One thing that comes with the apex, so it is written down rather than
discovered:** a marketing-site redeploy that changes routing can now break minted
NFTs, and the metadata origin can no longer be repointed at a different provider
or given its own cache/CORS policy without touching the main site. Treat
`/item/`, `/img/` and `/collection.json` as load-bearing forever in a way the
landing page is not.

### On the IPFS plan — one constraint worth knowing now

`SetContent` repoints the prefix for every item ever minted, so migrating is
possible. But:

- **The per-item suffix is immutable** and it is percent-encoded:
  `%F0%9F%9A%80%F0%9F%8C%99`, not `🚀🌙`. An IPFS directory has to contain a file
  named literally that. Test it against your pinning service before committing.
- **A directory CID changes whenever a file is added**, so `ipfs://<dirCID>/` as
  the base needs a `SetContent` on *every new mint* — instant before the handover
  lock, 48 hours after. Not a workable steady state while registration is open.

What works today, free, no chain operation: **put the images on IPFS via the
`image` field inside the JSON you serve.** It is per-item and yours to change
whenever. Moving the JSON base itself is a one-shot at a snapshot, once the
namespace stops growing. Full write-up in `docs/VERCEL_NFT_PIPELINE.md` §2.

---

## Order

1. Xaloc fixes the item JSON (7 fields), adds `collection.json`, and we settle the host
2. I re-verify all three routes from here
3. Then we freeze the config and mine

Steps 1 and 2 don't touch the chain, so they can happen while the rest of the
deploy prep continues.
