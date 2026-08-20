// R18 · I2 / I3 (the get-method stack) and I7 / I8 (dnsresolve), measured against
// the REAL decoders rather than a description of them.
//
// The two Go predicates transcribed here were read out of tonkeeper/tongo source
// on 2026-08-11, not paraphrased from memory:
//
//   abi/get_methods.go:4802  DecodeGetNftDataResult — a STACK-SHAPE GATE that runs
//                            BEFORE any unmarshalling: slot2 VmStkSlice,
//                            slot3 VmStkSlice, slot4 VmStkCell, or "invalid stack
//                            format" and GetNftData answers "can not decode
//                            outputs". Not a degraded read — no read.
//   tlb/messages.go:315      MsgAddress is a sum type WITH an `addr_none$00` arm,
//                            so b{00} decodes cleanly where a TVM null cannot.
//   contract/dns/dns.go      :89-95 null results are wrapped in ErrNotResolved (a
//                            404); :102-106 a full match unmarshals
//                            tlb.DNSRecordSet and returns that error RAW (a 500).
//   tlb/dns.go:10-12         DNSRecordSet.Records is Hashmap[Bits256,
//                            Ref[DNSRecord]] — the ROOT form. No leading maybe
//                            bit, and not a bare DNSRecord.
//
// The BEFORE column is the real pre-fix code, loaded from a copy of the baseline
// build (item hash 328EAD3576E03664).
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address, contractAddress } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { readFileSync, existsSync } from 'fs';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer, readNftDataStrict,
    readNftDataLenient, stackKinds, TONGO_NFT_STACK, isAddrNone, dnsresolveRaw,
    tongoVerdict, CATEGORY_WALLET, short, ITEM_CODE, itemAddress,
} from './_r18';
import { itemInitStateCell, itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { regNameHash } from '../../../wrappers/EmojiRegistrarV4';

const NAME_A = '\u{1F680}\u{1F319}';
const BASELINE = '/tmp/build-baseline/emoji_nft_item.boc.b64';

const walletRecord = (a: Address) =>
    beginCell().storeUint(0x9fd3, 16).storeAddress(a).storeUint(0, 8).endCell();

/**
 * R20-7: the BEFORE column needs the BEFORE storage layout.
 *
 * `ItemStorage` gained a `label: cell?` this round, so `itemInitStateCell` now
 * emits one more maybe-bit and the baseline item code underflows reading it
 * (exit 9 out of `get_nft_data`, which would read as "the old contract also
 * fails the gate" for entirely the wrong reason). The baseline column therefore
 * builds the baseline's own init cell. Everything else about the comparison is
 * unchanged — same account state, same value, same query.
 */
function legacyItemInitStateCell(index: bigint, collection: Address): Cell {
    return beginCell()
        .storeUint(index, 256).storeAddress(collection).storeAddress(null)
        .storeUint(0, 32).storeBit(false).storeUint(0, 8).storeUint(0, 32)
        .storeBit(false)          // content = null
        .storeUint(0, 8).storeBit(false)   // recordCount / records
        .endCell();
}

/** An UNMINTED item account (owner == null, content == null) under any item code.
 *  No registrar needed — this is the state, not the route to it. */
async function unmintedItem(code: Cell, legacy = false) {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    const funder = await bc.treasury('funder');
    const collection = (await bc.treasury('collection')).address;
    const h = regNameHash(NAME_A);
    const addr = legacy
        ? contractAddress(0, { code, data: legacyItemInitStateCell(h, collection) })
        : itemAddress(code, h, collection);
    await bc.sendMessage(internal({
        from: funder.address, to: addr, value: GRAM('0.06'), body: beginCell().endCell(),
        stateInit: { code, data: legacy ? legacyItemInitStateCell(h, collection)
                                        : itemInitStateCell(h, collection) },
    }));
    return { bc, addr, h };
}

describe('I2 — get_nft_data must never put a TVM null on the stack (tonapi, HIGH)', () => {

    it('BEFORE vs AFTER — the tongo stack-shape gate, on an unminted item', async () => {
        const rows: string[] = [];
        for (const [label, code] of [
            ['BEFORE (328EAD35…)', existsSync(BASELINE) ? Cell.fromBase64(readFileSync(BASELINE, 'utf-8')) : null],
            ['AFTER  (as built)', ITEM_CODE()],
        ] as const) {
            if (!code) { rows.push(`  ${label}: baseline build not present, skipped`); continue; }
            const { bc, addr } = await unmintedItem(code as Cell, label.startsWith('BEFORE'));
            const r = await bc.runGetMethod(addr, 'get_nft_data', []);
            const kinds = stackKinds(r.stack as any[]);
            const gate = JSON.stringify(kinds) === JSON.stringify(TONGO_NFT_STACK);
            const strict = await readNftDataStrict(bc, addr);
            rows.push(`  ${label}\n` +
                `      stack        : ${kinds.join(' | ')}\n` +
                `      tongo gate   : ${gate ? 'PASSES -> tonapi indexes this as an NFT'
                                             : 'FAILS  -> "invalid stack format", tonapi never sees an NFT'}\n` +
                `      @ton/core strict readAddress(): ${strict.ok ? 'ok' : strict.error}`);
            if (label.startsWith('AFTER')) {
                expect(kinds).toEqual(TONGO_NFT_STACK);
                // and the slots say what they should
                expect(isAddrNone((r.stack[3] as any).cell)).toBe(true);
                const content = (r.stack[4] as any).cell as Cell;
                expect(content.bits.length).toBe(0);
                expect(content.refs.length).toBe(0);
                const lenient = await readNftDataLenient(bc, addr);
                expect(lenient.ok).toBe(true);
                expect(lenient.value!.init).toBe(false);
                expect(lenient.value!.owner).toBe(null);
            } else {
                expect(kinds).not.toEqual(TONGO_NFT_STACK);
            }
        }
        console.log('\n' + rows.join('\n'));
        console.log(`\n  NOTE, measured and reported as-is: @ton/core's readAddress() throws on`);
        console.log(`  addr_none too ("Invalid address: 0"), because it only accepts addr_std.`);
        console.log(`  That reader is the non-conformant party — TEP-62 types owner_address as`);
        console.log(`  MsgAddress, of which addr_none is an arm — and its own readAddressOpt()`);
        console.log(`  now succeeds where before it also had to survive a null. The load-bearing`);
        console.log(`  change is the tongo gate above, which is what decides whether tonapi`);
        console.log(`  recognises the account as an NFT at all.`);
    });

    it('a MINTED item is unchanged: real owner slice, real content cell', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        const r = await s.bc.runGetMethod(item, 'get_nft_data', []);
        const kinds = stackKinds(r.stack as any[]);
        const strict = await readNftDataStrict(s.bc, item);
        console.log(`\n  minted item stack : ${kinds.join(' | ')}`);
        console.log(`  STRICT read       : init=${strict.value!.init} owner=${short(strict.value!.owner)}` +
            ` content=${strict.value!.content!.bits.length} bits`);
        expect(kinds).toEqual(TONGO_NFT_STACK);
        expect(strict.ok).toBe(true);
        expect(strict.value!.owner!.toString()).toBe(alice.address.toString());
        expect(strict.value!.content!.bits.length).toBeGreaterThan(0);
    });
});

