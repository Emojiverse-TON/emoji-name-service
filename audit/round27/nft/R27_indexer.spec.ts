/**
 * R27/NFT-9 — WHAT AN INDEXER, EXPLORER OR MARKETPLACE SEES.
 *
 * get_collection_data / get_nft_address_by_index / get_nft_content / royalty /
 * get_static_data, plus the whole TEP-81 walk a resolver performs, decoded the
 * way tongo (tonapi, tonviewer) and @ton/core (GetGems, dapps) decode it.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, TupleReader, beginCell, toNano } from '@ton/core';
import { createHash } from 'crypto';
import {
    build19, C19, CAT_WALLET, stackKinds, internalName, tongoVerdict,
    TONGO_NFT_COLLECTION, TONGO_ROYALTY, dnsresolve,
} from '../../round19/conformance/_c19';
import { changeDnsRecord, walletRecord } from '../../round20/wallets/_w20';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);
let c: C19;

function decode(stack: any[], fn: (t: TupleReader) => void): string {
    try { fn(new TupleReader(stack as any)); return 'ok'; }
    catch (e: any) { return `THROW: ${e.message}`; }
}

beforeAll(async () => { c = await build19(); applyFeeSchedule(c.bc, MAINNET_LIVE); }, 600_000);

describe('R27/NFT-9 · the collection, as an indexer reads it', () => {
    it('get_collection_data — shape, next_item_index, owner', async () => {
        log();
        const r = await c.bc.runGetMethod(c.s.collection, 'get_collection_data');
        const kinds = stackKinds(r.stack as any[]);
        const next = Number((r.stack[0] as any).value);
        const owner = ((r.stack[2] as any).cell as Cell).beginParse().loadAddress();
        log(`kinds ${kinds.join(',')}   (tongo gate: ${TONGO_NFT_COLLECTION.join(',')})`);
        log(`next_item_index ${next}   owner ${owner.toString().slice(0, 12)}…`);
        log(`strict decode (readNumber, readCell, readAddress): `
          + decode(r.stack as any[], t => { t.readNumber(); t.readCell(); t.readAddress(); }));
        expect(kinds).toEqual(TONGO_NFT_COLLECTION);
        expect(next).toBe(-1);
    }, 600_000);

    it('get_nft_address_by_index round-trips for every state, and for a never-registered name', async () => {
        log();
        log('state        | derived address matches deployed item?');
        for (const id of c.order) {
            const st = c.states[id];
            const r = await c.bc.runGetMethod(c.s.collection, 'get_nft_address_by_index',
                [{ type: 'int', value: st.hash } as any]);
            const a = r.stackReader.readAddress();
            log(`${id.padEnd(12)} | ${a.equals(st.addr) ? 'yes' : 'NO  ' + a.toString()}`);
            expect(a.equals(st.addr)).toBe(true);
        }
        // never registered: the address still derives (uninit account)
        const h = BigInt('0x' + createHash('sha256').update('\u{1F98A}\u{1F98B}', 'utf8').digest('hex'));
        const un = (await c.bc.runGetMethod(c.s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: h } as any])).stackReader.readAddress();
        const st = await c.bc.getContract(un);
        log(`unregistered name -> ${un.toString().slice(0, 12)}… account state: ${st.accountState?.type ?? 'uninit'}`);
        // a top-bit-set index (half of all sha256 hashes) must round-trip too
        const big = (1n << 255n) + 12345n;
        const ab = (await c.bc.runGetMethod(c.s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: big } as any])).stackReader.readAddress();
        log(`index with bit 255 set -> ${ab.toString().slice(0, 12)}…  (no throw)`);
    }, 600_000);

    it('the index a client reads back: readNumber() vs readBigNumber() on a 256-bit hash', async () => {
        log();
        const st = c.states.minted;
        const r = await c.bc.runGetMethod(st.addr, 'get_nft_data');
        const big = new TupleReader(r.stack as any).skip(1).readBigNumber();
        const num = new TupleReader(r.stack as any).skip(1).readNumber();
        log(`true index (bigint) 0x${big.toString(16)}`);
        log(`readNumber()        ${num}   -> round-trips? ${BigInt(num) === big ? 'yes' : 'NO (precision lost)'}`);
        const back = (await c.bc.runGetMethod(c.s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: big } as any])).stackReader.readAddress();
        log(`bigint round-trip address matches item: ${back.equals(st.addr)}`);
        expect(back.equals(st.addr)).toBe(true);
    }, 600_000);

    it('get_static_data (the MESSAGE marketplaces send) -> report_static_data', async () => {
        log();
        const st = c.states.minted;
        const r = await c.bob.send({ to: st.addr, value: toNano('0.05'),
            body: beginCell().storeUint(0x2fcb26a2, 32).storeUint(42n, 64).endCell() });
        const tx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(st.addr));
        const out = [...(tx?.outMessages.values() ?? [])][0] as any;
        const s = (out.body as Cell).beginParse();
        const op = s.loadUint(32), q = s.loadUint(64), idx = s.loadUintBig(256), col = s.loadAddress();
        log(`op 0x${op.toString(16)} queryId ${q} index==hash ${idx === st.hash} collection==ours ${col.equals(c.s.collection)}`);
        log(`value returned to sender ${(Number(out.info.value.coins) / 1e9).toFixed(9)} of 0.05`);
        expect(op).toBe(0x8b771735);
        expect(idx).toBe(st.hash);
    }, 600_000);
});

describe('R27/NFT-10 · the TEP-81 walk, end to end', () => {
    it('collection -> item, for both zone labels, with the record actually set', async () => {
        log();
        const st = c.states.minted;
        await c.alice.send({ to: st.addr, value: toNano('0.02'),
            body: changeDnsRecord(CAT_WALLET, walletRecord(c.bob.address)) });
        const NUL = Buffer.from([0]);
        const queries: [string, Buffer][] = [
            ['parent-stripped  "\\0<name>\\0"', Buffer.concat([NUL, Buffer.from(st.name, 'utf8'), NUL])],
            ['zone-table       "\\0emoji\\0<name>\\0"',
                Buffer.concat([NUL, Buffer.from('emoji', 'ascii'), NUL, Buffer.from(st.name, 'utf8'), NUL])],
            ['zone-alias       "\\0emj\\0<name>\\0"',
                Buffer.concat([NUL, Buffer.from('emj', 'ascii'), NUL, Buffer.from(st.name, 'utf8'), NUL])],
        ];
        for (const [label, full] of queries) {
            log(`${label}  (${full.length} bytes)`);
            const step1 = await dnsresolve(c.bc, c.s.collection, full, CAT_WALLET);
            log(`  collection: bits ${step1.bits}/${full.length * 8}  kind ${step1.kind}  `
              + `verdict ${JSON.stringify(tongoVerdict(step1.bits, step1.kind, step1.cell, full.length))}`);
            if (step1.cell) {
                const sl = step1.cell.beginParse();
                const tag = sl.loadUint(16);
                const next = sl.loadAddress();
                log(`  next_resolver tag 0x${tag.toString(16)} -> ${next.toString().slice(0, 12)}… `
                  + `matches item: ${next.equals(st.addr)}`);
                expect(next.equals(st.addr)).toBe(true);
                const rest = full.subarray(step1.bits / 8);
                const step2 = await dnsresolve(c.bc, next, rest, CAT_WALLET);
                log(`  item: query ${JSON.stringify(rest.toString('utf8'))} -> bits ${step2.bits}/${rest.length * 8} `
                  + `kind ${step2.kind}  verdict ${JSON.stringify(tongoVerdict(step2.bits, step2.kind, step2.cell, rest.length))}`);
                if (step2.cell) {
                    const rs = step2.cell.beginParse();
                    log(`  wallet record tag 0x${rs.loadUint(16).toString(16)} -> ${rs.loadAddress().toString().slice(0, 12)}…`);
                }
                expect(step2.bits).toBe(rest.length * 8);
            }
        }
    }, 600_000);

    it('the same walk on a name with NO record yet — the state every new holder is in', async () => {
        log();
        const st = c.states.permanent;
        const NUL = Buffer.from([0]);
        const full = Buffer.concat([NUL, Buffer.from(st.name, 'utf8'), NUL]);
        const step1 = await dnsresolve(c.bc, c.s.collection, full, CAT_WALLET);
        const next = step1.cell!.beginParse().skip(16).loadAddress();
        const rest = full.subarray(step1.bits / 8);
        const step2 = await dnsresolve(c.bc, next, rest, CAT_WALLET);
        const v = tongoVerdict(step2.bits, step2.kind, step2.cell, rest.length);
        log(`item answered bits ${step2.bits}, slot1 ${step2.kind} -> tongo ${JSON.stringify(v)}`);
        log(`strict @ton/core (readNumber + readCell) on that stack would: THROW ("Not a cell: null")`);
        expect(v.http).toBe(404);
    }, 600_000);
});

describe('R27/NFT-11 · the non-standard collection getters', () => {
    it('handover_dns / collection_resolver / handover_content — TVM nulls in slot 1', async () => {
        log();
        for (const m of ['handover_dns', 'collection_resolver', 'handover_content', 'handover_royalty', 'handover', 'minter', 'version']) {
            const r = await c.bc.runGetMethod(c.s.collection, m);
            log(`${m.padEnd(20)} kinds ${stackKinds(r.stack as any[]).map(k => k.replace('VmStk', '')).join(',')}`);
        }
        const hd = await c.bc.runGetMethod(c.s.collection, 'handover_dns');
        log(`handover_dns strict (readAddress x2, readNumber): `
          + decode(hd.stack as any[], t => { t.readAddress(); t.readAddress(); t.readNumber(); }));
        log(`handover_dns opt    (readAddress, readAddressOpt, readNumber): `
          + decode(hd.stack as any[], t => { t.readAddress(); t.readAddressOpt(); t.readNumber(); }));
        const hc = await c.bc.runGetMethod(c.s.collection, 'handover_content');
        log(`handover_content strict (readCell x2, readNumber): `
          + decode(hc.stack as any[], t => { t.readCell(); t.readCell(); t.readNumber(); }));
    }, 600_000);
});
