// R30-reread P3. Get-method argument domains.
//
// R21-3 established this contract family's own rule: a get method whose argument
// is declared `uint256` receives a 257-bit SIGNED stack integer, and the DECLARED
// type is a serialisation width, not a range check. `get_nft_address_by_index`
// got a guard for exactly that. The other keyed getters did not — measure which
// of them still fault on a value an ordinary indexer can produce, and on the
// values this system's OWN getters hand back (R23-7's round-trip class).
import { describe, it, beforeAll } from 'vitest';
import { beginCell, Address, toNano, Cell } from '@ton/core';
import { deployStack, Stack, wireCollection, regNameHash, nameCell, uriSuffixCell,
         attest, sigUntil, registerOps, ATT_PURPOSE, exitOf } from '../../../tests/_fixture';
import { commitBody, revealBody } from '../../../wrappers/EmojiRegistrarV4';

async function tryGet(bc: any, to: Address, method: string, args: any[]) {
    try {
        const r = await bc.runGetMethod(to, method, args);
        return { exit: r.exitCode, stack: r.stack.map((e: any) => e.type) };
    } catch (e: any) {
        return { exit: 'THREW: ' + (e.exitCode ?? e.message), stack: [] };
    }
}

const NEG1 = -1n;
const MAX256 = (1n << 256n) - 1n;

describe('R30 P3 — get-method argument domains', () => {
    let s: Stack;
    beforeAll(async () => {
        s = await deployStack({});
        await wireCollection(s as any);
    });

    it('registrar: keyed getters with -1 and 2^256-1', async () => {
        for (const m of ['isRegistered', 'expiryOf', 'emojiCountOf', 'ownerOf', 'isAvailable',
                         'isPermanent', 'inGracePeriod', 'syncNonceOf', 'auctionOf',
                         'auctionEndsAt', 'hasAuction', 'minNextBid', 'commitmentAt']) {
            const neg = await tryGet(s.bc, s.registrar, m, [{ type: 'int', value: NEG1 }]);
            const max = await tryGet(s.bc, s.registrar, m, [{ type: 'int', value: MAX256 }]);
            console.log(`${m.padEnd(18)} (-1)-> ${JSON.stringify(neg.exit)}   (2^256-1)-> ${JSON.stringify(max.exit)}`);
        }
    });

    it('registrar: partnerBpsOf / referrerRate round-tripped from pendingAdmin() (a TVM null)', async () => {
        const pa = await s.bc.runGetMethod(s.registrar, 'pendingAdmin', []);
        console.log('pendingAdmin() slot type:', (pa.stack[0] as any).type);
        const p = await tryGet(s.bc, s.registrar, 'partnerBpsOf', [{ type: 'null' }]);
        const rr = await tryGet(s.bc, s.registrar, 'referrerRate', [{ type: 'null' }]);
        console.log('partnerBpsOf(null) ->', JSON.stringify(p.exit));
        console.log('referrerRate(null) ->', JSON.stringify(rr.exit));
        // control: the addr_none case R23-7 actually guarded
        const none = { type: 'slice', cell: beginCell().storeUint(0, 2).endCell() };
        console.log('partnerBpsOf(addr_none) ->', JSON.stringify((await tryGet(s.bc, s.registrar, 'partnerBpsOf', [none])).exit));
        console.log('referrerRate(addr_none) ->', JSON.stringify((await tryGet(s.bc, s.registrar, 'referrerRate', [none])).exit));
    });

    it('collection: get_nft_address_by_index / get_nft_content with -1', async () => {
        console.log('get_nft_address_by_index(-1) ->',
            JSON.stringify((await tryGet(s.bc, s.collection, 'get_nft_address_by_index', [{ type: 'int', value: NEG1 }])).exit));
        console.log('get_nft_address_by_index(2^256-1) ->',
            JSON.stringify((await tryGet(s.bc, s.collection, 'get_nft_address_by_index', [{ type: 'int', value: MAX256 }])).exit));
        console.log('get_nft_content(-1, emptyCell) ->',
            JSON.stringify((await tryGet(s.bc, s.collection, 'get_nft_content',
                [{ type: 'int', value: NEG1 }, { type: 'cell', cell: beginCell().endCell() }])).exit));
    });

    it('collection + resolver dnsresolve with a NEGATIVE category', async () => {
        const sub = beginCell().storeUint(0, 8).storeUint(0xf09f9a80, 32).storeUint(0, 8).endCell();
        for (const [who, addr] of [['collection', s.collection], ['resolver', s.resolver]] as const) {
            const r = await tryGet(s.bc, addr as Address, 'dnsresolve',
                [{ type: 'slice', cell: sub }, { type: 'int', value: NEG1 }]);
            console.log(`${who} dnsresolve(sub, -1) ->`, JSON.stringify(r.exit), r.stack);
            const r2 = await tryGet(s.bc, addr as Address, 'dnsresolve',
                [{ type: 'slice', cell: sub }, { type: 'int', value: MAX256 }]);
            console.log(`${who} dnsresolve(sub, 2^256-1) ->`, JSON.stringify(r2.exit), r2.stack);
        }
    });

    it('resolver: name_owner / name_term with -1', async () => {
        console.log('name_owner(-1) ->', JSON.stringify((await tryGet(s.bc, s.resolver, 'name_owner', [{ type: 'int', value: NEG1 }])).exit));
        console.log('name_term(-1)  ->', JSON.stringify((await tryGet(s.bc, s.resolver, 'name_term', [{ type: 'int', value: NEG1 }])).exit));
    });

    it('registrar priceRegister / priceRenew / registerOpsBudget out of domain', async () => {
        for (const [a, b] of [[-1, 1], [2, -1], [2, 0], [1, 1], [8, 1], [2, 6]] as [number, number][]) {
            const r = await tryGet(s.bc, s.registrar, 'priceRegister',
                [{ type: 'int', value: BigInt(a) }, { type: 'int', value: BigInt(b) }]);
            console.log(`priceRegister(${a},${b}) -> ${JSON.stringify(r.exit)}`);
        }
        console.log('registerOpsBudget(-1) ->', JSON.stringify((await tryGet(s.bc, s.registrar, 'registerOpsBudget', [{ type: 'int', value: NEG1 }])).exit));
        console.log('registerOpsBudget(1e9) ->', JSON.stringify((await tryGet(s.bc, s.registrar, 'registerOpsBudget', [{ type: 'int', value: 1000000000n }])).exit));
    });

    it('registrar checkName / emojiUnitsOf on a ragged and a ref-carrying cell', async () => {
        const ragged = beginCell().storeUint(0b101, 3).endCell();
        const withRef = beginCell().storeUint(0xf09f9a80, 32).storeRef(beginCell().storeUint(1, 8).endCell()).endCell();
        console.log('checkName(ragged,1) ->', JSON.stringify((await tryGet(s.bc, s.registrar, 'checkName',
            [{ type: 'cell', cell: ragged }, { type: 'int', value: 1n }])).exit));
        console.log('checkName(refCarrying,1) ->', JSON.stringify((await tryGet(s.bc, s.registrar, 'checkName',
            [{ type: 'cell', cell: withRef }, { type: 'int', value: 1n }])).exit));
        console.log('emojiUnitsOf(ragged) ->', JSON.stringify((await tryGet(s.bc, s.registrar, 'emojiUnitsOf',
            [{ type: 'cell', cell: ragged }])).exit));
        console.log('emojiUnitsOf(refCarrying) ->', JSON.stringify((await tryGet(s.bc, s.registrar, 'emojiUnitsOf',
            [{ type: 'cell', cell: withRef }])).exit));
    });
});
