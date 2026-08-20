# Vercel NFT pipeline — exact implementation spec

**emojiverse.xyz · R31 build · registrar `429B0BC5A0DABB93` · collection `5906AEC77F285718`**

*(This header read "R9 build · registrar `EF9E0EB6148CC87D`" until 2026-08-19 — 22
rounds stale. The spec body was kept current throughout; only the stamp rotted.)*

Supersedes `NFT_ART_PIPELINE_VERCEL.md`. The design there was right; this adds
the numbers, the exact code, and one bug that had to be fixed on chain first.

---

## 0 · The one fact that governs everything

**The metadata URI is composed on chain at mint and is immutable for that item.**

```
get_nft_content(index, individualContent)
  -> 0x01 ‖ <commonContent bits> ‖ ref -> <individualContent bits>
```

TEP-64 offchain concat. `commonContent` is collection-wide and admin-settable;
`individualContent` is written into the item at mint and **never editable**.

So Vercel does not *choose* a URL. **It answers one that already exists.** The
site must be live and correct before the first mint.

> **CORRECTION (R9-4).** An earlier draft of this section said the prefix "can
> only be changed by `SetContent` for *future* items — existing NFTs keep the URI
> they were minted with." **That is wrong**, and it is worth being precise about
> because it cuts both ways.
>
> `get_nft_content` reads `storage.commonContent` **at call time**, not at mint
> time (`emoji_nft_collection.tolk:791`). So:
>
> - **The suffix is immutable.** `individualContent` is written into the item at
>   mint and cannot be changed while the item is live. That is why R9-3's `#`
>   collision was serious.
> - **The prefix is not.** One `SetContent` retroactively repoints the metadata
>   *and image* origin of **every NFT the collection has ever minted**, including
>   names sold years earlier.
>
> Good news: a mistyped base URL is recoverable. Bad news: the collection admin
> holds a standing, instant, un-timelocked right to repoint every name's metadata
> at a host they control. `SetContent` bypasses the 48-hour stage that
> `SetMinter` / `SetResolver` / admin handover all go through — see "Open" in
> `docs/ROUND9_FINDINGS.md`. Treat the collection admin key accordingly, and
> prefer a multisig before the first mint.

Concretely, for `🚀🌙`:

```
https://emojiverse.xyz/item/🚀🌙
└──────── commonContent ────────┘└──┘ individualContent
```

---

## 1 · The bug that had to be fixed first — R9-3

`#` is a legal byte in a name: `#️⃣` is `U+0023 U+FE0F U+20E3`, and the `#` is an
RGI keycap base, so R9-2's whitelist admits it. In a URL, `#` opens a fragment and
is **never sent to the origin**:

| name | composed URI | what the origin receives |
|---|---|---|
| `#️⃣` | `…/item/#️⃣` | `/item/` — nothing |
| `🚀#️⃣` | `…/item/🚀#️⃣` | `/item/🚀` — **a different, real name** |

The second row is a metadata **collision**, not a 404: the NFT for `🚀#️⃣` would
serve `🚀`'s metadata forever with nothing in the URI to tell them apart.

**Fixed on chain.** `assertUriSuffix` refuses raw `#` (0x23) and `?` (0x3F) with
exit **460**, and `uriSuffixCell()` percent-encodes them.

### R20-6 — THE WHOLE SUFFIX IS PERCENT-ENCODED NOW, AND IT IS A SNAKE CHAIN

This section used to end: *"Encoding the whole name on chain was never
available: 111 bytes percent-encoded is 2,664 bits against a 1,023-bit
ceiling."* The arithmetic was right and the conclusion was wrong — **a cell was
never the bound.** TEP-64's snake format is a ref chain and `get_nft_content`
already returns the individual content as a ref, so the suffix can span up to
`URI_MAX_CELLS` (3) cells and decode on every standard snake reader with no
client change.

