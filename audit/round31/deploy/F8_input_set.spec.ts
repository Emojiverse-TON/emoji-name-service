/**
 * R31/F8-A — THE ADDRESS-AFFECTING INPUT SET, DERIVED FROM THE CODE AND MEASURED.
 *
 * R30/D1 found that `scripts/mine-vanity-address.ts` and `scripts/deploy-localnet.ts`
 * read different configuration, so following the miner's own printed instruction
 * produced a different collection address than the one that was mined. Since the
 * collection address is hashed into every NFT item address
 * (`itemAddress(itemCode, nameHash, collection)`) and the salt cannot be changed
 * after the first mint, that is unrecoverable.
 *
 * Fixing it needs an ENUMERATION: which inputs move an address, and is the frozen
 * config file complete with respect to that set? A list written by hand rots. So:
 *
 *   1. the field names are PARSED out of `DeployPlanOptions` in scripts/deployPlan.ts,
 *      and the mutation table below must cover exactly those names — add a field to
 *      the interface without adding a row here and this file goes red;
 *   2. every row is MEASURED: mutate that one input, rebuild, compare addresses;
 *   3. the partition (moves / does not move) is asserted, in both directions, so
 *      "nothing outside the list moves it" is a measurement and not a claim;
 *   4. every address-moving input is then shown to be carried in `DeployedConfig`
 *      — the object that gets frozen into deploy-config.json — or, for the code
 *      cells, in the four recorded code hashes.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { Address, Cell, beginCell } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    buildDeployPlan, DeployPlanOptions, DeployPlan, Artifact, ARTIFACTS,
} from '../../../scripts/deployPlan';
import { canonicalJson, deployConfigFileFromPlan } from '../../../scripts/deployConfig';
import { DEFAULT_PRICES, DEFAULT_PERMANENT_PRICE } from '../../../wrappers/EmojiRegistrarV4';

const SRC = readFileSync('scripts/deployPlan.ts', 'utf8');
const realCode = (n: Artifact | string): Cell =>
    Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));

const ADMIN = Address.parse('EQAX21A4fIw7hX1jmRjvJT0DX7H_FUItj2duCBWtK4ayEiC_');
const TREASURY = Address.parse('EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N');
const OTHER = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
const SIGNER = keyPairFromSeed(Buffer.from('ab'.repeat(32), 'hex')).publicKey;
const SIGNER2 = keyPairFromSeed(Buffer.from('cd'.repeat(32), 'hex')).publicKey;
const COLL_URI = 'https://api.emojiverse.xyz/collection.json';
const COMMON_URI = 'https://api.emojiverse.xyz/item/';

const eq = (a: Address | null) => a ? a.toString({ bounceable: true, urlSafe: true }) : 'null';

/**
 * `withLegacyResolver: true` in the baseline ON PURPOSE: the resolver address only
 * exists when it is on, and `emoji_resolver_v2`'s code hash can only be measured
 * against something. Everything else is a real production-shaped value, so no row
 * accidentally mutates a field from its default TO its default.
 */
const BASE = (): DeployPlanOptions => ({
    admin: ADMIN,
    signerPublicKey: SIGNER,
    code: realCode,
    vanitySalt: 7n,
    collectionUri: COLL_URI,
    commonUri: COMMON_URI,
    royaltyNumerator: 5,
    royaltyDenominator: 100,
    royaltyDestination: TREASURY,
    feeDestination: TREASURY,
    referralBps: 500,
    prices: { ...DEFAULT_PRICES },
    commitMinDelay: 60,
    commitMaxAge: 86400,
    adminTimelock: 172800,
    permanentPrice: DEFAULT_PERMANENT_PRICE,
    withLegacyResolver: true,
    registrarValue: 20_000_000_000n,
    collectionValue: 5_000_000_000n,
    resolverValue: 5_000_000_000n,
});

/** A real, differently-compiled Tolk artifact — not a synthetic cell. */
const swapCode = (which: Artifact) => (o: DeployPlanOptions): DeployPlanOptions => ({
    ...o,
    code: (n: Artifact) => n === which ? realCode('mock_registrar') : realCode(n),
});

