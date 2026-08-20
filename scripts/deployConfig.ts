/**
 * deployConfig.ts — THE FROZEN DEPLOY CONFIG FILE: ONE WRITER, ONE READER.
 *
 * ============================================================================
 * R31-F8. THE MINER AND THE DEPLOYER READ DIFFERENT CONFIGURATION, AND THE COST
 * OF THAT IS UNRECOVERABLE.
 * ============================================================================
 *
 * `scripts/mine-vanity-address.ts` spends an hour searching for a `vanitySalt`
 * that gives the collection a chosen address, then prints
 *
 *     VANITY_SALT=<salt> npx tsx scripts/deploy-localnet.ts
 *
 * Following that instruction produced a DIFFERENT address, measured
 * (audit/round30/admin/D1_vanity_config_divergence.spec.ts):
 *
 *     salt 12345, miner   (ROYALTY_DEST set)  EQCxQ2sswQLyD13NxB_-QQxXDz94QOkycuEdZepKdZzLTMkh
 *     salt 12345, deploy  (royalty -> admin)  EQAD6KsvfXco_Se6bvcbDnCB3wiRg8RMecInPjKotlNUVdui
 *
 * because `assertProductionConfig()` REFUSES to mine unless `ROYALTY_DEST` is
 * set — and `scripts/deploy-localnet.ts` never read `ROYALTY_DEST` at all. Same
 * for `ROYALTY_NUM`/`ROYALTY_DEN`. Worse: `feeDestination`, `adminTimelock`,
 * `referralBps`, `commitMinDelay`, `commitMaxAge`, `permanentPrice` and the
 * whole price table each move the collection address too — through `minter`,
 * which is the registrar, whose address is a hash of all of them — and NEITHER
 * script had an env var for any of them.
 *
 * The collection address is hashed into every NFT item address
 * (`itemAddress(itemCode, nameHash, collection)`), so the salt cannot be changed
 * after the first mint. Getting this wrong at launch is not a bad deploy, it is
 * a dead namespace.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS FILE IS
 * ---------------------------------------------------------------------------
 * `deployPlan.ts` already says "THE DEPLOY SCRIPT AND THE THING THAT VERIFIES IT
 * MUST NOT BE TWO DIFFERENT OPINIONS". That held for the PLAN and not for the
 * INPUTS to the plan: three call sites built `DeployPlanOptions` by hand from
 * three different sources (env in the miner, a different env in the deployer, a
 * JSON summary in preflight-check).
 *
 * So the inputs are DATA too, in one file on disk, with exactly one function
 * that writes it and exactly one that reads it:
 *
 *     mine-vanity-address.ts  --writeDeployConfig-->  deploy-config.json
 *     deploy-localnet.ts      <--planOptionsFromConfig--
 *     preflight-check.ts      <--planOptionsFromConfig--   (from the deploy summary)
 *
 * `assertDeployConfigMatches` is the gate. It rebuilds the plan from the file
 * and refuses unless
 *
 *   1. the canonical digest of `config` matches the one recorded in the file,
 *   2. `buildDeployPlan(config)` reproduces `config` byte-for-byte (so a change
 *      to deployPlan.ts's own defaults or derivation is caught, not just a change
 *      to the operator's inputs),
 *   3. the derived registrar/collection/resolver addresses match the recorded
 *      expected ones,
 *   4. the on-disk `build/` code hashes match the four recorded ones.
 *
 * (4) is the one a recompile trips. A contract edit moves the code hash, which
 * moves the registrar address, which moves the collection address — and before
 * this file the deploy would simply have used the new one, silently.
 */
