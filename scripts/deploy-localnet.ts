/**
 * deploy-localnet.ts — STAND THE WHOLE STACK UP ON A PRIVATE NETWORK, WIRED.
 *
 *   MNEMONIC="word1 word2 … word24" npx tsx scripts/deploy-localnet.ts
 *
 * Deploys the registrar and the collection, sends the wiring messages, then runs
 * the FULL preflight (scripts/preflightCore.ts) against what it just deployed and
 * writes a machine-readable summary to `deploy-localnet.json`.
 *
 * SAFE TO RE-RUN. Every step checks the chain first and skips what is already
 * done, so a partial run (out of gas, node restarted, laptop closed) is fixed by
 * running it again.
 *
 * ============================================================================
 * R13-1. WHAT CHANGED, AND WHY THE OLD VERSION WOULD HAVE FAILED THE REHEARSAL
 * ============================================================================
 *
 *   1. IT DEPLOYED THE LEGACY RESOLVER AND POINTED THE COLLECTION AT IT.
 *      As of R12 records live in each name's own NFT item and the collection is
 *      the router; `dnsresolve` does not read `dns.resolver` at all. The old
 *      script spent 5 TON on a contract no query reaches and then VERIFIED that
 *      `collection_resolver()` names it — publishing, as a green check, the one
 *      address an integrator must not use (tests/R12FalloutAudit.spec.ts F-8).
 *      Now: not deployed by default; `SetResolver` points the collection at
 *      ITSELF so the getter answers with the address that actually answers.
 *
 *   2. IT COULD NOT USE A MINED VANITY SALT. scripts/mine-vanity-address.ts
 *      exists to find a `vanitySalt` for the collection, and there was no way to
 *      pass one here — so the mined address could never be the deployed address.
 *      R13 added a `VANITY_SALT` env var; R31-F8 replaced it with DEPLOY_CONFIG,
 *      because the salt alone was never enough (see the block below).
 *
 *   3. IT DEMANDED 60 TON because it was deploying three contracts. Two contracts
 *      and the wiring move ~25.4 TON; the floor is now derived from the plan.
 *
 *   4. IT VERIFIED FOUR THINGS. A deployment can satisfy all four and still be
 *      incoherent — wrong item code (every mint lands at an address nothing can
 *      find), wrong signer key (every Reveal refunds), a base URI without its
 *      trailing slash (every name's metadata 404s, retroactively). The verify
 *      phase is now the same 42-check preflight you can re-run at any time with
 *      `npx tsx scripts/preflight-check.ts`.
 *
 * ============================================================================
 * R31-F8. THE DEPLOY CONFIG ARRIVES IN A FILE, AND NOTHING ELSE MOVES AN ADDRESS.
 * ============================================================================
 *
 * This script used to build its plan out of the environment: `VANITY_SALT`,
 * `COLLECTION_URI`, `COMMON_URI`, `WITH_LEGACY_RESOLVER` and `admin =
 * wallet.address`. `scripts/mine-vanity-address.ts` built ITS plan out of a
 * DIFFERENT set — it refuses to mine without `ROYALTY_DEST`, which this script
 * never read — so following the miner's own printed instruction produced a
 * different collection address. Measured at salt 12345:
 *
 *     mined     EQCxQ2sswQLyD13NxB_-QQxXDz94QOkycuEdZepKdZzLTMkh
 *     deployed  EQAD6KsvfXco_Se6bvcbDnCB3wiRg8RMecInPjKotlNUVdui
 *
 * And nine more inputs — feeDestination, referralBps, adminTimelock, the two
 * commit windows, permanentPrice and the five prices — move the collection
 * address through the registrar (which is the collection's `minter`, baked into
 * its genesis cell) and NEITHER script had an env var for any of them.
 *
 * Every NFT item address is `hash(itemCode, nameHash, COLLECTION)`, so the salt
 * cannot be changed after the first mint. There is no recovery.
 *
 * So: the config is a FILE, written once by the miner, and this script
 *
 *   - refuses to run without it,
 *   - refuses every address-affecting environment variable (they are the second
 *     path, and a second path is the bug),
 *   - re-derives the registrar and collection addresses from the file and
 *     compares them to the ones recorded in it,
 *   - re-hashes the four `build/` artifacts and compares them to the ones the
 *     salt was mined against, so a recompile FAILS here instead of silently
 *     producing a different address,
 *
 * all before a single message is sent. See scripts/deployConfig.ts.
 *
 * ENV
 *   DEPLOY_CONFIG  the frozen config from scripts/mine-vanity-address.ts.
 *                  REQUIRED. Default deploy-config.json
 *   MNEMONIC       24 words for the deployer wallet. REQUIRED. Its address must
 *                  equal `config.admin` — every wiring message is admin-only.
 *   TON_ENDPOINT   default http://localhost:8123/api/v2   (MyLocalTon)
 *   TON_API_KEY    optional
 *   SIGNER_SEED    32-byte hex for the attestation key. The ONE secret that is
 *                  not in the config file (only its public key is), so it still
 *                  arrives here — and is checked against the recorded public key
 *                  before anything is sent. Defaults to a FIXED test seed so
 *                  scripts/localnet-name.ts can sign without you passing
 *                  anything. NEVER use the default on mainnet.
 *   WALLET_VERSION v4 (default) or v5. Changes the wallet address, so it changes
 *                  which mnemonic satisfies `config.admin`.
 *   PARENT_DOMAIN_ITEM=EQ...
 *                  the `emojiverse.ton` NFT ITEM that delegates the zone to the
 *                  collection. Not derivable from the plan — it is an NFT in
 *                  somebody else's collection — so preflight J-1 is SKIPPED
 *                  without it, and a SKIP is not a pass. Localnet legitimately
 *                  has no parent; the run still prints the gap in full.
 *   OUT            summary file. Default deploy-localnet.json
 *
 * The metadata URIs, the salt, the royalty split, the fee destination, the price
 * table, the commit timing and the legacy-resolver switch are NOT env vars here
 * any more. They are fields in DEPLOY_CONFIG. Setting one of their old env names
 * is a hard error, because a value that reaches the plan without going through
 * the mined file is exactly the defect this replaces.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { Address, Cell, beginCell, internal, toNano, SendMode, fromNano } from '@ton/core';
import { TonClient, WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed } from '@ton/crypto';
import {
    planCost, ARTIFACTS, Artifact, DeployPlan, placeholderUriMarker,
} from './deployPlan';
import {
    DEFAULT_DEPLOY_CONFIG_PATH, MINER_CONFIG_ENV, readDeployConfig, assertDeployConfigMatches,
    formatDeployConfig, walletAddressFor, DeployConfigFile,
} from './deployConfig';
import { preflight, formatPreflight, fetchSuspendedList } from './preflightCore';

const RAW = process.env.TON_ENDPOINT ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');
const OUT = process.env.OUT ?? 'deploy-localnet.json';
const CONFIG_PATH = process.env.DEPLOY_CONFIG ?? DEFAULT_DEPLOY_CONFIG_PATH;
/** FIXED so registration can sign later without extra setup. Test networks only. */
export const DEFAULT_SIGNER_SEED = '07'.repeat(32);

