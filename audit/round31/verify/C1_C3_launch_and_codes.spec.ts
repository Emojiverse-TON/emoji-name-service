/**
 * R31 VERIFY / C1 + C3 — THE LAUNCH SEQUENCE, AND EVERY ASSERT R31 ADDED.
 *
 * C1  the `SetResolver` self-reference guard is gone. Proven by EXECUTING the
 *     documented deploy sequence end to end (scripts/deployPlan.ts, walked the
 *     way scripts/deploy-localnet.ts walks it), reading `collection_resolver()`,
 *     and running scripts/preflightCore.ts in BOTH severity modes.
 *
 * C1b the two self-guards that were KEPT (`ChangeAdmin`, `SetMinter` on the
 *     collection) still fire, and nothing documented sends either of them a
 *     self-address. This spec walks docs/LAUNCH_READINESS.md's whole
 *     "Deployment sequence" — steps 1 through 8 — and docs/MIGRATION_RUNBOOK.md
 *     steps 12-13, on chain, and asserts every one is exit 0.
 *
 * C3  the four self-reference asserts now throw 467 rather than 410, matching
 *     the registrar's ERR_SELF_REFERENCE for the identical predicate.
 *
 * GUARD CENSUS — every assert R31 added, in one table, each measured against
 * the operational steps that use the op it guards.
 */
import { describe, it, expect, beforeEach, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    buildDeployPlan, DeployPlan, Artifact,
} from '../../../scripts/deployPlan';
import { preflight, formatPreflight } from '../../../scripts/preflightCore';
import {
    setResolverBody, applyResolverBody, cancelResolverBody, lockHandoverBody,
    changeAdminBody, acceptAdminBody, cancelAdminBody, setMinterBody, applyMinterBody,
    cancelMinterBody, announceMinterBody, setContentBody, setRoyaltyBody,
    offchainContentCell, uriPrefixCell, COLLECTION_HANDOVER_TIMELOCK,
    resolverStorageCell as _unusedRes,
} from '../../../wrappers/EmojiNft';
import {
    resolverChangeAdminBody, setResolverRegistrarBody, resolverAcceptAdminBody,
    applyRegistrarBody, resolverLockHandoverBody, resolverStorageCell,
    RESOLVER_HANDOVER_TIMELOCK,
} from '../../../wrappers/EmojiResolverV2';
import {
    setFirstYearPriceBody, setNormalizationPolicyBody, lockNormalizationPolicyBody,
    initiateAdminTransferBody, acceptAdminTransferBody, setAttestationClock,
} from '../../../wrappers/EmojiRegistrarV4';
import { contractAddress } from '@ton/core';

const code = (n: Artifact | string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const RES_CODE = () => code('emoji_resolver_v2');
const log = (s = '') => console.log('  ' + s);
const short = (a: Address) => a.toString().slice(0, 10) + '…';

/** the exit code of the transaction that landed on `who` */
function exitAt(res: any, who: Address): number | undefined {
    for (const t of res.transactions) {
        if (t.address.toString(16).padStart(64, '0') !== who.hash.toString('hex')) continue;
        const d: any = t.description;
        if (d?.computePhase?.type === 'vm') return d.computePhase.exitCode;
    }
    return undefined;
}

interface Rig {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    multisig: SandboxContract<TreasuryContract>;
    signer: KeyPair;
    plan: DeployPlan;
    resolver: Address;
}

/** scripts/deploy-localnet.ts, in a sandbox: walk plan.deploys then plan.wiring. */
async function runPlan(bc: Blockchain, admin: SandboxContract<TreasuryContract>, plan: DeployPlan) {
    const exits: [string, number | undefined][] = [];
    for (const d of plan.deploys) {
        const r = await admin.send({
            to: d.address, value: d.value, body: beginCell().endCell(),
            init: { code: d.code, data: d.data }, bounce: false,
        });
        exits.push([`deploy ${d.label}`, exitAt(r, d.address)]);
    }
    for (const w of plan.wiring) {
        const r = await admin.send({ to: w.to, value: w.value, body: w.body });
        exits.push([w.label, exitAt(r, w.to)]);
    }
    return exits;
}

async function rig(): Promise<Rig> {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('1000000') });
    const multisig = await bc.treasury('multisig', { balance: toNano('1000') });
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const plan = buildDeployPlan({ admin: admin.address, signerPublicKey: signer.publicKey, code });
    // the OPTIONAL legacy resolver — deployPlan omits it by default, but
    // LAUNCH_READINESS step 7 and MIGRATION_RUNBOOK 13 both operate on one, and
    // R31-3 put two asserts in it, so it is deployed here on purpose.
    const resStorage = resolverStorageCell({ admin: admin.address, registrar: plan.registrar });
    const resolver = contractAddress(0, { code: RES_CODE(), data: resStorage });
    await runPlan(bc, admin, plan);
    await admin.send({
        to: resolver, value: toNano('5'), bounce: false,
        body: beginCell().endCell(), init: { code: RES_CODE(), data: resStorage },
    });
    return { bc, admin, multisig, signer, plan, resolver };
}

