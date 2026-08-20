/**
 * R31/F8-B — THE FROZEN DEPLOY CONFIG, AND THE GATE THAT BINDS IT TO THE DEPLOY.
 *
 * R30/D1 (F-8): `scripts/mine-vanity-address.ts` and `scripts/deploy-localnet.ts`
 * read different configuration, so the mined collection address was not the
 * deployed one. Measured there, at salt 12345:
 *
 *     miner  (ROYALTY_DEST set)  EQCxQ2sswQLyD13NxB_-QQxXDz94QOkycuEdZepKdZzLTMkh
 *     deploy (royalty -> admin)  EQAD6KsvfXco_Se6bvcbDnCB3wiRg8RMecInPjKotlNUVdui
 *
 * The fix is structural: the miner writes `deploy-config.json` carrying every
 * input, the salt, the expected addresses and the four code hashes; the deployer
 * reads THAT and refuses every address-affecting env var; and before a single
 * message is sent it re-derives everything and aborts on any disagreement.
 *
 * This file drives the gate. Half of it is in-process (`checkDeployConfig`), half
 * of it SPAWNS the two CLIs, because R25-B1's lesson was that the plan was under
 * test and the CLI was not.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { Address, Cell } from '@ton/core';
import { keyPairFromSeed, mnemonicToPrivateKey } from '@ton/crypto';
import { buildDeployPlan, Artifact, vanityProbe } from '../../../scripts/deployPlan';
import {
    DEPLOY_CONFIG_SCHEMA, MINER_CONFIG_ENV, canonicalJson, configDigest,
    deployConfigFileFromPlan, planOptionsFromConfig, readDeployConfig, checkDeployConfig,
    assertDeployConfigMatches, writeDeployConfig, walletAddressFor, DeployConfigFile,
} from '../../../scripts/deployConfig';

const ROOT = process.cwd();
const code = (n: Artifact | string): Cell =>
    Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));

const ADMIN = Address.parse('EQAX21A4fIw7hX1jmRjvJT0DX7H_FUItj2duCBWtK4ayEiC_');
const TREASURY = Address.parse('EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N');
const SIGNER = keyPairFromSeed(Buffer.from('ab'.repeat(32), 'hex')).publicKey;
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });

/** A production-shaped plan: nothing on a deployPlan.ts default, so the round
 *  trip has something to get wrong. */
const PROD = () => ({
    admin: ADMIN, signerPublicKey: SIGNER, code,
    vanitySalt: 12345n,
    collectionUri: 'https://api.emojiverse.xyz/collection.json',
    commonUri: 'https://api.emojiverse.xyz/item/',
    royaltyNumerator: 7, royaltyDenominator: 200, royaltyDestination: TREASURY,
    feeDestination: TREASURY, referralBps: 250, adminTimelock: 86400,
    commitMinDelay: 90, commitMaxAge: 7200, permanentPrice: 900_000_000_000n,
    prices: { p2: 21_000_000_000n, p3: 16_000_000_000n, p4: 6_000_000_000n,
              p5: 4_000_000_000n, p67: 2_000_000_000n },
    withLegacyResolver: false,
});

const tmp = () => mkdtempSync(join(tmpdir(), 'r31f8-'));

