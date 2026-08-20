// mine-vanity-address.ts — FREEZE THE DEPLOY CONFIG, then find a vanitySalt that
// gives the NFT collection an address ending in a chosen suffix (default:
// "Emoji", any capitalisation).
//
//   MNEMONIC="…24 words…" COLLECTION_URI=… COMMON_URI=… SIGNER_SEED=… ROYALTY_DEST=… \
//       SUFFIX=Emoji WORKERS=8 npx tsx scripts/mine-vanity-address.ts
//
//   MINE=0 …  don't search; freeze the config at VANITY_SALT (default 0). This is
//             how a localnet rehearsal gets a config file in one second instead of
//             an hour, and it goes down the IDENTICAL code path.
//
// WHAT IT WRITES, AND WHY THAT IS THE POINT
// -----------------------------------------
// `deploy-config.json` (DEPLOY_CONFIG=), containing EVERY input to
// `buildDeployPlan`, the mined salt, the expected registrar/collection addresses
// and the four `build/` code hashes it mined against. `scripts/deploy-localnet.ts`
// takes that file and nothing else: it refuses every address-affecting env var,
// and it re-derives the addresses from the file and aborts unless they match.
//
// Before R31-F8 this script printed `VANITY_SALT=<salt> npx tsx
// scripts/deploy-localnet.ts` and following that instruction produced a
// DIFFERENT address, because the two scripts read different environment.
// Measured, salt 12345:
//
//     miner  (ROYALTY_DEST set)  EQCxQ2sswQLyD13NxB_-QQxXDz94QOkycuEdZepKdZzLTMkh
//     deploy (royalty -> admin)  EQAD6KsvfXco_Se6bvcbDnCB3wiRg8RMecInPjKotlNUVdui
//
// WHY THIS MUST RUN BEFORE DEPLOY
// A TON contract address is the hash of (code + initial data). You cannot pick
// one; you search for one. `vanitySalt` is an inert field in CollectionStorage
// whose only purpose is to move that hash. Because the address depends on the
// CODE hash too, any later change to emoji_nft_collection.tolk invalidates the
// result — mine only once the contract is final. And every NFT item address is
// derived from the collection address, so this must be settled before the first
// mint or every item moves.
//
// DIFFICULTY
// TON user-friendly addresses are 48 base64url chars over a 64-symbol alphabet.
// A 5-char suffix with free capitalisation on all 5 letters gives 2^5 = 32
// acceptable strings out of 64^5 ≈ 1.07e9 → about 33.5 million attempts on
// average. Minutes to an hour on one core; use WORKERS to parallelise.
//
// MEASURED THROUGHPUT
// ~13,000 addresses/sec single-core in this environment → about 43 minutes for
// a 5-char case-insensitive suffix. Run 4–8 workers to bring it under 10.
//
// NOTE ON THE LAST CHARACTERS
// The final bytes of an address are a CRC16 over everything before them, so the
// tail is not directly steerable — which is precisely why this is a brute-force
// search rather than a construction.
//
// ENV — every one of these is recorded in the config file and REPRODUCED by the
// deployer. Anything omitted takes the deployPlan.ts default and the RESOLVED
// value is what gets frozen, so a later change to that default cannot move the
// address underneath a mined salt.
//
//   MNEMONIC       the DEPLOYING wallet's 24 words. `admin` is derived from it,
//                  because the deploy script's admin IS the deploying wallet and
//                  every wiring message is admin-only (R30/D1-d). Either this or
//                  ADMIN is required; supply both and they are cross-checked.
//   ADMIN          the admin address directly, for a machine with no mnemonic.
//   WALLET_VERSION v4 (default) or v5 — changes the derived admin address.
//   SIGNER_SEED    32-byte hex. NEVER written to the file; only its public key.
//   COLLECTION_URI / COMMON_URI       metadata endpoints
//   ROYALTY_NUM / ROYALTY_DEN / ROYALTY_DEST
//   FEE_DESTINATION                   where ALL protocol revenue goes
//   REFERRAL_BPS / ADMIN_TIMELOCK / COMMIT_MIN_DELAY / COMMIT_MAX_AGE
//   PERMANENT_PRICE                   nanoton
//   PRICE_P2 / PRICE_P3 / PRICE_P4 / PRICE_P5 / PRICE_P67    nanoton
//   WITH_LEGACY_RESOLVER=1            deploy the inert legacy resolver too
//   REGISTRAR_VALUE / COLLECTION_VALUE / RESOLVER_VALUE      nanoton, deploy values
//   VANITY_SALT    only with MINE=0 — freeze at this salt without searching
//   SUFFIX / WORKERS / WORKER_ID      the search itself
//   DEPLOY_CONFIG  output path. Default deploy-config.json