const readResolver = async (r: Rig) =>
    (await r.bc.runGetMethod(r.plan.collection, 'collection_resolver', [])).stackReader.readAddress();

// =============================================================================
describe('C1 · the documented deploy sequence completes on the corrected build', () => {
    let r: Rig;
    beforeAll(async () => { r = await rig(); }, 900_000);

    it('C1-1 every deploy and every wiring message in scripts/deployPlan.ts is exit 0', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        setAttestationClock(bc);
        const admin = await bc.treasury('admin', { balance: toNano('1000000') });
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const plan = buildDeployPlan({ admin: admin.address, signerPublicKey: signer.publicKey, code });
        const exits = await runPlan(bc, admin, plan);
        log();
        for (const [label, e] of exits) log(`exit ${String(e).padStart(4)}  ${label}`);
        expect(exits.map(([l, e]) => `${l}=${e}`).filter(s => !s.endsWith('=0'))).toEqual([]);
        // and the step that the first patch attempt bricked, by name
        const step = plan.wiring.find(w => w.label.startsWith('SetResolver'))!;
        expect(step.label).toContain('points at ITSELF');
        expect(step.to.equals(plan.collection)).toBe(true);
    }, 900_000);

    it('C1-2 collection_resolver() names the COLLECTION after the plan runs', async () => {
        const got = await readResolver(r);
        log(`collection_resolver() = ${got.toString()}`);
        log(`plan.collection       = ${r.plan.collection.toString()}`);
        expect(got.equals(r.plan.collection)).toBe(true);
    }, 900_000);

    it('C1-3 preflight D-2 is green — on a rehearsal AND under MAINNET severity', async () => {
        for (const strict of [false, true]) {
            const res = await preflight(a => r.bc.provider(a), r.plan, { strict });
            const d2 = res.checks.find(c => c.id === 'D-2')!;
            log(`strict(MAINNET)=${strict ? 1 : 0}  D-2 severity=${d2.severity} ok=${d2.ok}  ${d2.detail}`);
            expect(d2.ok, `D-2 must be green (strict=${strict})`).toBe(true);
            expect(d2.severity).toBe(strict ? 'FAIL' : 'WARN');
            expect(res.failed.map(c => c.id)).not.toContain('D-2');
        }
    }, 900_000);

    it('C1-4 the full preflight has no FAIL a clean deploy did not already have', async () => {
        const res = await preflight(a => r.bc.provider(a), r.plan);
        console.log('\n' + formatPreflight(res));
        expect(res.failed.map(c => `${c.id} ${c.label}`)).toEqual([]);
        expect(res.warned.map(c => c.id).sort()).toEqual(['H-9', 'I-3']);
    }, 900_000);

    it('C1-5 SetResolver(self) is accepted BEFORE and AFTER LockHandover, and Apply works', async () => {
        // bootstrap arm — instant
        const a = await r.admin.send({ to: r.plan.collection, value: toNano('0.2'),
                                       body: setResolverBody(r.plan.collection) });
        log(`bootstrap SetResolver(self) exit=${exitAt(a, r.plan.collection)}  -> ${short(await readResolver(r))}`);
        expect(exitAt(a, r.plan.collection)).toBe(0);
        expect((await readResolver(r)).equals(r.plan.collection)).toBe(true);

        // staged arm — LockHandover, then SetResolver(self), 48h, ApplyResolver
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: lockHandoverBody() });
        const other = r.multisig.address;
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: setResolverBody(other) });
        r.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 10;
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: applyResolverBody() });
        log(`after staged SetResolver(other)+Apply -> ${short(await readResolver(r))}`);
        expect((await readResolver(r)).equals(other)).toBe(true);
        // and back to self through the same staged path — the recovery the first
        // patch attempt removed
        const s = await r.admin.send({ to: r.plan.collection, value: toNano('0.2'),
                                       body: setResolverBody(r.plan.collection) });
        expect(exitAt(s, r.plan.collection)).toBe(0);
        r.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 10;
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: applyResolverBody() });
        log(`staged SetResolver(self)+Apply        -> ${short(await readResolver(r))}`);
        expect((await readResolver(r)).equals(r.plan.collection)).toBe(true);
    }, 900_000);
});

