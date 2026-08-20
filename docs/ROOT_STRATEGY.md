# Root Strategy — `.emojiverse.ton` and `.emoji`

**Decision (July 2026):** the project uses exactly two roots. `.gram` is dropped —
crowded, already operated by others, and it bought nothing the two below don't.

## The mainnet root, measured

Everything below used to rest on reading TEP-81 and the docs. It no longer does.
On 2026-07-30 the actual root contract named by blockchain config parameter #4 was
pulled off mainnet — code and storage — along with every account it points at, and
loaded into the sandbox. `tests/MainnetDnsChain.spec.ts` (15 tests) asserts what
they do; `scripts/mainnet-dns-walk.ts` prints it as a trace. No node, no network,
runs in CI.

```
config #4 = Ef_lZ1T4NCb2mwkme9h2rJfESCE0W34ma9lWp7-_uY3zXDvq   (masterchain)
```

**Its entire storage is three addresses — 801 bits, no dictionary, no public key,
no setter.** The zone table is compiled into the code as three literal
comparisons, and `recv_internal` drops every message it receives. Three findings
follow, and each changes something we had written down wrong.

### 1. The root serves exactly three zones

| query prefix | bits consumed | delegates to |
|---|---|---|
| `ton\0` | 24 (`ton`) | TON DNS Domains collection |
| `me\0t\0` | 32 (`me\0t`) | **Telegram Usernames collection (Fragment)** |
| `ton\0www\0` | 56 (`ton\0www`) | the `foundation.ton` domain item |

`emoji`, `emj`, `me`, `tg`, `vcard` and `eth` all return `resolved_bits = 0`,
which in TEP-81 means **lookup failed**, not "try elsewhere". So:

- **`.emoji` is unreachable from the canonical root today.** That was always the
  assumption; it is now a measurement.
- **Acquiring `emoji.ton` does not produce `🚀.emoji`.** `emoji.ton` would be a
  domain *item* under the `ton` zone. A wallet asked to resolve `🚀.emoji` sends
  the root `emoji\0🚀\0`, the root returns 0, and the walk is over before
  `emoji.ton` is consulted. `🚀.emoji.ton` and `🚀.emoji` are different names
  reached by different paths, and only the first one exists.

### 2. `t.me` is a PEER of `.ton`, not a child — and that is the precedent

This kills a hypothesis worth killing out loud. The docs describe `.t.me` as "a
delegated sub-resolver on the same infrastructure", which reads like Fragment hung
its usernames off a `.ton` domain. It did not. `t.me` is a **two-label entry in
the root's own code**, resolved in a single hop, jumping straight to Fragment's
collection without ever touching the `.ton` zone.

Two consequences, one bad for us and one good:

- **Bad:** there is no client-side back door. A wallet resolving `durov.t.me` runs
  the ordinary TEP-81 walk from config #4 — it does not hardcode Fragment's
  address. So "`.t.me` proves you can ship a TLD without the root" is false, and
  we are not going to claim it.
- **Good:** the root's zone list is **not `.ton`-only by principle**. It already
  carries a second commercial zone, plus `www.ton` — a purely editorial vanity
  entry pointing at one specific domain item. A `.emoji` entry is
  *technically identical in form* to two things the root's author already chose to
  do.

### 3. The root is immutable, so the ask is a new root — which makes it concrete

There is no admin, no owner key, no upgrade path, and no message the current root
will act on. Its zone list cannot be extended. Adding `.emoji` therefore means
**deploying a new root contract and repointing config parameter #4 at it** — a
masterchain config change requiring validator consensus.

That sounds worse than the old framing and is actually better, because it makes the
ask reviewable instead of vague. The deliverable is not "please support us"; it is
a candidate root contract that is the current root **plus one comparison**, with
the three existing zones byte-identical and a test suite proving every current
name still resolves. Whoever reviews it is diffing three cells, not trusting us.

> **Do not overstate this.** A config-#4 change is still validator consensus and
> Foundation buy-in, and wallets still filter non-`.ton` input (below). This
> section makes the ask legible; it does not make it likely, and nothing in the
> launch plan depends on it.

## One resolver, two parents

You do **not** need two resolvers. The resolver answers on the bare label hash, so
both parents delegate to the **same deployed resolver address** and a name
resolves identically under either.