import { readFileSync, existsSync } from 'fs';
import { Address, Cell } from '@ton/core';
import { keyPairFromSeed, mnemonicToPrivateKey } from '@ton/crypto';
import {
    buildDeployPlan, vanityProbe, Artifact, ARTIFACTS,
    DEFAULT_COLLECTION_URI, DEFAULT_COMMON_URI, DeployPlanOptions,
} from './deployPlan';
import {
    DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    DEFAULT_ADMIN_TIMELOCK, DEFAULT_PERMANENT_PRICE, DEFAULT_REFERRAL_BPS,
} from '../wrappers/EmojiRegistrarV4';
import {
    DEFAULT_DEPLOY_CONFIG_PATH, deployConfigFileFromPlan, writeDeployConfig,
    readDeployConfig, assertDeployConfigMatches, formatDeployConfig, walletAddressFor,
} from './deployConfig';

const SUFFIX = (process.env.SUFFIX ?? 'Emoji');
const WORKERS = Number(process.env.WORKERS ?? 1);
const WORKER_ID = Number(process.env.WORKER_ID ?? 0);
const REPORT_EVERY = 250_000;
const OUT = process.env.DEPLOY_CONFIG ?? DEFAULT_DEPLOY_CONFIG_PATH;
/** MINE=0 freezes the config at VANITY_SALT without searching. */
const DO_MINE = (process.env.MINE ?? '1') !== '0';

function die(msg: string): never { console.error('\n  x ' + msg + '\n'); process.exit(1); }

// R12-6: this read `build/<Name>.compiled.json` and base64-decoded a `.hex`
// field. `build.mjs` has only ever emitted `build/<snake_name>.boc.b64`, and the
// names passed below ("EmojiNftItem"/"EmojiNftCollection") never existed either,
// so this script could not run AT ALL — it died on ENOENT before mining a single
// salt. docs/ROOT_STRATEGY.md already documents the identical dead loader in
// dual-root-verify.ts; the fix was never carried here.
//
// That matters now: R12 changed ItemInitState, so every item address moved and
// the vanity address MUST be re-mined before the first mainnet mint. The one
// instruction on the critical path was unexecutable.
// MEMOISED. Re-reading and re-parsing the 13 KB registrar BoC on every attempt
// took this from ~13,000 addresses/sec to 46 — a 5-char suffix went from under an
// hour to over a week. The cache is the difference between "mine it tonight" and
// "the vanity address never gets mined".
const _codeCache = new Map<string, Cell>();
const loadCode = (n: Artifact | string): Cell => {
  const hit = _codeCache.get(n);
  if (hit) return hit;
  const c = Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
  _codeCache.set(n, c);
  return c;
};

/** Case-insensitive suffix match — "any combo of capitals is fine". */
function matches(addr: string): boolean {
  return addr.slice(-SUFFIX.length).toLowerCase() === SUFFIX.toLowerCase();
}

// ------------------------------------------------------------------ env parsing
//
// STRICT, because `Number('treasury')` is NaN and NaN reaches a storeUint as a
// silent 0 or a throw four layers down. A typo in a launch-config env var must
// name itself here, before an hour of mining, not inside a cell builder.
function envInt(name: string, dflt: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt;
  if (!/^\d+$/.test(v.trim())) die(`${name}=${v} is not a non-negative integer`);
  return Number(v.trim());
}
function envNano(name: string, dflt: bigint): bigint {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt;
  if (!/^\d+$/.test(v.trim())) die(`${name}=${v} is not a non-negative integer (nanoton)`);
  return BigInt(v.trim());
}
function envAddr(name: string): Address | undefined {
  const v = process.env[name];
  if (v === undefined || v === '') return undefined;
  try { return Address.parse(v.trim()); }
  catch (e: any) { die(`${name}=${v} is not a TON address — ${e?.message ?? e}`); }
}