const code = (n: Artifact | string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const uq = (a: Address) => a.toString({ bounceable: false, urlSafe: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function die(msg: string): never { console.error('\n  x ' + msg + '\n'); process.exit(1); }

const MNEMONIC = process.env.MNEMONIC?.trim();
if (!MNEMONIC) die('MNEMONIC is required.\n    MNEMONIC="w1 w2 … w24" npx tsx scripts/deploy-localnet.ts');
const words = MNEMONIC.split(/\s+/);
if (words.length !== 24) die(`MNEMONIC has ${words.length} words, expected 24.`);
for (const f of ARTIFACTS)
    if (!existsSync(`build/${f}.boc.b64`)) die(`build/${f}.boc.b64 missing — run: npm run build`);

// R26-REVIEW. PARSE THE PARENT BEFORE SPENDING 25 TON, NOT AFTER.
//
// preflight J-1 needs the `emojiverse.ton` NFT ITEM that delegates the zone to
// our collection. It is not derivable from the plan — it is an NFT in the .ton
// collection, bought separately — so it arrives from the environment, and
// without it J-1 is SKIP on every run. This script passed nothing, so the
// summary it writes read `passed 37, total 39, failed []` with no explanation
// for the missing 2 (J-1 and M-1), which is precisely the "we did not look"
// printed as "we looked and it was fine" that the SKIP severity exists to stop.
//
// Parsed here, at the top, so a typo dies before the deploy rather than after it.
// A bad address is fatal; an ABSENT one is not — localnet has no parent domain
// and never will, so the run continues and reports the gap loudly instead.
//
// R31-F8 kept it FIRST, ahead of the config-file read, deliberately: it is a pure
// syntax check on a value that cannot be right or wrong for a particular config,
// so an operator with both a typo'd parent and a missing config should be told
// about the typo too rather than discovering it on the next attempt.
const PARENT_RAW = process.env.PARENT_DOMAIN_ITEM?.trim();
let parentDomainItem: Address | null = null;
if (PARENT_RAW) {
    try { parentDomainItem = Address.parse(PARENT_RAW); }
    catch (e: any) {
        die(`PARENT_DOMAIN_ITEM=${PARENT_RAW} is not an address — ${e?.message ?? e}\n`
          + '    It must be the emojiverse.ton NFT ITEM (the domain itself), not the wallet\n'
          + '    that owns it and not the .ton collection.');
    }
}

// ============================================================================
// R31-F8, HALF ONE. THE SECOND PATH IS CLOSED BEFORE THE FIRST ONE OPENS.
// ============================================================================
//
// A frozen config file only guarantees anything if it is the ONLY way a value
// can reach `buildDeployPlan`. Leaving `VANITY_SALT` and `COMMON_URI` working
// "for convenience" reproduces the whole defect: the operator passes the file
// AND an env var, the env var wins or loses depending on which line was written
// last, and the address moves.
//
// So every env name the miner reads is a hard error here, named individually,
// with the value the FILE carries for it printed next to it — because the usual
// cause is an old shell that still has the mining exports in it (tools/rehearse.sh
// used to `export VANITY_SALT`), and the operator needs to see that the file
// already says the same thing.
//
// SIGNER_SEED is deliberately absent from that list. It is a secret, it is never
// written to the file, and it is bound instead by comparing its PUBLIC key
// against `config.signerPublicKey` below — same guarantee, without putting the
// attestation key on disk.
const strayEnv = MINER_CONFIG_ENV.filter(n => (process.env[n] ?? '') !== '');
if (strayEnv.length) {
    die(`these are mining-time inputs and this script does not read them any more:\n\n`
      + strayEnv.map(n => `        ${n}=${process.env[n]}`).join('\n')
      + `\n\n    The deploy configuration lives in ${CONFIG_PATH} — every one of those values\n`
      + '    is a hash input to the collection address, and the salt in that file was mined\n'
      + '    against the values IT records. An env var that disagrees with the file is a\n'
      + '    different deployment; an env var that agrees with it is noise. Neither is worth\n'
      + '    the failure mode, so both are refused.\n\n'
      + '    To change any of them: re-run scripts/mine-vanity-address.ts with the new value.\n'
      + '    The salt is dead the moment the value changes, whether or not you re-mine.\n\n'
      + '    If this is a stale shell:  ' + strayEnv.map(n => `unset ${n}`).join('; '));
}

// ---------------------------------------------------------------- the config
//
// Read and shape-checked here; VERIFIED against build/ further down, once the
// wallet is known, so the two failures ("your file is malformed" and "your file
// is for a different build") never get confused with each other.
if (!existsSync(CONFIG_PATH)) {
    die(`${CONFIG_PATH} not found — there is nothing to deploy.\n\n`
      + '    The deploy configuration is a FILE now (R31-F8), produced by the vanity miner,\n'
      + '    because the miner and this script used to read different environment and the\n'
      + '    mined address was therefore not the deployed address.\n\n'
      + '    Produce one:\n\n'
      + '        # a real launch — freeze the config and mine the address (minutes to an hour)\n'
      + '        MNEMONIC="…24 words…" SIGNER_SEED=$(openssl rand -hex 32) \\\n'
      + '            COLLECTION_URI=https://emojiverse.xyz/collection.json \\\n'
      + '            COMMON_URI=https://emojiverse.xyz/item/ \\\n'
      + '            ROYALTY_DEST=EQ… FEE_DESTINATION=EQ… SUFFIX=Emoji WORKERS=8 \\\n'
      + '            npx tsx scripts/mine-vanity-address.ts\n\n'
      + '        # a rehearsal — same code path, no search, salt 0\n'
      + '        MNEMONIC="…24 words…" MINE=0 ALLOW_PLACEHOLDER_CONFIG=yes \\\n'
      + '            npx tsx scripts/mine-vanity-address.ts\n\n'
      + `    Then re-run this script (DEPLOY_CONFIG=${CONFIG_PATH} to point elsewhere).`);
}
let cfgFile: DeployConfigFile;
try { cfgFile = readDeployConfig(CONFIG_PATH); }
catch (e: any) { die(String(e?.message ?? e)); }
const CFG = cfgFile.config;
// R31-W2. null on a config written before the field existed — see the precedence
// note at WALLET_VERSION below.
const CFG_FILE_WALLET_VERSION = cfgFile.walletVersion ?? null;
const COLLECTION_URI = CFG.collectionUri;
const COMMON_URI = CFG.commonUri;

// R25-B2. THE DEFAULT SIGNER SEED IS PUBLISHED IN THIS REPOSITORY.
//
// `DEFAULT_SIGNER_SEED` is a convenience so localnet-name.ts can sign without
// extra setup, and the comment above it has always said "NEVER use the default on
// mainnet". Nothing enforced that. The signer key attests ALL FOUR issuance doors
// — Reveal, StartAuction, AdminMint, AdminImport — and emoji segmentation cannot
// run in TVM, so pricing tier and normalization both rest on it. Deploying with
// the default means anyone reading this file can mint the namespace at any tier.
// The contract is immutable and rotation is 48h timelocked, so the only remedy
// would be redeploying the registrar.
//
// The guard is on the ENDPOINT, not on a --mainnet flag, because the flag is the
// thing an operator forgets. Localhost is the only place the default is allowed.
const LOCAL_ENDPOINT = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|host\.docker\.internal)(:|\/|$)/i;
const seedFromEnv = process.env.SIGNER_SEED?.trim();
const usingDefaultSeed = !seedFromEnv || seedFromEnv === DEFAULT_SIGNER_SEED;

if (usingDefaultSeed && !LOCAL_ENDPOINT.test(BASE)) {
    die('refusing to deploy with the DEFAULT signer seed against a non-local endpoint.\n'
      + `    endpoint: ${BASE}\n\n`
      + '    DEFAULT_SIGNER_SEED is a fixed test value published in this repository\n'
      + '    (scripts/deploy-localnet.ts). The signer key attests every issuance door,\n'
      + '    so anyone who reads this file could mint the whole namespace at any tier.\n\n'
      + '    Generate a real one and pass it:\n\n'
      + '        SIGNER_SEED=$(openssl rand -hex 32) MNEMONIC="…" npx tsx scripts/deploy-localnet.ts\n\n'
      + '    Store it wherever the signer SERVICE will read it from. It is not written\n'
      + `    to ${OUT} — only the public key is.`);
}
if (seedFromEnv && !/^[0-9a-fA-F]{64}$/.test(seedFromEnv))
    die(`SIGNER_SEED must be 64 hex characters (32 bytes); got ${seedFromEnv.length} chars.`);

// R26-REVIEW-2. THE SAME GUARD, ON THE OTHER PAIR OF DEFAULTS NOBODY SETS.
//
// The block above refuses the published test SIGNER_SEED against a non-local
// endpoint. `COLLECTION_URI` and `COMMON_URI` had no such guard and default to
// `https://emojiverse.example/...` — RFC 2606 reserved names, which exist
// specifically so that they can never resolve. Measured: a default deploy of
// this build composes `https://emojiverse.example/item/🧪🧪` on chain and
// preflight reports 0 FAIL, because I-2 compares the chain against the PLAN's
// own base and a placeholder plan agrees with itself. Preflight I-3 now catches
// it too, but I-3 runs AFTER the ~25.4 TON has already been spent and the
// collection address — a hash of these exact strings — is already fixed.
//
// Same endpoint test as the seed, for the same reason stated there: the flag is
// the thing an operator forgets, and localhost is the only place the placeholder
// is a correct answer.
//
// NOT fatal, and recoverable: one SetContent repoints every item ever minted,
// retroactively, and instantly while LockHandover is unpulled. That is exactly
// why it has to be refused here — a defect whose only symptom is a blank tile is
// one nobody notices until a marketplace shows it.
//
// R31-F8: the two values now come out of DEPLOY_CONFIG, not the environment, so
// the remedy is "re-mine", not "re-run with different exports". The check itself
// is unchanged and stays HERE rather than only in the miner, because the miner's
// own placeholder gate can be waved past with ALLOW_PLACEHOLDER_CONFIG=yes and
// the resulting file must still not reach a real network.
const uriMarkers = ([['collectionUri', COLLECTION_URI], ['commonUri', COMMON_URI]] as const)
    .map(([name, v]) => [name, v, placeholderUriMarker(v)] as const)
    .filter(([, , m]) => m !== null);
if (uriMarkers.length && !LOCAL_ENDPOINT.test(BASE)) {
    die('refusing to deploy with PLACEHOLDER metadata URIs against a non-local endpoint.\n'
      + `    endpoint: ${BASE}\n`
      + `    config:   ${CONFIG_PATH}\n\n`
      + uriMarkers.map(([n, v, m]) => `    ${n}=${v}\n        matched "${m}"`).join('\n')
      + '\n\n    These are the URIs Tonkeeper, GetGems and tonviewer fetch to draw each name.\n'
      + '    RFC 2606 reserves `.example` so that it CANNOT resolve, so every NFT minted\n'
      + '    against this base is a blank tile. One SetContent repoints the whole\n'
      + '    collection retroactively — but only while LockHandover is unpulled, and only\n'
      + '    if somebody notices.\n\n'
      + '    Both strings are hashed into the collection address, so they cannot be changed\n'
      + '    here: RE-MINE with the real ones and deploy the new file.\n\n'
      + '        COLLECTION_URI=https://emojiverse.xyz/collection.json \\\n'
      + '        COMMON_URI=https://emojiverse.xyz/item/ \\\n'
      + '        MNEMONIC="…" SIGNER_SEED=… ROYALTY_DEST=EQ… FEE_DESTINATION=EQ… \\\n'
      + '        npx tsx scripts/mine-vanity-address.ts\n\n'
      + '    Then prove the host ANSWERS, which no preflight row can:\n'
      + '        npx tsx scripts/verify-metadata.ts 🚀🌙');
}

const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const kp = await mnemonicToPrivateKey(words);
const signer = keyPairFromSeed(Buffer.from(seedFromEnv ?? DEFAULT_SIGNER_SEED, 'hex'));
if (usingDefaultSeed)
    console.log('\n  !! using the DEFAULT (public) signer seed — local endpoint only, never mainnet');

// R31-W2. THE FILE IS THE AUTHORITY, THE ENVIRONMENT IS A CROSS-CHECK.
//
// `admin` is hashed into both genesis cells and (mnemonic, version) -> address is
// two-to-one, so the wallet version is address-affecting exactly like the other 22
// inputs R31-F8 moved into deploy-config.json. It was the one left in the
// environment. A v5 operator who forgot the flag derived the v4 wallet, failed the
// admin check below, and re-read the error to find out why — safe, but an
// avoidable round trip when the miner already recorded the answer.
//
// Precedence: the file wins. If the environment disagrees, that is a real
// contradiction between what was mined and what is being deployed, and it stops
// here rather than being silently resolved in either direction.
const ENV_WALLET_VERSION = process.env.WALLET_VERSION?.trim();
const WALLET_VERSION = CFG_FILE_WALLET_VERSION ?? ENV_WALLET_VERSION ?? 'v4';
if (CFG_FILE_WALLET_VERSION && ENV_WALLET_VERSION
 && ENV_WALLET_VERSION !== CFG_FILE_WALLET_VERSION) {
    die(`WALLET_VERSION=${ENV_WALLET_VERSION} contradicts the mined config.\n\n`
      + `        ${CONFIG_PATH} was mined with   ${CFG_FILE_WALLET_VERSION}\n`
      + `        the environment says            ${ENV_WALLET_VERSION}\n\n`
      + '    These derive two different admin addresses from the same mnemonic, and\n'
      + '    `admin` is hashed into both genesis cells — so they are two different\n'
      + '    collections. Drop WALLET_VERSION and let the file decide, or re-mine.');
}
// Validated rather than defaulted. `WALLET_VERSION` changes the wallet ADDRESS,
// which is `admin`, which is hashed into both genesis cells — so a typo silently
// falling through to v4 is the same class of divergence this round removed.
if (WALLET_VERSION !== 'v4' && WALLET_VERSION !== 'v5')
    die(`WALLET_VERSION=${WALLET_VERSION} is not v4 or v5.\n`
      + '    It changes the wallet address, which is the admin the config was mined against.');
const wallet = WALLET_VERSION === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });
// The miner derives the config's `admin` through this same function from the
// same mnemonic. Asserting the two agree here is what makes R30/D1-d structural
// rather than a warning in a runbook.
if (!wallet.address.equals(walletAddressFor(kp.publicKey, WALLET_VERSION)))
    die('internal: two different derivations of the deployer wallet address.');