It had to change because TEP-64 §"Off-chain content layout" says the URI **is
encoded as ASCII**, R19/T2 measured 8 of a `🚀🌙` item's 40 URI bytes at ≥ 0x80,
and **the suffix is immutable per item** — there is no edit op on any path for
any principal. A name minted with a raw-UTF-8 URI is broken on a strict fetcher,
CDN or signed-URL gateway forever.

So, as of R20-6:

```
name        🚀🌙
suffix      %F0%9F%9A%80%F0%9F%8C%99          (24 ASCII bytes, was 8 raw)
URI         https://emojiverse.xyz/item/%F0%9F%9A%80%F0%9F%8C%99
```

Measured over the full frozen corpus (`audit/round20/uri/U1_ascii_corpus.spec.ts`,
1,990 canonical names = all 2,055 frozen units plus a multi-unit spread):

| | |
|---|---|
| names carrying a byte ≥ 0x80 | **0** |
| names refused by the on-chain binding | **0 / 1,990** |
| suffixes needing 1 cell | 1,974 |
| suffixes needing 2 cells | 16 |
| suffixes needing 3 cells | 0 |
| worst real name | 🏴󠁧󠁢󠁥󠁮󠁧󠁿🏴󠁧󠁢󠁳󠁣󠁴󠁿🏴󠁧󠁢󠁷󠁬󠁳󠁿 — 84 raw bytes → **252 encoded**, 2 cells |
| theoretical ceiling | `MAX_NAME_BYTES` 111 → 333 bytes, 3 cells (381 available) |

The 16 two-cell names are the ones that make the chain necessary rather than
tidy: any name built from two tag-sequence flags is 168 encoded bytes, past what
a single cell holds. Refusing them would have put unmintable entries inside the
frozen, policy-hashed table — the same objection that refuted R17-29 clause (c)
and the R18 DNS-length rule.

**Only bytes ≥ 0x80 were added to the rule.** `0-9` and `*` — the only other
ASCII R9-2 leaves reachable in a name — stay literal, so `1️⃣2️⃣` still shows its
digits in the URI.

**Both sides moved together, and they had to.** R17-4's `checkContentBindsName`
binds `content == encodeUriSuffix(rawName)` byte for byte on every issuance path,
so the wrapper and the contract are one change: `wrappers/EmojiRegistrarV4.ts`
(`encodeUriSuffix`, `uriSuffixCell`, `decodeUriSuffix`, plus `uriSuffixCellFromBytes`
/ `uriSuffixBytes` for the chain), `checkUriSuffix` + `checkContentBindsName` +
the `checkName` oracle's bit ceiling in the registrar, and `assertUriSuffix` in
the collection.

Pinned by `tests/R9UriIntegrity.spec.ts` and `audit/round20/uri/`.

**What this means for you:** the path segment you receive is **pure ASCII, fully
percent-encoded**, and it may contain a literal `%23`. §3 shows how to decode it.

---

## 2 · Domain and route layout

```
https://emojiverse.xyz/item/<name>       TEP-64 metadata JSON
https://emojiverse.xyz/img/<name>.png    the art
https://emojiverse.xyz/collection.json   collection-level metadata
```

> **R31-M5. THE APEX, DECIDED 2026-08-19 — this section used to mandate an
> `api.` subdomain, and every URL above carried it.**
>
> Founder's call, and the reason is the IPFS plan: the metadata is intended to
> move to IPFS later, so this host is a waypoint rather than the permanent home,
> and the operational case for a separate origin loses most of its weight. The
> apex was also already live and serving `/item/` and `/img/` correctly —
> including the R9-3 keycap case — when the decision was taken, while
> `api.emojiverse.xyz` 404'd on every route.
>
> **What that gives up, recorded honestly:** a marketing-site redeploy that
> changes routing can now break minted NFTs, and the metadata origin can no
> longer be repointed at a different provider, given its own cache and CORS
> policy, or rate-limited independently, without touching the main site. Guard
> `/item/`, `/img/` and `/collection.json` accordingly — they are load-bearing
> forever in a way the landing page is not.

**`commonContent` must end in `/`.** The chain concatenates with no separator.

### On moving to IPFS later — read this before planning it