import { createHash } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { Address, Cell } from '@ton/core';
import { WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import {
    ARTIFACTS, Artifact, DeployPlan, DeployPlanOptions, DeployedConfig, buildDeployPlan, shortHash,
} from './deployPlan';

export const DEPLOY_CONFIG_SCHEMA = 'emoji-ns/deploy-config/1';
/** Default path. Both scripts use it; both take DEPLOY_CONFIG to override. */
export const DEFAULT_DEPLOY_CONFIG_PATH = 'deploy-config.json';

/**
 * The three per-message values. NOT address-affecting — they are amounts on the
 * deploying messages, not bytes in a storage cell — but they are inputs to
 * `buildDeployPlan`, so they are recorded here rather than left to drift. Proved
 * non-address-affecting in audit/round31/deploy/F8_config_binding.spec.ts.
 */
export interface DeployValues {
    /** nanoton, decimal strings, so the file survives JSON.parse without BigInt. */
    registrar: string;
    collection: string;
    resolver: string;
}

export interface DeployConfigFile {
    schema: typeof DEPLOY_CONFIG_SCHEMA;
    /** ISO timestamp the miner wrote it. Provenance only. */
    minedAt: string;
    /** The suffix that was searched for, or null for a no-mine (salt supplied). */
    suffix: string | null;
    /**
     * R31-W2. THE WALLET VERSION THE ADMIN WAS DERIVED WITH.
     *
     * `admin` is hashed into both genesis cells, and (mnemonic, version) -> address
     * is two-to-one: the same 24 words give a v4 and a v5 wallet at different
     * addresses. R31-F8 moved every other address-affecting input out of the
     * environment and into this file; this one was left behind, so the deployer
     * still defaulted to v4 from an env var and a v5 operator who forgot the flag
     * got an admin-mismatch abort instead of a deploy.
     *
     * Safe either way — the abort is clean and names WALLET_VERSION — but it is
     * an avoidable hour, since the miner already knows the answer. `null` on a
     * config written before this field existed; the deployer falls back to the
     * environment then.
     */
    walletVersion: 'v4' | 'v5' | null;
    /** Attempts the search took. Provenance only. */
    attempts: string | null;
    /**
     * EVERY input to `buildDeployPlan` that changes a contract address, in the
     * exact shape `plan.config` produces — so the deployer can round-trip it and
     * compare with `deepEqual` instead of field by field.
     */
    config: DeployedConfig;
    /** The three deploy message values. Not address-affecting; recorded anyway. */
    values: DeployValues;
    /** sha256 of `canonicalJson(config)`. Catches a hand-edited config block. */
    configDigest: string;
    /** The four `build/` artifacts this was mined against, short-hash form. */
    codeHashes: Record<string, string>;
    /** What `buildDeployPlan` produced. The deployer must reproduce all three. */
    expected: {
        registrar: string;
        collection: string;
        resolver: string | null;
    };
}

/**
 * Stable JSON: keys sorted at every level, no whitespace. The digest has to be a
 * function of the VALUES and not of the order `JSON.stringify` happened to walk
 * an object literal in, or re-serialising the same config in a different script
 * changes the hash.
 */
export function canonicalJson(v: unknown): string {
    if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
    if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).sort()
        .filter(k => o[k] !== undefined)
        .map(k => JSON.stringify(k) + ':' + canonicalJson(o[k]))
        .join(',') + '}';
}

/** sha256 of the canonical form. 64 hex chars. */
export function configDigest(c: DeployedConfig): string {
    return createHash('sha256').update(canonicalJson(c), 'utf8').digest('hex');
}

/**
 * THE ONE READER. `DeployedConfig` -> `DeployPlanOptions`.
 *
 * Every field is passed EXPLICITLY. Nothing here may fall back to a
 * `deployPlan.ts` default: a default reached on this path is exactly the
 * divergence R31-F8 is about — the miner takes the default, records the
 * resolved value, and the deployer must then use the RECORDED value even if the
 * default has since changed. `assertDeployConfigMatches` proves the round trip.
 */
export function planOptionsFromConfig(
    c: DeployedConfig,
    code: (name: Artifact) => Cell,
    values?: DeployValues,
): DeployPlanOptions {
    return {
        admin: Address.parse(c.admin),
        signerPublicKey: Buffer.from(c.signerPublicKey, 'hex'),
        code,
        vanitySalt: BigInt(c.vanitySalt),
        collectionUri: c.collectionUri,
        commonUri: c.commonUri,
        royaltyNumerator: c.royalty.numerator,
        royaltyDenominator: c.royalty.denominator,
        royaltyDestination: Address.parse(c.royalty.destination),
        feeDestination: Address.parse(c.feeDestination),
        referralBps: c.referralBps,
        prices: {
            p2: BigInt(c.prices.p2), p3: BigInt(c.prices.p3), p4: BigInt(c.prices.p4),
            p5: BigInt(c.prices.p5), p67: BigInt(c.prices.p67),
        },
        permanentPrice: BigInt(c.permanentPrice),
        commitMinDelay: c.commitMinDelay,
        commitMaxAge: c.commitMaxAge,
        adminTimelock: c.adminTimelock,
        withLegacyResolver: c.withLegacyResolver,
        ...(values ? {
            registrarValue: BigInt(values.registrar),
            collectionValue: BigInt(values.collection),
            resolverValue: BigInt(values.resolver),
        } : {}),
    };
}

