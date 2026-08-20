# TSA round 8 — symbolic execution over the current bytecode

**July 30, 2026 · TSA v0.5.3 · driven c4 from `scripts/tsa-state.ts`**

## Provenance, stated plainly

TSA (TON Symbolic Analyzer) is the engine behind `espritoxyz/ton-ai-audit-skill`,
advertised at **tonsec.dev/smart-contract-audit-agent**. It is operated by **Esprito
Tech QFZ LLC**. Nothing on that page claims TON Foundation affiliation, and I could
not find any — so it is a good third-party tool, not an official TON audit. Worth
knowing before citing it to anyone.

It works on the **compiled BoC**, which is why it applies here at all: this project
is Tolk, not FunC, and most TON tooling assumes FunC sources.

Reproduce:

```
npx tsx scripts/tsa-state.ts build/tsa8
scripts/tsa-round8.sh
```

## Why this run exists

Round 8 moved three of the four contracts, so every prior TSA result was stale:

| contract | round-8 change | hash |
|---|---|---|
| `emoji_registrar_v4` | R8-3/R8-4 confusable byte ranges, R8-7 renewal push | `02D581789F2B2251` |
| `emoji_nft_collection` | R8-1 `dnsresolve` stub + DNS pointer, R8-6 handover clear | `94C259AAB7939635` |
| `emoji_resolver_v2` | R8-2 dead-entry drop | `80F5745235B51CAD` |
| `emoji_nft_item` | unchanged | `CE3DE1F68A52A34A` |

## Method — the part that decides whether any number means anything

**Storage.** A TSA run is worth exactly as much as the c4 you give it.

- No `-d` → c4 unconstrained → TSA reports states no real execution can reach.
- Pristine deploy c4 → most branches unreachable by construction. This is what
  produced round 6's misleading headline of *2 results*, which read as a clean bill
  of health and was nothing of the kind.
- **Driven c4** → `scripts/tsa-state.ts` runs the real stack in `@ton/sandbox` —
  three registrations, an NFT collection, a wired resolver, and a live singles lot
  holding a **500 GRAM custodied bid** — and exports whatever state that produces.

Round 8 used driven c4 throughout. The custodied bid matters: the drain check asks
"can anyone withdraw", and the only large sum this system ever holds is an auction
bid. Analysing it with an empty auction dict answers a question nobody asked.

**Controls.** A drain check reporting 0 is worthless unless a harness that *can*
report non-zero does. Every drain line below is paired with a positive control on
the same contract and the same state.

## Results

```
=== standard analysis, DRIVEN storage ===
emoji_registrar_v4      197 results   {cell-underflow: 102, user-defined-error: 95}
emoji_nft_collection     72 results   {cell-underflow:  41, user-defined-error: 31}
emoji_nft_item           33 results   {cell-underflow:  21, user-defined-error: 12}
emoji_resolver_v2        46 results   {cell-underflow:  18, user-defined-error: 28}

=== drain-check + positive control ===
drain-registrar           0        control-registrar    1
drain-collection          0        control-collection   1
drain-resolver            0        control-resolver     0   <-- see below
```

Against round 7, on the same method:

| contract | r7 | r8 | delta |
|---|---|---|---|
| collection | 50 | 72 | +22 |
| resolver | 35 | 46 | +11 |
| item | 30 | 33 | +3 |
| registrar | 197 | 197 | 0 |

**The registrar is unchanged at 197 despite R8-3/R8-4/R8-7.** Those changes added
byte comparisons and swapped one helper call; they opened no new symbolic
state-space, which is the expected and desired shape for a change of that kind.

**The collection's +22 and the resolver's +11 are the new code**, and they are the
result to interrogate rather than to accept: R8-1 added a get method, three ops and a
nested storage cell; R8-2 added a branch.

## The two results that needed reading rather than reporting

### 1. `control-resolver = 0` is correct, not a broken harness

By this project's own rule a zero control voids the drain line above it. Here the
rule needs a carve-out, and finding out why is the more useful result:

**`emoji_resolver_v2` contains no outbound message capability whatsoever.** A grep
for `createMessage`, `.send`, `SEND_MODE`, `reserveToncoins` and `refundExcess`
returns nothing. It is a pure state contract.

So a positive control asking "can any value leave this contract" *cannot* fire, and
the drain answer is **by construction rather than by search** — which is a stronger
statement than TSA could have made anyway. The resolver cannot pay anyone because it
has no code that pays.

The trade this buys, stated rather than hidden: **value sent to the resolver is
unrecoverable.** Its ~5 GRAM is storage funding and is spent on rent, but an
accidental large transfer would be lost. For a contract that should never custody
user funds, no-send is the safest possible design and the lost-funds case is an
operator error, not an attack surface.

### 2. The `cell-underflow` reports are not on the client-facing surface

59 underflow reports across the collection and resolver. TSA reaches these by
feeding symbolic message bodies, so most are artifacts of a body shorter than the
parser expects — the class this project's TSA notes have flagged since round 6.

But `dnsresolve` is the one surface an untrusted party can call directly, and an
uncaught underflow there is an exception on a wallet's send screen rather than a
clean miss — precisely the R8-9 class. So it was checked empirically instead of
argued:

**800 hostile `dnsresolve` calls** against the collection and the resolver — random
bit lengths 0–1023, random reference counts, random categories:

```
   346  collection:THREW 70      54  collection:exit0
   346  resolver:THREW 70        54  resolver:exit0
```

**Only exit 0 or throw 70.** No cell underflow is reachable through the get method a
client calls, and `resolved_bits` never exceeded the query length in any of the 800.
Throw 70 is byte-misalignment and is exactly what the reference root does, so every
client's existing error handling already covers it.

## What TSA could not reach

**SHA256U.** TSA v0.5.3 does not implement `TvmAppCryptoSha256uInst`. The registrar's
`assertCanonicalName` opens with `s.bitsHash() == nameHash`, so every path behind
that check is cut short. **The issuance path is under-covered by this tool**, and its
coverage comes from the sandbox suite instead — which is where the R8-3/R8-4/R8-10
byte-check work was verified.

That is a real limitation and it happens to fall on the most valuable surface, so no
TSA result should be read as covering registration.

## Verdict

TSA found no drainable value on any of the three contracts that can hold it, with a
working positive control on two of them and a structural argument on the third. The
symbolic state-space did not grow on the registrar despite three round-8 changes, and
the growth on the collection and resolver is accounted for by the code those changes
added. The one class that would have mattered to an integrator — an uncaught throw on
the client-facing get method — was checked directly and is closed.

**What this does not prove.** TSA is a symbolic executor with a 240-second budget per
contract and a missing hash primitive; it explores paths, it does not reason about
economics, ordering across contracts, or intent. Every serious finding in this project
across four audit rounds has come from adversarial reasoning about *sequences*, not
from single-contract path exploration — R8-6 (a staged pointer surviving a handover),
R8-2 (a renewal resurrecting a dead binding), R7-13 (a referral paid to the payer).
TSA is worth running and is not close to sufficient.