`SetContent` repoints the prefix for **every item ever minted**, retroactively,
so migrating the base is possible in principle: instant while the collection's
`LockHandover` is unpulled, 48 hours plus a permissionless `ApplyContent` after.

Two things do not work the obvious way:

- **`individualContent` is immutable per item.** The suffix written at mint is
  the percent-encoded name — `%F0%9F%9A%80%F0%9F%8C%99`, not `🚀🌙`. An IPFS
  directory serving it must contain a file named *literally that string*. Test
  that against your pinning service before committing to the plan.
- **A directory CID changes whenever a file is added.** So for an open, growing
  collection, `commonContent = ipfs://<dirCID>/` needs a `SetContent` on **every
  new mint** — instant before the handover lock, 48 hours after it. That is not a
  workable steady state while registration is open.

The three realistic shapes:

1. **Images on IPFS now, JSON on HTTP.** The `image` field lives *inside* JSON
   you serve, so it is per-item and free to change with no chain operation at
   all. Content-addressed art immediately, and it is what most TON and Ethereum
   collections actually do.
2. **Move the JSON base wholesale at a snapshot** — once the namespace is closed
   or the directory stops moving. One `SetContent`.
3. **IPNS** for a mutable pointer. Avoid: resolution support across TON wallets
   and indexers is weak, and it adds a live dependency to something that must
   never be down.

Option 1 is available today and costs nothing. Option 2 is the endgame.

---

## 3 · `GET /item/[name]` — the metadata route

### The decoding, which is the part that goes wrong

Two layers of escaping meet here, so do the decode yourself rather than trusting
framework param handling:

- **R20-6: the suffix is already percent-encoded on chain**, so the URI the
  client fetches is `…/item/%F0%9F%9A%80%F0%9F%8C%99` verbatim — nothing for the
  client's own escaper to do, which is the point. One `decodeURIComponent`
  recovers the name.
- A client that double-encodes sends `%25F0%259F…`, which decodes once to
  `%F0%9F…`, so a second pass is the safety net. Note this used to be a narrow
  `%23`/`%3F` concern and is now the general case: **decode per BYTE, then
  UTF-8** — `%F0%9F%9A%80` is one codepoint spread over four escapes, so a
  `replace()` pair is no longer a correct inverse.