/**
 * R30/D1-d. THE ADMIN IS THE DEPLOYING WALLET, AND THAT IS NOT AN ENV VAR THE
 * OPERATOR SHOULD BE GUESSING.
 *
 * `scripts/deploy-localnet.ts` sends every wiring message from the wallet it
 * derives from MNEMONIC, and all three are admin-only. So the admin baked into
 * genesis has to be that wallet. Deriving it here from the SAME mnemonic with
 * the SAME `walletAddressFor` the deployer asserts against removes the whole
 * class: there is no longer a way to mine against an admin the deploy cannot use.
 */
async function resolveAdmin(): Promise<Address> {
  const version = (process.env.WALLET_VERSION ?? 'v4').trim();
  const mn = process.env.MNEMONIC?.trim();
  const explicit = envAddr('ADMIN');
  let derived: Address | null = null;
  if (mn) {
    const words = mn.split(/\s+/);
    if (words.length !== 24) die(`MNEMONIC has ${words.length} words, expected 24.`);
    let kp;
    try { kp = await mnemonicToPrivateKey(words); }
    catch (e: any) { die(`MNEMONIC is not a valid TON mnemonic — ${e?.message ?? e}`); }
    try { derived = walletAddressFor(kp.publicKey, version); }
    catch (e: any) { die(String(e?.message ?? e)); }
  }
  if (!derived && !explicit) {
    die('set MNEMONIC (preferred) or ADMIN — the salt is only valid for the exact deploy config.\n'
      + '    MNEMONIC is preferred because scripts/deploy-localnet.ts sends every wiring\n'
      + '    message from that wallet and all three are admin-only, so the admin baked into\n'
      + '    genesis MUST be the deploying wallet. It refuses to deploy a config whose admin\n'
      + '    is anything else. Handing the collection to a multisig is a later, staged step —\n'
      + '    not a value you mine against.');
  }
  if (derived && explicit && !derived.equals(explicit)) {
    die(`ADMIN=${explicit.toString({ bounceable: true, urlSafe: true })} is not the wallet\n`
      + `    MNEMONIC derives (${derived.toString({ bounceable: true, urlSafe: true })}, ${version}).\n\n`
      + '    The collection address is a hash of the admin address, so these are two\n'
      + '    different deployments. Drop ADMIN and let it be derived, or fix one of them.');
  }
  return (derived ?? explicit)!;
}

/**
 * R13-4 / R31-F8. THE MINER AND THE DEPLOYER MUST BUILD THE SAME CELL, OR THE
 * MINED ADDRESS IS FICTION.
 *
 * This script used to assemble its own `CollectionConfig` from its own env vars
 * with its OWN defaults — `https://emoji.example/collection.json` here against
 * `https://emojiverse.example/collection.json` in the deploy script. Mining with
 * defaults and deploying with defaults therefore produced two DIFFERENT
 * addresses, silently, and the failure only shows up as "the vanity address I
 * mined is not the address I got".
 *
 * It also asked for MINTER as a free-form env var. The minter is the REGISTRAR,
 * whose address is itself derived from (admin, signer key, prices, timelock) —
 * so it was possible to mine against a registrar address that the deploy would
 * never produce.
 *
 * R13-4 fixed both by routing through `buildDeployPlan`. R31-F8 fixed the
 * remaining half: the deployer no longer reads the environment at all. It reads
 * the file this function's output is frozen into, and every value below —
 * including the ones that fall back to a deployPlan.ts default — is recorded
 * RESOLVED, so a later change to a default cannot move the address under a
 * mined salt.
 */
