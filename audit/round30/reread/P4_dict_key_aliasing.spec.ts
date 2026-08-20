// R30-reread P4. Does `map<uint256, V>.get(k)` ALIAS a negative stack integer
// onto its two's-complement 256-bit twin?
//
// R21-3 refused to mask `get_nft_address_by_index` for exactly this reason —
// "it would answer a different question silently, and map -1 and 2^256-1 onto
// the same item" — and guarded that ONE method with 479. Thirteen keyed getters
// on the registrar and two on the resolver take the same shape and were not
// guarded; P3 showed they all return exit 0 rather than faulting, which is only
// safe if a miss is a miss. Prove what a HIT does.
//
// The resolver is the cheap instrument: its `names` key is a plain message field,
// so an entry can be written under 2^256-1 directly, with a treasury standing in
// for the registrar.
import { describe, it, beforeAll, expect } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { RES_CODE, ITEM_CODE, COL_CODE, GRAM } from '../../../tests/_fixture';
import { resolverStorageCell, syncNameOwnerBody, setRecordBody, catId } from '../../../wrappers/EmojiResolverV2';

const MAX256 = (1n << 256n) - 1n;

describe('R30 P4 — uint256 dict keys and negative get-method arguments', () => {
    let bc: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let fakeRegistrar: SandboxContract<TreasuryContract>;
    let owner: SandboxContract<TreasuryContract>;
    let resolver: Address;

    beforeAll(async () => {
        bc = await Blockchain.create();
        bc.now = 1800000000;
        admin = await bc.treasury('p4admin');
        fakeRegistrar = await bc.treasury('p4reg');
        owner = await bc.treasury('p4owner');
        const st = resolverStorageCell({ admin: admin.address, registrar: fakeRegistrar.address });
        resolver = contractAddress(0, { code: RES_CODE(), data: st });
        await bc.sendMessage(internal({
            from: admin.address, to: resolver, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: st },
        }));
    });

    it('writes a name under labelHash = 2^256-1 and asks for it as -1', async () => {
        const r = await fakeRegistrar.send({
            to: resolver, value: toNano('0.2'),
            body: syncNameOwnerBody({ labelHash: MAX256, newOwner: owner.address, expiresAt: 0 }),
        });
        // sanity: the entry exists under its real key
        const hit = await bc.runGetMethod(resolver, 'name_owner', [{ type: 'int', value: MAX256 } as any]);
        console.log('name_owner(2^256-1) stack:', hit.stack.map((e: any) => e.type));
        expect((hit.stack[0] as any).type).toBe('slice');

        const asNeg = await bc.runGetMethod(resolver, 'name_owner', [{ type: 'int', value: -1n } as any]);
        console.log('name_owner(-1)       stack:', asNeg.stack.map((e: any) => e.type), 'exit', asNeg.exitCode);

        const term = await bc.runGetMethod(resolver, 'name_term', [{ type: 'int', value: -1n } as any]);
        console.log('name_term(-1)  ->', term.stack.map((e: any) => (e as any).type),
                    JSON.stringify(term.stack, (k, v) => typeof v === 'bigint' ? v.toString() : v));

        if ((asNeg.stack[0] as any).type === 'slice') {
            console.log('>>> ALIASING CONFIRMED: -1 resolves to the entry stored at 2^256-1');
        } else {
            console.log('>>> no aliasing: -1 is a clean miss');
        }
    });

    it('SetRecord with a NEGATIVE category on a live name (message path, not a getter)', async () => {
        // bind a name we own
        const H = 0x1234n;
        await fakeRegistrar.send({ to: resolver, value: toNano('0.2'),
            body: syncNameOwnerBody({ labelHash: H, newOwner: owner.address, expiresAt: 0 }) });
        // category is a uint256 FIELD here, so it can never be negative on the wire.
        // The reachable negative is the GET side: dnsresolve(subdomain, category).
        const wallet = beginCell().storeUint(0x9fd3, 16).storeUint(0, 8)
            .storeAddress(owner.address).storeUint(0, 8).endCell();
        const w = await owner.send({ to: resolver, value: toNano('0.3'),
            body: setRecordBody({ labelHash: H, category: catId('wallet'), record: wallet }) });
        console.log('SetRecord tx count', w.transactions.length);
        const rec = await bc.runGetMethod(resolver, 'name_term', [{ type: 'int', value: H } as any]);
        console.log('name_term(H):', JSON.stringify(rec.stack, (k, v) => typeof v === 'bigint' ? v.toString() : v));

        // now dnsresolve with a negative category against a name that HAS records
        const sub = beginCell().storeUint(0, 8).endCell();   // "\0" self byte only -> (8,null)
        for (const cat of [-1n, MAX256, catId('wallet')]) {
            const r = await bc.runGetMethod(resolver, 'dnsresolve',
                [{ type: 'slice', cell: sub } as any, { type: 'int', value: cat } as any]);
            console.log(`dnsresolve("\\0", ${cat === -1n ? '-1' : cat.toString(16).slice(0, 8)}) exit ${r.exitCode}`,
                        r.stack.map((e: any) => e.type));
        }
    });
});
