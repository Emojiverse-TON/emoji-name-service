/**
 * R31 / K — REGRESSION PIN: `SetResolver -> collection` (POINTING AT ITSELF)
 * IS THE LAUNCH STEP, AND IT MUST KEEP WORKING.
 *
 * =============================================================================
 * WHY THIS FILE EXISTS: IT CAUGHT A FIX THAT WOULD HAVE BRICKED THE LAUNCH.
 * =============================================================================
 *
 * R31-3 gave the collection and the resolver the registrar's ERR_SELF_REFERENCE
 * guard on their config-address setters. A first draft applied it to the
 * collection's `SetResolver` too, on the symmetry argument. This file was
 * written to attack that draft and refuted it outright. MEASURED against the
 * draft build (collection BA326B73CEAEC62B), which is why the file is kept:
 *
 *     deployPlan step "SetResolver -> collection (points at ITSELF)"
 *         -> exit 410, state NOT changed
 *     collection_resolver() stayed on the deployer's wallet
 *     escape 1 (LockHandover, stage, wait out the 48h timelock, permissionless
 *         ApplyResolver) -> the STAGE is refused, so there is nothing to apply
 *     escape 2 (bake it into the deploy storage) -> impossible: the collection
 *         address is contractAddress(0, {code, data}) and `data` would have to
 *         contain that address
 *     escape 3 (another writer of dns.resolver) -> none. `dns.resolver =` in
 *         contracts/emoji_nft_collection.tolk is written by SetResolver and by
 *         ApplyResolver, and the second only copies what the first stages.
 *
 * So `collection_resolver()` could NEVER have named the collection, for the life
 * of an immutable contract. The guard was removed and the contract now carries a
 * permanent "do not re-add it" note at emoji_nft_collection.tolk:1229.
 *
 * WHAT THE STEP IS FOR, so nobody re-adds the guard:
 *   scripts/deployPlan.ts — `label: 'SetResolver -> collection (points at
 *     ITSELF)', to: collection, body: setResolverBody(collection)`
 *   docs/LAUNCH_READINESS.md step 1 — "`SetResolver` -> collection, pointing it
 *     **at itself**. ... Preflight `D-2`."
 *   scripts/preflightCore.ts D-2 — severity `money`, i.e. FAIL on mainnet,
 *     remedy "Send setResolverBody(collection)".
 *   contracts/emoji_nft_collection.tolk R8-1 — "MyTonWallet zone.resolver — used
 *     BOTH as the dnsresolve target AND as `zone.resolver ===
 *     nft.collectionAddress`".
 *
 * The guards that DID ship are pinned elsewhere: collection ChangeAdmin /
 * SetMinter and resolver ChangeAdmin / SetRegistrar all throw 467, in
 * audit/round30/reread/P11_self_reference.spec.ts and
 * audit/round30/reread/F2_secondary_findings.spec.ts §R30-4.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address } from '@ton/core';
import { probe } from '../../round30/matrix/_probe';
import { W, world, GRAM, log, banner, TAG } from './_r31';
import { setResolverBody, applyResolverBody, lockHandoverBody,
         COLLECTION_HANDOVER_TIMELOCK } from '../../../wrappers/EmojiNft';

describe(`R31/K — the SetResolver launch step [${TAG}]`, () => {
    let w: W;
    beforeAll(async () => { banner(); w = await world(); }, 900_000);

    it('K1 — the exact deploy-plan message lands, and so does the staged path', async () => {
        const readResolver = async () =>
            (await w.bc.runGetMethod(w.collection, 'collection_resolver', [])).stackReader.readAddress();

        log('');
        log(`collection_resolver() as deployed: ${(await readResolver()).toString()}`);
        log(`  == admin (the deployer wallet)?  ${(await readResolver()).equals(w.admin.address)}`);
        expect((await readResolver()).equals(w.admin.address),
               'it ships pointing at the deployer — that is what step 1 exists to fix').toBe(true);

        // the deploy plan's message, verbatim
        const r = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.2'),
                                      body: setResolverBody(w.collection), bounce: false });
        log(`deployPlan step "SetResolver -> collection (points at ITSELF)": exit=${r.exit} `
          + `applied=${r.stateChanged}   (the withdrawn R31-3 draft measured exit=410 applied=false)`);
        log(`collection_resolver() after:       ${(await readResolver()).toString()}`);
        expect(r.exit, 'the documented launch step must be accepted').toBe(0);
        expect(r.stateChanged, 'and it must actually write').toBe(true);
        expect((await readResolver()).equals(w.collection),
               'collection_resolver() must name the collection — preflight D-2, R8-1').toBe(true);

        // and the POST-LockHandover path works too: stage behind the 48h
        // timelock, then anyone may Apply. That is the path an operator uses once
        // the bootstrap window has closed, and the draft guard killed it as well
        // (the stage was refused, so there was nothing to apply).
        await w.admin.send({ to: w.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        const st = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.2'),
                                       body: setResolverBody(w.collection), bounce: false });
        w.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 10;
        const ap = await probe(w.bc, { from: w.mallory.address, to: w.collection, value: GRAM('0.2'),
                                       body: applyResolverBody(), bounce: false });
        log(`staged path (LockHandover -> SetResolver -> permissionless Apply): `
          + `stage exit=${st.exit}, apply exit=${ap.exit}`);
        log(`collection_resolver() after:       ${(await readResolver()).toString()}`);
        expect(st.exit, 'staging self as the resolver is accepted').toBe(0);
        expect(ap.exit, 'and the permissionless apply completes it').toBe(0);
        expect((await readResolver()).equals(w.collection)).toBe(true);

        log('');
        log('NOTE — there is no escape route if this slot is ever guarded again:');
        log('  * baking it into the deploy storage is impossible — the collection');
        log('    address is contractAddress(0, {code, data}) and `data` would have');
        log('    to contain it;');
        log('  * `dns.resolver =` in contracts/emoji_nft_collection.tolk has exactly');
        log('    two writers, SetResolver and ApplyResolver, and the second only');
        log('    copies what the first stages.');
    }, 900_000);
});