interface Row {
    /** The `DeployPlanOptions` field this row mutates. */
    field: string;
    /** Sub-name when one field carries several independent values. */
    part?: string;
    mutate: (o: DeployPlanOptions) => DeployPlanOptions;
}

const ROWS: Row[] = [
    { field: 'admin', mutate: o => ({ ...o, admin: OTHER }) },
    { field: 'signerPublicKey', mutate: o => ({ ...o, signerPublicKey: SIGNER2 }) },
    { field: 'code', part: 'emoji_registrar_v4', mutate: swapCode('emoji_registrar_v4') },
    { field: 'code', part: 'emoji_nft_collection', mutate: swapCode('emoji_nft_collection') },
    { field: 'code', part: 'emoji_nft_item', mutate: swapCode('emoji_nft_item') },
    { field: 'code', part: 'emoji_resolver_v2', mutate: swapCode('emoji_resolver_v2') },
    { field: 'vanitySalt', mutate: o => ({ ...o, vanitySalt: 8n }) },
    { field: 'collectionUri', mutate: o => ({ ...o, collectionUri: COLL_URI + '?v=2'.replace('?', 'x') }) },
    { field: 'commonUri', mutate: o => ({ ...o, commonUri: 'https://cdn.emojiverse.xyz/item/' }) },
    { field: 'royaltyNumerator', mutate: o => ({ ...o, royaltyNumerator: 7 }) },
    { field: 'royaltyDenominator', mutate: o => ({ ...o, royaltyDenominator: 200 }) },
    { field: 'royaltyDestination', mutate: o => ({ ...o, royaltyDestination: OTHER }) },
    { field: 'feeDestination', mutate: o => ({ ...o, feeDestination: OTHER }) },
    { field: 'referralBps', mutate: o => ({ ...o, referralBps: 300 }) },
    { field: 'prices', part: 'p2', mutate: o => ({ ...o, prices: { ...o.prices!, p2: 21_000_000_000n } }) },
    { field: 'prices', part: 'p3', mutate: o => ({ ...o, prices: { ...o.prices!, p3: 16_000_000_000n } }) },
    { field: 'prices', part: 'p4', mutate: o => ({ ...o, prices: { ...o.prices!, p4: 6_000_000_000n } }) },
    { field: 'prices', part: 'p5', mutate: o => ({ ...o, prices: { ...o.prices!, p5: 4_000_000_000n } }) },
    { field: 'prices', part: 'p67', mutate: o => ({ ...o, prices: { ...o.prices!, p67: 2_000_000_000n } }) },
    { field: 'commitMinDelay', mutate: o => ({ ...o, commitMinDelay: 90 }) },
    { field: 'commitMaxAge', mutate: o => ({ ...o, commitMaxAge: 3600 }) },
    { field: 'adminTimelock', mutate: o => ({ ...o, adminTimelock: 86400 }) },
    { field: 'permanentPrice', mutate: o => ({ ...o, permanentPrice: 900_000_000_000n }) },
    { field: 'withLegacyResolver', mutate: o => ({ ...o, withLegacyResolver: false }) },
    { field: 'registrarValue', mutate: o => ({ ...o, registrarValue: 21_000_000_000n }) },
    { field: 'collectionValue', mutate: o => ({ ...o, collectionValue: 6_000_000_000n }) },
    { field: 'resolverValue', mutate: o => ({ ...o, resolverValue: 6_000_000_000n }) },
];

/**
 * THE ANSWER, stated before it is measured so the test is a check and not a
 * recording. `emoji_resolver_v2`'s code and the three message values are the only
 * `DeployPlanOptions` fields that cannot move the collection.
 */
const MOVES_COLLECTION = new Set([
    'admin', 'signerPublicKey', 'code:emoji_registrar_v4', 'code:emoji_nft_collection',
    'code:emoji_nft_item', 'vanitySalt', 'collectionUri', 'commonUri', 'royaltyNumerator',
    'royaltyDenominator', 'royaltyDestination', 'feeDestination', 'referralBps',
    'prices:p2', 'prices:p3', 'prices:p4', 'prices:p5', 'prices:p67',
    'commitMinDelay', 'commitMaxAge', 'adminTimelock', 'permanentPrice',
]);