> **This is now enforced by `tests/R7RootAgnostic.spec.ts` (R7-21), not by a grep.**
> It was previously backed by "zero occurrences of any parent name in the source",
> which cannot see a *behavioural* dependency, plus `scripts/dual-root-verify.ts`,
> which could not run at all (it wants a `scripts/localnet-state.json` nobody has
> and reads `build/*.compiled.json`, a format `build.mjs` never emitted). The one
> technical claim underpinning this whole strategy was unenforced.
>
> The suite registers ONE name and resolves it through a `.ton`-style domain item,
> a native TLD root, a full three-hop `.ton` chain, and four unrelated parents
> deployed a month later — asserting the same terminal address every time.

```
emojiverse.ton  --dns_next_resolver-->  ┐
                                        ├--> EmojiResolverV2  --> 🌈✨ = EQ...
config #4 root (.emoji)  ------------->  ┘
```

Registering once makes the name work under both. No second registration, no
duplicate state, no migration for existing holders.

### How it actually works — and the line of code it depends on

Building R7-21 corrected an assumption worth writing down. The two roots do **not**
hand the resolver the same query:

| path | what the resolver receives |
|---|---|
| `.ton` domain item (consumes the self-reference byte, then delegates) | `🌈✨\0` |
| native `.emoji` root (consumes its own label, leaves the separator) | `\0🌈✨\0` |

Root-agnosticism is therefore **not** "every parent produces identical bytes". It
is that `dnsresolve` **accepts both shapes** — the leading-`\0` skip near the top
of the get-method — and normalises them to the same label.

**That skip is load-bearing for the `.emoji` strategy, not a politeness toward
sloppy clients.** Remove it and `.emojiverse.ton` keeps working, every other test
stays green, and a native `.emoji` root returns `(0, null)` for every name. The
`.emoji` option would die with no red test anywhere. R7-21 has a dedicated
assertion for exactly this (`THE BRIDGE: …`).

A second thing the chain test found: a parent that resolves a **label** must leave
the trailing `\0`. TEP-81 requires a non-root resolver's query to begin with `\0`,
and the client passes only the unresolved remainder with no chance to prepend
anything — so the separator has to survive as the remainder's first byte. A parent
that eats `emojiverse\0` hands the next hop a bare label it cannot delegate,
because delegating means returning `resolved_bits` less than the query length, and
the only value available is 0 — which means FAILED.

**Both halves of that are now confirmed against production bytecode**, and the
split is exactly where the table above says it is:

| production contract | asked | consumes | hands on |
|---|---|---|---|
| config-#4 root | `ton\0foundation\0` | `ton` (24) | `\0foundation\0` |
| `.ton` collection | `\0foundation\0sub\0` | `\0foundation` (88) | `\0sub\0` |
| `.ton` domain item | `\0sub\0` | `\0` (8) | `sub\0` |

Zone resolvers leave the separator. The terminal item eats it as its
self-reference byte and hands the remainder bare. **A resolver sitting under a
`.ton` domain and a resolver sitting under a native TLD are therefore asked
different bytes for the same name**, which is why the leading-`\0` skip has to be
conditional. `contracts/dns_parent.tolk` mode 3 is the zone shape and mode 0 is the
item shape; both are now backed by the real thing rather than by our reading, and
mode 2 (eat the separator) is confirmed as the behaviour no production contract
exhibits.

## The two roots are NOT equivalent in difficulty

This is the part that matters for launch planning.

### `.emojiverse.ton` — works today, permissionless
Acquire the domain, set `sha256("dns_next_resolver")` to the **collection**
address. That is the whole mechanism.

> **R12 changed this target.** It used to be the resolver address. Records now
> live in each name's own NFT item and the collection is the router that finds
> them, so a parent pointed at the legacy resolver returns `resolved_bits = 0`
> and the entire zone goes dark. Verified against real mainnet bytecode in
> `tests/MainnetDnsChain.spec.ts`. No permission from TON, no governance, no wallet
cooperation beyond standard TEP-81 support — which Tonkeeper and MyTonWallet
already implement for their own subdomains.

**This is your launch root, and the whole path is now green against production
bytecode.** `tests/MainnetDnsChain.spec.ts` takes a real `.ton` domain item off
mainnet, sends it the one owner message (`change_dns_record`, op `0x4eb1f0f9`,
category `sha256("dns_next_resolver")`), and walks `❤️❤️❤️.<that domain>.ton` from
the config-#4 root:

```
mainnet root  ->  mainnet .ton collection  ->  mainnet domain item  ->  our resolver  ->  wallet
   ton (24)          \0foundation (88)              \0 (8)              ❤️❤️❤️\0 (terminal)
```

Four hops, three of them production code we do not control, walked by
`wrappers/tonDnsClient.ts` — the generic client written to hand to a wallet team.
The same suite confirms a non-owner cannot set that record (exit 411) and that an
unregistered name returns not-found at the last hop rather than resolving to
something wrong.

