// R21-3 FIX PROOF — `get_nft_address_by_index` answers a negative index with a
// named refusal instead of a bare arithmetic fault.
//
// BEFORE (build FAFF3635BB85F94E, audit/round21/tsa/tests/R21TsaGetMethods.spec.ts):
//
//     index = 0, 1, 2^256-1  -> exit 0   (control)
//     index = -1, -2         -> exit 5   (integer-out-of-range at STU)
//     index = 2^256          -> not representable on the TVM stack
//
// AFTER: -1 and -2 answer exit 479 (ERR_BAD_ITEM_INDEX). Still a get-method failure —
// there IS no address for item -1 and inventing one would be worse (see the comment
// on the method) — but a catalogued one an integrator can map to a sentence.
//
// The control that matters most is address STABILITY: the guard must not perturb any
// address this collection has ever derived for a real index.

import { describe, it, expect, beforeEach } from 'vitest';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { beginCell } from '@ton/core';
import { deployStack, Stack, regNameHash } from '../../../tests/_fixture';

const ERR_BAD_ITEM_INDEX = 479;

describe('R21-3  get_nft_address_by_index refuses a negative index legibly', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    beforeEach(async () => { s = await deployStack({ fund: '400', partners: [] }); });

    const TWO256 = 1n << 256n;

    /** @ton/sandbox throws on a non-zero get-method exit, so the code has to be
     *  recovered from the message text. */
    async function call(name: string, args: bigint[]) {
        try {
            const r = await s.bc.runGetMethod(s.collection, name,
                args.map((v) => ({ type: 'int' as const, value: v })));
            return { exit: r.exitCode as number, res: r };
        } catch (e: any) {
            const msg = String(e?.message ?? e);
            const m = /exit_code:\s*(-?\d+)/.exec(msg);
            return { exit: m ? Number(m[1]) : NaN, err: msg };
        }
    }

    it('negative indexes answer 479, not the uncatalogued exit 5', async () => {
        for (const idx of [-1n, -2n, -(TWO256 - 1n)]) {
            const r = await call('get_nft_address_by_index', [idx]);
            console.log(`  index=${idx === -1n || idx === -2n ? idx : '-(2^256-1)'} -> exit ${r.exit}`);
            expect(r.exit).toBe(ERR_BAD_ITEM_INDEX);      // was 5
        }
    });

    it('-1 is exactly what this collection advertises as next_item_index', async () => {
        // The premise of the finding, re-asserted so it cannot quietly change: the
        // refused value is the collection's OWN published sentinel, which is why a
        // probing indexer is a realistic caller rather than a hostile one.
        const d = await s.bc.runGetMethod(s.collection, 'get_collection_data', []);
        const next = d.stackReader.readBigNumber();
        console.log(`  get_collection_data.next_item_index = ${next}`);
        expect(next).toBe(-1n);
        expect((await call('get_nft_address_by_index', [next])).exit).toBe(ERR_BAD_ITEM_INDEX);
    });

    it('OVER-FIX CONTROL: 0, 1 and 2^256-1 still answer exit 0', async () => {
        for (const idx of [0n, 1n, TWO256 - 1n]) {
            const r = await call('get_nft_address_by_index', [idx]);
            console.log(`  index=${idx === TWO256 - 1n ? '2^256-1' : idx} -> exit ${r.exit}`);
            expect(r.exit).toBe(0);
        }
    });

    it('OVER-FIX CONTROL: a real name still derives the address the fixture computes', async () => {
        // Address stability. `itemAddr` is the wrapper's independent derivation from
        // (itemCode, nameHash, collection); if the guard had perturbed the state-init
        // the two would disagree.
        for (const name of ['\u{1F680}\u{1F319}', '\u{1F600}', '\u{1F984}\u{1F308}\u{2B50}']) {
            const h = regNameHash(name);
            const r = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
                [{ type: 'int', value: h }]);
            const got = r.stackReader.readAddress();
            const want = s.itemAddr(h);
            console.log(`  ${name}  -> ${got.toString().slice(0, 14)}…  ` +
                        `(wrapper: ${want.toString().slice(0, 14)}…)`);
            expect(r.exitCode).toBe(0);
            expect(got.equals(want)).toBe(true);
        }
    });

    it('OVER-FIX CONTROL: get_nft_content is deliberately unguarded and still answers', async () => {
        // It never serialises `index`, so a negative one was always harmless there.
        // Guarding it would have turned a working call into a failing one.
        //
        // (The round-21 TSA spec reported this pair as INCONCLUSIVE. That was a
        // harness bug, not a contract result: a `TupleItemCell` carries the cell
        // under `cell`, not `value`, so @ton/sandbox rejected the argument list
        // before the VM ran. With the argument built correctly, both calls answer.)
        const content = beginCell().storeUint(0, 8).endCell();
        for (const idx of [0n, -1n]) {
            const r = await s.bc.runGetMethod(s.collection, 'get_nft_content',
                [{ type: 'int', value: idx }, { type: 'cell', cell: content }]);
            console.log(`  get_nft_content(${idx}) -> exit ${r.exitCode}`);
            expect(r.exitCode).toBe(0);
        }
    });

    it('scope note: 2^256 and above never reach the contract', async () => {
        const r = await call('get_nft_address_by_index', [TWO256]);
        console.log(`  index=2^256 -> ${r.err?.slice(0, 60)}`);
        expect(Number.isNaN(r.exit)).toBe(true);
    });
});