```ts
// app/item/[name]/route.ts
import { normalizeEmojiName } from '@/lib/normalization';   // the FROZEN copy
import { TIER_NAMES } from '@/lib/tiers';
// R31-M4. TIER_NAMES IS NOT YOURS TO INVENT. Import the canonical table from
// wrappers/EmojiRegistrarV4.ts (or vendor it verbatim) — it is
// {1:'Mythic', 2:'Legendary', 3:'Epic', 4:'Rare', 5:'Uncommon', 6:'Common',
// 7:'Common'}, keyed by emoji COUNT. The live front end was measured on
// 2026-08-19 serving Tier "Exotic" for a 2-emoji name, which is in no table in
// this repo. The tier string is what a buyer sorts and filters on across every
// marketplace, and it has to be the same word the pricing page uses.

export const runtime = 'edge';

const BASE = 'https://emojiverse.xyz';

/**
 * Exact inverse of the chain's `encodeUriSuffix`. Must not drift — the contract
 * recomputes the forward direction byte for byte in `checkContentBindsName`.
 *
 * R20-6: percent-decode per BYTE and then interpret as UTF-8. `%F0%9F%9A%80` is
 * ONE codepoint over four escapes, so the old `.replace(/%23/gi,'#')` pair is
 * not an inverse of anything any more. Implemented by hand rather than with a
 * bare `decodeURIComponent` so a malformed suffix returns bytes instead of
 * throwing URIError inside the route. Mirrors `decodeUriSuffix` in
 * `wrappers/EmojiRegistrarV4.ts`.
 */
function decodeSuffix(raw: string): string {
  let once: string;
  try { once = decodeURIComponent(raw); } catch { once = raw; } // client-side escaping
  // Literal runs are sliced and encoded WHOLE. Indexing a JS string yields
  // UTF-16 code units, so encoding character by character turns every astral
  // emoji in an already-decoded input into U+FFFD U+FFFD — which is exactly
  // what the first draft of this function did, and what
  // tests/R9UriIntegrity.spec.ts caught by decoding twice.
  const parts: Uint8Array[] = [];
  const enc = new TextEncoder();
  let lit = 0;
  for (let i = 0; i < once.length; i++) {
    if (once[i] !== '%' || !/^[0-9a-fA-F]{2}$/.test(once.slice(i + 1, i + 3))) continue;
    if (i > lit) parts.push(enc.encode(once.slice(lit, i)));
    parts.push(new Uint8Array([parseInt(once.slice(i + 1, i + 3), 16)]));
    i += 2;
    lit = i + 1;
  }
  if (once.length > lit) parts.push(enc.encode(once.slice(lit)));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return new TextDecoder('utf-8').decode(out);
}

export async function GET(req: Request) {
  // read the raw path, not params — no framework decoding in the middle
  const raw = new URL(req.url).pathname.replace(/^\/item\//, '');
  const input = decodeSuffix(raw);

  const norm = normalizeEmojiName(input);
  if (!norm.ok) {
    return json({ error: 'not a valid emoji name', reason: norm.reason }, 404);
  }

  // CANONICAL FORM IS THE KEY. A variant spelling (missing VS-16, say) must
  // redirect to the canonical URL rather than serve a second copy — two URLs for
  // one NFT is how marketplaces end up caching two different images.
  const canonical = norm.canonical;
  if (canonical !== input) {
    return Response.redirect(`${BASE}/item/${encodeSuffix(canonical)}`, 308);
  }

  const image = `${BASE}/img/${encodeSuffix(canonical)}.png`;
  return json({
    // R30-M1. THE FQDN, NOT THE BARE LABEL. Measured against three indexers:
    // nothing downstream appends the zone for us. tonapi rewrites
    // Metadata["name"] to the full domain only when the collection IS the .ton
    // root (opentonapi pkg/api/nft_converters.go:74-77); toncenter's
    // get_ton_domain appends ".ton" only inside the same two-address gate
    // (ton-index-worker tondb-scanner/src/smc-interfaces/Tokens.cpp:329 and
    // :445); tonscan and GetGems render `metadata.name` verbatim. Shipping the
    // label alone means every marketplace card, explorer title and wallet list
    // reads "🚀🌙" with no namespace — ambiguous, and trivially impersonated by
    // any other collection minting the same string in its own metadata.
    // `CANONICAL_ZONE` is 'emojiverse.ton', the same constant
    // integration/tonapi/emojiNames.ts exports; import it, do not retype it.
    name: `${canonical}.${CANONICAL_ZONE}`,
    description: `${canonical}.${CANONICAL_ZONE} — an Emojiverse name on TON.`,
    image,
    external_url: `https://emojiverse.xyz/name/${encodeSuffix(canonical)}`,
    attributes: [
      { trait_type: 'Tier',        value: TIER_NAMES[norm.emojiCount] },
      { trait_type: 'Emoji Count', value: norm.emojiCount },
      { trait_type: 'Length',      value: Buffer.from(canonical, 'utf8').length },
      // R31-M2. See the note below — this is not decoration.
      { trait_type: 'Expires',     value: expiresAtUnix },
    ],
    // R31-M2. THE GETGEMS DOMAIN-UI SUBSTITUTE, AND THE ONLY ONE AVAILABLE.
    //
    // GetGems renders its DNS-domain UI — the expiry banner and the renew
    // affordance — only for collections on a HARDCODED ALLOWLIST, in both open
    // indexers. We cannot qualify for it by any contract change, at any point,
    // ever. Measured in audit/round29/getgems/.
    //
    // These two fields are the whole mitigation: `buttons` puts the renew and
    // manage actions on the marketplace card by hand, and the `Expires`
    // attribute puts the date somewhere a buyer will actually see it. Without
    // them a name looks like a permanent JPEG on the one surface where most
    // secondary buyers will meet it, and nothing tells them it lapses.
    //
    // `scripts/verify-metadata.ts` gates on both (R31-M2), so a build without
    // them does not pass the launch check.
    buttons: [
      { label: 'Renew',  uri: `https://emojiverse.xyz/name/${encodeSuffix(canonical)}?a=renew`  },
      { label: 'Manage', uri: `https://emojiverse.xyz/name/${encodeSuffix(canonical)}` },
    ],
  }, 200);
}

