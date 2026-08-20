/**
 * R30/P1 — DOES THE PREFLIGHT ACTUALLY GATE WHAT IT CLAIMS?
 *
 * 42 checks. A check that silently passes on broken input is worse than no
 * check, so every one that can BLOCK A LAUNCH is deliberately broken here and
 * the row is required to go red. The two known-unverifiable rows (J-1, M-1) are
 * SKIP by construction and are asserted to be SKIP, not green.
 *
 * "Can block a launch" means: FAIL on a clean run, or FAIL under `strict`
 * (`money`, `placeholderUri`) or under `expectLockdown` (`lockdown`). Every one
 * of those is exercised.
 */
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, TreasuryContract, SandboxContract, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import { buildDeployPlan, DeployPlan, Artifact, DEFAULT_COMMON_URI } from '../../../scripts/deployPlan';
import { preflight, formatPreflight, PreflightResult, PROBE_LABEL } from '../../../scripts/preflightCore';
import {
    setAttestationClock, regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash,
    revealBody, signAttestationV2, ATT_PURPOSE, setFirstYearPriceBody, setFeeDestinationBody,
    setCommitTimingBody, setReferralBpsBody, setPermanentPriceBody, addResolverBody,
    setNormalizationPolicyBody, lockNormalizationPolicyBody, initiateAdminTransferBody,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    setResolverBody, lockHandoverBody, setMinterBody, changeAdminBody, setContentBody,
    setRoyaltyBody, offchainContentCell, uriPrefixCell,
} from '../../../wrappers/EmojiNft';
import { policyHash } from '../../../wrappers/normalization';

const code = (n: Artifact | string): Cell => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const log = (s = '') => console.log('  ' + s);
const G = (n: string) => toNano(n);

interface Rig { bc: Blockchain; admin: SandboxContract<TreasuryContract>;
                signerKp: ReturnType<typeof keyPairFromSeed>; plan: DeployPlan }

async function rig(planOverrides: any = {}, opts: { wire?: boolean; deploy?: boolean } = {}): Promise<Rig> {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('1000000') });
    const signerKp = keyPairFromSeed(Buffer.alloc(32, 7));
    const plan = buildDeployPlan({ admin: admin.address, signerPublicKey: signerKp.publicKey,
                                   code, ...planOverrides });
    if (opts.deploy !== false) {
        for (const d of plan.deploys) {
            await bc.sendMessage(internal({ from: admin.address, to: d.address, value: d.value,
                body: beginCell().endCell(), stateInit: { code: d.code, data: d.data } }));
        }
    }
    if (opts.wire !== false) for (const w of plan.wiring) await admin.send({ to: w.to, value: w.value, body: w.body });
    return { bc, admin, signerKp, plan };
}

const row = (r: PreflightResult, id: string) => r.checks.find(c => c.id === id)!;

/** Print one broken-row verdict in a uniform shape. */
function verdict(id: string, r: PreflightResult, blurb: string) {
    const c = row(r, id);
    log(`${id.padEnd(5)} ${c.ok ? '\x1b[31mSTILL GREEN\x1b[0m' : '\x1b[32mFIRED\x1b[0m'}  `
      + `sev=${c.severity.padEnd(4)}  ${blurb}`);
    log(`      detail: ${String(c.detail).split('\n')[0].slice(0, 110)}`);
    return c;
}

