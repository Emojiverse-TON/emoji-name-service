// R25-L8 / R25-L9 — THE ATTESTATION INPUT NOBODY EVER COMPARED.
//
// The MyLocalTon rehearsal moved `normalizationPolicy()` off the 0 sentinel (as
// a side effect of the auction suite's own P2-6 probe) and could not move it
// back. `scripts/localnet-name.ts` then produced signatures the chain refused
// with 402 — on a deployment that was otherwise completely healthy.
//
// The cause is not that script. It is that `policyHash` is a DEFAULTED parameter
// on the signing helper:
//
//     signAttestationV2(..., policyHash: bigint = 0n, purpose = reveal)
//
// with ~500 call sites, so omitting it is neither a type error nor a runtime
// error — it is a correct-looking signature that fails as a plain 402, which
// reads as a signer-KEY problem. And `verifyAttestation`, the helper whose whole
// job is to catch a bad signature BEFORE gas is spent, carried the identical
// `?? 0n`: the safety net had the same hole as the thing it was catching.
//
// This file proves four things:
//   1. the failure is real, on chain, and is indistinguishable from a key error
//   2. `verifyAttestation` used to CONFIRM the broken signature; it can no longer
//      be called without stating the policy
//   3. preflight H-9 catches it — the comparison this repo never made
//   4. R25-L9: the mistake is PERMANENT. 0 cannot be written back.
import { describe, it, expect } from 'vitest';
import { Address, toNano, beginCell } from '@ton/core';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, verifyAttestation, setNormalizationPolicyBody,
    lockNormalizationPolicyBody, ATT_PURPOSE,
} from '../../wrappers/EmojiRegistrarV4';
import { policyHash as repoPolicyHash } from '../../wrappers/normalization';
import { rig, NOW0, refusalFrom } from './_a';
import { Blockchain } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'node:fs';
import { Cell } from '@ton/core';
import { contractAddress } from '@ton/core';
import { buildDeployPlan } from '../../scripts/deployPlan';
import { preflight } from '../../scripts/preflightCore';

const ERR_BAD_SIGNATURE = 402;
const ERR_BAD_POLICY_HASH = 466;

/** Read normalizationPolicy() off a sandbox registrar. */
async function chainPolicy(r: any): Promise<bigint> {
    const res = await r.bc.runGetMethod(r.reg, 'normalizationPolicy');
    return res.stackReader ? res.stackReader.readBigNumber()
                           : BigInt(res.stack[0][1] ?? res.stack[0].value);
}

/** Publish a policy and confirm it landed. */
async function publish(r: any, value: bigint) {
    await r.admin.send({ to: r.reg, value: toNano('0.2'), body: setNormalizationPolicyBody(value, 1n) });
    return chainPolicy(r);
}

/** Commit + reveal `name`, signing with `signPolicy`. Returns the reveal result. */
async function buy(r: any, name: string, signPolicy: bigint) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const salt = 42n;
    await r.admin.send({
        to: r.reg, value: toNano('0.1'),
        body: commitBody(commitmentHash(h, salt, r.admin.address)),
    });
    r.bc.now = (r.bc.now as number) + 120;
    const until = (r.bc.now as number) + 900;
    return r.admin.send({
        to: r.reg, value: toNano('50'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: r.admin.address,
            name, content, sigValidUntil: until,
            signature: signAttestationV2(h, 2, content, r.signer.secretKey, until,
                                         r.reg, r.admin.address, signPolicy, ATT_PURPOSE.reveal),
        }),
    });
}


// --- a planned+wired deployment, so `preflight` has something coherent to read.
// The sandbox equivalent of scripts/deploy-localnet.ts: walk plan.deploys then
// plan.wiring, exactly as the CLI does. Ported from tests/R13LocalnetRehearsal
// rather than imported, so this file stands alone.
async function rigPlan() {
    const bc = await Blockchain.create();
    bc.now = NOW0;
    const admin = await bc.treasury('admin', { balance: toNano('1000000') });
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const code = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
    const plan = buildDeployPlan({ admin: admin.address, signerPublicKey: signer.publicKey, code });
    for (const d of plan.deploys)
        await admin.send({ to: d.address, value: d.value, body: beginCell().endCell(),
                           init: { code: d.code, data: d.data }, bounce: false });
    for (const w of plan.wiring)
        await admin.send({ to: w.to, value: w.value, body: w.body });
    return { bc, admin, signer, plan };
}