describe('R31/F8-B — the frozen config file round trip', () => {

    it('F8-B1: the miner writes it, the deployer reproduces it EXACTLY', () => {
        const plan = buildDeployPlan(PROD());
        const file = deployConfigFileFromPlan(plan, { suffix: 'Emoji', attempts: 33_500_000 });
        const dir = tmp();
        try {
            const p = join(dir, 'deploy-config.json');
            writeDeployConfig(p, file);
            const back = readDeployConfig(p);

            // deepEqual, via the canonical form the digest is taken over.
            expect(canonicalJson(back)).toBe(canonicalJson(file));
            expect(back.configDigest).toBe(configDigest(back.config));

            // ...and the deployer's own gate.
            const rebuilt = assertDeployConfigMatches(back, code, p);
            console.log(`\n  mined      ${file.expected.collection}`);
            console.log(`  rebuilt    ${eq(rebuilt.collection)}`);
            console.log(`  digest     ${back.configDigest}`);
            console.log(`  schema     ${back.schema}`);
            expect(eq(rebuilt.collection)).toBe(file.expected.collection);
            expect(eq(rebuilt.registrar)).toBe(file.expected.registrar);
            expect(canonicalJson(rebuilt.config)).toBe(canonicalJson(file.config));
            expect(back.schema).toBe(DEPLOY_CONFIG_SCHEMA);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it('F8-B2: the round trip is LOSSLESS for every field, including the defaults', () => {
        // The subtle half. A miner that omits an input records the value
        // `buildDeployPlan` RESOLVED it to, and the deployer must then use the
        // recorded value — otherwise a later change to a deployPlan.ts default
        // silently moves the address under a salt that is already mined.
        const bare = buildDeployPlan({ admin: ADMIN, signerPublicKey: SIGNER, code });
        const file = deployConfigFileFromPlan(bare);
        const opts = planOptionsFromConfig(file.config, code, file.values);
        const again = buildDeployPlan(opts);
        console.log(`\n  a plan built from NOTHING but admin+signer+code:`);
        console.log(`    collection ${eq(bare.collection)}`);
        console.log(`    re-derived from the frozen file: ${eq(again.collection)}`);
        expect(canonicalJson(again.config)).toBe(canonicalJson(bare.config));
        expect(eq(again.collection)).toBe(eq(bare.collection));
        expect(eq(again.registrar)).toBe(eq(bare.registrar));
        // every recorded value is explicit — no `undefined` reaching a default
        for (const [k, v] of Object.entries(opts)) {
            if (k === 'code') continue;
            expect(v, `planOptionsFromConfig left ${k} undefined`).not.toBeUndefined();
        }
        console.log(`    every DeployPlanOptions field is passed explicitly: `
                  + `${Object.keys(opts).length} of them`);
    });

    it('F8-B3: the tamper matrix — one edited field, one refusal, every time', () => {
        const plan = buildDeployPlan(PROD());
        const good = deployConfigFileFromPlan(plan);

        /** Edit one thing. `fixDigest` models an operator who "helpfully" also
         *  recomputes the digest, so the address check is the one under test. */
        const tamper = (name: string, f: (x: any) => void, fixDigest: boolean) => {
            const bad = JSON.parse(JSON.stringify(good)) as DeployConfigFile;
            f(bad);
            if (fixDigest) bad.configDigest = configDigest(bad.config);
            const { mismatches } = checkDeployConfig(bad, code);
            console.log(`  ${name.padEnd(44)} -> ${mismatches.length} mismatch(es): `
                      + mismatches.map(m => m.what.split(' (')[0]).join(', '));
            expect(mismatches.length, name).toBeGreaterThan(0);
            return mismatches;
        };

        console.log('');
        // (a) config edits WITHOUT re-digesting — caught by the digest alone
        tamper('royalty.destination edited, digest left alone',
            b => { b.config.royalty.destination = eq(ADMIN); }, false)
            .some(m => expect(m.what).toMatch(/configDigest|address/));
        // (b) the same edits WITH the digest recomputed — caught by the ADDRESS
        for (const [what, edit] of [
            ['royalty.destination', (b: any) => { b.config.royalty.destination = eq(ADMIN); }],
            ['feeDestination', (b: any) => { b.config.feeDestination = eq(ADMIN); }],
            ['admin', (b: any) => { b.config.admin = eq(TREASURY); }],
            ['signerPublicKey', (b: any) => { b.config.signerPublicKey = 'cd'.repeat(32); }],
            ['vanitySalt', (b: any) => { b.config.vanitySalt = '12346'; }],
            ['commonUri', (b: any) => { b.config.commonUri = 'https://other.xyz/item/'; }],
            ['collectionUri', (b: any) => { b.config.collectionUri = 'https://other.xyz/c.json'; }],
            ['prices.p2', (b: any) => { b.config.prices.p2 = '20000000000'; }],
            ['permanentPrice', (b: any) => { b.config.permanentPrice = '1000000000000'; }],
            ['commitMinDelay', (b: any) => { b.config.commitMinDelay = 60; }],
            ['commitMaxAge', (b: any) => { b.config.commitMaxAge = 86400; }],
            ['adminTimelock', (b: any) => { b.config.adminTimelock = 172800; }],
            ['referralBps', (b: any) => { b.config.referralBps = 500; }],
            ['royalty.numerator', (b: any) => { b.config.royalty.numerator = 5; }],
            ['royalty.denominator', (b: any) => { b.config.royalty.denominator = 100; }],
        ] as [string, (b: any) => void][]) {
            const ms = tamper(`${what} edited + digest recomputed`, edit, true);
            expect(ms.some(m => /address/i.test(m.what)), what).toBe(true);
        }
        // (c) the two fields the ROUND TRIP catches and nothing else does.
        //     `resolverCount` is always 0 in a plan this repo can build (R12: never
        //     AddResolver), and `withLegacyResolver` changes whether the plan has a
        //     resolver at all — neither moves the collection address, so only
        //     `buildDeployPlan(config).config != config` and `expected.resolver` see
        //     them. A forged file claiming either is refused.
        {
            const ms = tamper('config.resolverCount = 1 + digest recomputed',
                b => { (b.config as any).resolverCount = 1; }, true);
            expect(ms.some(m => /deployPlan\.ts changed|!= config/.test(m.what))).toBe(true);
        }
        {
            const ms = tamper('config.withLegacyResolver = true + digest recomputed',
                b => { b.config.withLegacyResolver = true; }, true);
            expect(ms.some(m => /resolver address/.test(m.what))).toBe(true);
        }

        // (d) the expected address itself edited — caught, in the other direction
        tamper('expected.collection edited',
            b => { b.expected.collection = eq(ADMIN); }, false);
        tamper('expected.registrar edited',
            b => { b.expected.registrar = eq(ADMIN); }, false);
        // (e) a code hash edited — the recompile shape
        tamper('codeHashes.emoji_nft_item edited',
            b => { b.codeHashes.emoji_nft_item = 'DEADBEEFDEADBEEF'; }, false);
        console.log('\n  every single-field edit is refused, and nothing is sent.');
    });

    it('F8-B4: a REAL recompile is caught — not a synthetic hash edit', () => {
        // audit/round31/adversarial-registrar/_prepatch/ holds a genuinely
        // different Tolk compile of the registrar. Mining against one build and
        // deploying against the other is the exact "you edited a contract after
        // mining" failure, and it must fail LOUDLY rather than quietly deploying
        // to a different address.
        const PRE = 'audit/round31/adversarial-registrar/_prepatch/registrar_prepatch.boc.b64';
        expect(existsSync(PRE), 'the prepatch registrar build is missing').toBe(true);
        const other = (n: Artifact | string): Cell =>
            n === 'emoji_registrar_v4' ? Cell.fromBase64(readFileSync(PRE, 'utf8')) : code(n);

        const mined = deployConfigFileFromPlan(buildDeployPlan({ ...PROD(), code: other }));
        const nowPlan = buildDeployPlan({ ...PROD(), code });
        console.log(`\n  mined against registrar ${mined.codeHashes.emoji_registrar_v4}`
                  + `  -> collection ${mined.expected.collection}`);
        console.log(`  build/ now has registrar ${nowPlan.codeHashes.emoji_registrar_v4}`
                  + `  -> collection ${eq(nowPlan.collection)}`);
        expect(mined.expected.collection).not.toBe(eq(nowPlan.collection));

        const { mismatches } = checkDeployConfig(mined, code);
        console.log(`\n  the gate reports ${mismatches.length}:`);
        for (const m of mismatches) console.log(`    ${m.what}\n      mined ${m.expected}\n      here  ${m.got}`);
        // the CAUSE is reported first, not just the symptom
        expect(mismatches[0].what).toMatch(/code hash emoji_registrar_v4/);
        expect(mismatches.some(m => /registrar address/.test(m.what))).toBe(true);
        expect(mismatches.some(m => /COLLECTION address/.test(m.what))).toBe(true);
        expect(() => assertDeployConfigMatches(mined, code)).toThrow(/does NOT describe this build/);
    });

    it('F8-B5: the historical divergence, reproduced — and closed', () => {
        // The two hand-built option sets from R30/D1, verbatim in shape.
        const minerOpts = {
            admin: ADMIN, signerPublicKey: SIGNER, code,
            collectionUri: 'https://api.emojiverse.xyz/collection.json',
            commonUri: 'https://api.emojiverse.xyz/item/',
            royaltyNumerator: 5, royaltyDenominator: 100, royaltyDestination: TREASURY,
        };
        const deployerOpts = {
            admin: ADMIN, signerPublicKey: SIGNER, code, vanitySalt: 12345n,
            collectionUri: 'https://api.emojiverse.xyz/collection.json',
            commonUri: 'https://api.emojiverse.xyz/item/',
            withLegacyResolver: false,
        };
        const mined = vanityProbe(minerOpts).addressForSalt(12345n);
        const deployed = buildDeployPlan(deployerOpts).collection;
        console.log(`\n  THE OLD PATH, salt 12345`);
        console.log(`    miner  ${eq(mined)}`);
        console.log(`    deploy ${eq(deployed)}`);
        console.log(`    same:  ${mined.equals(deployed)}`);
        expect(mined.equals(deployed)).toBe(false);

        // THE NEW PATH: the miner freezes what it mined, the deployer rebuilds
        // from the file. There is no second set of options to disagree with.
        const file = deployConfigFileFromPlan(
            buildDeployPlan({ ...minerOpts, vanitySalt: 12345n }), { suffix: null });
        const rebuilt = assertDeployConfigMatches(file, code);
        console.log(`\n  THE NEW PATH`);
        console.log(`    frozen   ${file.expected.collection}`);
        console.log(`    deployed ${eq(rebuilt.collection)}`);
        expect(eq(rebuilt.collection)).toBe(file.expected.collection);
        expect(eq(rebuilt.collection)).toBe(eq(mined));
        // and the old deployer's answer is not reachable from the file at all
        expect(eq(rebuilt.collection)).not.toBe(eq(deployed));
    });

    it('F8-B6: the shape check names the missing field instead of throwing on undefined', () => {
        const good = deployConfigFileFromPlan(buildDeployPlan(PROD()));
        const dir = tmp();
        try {
            const cases: [string, (b: any) => void, RegExp][] = [
                ['no schema', b => { delete b.schema; }, /schema/],
                ['old schema', b => { b.schema = 'emoji-ns/deploy-config/0'; }, /expected "emoji-ns\/deploy-config\/1"/],
                ['no config', b => { delete b.config; }, /missing or malformed: config/],
                ['no digest', b => { delete b.configDigest; }, /configDigest/],
                ['no codeHashes.emoji_nft_item', b => { delete b.codeHashes.emoji_nft_item; },
                    /codeHashes\.emoji_nft_item/],
                ['no values', b => { delete b.values; }, /values/],
                ['prices.p5 as a number', b => { b.config.prices.p5 = 3000000000; }, /config\.prices\.p5/],
                ['commitMaxAge as a string', b => { b.config.commitMaxAge = '86400'; }, /config\.commitMaxAge/],
                ['no royalty', b => { delete b.config.royalty; }, /config\.royalty/],
            ];
            console.log('');
            for (const [what, edit, re] of cases) {
                const bad = JSON.parse(JSON.stringify(good));
                edit(bad);
                const p = join(dir, 'x.json');
                writeFileSync(p, JSON.stringify(bad));
                let msg = 'NOT THROWN';
                try { readDeployConfig(p); } catch (e: any) { msg = e.message; }
                console.log(`  ${what.padEnd(32)} -> ${msg.split('\n')[0].slice(0, 90)}`);
                expect(msg, what).toMatch(re);
            }
            // and a file that is not JSON at all
            const p = join(dir, 'y.json');
            writeFileSync(p, 'not json {');
            expect(() => readDeployConfig(p)).toThrow(/is not valid JSON/);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });
});

describe('R31/F8-B — the CLIs (spawned, because the plan was never the thing that broke)', () => {
    const MN = Array(24).fill('abandon').join(' ');
    const SEED = 'ab'.repeat(32);

    /** Curated env: nothing inherited that the deployer would refuse. */
    const baseEnv = () => {
        const e: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env))
            if (v !== undefined && !(MINER_CONFIG_ENV as readonly string[]).includes(k)) e[k] = v;
        return e;
    };
    const run = (script: string, env: Record<string, string>) => spawnSync(
        'npx', ['tsx', `scripts/${script}`],
        { cwd: ROOT, encoding: 'utf8', timeout: 240_000, env: { ...baseEnv(), ...env } });

    it('F8-B7: STATIC — the deployer cannot build a plan of its own', () => {
        const dep = readFileSync(`${ROOT}/scripts/deploy-localnet.ts`, 'utf8');
        // The whole fix in one assertion: there is no `buildDeployPlan(` call in
        // the deploy script any more. The only way it gets a plan is through
        // `assertDeployConfigMatches`, which cannot return one that disagrees with
        // the file.
        console.log(`\n  deploy-localnet.ts calls buildDeployPlan: ${/buildDeployPlan\s*\(/.test(dep)}`);
        expect(/buildDeployPlan\s*\(/.test(dep)).toBe(false);
        expect(dep).toMatch(/assertDeployConfigMatches\(cfgFile, code, CONFIG_PATH\)/);

        // ...and it reads none of the mining-time env vars except through the
        // refusal list, which is imported rather than restated.
        for (const n of MINER_CONFIG_ENV) {
            expect(new RegExp(`process\\.env\\.${n}\\b`).test(dep),
                `deploy-localnet.ts still reads ${n}`).toBe(false);
        }
        expect(dep).toMatch(/MINER_CONFIG_ENV\.filter/);
        console.log(`  reads none of the ${MINER_CONFIG_ENV.length} mining env vars directly`);

        // the three bindings, present and ordered before the first send
        const iAdmin = dep.indexOf('was mined for a different admin');
        const iSeed = dep.indexOf('does not derive the signer key');
        const iGate = dep.indexOf('assertDeployConfigMatches(cfgFile');
        const iSend = dep.indexOf('-- deploying --');
        console.log(`  admin bind @${iAdmin}, seed bind @${iSeed}, gate @${iGate}, first send @${iSend}`);
        for (const [n, i] of [['admin', iAdmin], ['seed', iSeed], ['gate', iGate]] as [string, number][]) {
            expect(i, n).toBeGreaterThan(0);
            expect(i, `${n} must be checked before the first send`).toBeLessThan(iSend);
        }
    });

    it('F8-B8: MEASURED — no config file, stray env, foreign admin: all exit 1, nothing sent', async () => {
        const dir = tmp();
        try {
            const missing = join(dir, 'nope.json');
            const a = run('deploy-localnet.ts', { MNEMONIC: MN, DEPLOY_CONFIG: missing });
            console.log(`\n  no config file          -> exit ${a.status}`);
            console.log('    ' + `${a.stderr}`.trim().split('\n')[0]);
            expect(a.status).toBe(1);
            expect(a.stderr).toMatch(/not found — there is nothing to deploy/);
            expect(a.stderr).toMatch(/mine-vanity-address\.ts/);

            // produce a real one through the real miner, MINE=0
            const cfg = join(dir, 'deploy-config.json');
            const m = run('mine-vanity-address.ts', {
                MNEMONIC: MN, MINE: '0', DEPLOY_CONFIG: cfg, SIGNER_SEED: SEED,
                COLLECTION_URI: 'https://api.emojiverse.xyz/collection.json',
                COMMON_URI: 'https://api.emojiverse.xyz/item/',
                ROYALTY_DEST: eq(TREASURY), FEE_DESTINATION: eq(TREASURY),
            });
            console.log(`  miner MINE=0            -> exit ${m.status}`);
            if (m.status !== 0) console.log(m.stdout, m.stderr);
            expect(m.status).toBe(0);
            expect(existsSync(cfg)).toBe(true);
            expect(m.stdout).toMatch(/verified   scripts\/deploy-localnet\.ts's own gate accepts this file/);
            const file = readDeployConfig(cfg);
            // it froze what it was told, not a default
            expect(file.config.royalty.destination).toBe(eq(TREASURY));
            expect(file.config.feeDestination).toBe(eq(TREASURY));
            expect(file.config.commonUri).toBe('https://api.emojiverse.xyz/item/');
            // and `admin` is the DEPLOYING wallet, derived — not an env var
            const mnKp = await mnemonicToPrivateKey(MN.split(' '));
            expect(file.config.admin).toBe(eq(walletAddressFor(mnKp.publicKey, 'v4')));
            console.log(`    froze admin=${file.config.admin} (the v4 wallet MNEMONIC derives)`);
            console.log(`    froze collection ${file.expected.collection}`);

            // stray env, with the config present and valid
            const b = run('deploy-localnet.ts',
                { MNEMONIC: MN, DEPLOY_CONFIG: cfg, SIGNER_SEED: SEED, VANITY_SALT: '99' });
            console.log(`  VANITY_SALT=99 set      -> exit ${b.status}`);
            console.log('    ' + `${b.stderr}`.trim().split('\n')[0]);
            expect(b.status).toBe(1);
            expect(b.stderr).toMatch(/mining-time inputs and this script does not read them/);
            expect(b.stderr).toMatch(/VANITY_SALT=99/);

            // a different mnemonic -> a different admin
            const c = run('deploy-localnet.ts', {
                MNEMONIC: Array(24).fill('ability').join(' '), DEPLOY_CONFIG: cfg, SIGNER_SEED: SEED });
            console.log(`  foreign mnemonic        -> exit ${c.status}`);
            console.log('    ' + `${c.stderr}`.trim().split('\n')[0]);
            expect(c.status).toBe(1);
            expect(c.stderr).toMatch(/was mined for a different admin/);

            // the right mnemonic, the WRONG signer seed
            const d = run('deploy-localnet.ts',
                { MNEMONIC: MN, DEPLOY_CONFIG: cfg, SIGNER_SEED: 'cd'.repeat(32) });
            console.log(`  wrong SIGNER_SEED       -> exit ${d.status}`);
            console.log('    ' + `${d.stderr}`.trim().split('\n')[0]);
            expect(d.status).toBe(1);
            expect(d.stderr).toMatch(/does not derive the signer key/);

            // everything right: the gate PASSES and the run only stops at the node
            const e = run('deploy-localnet.ts', {
                MNEMONIC: MN, DEPLOY_CONFIG: cfg, SIGNER_SEED: SEED,
                TON_ENDPOINT: 'http://127.0.0.1:1/api/v2' });
            console.log(`  all correct             -> exit ${e.status} (no node listening)`);
            expect(e.stdout).toMatch(/verified   digest, round trip, all three addresses/);
            expect(e.stdout).toContain(file.expected.collection);
            expect(e.stderr).toMatch(/cannot reach/);
            console.log('    reached the network only AFTER printing the verified config');
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 600_000);

    it('F8-B9: MEASURED — the miner refuses an ADMIN that is not the deploying wallet', () => {
        const dir = tmp();
        try {
            const cfg = join(dir, 'deploy-config.json');
            const r = run('mine-vanity-address.ts', {
                MNEMONIC: MN, MINE: '0', DEPLOY_CONFIG: cfg, SIGNER_SEED: SEED,
                ADMIN: eq(TREASURY),
                COLLECTION_URI: 'https://api.emojiverse.xyz/collection.json',
                COMMON_URI: 'https://api.emojiverse.xyz/item/',
                ROYALTY_DEST: eq(TREASURY), FEE_DESTINATION: eq(TREASURY),
            });
            console.log(`\n  ADMIN=<multisig> + MNEMONIC -> exit ${r.status}`);
            console.log('    ' + `${r.stderr}`.trim().split('\n').slice(0, 3).join('\n    '));
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/is not the wallet/);
            expect(existsSync(cfg)).toBe(false);

            // ...and it refuses to mine at all with neither
            const s = run('mine-vanity-address.ts', {
                MINE: '0', DEPLOY_CONFIG: cfg, SIGNER_SEED: SEED,
                COLLECTION_URI: 'https://api.emojiverse.xyz/collection.json',
                COMMON_URI: 'https://api.emojiverse.xyz/item/',
                ROYALTY_DEST: eq(TREASURY), FEE_DESTINATION: eq(TREASURY),
            });
            console.log(`  neither MNEMONIC nor ADMIN  -> exit ${s.status}`);
            expect(s.status).toBe(1);
            expect(s.stderr).toMatch(/set MNEMONIC \(preferred\) or ADMIN/);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 600_000);

    it('F8-B10: MEASURED — the miner refuses to freeze a placeholder launch config', () => {
        const dir = tmp();
        try {
            const cfg = join(dir, 'deploy-config.json');
            const r = run('mine-vanity-address.ts', { MNEMONIC: MN, MINE: '0', DEPLOY_CONFIG: cfg });
            console.log(`\n  nothing set -> exit ${r.status}`);
            console.log('  ' + `${r.stderr}`.trim().split('\n').slice(0, 7).join('\n  '));
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/REFUSING TO MINE/);
            // the four it has always named, plus FEE_DESTINATION (R31-F8): the
            // field ALL protocol revenue goes to had the same silent-default shape
            // as ROYALTY_DEST and was not even settable before this round.
            for (const n of ['COLLECTION_URI', 'COMMON_URI', 'SIGNER_SEED', 'ROYALTY_DEST',
                             'FEE_DESTINATION'])
                expect(r.stderr, n).toContain(n);
            expect(existsSync(cfg)).toBe(false);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 600_000);
});