That closes the last gap between "our tests pass" and "the product works": the
suffix slice is no longer one we built ourselves.

Users type `🌈✨.emojiverse.ton`.

### `.emoji` — a native TLD, and a governance play
A native top-level domain is **not** a `.ton` subdomain. It requires the root named
by **blockchain config parameter #4** to serve the `emoji` zone. Since that root is
immutable (see *The mainnet root, measured*), this means a new root contract plus a
masterchain config change — validator consensus and TON Foundation support.

Two things to be clear-eyed about:

1. **The bar is high and the horizon is long.** This is earned with demonstrated
   traction, not requested at launch.
2. **Even with the root wired, wallets currently block it.** Our own testing
   found OpenMask rejects non-`.ton` TLDs at *input validation* — before
   resolution is ever attempted. So a config-#4 entry alone does not make
   `🌈✨.emoji` typeable; each wallet also has to stop filtering it.

The protocol side already works, and it is now regression-tested rather than
demonstrated once: `tests/R7RootAgnostic.spec.ts` walks a native-TLD root to a
correct answer on every CI run, and `scripts/p1-dns-walk.ts --sandbox` prints the
byte trace hop by hop. The blockers are governance and client-side input filters,
neither of which is a contract problem.

**What to hand a wallet team or the Foundation.** The ask is small and specific,
which is the point:
1. stop rejecting non-`.ton` TLDs at input validation (the OpenMask behaviour above);
2. resolve via the standard TEP-81 walk — no emoji-specific code, no special cases;
3. a `.emoji` zone in the config-#4 root pointing at one address.

Everything else already conforms. Two things are runnable evidence rather than
argument: `scripts/mainnet-dns-walk.ts` walks the **real** root and the **real**
`.ton` contracts into our resolver, and `scripts/p1-dns-walk.ts` prints the byte
trace hop by hop. Neither contains a line that knows anything about emoji.

For item 3, the honest framing to lead with — because whoever reads it will check —
is that their current root is immutable and three zones long, that one of those
three (`t.me`) and one vanity entry (`www.ton`) were editorial choices, and that
what we are proposing is a diff of three cells against code they already run.

**Treat `.emoji` as the destination, not the launch configuration.**

## What this means in practice

| | `.emojiverse.ton` | `.emoji` |
|---|---|---|
| Available at launch | **yes** | no |
| Requires | buying a domain | TON governance + wallet changes |
| Contract work | none | none |
| Resolves via | the same resolver | the same resolver |
| Effort to add later | one `dns_next_resolver` write | out of your hands |

The architecture cost of pursuing `.emoji` later is **zero** — which is exactly
why the root-agnostic invariant was worth protecting, and why it is now a test
that fails loudly instead of a sentence that reads well.

## Buy `emojiverse.ton` quietly, and buy it first

It remains the single genuinely snipeable asset in the project. Everything else
is a contract you deploy; this is a name someone else can take once they know you
want it. Acquire it **before** any public deployment, testnet announcement, or
GitBook page that names it.

## One product decision this forces

Both roots resolving the same name is good for reach and bad for consistency.
Pick **one canonical display form** and use it everywhere — GitBook, the mini-app,
marketing, the send-confirmation screen:

- Inside the mini-app and bot, users type the bare name `🌈✨` — you control
  resolution there, no suffix needed. Unchanged.
- Externally, the canonical string should be **`🌈✨.emojiverse.ton`** at launch.

If `.emoji` ever lands, migrating the canonical form is a marketing change, not a
technical one, and `.emojiverse.ton` must keep working permanently regardless —
belt and braces that never stops working.

## Superseded

Earlier docs referenced `emoji.ton` as the parent and `.gram` as a partnership
rung. Both are dropped. The three-rung ladder in
`INTEGRATION_FLEXIBILITY.md` collapses to two: **`.emojiverse.ton` now**, and
**`.emoji` via governance later**.

**On `emoji.ton` specifically.** It is owned (reportedly 300 GRAM, by a holder with
a large `.ton` portfolio), and buying it would buy `🚀.emoji.ton` — a name one
label longer than `🚀.emojiverse.ton` and no closer to `🚀.emoji`. The zone probe
in `tests/MainnetDnsChain.spec.ts` is the proof: the root returns 0 for anything
under `emoji`, so a client resolving `🚀.emoji` never reaches any `.ton` domain,
however it is named. Any earlier phrasing suggesting `emoji.ton` puts you "one dot
from" `.emoji` was wrong and is retracted.

If `emoji.ton` is ever bought it should be for the string, as defensive branding —
not as a resolution path.
