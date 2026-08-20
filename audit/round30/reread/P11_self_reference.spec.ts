// R30 P11 — self-reference on the collection/resolver config slots.
//
// FIXED IN R31-3, AND THIS FILE IS NOW THE REGRESSION PIN. What it measured on
// collection 650EAADF5DFC425A / resolver 5313741FF4CCE412 (pre-R31):
//
//   collection ChangeAdmin(self)  -> exit 0, `handover()` returns ITSELF, and
//                                    LockHandover from the real operator then
//                                    answers 401. Permanently unadministrable.
//   resolver   ChangeAdmin(self)  -> exit 0, same shape.
//   collection SetResolver(self)  -> exit 0.
//
// The first two are the defect and now throw 467 (ERR_SELF_REFERENCE, the
// registrar's number for the identical predicate since R17-9/R17-20).
//
// THE THIRD IS NOT A DEFECT AND MUST STAY ACCEPTED. `resolver == this
// collection` is the DOCUMENTED, MANDATORY launch wiring: scripts/deployPlan.ts
// sends `setResolverBody(collection)` labelled "points at ITSELF",
// docs/LAUNCH_READINESS.md step 1 says so, preflight D-2 FAILs on mainnet if it
// is anything else, and R8-1 is the reason — MyTonWallet reads `zone.resolver`
// both as the dnsresolve target and as `zone.resolver === nft.collectionAddress`.
// A guard WAS written there during R31 and measured: SetResolver returned 410,
// `collection_resolver()` stayed on the deployer's wallet, and `dns.resolver` has
// no second writer, so the launch step would have been bricked permanently on an
// immutable contract. It was removed. See the long note at
// contracts/emoji_nft_collection.tolk:1229 and
// audit/round31/adversarial-item/K_setresolver_launch_break.spec.ts.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import { deployStack, wireCollection, exitOf } from '../../../tests/_fixture';
import { changeAdminBody, setResolverBody, lockHandoverBody } from '../../../wrappers/EmojiNft';
import { resolverChangeAdminBody } from '../../../wrappers/EmojiResolverV2';

describe('R30 P11 — self-reference on the collection/resolver admin slots', () => {
    it('collection ChangeAdmin(self) is REFUSED 467 and the admin keeps the keys', async () => {
        const s = await deployStack({});
        await wireCollection(s as any);
        const r = await s.admin.send({ to: s.collection, value: toNano('0.2'),
            body: changeAdminBody(s.collection) });
        console.log('collection ChangeAdmin(self) exit', exitOf(r, s.collection),
                    '(pre-R31: 0)');
        const h = await s.bc.runGetMethod(s.collection, 'handover', []);
        const admin = (h.stack[0] as any).cell.beginParse().loadAddress().toString();
        console.log('collection admin is still:', admin === s.admin.address.toString()
            ? 'THE OPERATOR' : admin);
        // and the operator can still drive the admin ops. Pre-R31 this answered
        // 401, because the collection had made itself the admin.
        const after = await s.admin.send({ to: s.collection, value: toNano('0.2'),
            body: lockHandoverBody() });
        console.log('LockHandover from the operator ->', exitOf(after, s.collection),
                    '(0 = still in control; pre-R31 it was 401)');
        expect(exitOf(r, s.collection), 'ERR_SELF_REFERENCE').toBe(467);
        expect(admin).toBe(s.admin.address.toString());
        expect(exitOf(after, s.collection)).toBe(0);
    }, 300_000);

    it('resolver ChangeAdmin(self) — same shape, same 467', async () => {
        const s = await deployStack({});
        const r = await s.admin.send({ to: s.resolver, value: toNano('0.2'),
            body: resolverChangeAdminBody(s.resolver) });
        const h = await s.bc.runGetMethod(s.resolver, 'handover', []);
        const admin = (h.stack[0] as any).cell.beginParse().loadAddress().toString();
        console.log('resolver ChangeAdmin(self) exit', exitOf(r, s.resolver),
                    '(pre-R31: 0)  admin still:',
                    admin === s.admin.address.toString() ? 'THE OPERATOR' : admin);
        expect(exitOf(r, s.resolver)).toBe(467);
        expect(admin).toBe(s.admin.address.toString());
    }, 300_000);

    it('collection SetResolver(self) is STILL accepted — it is the launch wiring', async () => {
        const s = await deployStack({});
        const r = await s.admin.send({ to: s.collection, value: toNano('0.2'),
            body: setResolverBody(s.collection) });
        const got = (await s.bc.runGetMethod(s.collection, 'collection_resolver', []))
            .stackReader.readAddress();
        console.log('collection SetResolver(self) exit', exitOf(r, s.collection),
                    ' collection_resolver() ->',
                    got.equals(s.collection) ? 'THE COLLECTION (correct)' : got.toString());
        expect(exitOf(r, s.collection), 'R31-3 must NOT guard this slot').toBe(0);
        expect(got.equals(s.collection), 'the deploy plan depends on this').toBe(true);
    }, 300_000);
});
