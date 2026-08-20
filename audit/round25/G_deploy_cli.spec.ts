// R25-B1 — THE DEPLOY CLI'S OWN STEP SELECTION, WHICH NOTHING TESTED.
//
// tests/R13LocalnetRehearsal.spec.ts drives `plan.wiring` in a loop, so it was
// green for the whole R24 cycle while scripts/deploy-localnet.ts hand-picked two
// of the three entries by label prefix and never sent `AnnounceMinter`. The plan
// was under test; the CLI was not. Every assertion here is about the CLI.
//
// Two halves:
//   1. a STATIC guard that the CLI cannot go back to hand-picking (the
//      tests/R10WireFormat.spec.ts pattern — parse the source, prove it matches);
//   2. a BEHAVIOURAL proof that the fixed selection reaches a live
//      nftCollection(), and that the old selection provably does not.
import { describe, it, expect } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { readFileSync } from 'fs';
import { buildDeployPlan, DeployPlan, planCost } from '../../scripts/deployPlan';

const CLI_SRC = readFileSync('scripts/deploy-localnet.ts', 'utf-8');
const code = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const PLAN_ADMIN = Address.parse('0:' + '11'.repeat(32));

// ---------------------------------------------------------------------------
// The CLI's selection logic, transcribed. If this drifts from the CLI the static
// guard below fails, so the transcription cannot silently rot.
// ---------------------------------------------------------------------------
function cliWiringDone(label: string, live: Address | null, pending: Address | null) {
    return label.startsWith('SetNftCollection') ? (live !== null || pending !== null)
         : label.startsWith('AnnounceMinter')   ? (live !== null)
         : false;
}

/** What the CLI sends, given the chain state it reads first. */
function cliSteps(plan: DeployPlan, live: Address | null, pending: Address | null) {
    const sent: string[] = [];
    for (const step of plan.wiring) {
        const name = step.label.split(/\s+/)[0];
        if (name === 'SetResolver') continue;          // sent separately, below
        if (cliWiringDone(step.label, live, pending)) continue;
        sent.push(name);
    }
    sent.push('SetResolver');                           // the separate send
    return sent;
}

async function deployAndWire(bc: Blockchain, admin: SandboxContract<TreasuryContract>,
                             plan: DeployPlan, send: string[]) {
    for (const d of plan.deploys)
        await admin.send({ to: d.address, value: d.value, body: beginCell().endCell(),
                           init: { code: d.code, data: d.data }, bounce: false });
    for (const name of send) {
        const step = plan.wiring.find(w => w.label.split(/\s+/)[0] === name);
        if (!step) throw new Error(`no wiring step named ${name}`);
        await admin.send({ to: step.to, value: step.value, body: step.body });
    }
}

const liveCollection = async (bc: Blockchain, reg: Address) =>
    (await bc.runGetMethod(reg, 'nftCollection')).stackReader.readAddressOpt();
const pendingCollection = async (bc: Blockchain, reg: Address) =>
    (await bc.runGetMethod(reg, 'pendingNftCollection')).stackReader.readAddressOpt();

async function rig() {
    const bc = await Blockchain.create();
    bc.now = 1_800_000_000;
    const admin = await bc.treasury('admin', { balance: toNano('1000') });
    const plan = buildDeployPlan({ admin: admin.address, signerPublicKey: Buffer.alloc(32, 7), code });
    return { bc, admin, plan };
}

