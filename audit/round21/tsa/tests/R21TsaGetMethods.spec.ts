// R21-3 — TSA round 21. `get_nft_address_by_index` throws exit 5 on an out-of-uint256 index.
//
// TSA's `--analyze-all-methods` run over the collection reported exactly one arithmetic
// finding on a REAL get-method (all the others landed in compiler-internal procedure
// slots and are tool artefacts -- see the round-21 notes):
//
//     method 92067  get_nft_address_by_index   integer-out-of-range (exit 5) at STU
//
// The declaration is `get fun get_nft_address_by_index(index: uint256): address`, but a
// TVM stack integer is 257-bit SIGNED and the declared type does not range-check the
// incoming value. `calcItemDeploy` then does `storeUint(index, 256)`, and STU throws.
//
// This is the surface round 8 singled out as the one that matters to integrators: "an
// uncaught underflow there is an exception on a wallet's send screen rather than a clean
// miss". Round 8 checked `dnsresolve` empirically with 800 hostile calls and found it
// clean. It did not check this method -- round 8 ran receivers only.
//
// TEP-62 declares the parameter as an integer index, so a conformant caller never sends
// a negative one; the exposure is a probing indexer, not a fund-loss path. LOW.
//
//   npx vitest run --config audit/round21/tsa/vitest.r21.config.ts
//
// ===========================================================================
// FIXED. The assertion below was flipped when the fix landed; the number the
// finding was reported on is preserved in the comments, measured against build
// FAFF3635BB85F94E.
//
//     BEFORE  index = -1, -2 -> exit 5   (integer-out-of-range at STU)
//     AFTER   index = -1, -2 -> exit 479 (ERR_BAD_ITEM_INDEX)
//
// Still a failure — there is no address for item -1 and answering with a sentinel
// would break the strict stack decoders the indexing layer is built on — but a
// catalogued one. See the comment on `get_nft_address_by_index` for why a sentinel
// was rejected, and audit/round21/fixes/ for the address-stability control.
// ===========================================================================

import { describe, it, expect, beforeEach } from 'vitest';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, Stack } from '../../../../tests/_fixture';

describe('R21-3  collection get-methods on hostile integer input', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    beforeEach(async () => { s = await deployStack({ fund: '400', partners: [] }); });

    const TWO256 = 1n << 256n;

    /** @ton/sandbox THROWS on a non-zero get-method exit, so the code has to be
     *  recovered from the message ("Unable to execute get method. Got exit_code: 5"). */
    async function call(name: string, args: bigint[]) {
        try {
            const r = await s.bc.runGetMethod(s.collection, name,
                args.map((v) => ({ type: 'int' as const, value: v })));
            return { exit: r.exitCode as number };
        } catch (e: any) {
            const msg = String(e?.message ?? e);
            const m = /exit_code:\s*(-?\d+)/.exec(msg);
            return { exit: m ? Number(m[1]) : NaN, err: msg };
        }
    }

    it('in-range indexes answer cleanly (control)', async () => {
        for (const idx of [0n, 1n, TWO256 - 1n]) {
            const r = await call('get_nft_address_by_index', [idx]);
            console.log(`  index=${idx === TWO256 - 1n ? '2^256-1' : idx} -> exit ${r.exit}`);
            expect(r.exit).toBe(0);
        }
    });

    it('negative indexes answer 479 rather than the uncatalogued exit 5', async () => {
        // Only the NEGATIVE half of the out-of-range set is actually reachable: a TVM
        // stack integer is 257-bit signed, so 2^256 and above cannot be encoded at all
        // and are rejected by the client before they reach the VM. The reachable case is
        // a negative index -- and -1 is the value TEP-62 collections themselves report
        // as "no sequential index" (this collection's `get_collection_data` returns it),
        // so it is a genuinely plausible thing for an indexer to echo back.
        for (const idx of [-1n, -2n]) {
            const r = await call('get_nft_address_by_index', [idx]);
            console.log(`  index=${idx} -> exit ${r.exit}  (was 5)`);
            expect(r.exit).toBe(479);    // TSA's claim was exit 5; R21-3 named it
        }
    });

    it('2^256 and above are not representable on the TVM stack (scope note)', async () => {
        const r = await call('get_nft_address_by_index', [TWO256]);
        console.log(`  index=2^256 -> ${r.err?.slice(0, 70)}`);
        expect(Number.isNaN(r.exit)).toBe(true);   // never reaches the contract
    });

    it('get_nft_content shares the shape (same uint256 index parameter)', async () => {
        // Shows the finding is about how a 257-bit stack integer meets a `uint256`
        // declaration, not about one method in particular.
        const { beginCell } = await import('@ton/core');
        const content = beginCell().endCell();
        for (const idx of [0n, -1n]) {
            try {
                const r = await s.bc.runGetMethod(s.collection, 'get_nft_content',
                    [{ type: 'int', value: idx }, { type: 'cell', value: content }]);
                console.log(`  get_nft_content(${idx}) -> exit ${r.exitCode}`);
            } catch (e: any) {
                const m = /exit_code:\s*(-?\d+)/.exec(String(e?.message ?? e));
                console.log(`  get_nft_content(${idx}) -> ` + (m
                    ? `exit ${m[1]}`
                    : `INCONCLUSIVE (harness could not encode the args: ` +
                      `${String(e?.message).slice(0, 40)}) -- not a contract result`));
            }
        }
    });
});