const key = (r: Row) => r.part ? `${r.field}:${r.part}` : r.field;

describe('R31/F8-A — the input set, derived from scripts/deployPlan.ts', () => {

    it('F8-A1: the mutation table covers exactly the fields of DeployPlanOptions', () => {
        // Parsed, not transcribed. `buildDeployPlan(o: DeployPlanOptions)` takes one
        // argument, so this interface IS the input surface; a field added to it
        // without a row below is an input nobody measured.
        const block = SRC.slice(SRC.indexOf('export interface DeployPlanOptions {'));
        const body = block.slice(0, block.indexOf('\n}\n'));
        const declared = [...body.matchAll(/^ {4}(\w+)\??:/gm)].map(m => m[1]);
        const covered = [...new Set(ROWS.map(r => r.field))];
        console.log(`\n  DeployPlanOptions declares ${declared.length} fields:`);
        console.log('    ' + declared.join(', '));
        console.log(`  the mutation table covers ${covered.length}:`);
        console.log('    ' + covered.join(', '));
        expect(declared.length).toBeGreaterThan(15);
        expect([...declared].sort()).toEqual([...covered].sort());
    });

    it('F8-A2: MEASURED — which inputs move the collection address', () => {
        const base = buildDeployPlan(BASE());
        console.log(`\n  baseline collection ${eq(base.collection)}`);
        console.log(`  baseline registrar  ${eq(base.registrar)}`);
        console.log(`  baseline resolver   ${eq(base.resolver)}\n`);
        console.log('  input                            coll  reg  reslv   mutated collection');
        console.log('  ' + '-'.repeat(96));

        const moved: string[] = [], still: string[] = [];
        const seen = new Set<string>();
        for (const r of ROWS) {
            const p = buildDeployPlan(r.mutate(BASE()));
            const c = !p.collection.equals(base.collection);
            const g = !p.registrar.equals(base.registrar);
            const s = eq(p.resolver) !== eq(base.resolver);
            const k = key(r);
            (c ? moved : still).push(k);
            // Two mutations must never land on the same address by accident — that
            // would make a "moves" row true for the wrong reason.
            if (c) {
                expect(seen.has(eq(p.collection)), `${k} collided with an earlier mutation`).toBe(false);
                seen.add(eq(p.collection));
            }
            console.log(`  ${k.padEnd(32)} ${(c ? 'YES' : ' - ').padEnd(5)} `
                      + `${(g ? 'YES' : ' - ').padEnd(4)} ${(s ? 'YES' : ' - ').padEnd(6)} ${eq(p.collection)}`);
        }
        console.log('  ' + '-'.repeat(96));
        console.log(`\n  MOVE the collection address (${moved.length}):\n    ${moved.join('\n    ')}`);
        console.log(`\n  do NOT (${still.length}):\n    ${still.join('\n    ')}`);

        expect(new Set(moved)).toEqual(MOVES_COLLECTION);
        expect(still.sort()).toEqual([
            'code:emoji_resolver_v2', 'collectionValue', 'registrarValue',
            'resolverValue', 'withLegacyResolver',
        ]);
    });

    it('F8-A3: the four inputs that move NO address at all, and the two that move only one', () => {
        const base = buildDeployPlan(BASE());
        const rows = ROWS.filter(r => !MOVES_COLLECTION.has(key(r)));
        console.log('');
        for (const r of rows) {
            const p = buildDeployPlan(r.mutate(BASE()));
            const same = p.collection.equals(base.collection) && p.registrar.equals(base.registrar);
            console.log(`  ${key(r).padEnd(24)} collection+registrar unchanged: ${same}  `
                      + `resolver ${eq(base.resolver)} -> ${eq(p.resolver)}`);
            expect(same, key(r)).toBe(true);
        }
        // `emoji_resolver_v2`'s code and `withLegacyResolver` DO move the resolver
        // address; the three message values move nothing.
        expect(eq(buildDeployPlan(swapCode('emoji_resolver_v2')(BASE())).resolver))
            .not.toBe(eq(base.resolver));
        expect(buildDeployPlan({ ...BASE(), withLegacyResolver: false }).resolver).toBeNull();
        for (const f of ['registrarValue', 'collectionValue', 'resolverValue'] as const) {
            const p = buildDeployPlan(ROWS.find(r => r.field === f)!.mutate(BASE()));
            expect(eq(p.resolver), f).toBe(eq(base.resolver));
        }
    });

    it('F8-A4: nothing OUTSIDE the argument can move an address', () => {
        // `buildDeployPlan` is a pure function of its one argument. If it read the
        // environment or a clock, the enumeration above would be incomplete no
        // matter how carefully the interface was parsed — the miner and the deploy
        // run in two different shells, hours apart.
        const body = SRC.slice(SRC.indexOf('export function buildDeployPlan'),
                               SRC.indexOf('export function vanityProbe'));
        for (const bad of ['process.env', 'Date.now', 'Math.random', 'readFileSync', 'new Date']) {
            console.log(`  buildDeployPlan mentions ${bad.padEnd(14)}: ${body.includes(bad)}`);
            expect(body.includes(bad), bad).toBe(false);
        }
        // ...and determinism, measured: same inputs, two independent objects.
        const a = buildDeployPlan(BASE()), b = buildDeployPlan(BASE());
        expect(eq(a.collection)).toBe(eq(b.collection));
        expect(canonicalJson(a.config)).toBe(canonicalJson(b.config));
        console.log(`\n  two independent builds of the same inputs agree: ${eq(a.collection)}`);
    });

    it('F8-A5: every address-moving input is carried by the FROZEN file', () => {
        // The point of the enumeration. `DeployedConfig` (plan.config) is what
        // deploy-config.json freezes; the four code cells are frozen as hashes.
        // If a mutation moves the collection but changes NEITHER the config JSON
        // NOR a code hash, then the file cannot notice it and the whole scheme has
        // a hole. Measured for all 22.
        const base = buildDeployPlan(BASE());
        const baseFile = deployConfigFileFromPlan(base);
        const baseJson = canonicalJson(base.config);
        console.log('\n  input                            noticed by config JSON / code hashes');
        console.log('  ' + '-'.repeat(72));
        for (const r of ROWS) {
            const k = key(r);
            if (!MOVES_COLLECTION.has(k)) continue;
            const p = buildDeployPlan(r.mutate(BASE()));
            const f = deployConfigFileFromPlan(p);
            const cfgDiff = canonicalJson(p.config) !== baseJson;
            const codeDiff = ARTIFACTS.some(a => f.codeHashes[a] !== baseFile.codeHashes[a]);
            console.log(`  ${k.padEnd(32)} config=${String(cfgDiff).padEnd(5)} codeHash=${codeDiff}`);
            expect(cfgDiff || codeDiff, `${k} moves the collection and the file cannot see it`).toBe(true);
            // and the two halves are disjoint in the way you would expect
            expect(k.startsWith('code:') ? codeDiff : cfgDiff, k).toBe(true);
        }
        console.log('  ' + '-'.repeat(72));
        console.log('  -> every one of the 22 address-moving inputs changes either the frozen');
        console.log('     config block or one of the four recorded code hashes.');
    });

    it('F8-A6: the collection address is hashed into every item address', () => {
        // Why the salt cannot be re-mined after the first mint, measured rather
        // than asserted in prose.
        const a = buildDeployPlan(BASE());
        const b = buildDeployPlan({ ...BASE(), vanitySalt: 8n });
        const NAMES = ['\u{1F680}\u{1F319}', '\u{1F9EA}\u{1F9EA}'];
        console.log('');
        for (const n of NAMES) {
            const h = BigInt('0x' + require('crypto').createHash('sha256')
                .update(Buffer.from(n, 'utf8')).digest('hex'));
            const ia = a.itemFor(h), ib = b.itemFor(h);
            console.log(`  ${n}  salt 7 -> ${eq(ia)}\n      salt 8 -> ${eq(ib)}`);
            expect(ia.equals(ib)).toBe(false);
        }
        console.log('\n  One byte of the collection genesis moves EVERY item in the namespace.');
    });
});
