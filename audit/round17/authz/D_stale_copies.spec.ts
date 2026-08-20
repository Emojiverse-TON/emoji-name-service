// R17/authz D — ZELLIC 3.1: A CHILD HOLDING A STALE COPY OF THE AUTHORISATION SET.
//
// "You cannot pull data from another contract — any local copy is stale."
// Six places in this system store an address or a policy value that a DIFFERENT
// contract's admin can change. Wave-1 B1/B2 characterised `minter`. This sweeps
// the rest, and in particular the pair with TWO INDEPENDENT ADMINS:
//   registrar.cfg.resolvers[]  written by the REGISTRAR admin
//   resolver.registrar         written by the RESOLVER admin
// Neither contract can observe the other's value, and the registrar's fan-out is
// fire-and-forget.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, GRAM, YEAR, legacyFees, drive, sendFrom, num, bal, g,
    register, wire, NAMES, R, N, V, regNameHash, uriSuffixCell, attest, ATT_PURPOSE,
    sigUntil, exitOf, exitOrRefusal, Labels, printSends, phasesOf,
} from './_authz';

async function resolverOwner(bc: any, res: Address, h: bigint): Promise<string> {
    const r = await bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: h } as any]);
    const a = r.stackReader.readAddressOpt();
    return a ? a.toString() : 'null';
}

