/**
 * R27/NFT-1 — THE CLIENT DECODE MATRIX.
 *
 * Every get-method on the item and the collection, on every state an ordinary
 * user can be in, decoded the way REAL client libraries decode it:
 *
 *   STRICT  @ton/core TupleReader.readAddress() / readCell() / readNumber()
 *           — what GetGems, most dapps and every hand-rolled `runMethod` caller
 *             use, and what tongo's generated decoders gate on.
 *   OPT     readAddressOpt() / readCellOpt() — what our own wrapper uses.
 *
 * The question is not "is the stack conformant" (R19 answered that); it is
 * "which of the two spellings blows up, and on which state".
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, TupleReader, beginCell } from '@ton/core';
import { createHash } from 'crypto';
import { build19, C19, CAT_WALLET, stackKinds, isAddrNone, internalName, g, short } from '../../round19/conformance/_c19';
import { applyFeeSchedule, MAINNET_LIVE, scheduleMismatches } from '../../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);

let c: C19;

/** Run a get method, return the raw stack + kinds, never throw. */
async function raw(addr: Address, method: string, args: any[] = []) {
    try {
        const r = await c.bc.runGetMethod(addr, method, args as any);
        if (r.exitCode !== 0 && r.exitCode !== 1) return { ok: false, err: `exit ${r.exitCode}`, stack: [] as any[] };
        return { ok: true, err: '', stack: r.stack as any[], kinds: stackKinds(r.stack as any[]) };
    } catch (e: any) {
        return { ok: false, err: `throw: ${e.message}`, stack: [] as any[] };
    }
}

/** Apply a reader recipe to a fresh TupleReader; return 'ok' or the thrown message. */
function decode(stack: any[], fn: (t: TupleReader) => void): string {
    try { fn(new TupleReader(stack as any)); return 'ok'; }
    catch (e: any) { return `THROW: ${e.message}`; }
}

beforeAll(async () => {
    c = await build19();
    applyFeeSchedule(c.bc, MAINNET_LIVE);
    expect(scheduleMismatches(c.bc, MAINNET_LIVE)).toEqual([]);
}, 600_000);

describe('R27/NFT-1 · get_nft_data, decoded strictly and loosely', () => {
    it('the matrix', async () => {
        log();
        log('state        | stack kinds                             | STRICT readAddress on owner        | OPT');
        log('-------------|----------------------------------------|------------------------------------|-----');
        const rows: any[] = [];
        for (const id of c.order) {
            const st = c.states[id];
            const r = await raw(st.addr, 'get_nft_data');
            if (!r.ok) { log(`${id.padEnd(12)} | ${r.err}`); continue; }
            // TEP-62 strict: init?, index, collection, owner, content
            const strict = decode(r.stack, t => {
                t.readBoolean(); t.readBigNumber(); t.readAddress(); t.readAddress(); t.readCell();
            });
            const opt = decode(r.stack, t => {
                t.readBoolean(); t.readBigNumber(); t.readAddress(); t.readAddressOpt(); t.readCellOpt();
            });
            const kinds = (r.kinds ?? []).join(',').replace(/VmStk/g, '');
            log(`${id.padEnd(12)} | ${kinds.padEnd(38)} | ${strict.slice(0, 34).padEnd(34)} | ${opt}`);
            rows.push({ id, strict, opt, kinds: r.kinds });
        }
        log();
        // Every state must present the tongo stack shape.
        for (const r of rows) {
            expect(r.kinds).toEqual(['VmStkTinyInt', 'VmStkTinyInt', 'VmStkSlice', 'VmStkSlice', 'VmStkCell']);
            expect(r.opt).toBe('ok');
        }
        const strictFails = rows.filter(r => r.strict !== 'ok').map(r => r.id);
        log(`STRICT readAddress() throws on: ${strictFails.length ? strictFails.join(', ') : '(none)'}`);
    }, 600_000);

    it('content: what a marketplace renders (get_nft_content composition)', async () => {
        log();
        for (const id of c.order) {
            const st = c.states[id];
            const d = await raw(st.addr, 'get_nft_data');
            if (!d.ok) { log(`${id}: ${d.err}`); continue; }
            const individual = (d.stack[3 + 1] as any).cell as Cell;
            const full = await c.bc.runGetMethod(c.s.collection, 'get_nft_content', [
                { type: 'int', value: st.hash } as any,
                { type: 'cell', cell: individual } as any,
            ]);
            const uriCell = full.stackReader.readCell();
            const s = uriCell.beginParse();
            const tag = s.loadUint(8);
            // snake: this cell's remaining bytes, then follow ref 0
            let bytes = Buffer.alloc(0);
            let cur = s;
            for (;;) {
                bytes = Buffer.concat([bytes, cur.loadBuffer(Math.floor(cur.remainingBits / 8))]);
                if (cur.remainingRefs === 0) break;
                cur = cur.loadRef().beginParse();
            }
            log(`${id.padEnd(12)} tag 0x${tag.toString(16).padStart(2, '0')}  "${bytes.toString('utf8')}"`);
        }
    }, 600_000);
});

