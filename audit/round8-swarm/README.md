# Round-8 swarm audit — raw reproduction tests

Eight independent lenses were run against `emoji_resolver_v2` (authorization,
`dnsresolve` byte parsing, record storage, expiry/resurrection, cross-contract
sync, value/bounce/griefing, DoS/state growth, and end-to-end client behaviour).
Six reported before the run was stopped; the adversarial verify phase did not run.

These are the agents' own reproduction tests, preserved verbatim as evidence.
**They are deliberately outside the vitest glob** (`tests/**/*.spec.ts`) because
several of them ASSERT A BUG — they go green only while the defect exists, and
red once it is fixed. Leaving them in CI would invert the meaning of the suite.

Findings still to be dispositioned, in severity order:

1. **`UpdateNameExpiry` resurrects stale bindings** (HIGH, three lenses agreed).
   A renewal re-arms an entry past expiry+grace, restoring the PREVIOUS holder's
   owner and wallet record — the resolver then answers with the seller's address
   for a name the buyer owns, the buyer cannot repair it (403), and the former
   owner regains `SetRecord` write access. `lifecycle.spec.ts`, `sync.spec.ts`.
2. **Record shape poisoning** (MEDIUM, two lenses). `SetRecord` accepts any cell
   for any category; a wrong tag makes a strict client throw rather than return
   not-found. Confirmed against MyTonWallet's `parseSmartContractAddressRecord`,
   whose caller only swallows errors containing `exit_code`. `records.spec.ts`,
   `dnsparse.spec.ts`.
3. **Anycast wallet record** (MEDIUM). The 256 address bits stored and the address
   a `@ton/core` client sends to differ. `records.spec.ts`.
4. **Category-cap state exhaustion** (MEDIUM, unreproduced). Past the dictionary
   limit `SyncNameOwner` for a NEW name fails in the action phase, but the send
   uses `IGNORE_ERRORS` with no bounce — so registration succeeds, the buyer gets
   the NFT, and the name silently never resolves. `records.spec.ts`, `dos.spec.ts`.
5. **`ApplyRegistrar` race** (MEDIUM). A registrar staged by the outgoing admin
   lands under the successor, because Apply is permissionless and runs on its own
   clock. `authz*.spec.ts`.

Two of these files also fail for a benign reason: `wrappers/tonDnsClient.ts` now
prepends the TEP-81 self-reference byte like every production client does, which
shifts the exact bit counts they assert.

When a finding is fixed, rewrite its test as a passing regression test under
`tests/` and delete the copy here.