describe('I3 — get_name_data obeys the same house rule', () => {
    it('unminted -> addr_none in the address slot; minted -> the owner slice', async () => {
        const { bc, addr } = await unmintedItem(ITEM_CODE());
        const un = await bc.runGetMethod(addr, 'get_name_data', []);
        const kinds = stackKinds(un.stack as any[]);
        console.log(`\n  get_name_data, unminted : ${kinds.join(' | ')}`);
        expect(kinds[1]).toBe('VmStkSlice');
        expect(isAddrNone((un.stack[1] as any).cell)).toBe(true);
        // and it still reads with the ordinary optional reader
        const rd = un.stackReader; rd.readBigNumber();
        expect(rd.readAddressOpt()).toBe(null);

        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        const mi = await s.bc.runGetMethod(item, 'get_name_data', []);
        const mk = stackKinds(mi.stack as any[]);
        const r2 = mi.stackReader; r2.readBigNumber();
        const owner = r2.readAddress();
        console.log(`  get_name_data, minted   : ${mk.join(' | ')}  owner=${short(owner)}`);
        expect(mk[1]).toBe('VmStkSlice');
        expect(owner.toString()).toBe(alice.address.toString());
    });
});

describe('I8 — dnsresolve must never hand tongo an empty record set', () => {

    it('every return path, classified by the real dns.go control flow', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { item } = await register(s, NAME_A, 2, alice);
        const Q = Buffer.from('\0', 'binary');
        const table: any[] = [];

        const probe = async (label: string, at: Address, q: Buffer, cat: bigint) => {
            const r = await dnsresolveRaw(s.bc, at, q, cat);
            const v = r.exit === 0 ? tongoVerdict(r.bits, r.kind, (r as any).cell, q.length)
                                   : { http: 404 as const, why: `exit ${r.exit}` };
            table.push({ label, bits: r.bits, slot1: r.kind, http: v.http, why: v.why });
            return { r, v };
        };

        // 1. no records yet
        const a = await probe('issued, live, NO records', item, Q, CATEGORY_WALLET);
        expect(a.r.kind).toBe('VmStkNull');
        expect(a.v.http).toBe(404);

        // 2. whole-dict selector with no records
        const b = await probe('category 0, NO records', item, Q, 0n);
        expect(b.r.kind).toBe('VmStkNull');
        expect(b.v.http).toBe(404);

        // 3. records present, category hit
        await alice.send({ to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecord(alice.address) }) });
        const c = await probe('records present, category HIT', item, Q, CATEGORY_WALLET);
        expect(c.r.kind).toBe('VmStkCell');
        expect(c.v.http).toBe(200);

        // 4. records present, whole dict — must be the raw Hashmap root
        const d = await probe('records present, category 0 (whole dict)', item, Q, 0n);
        expect(d.r.kind).toBe('VmStkCell');
        expect(d.v.http).toBe(200);
        const root = (d.r as any).cell as Cell;
        // root form: label-prefixed Hashmap, NOT a HashmapE (which would open with
        // a maybe bit and, for one entry, look like `1` + a ref).
        expect(root.bits.length).toBeGreaterThan(0);
        expect(root.refs.length).toBeGreaterThan(0);

        // 5. records present, category MISS
        const e = await probe('records present, category MISS', item, Q, 0x1234n);
        expect(e.r.kind).toBe('VmStkNull');
        expect(e.v.http).toBe(404);

        // 6. a sub-subdomain one name cannot serve
        const f = await probe('sub-subdomain "\\0sub\\0"', item, Buffer.from('\0sub\0', 'binary'), CATEGORY_WALLET);
        expect(f.r.bits).toBe(0);
        expect(f.v.http).toBe(404);

        // 7. empty query
        const g0 = await probe('empty query', item, Buffer.alloc(0), CATEGORY_WALLET);
        expect(g0.r.bits).toBe(0);
        expect(g0.v.http).toBe(404);

        // 8. a name that has lapsed past expiry + the 90-day grace
        const lapse = 366 * 24 * 3600 + 91 * 24 * 3600;
        s.bc.now! += lapse;
        const h0 = await probe('past expiry + grace', item, Q, CATEGORY_WALLET);
        expect(h0.r.bits).toBe(0);
        expect(h0.v.http).toBe(404);
        s.bc.now! -= lapse;

        // 9. an unminted item
        const { bc: bc2, addr: un } = await unmintedItem(ITEM_CODE());
        const un1 = await dnsresolveRaw(bc2, un, Q, CATEGORY_WALLET);
        table.push({ label: 'unminted item', bits: un1.bits, slot1: un1.kind,
                     http: tongoVerdict(un1.bits, un1.kind, (un1 as any).cell, 1).http, why: 'owner == null' });
        expect(un1.bits).toBe(0);
        expect(un1.kind).toBe('VmStkNull');

        console.log('\n  path                                    bits  slot1         tongo');
        for (const t of table) {
            console.log(`  ${t.label.padEnd(38)} ${String(t.bits).padStart(4)}  ${t.slot1.padEnd(12)}  ` +
                `${t.http}  ${t.why}`);
        }
        console.log(`\n  NOT ONE PATH emits (bits != 0, EMPTY CELL) — the single shape that escapes`);
        console.log(`  dns.go's ErrNotResolved wrapping and reaches the caller as an HTTP 500.`);
        expect(table.filter(t => t.http === 500).length).toBe(0);
    });

    it('the empty-cell shape is unrepresentable: deleting the last record nulls the dict', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        await alice.send({ to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecord(alice.address) }) });
        await alice.send({ to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: null }) });
        const rec = await s.bc.runGetMethod(item, 'get_records', []);
        const count = rec.stackReader.readNumber();
        const dict = rec.stackReader.readCellOpt();
        const d = await dnsresolveRaw(s.bc, item, Buffer.from('\0', 'binary'), 0n);
        console.log(`\n  after deleting the only record: recordCount=${count}, records cell=${dict}`);
        console.log(`  dnsresolve(cat 0) -> bits=${d.bits} slot1=${d.kind}` +
            `   (the records==null arm returns BEFORE the whole-dict arm can hand back an empty root)`);
        expect(count).toBe(0);
        expect(dict).toBe(null);
        expect(d.kind).toBe('VmStkNull');
    });
});

