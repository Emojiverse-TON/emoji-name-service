// R17/authz B — THE THREE MATRICES R16 NEVER DREW.
//
// R16's authority sweep covered the registrar only. The collection holds seven
// staged slots and twenty opcodes; the item holds the transfer and the records;
// the resolver holds the zone's answers. Each gets the same treatment: every
// opcode x every principal class, against a state where the op WOULD succeed,
// storage-cell hash before and after.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, YEAR, legacyFees, drive, Row, printMatrix, num,
    register, wire, NAMES, R, N, V, regNameHash, uriSuffixCell, exitOf,
} from './_authz';

describe('R17-B · collection / item / resolver authority matrices', () => {
    it('B1 collection: 20 opcodes x 9 principals', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const mallory  = await bc.treasury('mallory');
        const alice    = await bc.treasury('alice');
        const colAdmin = await bc.treasury('coladmin');
        const succ     = await bc.treasury('csucc');
        const newMint  = await bc.treasury('newminter');
        const res2     = await bc.treasury('res2');

        await wire(s);
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        // split collection admin from registrar admin, then lock the handover so
        // every Set* STAGES (the interesting state) rather than applying instantly
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: N.changeAdminBody(colAdmin.address) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.lockHandoverBody() });
        // stage all five slots
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.setMinterBody(newMint.address) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.setResolverBody(res2.address) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'),
            body: N.setContentBody(N.offchainContentCell('https://x/c.json'), N.uriPrefixCell('https://x/i/')) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'),
            body: N.setRoyaltyBody({ numerator: 7, denominator: 100, destination: colAdmin.address }) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.changeAdminBody(succ.address) });
        bc.now! += N.COLLECTION_HANDOVER_TIMELOCK + 10;
        const snap = bc.snapshot();

        const principals: [string, Address][] = [
            ['stranger',  mallory.address],
            ['registrar', s.registrar],     // == minter
            ['colAdmin',  colAdmin.address],
            ['regAdmin',  s.admin.address],
            ['item',      item],
            ['resolver',  s.resolver],
            ['self',      s.collection],
            ['successor', succ.address],
            ['nameOwner', alice.address],
        ];

        const content = uriSuffixCell(NAMES.B);
        const hB = regNameHash(NAMES.B);
        // authority of SyncOwner is "the item this collection would deploy for index"
        const syncBody = beginCell().storeUint(0x4d92bb13, 32).storeUint(0, 64)
            .storeUint(h, 256).storeAddress(mallory.address).storeUint(1, 32).endCell();

        // 'legit' = the exact principal names that MAY pass
        const ops: [string, Cell, bigint, string[]][] = [
            ['Mint',            N.mintBody({ nameHash: hB, owner: mallory.address,
                                    expiresAt: bc.now! + YEAR, isReserved: false, emojiCount: 2,
                                    syncNonce: 1, individualContent: content }), GRAM('0.3'),
                                ['registrar', 'colAdmin']],
            ['UpdateExpiryReq', N.updateExpiryBody({ nameHash: h, newExpiresAt: bc.now! + 2 * YEAR, syncNonce: 1 }),
                                GRAM('0.3'), ['registrar', 'colAdmin']],
            ['SyncOwner',       syncBody, GRAM('0.3'), ['item']],
            ['AskRoyaltyParams', N.getRoyaltyParamsBody(), GRAM('0.2'), ['*']],
            ['ChangeAdmin',     N.changeAdminBody(mallory.address), GRAM('0.3'), ['colAdmin']],
            ['SetMinter',       N.setMinterBody(mallory.address), GRAM('0.3'), ['colAdmin']],
            ['AcceptAdmin',     N.acceptAdminBody(), GRAM('0.3'), ['successor']],
            ['CancelAdmin',     N.cancelAdminBody(), GRAM('0.3'), ['colAdmin']],
            ['ApplyMinter',     N.applyMinterBody(), GRAM('0.3'), ['*']],
            ['CancelMinter',    N.cancelMinterBody(), GRAM('0.3'), ['colAdmin']],
            ['LockHandover',    N.lockHandoverBody(), GRAM('0.3'), ['colAdmin']],
            ['SetResolver',     N.setResolverBody(mallory.address), GRAM('0.3'), ['colAdmin']],
            ['ApplyResolver',   N.applyResolverBody(), GRAM('0.3'), ['*']],
            ['CancelResolver',  N.cancelResolverBody(), GRAM('0.3'), ['colAdmin']],
            ['SetContent',      N.setContentBody(N.offchainContentCell('https://y/c.json'),
                                    N.uriPrefixCell('https://y/i/')), GRAM('0.3'), ['colAdmin']],
            ['ApplyContent',    N.applyContentBody(), GRAM('0.3'), ['*']],
            ['CancelContent',   N.cancelContentBody(), GRAM('0.3'), ['colAdmin']],
            ['SetRoyalty',      N.setRoyaltyBody({ numerator: 9, denominator: 100, destination: mallory.address }),
                                GRAM('0.3'), ['colAdmin']],
            ['ApplyRoyalty',    N.applyRoyaltyBody(), GRAM('0.3'), ['*']],
            ['CancelRoyalty',   N.cancelRoyaltyBody(), GRAM('0.3'), ['colAdmin']],
        ];
        expect(ops.length).toBe(20);

        const rows: Row[] = [];
        const surprises: string[] = [];
        for (const [name, body, value, legit] of ops) {
            for (const [pname, paddr] of principals) {
                await bc.loadFrom(snap);
                const d = await drive(bc, paddr, s.collection, value, body);
                rows.push({ op: name, principal: pname, exit: d.exit, changed: d.changed, kept: d.kept });
                const allowed = legit.includes('*') || legit.includes(pname);
                if (!allowed && (d.changed || d.exit === 0))
                    surprises.push(`${name} <- ${pname}: ACCEPTED (exit ${d.exit}, changed=${d.changed})`);
            }
        }
        printMatrix('collection: opcode x principal', rows, principals.map(p => p[0]));
        console.log('\n  SURPRISES:', surprises.length ? surprises : 'none');
        expect(surprises).toEqual([]);
    }, 600000);

    it('B2 item: 6 opcodes x 8 principals', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const mallory = await bc.treasury('mallory');
        const alice   = await bc.treasury('alice');
        const bob     = await bc.treasury('bob');
        await wire(s);
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        expect((await bc.runGetMethod(item, 'get_nft_data', [])).stackReader.readBoolean()).toBe(true);
        const snap = bc.snapshot();

        const principals: [string, Address][] = [
            ['stranger',   mallory.address],
            ['itemOwner',  alice.address],
            ['collection', s.collection],
            ['registrar',  s.registrar],
            ['regAdmin',   s.admin.address],
            ['resolver',   s.resolver],
            ['self',       item],
            ['siblingItm', s.itemAddr(regNameHash(NAMES.C))],
        ];

        const ops: [string, Cell, bigint, string[]][] = [
            ['AskTransfer',    N.transferBody({ newOwner: bob.address, responseDestination: bob.address,
                                   forwardAmount: 0n }), GRAM('0.3'), ['itemOwner']],
            ['AskStaticData',  N.getStaticDataBody(), GRAM('0.2'), ['*']],
            ['InitOrReassign', N.initOrReassignBody({ owner: mallory.address, expiresAt: bc.now! + YEAR,
                                   emojiCount: 2, syncNonce: 9, individualContent: uriSuffixCell(NAMES.A) }),
                               GRAM('0.3'), ['collection']],
            ['UpdateExpiry',   N.itemUpdateExpiryBody({ newExpiresAt: bc.now! + 5 * YEAR,
                                   authoritative: true, syncNonce: 1 }), GRAM('0.3'), ['collection']],
            ['ResyncOwner',    N.resyncOwnerBody(), GRAM('0.3'), ['*']],
            ['SetRecord',      N.itemSetRecordBody({ category: V.CATEGORY_WALLET,
                                   record: V.walletRecordCell(mallory.address) }), GRAM('0.3'), ['itemOwner']],
        ];

        const rows: Row[] = [];
        const surprises: string[] = [];
        for (const [name, body, value, legit] of ops) {
            for (const [pname, paddr] of principals) {
                await bc.loadFrom(snap);
                const d = await drive(bc, paddr, item, value, body);
                rows.push({ op: name, principal: pname, exit: d.exit, changed: d.changed, kept: d.kept });
                const allowed = legit.includes('*') || legit.includes(pname);
                if (!allowed && (d.changed || d.exit === 0))
                    surprises.push(`${name} <- ${pname}: ACCEPTED (exit ${d.exit}, changed=${d.changed})`);
            }
        }
        printMatrix('item: opcode x principal', rows, principals.map(p => p[0]));
        console.log('\n  SURPRISES:', surprises.length ? surprises : 'none');
        expect(surprises).toEqual([]);
    }, 600000);

    it('B3 resolver: 11 opcodes x 8 principals', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const mallory  = await bc.treasury('mallory');
        const alice    = await bc.treasury('alice');
        const resAdmin = await bc.treasury('resadmin');
        const succ     = await bc.treasury('rsucc');
        const newReg   = await bc.treasury('newreg');
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.addResolverBody(s.resolver) });
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        expect((await bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]))
            .stackReader.readAddressOpt()?.toString()).toBe(alice.address.toString());

        await s.admin.send({ to: s.resolver, value: GRAM('0.3'), body: V.resolverChangeAdminBody(resAdmin.address) });
        await resAdmin.send({ to: s.resolver, value: GRAM('0.3'), body: V.resolverLockHandoverBody() });
        await resAdmin.send({ to: s.resolver, value: GRAM('0.3'), body: V.setResolverRegistrarBody(newReg.address) });
        await resAdmin.send({ to: s.resolver, value: GRAM('0.3'), body: V.resolverChangeAdminBody(succ.address) });
        bc.now! += V.RESOLVER_HANDOVER_TIMELOCK + 10;
        const snap = bc.snapshot();

        const principals: [string, Address][] = [
            ['stranger',   mallory.address],
            ['registrar',  s.registrar],
            ['resAdmin',   resAdmin.address],
            ['regAdmin',   s.admin.address],
            ['collection', s.collection],
            ['item',       item],
            ['self',       s.resolver],
            ['nameOwner',  alice.address],
        ];

        const ops: [string, Cell, bigint, string[]][] = [
            ['SyncNameOwner',   V.syncNameOwnerBody({ labelHash: h, newOwner: mallory.address,
                                    expiresAt: bc.now! + YEAR }), GRAM('0.3'), ['registrar']],
            ['UpdateNameExpiry', V.updateNameExpiryBody({ labelHash: h, newExpiresAt: bc.now! + 5 * YEAR }),
                                GRAM('0.3'), ['registrar']],
            ['DeleteName',      V.deleteNameBody(h), GRAM('0.3'), ['registrar']],
            ['SetRecord',       V.setRecordBody({ labelHash: h, category: V.CATEGORY_WALLET,
                                    record: V.walletRecordCell(mallory.address) }), GRAM('0.3'), ['nameOwner']],
            ['ChangeAdmin',     V.resolverChangeAdminBody(mallory.address), GRAM('0.3'), ['resAdmin']],
            ['AcceptAdmin',     V.resolverAcceptAdminBody(), GRAM('0.3'), ['successor', 'stranger']],
            ['CancelAdmin',     V.resolverCancelAdminBody(), GRAM('0.3'), ['resAdmin']],
            ['ApplyRegistrar',  V.applyRegistrarBody(), GRAM('0.3'), ['*']],
            ['CancelRegistrar', V.cancelRegistrarBody(), GRAM('0.3'), ['resAdmin']],
            ['LockHandover',    V.resolverLockHandoverBody(), GRAM('0.3'), ['resAdmin']],
            ['SetRegistrar',    V.setResolverRegistrarBody(mallory.address), GRAM('0.3'), ['resAdmin']],
        ];
        expect(ops.length).toBe(11);

        const rows: Row[] = [];
        const surprises: string[] = [];
        for (const [name, body, value, legit] of ops) {
            for (const [pname, paddr] of principals) {
                await bc.loadFrom(snap);
                const d = await drive(bc, paddr, s.resolver, value, body);
                rows.push({ op: name, principal: pname, exit: d.exit, changed: d.changed, kept: d.kept });
                const allowed = legit.includes('*') || legit.includes(pname);
                if (!allowed && (d.changed || d.exit === 0))
                    surprises.push(`${name} <- ${pname}: ACCEPTED (exit ${d.exit}, changed=${d.changed})`);
            }
        }
        printMatrix('resolver: opcode x principal', rows, principals.map(p => p[0]));
        console.log('\n  SURPRISES:', surprises.length ? surprises : 'none');
        expect(surprises).toEqual([]);
    }, 600000);
});
