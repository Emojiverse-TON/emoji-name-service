// R30-reread P13. `emoji_resolver_v2.tolk` SyncNameOwner calls `prev.loadValue()`
// THREE TIMES on one `MapLookupResult`. If `loadValue` consumed the held slice,
// the second and third reads would return garbage and `recordCount` would drift
// from `records`. The stdlib says `MapLookupResult` holds a `slice?` and
// `loadValue` is `@pure` taking `self` by value — slices are value types in Tolk
// — so it should be idempotent. Prove it on the shipped bytecode.
import { describe, it, expect, beforeAll } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, contractAddress, toNano } from '@ton/core';
import { RES_CODE, GRAM, exitOf, regNameHash } from '../../../tests/_fixture';
import { resolverStorageCell, syncNameOwnerBody, setRecordBody, catId } from '../../../wrappers/EmojiResolverV2';

describe('R30 P13 — the resolver triple loadValue()', () => {
    let bc: Blockchain, admin: SandboxContract<TreasuryContract>,
        reg: SandboxContract<TreasuryContract>, owner: SandboxContract<TreasuryContract>,
        other: SandboxContract<TreasuryContract>, resolver: Address;
    const NAME = '\u{1F680}\u{1F319}';
    const H = regNameHash(NAME);
    beforeAll(async () => {
        bc = await Blockchain.create(); bc.now = 1800000000;
        admin = await bc.treasury('p13a'); reg = await bc.treasury('p13r');
        owner = await bc.treasury('p13o'); other = await bc.treasury('p13x');
        const st = resolverStorageCell({ admin: admin.address, registrar: reg.address });
        resolver = contractAddress(0, { code: RES_CODE(), data: st });
        await bc.sendMessage(internal({ from: admin.address, to: resolver, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: st } }));
    });

    const rec = (a: Address) => beginCell().storeUint(0x9fd3, 16).storeUint(0, 8)
        .storeAddress(a).storeUint(0, 8).endCell();
    const term = async () => {
        const r = await bc.runGetMethod(resolver, 'name_term', [{ type: 'int', value: H } as any]);
        return { expiresAt: (r.stack[0] as any).value as bigint, live: (r.stack[1] as any).value };
    };
    const hasRecords = async () => {
        // the resolver's own shape: "<label>\0" (a bare "\0" short-circuits to (8,null))
        const b = beginCell();
        for (const x of Buffer.from(NAME, 'utf8')) b.storeUint(x, 8);
        b.storeUint(0, 8);
        const sub = b.endCell();
        const r = await bc.runGetMethod(resolver, 'dnsresolve',
            [{ type: 'slice', cell: sub } as any, { type: 'int', value: 0n } as any]);
        return (r.stack[1] as any).type;
    };

    it('same-owner re-sync preserves records AND the count across 8 writes', async () => {
        const t0 = 1800000000 + 31536000;
        await reg.send({ to: resolver, value: toNano('0.2'),
            body: syncNameOwnerBody({ labelHash: H, newOwner: owner.address, expiresAt: t0 }) });
        // fill all 8 category slots
        const cats = ['wallet', 'site', 'storage', 'dns_next_resolver_x', 'a', 'b', 'c', 'd'];
        for (const c of cats) {
            const w = await owner.send({ to: resolver, value: toNano('0.3'),
                body: setRecordBody({ labelHash: H, category: catId(c), record: rec(owner.address) }) });
            expect(exitOf(w, resolver), c).toBe(0);
        }
        // a 9th must be refused (407) — this proves recordCount reached 8
        const ninth = await owner.send({ to: resolver, value: toNano('0.3'),
            body: setRecordBody({ labelHash: H, category: catId('e'), record: rec(owner.address) }) });
        console.log('9th category ->', exitOf(ninth, resolver), '(407 = ERR_TOO_MANY_RECORDS)');
        expect(exitOf(ninth, resolver)).toBe(407);

        // SAME-OWNER re-sync with an EXTENDED term: records and count must survive
        const s2 = await reg.send({ to: resolver, value: toNano('0.2'),
            body: syncNameOwnerBody({ labelHash: H, newOwner: owner.address, expiresAt: t0 + 1000 }) });
        console.log('same-owner re-sync ->', exitOf(s2, resolver), 'term', await term(),
                    'records', await hasRecords());
        expect(exitOf(s2, resolver)).toBe(0);
        expect(await hasRecords()).toBe('cell');
        // and the count really did survive: a 9th is STILL refused
        const ninth2 = await owner.send({ to: resolver, value: toNano('0.3'),
            body: setRecordBody({ labelHash: H, category: catId('e'), record: rec(owner.address) }) });
        console.log('9th after re-sync ->', exitOf(ninth2, resolver), '(407 means recordCount survived as 8)');
        expect(exitOf(ninth2, resolver)).toBe(407);

        // R23-12: a SHORTER term from the same owner must be refused
        const back = await reg.send({ to: resolver, value: toNano('0.2'),
            body: syncNameOwnerBody({ labelHash: H, newOwner: owner.address, expiresAt: t0 - 1 }) });
        console.log('same-owner SHORTEN ->', exitOf(back, resolver), '(408 = ERR_EXPIRY_NOT_EXTEND)');
        expect(exitOf(back, resolver)).toBe(408);

        // a real owner change wipes and resets
        const s3 = await reg.send({ to: resolver, value: toNano('0.2'),
            body: syncNameOwnerBody({ labelHash: H, newOwner: other.address, expiresAt: t0 - 100 }) });
        console.log('owner CHANGE (shorter term is allowed) ->', exitOf(s3, resolver),
                    'records', await hasRecords());
        expect(exitOf(s3, resolver)).toBe(0);
        expect(await hasRecords()).toBe('null');
        // and the new owner gets a clean 8 slots
        for (const c of cats) {
            const w = await other.send({ to: resolver, value: toNano('0.3'),
                body: setRecordBody({ labelHash: H, category: catId(c), record: rec(other.address) }) });
            expect(exitOf(w, resolver), 'new owner ' + c).toBe(0);
        }
        console.log('new owner wrote all 8 categories: recordCount was correctly reset to 0');
    }, 300_000);
});