const w = client.open(wallet);

console.log('\n  endpoint  ', BASE);
console.log('  deployer  ', eq(wallet.address), `(${WALLET_VERSION})`);
console.log('  config    ', CONFIG_PATH);
console.log('  parent    ', parentDomainItem
    ? `${eq(parentDomainItem)}  (preflight J-1 will check the zone delegation)`
    : 'PARENT_DOMAIN_ITEM unset — J-1 will be SKIPPED, zone reachability NOT verified');

// ============================================================================
// R31-F8, HALF TWO. THE FILE IS BOUND TO THIS WALLET, THIS KEY AND THIS BUILD
// BEFORE ANYTHING IS SENT.
// ============================================================================
//
// Three bindings, in the order an operator can act on them.
//
// (a) THE ADMIN IS THE DEPLOYING WALLET. Every wiring message below
//     (SetNftCollection, AnnounceMinter, SetResolver) is admin-only and is sent
//     by this wallet, and `admin` is hashed into BOTH genesis cells. R30/D1-d:
//     the miner's ADMIN used to be a free-form env var while this script used
//     `wallet.address`, so mining with the multisig the runbook hands over to at
//     step 7 produced a salt for a collection this script cannot build.
if (CFG.admin !== eq(wallet.address)) {
    die(`${CONFIG_PATH} was mined for a different admin.\n\n`
      + `        config.admin   ${CFG.admin}\n`
      + `        this wallet    ${eq(wallet.address)}   (${WALLET_VERSION}, from MNEMONIC)\n\n`
      + '    `admin` is hashed into both genesis cells, so this is not a permissions\n'
      + '    mismatch you can fix by sending from elsewhere — it is a different collection\n'
      + '    address. And it must be the DEPLOYING wallet either way: all three wiring\n'
      + '    messages are admin-only and are sent from here.\n\n'
      + '    Either deploy with the mnemonic that was mined against, or re-mine with this\n'
      + '    one (pass MNEMONIC to scripts/mine-vanity-address.ts and let it derive the\n'
      + '    admin — do not set ADMIN by hand). Check WALLET_VERSION too: v4 and v5 give\n'
      + '    the same key two different addresses.\n\n'
      + '    Handing the collection to a multisig is a LATER, staged step (ChangeAdmin),\n'
      + '    not a value you mine against.');
}