describe('R25-L8 — a defaulted policyHash is a 402 that looks like a key problem', () => {

    it('L8-1 — the repo publishes a policy hash, and a fresh registrar does not have it', async () => {
        const r = await rig({ deployValue: '50' });
        const onChain = await chainPolicy(r);
        const inBuild = repoPolicyHash();
        console.log(`\n  chain normalizationPolicy()  0x${onChain.toString(16).padStart(64, '0')}`);
        console.log(`  build policyHash()           0x${inBuild.toString(16).padStart(64, '0')}`);
        console.log(`  -> a fresh deployment sits at the documented 0 sentinel, so the DEFAULT`);
        console.log(`     is correct here and the defect is invisible. That is why it survived`);
        console.log(`     25 rounds: every sandbox test deploys its own registrar at 0.`);
        expect(onChain).toBe(0n);
        expect(inBuild).not.toBe(0n);
    });

    it('L8-2 — THE BUG: sign with the default 0n against a published policy -> 402, refunded', async () => {
        const r = await rig({ deployValue: '50' });
        const published = await publish(r, repoPolicyHash());
        expect(published).toBe(repoPolicyHash());

        // exactly what scripts/localnet-name.ts used to do: omit the policy.
        const res = await buy(r, '🚀🌙', 0n);
        const reason = refusalFrom(res, r.reg);
        const exits = res.transactions
            .map((t: any) => t.description?.computePhase?.exitCode)
            .filter((e: any) => e !== undefined && e !== 0);
        console.log(`\n  policy on chain : 0x${published.toString(16).slice(0, 16)}…`);
        console.log(`  policy signed   : 0x0 (the helper's default)`);
        console.log(`  compute exits   : ${JSON.stringify(exits)}   <- READ THIS TWICE`);
        console.log(`  RejectedRefund  : reason ${reason}`);
        console.log('');
        console.log(`  THE COMPUTE PHASE EXITS 0. Reveal is a paid path, so R10-1/R13-2 converted`);
        console.log(`  every guard on it to refundAndStop — the refusal rides in a RejectedRefund`);
        console.log(`  BODY, not an exit code. So this failure is even quieter than stated: a`);
        console.log(`  deploy script, a CI job or a wallet that checks the exit code sees SUCCESS.`);
        expect(reason).toBe(ERR_BAD_SIGNATURE);
        expect(exits.length).toBe(0);

        // The name must NOT be registered.
        const owner = await r.bc.runGetMethod(r.reg, 'isRegistered',
            [{ type: 'int', value: regNameHash('🚀🌙') }]);
        const taken = (owner.stackReader ? owner.stackReader.readBoolean()
                                         : Boolean(Number(owner.stack[0][1] ?? owner.stack[0].value)));
        console.log(`  isRegistered    : ${taken}`);
        console.log(`  -> the buyer paid, was refunded, owns nothing, and the only signal is 402 —`);
        console.log(`     the SAME code a wrong signer KEY produces. Nothing distinguishes them.`);
        expect(taken).toBe(false);
    });

    it('L8-3 — the positive control: sign with the CHAIN value and the same buy succeeds', async () => {
        const r = await rig({ deployValue: '50' });
        const published = await publish(r, repoPolicyHash());
        await buy(r, '🚀🌙', published);          // <- read from the chain, not assumed
        const owner = await r.bc.runGetMethod(r.reg, 'isRegistered',
            [{ type: 'int', value: regNameHash('🚀🌙') }]);
        const taken = (owner.stackReader ? owner.stackReader.readBoolean()
                                         : Boolean(Number(owner.stack[0][1] ?? owner.stack[0].value)));
        console.log(`\n  same registrar, same name, same key — policy read from chain: registered=${taken}`);
        console.log(`  THE ONLY DIFFERENCE BETWEEN L8-2 AND L8-3 IS ONE ARGUMENT.`);
        expect(taken).toBe(true);
    });

    it('L8-4 — verifyAttestation no longer confirms the broken signature', async () => {
        const r = await rig({ deployValue: '50' });
        const published = await publish(r, repoPolicyHash());
        const name = '🚀🌙';
        const h = regNameHash(name), content = uriSuffixCell(name);
        const until = (r.bc.now as number) + 900;

        const badSig = signAttestationV2(h, 2, content, r.signer.secretKey, until,
                                         r.reg, r.admin.address, 0n, ATT_PURPOSE.reveal);
        const common = {
            nameHash: h, emojiCount: 2, content, sigValidUntil: until,
            registrar: r.reg, boundSender: r.admin.address,
            purpose: ATT_PURPOSE.reveal, signature: badSig,
            signerPublicKey: r.signer.publicKey,
        };

        // What the OLD signature did: `policyHash ?? 0n`. Same omission on both
        // sides, so the check agreed with the mistake and returned true.
        const agreesWithTheMistake = verifyAttestation({ ...common, policyHash: 0n });
        // What the chain actually computes.
        const agreesWithTheChain = verifyAttestation({ ...common, policyHash: published });

        console.log(`\n  verifyAttestation(policyHash: 0n)        -> ${agreesWithTheMistake}   <- the old default`);
        console.log(`  verifyAttestation(policyHash: chain)     -> ${agreesWithTheChain}   <- what the contract does`);
        console.log(`  The field is now REQUIRED, so the omission cannot be silent: a caller has`);
        console.log(`  to write 0n down, and writing it down is the moment they notice.`);
        expect(agreesWithTheMistake).toBe(true);   // the pre-fix behaviour, reproduced deliberately
        expect(agreesWithTheChain).toBe(false);    // and it disagrees with the chain
    });
});

