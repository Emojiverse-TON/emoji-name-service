// R30-reread F2. The secondary findings, each reproduced against the shipped
// bytecode. All are MINOR or INFO: none moves money or ownership without an
// admin key, and none is reachable by a stranger.
//
// R31 CLOSED R30-2 AND R30-4. Those two sections are now REGRESSION PINS —
// assertions inverted, the pre-fix measurement kept inline as the evidence the
// fix is measured against. R30-3, R30-5 and R30-6 are unchanged and still
// reproduce, so this file is still half finding-demonstration.
//
//   R30-2  FIXED IN R31. registrar `CancelAuction`: the body-shape guard WAS
//                 gated on `!isAdminCancel`, so the ADMIN walked into a bare
//                 exit 9 — the very shape R24-6b's own measurement lists as the
//                 defect it was fixing ("truncated body (96 bits) -> exit 9,
//                 whole 1 GRAM kept"). It fixed it for everyone except the
//                 sender the house rule says should get a LOUD throw, and exit 9
//                 is not loud. R31 hoisted the guard above `isAdminCancel` and
//                 made it unconditional. The admin's SEMANTIC refusals (429 no
//                 lot, 431 lot holds a bid) still throw — pinned in
//                 audit/round31/adversarial-registrar/S7_cancelauction.spec.ts.
//
//   R30-3  MINOR  R23-7 accepted `any_address` on `partnerBpsOf` / `referrerRate`
//                 so that `addr_none` would not underflow, on the stated premise
//                 that "`addr_none$00` ... is exactly what `pendingAdmin()`
//                 returns as its null". It is not: Tolk pushes a TVM NULL for a
//                 null `address?`. So the round-trip R23-7 was written to fix
//                 still faults — exit 7 (type check) instead of exit 9.
//
//   R30-4  FIXED IN R31. R17-9 / R17-20 gave the registrar's config addresses
//                 an ERR_SELF_REFERENCE guard. The collection's and the
//                 resolver's equivalents had only the `hash != 0` half, so
//                 `ChangeAdmin(self)` was accepted and left the contract
//                 PERMANENTLY UNADMINISTRABLE, and `SetMinter(self)` turned
//                 `AnnounceMinter` into a 543-transaction self-ping-pong. R31-3
//                 added `throw ERR_SELF_REFERENCE` (467, the registrar's own
//                 number for the identical predicate) to collection
//                 `ChangeAdmin` / `SetMinter` and resolver `ChangeAdmin` /
//                 `SetRegistrar`. The collection's `SetResolver` deliberately
//                 has NO such guard — `resolver == this collection` is the
//                 required launch wiring — see the long note at
//                 emoji_nft_collection.tolk:1229 and
//                 audit/round31/adversarial-item/K_setresolver_launch_break.spec.ts.
//
//   R30-5  INFO   `MIN_RECORD_BITS` (R23-9) is a LENGTH floor, not a TAG
//                 whitelist, so the harm it names — "a strict `Hashmap 256
//                 ^DNSRecord` unmarshal fails on the whole SET" — is still
//                 reachable with 16 bits of garbage. Owner-only, self-inflicted,
//                 reversible with `record: null`.
//
//   R30-6  INFO   the item refuses a masterchain TRANSFER destination (333,
//                 R9-5) and the MINT path accepts a masterchain owner.
import { describe, it, beforeAll, expect } from 'vitest';
import { Address, beginCell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, wireCollection, exitOf, rejectionReason,
} from '../../../tests/_fixture';
import { changeAdminBody, setMinterBody, setResolverBody, announceMinterBody,
         itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { resolverChangeAdminBody, catId } from '../../../wrappers/EmojiResolverV2';

const opq = (n: number) => beginCell().storeUint(n, 32).storeUint(0, 64).endCell();

describe('R30-2 · CancelAuction: the shape guard the admin no longer walks past', () => {
    let s: Stack;
    let stranger: SandboxContract<TreasuryContract>;
    beforeAll(async () => { s = await deployStack({}); stranger = await s.bc.treasury('f2str'); });

    // HISTORICAL MEASUREMENT, registrar B14FE09011DBA7E4 (pre-R31), 96-bit body,
    // bounce=false:
    //     stranger  exit 0, reason 468, 0.994... of 1 GRAM returned
    //     ADMIN     exit 9, 0 returned, registrar +1 GRAM   <- absorbed
    // Exit 9 is a bare cell-underflow: no error table names it, no front end can
    // translate it, and non-bounceable it takes the whole attachment.
    //
    // R31 hoisted the guard above `isAdminCancel` and dropped the `!isAdminCancel`
    // condition, so both senders now take the same door. On 429B0BC5A0DABB93 the
    // admin row measures exit 0, reason 468, 0.999460532 returned, registrar +0.
    it('BOTH the stranger and the ADMIN get 468 with the value back', async () => {
        const a = await stranger.send({ to: s.registrar, value: toNano('1'),
            body: opq(0x00000043), sendMode: 1, bounce: false } as any);
        expect(exitOf(a, s.registrar)).toBe(0);
        expect(rejectionReason(a, stranger.address)).toBe(468);

        const before = (await s.bc.getContract(s.registrar)).balance;
        const b = await s.admin.send({ to: s.registrar, value: toNano('1'),
            body: opq(0x00000043), sendMode: 1, bounce: false } as any);
        const after = (await s.bc.getContract(s.registrar)).balance;
        const returned = b.transactions.flatMap((t: any) => [...t.outMessages.values()])
            .filter((m: any) => m.info.dest?.toString() === s.admin.address.toString())
            .reduce((n: bigint, m: any) => n + (m.info.value?.coins ?? 0n), 0n);
        console.log(`ADMIN CancelAuction, 96-bit body, bounce=false: exit ${exitOf(b, s.registrar)}` +
                    `  reason ${rejectionReason(b, s.admin.address)}` +
                    `  returned ${returned}  registrar +${after - before}` +
                    `   (pre-R31: exit 9, returned 0, registrar +1 GRAM)`);
        expect(exitOf(b, s.registrar), 'no bare cell-underflow for the admin either').toBe(0);
        expect(rejectionReason(b, s.admin.address), 'ERR_BAD_BODY').toBe(468);
        expect(returned, 'the whole payment comes back').toBeGreaterThan(toNano('0.99'));
        expect(after - before, 'and the registrar keeps none of it').toBe(0n);
    }, 300_000);
});

describe('R30-3 · R23-7s round-trip still faults, on the shape the getter actually emits', () => {
    let s: Stack;
    beforeAll(async () => { s = await deployStack({ withCollection: false, withResolver: false }); });

    it('pendingAdmin() pushes a TVM null, not addr_none', async () => {
        const r = await s.bc.runGetMethod(s.registrar, 'pendingAdmin', []);
        console.log('pendingAdmin() slot type =', (r.stack[0] as any).type);
        expect((r.stack[0] as any).type).toBe('null');
    });

    it('feeding that null back into partnerBpsOf / referrerRate is exit 7', async () => {
        for (const m of ['partnerBpsOf', 'referrerRate']) {
            let got: any = 'no throw';
            try { await s.bc.runGetMethod(s.registrar, m, [{ type: 'null' } as any]); }
            catch (e: any) { got = e.exitCode ?? e.message; }
            console.log(`${m}(TVM null) -> ${got}`);
            expect(got).toBe(7);
        }
        // the arm R23-7 DID close still works
        const none = { type: 'slice', cell: beginCell().storeUint(0, 2).endCell() } as any;
        expect((await s.bc.runGetMethod(s.registrar, 'partnerBpsOf', [none])).exitCode).toBe(0);
    });

    it('the same null shape leaves every other optional-address getter (census)', async () => {
        const t = await deployStack({});
        await wireCollection(t as any);
        const rows: [Address, string, number][] = [
            [t.registrar, 'ownerOf', 0], [t.registrar, 'pendingAdmin', -1],
            [t.registrar, 'pendingNftCollection', -1], [t.registrar, 'auctionOf', 0],
            [t.collection, 'handover', -1], [t.collection, 'handover_dns', -1],
            [t.collection, 'collection_resolver', -1], [t.collection, 'handover_royalty', -1],
            [t.resolver, 'name_owner', 0], [t.resolver, 'handover', -1],
        ];
        for (const [addr, m, arg] of rows) {
            const r = await t.bc.runGetMethod(addr, m,
                arg >= 0 ? [{ type: 'int', value: 123n } as any] : []);
            const nulls = r.stack.filter((e: any) => e.type === 'null').length;
            console.log(`${m.padEnd(22)} -> ${JSON.stringify(r.stack.map((e: any) => e.type))}` +
                        (nulls ? `   (${nulls} TVM null slot(s))` : ''));
        }
    }, 300_000);
});

// R31-3 CLOSED THIS. Every assertion below is inverted from what it measured on
// collection 650EAADF5DFC425A / resolver 5313741FF4CCE412 (pre-R31):
//
//   collection ChangeAdmin(self)  exit 0, `handover()` == the collection itself,
//                                 and every subsequent admin op 401 — the
//                                 contract is unadministrable for ever
//   resolver   ChangeAdmin(self)  exit 0, same shape
//   collection SetMinter(self)    exit 0, and AnnounceMinter then ran 543
//                                 transactions of self-ping-pong
//
// All three now throw 467 (ERR_SELF_REFERENCE) — the registrar's own number for
// the identical predicate, so a front end that translates one door translates
// all of them.
describe('R30-4 · self-reference on the collection and resolver admin slots', () => {
    it('collection ChangeAdmin(self) is REFUSED 467 and the admin keeps the keys', async () => {
        const s = await deployStack({});
        await wireCollection(s as any);
        const r = await s.admin.send({ to: s.collection, value: toNano('0.2'),
            body: changeAdminBody(s.collection) });
        console.log(`collection ChangeAdmin(self) -> ${exitOf(r, s.collection)}`
                  + `  (pre-R31: 0, and the operator was locked out permanently)`);
        expect(exitOf(r, s.collection), 'ERR_SELF_REFERENCE').toBe(467);
        // the admin slot is untouched...
        const h = await s.bc.runGetMethod(s.collection, 'handover', []);
        expect((h.stack[0] as any).cell.beginParse().loadAddress().toString())
            .toBe(s.admin.address.toString());
        // ...and the operator can still drive every admin op. Pre-R31 each of
        // these answered 401 because the collection had made itself the admin.
        for (const [label, body] of [['SetMinter', setMinterBody(s.admin.address)],
                                     ['SetResolver', setResolverBody(s.admin.address)],
                                     ['ChangeAdmin', changeAdminBody(s.admin.address)]] as const) {
            const x = await s.admin.send({ to: s.collection, value: toNano('0.2'), body });
            console.log(`after the refusal: ${label.padEnd(12)} -> ${exitOf(x, s.collection)} (0, still admin)`);
            expect(exitOf(x, s.collection)).toBe(0);
        }
    }, 300_000);

    it('resolver ChangeAdmin(self) is REFUSED 467 too', async () => {
        const s = await deployStack({});
        const r = await s.admin.send({ to: s.resolver, value: toNano('0.2'),
            body: resolverChangeAdminBody(s.resolver) });
        console.log(`resolver ChangeAdmin(self) -> ${exitOf(r, s.resolver)}  (pre-R31: 0)`);
        expect(exitOf(r, s.resolver)).toBe(467);
    }, 300_000);

    it('collection SetMinter(self) is REFUSED 467, so AnnounceMinter cannot self-ping-pong', async () => {
        const s = await deployStack({});
        await wireCollection(s as any);
        const sm = await s.admin.send({ to: s.collection, value: toNano('0.2'),
            body: setMinterBody(s.collection) });
        expect(exitOf(sm, s.collection), 'ERR_SELF_REFERENCE').toBe(467);
        // the minter is still the registrar, so AnnounceMinter is one ordinary
        // hop. Pre-R31 this measured 543 transactions of the collection talking
        // to itself.
        const a = await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
        console.log('AnnounceMinter after the refusal:', a.transactions.length,
                    'transactions  (pre-R31, minter == self: 543)');
        expect(a.transactions.length).toBeLessThanOrEqual(8);
    }, 300_000);

    it('the registrar guards the identical shape (control)', async () => {
        const s = await deployStack({});
        const { setNftCollectionBody } = await import('../../../wrappers/EmojiRegistrarV4');
        const r = await s.admin.send({ to: s.registrar, value: toNano('0.2'),
            body: setNftCollectionBody(s.registrar) });
        expect(exitOf(r, s.registrar)).toBe(467);   // ERR_SELF_REFERENCE
    }, 300_000);
});
