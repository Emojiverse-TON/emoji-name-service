# Setup

```bash
npm ci
npm run build      # must print the hashes in README.md
npm test           # 290
```

If `npm ci` hits an ERESOLVE peer conflict, use `npm install` — the pinned set
in `package.json` is known-good together.

**`@ton/tolk-js` is pinned to exactly 1.4.2.** A minor bump changes codegen,
which changes the code hashes, which invalidates the mined vanity address and
every NFT item address derived from the collection. Do not run
`npm audit fix --force`; the flagged advisories are dev-only tooling.

## Emulator note

Tolk 1.4.2 emits TVM v11+ opcodes (`INMSG_*`, `LDSTDADDR`). Some published
`@ton/sandbox` builds ship an older emulator that rejects them with exit 6. If
every test fails that way, your emulator is too old — `npm run verify:scan`
still works, since it needs no emulator at all.

## Local network

MyLocalTon (`mylocalton-docker`) needs config param #8 set to **TVM version 14 /
capabilities 1006**, or the contracts will not run. Compiled contract JSON is
**base64, not hex**.