describe('R25-L9 — the policy is write-once-nonzero, so the mistake is permanent', () => {

    it('L9-1 — 0 cannot be written back: 466 ERR_BAD_POLICY_HASH', async () => {
        const r = await rig({ deployValue: '50' });
        const published = await publish(r, repoPolicyHash());
        expect(published).not.toBe(0n);

        const res = await r.admin.send({
            to: r.reg, value: toNano('0.2'), body: setNormalizationPolicyBody(0n, 2n),
        });
        const exits = res.transactions
            .map((t: any) => t.description?.computePhase?.exitCode)
            .filter((e: any) => e !== undefined && e !== 0);
        const after = await chainPolicy(r);
        console.log(`\n  SetNormalizationPolicy(0) exits: ${JSON.stringify(exits)}`);
        console.log(`  policy after                   : 0x${after.toString(16).slice(0, 16)}…  (unchanged)`);
        console.log(`  R17-27 (:6122). Writing the sentinel back would un-publish the ruleset —`);
        console.log(`  every attestation would bind 0, which binds nothing, and V7-29's guarantee`);
        console.log(`  ("change the policy and old signatures die") would silently stop applying.`);
        console.log(`  CONSEQUENCE FOR OPERATORS: there is no undo. Publish the RIGHT hash.`);
        expect(exits).toContain(ERR_BAD_POLICY_HASH);
        expect(after).toBe(published);
    });

    it('L9-2 — it CAN move forward to another non-zero value', async () => {
        const r = await rig({ deployValue: '50' });
        await publish(r, repoPolicyHash());
        const moved = await publish(r, 0x99n);
        console.log(`\n  forward move to 0x99: ${moved === 0x99n ? 'accepted' : 'REFUSED'}`);
        console.log(`  So a wrong policy is recoverable ONLY by publishing the right one —`);
        console.log(`  never by returning to "not yet published".`);
        expect(moved).toBe(0x99n);
    });

    it('L9-3 — R14B1-11 holds: the sentinel cannot be LOCKED, so H-10 is unreachable', async () => {
        const r = await rig({ deployValue: '50' });
        expect(await chainPolicy(r)).toBe(0n);
        const res = await r.admin.send({
            to: r.reg, value: toNano('0.2'), body: lockNormalizationPolicyBody(3n),
        });
        const exits = res.transactions
            .map((t: any) => t.description?.computePhase?.exitCode)
            .filter((e: any) => e !== undefined && e !== 0);
        console.log(`\n  LockNormalizationPolicy at the 0 sentinel exits: ${JSON.stringify(exits)}`);
        console.log(`  This is the state that would be UNRECOVERABLE — locked at 0 means the`);
        console.log(`  deployment can never publish a ruleset on any path, and the only remedy is`);
        console.log(`  a redeploy plus a registry migration. R14B1-11 makes the transposed runbook`);
        console.log(`  order fail loudly. Preflight H-10 asserts the same state as a backstop and`);
        console.log(`  SHOULD be unreachable on this build — which is what this row proves.`);
        expect(exits).toContain(ERR_BAD_POLICY_HASH);
    });
});

