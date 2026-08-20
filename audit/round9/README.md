# Round 9 — raw reproduction scripts

Deliberately outside `scripts/` and outside the vitest glob. These are the probes
that produced the round-9 findings, kept verbatim so the numbers in
`docs/ROUND9_FINDINGS.md` can be re-derived rather than trusted.

| file | what it produced |
|---|---|
| `mainnet-root-bytes.ts` | the byte contract of the real config-#4 root and `.ton` collection — the ground truth R9-1's fix matches |
| `derive-codepoint-ranges.ts` | the 41-range whitelist, derived from `wrappers/emoji-table.json` |
| `ascii-name-repro.ts` | R9-2: `paypal` / `аррӏе` / `emoji` minting and resolving |

Run from the repo root:

```bash
npx tsx audit/round9/mainnet-root-bytes.ts
npx tsx audit/round9/derive-codepoint-ranges.ts
npx tsx audit/round9/ascii-name-repro.ts     # now shows 462 on every row
```

`ascii-name-repro.ts` is the one to keep: it is the regression in its rawest form,
and its output flipping back to `exit 0` would mean the floor was removed.