// (b) THE SIGNER SECRET MATCHES THE PUBLIC KEY THAT WAS MINED. The seed is the
//     one input deliberately NOT in the file, so this is the binding that keeps
//     it honest: the public key is 32 bytes of the registrar's genesis cell, so
//     the wrong seed is the wrong registrar and therefore the wrong collection.
//     Without this the mismatch would surface as the address check below, whose
//     message would send the operator hunting through the config instead of at
//     the one value that is not in it.
if (signer.publicKey.toString('hex') !== CFG.signerPublicKey) {
    die(`SIGNER_SEED does not derive the signer key ${CONFIG_PATH} was mined for.\n\n`
      + `        config.signerPublicKey  ${CFG.signerPublicKey}\n`
      + `        SIGNER_SEED derives     ${signer.publicKey.toString('hex')}`
      + (usingDefaultSeed ? '   (the DEFAULT test seed — SIGNER_SEED is unset)' : '')
      + '\n\n    The public key is 32 bytes of the registrar\'s genesis storage, so a different\n'
      + '    seed is a different registrar and therefore a different COLLECTION address.\n'
      + '    Pass the seed you mined with. The seed itself is never written to the config\n'
      + '    file — only this public key is — so it has to come from wherever you stored it.');
}

// (c) THE WHOLE PLAN. `assertDeployConfigMatches` rebuilds it from the file and
//     refuses unless the canonical digest, the round-tripped config, all three
//     addresses AND the four on-disk code hashes agree. The code-hash half is the
//     one a recompile trips: a contract edit moves the registrar's code hash,
//     which moves the registrar address, which is the collection's `minter` —
//     so it moves the collection address too, and before this it did so silently.
//
// `buildDeployPlan` also throws on a '#' or '?' in commonUri (R26-REVIEW-2): the
// name would land in a fragment or a query, so every name in the collection
// would compose ONE URL. It is a throw and not a check because the collection
// ADDRESS is a hash of this string — by the time a check could print anything, a
// mined vanity salt is already dead.
let plan: DeployPlan;
try { plan = assertDeployConfigMatches(cfgFile, code, CONFIG_PATH); }
catch (e: any) { die(String(e?.message ?? e)); }