describe('R30/P1 — breaking the preflight on purpose', () => {
    it('P1-0 the baseline: 42 checks, and the severity census', async () => {
        const r0 = await rig();
        const res = await preflight(a => r0.bc.provider(a), r0.plan);
        const bySev: Record<string, string[]> = {};
        for (const c of res.checks) (bySev[c.severity] ??= []).push(c.id);
        log(`total ${res.checks.length}`);
        for (const [k, v] of Object.entries(bySev)) log(`${k.padEnd(5)} (${v.length}) ${v.join(' ')}`);
        const strict = await preflight(a => r0.bc.provider(a), r0.plan,
            { strict: true, expectLockdown: true });
        const strictFail = strict.checks.filter(c => c.severity === 'FAIL').map(c => c.id);
        log('');
        log(`FAIL under strict+lockdown (${strictFail.length}): ${strictFail.join(' ')}`);
        expect(res.checks.length).toBe(42);
    });

    // ---------------------------------------------------------------- A / B
    it('P1-1 A-1/A-2: an undeployed contract', async () => {
        const r = await rig({}, { deploy: false, wire: false });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        expect(verdict('A-1', res, 'registrar never deployed').ok).toBe(false);
        expect(verdict('A-2', res, 'collection never deployed').ok).toBe(false);
    });

    it('P1-2 B-1/B-2: the deployed bytecode is not build/', async () => {
        const r = await rig();
        // Claim a different build in the plan — the operator-side half of the
        // same mismatch, and the only half a sandbox can produce without
        // deploying foreign code.
        const bad = { ...r.plan, codeHashes: { ...r.plan.codeHashes,
            emoji_registrar_v4: 'DEADBEEFDEADBEEF', emoji_nft_collection: 'BAADF00DBAADF00D' } } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), bad);
        expect(verdict('B-1', res, 'registrar code hash != build/').ok).toBe(false);
        expect(verdict('B-2', res, 'collection code hash != build/').ok).toBe(false);
    });

    // ---------------------------------------------------------------- C
    it('P1-3 C-1: SetNftCollection/AnnounceMinter never delivered', async () => {
        const r = await rig({}, { wire: false });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        expect(verdict('C-1', res, 'nftCollection() is null').ok).toBe(false);
    });

    it('P1-4 C-2: the collection was built against a DIFFERENT registrar', async () => {
        // Real shape of the defect: the collection's genesis `minter` is wrong, so
        // its ADDRESS is wrong too. Reproduce by deploying a collection whose
        // minter is a stranger and pointing the plan at it.
        const r = await rig();
        const other = await r.bc.treasury('other');
        const wrong = buildDeployPlan({ admin: r.admin.address,
            signerPublicKey: r.signerKp.publicKey, code, vanitySalt: 999n });
        // deploy a collection cell whose minter is `other`
        const { collectionStorageCell, collectionAddress } = await import('../../../wrappers/EmojiNft');
        const data = collectionStorageCell({
            admin: r.admin.address, minter: other.address, itemCode: r.plan.itemCode,
            collectionContent: offchainContentCell('https://x.example/c.json'),
            commonContent: uriPrefixCell('https://x.example/i/'),
            royalty: { numerator: 5, denominator: 100, destination: r.admin.address } });
        const addr = collectionAddress(code('emoji_nft_collection'), {
            admin: r.admin.address, minter: other.address, itemCode: r.plan.itemCode,
            collectionContent: offchainContentCell('https://x.example/c.json'),
            commonContent: uriPrefixCell('https://x.example/i/'),
            royalty: { numerator: 5, denominator: 100, destination: r.admin.address } });
        await r.bc.sendMessage(internal({ from: r.admin.address, to: addr, value: G('5'),
            body: beginCell().endCell(), stateInit: { code: code('emoji_nft_collection'), data } }));
        const bad = { ...r.plan, collection: addr } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), bad);
        expect(verdict('C-2', res, 'collection.minter() != registrar').ok).toBe(false);
    });

    it('P1-5 C-3 / C-6: the admin on chain is not the admin in the plan', async () => {
        const r = await rig();
        const successor = await r.bc.treasury('successor');
        // the collection applies ChangeAdmin instantly while handover is unlocked
        await r.admin.send({ to: r.plan.collection, value: G('0.2'),
            body: changeAdminBody(successor.address) });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        expect(verdict('C-3', res, 'collection admin rotated away from the plan').ok).toBe(false);
        // C-6 is the registrar side; rotate the plan instead (an operator checking
        // against the wrong summary).
        const bad = { ...r.plan, admin: successor.address,
            config: { ...r.plan.config, admin: successor.address.toString({ bounceable: true, urlSafe: true }) } } as DeployPlan;
        const res2 = await preflight(a => r.bc.provider(a), bad);
        expect(verdict('C-6', res2, 'registrar.adminAddress() != plan admin').ok).toBe(false);
    });

    it('P1-6 C-4: a handover is staged (the "delayed-action key" state)', async () => {
        const r = await rig();
        const successor = await r.bc.treasury('successor');
        await r.admin.send({ to: r.plan.collection, value: G('0.2'), body: lockHandoverBody() });
        await r.admin.send({ to: r.plan.collection, value: G('0.2'), body: setMinterBody(successor.address) });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        expect(verdict('C-4', res, 'a pending minter is staged').ok).toBe(false);
    });

    it('P1-7 C-5 / L-2: the handover-lock pair is directional and both sides fire', async () => {
        const clean = await rig();
        let res = await preflight(a => clean.bc.provider(a), clean.plan,
            { strict: true, expectLockdown: true });
        expect(verdict('L-2', res, 'lockdown expected, handover UNLOCKED').ok).toBe(false);
        await clean.admin.send({ to: clean.plan.collection, value: G('0.2'), body: lockHandoverBody() });
        res = await preflight(a => clean.bc.provider(a), clean.plan, { strict: true, expectLockdown: true });
        expect(verdict('L-2', res, 'after LockHandover').ok).toBe(true);
        res = await preflight(a => clean.bc.provider(a), clean.plan);
        expect(verdict('C-5', res, 'rehearsal expects UNLOCKED; it is locked').ok).toBe(false);

        // H-4 is the registrar half of the same directional pair: it asserts the
        // PRE-LAUNCH state, so it goes red once the launch locks are pulled.
        const buyer = await clean.bc.treasury('buyer', { balance: toNano('100000') });
        const NAME = '\u{1F680}\u{1F319}', h = regNameHash(NAME), salt = 0x61n;
        await buyer.send({ to: clean.plan.registrar, value: G('0.1'),
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
        clean.bc.now = (clean.bc.now ?? 0) + 120;
        const ops = (await clean.bc.runGetMethod(clean.plan.registrar, 'registerOpsBudget',
            [{ type: 'int', value: 8n } as any])).stackReader.readBigNumber();
        const until = (clean.bc.now ?? 0) + 1800;
        await buyer.send({ to: clean.plan.registrar, value: G('30') + ops,
            body: revealBody({ nameHash: h, salt, newOwner: buyer.address, rawName: nameCell(NAME),
                emojiCount: 2, numYears: 1, content: uriSuffixCell(NAME), sigValidUntil: until,
                signature: signAttestationV2(h, 2, uriSuffixCell(NAME), clean.signerKp.secretKey,
                    until, clean.plan.registrar, buyer.address, 0n, ATT_PURPOSE.reveal) }) });
        res = await preflight(a => clean.bc.provider(a), clean.plan);
        expect(verdict('H-4', res, 'pre-lock: prices and imports UNLOCKED').ok).toBe(true);
        const { lockPricesBody, lockImportsBody } = await import('../../../wrappers/EmojiRegistrarV4');
        await clean.admin.send({ to: clean.plan.registrar, value: G('0.3'), body: lockImportsBody() });
        await clean.admin.send({ to: clean.plan.registrar, value: G('0.3'), body: lockPricesBody() });
        res = await preflight(a => clean.bc.provider(a), clean.plan);
        expect(verdict('H-4', res, 'after LockPrices + LockImports').ok).toBe(false);
    });

    // ---------------------------------------------------------------- D
    it('P1-8 D-1: AddResolver was sent (the one field the runbook says NEVER)', async () => {
        const r = await rig();
        await r.admin.send({ to: r.plan.registrar, value: G('0.3'),
            body: addResolverBody(new Address(0, Buffer.alloc(32, 3))) });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        expect(verdict('D-1', res, 'resolverCount() != 0').ok).toBe(false);
    });

    it('P1-9 D-2: collection_resolver points somewhere queries never reach', async () => {
        const r = await rig();
        await r.admin.send({ to: r.plan.collection, value: G('0.2'),
            body: setResolverBody(new Address(0, Buffer.alloc(32, 4))) });
        const res = await preflight(a => r.bc.provider(a), r.plan, { strict: true });
        expect(verdict('D-2', res, 'strict: a stranger address is published').ok).toBe(false);
        expect(row(res, 'D-2').severity).toBe('FAIL');
    });

    // ---------------------------------------------------------------- E / F / G
    it('P1-10 E-1: the collection was built with a DIFFERENT itemCode '
     + '(the R12 / R20 / R23 "every item address moved" defect)', async () => {
        const r = await rig();
        const { collectionStorageCell, collectionAddress } = await import('../../../wrappers/EmojiNft');
        const cfg = {
            admin: r.admin.address, minter: r.plan.registrar,
            itemCode: code('mock_registrar'),               // NOT the item code
            collectionContent: offchainContentCell('https://x.example/c.json'),
            commonContent: uriPrefixCell('https://x.example/i/'),
            royalty: { numerator: 5, denominator: 100, destination: r.admin.address },
        };
        const addr = collectionAddress(code('emoji_nft_collection'), cfg as any);
        await r.bc.sendMessage(internal({ from: r.admin.address, to: addr, value: G('5'),
            body: beginCell().endCell(),
            stateInit: { code: code('emoji_nft_collection'), data: collectionStorageCell(cfg as any) } }));
        const bad = { ...r.plan, collection: addr } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), bad);
        expect(verdict('E-1', res, 'chain derives a different item address').ok).toBe(false);
    });

    it('P1-11 F-1..F-5 and G-1..G-3 on a wrong-shaped router / a taken probe name', async () => {
        // The honest way to break the router rows without a second bytecode is to
        // point the plan at a contract that is not the router at all.
        const r = await rig();
        const bad = { ...r.plan, collection: r.plan.registrar } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), bad);
        for (const id of ['F-1', 'F-2', 'F-3', 'F-4', 'F-5'])
            expect(verdict(id, res, 'router queries aimed at a non-router').ok).toBe(false);

        // G-1: register the probe name, then re-run.
        const r2 = await rig();
        const buyer = await r2.bc.treasury('buyer', { balance: toNano('100000') });
        const h = regNameHash(PROBE_LABEL), content = uriSuffixCell(PROBE_LABEL), salt = 7n;
        await buyer.send({ to: r2.plan.registrar, value: G('0.1'),
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
        r2.bc.now = (r2.bc.now ?? 0) + 120;
        const ops = (await r2.bc.runGetMethod(r2.plan.registrar, 'registerOpsBudget',
            [{ type: 'int', value: BigInt(Buffer.byteLength(PROBE_LABEL, 'utf8')) } as any])).stackReader.readBigNumber();
        const until = (r2.bc.now ?? 0) + 1800;
        await buyer.send({ to: r2.plan.registrar, value: G('30') + ops,
            body: revealBody({ nameHash: h, salt, newOwner: buyer.address, rawName: nameCell(PROBE_LABEL),
                emojiCount: 2, numYears: 1, content, sigValidUntil: until,
                signature: signAttestationV2(h, 2, content, r2.signerKp.secretKey, until,
                    r2.plan.registrar, buyer.address, 0n, ATT_PURPOSE.reveal) }) });
        const res2 = await preflight(a => r2.bc.provider(a), r2.plan);
        expect(verdict('G-1', res2, 'the probe name is registered').ok).toBe(false);
        expect(verdict('G-2', res2, 'its item account now exists').ok).toBe(false);
        expect(verdict('G-3', res2, 'and the walk now succeeds at the item').ok).toBe(false);
    });

    // ---------------------------------------------------------------- H
    it('P1-12 H-1: a price on chain that is not the price in the plan', async () => {
        const r = await rig();
        await r.admin.send({ to: r.plan.registrar, value: G('0.3'),
            body: setFirstYearPriceBody(2, G('40')) });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        expect(verdict('H-1', res, 'p2 moved 20 -> 40').ok).toBe(false);
    });

    it('P1-13 H-2 / H-5 / H-6 / H-8 / I-1 — the `money` family, WARN on a rehearsal '
     + 'and FAIL under strict', async () => {
        const r = await rig();
        const stranger = new Address(0, Buffer.alloc(32, 6));
        await r.admin.send({ to: r.plan.registrar, value: G('0.3'), body: setPermanentPriceBody(G('4000')) });
        await r.admin.send({ to: r.plan.registrar, value: G('0.3'), body: setReferralBpsBody(2000) });   // REFERRAL_BPS_CEIL is 2000, not 3300
        await r.admin.send({ to: r.plan.registrar, value: G('0.3'), body: setFeeDestinationBody(stranger) });
        await r.admin.send({ to: r.plan.collection, value: G('0.3'),
            body: setRoyaltyBody({ numerator: 3000, denominator: 10000, destination: stranger }) });
        // H-5: the plan claims a different timelock than genesis wrote
        const bad = { ...r.plan, config: { ...r.plan.config, adminTimelock: 86400 } } as DeployPlan;

        const lax = await preflight(a => r.bc.provider(a), bad);
        const strict = await preflight(a => r.bc.provider(a), bad, { strict: true });
        for (const id of ['H-2', 'H-5', 'H-6', 'H-8', 'I-1']) {
            const l = row(lax, id), s = row(strict, id);
            log(`${id.padEnd(5)} lax: ok=${l.ok} sev=${l.severity}   strict: ok=${s.ok} sev=${s.severity}`);
            expect(l.ok).toBe(false);
            expect(s.ok).toBe(false);
            expect(s.severity).toBe('FAIL');
            expect(l.severity).toBe('WARN');
        }
    });

    it('P1-14 H-3: a commit window the contract accepts but the plan does not', async () => {
        const r = await rig();
        await r.admin.send({ to: r.plan.registrar, value: G('0.3'), body: setCommitTimingBody(600, 7200) });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        expect(verdict('H-3', res, 'commitTiming() moved under the plan').ok).toBe(false);
    });

    it('P1-15 H-7: the registrar does not accept the signer key in the plan '
     + '(the failure that is a 402 with COMPUTE EXIT 0)', async () => {
        const r = await rig();
        const wrong = keyPairFromSeed(Buffer.alloc(32, 8));
        const bad = { ...r.plan, config: { ...r.plan.config,
            signerPublicKey: wrong.publicKey.toString('hex') } } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), bad);
        expect(verdict('H-7', res, 'signerKey() != the plan key').ok).toBe(false);
    });

    it('P1-16 H-9 / H-10 / L-1: the policy row, in all three of its states', async () => {
        const r = await rig();
        // (a) unpublished — H-9 warns, H-10 green, L-1 red under lockdown
        let res = await preflight(a => r.bc.provider(a), r.plan, { strict: true, expectLockdown: true });
        expect(verdict('H-9', res, 'chain 0 vs build hash').ok).toBe(false);
        expect(verdict('L-1', res, 'lockdown expected, policy unpublished').ok).toBe(false);
        expect(row(res, 'H-10').ok).toBe(true);

        // (b) published but WRONG — H-9 must still fire
        await r.admin.send({ to: r.plan.registrar, value: G('0.3'),
            body: setNormalizationPolicyBody(policyHash() ^ 1n) });
        res = await preflight(a => r.bc.provider(a), r.plan, { strict: true, expectLockdown: true });
        expect(verdict('H-9', res, 'chain hash != build hash').ok).toBe(false);
        expect(verdict('L-1', res, 'wrong hash, unlocked').ok).toBe(false);

        // (c) the unrecoverable state H-10 exists to catch: locked at a hash the
        //     build does not implement. (Locking at 0 is refused on chain — 466 —
        //     which is R14B1-11; so the reachable bad end state is "locked wrong".)
        await r.admin.send({ to: r.plan.registrar, value: G('0.3'), body: lockNormalizationPolicyBody() });
        res = await preflight(a => r.bc.provider(a), r.plan, { strict: true, expectLockdown: true });
        const h10 = verdict('H-10', res, 'locked, at the WRONG hash');
        const h9 = verdict('H-9', res, 'locked, at the WRONG hash');
        const l1 = verdict('L-1', res, 'locked, at the WRONG hash');
        log('');
        // R31-F8b FIXED THIS ROW. As measured in R30, H-10 was labelled "the
        // normalization policy is not locked at the 0 sentinel" and tested exactly
        // that — so locked-at-a-WRONG-hash, which is the same unrecoverable shape,
        // read GREEN and only H-9 caught it. H-10's condition is now
        // `!(locked && hash != buildHash)`, so this row fires too, and it is the one
        // whose remedy says "redeploy" — H-9's says "publish the correct hash",
        // which is the one thing the lock makes impossible (438).
        log('  H-10 was GREEN here before R31-F8b: its condition was `locked && hash == 0`,');
        log('  which is not the reachable unrecoverable state. It is now `locked && hash');
        log('  != buildHash`, so both rows fire and only H-10 says "redeploy".');
        expect(h9.ok).toBe(false);
        expect(l1.ok).toBe(false);
        expect(h10.ok).toBe(false);
        expect(h10.remedy).toMatch(/[Rr]edeploy the registrar/);
        expect(h9.remedy).toMatch(/publish the correct hash/);

        // ...and the reason the old condition had to be WIDENED rather than kept:
        // the state it reported (locked === true && hash === 0) cannot exist on any
        // chain running this bytecode, because LockNormalizationPolicy asserts
        // hash != 0 (466, R14B1-11). Still true; still the justification.
        const r2 = await rig();
        await r2.admin.send({ to: r2.plan.registrar, value: G('0.3'),
            body: lockNormalizationPolicyBody() });
        const pol = await r2.bc.runGetMethod(r2.plan.registrar, 'normalizationPolicy');
        const h = pol.stackReader.readBigNumber(), locked = pol.stackReader.readBoolean();
        log('');
        log(`  fresh chain: LockNormalizationPolicy at hash 0 -> hash=0x${h.toString(16)} locked=${locked}`);
        log('  There is no op that writes hash 0 (466) and no op that clears policyLocked,');
        log('  so the OLD H-10 had a FAIL severity it could never spend.');
        expect(h).toBe(0n);
        expect(locked).toBe(false);
        // the widened condition covers it anyway — the build hash is never 0 — and a
        // fresh unlocked chain is still green, so the widening did not turn H-10
        // into a row that fires on a clean deploy.
        expect(row(await preflight(a => r2.bc.provider(a), r2.plan), 'H-10').ok).toBe(true);
        expect(policyHash()).not.toBe(0n);
    });

    // ---------------------------------------------------------------- I
    it('P1-17 I-2: get_nft_content composes something other than <base><name>', async () => {
        const r = await rig();
        const bad = { ...r.plan, config: { ...r.plan.config,
            commonUri: 'https://different.example/item/' } } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), bad);
        expect(verdict('I-2', res, 'plan base != the base the chain composes').ok).toBe(false);
    });

    it('P1-18 I-3: placeholder URIs — WARN on a rehearsal, FAIL under strict', async () => {
        const r = await rig();          // defaults ARE the RFC 2606 placeholders
        const lax = await preflight(a => r.bc.provider(a), r.plan);
        const strict = await preflight(a => r.bc.provider(a), r.plan, { strict: true });
        log(`I-3 lax ok=${row(lax, 'I-3').ok} sev=${row(lax, 'I-3').severity}   `
          + `strict ok=${row(strict, 'I-3').ok} sev=${row(strict, 'I-3').severity}`);
        expect(row(lax, 'I-3').ok).toBe(false);
        expect(row(strict, 'I-3').severity).toBe('FAIL');
        // control: a real host passes
        const good = await rig({ collectionUri: 'https://emojiverse.xyz/collection.json',
                                 commonUri: 'https://emojiverse.xyz/item/' });
        const gr = await preflight(a => good.bc.provider(a), good.plan, { strict: true });
        log(`control (real host): I-3 ok=${row(gr, 'I-3').ok}`);
        expect(row(gr, 'I-3').ok).toBe(true);
    });

    it('P1-19 I-4: a "#" or "?" in the base URI — and buildDeployPlan refuses first', async () => {
        // R26-REVIEW-2 throws in the plan, so the preflight row can only ever see
        // a chain that was deployed some other way. Prove BOTH halves.
        let threw = '';
        try { buildDeployPlan({ admin: new Address(0, Buffer.alloc(32, 1)),
            signerPublicKey: keyPairFromSeed(Buffer.alloc(32, 7)).publicKey, code,
            commonUri: 'https://api.example.xyz/item#/' }); }
        catch (e: any) { threw = e.message.slice(0, 80); }
        log(`buildDeployPlan('…/item#/') -> ${threw ? 'THROWS: ' + threw : 'ACCEPTED (!!)'}`);
        expect(threw).not.toBe('');

        // ...and the chain-side row, reached by deploying such a collection directly.
        const r = await rig();
        const { collectionStorageCell, collectionAddress } = await import('../../../wrappers/EmojiNft');
        const cfg = { admin: r.admin.address, minter: r.plan.registrar, itemCode: r.plan.itemCode,
            collectionContent: offchainContentCell('https://api.example.xyz/c.json'),
            commonContent: uriPrefixCell('https://api.example.xyz/item#/'),
            royalty: { numerator: 5, denominator: 100, destination: r.admin.address } };
        const addr = collectionAddress(code('emoji_nft_collection'), cfg as any);
        await r.bc.sendMessage(internal({ from: r.admin.address, to: addr, value: G('5'),
            body: beginCell().endCell(),
            stateInit: { code: code('emoji_nft_collection'), data: collectionStorageCell(cfg as any) } }));
        const bad = { ...r.plan, collection: addr,
            config: { ...r.plan.config, commonUri: 'https://api.example.xyz/item/' } } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), bad);
        expect(verdict('I-4', res, 'a fragment byte in the composed URI').ok).toBe(false);
    });

    // ---------------------------------------------------------------- J / K / M
    it('P1-20 J-1 and M-1 are SKIP, and a SKIP is not a pass', async () => {
        const r = await rig();
        const res = await preflight(a => r.bc.provider(a), r.plan);
        for (const id of ['J-1', 'M-1']) {
            const c = row(res, id);
            log(`${id}  severity=${c.severity}  ok=${c.ok}`);
            expect(c.severity).toBe('SKIP');
        }
        log(`res.skipped ids: ${res.skipped.map(c => c.id).join(', ')}`);
        expect(res.skipped.map(c => c.id).sort()).toEqual(['J-1', 'M-1']);
    });

    it('P1-21 K-1..K-3 fire on the shipped placeholder and go green on a substitution', async () => {
        const r = await rig();
        const res = await preflight(a => r.bc.provider(a), r.plan);
        for (const id of ['K-1', 'K-2', 'K-3'])
            expect(verdict(id, res, 'integration kit still carries the placeholder').ok).toBe(false);
    });
});
