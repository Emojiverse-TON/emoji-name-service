# Round 16 — the broad suite round

Report: `../../AUDIT_R16_BROAD_SUITE.md`.

Each folder carries its own `vitest.config.ts`, because the repo's root config
globs only `tests/**`. Run one with:

```bash
npx vitest run --config audit/round16/<folder>/vitest.config.ts --reporter=basic
```

| folder | angle | tests |
|---|---|---|
| `authz/` | registrar authorization, governance, attestation, commit-reveal | 10 |
| `value/` | value flows, escrow, auctions, pricing, refunds | 19 |
| `nft/` | collection + item, TEP conformance, sync protocol, records | 15 |
| `dns/` | TEP-81 resolution, the real chain walk, lifecycle | 21 |
| `offchain/` | normalization, wrappers, deploy plan, supply chain | 20 |
| `verify-dns/` | adversarial refutation of R16-2 | 10 |
| `verify-sev/` | independent severity assessment across R16 | 15 |
| `refute-high/` | adversarial refutation of R16-1's HIGH escalation | 21 |
| `fixes/` | **regression pins for the two applied fixes** | 12 |

## Important — the verification folders now fail by design

`verify-dns/` and `refute-high/` were written *before* R16-1 and R16-2 were
fixed, and several of their assertions pin the **vulnerable** behaviour. They
are kept as the round's evidence: their failure against the current build is
what demonstrates the fixes work.

Expected failures on the fixed build:

- `verify-dns/R16D1_refute.spec.ts` — V1, V3, V6 (they assert the previous
  holder's records survive and the name resolves to them)
- `refute-high/P3_drop.spec.ts` P3.1 and `P6_clean_operator.spec.ts` P6.1
  (they assert `skippedActions === 1` and a zero refund)

`fixes/` is the folder that pins the post-fix behaviour, and it includes the
over-fix controls — in particular the R12-1-FIX case, a renewal accepted in the
last seconds of grace and delivered past it, whose records **must** survive.
Negative controls were run against reverted and over-tight copies of the
contracts to confirm those pins are load-bearing in both directions.

Everything else in `authz/`, `value/`, `nft/`, `dns/`, `offchain/` and
`verify-sev/` passes on the fixed build.
