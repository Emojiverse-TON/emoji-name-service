/**
 * R30/D1 — THE VANITY SALT AND THE DEPLOY CONFIG: DO THE MINER AND THE DEPLOYER
 * BUILD THE SAME CELL?
 *
 * R13-4 removed the miner's private defaults so that `scripts/mine-vanity-address.ts`
 * and `scripts/deploy-localnet.ts` both go through `buildDeployPlan`. R26-7 then
 * added `assertProductionConfig()`, which REFUSES to mine unless the operator has
 * supplied the production config.
 *
 * This spec asks the next question: is the set of inputs the MINER reads the same
 * as the set the DEPLOYER reads? A salt is a function of the *whole* collection
 * genesis cell (and, through `minter`, of the whole registrar genesis cell). Any
 * input one side reads and the other does not is a silently dead salt — and the
 * salt cannot be re-mined after the first mint, because every item address derives
 * from the collection address.
 *
 * Inputs are read here off the two scripts' own source text so the spec cannot
 * drift from them.
 *
 * ---------------------------------------------------------------------------
 * R31-F8 CLOSED THIS, AND THE FOUR MEASUREMENTS BELOW ARE KEPT AS THE EVIDENCE.
 * ---------------------------------------------------------------------------
 * The answer to the question in the title was NO, four separate ways, and every
 * address in this file is the number that was measured. The fix is not "the two
 * scripts now read the same env" — that is a property nobody can hold — it is
 * that THE DEPLOYER NO LONGER READS THE ENVIRONMENT AT ALL. The miner freezes
 * every input into `deploy-config.json` (scripts/deployConfig.ts) and the deploy
 * script rebuilds the plan from that file, refuses every address-affecting env
 * var, and aborts unless the digest, the round-tripped config, all three
 * addresses and all four `build/` code hashes reproduce.
 *
 * So the source-text assertions here are INVERTED where the fix inverted them,
 * and each one says which. The arithmetic — "these inputs move the collection
 * address" — is unchanged and still true; it is the reason the file matters.
 * The gate itself is driven in audit/round31/deploy/.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { Address, Cell } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { buildDeployPlan, vanityProbe, Artifact, DEFAULT_COLLECTION_URI, DEFAULT_COMMON_URI } from '../../../scripts/deployPlan';
import { MINER_CONFIG_ENV } from '../../../scripts/deployConfig';

const loadCode = (n: Artifact | string): Cell =>
    Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));

const ADMIN = Address.parse('EQAX21A4fIw7hX1jmRjvJT0DX7H_FUItj2duCBWtK4ayEiC_');
const TREASURY = Address.parse('EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N');
const SIGNER = keyPairFromSeed(Buffer.from('ab'.repeat(32), 'hex')).publicKey;

const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });

/** Exactly what scripts/mine-vanity-address.ts `planOpts()` builds, with ROYALTY_DEST set. */
const minerOpts = (royaltyDest: Address) => ({
    admin: ADMIN,
    signerPublicKey: SIGNER,
    code: loadCode,
    collectionUri: 'https://api.emojiverse.xyz/collection.json',
    commonUri: 'https://api.emojiverse.xyz/item/',
    royaltyNumerator: 5,
    royaltyDenominator: 100,
    royaltyDestination: royaltyDest,
});

/** What scripts/deploy-localnet.ts USED TO pass to buildDeployPlan, pre-R31-F8. */
const deployerOpts = (salt: bigint) => ({
    admin: ADMIN,
    signerPublicKey: SIGNER,
    code: loadCode,
    vanitySalt: salt,
    collectionUri: 'https://api.emojiverse.xyz/collection.json',
    commonUri: 'https://api.emojiverse.xyz/item/',
    withLegacyResolver: false,
});