console.log('\n  -- the frozen deploy config --');
console.log(formatDeployConfig(cfgFile));
console.log('\n  verified   digest, round trip, all three addresses and all four code hashes');
console.log('             reproduce from this build. Nothing has been sent yet.');

// Deploy value + wiring value + a working margin for fees and the wallet itself.
const NEED = planCost(plan) + toNano('3');

let bal: bigint;
try { bal = await client.getBalance(wallet.address); }
catch (e: any) { die(`cannot reach ${BASE} — ${e.message}\n    Is the node up? Try: curl ${BASE}/getMasterchainInfo`); }
console.log('  balance   ', fromNano(bal), 'TON');
if (bal < NEED) {
    die(`deployer has ${fromNano(bal)} TON, needs ~${fromNano(NEED)} to deploy and wire.\n`
      + `    Fund this address from the MyLocalTon faucet, then re-run:\n\n`
      + `        ${uq(wallet.address)}\n\n`
      + `    (non-bounceable UQ form — a faucet send to an EQ address of a wallet that\n`
      + `     does not exist yet BOUNCES BACK on a real node. The sandbox never shows this.)`);
}

console.log('\n  registrar ', eq(plan.registrar));
console.log('  collection', eq(plan.collection), plan.config.vanitySalt !== '0' ? `(vanitySalt=${plan.config.vanitySalt})` : '');
console.log('  resolver  ', plan.resolver ? eq(plan.resolver) + '  (legacy, inert, NOT AddResolver\'d)' : 'not deployed (R12)');
console.log('  item code ', plan.codeHashes.emoji_nft_item);
console.log('             ', 'not a separate deployment — it is a ref inside the collection\'s');
console.log('             ', 'storage, and each name\'s item is deployed on its first mint.');
console.log('             ', 'Preflight E-1 proves the chain derives the same item addresses');
console.log('             ', 'the wrappers do.');

// ---------------------------------------------------------------- helpers
async function state(a: Address): Promise<'active' | 'uninit' | 'frozen'> {
    const s = await client.getContractState(a);
    return s.state === 'active' ? 'active' : s.state === 'frozen' ? 'frozen' : 'uninit';
}

/** Send one message and wait for the wallet seqno to advance.
 *
 *  bounce:true on purpose. These are ADMIN messages from a script that can read
 *  the error; the refundAndStop machinery exists for the paid USER paths, where
 *  the sender is a wallet that strips the flag. See docs/LOCALNET_DRESS_REHEARSAL.md. */
async function send(to: Address, value: bigint, body: Cell, init?: { code: Cell; data: Cell }) {
    const seqno = await w.getSeqno();
    await w.sendTransfer({
        seqno, secretKey: kp.secretKey,
        messages: [internal({ to, value, body, init, bounce: true })],
        sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    });
    for (let i = 0; i < 60; i++) {
        await sleep(1500);
        if (await w.getSeqno() > seqno) return;
    }
    die('wallet seqno never advanced after 90s — the node may be stalled, or the\n'
      + '    wallet has no balance left to pay the external-message fee.');
}

async function waitActive(a: Address, label: string) {
    for (let i = 0; i < 60; i++) {
        if (await state(a) === 'active') { console.log(`     ok ${label} active`); return; }
        await sleep(1500);
    }
    die(`${label} never became active at ${eq(a)}\n    Check the node log — most likely the deploy value was too low.`);
}

// ---------------------------------------------------------------- 1. deploy
console.log('\n  -- deploying --');
// R31-D1. DEPLOY ORDER IS FREE, AND SOMETIMES IT IS THE DIAGNOSTIC.
//
// Nothing in the deploy phase depends on order: the collection's `minter` is the
// registrar ADDRESS, baked into its genesis cell, and an address does not have to
// be deployed to be hashed. Every real dependency is in the WIRING phase below,
// which runs after both are up and is driven from `plan.wiring` in its own order.
//
// `SMALLEST_FIRST=yes` deploys the collection (70 cells / 4.2 KB of state init)
// before the registrar (304 cells / 19.6 KB). That exists because an external
// message can be accepted by an RPC relay, reported `ok: true`, and then never
// reach a collator — and when that happens the two candidates are "state init at
// all" and "state init this large". Deploying the small one first tells you which,
// for the price of the collection deploy you were going to make anyway.
const DEPLOYS = process.env.SMALLEST_FIRST === 'yes'
    ? [...plan.deploys].sort((a, b) =>
        (a.code.bits.length + a.data.bits.length) - (b.code.bits.length + b.data.bits.length))
    : plan.deploys;