function planOpts(admin: Address): DeployPlanOptions {
  return {
    admin,
    signerPublicKey: keyPairFromSeed(
      Buffer.from(process.env.SIGNER_SEED ?? '07'.repeat(32), 'hex')).publicKey,
    code: loadCode,
    collectionUri: process.env.COLLECTION_URI || DEFAULT_COLLECTION_URI,
    commonUri: process.env.COMMON_URI || DEFAULT_COMMON_URI,
    royaltyNumerator: envInt('ROYALTY_NUM', 5),
    royaltyDenominator: envInt('ROYALTY_DEN', 100),
    royaltyDestination: envAddr('ROYALTY_DEST') ?? admin,
    // R31-F8. The registrar-side inputs. Every one of them moves the COLLECTION
    // address, because the collection's genesis names the registrar as `minter`
    // and the registrar's address is a hash of all of them. Before this round
    // neither script had an env var for any, so they were frozen at the
    // deployPlan.ts defaults for anybody using these scripts — including a
    // mainnet launch that wanted revenue going anywhere but the deployer's own
    // hot wallet.
    feeDestination: envAddr('FEE_DESTINATION') ?? admin,
    referralBps: envInt('REFERRAL_BPS', DEFAULT_REFERRAL_BPS),
    adminTimelock: envInt('ADMIN_TIMELOCK', DEFAULT_ADMIN_TIMELOCK),
    commitMinDelay: envInt('COMMIT_MIN_DELAY', DEFAULT_COMMIT_MIN_DELAY),
    commitMaxAge: envInt('COMMIT_MAX_AGE', DEFAULT_COMMIT_MAX_AGE),
    permanentPrice: envNano('PERMANENT_PRICE', DEFAULT_PERMANENT_PRICE),
    prices: {
      p2: envNano('PRICE_P2', DEFAULT_PRICES.p2),
      p3: envNano('PRICE_P3', DEFAULT_PRICES.p3),
      p4: envNano('PRICE_P4', DEFAULT_PRICES.p4),
      p5: envNano('PRICE_P5', DEFAULT_PRICES.p5),
      p67: envNano('PRICE_P67', DEFAULT_PRICES.p67),
    },
    withLegacyResolver: process.env.WITH_LEGACY_RESOLVER === '1',
    registrarValue: envNano('REGISTRAR_VALUE', 20_000_000_000n),
    collectionValue: envNano('COLLECTION_VALUE', 5_000_000_000n),
    resolverValue: envNano('RESOLVER_VALUE', 5_000_000_000n),
  };
}

/**
 * R26-7. THE SALT IS A FUNCTION OF THE WHOLE DEPLOY CONFIG, AND THE DEFAULTS
 * ABOVE ARE PLACEHOLDERS. MINING AGAINST THEM PRODUCES A DEAD SALT.
 *
 * R13-4 removed the miner's own private defaults so that it and the deploy
 * script build the same cell. What survived is subtler: `planOpts()` still falls
 * back to `DEFAULT_COLLECTION_URI` / `DEFAULT_COMMON_URI` (both
 * `https://emojiverse.example/...`, RFC 2606 placeholders) and to a
 * `SIGNER_SEED` of `07` repeated — so the script RUNS, spends an hour, and
 * prints a salt for a collection nobody will ever deploy.
 *
 * Measured on the R26 build, same salt 66847, changing ONE input at a time:
 *
 *     baseline (placeholder URIs)     EQDjSJuJGU90NhjiTe-5Ej93Bg02wFhkAhct0-jdPi97aggs
 *     different collectionUri         EQCHVdovX1lnq7VNhTiWU-bfg0kUzxLgWVr7eEzu8U7T7jxI
 *     different commonUri             EQCuQUNzdYGbFbwsMH0PsT33CmA-4C83CqBEZ5LF29PsxlUG
 *     different admin                 EQAFJp3PpCStUq3Himdq-21CMPfqvsGs55HW12ZUaPq1l8Zj
 *     different signer pubkey         EQCUczSNnahaG1qQGo6XlIaW7K6NA8gH3PUfV3v96CD2AFy7
 *     different royalty destination   EQAIYHuMFEpjJ7q4C3EkRKr032di6V-X9lI4kBTkkY9hUYxH
 *     different p2 price              EQBVTH-UaTjrbP4fqh-mOKBqB9uE4wsXWo91jXMz-Mc1zjo4
 *
 * Every one moves. So "re-mine the salt" is NOT a standalone launch step — it is
 * gated on FREEZING the entire production deploy configuration first: admin
 * address, signer public key, both metadata URIs, the price schedule, the
 * royalty split and its destination. Change any of them afterwards and the salt
 * is dead again, silently, and it cannot be re-mined after the first mint
 * because every item address derives from the collection address.
 *
 * This refuses rather than warns. A warning printed at the top of an hour-long
 * mine is a warning nobody reads.
 */