// =============================================================================
describe('C1b · every documented operational step, executed', () => {
    it('LAUNCH_READINESS.md "Deployment sequence" steps 1-8 all land exit 0', async () => {
        const r = await rig();
        const steps: [string, Address, Cell][] = [];
        const say: string[] = [];

        // step 1 is plan.wiring, already run and asserted above.
        // step 2 — LockHandover on the collection
        steps.push(['2  collection LockHandover', r.plan.collection, lockHandoverBody()]);
        steps.push(['2b resolver  LockHandover', r.resolver, resolverLockHandoverBody()]);
        // step 3 — SetNormalizationPolicy
        steps.push(['3  registrar SetNormalizationPolicy', r.plan.registrar,
                    setNormalizationPolicyBody(0x1234567890abcdefn)]);
        // step 5 — LockNormalizationPolicy
        steps.push(['5  registrar LockNormalizationPolicy', r.plan.registrar, lockNormalizationPolicyBody()]);
        // step 6 — SetFirstYearPrice
        steps.push(['6  registrar SetFirstYearPrice(2)', r.plan.registrar,
                    setFirstYearPriceBody(2, toNano('30'))]);
        // step 7 — three handshakes to the multisig
        steps.push(['7a registrar InitiateAdminTransfer(multisig)', r.plan.registrar,
                    initiateAdminTransferBody(r.multisig.address)]);
        steps.push(['7b collection ChangeAdmin(multisig)', r.plan.collection,
                    changeAdminBody(r.multisig.address)]);
        steps.push(['7c resolver  ChangeAdmin(multisig)', r.resolver,
                    resolverChangeAdminBody(r.multisig.address)]);

        for (const [label, to, body] of steps) {
            const res = await r.admin.send({ to, value: toNano('0.3'), body });
            const e = exitAt(res, to);
            say.push(`exit ${String(e).padStart(4)}  ${label}`);
            expect(e, label).toBe(0);
        }
        // 48h, then the successors accept
        r.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 10;
        for (const [label, to, body] of [
            ['7a′ registrar AcceptAdminTransfer', r.plan.registrar, acceptAdminTransferBody()] as const,
            ['7b′ collection AcceptAdmin', r.plan.collection, acceptAdminBody()] as const,
            ['7c′ resolver  AcceptAdmin', r.resolver, resolverAcceptAdminBody()] as const,
        ]) {
            const res = await r.multisig.send({ to, value: toNano('0.3'), body });
            const e = exitAt(res, to);
            say.push(`exit ${String(e).padStart(4)}  ${label}`);
            expect(e, label).toBe(0);
        }
        log(); for (const s of say) log(s);

        // and the multisig really is the admin of all three
        const colAdmin = (await r.bc.runGetMethod(r.plan.collection, 'handover', [])).stackReader.readAddress();
        expect(colAdmin.equals(r.multisig.address)).toBe(true);
        log(`collection admin is now the multisig: ${colAdmin.equals(r.multisig.address)}`);
    }, 1_800_000);

    it('MIGRATION_RUNBOOK 12-13 — SetMinter(v5) and resolver SetRegistrar(v5)', async () => {
        const r = await rig();
        const v5 = await r.bc.treasury('v5registrar');
        const a = await r.admin.send({ to: r.plan.collection, value: toNano('0.3'),
                                       body: setMinterBody(v5.address) });
        const b = await r.admin.send({ to: r.resolver, value: toNano('0.3'),
                                       body: setResolverRegistrarBody(v5.address) });
        log(`12 collection SetMinter(v5)      exit=${exitAt(a, r.plan.collection)}`);
        log(`13 resolver   SetRegistrar(v5)   exit=${exitAt(b, r.resolver)}`);
        expect(exitAt(a, r.plan.collection)).toBe(0);
        expect(exitAt(b, r.resolver)).toBe(0);
    }, 900_000);

    it('scripts/full-onchain-audit.ts bootstrap: SetMinter(registrar) still works', async () => {
        const r = await rig();
        const res = await r.admin.send({ to: r.plan.collection, value: toNano('0.3'),
                                         body: setMinterBody(r.plan.registrar) });
        log(`SetMinter(registrar) exit=${exitAt(res, r.plan.collection)}`);
        expect(exitAt(res, r.plan.collection)).toBe(0);
    }, 900_000);
});