if (process.env.SMALLEST_FIRST === 'yes') {
    console.log('  (SMALLEST_FIRST: ' + DEPLOYS.map(d => d.label).join(' -> ') + ')');
}
for (const d of DEPLOYS) {
    if (await state(d.address) === 'active') { console.log(`  ${d.label.padEnd(17)} already deployed, skipping`); continue; }
    console.log(`  ${d.label.padEnd(17)} deploying with ${fromNano(d.value)} TON…`);
    await send(d.address, d.value, beginCell().endCell(), { code: d.code, data: d.data });
    await waitActive(d.address, d.label);
}

// ---------------------------------------------------------------- 2. wire
console.log('\n  -- wiring --');

// R25-B1. WIRING IS DRIVEN FROM `plan.wiring`, NOT HAND-PICKED OUT OF IT.
//
// This block used to `.find()` exactly two entries by label prefix —
// `SetNftCollection` and `SetResolver` — and send those. R24-4 then added a
// THIRD, `AnnounceMinter`, which is the half that actually writes
// cfg.nftCollection. Nothing failed loudly: the deploy ran, spent ~25 TON, left
// nftCollection() null forever, and preflight C-1 failed with a remedy reading
// "re-run the deploy script" — which re-stages the same pointer and fails again.
//
// The sandbox rehearsal (tests/R13LocalnetRehearsal.spec.ts) stayed green because
// it iterates plan.wiring generically. The CLI was never the thing under test.
// deployPlan.ts's header says "THE DEPLOY SCRIPT AND THE THING THAT VERIFIES IT
// MUST NOT BE TWO DIFFERENT OPINIONS"; this restores that, and any FOURTH wiring
// message added later is sent by this loop without touching it.
//
// Each step keeps an on-chain idempotence check, so a partial run is still fixed
// by re-running. The checks are ordered to read correctly at every intermediate
// state of the R24-4 handshake:
//
//     live == target             both halves done
//     live set, != target        a DIFFERENT collection is promoted; fatal
//     pending == target          staged; only AnnounceMinter remains
//     neither                    send both
const readAddr = async (to: Address, method: string): Promise<Address | null> => {
    try { return (await client.runMethod(to, method)).stack.readAddressOpt(); }
    catch { return null; }
};

// R25-W: PROVE THE CHAIN CAN RUN OUR CODE BEFORE TRUSTING ANY GETTER.
// A TVM with config-8 version < 12 accepts the deploy and then throws exit 6
// ("invalid opcode") on every method call. `readAddr` returns null on any
// exception, so that state is indistinguishable from "nothing is staged" — which
// is exactly the wrong cause to go chasing. Measured: version 8-11 fail, 12+ pass,
// capabilities irrelevant (audit/round25/W2_version.spec.ts).
try {
    await client.runMethod(plan.registrar, 'adminAddress');
} catch (e: any) {
    die('the registrar is deployed but will not answer a get-method.\n'
      + `    ${String(e?.message ?? e).slice(0, 160)}\n\n`
      + '    exit 6 here means this chain\'s TVM is older than the bytecode needs.\n'
      + '    Check config param 8:  curl -s "$TON_ENDPOINT/getConfigParam?config_id=8"\n'
      + '    The version field must be >= 12. MyLocalTon defaults to 11 —\n'
      + '    set VERSION_CAPABILITIES=14 in .env and take a fresh genesis.');
}

const liveCol    = await readAddr(plan.registrar, 'nftCollection');
const pendingCol = await readAddr(plan.registrar, 'pendingNftCollection');

if (liveCol && !liveCol.equals(plan.collection)) {
    die(`registrar.nftCollection() is ${eq(liveCol)}, not ${eq(plan.collection)}.\n`
      + '    This registrar is wired to a DIFFERENT collection — probably one built with\n'
      + '    a different vanitySalt, itemCode or metadata. The pointer is PROMOTED and\n'
      + '    cannot be re-staged once totalNames != 0 (V7-18b). Deploy a fresh registrar\n'
      + '    (change any config value) rather than trying to re-point this one.');
}
if (pendingCol && !pendingCol.equals(plan.collection)) {
    die(`registrar.pendingNftCollection() is ${eq(pendingCol)}, not ${eq(plan.collection)}.\n`
      + '    A DIFFERENT collection is staged. Retract it before continuing:\n'
      + '        CancelNftCollection (0x0000002b, admin-only) -> registrar\n'
      + '    Staged pointers are free to retract while nftCollection() is still null.');
}

const wiringDone = (label: string) =>
    label.startsWith('SetNftCollection') ? (liveCol !== null || pendingCol !== null)
  : label.startsWith('AnnounceMinter')   ? (liveCol !== null)
  : false;

for (const step of plan.wiring) {
    const name = step.label.split(/\s+/)[0];
    // SetResolver is sent below instead, after the AddResolver assertion, so the
    // log order still matches the transcript in docs/LOCALNET_DRESS_REHEARSAL.md
    // that an operator reads along with the run.
    if (name === 'SetResolver') continue;
    if (wiringDone(step.label)) {
        console.log(`  ${name.padEnd(18)} already done, skipping`);
        continue;
    }
    console.log(`  ${name.padEnd(18)} -> ${name === 'AnnounceMinter' ? 'collection' : 'registrar'}`);
    await send(step.to, step.value, step.body);
    // R25-B1b: `send` only proves the WALLET accepted the external message. The
    // internal message may still be in flight, and AnnounceMinter must not
    // overtake the stage it depends on. Sandbox settles synchronously so this
    // race is invisible there; a real node reproduces it every time.
    if (name === 'SetNftCollection') {
        process.stdout.write('  waiting for the stage to land ');
        let staged = null;
        for (let i = 0; i < 40 && !staged; i++) {
            await sleep(1500);
            staged = await readAddr(plan.registrar, 'pendingNftCollection')
                  ?? await readAddr(plan.registrar, 'nftCollection');
            if (!staged) process.stdout.write('.');
        }
        console.log('');
        if (!staged) die('SetNftCollection never staged — pendingNftCollection() is still null.\n'
            + '    Check adminAddress() on the registrar equals this deployer.');
        console.log('  ' + 'staged'.padEnd(18) + 'ok');
    }
}

