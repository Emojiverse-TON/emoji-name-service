// R17-OFFCHAIN-F. THE 31 PREFLIGHT CHECKS: NAME vs BEHAVIOUR.
//
// Runs scripts/preflightCore.ts against a sandbox deploy (the same path
// scripts/preflight-check.ts runs against a node), prints every check, and then
// probes the ones whose LABEL claims more than the code does.
import { describe, it, expect } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import { buildDeployPlan, DeployPlan, Artifact } from '../../../scripts/deployPlan';
import { preflight, formatPreflight, PROBE_LABEL } from '../../../scripts/preflightCore';
import { setAttestationClock } from '../../../wrappers/EmojiRegistrarV4';
import {
    setFeeDestinationBody, lockPricesBody, lockImportsBody, setNftCollectionBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { lockHandoverBody, setResolverBody } from '../../../wrappers/EmojiNft';
import { encodeUriSuffix } from '../../../wrappers/EmojiRegistrarV4';

const code = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const ZERO = new Address(0, Buffer.alloc(32, 0));

async function rig(planOverrides: any = {}) {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('1000000') });
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const plan = buildDeployPlan({ admin: admin.address, signerPublicKey: signer.publicKey,
                                   code: code as any, ...planOverrides });
    for (const d of plan.deploys) {
        await bc.sendMessage(internal({ from: admin.address, to: d.address, value: d.value,
            body: beginCell().endCell(), stateInit: { code: d.code, data: d.data } }));
    }
    for (const w of plan.wiring) {
        await admin.send({ to: w.to, value: w.value, body: w.body });
    }
    return { bc, admin, plan, signer };
}

describe('R17-OC-F — preflight check name vs behaviour', () => {
    it('the full table on a clean deploy', async () => {
        const r = await rig();
        const res = await preflight(a => r.bc.provider(a), r.plan);
        console.log('\n' + formatPreflight(res));
        console.log('\n  total checks:', res.checks.length);
        const bySev: Record<string, number> = {};
        for (const c of res.checks) bySev[c.severity] = (bySev[c.severity] ?? 0) + 1;
        console.log('  by severity :', JSON.stringify(bySev));
        console.log('\n  plan.codeHashes has', Object.keys(r.plan.codeHashes).length,
                    'artifacts:', Object.keys(r.plan.codeHashes).join(', '));
        console.log('  code-hash checks present: B-1 (registrar), B-2 (collection).');
        console.log('  NO check reads emoji_nft_item or emoji_resolver_v2 code hash.');
        console.log('  shortHash() truncates to', r.plan.codeHashes.emoji_registrar_v4.length,
                    'hex chars =', r.plan.codeHashes.emoji_registrar_v4.length * 4, 'bits of the 256-bit hash.');
        expect(res.checks.length).toBe(31);
    });

    it('a CORRECTLY HARDENED mainnet deployment does not report 31/31', async () => {
        const r = await rig();
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'), body: lockPricesBody() });
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'), body: lockImportsBody() });
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: lockHandoverBody() });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        const notOk = res.checks.filter(c => !c.ok);
        console.log('\n  after LockPrices + LockImports + LockHandover (the mainnet end state):');
        for (const c of notOk) console.log(`    ${c.severity.padEnd(5)} ${c.id}  ${c.label}   [${c.detail}]`);
        console.log(`  summary line would read: ${res.checks.filter(c => c.ok).length}/${res.checks.length} checks passed`);
        console.log('  C-5 and H-4 are named for the PRE-LAUNCH state and go red at launch.');
        expect(notOk.map(c => c.id).sort()).toEqual(['C-5', 'H-4']);
    });

    it('H-8 / C-6 / I-1 are equality-against-the-plan only: a zero address is blessed', async () => {
        const r = await rig();
        // the realistic slip: an env var resolved to the zero address in BOTH the
        // plan and the deploy, so chain and plan agree.
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'), body: setFeeDestinationBody(ZERO) });
        const planWithZero = { ...r.plan, config: { ...r.plan.config,
            feeDestination: ZERO.toString({ bounceable: true, urlSafe: true }) } } as DeployPlan;
        const res = await preflight(a => r.bc.provider(a), planWithZero);
        const h8 = res.checks.find(c => c.id === 'H-8')!;
        console.log('\n  feeDestination on chain =', h8.detail);
        console.log('  H-8 ok =', h8.ok, ' severity =', h8.severity);
        console.log('  WithdrawFees then sends the whole treasury there, NoBounce + IGNORE_ERRORS.');
        console.log('  Failing checks:', res.failed.map(c => c.id).join(', ') || '(none)');
        expect(h8.ok).toBe(true);
    });

    it('D-2 never sends a query, despite "names an address queries actually reach"', async () => {
        const r = await rig();
        // point the getter at a MASTERCHAIN address queries can never reach from
        // basechain, then at the collection again.
        const mc = new Address(-1, Buffer.alloc(32, 7));
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: setResolverBody(mc) });
        const bad = await preflight(a => r.bc.provider(a), r.plan);
        const d2bad = bad.checks.find(c => c.id === 'D-2')!;
        console.log('\n  collection_resolver = masterchain addr -> D-2 ok =', d2bad.ok, '(warn)');
        await r.admin.send({ to: r.plan.collection, value: toNano('0.2'), body: setResolverBody(r.plan.collection) });
        const good = await preflight(a => r.bc.provider(a), r.plan);
        console.log('  collection_resolver = collection       -> D-2 ok =',
                    good.checks.find(c => c.id === 'D-2')!.ok);
        console.log('  the check is `pointedResolver.equals(plan.collection)`. No dnsresolve is sent to it.');
        console.log('  F-1..F-3 (which DO send queries) are separate and pass/fail independently.');
    });

    it('I-2 uses the RAW label, so an encodeUriSuffix drift is invisible to it', async () => {
        console.log('\n  PROBE_LABEL          =', JSON.stringify(PROBE_LABEL));
        console.log('  encodeUriSuffix()    =', JSON.stringify(encodeUriSuffix(PROBE_LABEL).toString('utf8')));
        console.log('  identical            =', encodeUriSuffix(PROBE_LABEL).toString('utf8') === PROBE_LABEL);
        console.log('  I-2 builds its probe suffix with Buffer.from(PROBE_LABEL) directly');
        console.log('  (preflightCore.ts:478), so the encoder is never exercised.');
        expect(encodeUriSuffix(PROBE_LABEL).toString('utf8')).toBe(PROBE_LABEL);
    });

    it('what is NOT checked at all', async () => {
        const r = await rig();
        const res = await preflight(a => r.bc.provider(a), r.plan);
        const labels = res.checks.map(c => c.label.toLowerCase());
        const missing = [
            ['item code hash', /item code hash/],
            ['resolver contract alive', /resolver.*(active|alive)/],
            ['registrar balance covers the rent reserve', /rent|reserve|freebalance/],
            ['registrar/collection workchain is basechain', /workchain/],
            ['version() self-report', /version/],
            ['no auction is live', /auction/],
            ['totalNames', /totalnames/],
            ['signer key is not the test seed', /test seed|weak/],
            ['normalizationPolicy() is published/locked', /normalizationpolicy|policy/],
            ['permanentPrice is inside the contract bounds', /bounds/],
        ] as const;
        console.log('\n  checks whose subject never appears in any of the 31 labels:');
        for (const [what, re] of missing) {
            if (!labels.some(l => re.test(l))) console.log('    -', what);
        }
        console.log('\n  full label list:');
        for (const c of res.checks) console.log(`    ${c.id.padEnd(4)} [${c.severity.padEnd(4)}] ${c.label}`);
    });
});