function encodeSuffix(name: string) {
  return encodeURIComponent(name);      // encodes # and ? correctly for a fresh URL
}

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': status === 200
        ? 'public, max-age=300, s-maxage=300, stale-while-revalidate=86400'
        : 'public, max-age=60',
    },
  });
}
```

### Why the cache is short and the image cache is not

`max-age=300` on the metadata is deliberate. The `image` field is the only thing
you will ever want to change (the IPFS migration), and a five-minute TTL means
that change propagates the same afternoon. The image itself is content-addressed
by name and immutable, so it gets a year.

### The rules this route must satisfy

- **Open CORS.** Marketplace front ends fetch it from the browser.
- **Canonical redirect, 308.** Never serve the same NFT under two URLs.
- **Never 500.** A crash reads to a marketplace as "collection is broken". Return
  a 404 JSON body for anything unrecognised.
- **No database.** Everything is a pure function of the name. That is what makes
  it cacheable at the edge and impossible to get out of sync with the chain.
- **`normalization.ts` must be the frozen copy**, byte-identical to the one
  `policyHash()` commits to. Vendor it into the front end and check the
  fingerprint in CI — if the front end and the chain disagree about what a name
  is, the metadata is wrong for exactly the names that matter most.

### Reserved lots

**Corrected in R26. This said "reserved singles carry a note as
`individualContent` instead of a name" as though it were the normal case. It is
not, and has not been since R17-4: no registrar path can produce it.**

Every issuance door on the registrar — `Reveal`, `StartAuction`, `AdminMint`,
`AdminImport` — runs `assertUriSuffix(content, rawName)`, which calls
`checkContentBindsName` and demands that `content` equal `encodeUriSuffix(rawName)`
**byte for byte** (`%`-escape every byte ≥ 0x80 plus `#` and `?`, pass everything
else through). Nothing may trail the name either. `checkCanonicalName` has already
proven `rawName` hashes to the attested `nameHash`, so this is a binding and not a
comparison of two unknowns. A `reserved-…` string is not the percent-encoding of
any name, so it is refused with `472 ERR_CONTENT_NOT_BOUND` at all four doors —
including the reserved-singles ones. **A reserved single issued through the
registrar therefore carries its own name, exactly like every other item, and the
`/item/[name]` route needs no special case for it.** Read the `isReserved` flag
from `get_name_data()` and render the badge; do not branch on the URI.

**The one door that can still produce a note is the collection's admin `Mint`.**
Its `assertUriSuffix(content)` takes one argument, not two: it enforces SHAPE only
— byte-aligned, ASCII `0x21..0x7E`, no `# ? / \`, at most 3 cells — and there is no
`rawName` at that door to bind against, because `nameHash` arrives as an opaque
256-bit index with no preimage on the wire. That is the seeding path for foundation
items, it is a multisig, and it is a disclosure rather than a gate (see the R17-30
note in `emoji_nft_collection.tolk`).

So the route must **not 404** on a suffix that is not a name — that is still true,
and it is still the rule that matters — but treat it as the rare hand-seeded case
it is:

- Decode the suffix, run the normalizer, and serve the name card on success.
- On failure, serve a generic "reserved — coming soon" card with a static image
  and a 200. Do **not** hard-code a `reserved-` prefix as the trigger: nothing
  guarantees the operator used that string, and a prefix check that misses turns
  into the 500 the "never 500" rule above exists to prevent. Failure to normalize
  *is* the trigger.
- A repaired orphan (`AdoptItem` on an item the collection never minted) carries
  **no** `individualContent` at all and lands in the same branch, for the same
  reason: there was never a truthful place to get a suffix from. R17-1's accepted
  residual.

---

## 4 · `GET /img/[name].png` — the art

```ts
// app/img/[name]/route.tsx
import { ImageResponse } from 'next/og';
export const runtime = 'edge';