describe('R17-D · stale authority copies', () => {

    it('D1 resolver.registrar rotated by the RESOLVER admin: the zone silently freezes', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const bob   = await bc.treasury('bob');
        const resAdmin = await bc.treasury('resadmin');
        const other = await bc.treasury('otherreg');
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.addResolverBody(s.resolver) });
        // hand the resolver to its own operator (the documented v5-migration shape)
        await s.admin.send({ to: s.resolver, value: GRAM('0.3'), body: V.resolverChangeAdminBody(resAdmin.address) });

        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        console.log('  resolver owner after registration:',
            (await resolverOwner(bc, s.resolver, h)) === alice.address.toString() ? 'alice' : '??');
        expect(await resolverOwner(bc, s.resolver, h)).toBe(alice.address.toString());

        // The resolver admin repoints `registrar`. handoverLocked was never pulled,
        // so this is INSTANT — no timelock, no notice to the registrar.
        const d = await drive(bc, resAdmin.address, s.resolver, GRAM('0.3'),
            V.setResolverRegistrarBody(other.address));
        console.log(`  resolver SetRegistrar(other) exit ${d.exit} changed=${d.changed} (instant: handoverLocked=false)`);
        expect(d.exit).toBe(0);

        // registrar still believes it is the resolver's registrar
        const stillListed = await num(bc, s.registrar, 'resolverCount');
        console.log('  registrar resolverCount (its stale copy):', stillListed.toString());

        // alice sells the NFT. registrar -> resolver fan-out is fire-and-forget.
        const L = new Labels().add(s.registrar, 'registrar').add(s.collection, 'collection')
            .add(s.resolver, 'resolver').add(item, 'item').add(alice.address, 'alice').add(bob.address, 'bob');
        const tr = await alice.send({ to: item, value: GRAM('0.6'),
            body: N.transferBody({ newOwner: bob.address, responseDestination: bob.address, forwardAmount: 0n }) });
        printSends('transfer fan-out', tr, L);
        console.log('  resolver exit on the sync:', exitOf(tr, s.resolver));
        console.log('  registrar exit             :', exitOf(tr, s.registrar));
        const regOwner = (await bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress();
        console.log('  registry owner  :', regOwner.toString() === bob.address.toString() ? 'bob' : 'alice');
        const ro = await resolverOwner(bc, s.resolver, h);
        console.log('  RESOLVER answers:', ro === alice.address.toString() ? 'alice (STALE)' : 'bob');
        expect(regOwner.toString()).toBe(bob.address.toString());
        expect(ro).toBe(alice.address.toString());       // the seller, forever
        // and the registrar's own transaction reported success
        expect(exitOf(tr, s.registrar)).toBe(0);
    }, 300000);

    it('D2 RemoveResolver leaves a live resolver serving stale answers with no eviction op', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const bob   = await bc.treasury('bob');
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.addResolverBody(s.resolver) });
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        expect(await resolverOwner(bc, s.resolver, h)).toBe(alice.address.toString());
        const rem = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.removeResolverBody(s.resolver));
        console.log('  RemoveResolver exit', rem.exit, 'resolverCount now',
            (await num(bc, s.registrar, 'resolverCount')).toString());
        await alice.send({ to: item, value: GRAM('0.6'),
            body: N.transferBody({ newOwner: bob.address, responseDestination: bob.address, forwardAmount: 0n }) });
        const ro = await resolverOwner(bc, s.resolver, h);
        console.log('  after the sale the de-registered resolver still answers:',
            ro === alice.address.toString() ? 'alice (STALE, and still live on chain)' : ro);
        expect(ro).toBe(alice.address.toString());
        console.log('  there is no op that clears a resolver the registrar has forgotten:');
        console.log('  DeleteName is registrar-gated and the registrar no longer sends to it.');
    }, 300000);

    it('D3 normalizationPolicyHash: changing it kills every in-flight attestation', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNormalizationPolicyBody(0x1111n) });
        const h = regNameHash(NAMES.A), c = uriSuffixCell(NAMES.A), salt = 7n;
        // the signer quotes the CURRENT policy, exactly as documented
        const sig = attest(h, 2, c, s.signer.secretKey, sigUntil(bc), s.registrar, alice.address, 0x1111n, ATT_PURPOSE.reveal);
        await alice.send({ to: s.registrar, value: GRAM('0.15'),
            body: R.commitBody(R.commitmentHash(h, salt, alice.address)) });
        bc.now! += 120;
        // admin rotates the policy while the user's reveal is in flight
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNormalizationPolicyBody(0x2222n) });
        const price = await num(bc, s.registrar, 'priceRegister', [2, 1]);
        const res = await alice.send({ to: s.registrar, value: price + GRAM('2'),
            body: R.revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: sigUntil(bc), newOwner: alice.address, name: NAMES.A,
                content: c, signature: sig }) });
        console.log('  reveal with an attestation signed one block earlier:',
            'verdict', exitOrRefusal(res, s.registrar));
        expect(exitOrRefusal(res, s.registrar)).not.toBe(0);
        console.log('  (intended per V7-29 — recorded here as the blast radius of one instant,');
        console.log('   un-timelocked admin write: EVERY outstanding signature dies at once.)');
    }, 300000);

    it('D4 the full stale-copy inventory, with the window each one opens', async () => {
        // documentary: one place per row, measured where measurable elsewhere.
        const rows = [
            ['registrar.cfg.nftCollection', 'registrar admin', 'collection.minter (collection admin)',
             'mints 402 at the collection, registrar exit 0, NoBounce  (wave-1 B1)'],
            ['collection.minter',            'collection admin, 48h staged', 'registrar address',
             'the registrar keeps minting into a collection that refuses it'],
            ['collection.itemCode',          'nobody — no setter',           'item code hash',
             'immutable; item addresses cannot move'],
            ['item.collection',              'nobody — fixed in state-init', 'collection address',
             'immutable'],
            ['registrar.cfg.resolvers[]',    'registrar admin',              'resolver.registrar (RESOLVER admin)',
             'D1: fan-out 402, registrar exit 0, resolver answers the SELLER forever'],
            ['resolver.registrar',           'resolver admin, instant until LockHandover',
             'registrar address',            'D1'],
            ['registrar.cfg.feeDestination', 'registrar admin, instant',     '-- single writer --',
             'no divergence, but C4: a sibling contract strands the treasury'],
            ['registrar.cfg.signerPublicKey','staged behind adminTimelock',  'the signer\'s key holder',
             'ApplySigner is permissionless; old signatures die at the apply'],
            ['prices.normalizationPolicyHash','registrar admin, instant',    'the off-chain signer',
             'D3: every outstanding attestation dies in the same block'],
            ['auction.policyHash',           'snapshot at StartAuction',     'prices.normalizationPolicyHash',
             'deliberate (R14-5): settle stays permissionless across a policy change'],
            ['item.expiresAt',               'registrar (via collection) AND collection admin',
             'registrar names[].expiresAt',  'C7: admin can inflate it; extend-only, no pull-back'],
            ['item.syncNonce / names.syncNonce', 'registrar on every owner write', 'F-12 anchor',
             'nonce 0 from an admin Mint is permanently un-relayable (wave-1 B2)'],
        ];
        console.log('\n  === stale-copy inventory ===');
        console.log('  field                              | written by                          | shadows                              | window');
        for (const r of rows)
            console.log(`  ${r[0].padEnd(34)} | ${r[1].padEnd(35)} | ${r[2].padEnd(36)} | ${r[3]}`);
        expect(rows.length).toBe(12);
    });
});