describe('R27/NFT-2 · get_domain / get_full_domain — the .ton-family readers', () => {
    it('the matrix, with the sha256(domain)==index self-check every reader can run', async () => {
        log();
        log('state        | get_domain (utf8)   | bytes | sha256==index | get_full_domain');
        log('-------------|---------------------|-------|---------------|-----------------');
        const empty: string[] = [];
        for (const id of c.order) {
            const st = c.states[id];
            const gd = await raw(st.addr, 'get_domain');
            const gf = await raw(st.addr, 'get_full_domain');
            if (!gd.ok) { log(`${id.padEnd(12)} | ${gd.err}`); continue; }
            const cell = (gd.stack[0] as any).cell as Cell;
            const sl = cell.beginParse();
            const buf = sl.loadBuffer(Math.floor(sl.remainingBits / 8));
            const h = BigInt('0x' + createHash('sha256').update(buf).digest('hex'));
            const fc = (gf.stack[0] as any).cell as Cell;
            const fsl = fc.beginParse();
            const fbuf = fsl.loadBuffer(Math.floor(fsl.remainingBits / 8));
            if (buf.length === 0) empty.push(id);
            log(`${id.padEnd(12)} | ${(buf.toString('utf8') || '(EMPTY)').padEnd(19)} | ${String(buf.length).padEnd(5)} `
              + `| ${(buf.length ? (h === st.hash ? 'yes' : 'NO') : 'n/a').padEnd(13)} `
              + `| ${JSON.stringify(fbuf.toString('utf8'))}`);
        }
        log();
        log(`get_domain is EMPTY on: ${empty.join(', ') || '(none)'}`);
    }, 600_000);
});