describe('R30/D1 — miner vs deployer plan inputs', () => {
    it('D1-a: ROYALTY_DEST is REQUIRED by the miner and IGNORED by the deployer', () => {
        const src = readFileSync('scripts/deploy-localnet.ts', 'utf8');
        const mineSrc = readFileSync('scripts/mine-vanity-address.ts', 'utf8');

        // The miner refuses to run without it...
        expect(mineSrc).toMatch(/ROYALTY_DEST/);
        expect(mineSrc).toMatch(/ROYALTY_DEST is unset/);
        // ...and the deployer never reads it. STILL TRUE after R31-F8, but for the
        // opposite reason: it does not read ANY of the mining inputs from the
        // environment now — it reads the frozen file, and refuses the env var.
        const deployerReadsIt = /process\.env\.ROYALTY_DEST/.test(src);
        console.log('\n  mine-vanity-address.ts reads ROYALTY_DEST :', /process\.env\.ROYALTY_DEST/.test(mineSrc));
        console.log('  deploy-localnet.ts     reads ROYALTY_DEST :', deployerReadsIt);
        expect(deployerReadsIt).toBe(false);
        // R31-F8: and it is on the refusal list, so passing it is now a hard error
        // rather than a silently ignored value.
        expect(MINER_CONFIG_ENV).toContain('ROYALTY_DEST');
        console.log('  deploy-localnet.ts REFUSES it (MINER_CONFIG_ENV) :',
            (MINER_CONFIG_ENV as readonly string[]).includes('ROYALTY_DEST'));

        // What that cost, measured — the arithmetic that made this a launch blocker.
        const probe = vanityProbe(minerOpts(TREASURY));
        const SALT = 12345n;
        const mined = probe.addressForSalt(SALT);
        const deployed = buildDeployPlan(deployerOpts(SALT)).collection;
        console.log('\n  salt                       ', SALT.toString());
        console.log('  miner  (ROYALTY_DEST set)  ', eq(mined));
        console.log('  deploy (royalty -> admin)  ', eq(deployed));
        console.log('  identical                  ', mined.equals(deployed));
        expect(mined.equals(deployed)).toBe(false);
    });

    it('D1-b: ROYALTY_NUM / ROYALTY_DEN are the same story', () => {
        const src = readFileSync('scripts/deploy-localnet.ts', 'utf8');
        expect(/process\.env\.ROYALTY_NUM/.test(src)).toBe(false);
        expect(/process\.env\.ROYALTY_DEN/.test(src)).toBe(false);
        const a = vanityProbe({ ...minerOpts(ADMIN), royaltyNumerator: 7 }).addressForSalt(1n);
        const b = buildDeployPlan(deployerOpts(1n)).collection;   // numerator 5
        console.log('\n  royalty 7/100 mined  ', eq(a));
        console.log('  royalty 5/100 deploy ', eq(b));
        expect(a.equals(b)).toBe(false);
    });

    it('D1-c: the REGISTRAR-side inputs move the collection address too', () => {
        // minter == registrar address == hash(registrar code + registrar genesis),
        // and the registrar genesis carries feeDestination, prices, adminTimelock,
        // commit timing, referralBps and permanentPrice.
        const base = buildDeployPlan(deployerOpts(1n));
        const rows: [string, Address][] = [
            ['baseline                     ', base.collection],
            ['feeDestination = treasury    ', buildDeployPlan({ ...deployerOpts(1n), feeDestination: TREASURY }).collection],
            ['adminTimelock  = 86400       ', buildDeployPlan({ ...deployerOpts(1n), adminTimelock: 86400 }).collection],
            ['referralBps    = 300         ', buildDeployPlan({ ...deployerOpts(1n), referralBps: 300 }).collection],
            ['commitMaxAge   = 3600        ', buildDeployPlan({ ...deployerOpts(1n), commitMaxAge: 3600 }).collection],
            ['permanentPrice = 900 TON     ', buildDeployPlan({ ...deployerOpts(1n), permanentPrice: 900_000_000_000n }).collection],
        ];
        console.log();
        for (const [k, v] of rows) console.log(`  ${k} ${eq(v)}`);
        const distinct = new Set(rows.map(([, v]) => eq(v)));
        console.log('\n  distinct addresses:', distinct.size, 'of', rows.length);
        expect(distinct.size).toBe(rows.length);

        // THE FINDING WAS: neither script had an env var for any of them, so they
        // were frozen at the deployPlan.ts defaults for anybody using these
        // scripts — including a mainnet launch that wanted protocol revenue going
        // anywhere but the deployer's own hot wallet.
        //
        // R31-F8 INVERTED THIS. The MINER reads all six (and the five prices, and
        // the commit windows) and records the RESOLVED value; the DEPLOYER reads
        // none of them and refuses every one.
        const dep = readFileSync('scripts/deploy-localnet.ts', 'utf8');
        const min = readFileSync('scripts/mine-vanity-address.ts', 'utf8');
        const NAMES = ['FEE_DESTINATION', 'ADMIN_TIMELOCK', 'REFERRAL_BPS', 'COMMIT_MIN_DELAY',
                       'COMMIT_MAX_AGE', 'PERMANENT_PRICE',
                       'PRICE_P2', 'PRICE_P3', 'PRICE_P4', 'PRICE_P5', 'PRICE_P67'];
        console.log('\n  env var            miner reads   deployer reads   deployer refuses');
        for (const v of NAMES) {
            const minerReads = new RegExp(`process\\.env\\[?'?${v}'?\\]?`).test(min)
                || new RegExp(`envInt\\('${v}'|envNano\\('${v}'|envAddr\\('${v}'`).test(min);
            const depReads = new RegExp(`process\\.env\\.${v}\\b`).test(dep);
            const refused = (MINER_CONFIG_ENV as readonly string[]).includes(v);
            console.log(`  ${v.padEnd(18)} ${String(minerReads).padEnd(13)} `
                      + `${String(depReads).padEnd(16)} ${refused}`);
            expect(minerReads, `the miner must be able to set ${v}`).toBe(true);
            expect(depReads, `the deployer must not read ${v} from the environment`).toBe(false);
            expect(refused, `${v} must be on the deployer's refusal list`).toBe(true);
        }
        console.log('\n  -> every registrar-side input is settable at MINING time, recorded in the');
        console.log('     frozen config, and refused at DEPLOY time. There is one path.');
    });

    it('D1-d: the miner\'s ADMIN was free-form; it is now DERIVED from the mnemonic', () => {
        const dep = readFileSync('scripts/deploy-localnet.ts', 'utf8');
        const min = readFileSync('scripts/mine-vanity-address.ts', 'utf8');

        // THE FINDING WAS: `admin: wallet.address` in the deployer against
        // `admin: Address.parse(reqEnv('ADMIN'))` in the miner, so ADMIN=<multisig>
        // — which is what a runbook that hands over to a multisig at step 7 makes
        // an operator want to type — mined a salt for a collection the deploy could
        // never build. Nothing said so.
        //
        // R31-F8: both derive it from MNEMONIC through `walletAddressFor`, the
        // deployer asserts `config.admin === wallet.address` before sending, and
        // the miner refuses an ADMIN that disagrees with its own mnemonic.
        expect(/admin:\s*wallet\.address/.test(dep),
            'the deployer must take admin from the frozen config, not build it itself').toBe(false);
        expect(dep).toMatch(/was mined for a different admin/);
        expect(dep).toMatch(/walletAddressFor\(kp\.publicKey, WALLET_VERSION\)/);
        expect(min).toMatch(/walletAddressFor\(kp\.publicKey, version\)/);
        expect(min).toMatch(/is not the wallet/);
        console.log('\n  deployer builds its own admin      :', /admin:\s*wallet\.address/.test(dep));
        console.log('  deployer asserts config.admin      :', /was mined for a different admin/.test(dep));
        console.log('  both derive it via walletAddressFor:',
            /walletAddressFor/.test(dep) && /walletAddressFor/.test(min));

        // and the measurement that made it matter, unchanged
        const a = vanityProbe(minerOpts(ADMIN)).addressForSalt(1n);
        const b = vanityProbe({ ...minerOpts(ADMIN), admin: TREASURY }).addressForSalt(1n);
        console.log('\n  ADMIN=deployer  ', eq(a));
        console.log('  ADMIN=multisig  ', eq(b));
        console.log('  -> ADMIN must be the DEPLOYER WALLET at mining time, not the multisig');
        console.log('     the runbook hands over to at step 7. Now it cannot be anything else.');
        expect(a.equals(b)).toBe(false);
    });

    it('D1-e: R31-F8 — the deployer has no plan of its own to disagree with', () => {
        const dep = readFileSync('scripts/deploy-localnet.ts', 'utf8');
        // The one-line summary of the fix. `buildDeployPlan` is not called in the
        // deploy script at all; the only source of a plan is the frozen file.
        console.log(`\n  deploy-localnet.ts calls buildDeployPlan : ${/buildDeployPlan\s*\(/.test(dep)}`);
        console.log(`  deploy-localnet.ts calls the gate        : `
                  + `${/assertDeployConfigMatches/.test(dep)}`);
        expect(/buildDeployPlan\s*\(/.test(dep)).toBe(false);
        expect(dep).toMatch(/assertDeployConfigMatches/);
        // ...and DEFAULT_COLLECTION_URI / DEFAULT_COMMON_URI are no longer reachable
        // from it either: a default cannot be taken by a script that reads a file.
        expect(dep).not.toMatch(/DEFAULT_COLLECTION_URI|DEFAULT_COMMON_URI/);
        console.log(`  deployPlan.ts defaults reachable from it : `
                  + `${/DEFAULT_COLLECTION_URI|DEFAULT_COMMON_URI/.test(dep)}`);
        // the two constants still exist and are still what the MINER falls back to,
        // which is why assertProductionConfig() refuses them.
        expect(DEFAULT_COLLECTION_URI).toMatch(/emojiverse\.example/);
        expect(DEFAULT_COMMON_URI).toMatch(/emojiverse\.example/);
    });
});