const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });

/** THE ONE WRITER. A plan -> the file the deployer will be handed. */
export function deployConfigFileFromPlan(
    plan: DeployPlan,
    meta: { suffix?: string | null; attempts?: string | number | null;
            walletVersion?: 'v4' | 'v5' | null } = {},
): DeployConfigFile {
    const byLabel = (l: string) => plan.deploys.find(d => d.label.startsWith(l));
    return {
        schema: DEPLOY_CONFIG_SCHEMA,
        minedAt: new Date().toISOString(),
        suffix: meta.suffix ?? null,
        walletVersion: meta.walletVersion ?? null,
        attempts: meta.attempts === undefined || meta.attempts === null
            ? null : String(meta.attempts),
        config: plan.config,
        values: {
            registrar: (byLabel('registrar')?.value ?? 20_000_000_000n).toString(),
            collection: (byLabel('collection')?.value ?? 5_000_000_000n).toString(),
            resolver: (byLabel('resolver')?.value ?? 5_000_000_000n).toString(),
        },
        configDigest: configDigest(plan.config),
        codeHashes: plan.codeHashes,
        expected: {
            registrar: eq(plan.registrar),
            collection: eq(plan.collection),
            resolver: plan.resolver ? eq(plan.resolver) : null,
        },
    };
}

export function writeDeployConfig(path: string, f: DeployConfigFile): void {
    writeFileSync(path, JSON.stringify(f, null, 2) + '\n');
}

/** Parse + shape-check. Throws with the field that is missing, not "undefined". */
export function readDeployConfig(path: string): DeployConfigFile {
    let raw: string;
    try { raw = readFileSync(path, 'utf8'); }
    catch (e: any) { throw new Error(`cannot read ${path} — ${e?.message ?? e}`); }
    let f: any;
    try { f = JSON.parse(raw); }
    catch (e: any) { throw new Error(`${path} is not valid JSON — ${e?.message ?? e}`); }
    if (f?.schema !== DEPLOY_CONFIG_SCHEMA) {
        throw new Error(
            `${path} has schema ${JSON.stringify(f?.schema)}, expected "${DEPLOY_CONFIG_SCHEMA}". `
          + 'Re-run scripts/mine-vanity-address.ts to produce a current one.');
    }
    const need = (cond: boolean, what: string) => {
        if (!cond) throw new Error(`${path} is missing or malformed: ${what}`);
    };
    need(!!f.config, 'config');
    need(!!f.expected?.collection && !!f.expected?.registrar, 'expected.registrar / expected.collection');
    need(typeof f.configDigest === 'string' && /^[0-9a-f]{64}$/.test(f.configDigest), 'configDigest');
    need(!!f.codeHashes, 'codeHashes');
    for (const a of ARTIFACTS) need(typeof f.codeHashes[a] === 'string', `codeHashes.${a}`);
    need(!!f.values, 'values');
    for (const k of ['registrar', 'collection', 'resolver'] as const)
        need(typeof f.values[k] === 'string', `values.${k}`);
    const c = f.config;
    for (const k of ['admin', 'feeDestination', 'signerPublicKey', 'vanitySalt', 'collectionUri',
                     'commonUri', 'permanentPrice'] as const)
        need(typeof c[k] === 'string', `config.${k}`);
    for (const k of ['commitMinDelay', 'commitMaxAge', 'referralBps', 'adminTimelock'] as const)
        need(typeof c[k] === 'number', `config.${k}`);
    need(typeof c.withLegacyResolver === 'boolean', 'config.withLegacyResolver');
    need(!!c.royalty && typeof c.royalty.destination === 'string'
         && typeof c.royalty.numerator === 'number' && typeof c.royalty.denominator === 'number',
         'config.royalty');
    need(!!c.prices, 'config.prices');
    for (const k of ['p2', 'p3', 'p4', 'p5', 'p67'] as const)
        need(typeof c.prices[k] === 'string', `config.prices.${k}`);
    return f as DeployConfigFile;
}

export interface ConfigMismatch {
    what: string;
    expected: string;
    got: string;
}

