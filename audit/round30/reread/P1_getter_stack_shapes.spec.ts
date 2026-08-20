// R30-reread P1. What TYPE does an `address?` getter actually push?
//
// The item's `ownerOrNone` exists because "`address?` serialises to a NULL stack
// entry when it is null, and the Go readers the whole TON indexing layer is built
// on cannot take one". The registrar's `ownerOf` docstring (R23-6) claims the
// opposite about the SAME language construct: "Returns `addr_none` for a miss".
// Both cannot be true. Measure it.
import { describe, it, expect, beforeAll } from 'vitest';
import { Blockchain } from '@ton/sandbox';
import { Address } from '@ton/core';
import { deployStack, Stack, wireCollection } from '../../../tests/_fixture';

type StackKind = string;

async function rawGet(bc: Blockchain, to: Address, method: string, args: any[] = []) {
    const r = await bc.runGetMethod(to, method, args as any);
    return r;
}

function kinds(stack: any[]): StackKind[] {
    return stack.map((e: any) => e.type);
}

describe('R30 P1 — optional-address getters: null vs addr_none', () => {
    let s: Stack;
    beforeAll(async () => {
        s = await deployStack({});
        await wireCollection(s as any);
    });

    it('registrar ownerOf(absent) — what is on the stack?', async () => {
        const r = await rawGet(s.bc, s.registrar, 'ownerOf', [{ type: 'int', value: 12345n }]);
        console.log('ownerOf(absent) exit', r.exitCode, 'stack', JSON.stringify(kinds(r.stack)));
        console.log('  raw:', JSON.stringify(r.stack, (k, v) => typeof v === 'bigint' ? v.toString() : v));
    });

    it('registrar pendingAdmin() with nothing pending', async () => {
        const r = await rawGet(s.bc, s.registrar, 'pendingAdmin');
        console.log('pendingAdmin() exit', r.exitCode, 'stack', JSON.stringify(kinds(r.stack)));
    });

    it('registrar nftCollection() when wired, and pendingNftCollection() when clear', async () => {
        const a = await rawGet(s.bc, s.registrar, 'nftCollection');
        const b = await rawGet(s.bc, s.registrar, 'pendingNftCollection');
        console.log('nftCollection()', JSON.stringify(kinds(a.stack)));
        console.log('pendingNftCollection()', JSON.stringify(kinds(b.stack)));
    });

    it('registrar auctionOf(absent) — first slot is address?', async () => {
        const r = await rawGet(s.bc, s.registrar, 'auctionOf', [{ type: 'int', value: 999n }]);
        console.log('auctionOf(absent)', JSON.stringify(kinds(r.stack)));
    });

    it('item get_nft_data on an UNDEPLOYED item address (control: uses any_address)', async () => {
        // Deploy nothing; the item account does not exist. Instead check a deployed
        // but unminted item is not reachable — so use the collection getters that
        // return address? directly.
        const r = await rawGet(s.bc, s.collection, 'handover');
        console.log('collection handover()', JSON.stringify(kinds(r.stack)));
    });

    it('collection collection_resolver() / handover_dns() / handover_content() / handover_royalty()', async () => {
        for (const m of ['collection_resolver', 'handover_dns', 'handover_content', 'handover_royalty']) {
            const r = await rawGet(s.bc, s.collection, m);
            console.log(m, 'exit', r.exitCode, JSON.stringify(kinds(r.stack)));
        }
    });

    it('resolver name_owner(absent) and handover()', async () => {
        const a = await rawGet(s.bc, s.resolver, 'name_owner', [{ type: 'int', value: 7n }]);
        console.log('resolver name_owner(absent)', 'exit', a.exitCode, JSON.stringify(kinds(a.stack)));
        const b = await rawGet(s.bc, s.resolver, 'handover');
        console.log('resolver handover()', JSON.stringify(kinds(b.stack)));
    });

    it('resolver dnsresolve / item-style dnsresolve on the collection', async () => {
        const r = await rawGet(s.bc, s.collection, 'dnsresolve', [
            { type: 'slice', cell: (await import('@ton/core')).beginCell().storeUint(0, 8).endCell() },
            { type: 'int', value: 0n },
        ]);
        console.log('collection dnsresolve("\\0",0)', 'exit', r.exitCode, JSON.stringify(kinds(r.stack)));
    });
});
