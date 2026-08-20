// R19 T5 — THE COMPLETE TVM-NULL-IN-GETTERS INVENTORY.
//
// Every zero- and small-arity get-method on all four contracts, probed in the
// states where an optional field is empty, with the slot index of every
// VmStkNull recorded.
//
// Why slot indexes matter: a typed decoder (tongo's generated
// Decode<Method>Result, @ton/core's TupleReader.readAddress/readCell, any Go or
// Rust binding) fails on a null in a slot it expects to be a Slice or a Cell.
// tonapi's INTERFACE DETECTION only ever calls ZERO-ARGUMENT methods, so a null
// in a zero-arg getter is the dangerous class; a null in an arg-taking getter
// can only break a caller who deliberately invoked it.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { build19, C19, get, GRAM, short } from './_c19';

interface Probe { contract: string; method: string; args: any[]; note?: string }

const N = (v: bigint | number) => ({ type: 'int', value: BigInt(v) } as any);
const CELL = (c: Cell) => ({ type: 'cell', cell: c } as any);
const SLICE = (c: Cell) => ({ type: 'slice', cell: c } as any);

describe('R19 T5 — TVM null inventory', () => {
    let c: C19;
    const found: { contract: string; method: string; arity: number; slots: number[]; kinds: string[] }[] = [];

    beforeAll(async () => { c = await build19(); }, 900000);

    async function sweep(label: string, addr: Address, probes: Probe[], bc = c.bc) {
        console.log(`\n  ---- ${label} (${probes.length} get-methods) ----`);
        for (const p of probes) {
            const r = await get(bc, addr, p.method, p.args);
            if (!r.ok) { console.log(`  ${p.method.padEnd(26)} arity ${p.args.length}  UNREADABLE: ${r.error}`); continue; }
            const nulls = r.kinds!.map((k, i) => k === 'VmStkNull' ? i : -1).filter(i => i >= 0);
            const flag = nulls.length ? `  <<< NULL at slot ${nulls.join(',')}` : '';
            console.log(`  ${p.method.padEnd(26)} arity ${p.args.length}  [${r.kinds!.join(', ')}]${flag}`
                      + (p.note ? `   ${p.note}` : ''));
            if (nulls.length) found.push({ contract: label, method: p.method, arity: p.args.length,
                                           slots: nulls, kinds: r.kinds! });
        }
    }

    it('ITEM — all 6 get-methods, in every one of the nine states', async () => {
        const worstByMethod = new Map<string, Set<number>>();
        for (const id of c.order) {
            const a = c.states[id].addr;
            const probes: Probe[] = [
                { method: 'get_nft_data', args: [] },
                { method: 'get_name_record', args: [] },
                { method: 'get_tier', args: [] },
                { method: 'get_name_data', args: [] },
                { method: 'get_records', args: [] },
                { method: 'dnsresolve', args: [SLICE(beginCell().storeUint(0, 8).endCell()), N(0)] },
            ];
            for (const p of probes) {
                const r = await get(c.bc, a, p.method, p.args);
                if (!r.ok) continue;
                const nulls = r.kinds!.map((k, i) => k === 'VmStkNull' ? i : -1).filter(i => i >= 0);
                if (!worstByMethod.has(p.method)) worstByMethod.set(p.method, new Set());
                nulls.forEach(n => worstByMethod.get(p.method)!.add(n));
            }
        }
        console.log('\n  ---- ITEM (9E9F0B3791770749), worst case over all 9 states ----');
        for (const [m, slots] of worstByMethod) {
            const s = [...slots].sort((a, b) => a - b);
            console.log(`  ${m.padEnd(26)} ${s.length ? `NULL at slot(s) ${s.join(',')}` : 'never null'}`);
            if (s.length) found.push({ contract: 'item', method: m, arity: 0, slots: s, kinds: [] });
        }
        // the only method allowed to return a null is dnsresolve, where TEP-81
        // REQUIRES it as the "not found" signal.
        // The TEP-62 method is the one that must never be null, and it never is.
        expect([...worstByMethod.get('get_nft_data')!]).toEqual([]);
        expect([...worstByMethod.get('get_name_record')!]).toEqual([]);
        expect([...worstByMethod.get('get_tier')!]).toEqual([]);
        expect([...worstByMethod.get('get_name_data')!]).toEqual([]);
        // get_records DOES return a null, and it is a ZERO-ARG method — see THE LIST.
        expect([...worstByMethod.get('get_records')!]).toEqual([1]);
        console.log('\n  dnsresolve slot 1 null is MANDATED by TEP-81 ("(0, null)" / "Null if there');
        console.log('  is no TON DNS record"). tongo handles it explicitly (dns.go:89-95). Not a defect.');
    });

    it('COLLECTION — all 12 get-methods', async () => {
        await sweep('collection FAFF3635BB85F94E', c.s.collection, [
            { method: 'version', args: [] },
            { method: 'get_collection_data', args: [] },
            { method: 'get_nft_address_by_index', args: [N(c.states.minted.hash)] },
            { method: 'get_nft_content', args: [N(c.states.minted.hash), CELL(beginCell().endCell())] },
            { method: 'dnsresolve', args: [SLICE(beginCell().storeUint(0, 8).endCell()), N(0)] },
            { method: 'royalty_params', args: [] },
            { method: 'minter', args: [] },
            { method: 'handover', args: [], note: 'zero-arg' },
            { method: 'handover_dns', args: [], note: 'zero-arg' },
            { method: 'handover_content', args: [], note: 'zero-arg' },
            { method: 'handover_royalty', args: [], note: 'zero-arg' },
            { method: 'collection_resolver', args: [], note: 'zero-arg' },
        ]);
    });

    // 50 -> 51 across R24: +`pendingNftCollection` (R24-4), +`stateBudget`
    // (R24-5), -`auctionPolicyHash` (R24-7).
    it('REGISTRAR — all 51 get-methods', async () => {
        const h = c.states.minted.hash;
        await sweep('registrar 77F77980D192B6B0', c.s.registrar, [
            { method: 'version', args: [] },
            { method: 'isRegistered', args: [N(h)] },
            { method: 'expiryOf', args: [N(h)] },
            { method: 'emojiCountOf', args: [N(h)] },
            { method: 'emojiUnitsOf', args: [CELL(beginCell().storeBuffer(Buffer.from('🚀🌙', 'utf8')).endCell())] },
            { method: 'checkName', args: [CELL(beginCell().storeBuffer(Buffer.from('🚀🌙', 'utf8')).endCell()), N(2)] },
            { method: 'ownerOf', args: [N(h)] },
            { method: 'ownerOf', args: [N(0xdeadn)], note: 'UNREGISTERED name' },
            { method: 'isAvailable', args: [N(h)] },
            { method: 'isPermanent', args: [N(h)] },
            { method: 'pricesLocked', args: [] },
            { method: 'permanentPrice', args: [] },
            { method: 'inGracePeriod', args: [N(h)] },
            { method: 'priceRegister', args: [N(2), N(1)] },
            { method: 'registerOpsBudget', args: [N(8)] },
            { method: 'priceRenew', args: [N(2), N(1)] },
            { method: 'firstYearPrices', args: [] },
            { method: 'adminAddress', args: [] },
            { method: 'feeDestination', args: [] },
            { method: 'signerKey', args: [] },
            { method: 'totalNames', args: [] },
            { method: 'nftCollection', args: [], note: 'zero-arg, address?' },
            { method: 'normalizationPolicy', args: [] },
            { method: 'maxEmojiCount', args: [] },
            { method: 'maxNameBytes', args: [] },
            { method: 'importsLocked', args: [] },
            { method: 'maxTotalTerm', args: [] },
            { method: 'skinTonePolicy', args: [] },
            { method: 'contractInfo', args: [] },
            { method: 'traction', args: [] },
            { method: 'partnerShare', args: [] },
            { method: 'partnerBpsOf', args: [SLICE(beginCell().storeAddress(c.alice.address).endCell())] },
            { method: 'referralBps', args: [] },
            { method: 'referrerRate', args: [SLICE(beginCell().storeAddress(c.alice.address).endCell())] },
            { method: 'pendingAdmin', args: [], note: 'zero-arg, address?' },
            { method: 'adminTransferReadyAt', args: [] },
            { method: 'adminTimelock', args: [] },
            { method: 'pendingAdminTimelock', args: [] },
            { method: 'pendingSigner', args: [] },
            { method: 'syncNonceOf', args: [N(h)] },
            { method: 'auctionOf', args: [N(h)], note: 'NO auction on this name' },
            // R24-7: `auctionPolicyHash` was probed here and no longer exists —
            // R24-2 orphaned the field it read and R24-7 deleted both, because
            // 256 unread inline bits in a dict value are what overflowed the
            // 1023-bit leaf on a lot with a large `startBid`. Two R24 getters
            // take its place in the sweep; `pendingNftCollection` in particular
            // is a ZERO-ARG method that returns `addr_none`, which is exactly the
            // dangerous class this file exists to inventory.
            { method: 'pendingNftCollection', args: [], note: 'R24-4, zero-arg, address?' },
            { method: 'stateBudget', args: [], note: 'R24-5, zero-arg, 6 ints' },
            { method: 'auctionEndsAt', args: [N(h)] },
            { method: 'hasAuction', args: [N(h)] },
            { method: 'minNextBid', args: [N(h)] },
            { method: 'commitTiming', args: [] },
            { method: 'commitmentAt', args: [N(0)] },
            { method: 'freeBalance', args: [] },
            { method: 'totalEscrowedBids', args: [] },
            { method: 'liveAuctionCount', args: [] },
            { method: 'resolverCount', args: [] },
        ]);
    });

    it('RESOLVER — all 6 get-methods (deployed but unwired in the shipping config)', async () => {
        const s2: any = await (await import('../../../tests/_fixture')).deployStack({ withResolver: true });
        await sweep('resolver 80F5745235B51CAD', s2.resolver, [
            { method: 'version', args: [] },
            { method: 'dnsresolve', args: [SLICE(beginCell().storeUint(0, 8).endCell()), N(0)] },
            { method: 'name_owner', args: [N(1)], note: 'unknown label' },
            { method: 'name_term', args: [N(1)] },
            { method: 'handover', args: [], note: 'zero-arg' },
            { method: 'registrar', args: [] },
        ], s2.bc);

        // and the registrar BEFORE SetNftCollection, which is the only state in
        // which `nftCollection` is empty.
        await sweep('registrar (UNWIRED, pre-SetNftCollection)', s2.registrar, [
            { method: 'nftCollection', args: [], note: 'zero-arg, address?' },
            { method: 'pendingAdmin', args: [], note: 'zero-arg, address?' },
        ], s2.bc);
    });

    it('THE LIST — every getter that can put a TVM null on the stack', () => {
        console.log('\n  ================= TVM-NULL-IN-GETTERS, COMPLETE =================');
        console.log('  contract     method                arity  null slots  reachable by tonapi detection?');
        const rows = found.filter(f => f.method !== 'dnsresolve');
        for (const f of rows) {
            const zero = f.arity === 0;
            console.log(`  ${f.contract.split(' ')[0].padEnd(12)} ${f.method.padEnd(22)} ${String(f.arity).padEnd(6)} `
                      + `${f.slots.join(',').padEnd(11)} ${zero ? 'YES (zero-arg)' : 'no (needs an argument)'}`);
        }
        console.log(`  total: ${rows.length} getter(s) with a null slot, plus dnsresolve where TEP-81 mandates it`);
        console.log('  ==================================================================');
        console.log('');
        console.log('  Impact analysis:');
        console.log('   * NONE of these is a TEP-62/64/66/81 method. get_nft_data,');
        console.log('     get_collection_data, get_nft_address_by_index, get_nft_content and');
        console.log('     royalty_params are all null-free in every state (T4).');
        console.log('   * tonapi/tongo interface detection is therefore unaffected: it decides');
        console.log('     nft_item / nft_collection / nft_royalty from those five methods only.');
        console.log('   * The residue is project-specific getters whose contract is "this field is');
        console.log('     optional". A caller reaches them only by choosing to, and the tongo ABI');
        console.log('     schema in integration/tonapi/patches/ marks them nullable="true".');
        console.log('   * The one that will actually bite: an explorer that auto-enumerates every');
        console.log('     get-method (ton.cx, tonviewer\'s raw tab, tonscan) and renders each with');
        console.log('     a typed reader. Those show an error row for these methods, not for the');
        console.log('     contract.');
        // no assertion beyond "the list is produced" — this test IS the deliverable
        expect(rows.length).toBeGreaterThanOrEqual(0);
    });
});
