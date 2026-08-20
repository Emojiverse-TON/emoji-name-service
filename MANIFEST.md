# Emoji Name Service — contracts, R31 final

**Built:** 2026-08-19 · **Compiler:** Tolk **1.4.2** (`@ton/tolk-js`)
**Round:** **R31** (R30-1 · R30-2 · R31-1 · R31-2 · R31-3), over R26

> **R31 — ALL FOUR CODE HASHES MOVED AGAIN.**
>
> | | R26 | R31 | why |
> |---|---|---|---|
> | `emoji_registrar_v4` | `B14FE09011DBA7E4` | **`429B0BC5A0DABB93`** | R30-1 ZWJ-continuer rule · R30-2 CancelAuction guard hoisted |
> | `emoji_nft_item` | `61C10A364B38EF07` | **`AA2B986243C3679A`** | R31-1 record doors refund not throw · R31-2 peer-loop guards |
> | `emoji_nft_collection` | `650EAADF5DFC425A` | **`5906AEC77F285718`** | R31-2 peer-loop guards · R31-3 self-reference guards |
> | `emoji_resolver_v2` | `5313741FF4CCE412` | **`F361D2B140F00C86`** | R31-2 peer-loop guards · R31-3 self-reference guards |
>
> The R26 round (R26-1/1b · R26-2 · R26-3 · R26-4 · R26-5 · R26-6) moved all four
> from R25 as well: `EB32B1E63089E2BA` / `6BDFC95F0726B9FB` / `83BF3A15E5CC2C9E` /
> `7BFE19CF5355A12E`.
>
> Every item address derives from the collection address, and the collection
> address derives from the collection code plus its genesis storage — which
> carries the registrar address. **Re-mine the vanity salt. Any salt mined before
> this build is dead, and it cannot be changed after the first mint.**
>
> **The salt cannot be mined until the production deploy config is frozen.**
> Measured on this build, changing one input at a time at a fixed salt, the
> collection address moves for **22** of them: admin, signer public key,
> `vanitySalt`, both metadata URIs, the royalty numerator/denominator/destination,
> `feeDestination`, `referralBps`, `adminTimelock`, both commit windows,
> `permanentPrice`, all five prices, and the registrar/collection/item code hashes.
> `scripts/mine-vanity-address.ts` refuses to run against placeholder values rather
> than spending an hour producing a dead salt.
>
> **R31-F8: freezing is now mechanical, not procedural.** The miner writes all 22
> inputs plus the salt, the expected addresses and the four code hashes to
> `deploy-config.json`; `scripts/deploy-localnet.ts` reads that file, refuses every
> address-affecting env var, and aborts before sending unless the digest, the
> round-tripped config, all three addresses and the four on-disk code hashes
> reproduce. Following the miner's printed instruction used to produce a
> *different* address — salt 12345: mined `EQCxQ2ss…dZzLTMkh`, deployed
> `EQAD6Ksv…tlNUVdui` — because the two scripts read different environment.
> Full enumeration and mutation proof: `audit/round31/deploy/`.
>
> **The normalization policy hash also moved**, because `BEHAVIOUR_VECTORS` gained
> vectors that were previously dead — three of them short-circuited on a blocked
> confusable before they ever reached the tier counter, so the published
> fingerprint could not see `MAX_EMOJI_COUNT`, `MAX_NAME_BYTES` or the R8-10 byte
> scan change:
>
> ```
> R25   0xfb9bc93607607fe169c55b2d7147505a49297cec1bb1c75b7e0ee1d33f252de8
> R26   0x402b2df3ab54a028a53fa8312b668485b8bfaa6d0a1bfc3928680e911b77dd78
> ```
>
> Publish the **R26** value with `SetNormalizationPolicy`. Preflight H-9 compares
> the chain against `wrappers/normalization.policyHash()`, so it will catch a
> stale paste — but only if you run preflight in strict mode (`MAINNET=1`).

> **R25-ATTR — attribution header, 2026-08-17.** A five-line comment block
> (`emojiverse.xyz` / `x.com/emojiverse_xyz`) was inserted after the title line of
> each of the four `.tolk` sources. Comments are stripped by the compiler, so that
> edit moved no code hash — only the source digests, which are the sha256 of the
> `.tolk` text. **The R26 movement above is a real code change, not this.**

Compiled from a **clean tree** (`rm -rf build && node build.mjs`) immediately
before packaging. All four hashes reproduce the published figures.

---

## The four shipping contracts

| Contract | Code hash (short) | BOC bytes |
|---|---|---|
| `emoji_registrar_v4` | **429B0BC5A0DABB93** | 19,594 |
| `emoji_nft_collection` | **5906AEC77F285718** | 4,208 |
| `emoji_nft_item` | **AA2B986243C3679A** | 2,307 |
| `emoji_resolver_v2` | **F361D2B140F00C86** | 1,876 |

### Full code hashes

```
emoji_registrar_v4    b14fe09011dba7e4abf7d15233b24c2eaddf8b58d5055be3e3a2d0441d5dbca9
emoji_nft_collection  650eaadf5dfc425aae02e9da66f8d8fb3a20fd2fe8983f47495278f929767d99
emoji_nft_item        61c10a364b38ef07eee13cf07f9c66347c206961630c5fc4e591a00621cc94a3
emoji_resolver_v2     5313741ff4cce412f7597d8e11864a7bb5fc88c5748cdf92f5b6ec29e793fc51
```