/**
 * THE GATE. Rebuild the plan from the file and prove it is the same deployment.
 *
 * Returns the rebuilt plan on success. On failure returns every mismatch found —
 * all of them, not the first — because the operator has to know whether one
 * field drifted or the whole build did.
 */
export function checkDeployConfig(
    f: DeployConfigFile,
    code: (name: Artifact) => Cell,
): { plan: DeployPlan | null; mismatches: ConfigMismatch[]; buildError: string | null } {
    const mismatches: ConfigMismatch[] = [];

    // (1) the file has not been hand-edited since it was written
    const digest = configDigest(f.config);
    if (digest !== f.configDigest) {
        mismatches.push({ what: 'configDigest (the config block was edited after mining)',
                          expected: f.configDigest, got: digest });
    }

    // (4) the build has not moved under the file. Checked BEFORE the plan is
    // built, because a code-hash change is the cause and the address change is
    // only the symptom — reporting the symptom first sends the operator looking
    // at their config when the answer is "you recompiled".
    for (const a of ARTIFACTS) {
        const onDisk = shortHash(code(a));
        if (onDisk !== f.codeHashes[a]) {
            mismatches.push({ what: `code hash ${a} (build/ changed since mining)`,
                              expected: f.codeHashes[a], got: onDisk });
        }
    }

    let plan: DeployPlan | null = null;
    let buildError: string | null = null;
    try {
        plan = buildDeployPlan(planOptionsFromConfig(f.config, code, f.values));
    } catch (e: any) {
        buildError = e?.message ?? String(e);
        return { plan: null, mismatches, buildError };
    }

    // (2) the round trip. `buildDeployPlan` resolving its own defaults must
    // reproduce the recorded config EXACTLY — this is the deepEqual the audit
    // asked for, and it is what catches a change to deployPlan.ts itself.
    const want = canonicalJson(f.config);
    const got = canonicalJson(plan.config);
    if (want !== got) {
        mismatches.push({ what: 'buildDeployPlan(config).config != config (deployPlan.ts changed)',
                          expected: want, got });
    }

    // (3) the addresses
    const pairs: [string, string, string | null][] = [
        ['registrar address', eq(plan.registrar), f.expected.registrar],
        ['COLLECTION address', eq(plan.collection), f.expected.collection],
        ['resolver address', plan.resolver ? eq(plan.resolver) : null as any, f.expected.resolver],
    ];
    for (const [what, derived, recorded] of pairs) {
        if (String(derived) !== String(recorded)) {
            mismatches.push({ what, expected: String(recorded), got: String(derived) });
        }
    }

    return { plan, mismatches, buildError };
}

/** `checkDeployConfig`, but it throws the operator-facing message. */
export function assertDeployConfigMatches(
    f: DeployConfigFile,
    code: (name: Artifact) => Cell,
    path = DEFAULT_DEPLOY_CONFIG_PATH,
): DeployPlan {
    const { plan, mismatches, buildError } = checkDeployConfig(f, code);
    if (buildError) {
        throw new Error(
            `${path} does not describe a buildable deployment.\n`
          + `    buildDeployPlan threw: ${buildError}\n\n`
          + '    The file was written by scripts/mine-vanity-address.ts, so either it has been\n'
          + '    hand-edited or a wrapper rule changed since it was mined. Re-mine.');
    }
    if (mismatches.length) {
        throw new Error(
            `${path} does NOT describe this build. ${mismatches.length} mismatch(es):\n\n`
          + mismatches.map(m =>
                `      ${m.what}\n`
              + `        mined  ${trunc(m.expected)}\n`
              + `        here   ${trunc(m.got)}`).join('\n\n')
          + '\n\n'
          + '    The collection address is a hash of (collection code + every byte of the\n'
          + '    genesis storage cell), and the registrar address — which is the collection\'s\n'
          + '    `minter`, inside that cell — is a hash of the registrar code plus admin,\n'
          + '    signer key, fee destination, the price table, the commit timing, referralBps,\n'
          + '    permanentPrice and adminTimelock. Any one of them moves the collection.\n\n'
          + '    Every NFT item address derives from the collection address, so this cannot be\n'
          + '    corrected after the first mint. Nothing has been sent.\n\n'
          + '    If build/ moved: `git stash` back to the mined revision and `node build.mjs`,\n'
          + '    or re-mine against the new build (the salt is dead either way).\n'
          + '    If the config moved: re-mine. Do not edit the file.');
    }
    return plan!;
}