// R24-4 is ASYNCHRONOUS and two hops deep: SetNftCollection stages, AnnounceMinter
// travels to the collection, the collection sends ConfirmNftCollection back to
// storage.minter, and only then is cfg.nftCollection written. Poll rather than
// assume — an immediate preflight reads null and reports a failure that is really
// just latency, which is exactly the false alarm that sends an operator back to
// re-run a deploy they did not need to re-run.
if (!liveCol) {
    process.stdout.write('  waiting for ConfirmNftCollection to land ');
    let confirmed: Address | null = null;
    for (let i = 0; i < 40; i++) {
        await sleep(1500);
        confirmed = await readAddr(plan.registrar, 'nftCollection');
        if (confirmed) break;
        process.stdout.write('.');
    }
    console.log('');
    if (!confirmed) {
        const stillPending = await readAddr(plan.registrar, 'pendingNftCollection');
        die('nftCollection() is still null after AnnounceMinter.\n'
          + `    pendingNftCollection() = ${stillPending ? eq(stillPending) : 'null'}\n`
          + '    The collection did not acknowledge. Causes, in order of likelihood:\n'
          + '      1. the collection\'s minter is not this registrar. minter() is baked into\n'
          + '         the collection\'s GENESIS storage, so a mismatch means the two contracts\n'
          + '         were built from different plans — check minter() on the collection;\n'
          + '      2. the AnnounceMinter message ran out of value before the second hop;\n'
          + '      3. the collection admin is not this deployer.\n'
          + '    Re-staging is free while unconfirmed: fix the cause and re-run this script.');
    }
    if (!confirmed.equals(plan.collection))
        die(`nftCollection() promoted to ${eq(confirmed)}, not ${eq(plan.collection)}.`);
    console.log(`  ${'ConfirmNftCollection'.padEnd(18)} ok — nftCollection() is live`);
}

// R12: NO AddResolver, ever. Records live in each name's own item and the
// collection routes to it. Wiring the legacy shared resolver would re-create the
// ~16k shared-state ceiling R12 removed AND create a split brain — the holder can
// write a different address there and any client still pointed at it reads that.
const resolverCount = await (async () => {
    try { return (await client.runMethod(plan.registrar, 'resolverCount')).stack.readNumber(); }
    catch { return -1; }
})();
console.log(resolverCount === 0
    ? '  AddResolver        skipped (R12: records live in the item)  resolverCount=0'
    : `  AddResolver        !! resolverCount=${resolverCount}, expected 0 — see preflight D-1`);

const pointed = await (async () => {
    try { return (await client.runMethod(plan.collection, 'collection_resolver')).stack.readAddress(); }
    catch { return null; }
})();
if (pointed && pointed.equals(plan.collection)) {
    console.log('  SetResolver        already self-pointing, skipping');
} else {
    const wiring = plan.wiring.find(x => x.label.startsWith('SetResolver'))!;
    console.log('  SetResolver        -> collection (points at ITSELF; R12 — see preflight D-2)');
    await send(wiring.to, wiring.value, wiring.body);
}

await sleep(4000);

// ---------------------------------------------------------------- 3. verify
console.log('\n  -- preflight --\n');
// R26-2. Feed M-1 a param-44 source, or it records the suspended-address check
// as UNVERIFIED in the summary this script writes — and a SKIP that nobody
// noticed is how a deterministic address on the suspended list becomes a deploy
// that "succeeds" at the wallet and never initializes.
const result = await preflight(a => client.provider(a), plan, {
    suspended: await fetchSuspendedList(BASE),
    // R26-REVIEW: without this J-1 is SKIP on every run. Null is a legitimate
    // answer on localnet — there is no `.ton` parent here — but it must be a
    // stated gap, not a silently missing row.
    parentDomainItem,
});
console.log(formatPreflight(result));

// R26-REVIEW. A SKIP HAS TO BE LOUDER THAN A PASS, BECAUSE IT LOOKS LIKE ONE.
//
// `formatPreflight`'s summary line already ends with "2 SKIPPED (not verified:
// J-1, M-1)". That line is one of ~120 the deploy prints, it scrolls, and the
// two lines under it are "wrote deploy-localnet.json" and the green
// "one address, for every integration role" block — so the run READS as clean.
// The measured shape of the failure: `passed 37, total 39, failed []`, which is
// four numbers none of which mention that two checks never ran.
//
// This block is deliberately not conditional on strict mode and deliberately
// does NOT exit non-zero: localnet has no parent domain, and a deploy script
// that refuses to finish over a gap the network cannot close is a script people
// work around. It prints the id, the label AND the remedy — the remedy is the
// part that says how to close it, and nothing else in this run prints it,
// because formatPreflight only prints remedies for rows where `ok` is false and
// the operator has to already know that a SKIP counts as one.
if (result.skipped.length) {
    console.log(`\n  ${'='.repeat(70)}`);
    console.log(`  ${result.skipped.length} CHECK(S) DID NOT RUN. THIS IS NOT A PASS.`);
    console.log(`  ${'='.repeat(70)}`);
    for (const c of result.skipped) {
        console.log(`\n  SKIP  ${c.id}  ${c.label}`);
        console.log(`        ${c.detail.replace(/\n\s+/g, '\n        ')}`);
        if (c.remedy) console.log(`        -> ${c.remedy.replace(/\n\s+/g, '\n           ')}`);
    }
    console.log(`\n  "${result.checks.filter(c => c.ok).length}/${result.checks.length} checks passed" `
              + `above means ${result.checks.length - result.skipped.length} were LOOKED AT. `
              + `The other ${result.skipped.length} `
              + `(${result.skipped.map(c => c.id).join(', ')}) have no verdict at all.`);
    console.log(`  ${'='.repeat(70)}`);
}