describe('I7 — the reported resolved_bits is bounded (tonapi #5)', () => {
    it('never exceeds the query, at every byte length, and a ragged slice is still 70', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const { item } = await register(s, NAME_A, 2, alice);
        await alice.send({ to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecord(alice.address) }) });

        let worst = 0;
        for (const n of [1, 2, 3, 8, 16, 32, 64, 100, 120, 127]) {
            const q = Buffer.concat([Buffer.from([0]), Buffer.alloc(n - 1, 0x41)]).subarray(0, n);
            const r = await dnsresolveRaw(s.bc, item, q, CATEGORY_WALLET);
            const queryBits = n * 8;
            // dns.go:127 would do dom[bits/8:]; bits/8 > len(dom) is a Go panic.
            expect(r.bits).toBeLessThanOrEqual(queryBits);
            worst = Math.max(worst, r.bits - queryBits);
        }
        console.log(`\n  worst over-report across 1..127-byte queries: ${worst} bits ` +
            `(dom[bits/8:] can never index past len(dom), so tongo cannot panic)`);
        expect(worst).toBeLessThanOrEqual(0);

        // the lower half of the same contract: a ragged slice
        const ragged = beginCell().storeUint(0, 12).endCell();
        let raggedExit = 0;
        try {
            const rr = await s.bc.runGetMethod(item, 'dnsresolve',
                [{ type: 'slice', cell: ragged } as any, { type: 'int', value: CATEGORY_WALLET } as any]);
            raggedExit = rr.exitCode;
        } catch (e: any) {
            raggedExit = Number(/exit_code: (\d+)/.exec(e.message)?.[1] ?? -1);
        }
        console.log(`  a 12-bit (ragged) subdomain: exit ${raggedExit} (70 ERR_BAD_SUBDOMAIN, unchanged)`);
        expect(raggedExit).toBe(70);
    });
});
