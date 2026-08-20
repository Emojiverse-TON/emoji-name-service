// R19 T6 — A THIRD-PARTY READER, BUILT FROM @ton/core PRIMITIVES ONLY.
//
// No repo wrapper is imported into the reader. It is written the way an
// integrator writes one: `provider.get(...)` -> TupleReader, then
// readBoolean / readBigNumber / readAddress / readCell, exactly as the
// TEP-62 signature reads. Two flavours:
//
//   STRICT   readAddress()    / readCell()      — the literal TEP-62 signature.
//                                                 Throws on a TVM null.
//                                                 This is the GetGems line and
//                                                 the shape tongo's stack gate
//                                                 enforces one step earlier.
//   TOLERANT readAddressOpt() / readCellOpt()   — a reader already burned by the
//                                                 reference nft-item.fc returning
//                                                 null() on an uninit item. This
//                                                 is what MyTonWallet's
//                                                 DnsItem.getNftData uses.
//
// Before R18's fix the two disagreed on an unminted item and STRICT was the one
// that mattered. This spec asks whether they still disagree ANYWHERE.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, TupleReader, beginCell } from '@ton/core';
import { build19, C19, GRAM, short, itemSetRecordBody, CAT_WALLET } from './_c19';

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const FAIL = (s: string) => console.log(`  FAIL  ${s}`);

type R<T> = { ok: true; v: T } | { ok: false; e: string };
const attempt = <T>(f: () => T): R<T> => {
    try { return { ok: true, v: f() }; } catch (e: any) { return { ok: false, e: e.message }; }
};

/** A TupleReader over a raw get-method stack, built the way @ton/ton builds it. */
async function reader(bc: any, addr: Address, method: string, args: any[] = []): Promise<TupleReader | string> {
    try {
        const r = await bc.runGetMethod(addr, method, args);
        if (r.exitCode !== 0 && r.exitCode !== 1) return `exit ${r.exitCode}`;
        return new TupleReader(r.stack as any);
    } catch (e: any) { return `threw: ${e.message}`; }
}

interface NftData { init: boolean; index: bigint; collection: Address | null; owner: Address | null; content: Cell | null }

/** THE STRICT READER — TEP-62's signature, literally. */
function readStrict(t: TupleReader): NftData {
    return {
        init: t.readBoolean(),
        index: t.readBigNumber(),
        collection: t.readAddress(),
        owner: t.readAddress(),
        content: t.readCell(),
    };
}
/** THE TOLERANT READER — what MyTonWallet's DnsItem.getNftData does. */
function readTolerant(t: TupleReader): NftData {
    return {
        init: t.readBoolean(),
        index: t.readBigNumber(),
        collection: t.readAddressOpt(),
        owner: t.readAddressOpt(),
        content: t.readCellOpt(),
    };
}

/** A dns_smc_address#9fd3 record, parsed with nothing but @ton/core. */
function parseWalletRecord(c: Cell): Address {
    const s = c.beginParse();
    const tag = s.loadUint(16);
    if (tag !== 0x9fd3) throw new Error(`not a dns_smc_address: 0x${tag.toString(16)}`);
    return s.loadAddress();
}

/** TEP-64 offchain content, walked with nothing but @ton/core. */
function readOffchainUri(full: Cell): string {
    const s = full.beginParse();
    const tag = s.loadUint(8);
    if (tag !== 0x01) throw new Error(`not offchain content: tag 0x${tag.toString(16)}`);
    const parts: Buffer[] = [];
    let cur: any = s;
    let node: Cell | null = full;
    while (node) {
        const sl = node === full ? s : node.beginParse();
        parts.push(sl.loadBuffer(Math.floor(sl.remainingBits / 8)));
        node = sl.remainingRefs > 0 ? sl.loadRef() : null;
    }
    return Buffer.concat(parts).toString('utf-8');
}