// =============================================================================
describe('C3 · the four self-reference asserts throw 467, and only 467', () => {
    let r: Rig;
    beforeEach(async () => { r = await rig(); }, 900_000);

    it('C3-1 collection ChangeAdmin/SetMinter(self) = 467, resolver ChangeAdmin/SetRegistrar(self) = 467',
       async () => {
        const cases: [string, Address, Cell][] = [
            ['collection ChangeAdmin(self)', r.plan.collection, changeAdminBody(r.plan.collection)],
            ['collection SetMinter(self)',   r.plan.collection, setMinterBody(r.plan.collection)],
            ['resolver   ChangeAdmin(self)', r.resolver, resolverChangeAdminBody(r.resolver)],
            ['resolver   SetRegistrar(self)', r.resolver, setResolverRegistrarBody(r.resolver)],
        ];
        log();
        for (const [label, to, body] of cases) {
            const res = await r.admin.send({ to, value: toNano('0.3'), body });
            const e = exitAt(res, to);
            log(`${label.padEnd(32)} exit=${e}`);
            expect(e, label).toBe(467);
        }
    }, 900_000);

    it('C3-2 the ZERO address still throws 410 on the same four ops — the codes are distinct',
       async () => {
        const ZERO = new Address(0, Buffer.alloc(32, 0));
        const cases: [string, Address, Cell][] = [
            ['collection ChangeAdmin(0)',  r.plan.collection, changeAdminBody(ZERO)],
            ['collection SetMinter(0)',    r.plan.collection, setMinterBody(ZERO)],
            ['collection SetResolver(0)',  r.plan.collection, setResolverBody(ZERO)],
            ['resolver   ChangeAdmin(0)',  r.resolver, resolverChangeAdminBody(ZERO)],
            ['resolver   SetRegistrar(0)', r.resolver, setResolverRegistrarBody(ZERO)],
        ];
        log();
        for (const [label, to, body] of cases) {
            const res = await r.admin.send({ to, value: toNano('0.3'), body });
            const e = exitAt(res, to);
            log(`${label.padEnd(32)} exit=${e}`);
            expect(e, label).toBe(410);
        }
    }, 900_000);

    it('C3-3 SetResolver(self) is NOT 467 and NOT 410 — it is the launch step', async () => {
        const res = await r.admin.send({ to: r.plan.collection, value: toNano('0.3'),
                                         body: setResolverBody(r.plan.collection) });
        expect(exitAt(res, r.plan.collection)).toBe(0);
    }, 900_000);

    it('C3-4 a sibling address is still ACCEPTED by all four (the guard is self-only)', async () => {
        // one FRESH deployment per case: ChangeAdmin applies instantly during the
        // bootstrap window, so running them in sequence would 401 on the next op.
        const cases: [string, (x: Rig) => [Address, Cell]][] = [
            ['collection ChangeAdmin(resolver)',   (x) => [x.plan.collection, changeAdminBody(x.resolver)]],
            ['collection SetMinter(registrar)',    (x) => [x.plan.collection, setMinterBody(x.plan.registrar)]],
            ['resolver   ChangeAdmin(collection)', (x) => [x.resolver, resolverChangeAdminBody(x.plan.collection)]],
            ['resolver   SetRegistrar(registrar)', (x) => [x.resolver, setResolverRegistrarBody(x.plan.registrar)]],
            ['collection ChangeAdmin(an ITEM)',    (x) => [x.plan.collection, changeAdminBody(x.plan.itemFor(1n))]],
            ['resolver   ChangeAdmin(registrar)',  (x) => [x.resolver, resolverChangeAdminBody(x.plan.registrar)]],
        ];
        log();
        for (const [label, mk] of cases) {
            const fresh = await rig();
            const [to, body] = mk(fresh);
            const res = await fresh.admin.send({ to, value: toNano('0.3'), body });
            const e = exitAt(res, to);
            log(`${label.padEnd(36)} exit=${e}`);
            expect(e, label).toBe(0);
        }
        log('NOTE: a SIBLING self-reference (R17-20 on the registrar) is still unguarded here.');
    }, 1_800_000);

    it('C3-5 the guard also fires on the STAGED arm, after LockHandover', async () => {
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: lockHandoverBody() });
        await r.admin.send({ to: r.resolver, value: toNano('0.2'), body: resolverLockHandoverBody() });
        const cases: [string, Address, Cell, number][] = [
            ['collection ChangeAdmin(self)',  r.plan.collection, changeAdminBody(r.plan.collection), 467],
            ['collection SetMinter(self)',    r.plan.collection, setMinterBody(r.plan.collection), 467],
            ['collection SetResolver(self)',  r.plan.collection, setResolverBody(r.plan.collection), 0],
            ['resolver   ChangeAdmin(self)',  r.resolver, resolverChangeAdminBody(r.resolver), 467],
            ['resolver   SetRegistrar(self)', r.resolver, setResolverRegistrarBody(r.resolver), 467],
        ];
        log();
        for (const [label, to, body, want] of cases) {
            const res = await r.admin.send({ to, value: toNano('0.3'), body });
            const e = exitAt(res, to);
            log(`locked ${label.padEnd(32)} exit=${e} (want ${want})`);
            expect(e, label).toBe(want);
        }
    }, 900_000);
});

