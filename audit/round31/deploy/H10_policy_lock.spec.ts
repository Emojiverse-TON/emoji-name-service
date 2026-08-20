/**
 * R31/F8-b — PREFLIGHT H-10 NOW FIRES ON THE STATE IT NAMES.
 *
 * R30/P1-16 measured two things about H-10 and neither was good:
 *
 *   1. its condition — `policyLocked === true && chainPolicy === 0n` — is
 *      STRUCTURALLY UNREACHABLE. `LockNormalizationPolicy` refuses to lock the 0
 *      sentinel (466, R14B1-11) and there is no op anywhere that writes hash 0 or
 *      clears `policyLocked`, so the conjunction cannot occur on any chain running
 *      this bytecode. A FAIL-severity row with a severity it can never spend.
 *
 *   2. the state that IS reachable and IS unrecoverable — LOCKED at a hash this
 *      build does not implement — left H-10 GREEN. Only H-9 caught it, and H-9's
 *      remedy ("publish the correct hash") is the one thing the lock makes
 *      impossible (438).
 *
 * So H-10 is widened to `!(locked && hash != buildHash)`. `wantPolicy` is never 0
 * — it fingerprints the frozen emoji table plus the rule set — so the old
 * condition is a strict subset of the new one and nothing is lost.
 *
 * This file drives H-10 through every state of the (published, locked) lattice on
 * a live sandbox chain, and asserts the split between H-9 and H-10 is the split
 * between their two remedies.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, TreasuryContract, SandboxContract, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { buildDeployPlan, DeployPlan, Artifact } from '../../../scripts/deployPlan';
import { preflight, formatPreflight, PreflightResult } from '../../../scripts/preflightCore';
import {
    setAttestationClock, setNormalizationPolicyBody, lockNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { policyHash } from '../../../wrappers/normalization';

const code = (n: Artifact | string): Cell =>
    Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const log = (s = '') => console.log('  ' + s);
const BUILD = policyHash();

interface Rig { bc: Blockchain; admin: SandboxContract<TreasuryContract>; plan: DeployPlan }

async function rig(): Promise<Rig> {
    const bc = await Blockchain.create();
    bc.now = 1_800_000_000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('1000000') });
    const plan = buildDeployPlan({
        admin: admin.address, signerPublicKey: keyPairFromSeed(Buffer.alloc(32, 7)).publicKey, code,
    });
    for (const d of plan.deploys) {
        await bc.sendMessage(internal({ from: admin.address, to: d.address, value: d.value,
            body: beginCell().endCell(), stateInit: { code: d.code, data: d.data } }));
    }
    for (const w of plan.wiring) await admin.send({ to: w.to, value: w.value, body: w.body });
    return { bc, admin, plan };
}

const row = (r: PreflightResult, id: string) => r.checks.find(c => c.id === id)!;
const pf = (r: Rig, opts: any = {}) => preflight(a => r.bc.provider(a), r.plan, opts);
const policy = async (r: Rig) => {
    const s = (await r.bc.runGetMethod(r.plan.registrar, 'normalizationPolicy')).stackReader;
    return { hash: s.readBigNumber(), locked: s.readBoolean() };
};

describe('R31/F8-b — H-10, the widened row', () => {

    it('H10-0: the row still exists, is still FAIL, and the count is still 42', async () => {
        const r = await rig();
        const res = await pf(r);
        const h10 = row(res, 'H-10');
        log(`\n  ${res.checks.length} checks`);
        log(`  H-10 severity=${h10.severity}  label="${h10.label}"`);
        expect(res.checks.length).toBe(42);
        expect(h10.severity).toBe('FAIL');
        // The label has to name the state the condition actually tests, or the
        // next reader repeats R30/P1-16's finding about the previous label.
        expect(h10.label).toMatch(/LOCKED/);
        expect(h10.label).not.toMatch(/0 sentinel/);
    });

    it('H10-1: the whole (published, locked) lattice, measured', async () => {
        // Four reachable states plus the one that is not. Each is produced on a
        // real chain, not by editing a plan object.
        log('\n  state                                   chain hash      locked  H-9  H-10');
        log('  ' + '-'.repeat(80));
        const seen: Record<string, { h9: boolean; h10: boolean }> = {};
        const describeHash = (h: bigint) =>
            h === 0n ? '0 (sentinel)' : h === BUILD ? '== build' : '!= build';

        const measure = async (name: string, r: Rig) => {
            const p = await policy(r);
            const res = await pf(r, { strict: true });
            const h9 = row(res, 'H-9'), h10 = row(res, 'H-10');
            log(`  ${name.padEnd(38)} ${describeHash(p.hash).padEnd(15)} `
              + `${String(p.locked).padEnd(6)}  ${(h9.ok ? 'ok ' : 'RED')}  ${h10.ok ? 'ok ' : 'RED'}`);
            seen[name] = { h9: h9.ok, h10: h10.ok };
            return { res, h9, h10 };
        };

        // (a) fresh: unpublished, unlocked
        const a = await rig();
        await measure('unpublished (0), unlocked', a);

        // (b) published CORRECTLY, unlocked
        const b = await rig();
        await b.admin.send({ to: b.plan.registrar, value: toNano('0.3'),
            body: setNormalizationPolicyBody(BUILD) });
        await measure('published = build, unlocked', b);

        // (c) published WRONG, unlocked — recoverable: publish the right one
        const c = await rig();
        await c.admin.send({ to: c.plan.registrar, value: toNano('0.3'),
            body: setNormalizationPolicyBody(BUILD ^ 1n) });
        await measure('published != build, unlocked', c);

        // (d) published CORRECTLY, LOCKED — the launch end state
        const d = await rig();
        await d.admin.send({ to: d.plan.registrar, value: toNano('0.3'),
            body: setNormalizationPolicyBody(BUILD) });
        await d.admin.send({ to: d.plan.registrar, value: toNano('0.3'),
            body: lockNormalizationPolicyBody() });
        await measure('published = build, LOCKED', d);

        // (e) published WRONG, LOCKED — UNRECOVERABLE. This is the row's reason.
        const e = await rig();
        await e.admin.send({ to: e.plan.registrar, value: toNano('0.3'),
            body: setNormalizationPolicyBody(BUILD ^ 1n) });
        await e.admin.send({ to: e.plan.registrar, value: toNano('0.3'),
            body: lockNormalizationPolicyBody() });
        const eRes = await measure('published != build, LOCKED', e);
        log('  ' + '-'.repeat(80));

        expect(seen['unpublished (0), unlocked']).toEqual({ h9: false, h10: true });
        expect(seen['published = build, unlocked']).toEqual({ h9: true, h10: true });
        expect(seen['published != build, unlocked']).toEqual({ h9: false, h10: true });
        expect(seen['published = build, LOCKED']).toEqual({ h9: true, h10: true });
        // THE FIX: this was { h9: false, h10: TRUE } before R31-F8b.
        expect(seen['published != build, LOCKED']).toEqual({ h9: false, h10: false });

        // ...and it is a FAIL, so the CLI exits non-zero on it.
        expect(eRes.res.failed.map(c => c.id)).toContain('H-10');
        log('');
        log('  H-10 detail on the unrecoverable state:');
        for (const l of String(eRes.h10.detail).split('\n')) log('    ' + l.trim());
        log('  remedy:');
        log('    ' + String(eRes.h10.remedy).replace(/(.{86})\s/g, '$1\n    '));
        expect(eRes.h10.detail).toMatch(/policyLocked=true/);
        // the remedy must say the thing H-9's does not: this one cannot be fixed.
        expect(eRes.h10.remedy).toMatch(/[Rr]edeploy the registrar/);
        expect(eRes.h10.remedy).toMatch(/438/);
        expect(eRes.h9.remedy).toMatch(/publish the correct hash/);
        expect(formatPreflight(eRes.res)).toMatch(/\[ FAIL \] H-10/);
    });

    it('H10-2: it is red under BOTH severity tables, not only the launch gate', async () => {
        // The state is unrecoverable on a rehearsal chain too, and "we will catch
        // it with MAINNET=1" is exactly how R26-1's sentinel row shipped green.
        const r = await rig();
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.3'),
            body: setNormalizationPolicyBody(BUILD ^ 0xffn) });
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.3'),
            body: lockNormalizationPolicyBody() });
        log('');
        for (const strict of [false, true]) {
            const res = await pf(r, { strict });
            const c = row(res, 'H-10');
            log(`  strict=${String(strict).padEnd(5)} H-10 ok=${c.ok} severity=${c.severity} `
              + `-> in failed: ${res.failed.some(x => x.id === 'H-10')}`);
            expect(c.ok).toBe(false);
            expect(c.severity).toBe('FAIL');
            expect(res.failed.map(x => x.id)).toContain('H-10');
        }
    });

    it('H10-3: the OLD condition is still unreachable — which is why it was widened, not kept', async () => {
        // R30/P1-16's measurement, re-run so the justification stays a fact.
        const r = await rig();
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.3'),
            body: lockNormalizationPolicyBody() });
        const p = await policy(r);
        log(`\n  LockNormalizationPolicy on a fresh registrar -> hash=0x${p.hash.toString(16)} `
          + `locked=${p.locked}`);
        log('  the contract refuses to lock the 0 sentinel (466), so the OLD condition');
        log('  (locked && hash == 0) cannot be produced. The NEW one covers it anyway:');
        expect(p.hash).toBe(0n);
        expect(p.locked).toBe(false);
        // the build hash is never 0, so locked-at-0 would still fire under the new
        // condition if the chain could ever produce it
        log(`    build policyHash() = 0x${BUILD.toString(16).slice(0, 16)}…  != 0: ${BUILD !== 0n}`);
        expect(BUILD).not.toBe(0n);
        // and the fresh chain is green on H-10, as it must be
        expect(row(await pf(r), 'H-10').ok).toBe(true);
    });

    it('H10-4: an UNREADABLE policy getter is not a pass', async () => {
        // R26-1 (P3): the lock used to come from a getter that does not exist, so
        // `policyRead` was false forever and the row was green unconditionally.
        // Point the plan at an address with no code and prove the row is red.
        const r = await rig();
        const nowhere = await r.bc.treasury('nowhere-at-all');
        const bad = { ...r.plan, registrar: nowhere.address } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), bad);
        const c = row(res, 'H-10');
        log(`\n  registrar without our code -> H-10 ok=${c.ok}`);
        log(`    ${String(c.detail).split('\n')[0]}`);
        expect(c.ok).toBe(false);
        expect(c.detail).toMatch(/UNREADABLE|lock state unknown/);
    });
});