// ============================================================================
// PREFLIGHT H-9 — the comparison this repository never made.
//
// The fix cannot be "audit the call sites": there are ~500 of them and the
// wrong one is not distinguishable by reading it. It has to be the one place
// that can tell right from wrong — a comparison between the ruleset THIS BUILD
// enforces and the ruleset the CHAIN says it published.
//
// A check nobody has watched fail is not a check. These are its negative
// controls, in the same shape as R13LocalnetRehearsal's controls for C-1, D-1,
// E-1 and H-7.
// ============================================================================
describe('R25-L8 — preflight H-9 / H-10 negative controls', () => {

    it('H9-1 — a clean deploy WARNs (0 sentinel), and that is the only thing missing', async () => {
        const r = await rigPlan();
        const res = await preflight(a => r.bc.provider(a), r.plan);
        const h9 = res.checks.find(c => c.id === 'H-9')!;
        console.log(`\n  H-9  ok=${h9.ok}  severity=${h9.severity}`);
        console.log('  ' + h9.detail.split('\n').join('\n  '));
        console.log(`  warned on a clean deploy: ${JSON.stringify(res.warned.map(c => c.id))}`);
        expect(h9.ok).toBe(false);
        expect(h9.severity).toBe('WARN');
        expect(res.failed.map(c => c.id)).toEqual([]);
        // R27-I3: the fixture's plan carries the RFC 2606 placeholder metadata
        // URIs (`deployPlan.ts` defaults), and I-3 exists to say so — WARN on a
        // rehearsal, FAIL under MAINNET=1. Its presence here is the new check
        // working, not a regression in the policy binding this file pins.
        expect(res.warned.map(c => c.id)).toEqual(['H-9', 'I-3']);
    });

    it('H9-2 — publishing the BUILD hash turns H-9 green', async () => {
        const r = await rigPlan();
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'),
                             body: setNormalizationPolicyBody(repoPolicyHash(), 7n) });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        const h9 = res.checks.find(c => c.id === 'H-9')!;
        console.log(`\n  after SetNormalizationPolicy(build hash): H-9 ok=${h9.ok}`);
        console.log(`  warned: ${JSON.stringify(res.warned.map(c => c.id))}  failed: ${JSON.stringify(res.failed.map(c => c.id))}`);
        expect(h9.ok).toBe(true);
        // R27-I3: the fixture's plan carries the RFC 2606 placeholder metadata
        // URIs (`deployPlan.ts` defaults), and I-3 exists to say so — WARN on a
        // rehearsal, FAIL under MAINNET=1. Its presence here is the new check
        // working, not a regression in the policy binding this file pins.
        expect(res.warned.map(c => c.id)).toEqual(['I-3']);
        expect(res.failed.map(c => c.id)).toEqual([]);
    });

    it('H9-3 — publishing a WRONG hash is a FAIL, and this is the L8 shape', async () => {
        const r = await rigPlan();
        // the shape that bit the rehearsal: a real, non-zero, WRONG policy.
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'),
                             body: setNormalizationPolicyBody(0x99n, 8n) });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        const h9 = res.checks.find(c => c.id === 'H-9')!;
        console.log(`\n  H-9  ok=${h9.ok}  severity=${h9.severity}`);
        console.log('  ' + h9.detail.split('\n').join('\n  '));
        console.log(`\n  THIS IS THE ROW THAT WOULD HAVE SAVED THE REHEARSAL. Instead of a 402 that`);
        console.log(`  reads as a signer-key failure, the operator gets both numbers side by side`);
        console.log(`  BEFORE any money moves — and preflight exits non-zero.`);
        expect(h9.ok).toBe(false);
        expect(h9.severity).toBe('FAIL');
        expect(res.failed.map(c => c.id)).toContain('H-9');
    });

    it('H10-1 — H-10 is green while the policy is UNLOCKED, whatever is published', async () => {
        const r = await rigPlan();
        for (const body of [null, setNormalizationPolicyBody(repoPolicyHash(), 9n)]) {
            if (body) await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'), body });
            const res = await preflight(a => r.bc.provider(a), r.plan);
            const h10 = res.checks.find(c => c.id === 'H-10')!;
            expect(h10.ok).toBe(true);
        }
        // R31-F8b. WHAT THIS ROW USED TO CLAIM, AND WHY IT WAS WRONG.
        //
        // It read: 'H-10 asserts "not locked at the 0 sentinel" — L9-3 proves the
        // contract refuses to enter that state (466), so H-10 is a BACKSTOP that
        // should never fire on this build.' Both halves were true and the
        // conclusion was the problem: a FAIL-severity row whose only state cannot
        // occur is not a backstop, it is a blank. Meanwhile the state that IS
        // reachable and IS unrecoverable — LOCKED at a hash the build does not
        // implement — left it green.
        //
        // H-10 is now `!(locked && hash != buildHash)`, which still covers the
        // sentinel (the build hash is never 0) and now covers the reachable case.
        // What this test measures is the other side of that line: while the policy
        // is UNLOCKED, H-10 is green no matter what is published, because an
        // unlocked wrong digest is H-9's job and is still fixable.
        console.log(`\n  H-10 asserts "not LOCKED at a hash this build cannot use". Unlocked, it is`);
        console.log(`  green whatever normalizationPolicy() says — a wrong digest is H-9's row and`);
        console.log(`  is still fixable by publishing the right one. L9-3 above proves the sentinel`);
        console.log(`  half cannot be entered at all (R14B1-11, 466); the reachable half is driven`);
        console.log(`  in audit/round31/deploy/H10_policy_lock.spec.ts, where H-10 goes red.`);
    });
});