### Source digests (sha256 of the `.tolk` file)

```
emoji_registrar_v4    2b2e3f252968762fabd509bd03eac55a21ef45072ec5ca41defd3f951f08ea8e   404,337 bytes
emoji_nft_collection  1ffc8cad23e86e53fbb17bb4d0c19ec538bed515c9ba080ff3ba9744683b314c    95,625 bytes
emoji_nft_item        9160e21779e5ee19c955446e95e797c044aed42d9c06ae8b4d84d2b511582279   145,758 bytes
emoji_resolver_v2     f0473f549f8d8622be0d020dbfe5a8930b089424d16dafb8f96625150321bb84    39,389 bytes
```

---

## Verifying this package

```bash
npm i @ton/tolk-js@1.4.2 @ton/core
node build.mjs                 # recompiles contracts/ -> build/
```

Then compare against the table above. A hash that does not reproduce means the
source and the BOC in this archive disagree — do not deploy it.

To check a BOC without recompiling:

```js
import { Cell } from '@ton/core';
import { readFileSync } from 'node:fs';
const c = Cell.fromBase64(readFileSync('build/emoji_registrar_v4.boc.b64', 'utf8').trim());
console.log(c.hash().toString('hex'));   // eb32b1e6…
```

---

## ⚠ Read before deploying

**1 · Item addresses derive from the COLLECTION ADDRESS, not the collection code.**
`contractAddress(itemCode, itemInitStateCell(index, collectionAddress))`. The
collection address is a function of the collection code *and its genesis storage*
— which includes the registrar address, and therefore the registrar code. So any
change to the registrar or the collection moves **every item address**.

**Any vanity salt mined before this build is dead. Re-mine before deploying, and
it cannot be changed after the first mint.**

**2 · Publish the normalization policy before the first issuance.**
`SetNormalizationPolicy` with `wrappers/normalization.policyHash()`, *before*
`LockNormalizationPolicy`. It is **write-once-nonzero**: `policyHash == 0` is
refused with 466 by design, so a deployment can never be returned to "not yet
published" — only moved forward, and only while unlocked. Preflight **H-9**
compares the chain value against the build value; it must be green, not amber.

**3 · The signer service must bind two invisible fields.** The attestation
preimage commits to `boundSender` (R24-1) *and* the policy hash (V7-29). Both are
invisible on the wire, and both fail as a plain **402 with compute exit 0** —
`Reveal` is a paid path, so the refusal rides in a `RejectedRefund` body, not an
exit code. A script that checks the exit code sees success.

**4 · The registration value floor.**
`register = priceRegister(count, years) + 0.538 + 0.003 × nameBytes + 0.012 × resolverCount()`.
Quote `registerOpsBudget(nameBytes)` from the contract — but **not** before the
collection is wired, because it reads 0.5 too low until then.

**5 · The transfer value floor is 0.04 GRAM** (`forward_amount + 0.04`), and the
refusal is a `throw`, not a refund. A bounce-stripping wallet that under-funds
loses its whole attachment.

---

## What is in this archive

```
contracts/     the four Tolk sources, exactly as compiled
build/         the compiled BOCs, base64, one file each
wrappers/      the TypeScript that builds message bodies and derives addresses
               (EmojiRegistrarV4, EmojiNft, EmojiResolverV2)
wrappers/normalization.ts + emoji-table.json
               the frozen namespace. policyHash() fingerprints the JSON, so
               EDITING THE TABLE CHANGES THE ON-CHAIN POLICY.
build.mjs      the compile script
```

Not included: the audit suites, deploy/preflight scripts, integrator kit and
docs. Those live in the full repository — this archive is the contracts and the
minimum needed to reproduce and address them.

---

## Verification status at time of packaging

| | |
|---|---|
| `verify:hashes` | all four match a fresh compile |
| R26 regression pins | `tests/R26NamespaceInvisibles.spec.ts` + `tests/R26ItemShapes.spec.ts`, **18/18** |
| R26-1/R26-2 over-fix control | **0 of 2,055** frozen units broken, measured against the shipped bytecode |
| Private-network rehearsal | R25: full deploy, wiring, registration, DNS walk, transfers, records, revenue, renewals and a live auction settle on MyLocalTon — **must be re-run on the R26 build** |

### Not green, and not to be treated as green

| Gate | State |
|---|---|
| TSA symbolic ratchet | **STALE.** `scripts/tsa-gate.mjs` reports the registrar and item ceilings were measured against `EB32B1E6…`/`6BDFC95F…`, not this build. The tool SKIPS rather than passes — "a skip, not a pass. The arithmetic==0 property is NOT checked on this run." Re-measure before launch. |
| `docs/config-baseline.txt` | **INCOMPLETE.** Holds params 18 and 43 only; 8/20/21/22/23/24/25/44/45 were dropped in a hand-edit. `tests/R10WireFormat.spec.ts` R10-10c is red as a result. One command fixes it — see the footer of that file. |

**R26 found four contract defects** where R25 found none, and all four are now
fixed. Two were namespace-floor holes that let an invisible variant of any name
be accepted by the on-chain oracle and refused by the signer; two were item arms
that ate a bounce-stripping wallet's attachment. Details in `README_BACKEND.md`
and in the two regression specs above. The remaining open items are apparatus —
see the launch-readiness report.