function assertProductionConfig(): void {
  const bad: string[] = [];
  const uri = (v: string | undefined, name: string) => {
    if (!v) { bad.push(`${name} is unset — it defaults to an RFC 2606 placeholder`); return; }
    if (/example\.(com|net|org)|emojiverse\.example|localhost|127\.0\.0\.1/i.test(v)) {
      bad.push(`${name}=${v} is a placeholder`);
    }
  };
  uri(process.env.COLLECTION_URI, 'COLLECTION_URI');
  uri(process.env.COMMON_URI, 'COMMON_URI');
  if (!process.env.SIGNER_SEED) {
    bad.push('SIGNER_SEED is unset — it defaults to 07*32, a test key');
  } else if (/^(07)+$/.test(process.env.SIGNER_SEED) || /^0+$/.test(process.env.SIGNER_SEED)) {
    bad.push('SIGNER_SEED is a test key');
  }
  if (!process.env.ROYALTY_DEST) {
    bad.push('ROYALTY_DEST is unset — it silently defaults to ADMIN, which is a '
           + 'real choice and must be made deliberately');
  }
  // R31-F8. The same sentence, about the field ALL protocol revenue goes to.
  // It has exactly the shape ROYALTY_DEST has — a silent default to the
  // deploying hot wallet — and until this round it was not even settable.
  if (!process.env.FEE_DESTINATION) {
    bad.push('FEE_DESTINATION is unset — it silently defaults to ADMIN, and it is '
           + 'where ALL protocol revenue goes (preflight H-2)');
  }
  if (bad.length && process.env.ALLOW_PLACEHOLDER_CONFIG !== 'yes') {
    console.error('\n  ✗ REFUSING TO MINE — this is not the production configuration.\n');
    for (const b of bad) console.error(`      ${b}`);
    console.error(
      '\n  The collection address is a function of ALL of these plus the price\n'
    + '  schedule and the registrar address, so a salt mined against any of them\n'
    + '  is dead. Freeze the deploy config first, then mine, then deploy without\n'
    + '  touching it. After the first mint the salt cannot be changed at all.\n'
    + '\n  Set ALLOW_PLACEHOLDER_CONFIG=yes only to rehearse the mining loop itself.\n');
    process.exit(1);
  }
  if (bad.length) {
    console.log('  !! ALLOW_PLACEHOLDER_CONFIG=yes — this salt is a REHEARSAL, not a launch salt.\n');
  }
}

/**
 * Freeze the plan into the file, then READ IT BACK through the deployer's own
 * gate. A miner that writes a file the deployer will reject has wasted the hour
 * exactly as thoroughly as the divergence this replaces, so the last thing it
 * does is prove the file passes `assertDeployConfigMatches`.
 */