describe('R27/NFT-3 · dnsresolve on the item — the state every new holder is in', () => {
    it('"registered, no wallet record yet": what comes back and who can decode it', async () => {
        log();
        const query = Buffer.from([0]);         // the trailing "\0" the collection leaves
        const cases: { id: string; cat: bigint; label: string }[] = [];
        for (const id of c.order) {
            cases.push({ id, cat: CAT_WALLET, label: 'wallet' });
            cases.push({ id, cat: 0n, label: 'cat 0 (whole set)' });
        }
        log('state        | category          | bits | slot1 kind  | STRICT readCell | OPT readCellOpt');
        log('-------------|-------------------|------|-------------|-----------------|----------------');
        const strictThrows: string[] = [];
        for (const cs of cases) {
            const st = c.states[cs.id];
            const sliceCell = beginCell().storeBuffer(query).endCell();
            let r: any;
            try {
                r = await c.bc.runGetMethod(st.addr, 'dnsresolve', [
                    { type: 'slice', cell: sliceCell } as any,
                    { type: 'int', value: cs.cat } as any,
                ]);
            } catch (e: any) { log(`${cs.id} ${cs.label}: threw ${e.message}`); continue; }
            if (r.exitCode !== 0 && r.exitCode !== 1) { log(`${cs.id.padEnd(12)} | ${cs.label.padEnd(17)} | exit ${r.exitCode}`); continue; }
            const kinds = stackKinds(r.stack as any[]);
            const bits = Number((r.stack[0] as any).value);
            const strict = decode(r.stack as any[], t => { t.readNumber(); t.readCell(); });
            const opt = decode(r.stack as any[], t => { t.readNumber(); t.readCellOpt(); });
            if (strict !== 'ok') strictThrows.push(`${cs.id}/${cs.label}`);
            log(`${cs.id.padEnd(12)} | ${cs.label.padEnd(17)} | ${String(bits).padEnd(4)} | ${kinds[1].replace('VmStk', '').padEnd(11)} `
              + `| ${strict.slice(0, 15).padEnd(15)} | ${opt}`);
        }
        log();
        log(`STRICT (readNumber + readCell) throws on: ${strictThrows.join(', ') || '(none)'}`);
    }, 600_000);

    it('after the holder writes the wallet record, the same reads succeed', async () => {
        log();
        const item = c.states.minted.addr;
        const walletRecord = beginCell().storeUint(0x9fd3, 16).storeAddress(c.alice.address).storeUint(0, 8).endCell();
        const body = beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0n, 64)
            .storeUint(CAT_WALLET, 256).storeRef(walletRecord).endCell();
        const res = await c.alice.send({ to: item, value: 20_000_000n, body });   // Tonkeeper nftLinkAmount
        const tx = res.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
        log(`ChangeDnsRecord(wallet) @ 0.02 -> exit ${(tx!.description as any).computePhase.exitCode}`);
        const sliceCell = beginCell().storeBuffer(Buffer.from([0])).endCell();
        for (const [label, cat] of [['wallet', CAT_WALLET], ['cat 0', 0n]] as [string, bigint][]) {
            const r = await c.bc.runGetMethod(item, 'dnsresolve', [
                { type: 'slice', cell: sliceCell } as any, { type: 'int', value: cat } as any]);
            const kinds = stackKinds(r.stack as any[]);
            const strict = decode(r.stack as any[], t => { t.readNumber(); t.readCell(); });
            log(`  ${label.padEnd(8)} bits ${Number((r.stack[0] as any).value)}  kind ${kinds[1]}  strict ${strict}`);
            expect(strict).toBe('ok');
        }
    }, 600_000);
});

describe('R27/NFT-4 · the project-specific getters', () => {
    it('get_name_data / get_name_record / get_tier / get_records, strict and opt', async () => {
        log();
        for (const id of c.order) {
            const st = c.states[id];
            const nd = await raw(st.addr, 'get_name_data');
            const nr = await raw(st.addr, 'get_name_record');
            const tr = await raw(st.addr, 'get_tier');
            const rc = await raw(st.addr, 'get_records');
            const ndStrict = nd.ok ? decode(nd.stack, t => {
                t.readBigNumber(); t.readAddress(); t.readNumber(); t.readNumber(); t.readBoolean();
            }) : nd.err;
            const rcStrict = rc.ok ? decode(rc.stack, t => { t.readNumber(); t.readCell(); }) : rc.err;
            const rcOpt = rc.ok ? decode(rc.stack, t => { t.readNumber(); t.readCellOpt(); }) : rc.err;
            log(`${id.padEnd(12)} name_data strict:${ndStrict.slice(0, 26).padEnd(26)} `
              + `records strict:${rcStrict.slice(0, 18).padEnd(18)} opt:${rcOpt}`);
            expect(nr.ok).toBe(true);
            expect(tr.ok).toBe(true);
        }
    }, 600_000);
});
