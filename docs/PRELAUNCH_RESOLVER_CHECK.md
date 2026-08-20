# Pre-Launch Resolver Verification — against the REAL TON DNS root

> **RUN, AND PASSED — 2026-08-12.** This procedure was executed on mainnet.
> `🧪🧪.emojiverse.ton` resolves and delivers funds on **Telegram Wallet, the
> Tonkeeper web app and the Tonkeeper phone app** (founder-verified). See
> § "The one number to record" for the answer and its limits. The teardown in
> step 5 has **not** been done: the delegation is live, pointing at the throwaway
> resolver, and re-pointing it at the production collection is now a migration of
> a working surface — `docs/ECOSYSTEM_ADOPTION_PLAYBOOK.md` § P1.

## The gap this closes
Every test so far walked `MockRoot -> resolver` on the local network. The real
chain walks `config #4 root -> emojiverse.ton -> your resolver`, and that link
has never been exercised. Neither has any production wallet's client-side
handling of an emoji subdomain under a real `.ton` parent.

Finding a problem here on a throwaway name costs a few GRAM. Finding it on
launch day costs the launch.

## Exposure — read before starting
- Deploying an unlabelled resolver contract reveals nothing.
- Setting `dns_next_resolver` on `emojiverse.ton` **is** visible to anyone who
  inspects that domain. You own it publicly already, so the name itself is not
  the secret — but do not bind anything meaningful.
- Use a **deliberately boring** test name. 🧪🧪 or similar. Never a premium
  single, never anything on a drop list.

## Order of operations

### 0. Confirm control (browser, 2 minutes)
Open `https://tonviewer.com/emojiverse.ton`.
- The NFT owner must be the wallet you will send from.
- **Check whether `dns_next_resolver` is already set.** If it is, the next step
  overwrites it and any existing subdomains stop resolving.

### 1. Deploy the resolver
A plain contract deployment, ~0.1 GRAM. For this test set both `admin` and
`registrar` to your own wallet so you can write records directly — the real
registrar takes over at launch.

### 2. Delegate the domain
Send `change_dns_record` (op `0x4eb1f0f9`) to the **domain NFT contract**:

| field | value |
|---|---|
| key | `sha256("dns_next_resolver")` |
| value cell | `0xba93` (16 bits) followed by the **collection** address (R12: not the resolver) |
| attach | ~0.05 GRAM |

Tonkeeper and MyTonWallet both accept a raw BOC payload. `dns.ton.org` exposes a
form for the same record if you prefer a UI.

### 3. Bind one throwaway name
Two messages to the resolver: `SyncNameOwner` to register ownership, then
`SetRecord` binding the wallet category. Verify the resolver answers directly
via its `dnsresolve` get-method — that proves the contract, not the walk.

### 4. THE ACTUAL TEST — the full walk
Resolve `🧪🧪.emojiverse.ton` the way a wallet does, through the real root.

Then the client-side half, which no script can check:
- **Tonkeeper mobile** — type the full name in the send field. Does it accept
  the emoji? Does it resolve?
- **MyTonWallet extension** — same.
- **Tonviewer** — search the name.

A failure here is a **client finding, not a contract bug**. It tells you which
wallets you may honestly claim compatibility with — which is a marketing
constraint worth knowing before you write the marketing.

### 5. Tear down
Clear the test record. The delegation itself can stay: it points at a contract
you control that serves no names. At launch, re-point it at the **production
collection** — R12 moved records into each name's item and made the collection the
router, so the collection is the delegation target for every role.

## What this does NOT test
- The registrar, NFT layer, auctions or referrals — all covered by the local
  audits and unchanged by this.
- Native `.emoji`. That needs config #4 and is a separate, later question.

## The one number to record — RECORDED

Whether **Tonkeeper mobile** accepts emoji in the send field. It is the wallet
with the most Telegram-adjacent users, and the answer determines whether your
external-wallet story is "works today" or "works in wallets that don't filter
input." Everything downstream in positioning follows from it.

**Answer: it accepts them. The story is "works today."** `🧪🧪.emojiverse.ton`
was typed into the send field of the **Tonkeeper phone app** and the funds
arrived. Same on the **Tonkeeper web app** and on **Telegram Wallet**, which was
not even on this list because it was assumed unknowable. Founder-verified in use
on mainnet, 2026-08-12 — a first-hand report, not a source reading.

**The limits of that answer, which positioning must respect:**
- It is `.emojiverse.ton`. **`.emoji` is untested in every one of them** and
  still 404s upstream.
- Tonkeeper's client-side `< 8` UTF-16 gate is untouched — the verified name is
  19 units, so this test could not have tripped it. `☀.emoji` (7 units) is still
  expected to be rejected before any network call.
- MyTonWallet is still a **no**: every `baseFormat` regex is `[-\da-z]`, so emoji
  labels fail their pre-filter in every zone, including `.ton`.
- It proves resolution, not the NFT layer. The delegation still points at the
  throwaway resolver from step 1, which is not a collection.