export async function GET(req: Request) {
  const raw = new URL(req.url).pathname.replace(/^\/img\//, '').replace(/\.png$/, '');
  const norm = normalizeEmojiName(decodeSuffix(raw));
  if (!norm.ok) return new Response('not a name', { status: 404 });

  const units = segmentUnits(norm.canonical);        // frozen segmenter, NOT [...str]
  const size = units.length === 1 ? 420 : units.length <= 2 ? 300 : units.length <= 4 ? 220 : 150;

  return new ImageResponse(
    (
      <div style={{
        width: '100%', height: '100%', display: 'flex', flexWrap: 'wrap',
        alignItems: 'center', justifyContent: 'center', gap: 24,
        background: 'linear-gradient(135deg, #2AABEE 0%, #229ED9 100%)',
      }}>
        {units.map((u, i) => (
          <span key={i} style={{ fontSize: size, lineHeight: 1 }}>{u}</span>
        ))}
      </div>
    ),
    {
      width: 1000, height: 1000,
      emoji: 'twemoji',
      headers: {
        'cache-control': 'public, max-age=31536000, immutable',
        'access-control-allow-origin': '*',
      },
    },
  );
}
```

Four things that are not negotiable:

1. **Segment with the frozen segmenter, never `[...string]`.** A naive codepoint
   split shatters ZWJ families, flags, keycaps and subdivision tags into
   fragments. `scripts/segment-reference.ts` is the algorithm; it is proven
   equivalent to the on-chain one over the whole namespace by
   `tests/V7TierBinding.spec.ts`.
2. **Not Apple Color Emoji.** It is unlicensed for baked artwork. `emoji:
   'twemoji'` (CC-BY 4.0, attribution in the site footer) or `'noto'`.
3. **Verify the chosen set renders subdivision flags** (`🏴󠁧󠁢󠁥󠁮󠁧󠁿` and the two
   others) before launch. Twemoji has them; confirm rather than assume, because a
   name that renders as a blank square is a name nobody buys.
4. **Deterministic.** Same name in, same bytes out, forever. That is what makes
   the mint-click warm-up safe, the year-long cache safe, and the eventual
   one-time IPFS pin safe.

**1000×1000.** Getgems and Tonkeeper both downscale; square avoids letterboxing.

---

## 5 · `GET /collection.json`

Static. Getgems reads this for the collection page.

```json
{
  "name": "Emojiverse",
  "description": "Emoji names on TON. 2–7 emoji, from a frozen 2,055-unit namespace.",
  "image": "https://emojiverse.xyz/img/collection-cover.png",
  "cover_image": "https://emojiverse.xyz/img/collection-banner.png",
  "external_link": "https://emojiverse.xyz",
  "social_links": ["https://emojiverse.xyz", "https://x.com/emojiverse_xyz"],
  "marketplace": "getgems.io"
}
```

> **R31-M6. `external_link`, NOT `external_url`.** GetGems reads
> `external_link`; `external_url` is the OpenSea spelling and GetGems ignores it
> silently, so the collection page loses its website link with no error anywhere.
> `docs/collection.json` shipped the wrong one — fixed — and
> `scripts/verify-metadata.ts` now checks for exactly this (R31-M3), because
> nothing else in the launch gate fetches this file at all: preflight `I-3` only
> proves the base is not a placeholder, and `I-2` compares the chain's composed
> **item** URI against the plan's own base.
>
> Note the item route uses `external_url` (§3) and that is correct — it is the
> per-item OpenSea convention and GetGems does not read a link off an item. The
> two spellings are genuinely different fields on different objects; this is not
> a typo to normalise.

---

## 6 · The mint-click warm-up

On mint click, alongside the TonConnect reveal, fire and forget:

```ts
fetch(`https://emojiverse.xyz/img/${encodeURIComponent(canonical)}.png`,
      { method: 'GET', mode: 'no-cors' }).catch(() => {});
```

Nothing is shown, nothing is awaited. By the time the mint lands and a
marketplace fetches metadata, the edge already holds the image.

**This is a warm-up, not the source of truth.** Three mint paths never touch the
mini-app button — `AdminMint`, auction settlement, and post-grace reassignment —
and edge caches evict. Any fetch of `/img/<name>.png` must render on demand.

---

## 7 · The chain side — exact commands

### Before the first mint

```bash
# commonContent MUST be the production base and MUST end in "/"
npx tsx -e "
import {setContentBody, offchainContentCell, uriPrefixCell} from './wrappers/EmojiNft';
const body = setContentBody(
  offchainContentCell('https://emojiverse.xyz/collection.json'),
  uriPrefixCell('https://emojiverse.xyz/item/'));
console.log(body.toBoc().toString('base64'));"
```

On-chain constraints, enforced by the collection (`ERR_BAD_CONTENT` 409):

| field | rule | our value |
|---|---|---|
| `commonContent` | zero refs | ✓ |
| `commonContent` | ≤ 900 bits (R7-7) | 288 bits ✓ |
| `commonContent` | byte-aligned, ≥ 1 byte (**R9-4**) | ✓ |
| `commonContent` | **must end in `/`** (**R9-4**) | ✓ |
| `collectionContent` | returned verbatim, carries its own `0x01` tag | ✓ |

The last two are now enforced on chain. They were prose-only rules, and both fail
**collection-wide and retroactively** rather than per item: a ragged prefix makes
`@ton/core`'s snake reader throw on every index at once, and a missing trailing
slash produces `…/item🚀🌙` for every name.

Add this next to `SetResolver` and `LockHandover` in the deploy runbook. It is
the same class of omission: silent, and only visible once it is too late.

### Verify after setting it

```bash
npx tsx scripts/verify-metadata.ts 🚀🌙
```

Walks the chain for the real composed URI, fetches it, fetches the image it
names, and reports any mismatch. Run it against the localnet before mainnet.

---

## 8 · IPFS migration — later, zero on-chain impact

Ship on Vercel only. When permanence is wanted:

1. Pin each PNG via **Pinata** (not nft.storage — its free upload service was
   discontinued in 2024), triggered by the same warm-up plus a backfill job.
   Store `name → CID` in Vercel KV.
2. `/item/` switches its `image` field to `https://<gateway>/ipfs/<cid>`. Use the
   gateway form, not `ipfs://`, for marketplace compatibility.
3. Done. No transactions, no contract change, no holder action.

The `/item/` route stays a live server **forever**. The on-chain URI is frozen at
your domain; the `image` field inside the JSON is the portable part. That
asymmetry is the whole reason the design works.

Because generation is deterministic, each name is pinned exactly once, ever.

---

## 9 · Pre-launch checklist

- [ ] `emojiverse.xyz` live, both routes answering, before the first mint
- [ ] `normalization.ts` in the front end is byte-identical to the chain's copy —
      assert `frozenTableFingerprint().sha256 === 'ee0cd211…'` in CI
- [ ] `/item/%F0%9F%9A%80%F0%9F%8C%99` (the on-chain suffix for 🚀🌙, verbatim)
      returns 200 JSON, and so does the unencoded `/item/🚀🌙` a human might type
- [ ] `/item/%2523…` (a double-encoding client) still resolves — the second pass
- [ ] `/item/%23%EF%B8%8F%E2%83%A3` returns `#️⃣`'s
      metadata and **not** a 404
- [ ] A variant spelling 308-redirects to the canonical URL
- [ ] `/img/` renders all three subdivision flags, a 4-person ZWJ family, and a
      keycap without shattering them
- [ ] CORS `*` on both routes, verified from a browser console on another origin
- [ ] `SetContent` sent with the production base, verified via `get_nft_content`
- [ ] `scripts/verify-metadata.ts` green against localnet
- [ ] Twemoji attribution in the site footer