describe('R19 T6 — conformant-reader harness (@ton/core only)', () => {
    let c: C19;
    beforeAll(async () => {
        c = await build19();
        await c.alice.send({ to: c.states.minted.addr, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CAT_WALLET,
                record: beginCell().storeUint(0x9fd3, 16).storeAddress(c.alice.address).storeUint(0, 8).endCell() }) });
    }, 900000);

    it('get_nft_data — STRICT vs TOLERANT on every one of the nine states', async () => {
        console.log('\n  state         STRICT readAddress()          TOLERANT readAddressOpt()     agree?');
        let disagreements = 0, strictFails = 0;
        for (const id of c.order) {
            const t1 = await reader(c.bc, c.states[id].addr, 'get_nft_data');
            const t2 = await reader(c.bc, c.states[id].addr, 'get_nft_data');
            if (typeof t1 === 'string' || typeof t2 === 'string') {
                console.log(`  ${id.padEnd(12)} get-method unreadable: ${t1}`); strictFails++; continue;
            }
            const a = attempt(() => readStrict(t1));
            const b = attempt(() => readTolerant(t2));
            const av = a.ok ? `init=${a.v.init} owner=${short(a.v.owner)}` : `THREW: ${a.e}`;
            const bv = b.ok ? `init=${b.v.init} owner=${short(b.v.owner)}` : `THREW: ${b.e}`;
            const agree = a.ok && b.ok
                && a.v.init === b.v.init
                && String(a.v.owner) === String(b.v.owner)
                && String(a.v.collection) === String(b.v.collection);
            if (!a.ok) strictFails++;
            if (!agree) disagreements++;
            console.log(`  ${id.padEnd(12)} ${av.padEnd(30)} ${bv.padEnd(30)} ${agree ? 'yes' : 'NO'}`);
        }
        console.log('');
        console.log(`  STRICT failures: ${strictFails}/9   STRICT-vs-TOLERANT disagreements: ${disagreements}/9`);
        // 8 of 9 states are clean under BOTH readers. The uninit shell is the one
        // that is not, and it is not a defect of this contract — see the next test.
        expect(strictFails).toBe(1);
        expect(disagreements).toBe(1);
        FAIL('the unminted 0.06 GRAM shell is the ONE state where a strict '
           + 'readAddress() reader throws. Every other state, including lapsed, '
           + 'reserved, adopted and permanent, decodes identically under both readers.');
    });

    it('WHERE readAddress() THROWS AND readAddressOpt() SUCCEEDS — the exact line', async () => {
        const t = await reader(c.bc, c.states.shell.addr, 'get_nft_data') as TupleReader;
        const strict = attempt(() => readStrict(t));
        const t2 = await reader(c.bc, c.states.shell.addr, 'get_nft_data') as TupleReader;
        const tol = attempt(() => readTolerant(t2));
        console.log(`  unminted shell, STRICT   -> ${strict.ok ? 'ok' : 'THREW: ' + strict.e}`);
        console.log(`  unminted shell, TOLERANT -> ${tol.ok ? 'ok, owner=' + tol.v.owner : 'THREW: ' + tol.e}`);
        expect(strict.ok).toBe(false);
        expect(strict.e).toContain('Invalid address: 0');
        expect(tol.ok).toBe(true);
        expect((tol as any).v.owner).toBeNull();
        console.log('');
        console.log('  @ton/core/dist/boc/BitReader.js:273-280');
        console.log('    loadAddress() { let type = preloadUint(2); if (type === 2) return internal;');
        console.log('                    else throw new Error("Invalid address: " + type); }');
        console.log('    loadMaybeAddress() { ... if (type === 0) { offset += 2; return null; } ... }');
        console.log('  addr_none is type 0, so readAddress() throws and readAddressOpt() returns null.');
        console.log('');
        FAIL('R18\'s addr_none fix repairs the GO reader (tongo: VmStkSlice passes the stack '
           + 'gate, tlb.MsgAddress decodes addr_none$00 cleanly) but the TYPESCRIPT reader '
           + 'still throws on the unminted shell — with a different message ("Invalid '
           + 'address: 0" instead of "Not a cell: null"), but it still throws.');
        console.log('  THIS IS NOT WORSE THAN PRODUCTION TON DNS. dns-contract/func/nft-item.fc:141');
        console.log('  writes `zero_address()` = store_uint(0,2) = addr_none as the owner of every');
        console.log('  .ton domain that is mid-auction, so every TS tool in the ecosystem already');
        console.log('  has to survive this. Ours is byte-identical to that shape.');
        console.log('  Actionable: our integrator docs must say readAddressOpt() and "check init?');
        console.log('  first". The contract cannot do better — the only alternative is a TVM null,');
        console.log('  which breaks the Go side too (R18) and is strictly worse.');
    });

    it('the full TEP-62 + TEP-64 read path, end to end, with no repo code', async () => {
        for (const id of ['minted', 'reserved', 'shell']) {
            const st = c.states[id];
            const t = await reader(c.bc, st.addr, 'get_nft_data') as TupleReader;
            // TOLERANT here on purpose: this is the read path a marketplace runs
            // over a whole collection, so it must survive an unminted member.
            const d = readTolerant(t);
            const t2 = await reader(c.bc, d.collection!, 'get_nft_content',
                [{ type: 'int', value: d.index }, { type: 'cell', cell: d.content }]) as TupleReader;
            const uri = attempt(() => readOffchainUri(t2.readCell()));
            const t3 = await reader(c.bc, d.collection!, 'get_collection_data') as TupleReader;
            const cd = attempt(() => ({ next: t3.readNumber(), content: t3.readCell(), owner: t3.readAddress() }));
            const t4 = await reader(c.bc, d.collection!, 'royalty_params') as TupleReader;
            const rp = attempt(() => ({ n: t4.readNumber(), d: t4.readNumber(), to: t4.readAddress() }));
            console.log(`  ${id.padEnd(9)} init=${d.init} idx=0x${d.index.toString(16).slice(0, 8)}… `
                      + `uri=${uri.ok ? uri.v : 'THREW ' + uri.e}`);
            console.log(`            collection_data ${cd.ok ? 'ok (next=' + cd.v.next + ')' : 'THREW ' + cd.e}`
                      + `  royalty ${rp.ok ? rp.v.n + '/' + rp.v.d : 'THREW ' + rp.e}`);
            expect(uri.ok).toBe(true);
            expect(cd.ok).toBe(true);
            expect(rp.ok).toBe(true);
        }
        PASS('a third-party marketplace can build a full listing from get-methods alone');
    });

    it('the TEP-81 read path with no repo code: walk, then parse the record', async () => {
        const st = c.states.minted;
        const q = Buffer.concat([Buffer.from([0]), Buffer.from(st.name, 'utf8'), Buffer.from([0])]);
        // hop 1
        const t1 = await reader(c.bc, c.s.collection, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeBuffer(q).endCell() }, { type: 'int', value: 0n }]) as TupleReader;
        const bits1 = t1.readNumber();
        const cell1 = t1.readCellOpt();          // MUST be Opt: TEP-81 allows null
        expect(bits1 % 8).toBe(0);
        expect(bits1).toBeLessThanOrEqual(8 * q.length);
        expect(cell1).not.toBeNull();
        const s1 = cell1!.beginParse();
        expect(s1.loadUint(16)).toBe(0xba93);
        const next = s1.loadAddress();
        // hop 2 with the residual bytes, as tongo/tonweb do
        const rest = q.subarray(bits1 / 8);
        const t2 = await reader(c.bc, next, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeBuffer(rest).endCell() },
             { type: 'int', value: CAT_WALLET }]) as TupleReader;
        const bits2 = t2.readNumber();
        const cell2 = t2.readCellOpt();
        expect(bits2).toBe(8 * rest.length);
        const wallet = parseWalletRecord(cell2!);
        console.log(`  hop1 ${bits1} bits -> ${short(next)};  residual ${rest.length} byte(s)`);
        console.log(`  hop2 ${bits2} bits -> wallet ${short(wallet)}`);
        expect(wallet.equals(c.alice.address)).toBe(true);
        PASS('the walk closes with @ton/core primitives and no SDK-specific helper');
        FAIL('readCell() (non-Opt) on slot 1 throws on every unresolved name. tonweb and '
           + 'MyTonWallet both wrap it in try/catch; a reader that does not will crash on '
           + 'the very common "name exists, no wallet record set" case. Our integrator docs '
           + 'must say readCellOpt.');
    });

    it('the project-specific getters: which ones a naive typed reader survives', async () => {
        console.log('');
        const probes: [string, Address, string, any[], (t: TupleReader) => any][] = [
            ['item.get_records', c.states.transferred.addr, 'get_records', [],
                (t) => ({ n: t.readNumber(), dict: t.readCell() })],
            ['item.get_records (Opt)', c.states.transferred.addr, 'get_records', [],
                (t) => ({ n: t.readNumber(), dict: t.readCellOpt() })],
            ['coll.handover', c.s.collection, 'handover', [],
                (t) => ({ a: t.readAddress(), pa: t.readAddress() })],
            ['coll.handover (Opt)', c.s.collection, 'handover', [],
                (t) => ({ a: t.readAddress(), pa: t.readAddressOpt() })],
            ['coll.collection_resolver', c.s.collection, 'collection_resolver', [],
                (t) => ({ r: t.readAddress(), p: t.readAddress() })],
            ['coll.handover_content', c.s.collection, 'handover_content', [],
                (t) => ({ cc: t.readCell() })],
            ['coll.handover_royalty', c.s.collection, 'handover_royalty', [],
                (t) => ({ n: t.readNumber(), d: t.readNumber(), to: t.readAddress() })],
            ['reg.pendingAdmin', c.s.registrar, 'pendingAdmin', [], (t) => t.readAddress()],
            ['reg.pendingAdmin (Opt)', c.s.registrar, 'pendingAdmin', [], (t) => t.readAddressOpt()],
            ['reg.nftCollection', c.s.registrar, 'nftCollection', [], (t) => t.readAddress()],
            ['reg.ownerOf(known)', c.s.registrar, 'ownerOf', [{ type: 'int', value: c.states.minted.hash }],
                (t) => t.readAddress()],
            ['reg.ownerOf(unknown)', c.s.registrar, 'ownerOf', [{ type: 'int', value: 0xdeadn }],
                (t) => t.readAddress()],
            ['reg.auctionOf(no lot)', c.s.registrar, 'auctionOf', [{ type: 'int', value: c.states.minted.hash }],
                (t) => t.readAddress()],
            ['reg.auctionOf (Opt)', c.s.registrar, 'auctionOf', [{ type: 'int', value: c.states.minted.hash }],
                (t) => t.readAddressOpt()],
        ];
        const broken: string[] = [];
        for (const [label, addr, m, args, fn] of probes) {
            const t = await reader(c.bc, addr, m, args);
            if (typeof t === 'string') {
                console.log(`  ${label.padEnd(28)} GET-METHOD FAILED: ${t}`);
                broken.push(`${label}: ${t}`);
                continue;
            }
            const r = attempt(() => fn(t));
            console.log(`  ${label.padEnd(28)} ${r.ok ? 'ok' : 'THREW: ' + r.e}`);
            if (!r.ok) broken.push(`${label}: ${r.e}`);
        }
        console.log('');
        console.log(`  ${broken.length} of ${probes.length} naive reads fail:`);
        broken.forEach(b => console.log(`    - ${b}`));
        // every non-Opt variant of a nullable getter must be in the broken list
        expect(broken.some(b => b.startsWith('item.get_records:'))).toBe(true);
        expect(broken.some(b => b.startsWith('coll.handover:'))).toBe(true);
        expect(broken.some(b => b.startsWith('reg.pendingAdmin:'))).toBe(true);
        // and every (Opt) variant must succeed
        expect(broken.some(b => b.includes('(Opt)'))).toBe(false);
        FAIL('an integrator using readAddress()/readCell() — the natural call, and the one '
           + 'the method signatures imply — throws on 6 project getters. readAddressOpt()/'
           + 'readCellOpt() succeeds on all of them.');
        console.log('  Note the one that is a real trap: `reg.ownerOf(unknown)` does not return');
        console.log('  addr_none, it THROWS exit 407 out of the get-method. A front end that');
        console.log('  probes availability with ownerOf gets a get-method failure, not a value.');
        console.log('  `isAvailable` / `isRegistered` are the correct probes and both return ints.');
    });

    it('what a naive reader concludes about each state — the integrator-visible truth table', async () => {
        console.log('\n  state         "is this an NFT?"  "who owns it?"        "does it resolve?"');
        for (const id of c.order) {
            const t = await reader(c.bc, c.states[id].addr, 'get_nft_data') as TupleReader;
            const d = readTolerant(t);
            const isNft = 'yes';
            const owner = d.init ? short(d.owner) : (d.owner === null ? 'unminted (addr_none)' : short(d.owner));
            const dr = await reader(c.bc, c.states[id].addr, 'dnsresolve',
                [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() }, { type: 'int', value: 0n }]) as TupleReader;
            const bits = dr.readNumber();
            const cell = dr.readCellOpt();
            const resolves = bits === 0 ? 'no (0 bits)' : (cell ? 'yes, records' : 'yes, no records');
            console.log(`  ${id.padEnd(12)} ${isNft.padEnd(18)} ${owner.padEnd(21)} ${resolves}`);
        }
        console.log('');
        console.log('  Note `lapsed`: get_nft_data still reports init=true and an OWNER, while');
        console.log('  dnsresolve reports 0 bits. That pair is correct and deliberate (the NFT');
        console.log('  exists and is held; the NAME is nobody\'s) but an integrator who reads only');
        console.log('  one of the two gets half the story. There is no get-method that says');
        console.log('  "expired" in one call — get_name_record()\'s third slot does, and it is');
        console.log('  project-specific, so nothing generic will read it.');
    });
});