function freeze(opts: DeployPlanOptions, salt: bigint, attempts: number | null): void {
  const plan = buildDeployPlan({ ...opts, vanitySalt: salt });
  const file = deployConfigFileFromPlan(plan, {
    suffix: DO_MINE ? SUFFIX : null,
    attempts,
    // R31-W2. Record it, so the deployer does not have to be told twice.
    walletVersion: ((process.env.WALLET_VERSION ?? 'v4').trim() as 'v4' | 'v5'),
  });
  writeDeployConfig(OUT, file);

  // The read-back. Same function, same arguments, same `build/` the deployer
  // will use — if this throws, the file is not deployable and the operator finds
  // out now rather than at the wallet.
  const reread = readDeployConfig(OUT);
  const rebuilt = assertDeployConfigMatches(reread, loadCode, OUT);
  if (!rebuilt.collection.equals(plan.collection)) {
    die(`internal: the config read back from ${OUT} rebuilds a different collection.`);
  }

  console.log(`  wrote ${OUT}\n`);
  console.log(formatDeployConfig(file));
  console.log('\n  verified   scripts/deploy-localnet.ts\'s own gate accepts this file\n');
  console.log('  Deploy it — the config travels in the FILE, not in the environment:\n');
  console.log(`      SIGNER_SEED=<the 64 hex you mined with> MNEMONIC="…24 words…" \\`);
  console.log(`          DEPLOY_CONFIG=${OUT} npx tsx scripts/deploy-localnet.ts\n`);
  console.log('  The deploy script re-derives the collection address from this file and');
  console.log('  ABORTS before sending anything if it is not the address above. It also');
  console.log('  refuses every address-affecting env var, so there is nothing left to');
  console.log('  forget to pass.\n');
  // `.gitignore` covers `deploy-*.json` (R25-B2: deploy outputs are per-network
  // scratch). For a LAUNCH that is the wrong default: this file is the only
  // record of which inputs the immutable collection address was derived from, and
  // the salt cannot be re-derived from the chain. `deploy-localnet.json` carries
  // the digest, so a lost file is detectable — but not reconstructible.
  console.log('  ARCHIVE THIS FILE. It is the only record of the 22 inputs the collection');
  console.log('  address was derived from, `.gitignore` covers deploy-*.json, and nothing');
  console.log('  on chain can reproduce the salt. The deploy summary records its digest.\n');
}

async function main() {
  for (const f of ARTIFACTS)
    if (!existsSync(`build/${f}.boc.b64`)) die(`build/${f}.boc.b64 missing — run: node build.mjs`);

  assertProductionConfig();
  const admin = await resolveAdmin();
  const opts = planOpts(admin);

  if (!DO_MINE) {
    const salt = envNano('VANITY_SALT', 0n);
    console.log(`\n  MINE=0 — freezing the config at vanitySalt=${salt} without searching.\n`);
    freeze(opts, salt, null);
    return;
  }

  const probe = vanityProbe(opts);
  const p0 = probe.plan0;
  console.log(`mining a collection address ending in "${SUFFIX}" (case-insensitive)`);
  console.log(`collection code ${p0.codeHashes.emoji_nft_collection}  item code ${p0.codeHashes.emoji_nft_item}`);
  console.log(`admin    ${p0.config.admin}`);
  console.log(`minter   ${probe.registrar.toString({ bounceable: true, urlSafe: true })}  (the registrar, derived)`);
  console.log(`common   ${p0.config.commonUri}`);
  console.log(`worker ${WORKER_ID}/${WORKERS}\n`);

  const started = Date.now();
  let tried = 0;

  // stride so parallel workers never overlap
  for (let salt = BigInt(WORKER_ID); ; salt += BigInt(WORKERS)) {
    const addr = probe.addressForSalt(salt);

    // bounceable form (EQ…) — what explorers and marketplaces display for a contract
    const friendly = addr.toString({ bounceable: true, urlSafe: true, testOnly: false });

    if (matches(friendly)) {
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      // Re-derive through the FULL plan — the same call scripts/deploy-localnet.ts
      // makes — so the printed salt is verified against the real path, not the
      // fast one. A disagreement here would mean the fast path had drifted.
      const check = buildDeployPlan({ ...opts, vanitySalt: salt })
        .collection.toString({ bounceable: true, urlSafe: true });
      if (check !== friendly) {
        throw new Error(`fast path and buildDeployPlan disagree: ${friendly} vs ${check}`);
      }
      console.log('FOUND\n');
      console.log(`  vanitySalt : ${salt}`);
      console.log(`  address    : ${friendly}`);
      console.log(`  raw        : ${addr.toRawString()}`);
      console.log(`  attempts   : ${tried.toLocaleString()} in ${secs}s`);
      console.log(`  verified   : buildDeployPlan agrees\n`);
      freeze(opts, salt, tried);
      return;
    }

    if (++tried % REPORT_EVERY === 0) {
      const rate = Math.round(tried / ((Date.now() - started) / 1000));
      console.log(`  ${tried.toLocaleString()} tried · ${rate.toLocaleString()}/s · last ${friendly.slice(-8)}`);
    }
  }
}

await main();