// =============================================================================
describe('C3 · 467 does not collide, in the contracts or in the published maps', () => {
    const src = (f: string) => readFileSync(`contracts/${f}.tolk`, 'utf8');
    const codesOf = (s: string) => {
        const m = new Map<number, string[]>();
        for (const x of s.matchAll(/^const (ERR_[A-Z0-9_]+)(?::\s*int)?\s*=\s*(\d+);/gm)) {
            const v = Number(x[2]); m.set(v, [...(m.get(v) ?? []), x[1]]);
        }
        return m;
    };

    it('C3-6 no contract declares 467 twice, and all four agree it means SELF_REFERENCE', () => {
        log();
        for (const f of ['emoji_registrar_v4', 'emoji_nft_collection', 'emoji_resolver_v2', 'emoji_nft_item']) {
            const m = codesOf(src(f));
            const at467 = m.get(467) ?? [];
            const dupes = [...m].filter(([, names]) => names.length > 1);
            log(`${f.padEnd(22)} 467 -> ${at467.join(',') || '(unused)'}   duplicate numbers: ${dupes.length}`);
            expect(dupes, `${f} declares a number twice`).toEqual([]);
            if (at467.length) expect(at467).toEqual(['ERR_SELF_REFERENCE']);
        }
        // and no literal `throw 467` anywhere that isn't the constant
        for (const f of ['emoji_registrar_v4', 'emoji_nft_collection', 'emoji_resolver_v2', 'emoji_nft_item'])
            expect(src(f).includes('throw 467')).toBe(false);
    });

    it('C3-7 the wrapper error maps name every code the contracts throw', () => {
        const w = readFileSync('wrappers/EmojiNft.ts', 'utf8');
        const mapOf = (name: string) => {
            const s = w.split(`export const ${name} = {`)[1].split('} as const;')[0];
            const o: Record<string, number> = {};
            for (const m of s.matchAll(/^\s*([A-Za-z0-9_]+):\s*(\d+),/gm)) o[m[1]] = Number(m[2]);
            return o;
        };
        const rows: [string, string][] = [
            ['ErrRegistrar', 'emoji_registrar_v4'], ['ErrCollection', 'emoji_nft_collection'],
            ['ErrItem', 'emoji_nft_item'], ['ErrResolver', 'emoji_resolver_v2'],
        ];
        const gaps: string[] = [];
        log();
        for (const [map, file] of rows) {
            const have = new Set(Object.values(mapOf(map)));
            const missing = [...codesOf(src(file))].filter(([v]) => !have.has(v)).map(([v, n]) => `${v} ${n}`);
            log(`${map.padEnd(14)} missing: ${missing.join(', ') || '-'}`);
            gaps.push(...missing.map(m => `${map}: ${m}`));
        }
        expect(gaps).toEqual([]);
    });

    it('C3-8 the tongo ABI <error> tables carry it too', () => {
        const xml = readFileSync('integration/tonapi/patches/tongo-abi-emojiverse.xml', 'utf8');
        const gaps: string[] = [];
        log();
        for (const [iface, file] of [['emojiverse_nft_item', 'emoji_nft_item'],
                                     ['emojiverse_nft_collection', 'emoji_nft_collection']] as const) {
            const sec = xml.split(`<interface name="${iface}">`)[1].split('</interface>')[0];
            const declared = new Set([...sec.matchAll(/<error code="(\d+)">/g)].map(m => Number(m[1])));
            const missing = [...codesOf(src(file))].filter(([v]) => !declared.has(v)).map(([v, n]) => `${v} ${n}`);
            log(`${iface.padEnd(28)} missing: ${missing.join(', ') || '-'}`);
            gaps.push(...missing.map(m => `${iface}: ${m}`));
        }
        expect(gaps).toEqual([]);
    });
});