function trunc(s: string): string {
    return s.length <= 160 ? s : s.slice(0, 157) + '...';
}

/**
 * The address-affecting environment variables the MINER reads. The deployer
 * refuses every one of them: after R31-F8 there is exactly one way for a value
 * to reach `buildDeployPlan` on the deploy path, and it is the frozen file.
 *
 * `SIGNER_SEED` is deliberately NOT in this list. The seed is a secret and is
 * never written to the config file — only its public key is — so it must still
 * arrive from the environment at deploy time. The deployer derives the public
 * key and compares it against `config.signerPublicKey`, which is the same
 * binding this list gives everything else.
 */
export const MINER_CONFIG_ENV = [
    'ADMIN', 'COLLECTION_URI', 'COMMON_URI', 'VANITY_SALT',
    'ROYALTY_NUM', 'ROYALTY_DEN', 'ROYALTY_DEST',
    'FEE_DESTINATION', 'REFERRAL_BPS', 'ADMIN_TIMELOCK',
    'COMMIT_MIN_DELAY', 'COMMIT_MAX_AGE', 'PERMANENT_PRICE',
    'PRICE_P2', 'PRICE_P3', 'PRICE_P4', 'PRICE_P5', 'PRICE_P67',
    'WITH_LEGACY_RESOLVER',
    'REGISTRAR_VALUE', 'COLLECTION_VALUE', 'RESOLVER_VALUE',
] as const;

/**
 * THE ADMIN, DERIVED THE SAME WAY BY BOTH SCRIPTS.
 *
 * R30/D1-d: the miner's `ADMIN` was a free-form env var while the deployer's
 * admin WAS the deploying wallet (`admin: wallet.address`), so mining with
 * `ADMIN=<multisig>` — which is what a runbook that hands over to a multisig at
 * step 7 makes an operator want to type — produced a salt for a collection the
 * deploy could never build. Measured: the two addresses differ.
 *
 * `admin` must be the DEPLOYING WALLET, because every wiring message
 * (SetNftCollection, AnnounceMinter, SetResolver) is admin-only and is sent by
 * that wallet. The handover to a multisig is a later, staged step. So both
 * scripts derive it from the same mnemonic through this function, and the
 * deployer refuses if `config.admin` is not the wallet it is about to send from.
 */
export function walletAddressFor(publicKey: Buffer, version: string): Address {
    if (version !== 'v4' && version !== 'v5') {
        throw new Error(`WALLET_VERSION must be v4 or v5, got ${JSON.stringify(version)}`);
    }
    return (version === 'v5'
        ? WalletContractV5R1.create({ workchain: 0, publicKey })
        : WalletContractV4.create({ workchain: 0, publicKey })).address;
}

/** A one-screen human rendering of what is about to be deployed. */
export function formatDeployConfig(f: DeployConfigFile): string {
    const c = f.config;
    const g = (v: string) => (Number(BigInt(v)) / 1e9).toString();
    return [
        `  mined at   ${f.minedAt}` + (f.suffix ? `   suffix "${f.suffix}"` : '   (no suffix search)'),
        `  digest     ${f.configDigest}`,
        `  admin      ${c.admin}`,
        `  feeDest    ${c.feeDestination}`,
        `  signerKey  ${c.signerPublicKey}`,
        `  salt       ${c.vanitySalt}`,
        `  collUri    ${c.collectionUri}`,
        `  commonUri  ${c.commonUri}`,
        `  royalty    ${c.royalty.numerator}/${c.royalty.denominator} -> ${c.royalty.destination}`,
        `  prices     p2=${g(c.prices.p2)} p3=${g(c.prices.p3)} p4=${g(c.prices.p4)} `
            + `p5=${g(c.prices.p5)} p67=${g(c.prices.p67)}  permanent=${g(c.permanentPrice)}`,
        `  timing     commitMinDelay=${c.commitMinDelay} commitMaxAge=${c.commitMaxAge} `
            + `adminTimelock=${c.adminTimelock} referralBps=${c.referralBps}`,
        `  legacy     withLegacyResolver=${c.withLegacyResolver}`,
        `  code       ${ARTIFACTS.map(a => `${a.replace('emoji_', '')}=${f.codeHashes[a]}`).join('  ')}`,
        `  registrar  ${f.expected.registrar}`,
        `  COLLECTION ${f.expected.collection}`,
    ].join('\n');
}