describe('R25-B1 — scripts/deploy-localnet.ts step selection', () => {

    it('STATIC: the CLI does not hand-pick wiring entries by label any more', () => {
        // The exact defect: `.find(x => x.label.startsWith('SetNftCollection'))`.
        // Two such finds existed; `AnnounceMinter` had none, so it was never sent.
        const handPicks = [...CLI_SRC.matchAll(/\.find\(\s*\w+\s*=>\s*\w+\.label\.startsWith\(/g)];
        expect(handPicks.length,
            'the CLI is selecting wiring steps by label again — drive plan.wiring instead, ' +
            'or the next message added to the plan will silently never be sent'
        ).toBeLessThanOrEqual(1);   // SetResolver alone is sent separately, by design

        // and it must actually iterate the plan
        expect(CLI_SRC).toMatch(/for\s*\(\s*const\s+step\s+of\s+plan\.wiring\s*\)/);
        // and it must read BOTH sides of the R24-4 handshake before deciding
        expect(CLI_SRC).toContain("'nftCollection'");
        expect(CLI_SRC).toContain("'pendingNftCollection'");
        // and it must wait for the async promotion rather than assume it
        expect(CLI_SRC).toMatch(/waiting for ConfirmNftCollection/);
    });

    it('STATIC: the transcribed predicate above still matches the CLI source', () => {
        // Cheap structural check: the three arms and their conditions, in order.
        const block = CLI_SRC.slice(CLI_SRC.indexOf('const wiringDone'),
                                    CLI_SRC.indexOf('for (const step of plan.wiring)'));
        expect(block).toContain("label.startsWith('SetNftCollection')");
        expect(block).toContain('liveCol !== null || pendingCol !== null');
        expect(block).toContain("label.startsWith('AnnounceMinter')");
        expect(block).toContain('liveCol !== null');
    });

    it('STATIC: the default signer seed cannot reach a non-local endpoint (R25-B2)', () => {
        expect(CLI_SRC).toMatch(/LOCAL_ENDPOINT/);
        expect(CLI_SRC).toMatch(/refusing to deploy with the DEFAULT signer seed/);
        // and a real seed is never written to the summary
        expect(CLI_SRC).toMatch(/signerSeed:\s*usingDefaultSeed\s*\?\s*DEFAULT_SIGNER_SEED\s*:\s*undefined/);
        // the guard must accept the endpoints a Docker/WSL MyLocalTon actually uses
        const m = CLI_SRC.match(/const LOCAL_ENDPOINT = (\/.*\/i);/);
        expect(m, 'LOCAL_ENDPOINT regex not found').toBeTruthy();
        const re = eval(m![1]) as RegExp;
        for (const ok of ['http://localhost:8123/api/v2', 'http://127.0.0.1:8123/api/v2',
                          'http://host.docker.internal:8123/api/v2'])
            expect(re.test(ok), `${ok} must be treated as local`).toBe(true);
        for (const bad of ['https://toncenter.com/api/v2', 'https://mainnet.tonhubapi.com',
                           'http://localhost.evil.com/api/v2'])
            expect(re.test(bad), `${bad} must NOT be treated as local`).toBe(false);
    });

    it('BEHAVIOURAL: the OLD selection leaves nftCollection() null forever', async () => {
        const { bc, admin, plan } = await rig();
        // exactly what the CLI used to send: SetNftCollection + SetResolver
        await deployAndWire(bc, admin, plan, ['SetNftCollection', 'SetResolver']);

        const live = await liveCollection(bc, plan.registrar);
        const pending = await pendingCollection(bc, plan.registrar);
        console.log(`\n  OLD selection ->  nftCollection()=${live ?? 'null'}  pending=${pending ? 'set' : 'null'}`);

        expect(live, 'the old two-message wiring must NOT produce a live pointer').toBeNull();
        expect(pending?.equals(plan.collection)).toBe(true);

        // and re-running it changes nothing — which is why C-1's "re-run the deploy
        // script" remedy loops. Proving the loop, not just the first failure.
        await deployAndWire(bc, admin, plan, ['SetNftCollection', 'SetResolver']);
        expect(await liveCollection(bc, plan.registrar)).toBeNull();
        console.log('  OLD selection, re-run ->  still null (this is the loop C-1 sends you into)');
    });

    it('BEHAVIOURAL: the FIXED selection reaches a live nftCollection()', async () => {
        const { bc, admin, plan } = await rig();
        const steps = cliSteps(plan, null, null);
        expect(steps).toEqual(['SetNftCollection', 'AnnounceMinter', 'SetResolver']);

        await deployAndWire(bc, admin, plan, steps);

        const live = await liveCollection(bc, plan.registrar);
        const pending = await pendingCollection(bc, plan.registrar);
        console.log(`  FIXED selection ->  nftCollection()=${live?.toString()}\n  pending cleared: ${pending === null}`);

        expect(live).not.toBeNull();
        expect(live!.equals(plan.collection)).toBe(true);
        expect(pending, 'promotion must clear the staged slot').toBeNull();
    });

    it('BEHAVIOURAL: re-running after a partial run sends only what is missing', async () => {
        const { bc, admin, plan } = await rig();

        // run 1 dies after staging (node restarted, laptop closed, out of gas)
        await deployAndWire(bc, admin, plan, ['SetNftCollection']);
        const live1 = await liveCollection(bc, plan.registrar);
        const pend1 = await pendingCollection(bc, plan.registrar);

        // run 2: the CLI reads the chain first and picks up exactly where it stopped
        const steps2 = cliSteps(plan, live1, pend1);
        console.log(`  resume after stage  ->  sends ${JSON.stringify(steps2)}`);
        expect(steps2).toEqual(['AnnounceMinter', 'SetResolver']);
        await deployAndWire(bc, admin, plan, steps2);
        expect((await liveCollection(bc, plan.registrar))!.equals(plan.collection)).toBe(true);

        // run 3: fully wired — nothing but the idempotent SetResolver
        const steps3 = cliSteps(plan, await liveCollection(bc, plan.registrar),
                                      await pendingCollection(bc, plan.registrar));
        console.log(`  resume when wired   ->  sends ${JSON.stringify(steps3)}`);
        expect(steps3).toEqual(['SetResolver']);
    });

    it('the plan cost the runbook quotes is what the plan actually costs', async () => {
        const { plan } = await rig();
        const cost = planCost(plan);
        const need = cost + toNano('3');
        console.log(`\n  planCost = ${Number(cost) / 1e9} TON   deployer floor = ${Number(need) / 1e9} TON`);
        // the funding line in the Docker/WSL runbook is derived from this number
        expect(Number(need) / 1e9).toBeLessThanOrEqual(30);
        expect(Number(need) / 1e9).toBeGreaterThanOrEqual(25);
    });
});
