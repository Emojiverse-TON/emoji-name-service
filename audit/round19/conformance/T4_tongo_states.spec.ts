// R19 T4 — the tonapi/tongo consumer path, re-verified on the FINAL build.
//
// R18 verified an intermediate build. This re-runs every claim against
//   item       9E9F0B3791770749
//   collection FAFF3635BB85F94E
// across all nine item states.
//
// The gate being asserted is `tongo/abi/get_methods.go DecodeGetNftDataResult`,
// which checks the STACK SHAPE before it will unmarshal anything:
//   len(stack) == 5 && stack[0] is VmStkTinyInt && stack[1] is VmStkTinyInt
//   && stack[2] is VmStkSlice && stack[3] is VmStkSlice && stack[4] is VmStkCell
// A VmStkNull in slot 3 or 4 is not a degraded read; the account stops being an
// NFT to tonapi entirely.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    build19, C19, get, GRAM, dnsresolve, tongoVerdict, isAddrNone,
    TONGO_NFT_ITEM, TONGO_NFT_COLLECTION, TONGO_ROYALTY, short, itemSetRecordBody, CAT_WALLET,
} from './_c19';

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const FAIL = (s: string) => console.log(`  FAIL  ${s}`);

describe('R19 T4 — tongo consumer path on the final build', () => {
    let c: C19;
    beforeAll(async () => { c = await build19(); }, 900000);

    it('get_nft_data passes tongo\'s stack gate in ALL NINE states', async () => {
        console.log('\n  state         stack shape                                              init  owner');
        const fails: string[] = [];
        for (const id of c.order) {
            const st = c.states[id];
            const r = await get(c.bc, st.addr, 'get_nft_data');
            if (!r.ok) { fails.push(`${id}: ${r.error}`); continue; }
            const shapeOk = r.kinds!.length === 5 && r.kinds!.every((k, i) => k === TONGO_NFT_ITEM[i]);
            if (!shapeOk) fails.push(`${id}: ${r.kinds!.join(',')}`);
            const init = Number((r.stack![0] as any).value);
            const ownerCell = (r.stack![3] as any).cell as Cell;
            const ownerTxt = isAddrNone(ownerCell) ? 'addr_none' : short(ownerCell.beginParse().loadAddress());
            console.log(`  ${id.padEnd(12)} [${r.kinds!.join(', ')}]  ${String(init).padEnd(5)} ${ownerTxt}`);
        }
        expect(fails, `states that fail tongo's gate: ${fails.join(' | ')}`).toEqual([]);
        PASS('9/9 states produce [TinyInt, TinyInt, Slice, Slice, Cell] — no VmStkNull anywhere');
    });

    it('the uninit shell is addr_none, not null, and init? is the discriminator', async () => {
        const r = await get(c.bc, c.states.shell.addr, 'get_nft_data');
        expect(Number((r.stack![0] as any).value)).toBe(0);
        expect(isAddrNone((r.stack![3] as any).cell as Cell)).toBe(true);
        const content = (r.stack![4] as any).cell as Cell;
        expect(content.bits.length).toBe(0);
        expect(content.refs.length).toBe(0);
        console.log('  shell: init? = 0, owner = addr_none (b{00}), content = the empty cell');
        console.log('  TON DNS\'s own root collection ships addr_none in production, so this is a');
        console.log('  shape every reader already has a case for.');
        PASS('the R18 fix holds on the final build');
    });

    it('the `verified` round-trip closes in all nine states', async () => {
        // opentonapi pkg/api/emulation.go:337 — call get_nft_address_by_index on
        // the collection with the ITEM'S OWN reported index and require equality.
        console.log('');
        for (const id of c.order) {
            const st = c.states[id];
            const nd = await get(c.bc, st.addr, 'get_nft_data');
            const index = (nd.stack![1] as any).value as bigint;
            const collCell = (nd.stack![2] as any).cell as Cell;
            const coll = collCell.beginParse().loadAddress();
            const back = await get(c.bc, coll, 'get_nft_address_by_index', [{ type: 'int', value: index }]);
            const derived = ((back.stack![0] as any).cell as Cell).beginParse().loadAddress();
            const ok = derived.equals(st.addr);
            console.log(`  ${id.padEnd(12)} index -> collection -> ${short(derived)}  verified=${ok}`);
            expect(ok, `${id} verified round-trip`).toBe(true);
        }
        PASS('verified: true is reachable for every state, including the uninit shell');
    });

    it('get_collection_data is a 3-slot non-null stack', async () => {
        const r = await get(c.bc, c.s.collection, 'get_collection_data');
        expect(r.kinds).toEqual(TONGO_NFT_COLLECTION);
        expect(isAddrNone((r.stack![2] as any).cell as Cell)).toBe(false);
        console.log(`  [${r.kinds!.join(', ')}], owner is a real address`);
        PASS('DecodeGetCollectionDataResult gate satisfied');
    });

    it('royalty_params is a 3-slot non-null stack', async () => {
        const r = await get(c.bc, c.s.collection, 'royalty_params');
        expect(r.kinds).toEqual(TONGO_ROYALTY);
        expect(isAddrNone((r.stack![2] as any).cell as Cell)).toBe(false);
        PASS(`[${r.kinds!.join(', ')}], destination is a real address`);
    });

    it('dnsresolve on BOTH hops never produces the HTTP-500 shape, in any state, over a category sweep', async () => {
        const cats: [string, bigint][] = [
            ['all (0)', 0n],
            ['wallet', CAT_WALLET],
            ['site', BigInt('0x' + require('crypto').createHash('sha256').update('site').digest('hex'))],
            ['garbage', 0xdeadbeefn],
        ];
        // put a record on one name so the "good" branch is exercised too
        await c.alice.send({ to: c.states.minted.addr, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CAT_WALLET,
                record: beginCell().storeUint(0x9fd3, 16).storeAddress(c.alice.address).storeUint(0, 8).endCell() }) });

        let n = 0, worst: string[] = [];
        for (const id of c.order) {
            const st = c.states[id];
            const q = Buffer.concat([Buffer.from([0]), Buffer.from(st.name, 'utf8'), Buffer.from([0])]);
            for (const [cn, cat] of cats) {
                const h1 = await dnsresolve(c.bc, c.s.collection, q, cat);
                const v1 = tongoVerdict(h1.bits, h1.kind, h1.cell, q.length);
                const h2 = await dnsresolve(c.bc, st.addr, Buffer.from([0]), cat);
                const v2 = tongoVerdict(h2.bits, h2.kind, h2.cell, 1);
                n += 2;
                if (v1.http === 500) worst.push(`hop1 ${id}/${cn}: ${v1.why}`);
                if (v2.http === 500) worst.push(`hop2 ${id}/${cn}: ${v2.why}`);
                if (h1.bits % 8 !== 0 || h1.bits > 8 * q.length) worst.push(`hop1 ${id}/${cn}: bits ${h1.bits}`);
                if (h2.bits % 8 !== 0 || h2.bits > 8) worst.push(`hop2 ${id}/${cn}: bits ${h2.bits}`);
            }
        }
        console.log(`  ${n} (state x category x hop) probes`);
        expect(worst, worst.join(' | ')).toEqual([]);
        PASS(`${n} probes: 0 HTTP-500 shapes, 0 alignment violations, 0 over-reports`);
    });

    it('a name whose LAST record is deleted returns to (bits, null), never (bits, empty dict)', async () => {
        // The 500 shape is only reachable if uDictDelete can leave an empty root.
        const item = c.states.transferred.addr;
        const owner = c.bob;
        const rec = beginCell().storeUint(0x9fd3, 16).storeAddress(owner.address).storeUint(0, 8).endCell();
        await owner.send({ to: item, value: GRAM('0.2'), body: itemSetRecordBody({ category: CAT_WALLET, record: rec }) });
        const on = await dnsresolve(c.bc, item, Buffer.from([0]), 0n);
        await owner.send({ to: item, value: GRAM('0.05'), body: itemSetRecordBody({ category: CAT_WALLET, record: null }) });
        const off = await dnsresolve(c.bc, item, Buffer.from([0]), 0n);
        const rc = Number(((await get(c.bc, item, 'get_records')).stack![0] as any).value);
        console.log(`  with 1 record  -> (${on.bits}, ${on.kind})  tongo ${tongoVerdict(on.bits, on.kind, on.cell, 1).http}`);
        console.log(`  after delete   -> (${off.bits}, ${off.kind})  tongo ${tongoVerdict(off.bits, off.kind, off.cell, 1).http}  recordCount ${rc}`);
        expect(off.kind).toBe('VmStkNull');
        expect(tongoVerdict(off.bits, off.kind, off.cell, 1).http).toBe(404);
        PASS('uDictDelete of the last entry nulls the dict — the empty-root 500 is unreachable');
    });
});