// ---------------------------------------------------------------- 4. output
const out = {
    schema: 'emoji-ns/deploy-summary/1',
    endpoint: BASE,
    deployedAt: new Date().toISOString(),
    // R31-W3. THE RESOLVED VERSION, NOT THE ENV VAR.
    //
    // This read `process.env.WALLET_VERSION ?? 'v4'`, so a deploy that correctly
    // took v5 from deploy-config.json (R31-W2) recorded "v4" in its own summary —
    // the one file every downstream admin tool reads to find out which wallet the
    // admin is. Measured on the live mainnet deploy: deployed as v5, recorded v4.
    walletVersion: WALLET_VERSION,
    deployer: eq(wallet.address),
    admin: eq(plan.admin),
    registrar: eq(plan.registrar),
    collection: eq(plan.collection),
    resolver: plan.resolver ? eq(plan.resolver) : null,
    /** Machine-readable, so preflight-check.ts can rebuild the identical plan. */
    config: plan.config,
    // R31-F8. WHICH FROZEN CONFIG THIS DEPLOYMENT CAME FROM.
    //
    // `config` above is the same object, but it is written by this script and a
    // reader cannot tell whether it was mined or improvised. The digest is the
    // one recorded in the file, so `sha256(canonicalJson(config))` in the summary
    // and the digest in deploy-config.json are comparable by anybody, later,
    // without re-running anything — which is what makes "we deployed the config
    // we mined" an auditable claim rather than a procedural one.
    deployConfig: {
        path: CONFIG_PATH,
        schema: cfgFile.schema,
        digest: cfgFile.configDigest,
        minedAt: cfgFile.minedAt,
        suffix: cfgFile.suffix,
        expectedCollection: cfgFile.expected.collection,
    },
    signerPublicKey: signer.publicKey.toString('hex'),
    // R25-B2. A REAL SEED IS NEVER WRITTEN TO DISK.
    //
    // Six scripts (localnet-name.ts and the five r16-*-checks.ts) read
    // `D.signerSeed` from this file so the rehearsal needs no extra setup, and
    // every one of them already falls back to `process.env.SIGNER_SEED ??
    // D.signerSeed` with a "pass SIGNER_SEED=<64 hex>" error when it is absent.
    //
    // So: keep it ONLY when it is the public default, which is a value already
    // printed in this repository and therefore not a secret. When an operator
    // supplied a real seed, omit it and let the six consumers ask for it. That
    // keeps the localnet flow one-command while making it impossible for a
    // production seed to end up in a file .gitignore did not cover.
    signerSeed: usingDefaultSeed ? DEFAULT_SIGNER_SEED : undefined,
    signerSeedOmitted: usingDefaultSeed ? undefined
        : 'a non-default SIGNER_SEED was used and is deliberately not recorded here; '
        + 'pass SIGNER_SEED=<64 hex chars> to localnet-name.ts and the r16-*-checks scripts',
    codeHashes: plan.codeHashes,
    parentDomainItem: parentDomainItem ? eq(parentDomainItem) : null,
    preflight: {
        passed: result.checks.filter(c => c.ok).length,
        total: result.checks.length,
        strict: result.strict,
        // R26-REVIEW. `passed` AND `total` DO NOT ADD UP, AND THE FILE HAS TO SAY
        // WHY IN THE SAME BREATH.
        //
        // The measured summary before this: `passed 37, total 39, failed []`. A
        // reader reconciles those three by assuming two rows were INFO — not that
        // two checks have no verdict, one of them being the single wiring whose
        // failure takes the whole zone dark. `notVerified` and `coverage` are here
        // so the arithmetic is closed inside the record itself; a consumer reading
        // only `passed`/`total`/`failed` still cannot conclude "clean".
        notVerified: result.skipped.map(c => c.id),
        coverage: `${result.checks.length - result.skipped.length}/${result.checks.length} checks `
                + `were looked at`
                + (result.skipped.length
                    ? `; ${result.skipped.length} NOT VERIFIED (${result.skipped.map(c => c.id).join(', ')})`
                    : '; none skipped'),
        failed: result.failed.map(c => ({ id: c.id, label: c.label, detail: c.detail })),
        warned: result.warned.map(c => ({ id: c.id, label: c.label, detail: c.detail })),
        // Without this a SKIP is invisible in the machine-readable record. It was
        // fixed for M-1 and left for J-1, which is SKIP on every localnet run that
        // sets no PARENT_DOMAIN_ITEM. `remedy` is carried too: the detail says what
        // was not checked, only the remedy says how to check it.
        skipped: result.skipped.map(c => ({
            id: c.id, label: c.label, detail: c.detail, remedy: c.remedy ?? null,
        })),
    },
};
writeFileSync(OUT, JSON.stringify(out, null, 2));
console.log(`\n  wrote ${OUT}`
          + (result.skipped.length
              ? `   (preflight.coverage: ${out.preflight.coverage})`
              : ''));

if (result.failed.length) {
    console.log(`\n  ${result.failed.length} check(s) FAILED — do not proceed until these are green.\n`);
    process.exit(1);
}

console.log('\n  -- the one address, for every integration role --');
console.log('     ' + eq(plan.collection));
console.log('     OpenMask  Settings -> Network -> Root DNS address');
console.log('     MyTonWallet-style zone table   zone.resolver AND zone.collection');
console.log('     a .ton parent (emojiverse.ton) dns_next_resolver');
console.log('     (bounceable EQ form on purpose — docs/LOCALNET_VERIFY_R8.md TEST 1)');
console.log('\n  next:  MNEMONIC="…" npx tsx scripts/localnet-name.ts 🚀🌙');
// Preflight I-3 proves the base URI is not obviously fake. It cannot prove the
// host ANSWERS — that needs an HTTP request, which is what verify-metadata.ts
// makes, against the URI it reads back OUT OF THE CHAIN rather than out of a
// config file. Named here because docs/LAUNCH_READINESS.md now requires it and
// this is the console where an operator is looking.
console.log('         npx tsx scripts/verify-metadata.ts 🚀🌙'
          + '   <- proves the metadata host actually answers\n');
