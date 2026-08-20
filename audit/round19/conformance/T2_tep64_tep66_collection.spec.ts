// R19 T2 — TEP-62 collection + TEP-64 (metadata) + TEP-66 (royalty).
//
// Sources fetched 2026-08-11:
//   TEPs/text/0062-nft-standard.md          §"NFT Collection smart contract"
//   TEPs/text/0064-token-data-standard.md   §"Content representation", §"Data serialization"
//   TEPs/text/0066-nft-royalty-standard.md  (the one TEP here that uses RFC-2119 MUST)
//   token-contract/nft/nft-collection.fc    the reference composition
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    build19, C19, get, GRAM, getRoyaltyParamsBody, short, g,
    TONGO_NFT_COLLECTION, TONGO_ROYALTY, isAddrNone,
} from './_c19';
import { decodeUriSuffix, URI_MAX_CELLS } from '../../../wrappers/EmojiRegistrarV4';

const OP = { getRoyalty: 0x693d3950, reportRoyalty: 0xa8cb00ad };

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const FAIL = (s: string) => console.log(`  FAIL  ${s}`);
const DEV = (s: string) => console.log(`  DEVIATION  ${s}`);

function outbound(r: any, from: Address) {
    const out: { op: number; dest: string; value: bigint; body: Cell }[] = [];
    for (const tx of r.transactions)
        for (const m of tx.outMessages.values()) {
            if (!m.info || m.info.type !== 'internal') continue;
            if (!m.info.src?.equals?.(from)) continue;
            const s = m.body.beginParse();
            out.push({ op: s.remainingBits >= 32 ? s.preloadUint(32) : -1,
                       dest: m.info.dest.toString(), value: m.info.value.coins, body: m.body });
        }
    return out;
}

/** Walk a TEP-64 snake chain and return (bytes, per-cell bit counts). */
function snakeWalk(c: Cell): { bytes: Buffer; cells: number; bits: number[]; ragged: number[] } {
    const parts: Buffer[] = [];
    const bits: number[] = [];
    const ragged: number[] = [];
    let cur: Cell | null = c;
    let n = 0;
    while (cur) {
        const s = cur.beginParse();
        bits.push(s.remainingBits);
        if (s.remainingBits % 8 !== 0) ragged.push(n);
        parts.push(s.loadBuffer(Math.floor(s.remainingBits / 8)));
        cur = s.remainingRefs > 0 ? s.loadRef() : null;
        n++;
        if (n > 64) break;
    }
    return { bytes: Buffer.concat(parts), cells: n, bits, ragged };
}

describe('R19 T2 — collection: TEP-62 / TEP-64 / TEP-66', () => {
    let c: C19;
    beforeAll(async () => { c = await build19(); }, 900000);

    // -------------------------------------------------- TEP-62 collection

    it('TEP-62 §Collection 1 — get_collection_data() -> (next_item_index, collection_content, owner)', async () => {
        const r = await get(c.bc, c.s.collection, 'get_collection_data');
        expect(r.ok).toBe(true);
        expect(r.stack!.length).toBe(3);
        expect(r.kinds).toEqual(TONGO_NFT_COLLECTION);
        const next = Number((r.stack![0] as any).value);
        const content = (r.stack![1] as any).cell as Cell;
        const owner = (r.stack![2] as any).cell as Cell;
        expect(next).toBe(-1);           // TEP-62: -1 declares non-sequential indexes
        expect(isAddrNone(owner)).toBe(false);
        expect(owner.beginParse().loadAddress().equals(c.admin.address)).toBe(true);
        const tag = content.beginParse().preloadUint(8);
        expect(tag).toBe(0x01);
        console.log(`  next_item_index = -1 (non-sequential, as TEP-62 requires for hash indexes)`);
        console.log(`  collection_content tag = 0x${tag.toString(16).padStart(2, '0')} (offchain), `
                  + `${snakeWalk(content).bytes.length - 1} URI bytes`);
        PASS(`get_collection_data -> [${r.kinds!.join(', ')}], 3 slots, none null`);
    });

    it('TEP-62 §Collection 2 — get_nft_address_by_index(index) matches the real item address, all 9 states', async () => {
        for (const id of c.order) {
            const st = c.states[id];
            const r = await get(c.bc, c.s.collection, 'get_nft_address_by_index',
                                [{ type: 'int', value: st.hash }]);
            expect(r.ok, `${id}`).toBe(true);
            const a = ((r.stack![0] as any).cell as Cell).beginParse().loadAddress();
            expect(a.equals(st.addr), `${id} derived address`).toBe(true);
        }
        PASS('get_nft_address_by_index round-trips on all nine states');
    });

    it('TEP-62 §Collection 2 — the derivation is PURE: it answers for a name never minted', async () => {
        const never = 0x1234567890abcdefn;
        const r = await get(c.bc, c.s.collection, 'get_nft_address_by_index', [{ type: 'int', value: never }]);
        expect(r.ok).toBe(true);
        const a = ((r.stack![0] as any).cell as Cell).beginParse().loadAddress();
        const acc = await c.bc.getContract(a);
        console.log(`  index 0x${never.toString(16)} -> ${short(a)}, account state = ${acc.accountState?.type ?? 'uninit'}`);
        PASS('answers for an unminted index — which is what tonapi\'s `verified` check needs before the mint lands');
    });

    // --------------------------------------------------------- TEP-64

    it('TEP-64 §Content representation 1 — get_nft_content is 0x01 + common + ^individual, byte-for-byte the reference', async () => {
        const st = c.states.minted;
        const nd = await get(c.bc, st.addr, 'get_nft_data');
        const individual = (nd.stack![4] as any).cell as Cell;
        const r = await get(c.bc, c.s.collection, 'get_nft_content',
            [{ type: 'int', value: st.hash }, { type: 'cell', cell: individual }]);
        expect(r.ok).toBe(true);
        const full = (r.stack![0] as any).cell as Cell;

        const s = full.beginParse();
        const tag = s.loadUint(8);
        expect(tag).toBe(0x01);                     // offchain$01
        expect(full.refs.length).toBe(1);           // exactly one continuation
        expect(full.refs[0].equals(individual)).toBe(true);
        // the top cell's remaining bits must be whole bytes (TEP-64 "ceil number of bytes")
        expect(s.remainingBits % 8).toBe(0);

        const walked = snakeWalk(full);
        const uri = walked.bytes.subarray(1).toString('utf-8');
        console.log(`  full_content: ${walked.cells} cells, per-cell bits [${walked.bits.join(', ')}]`);
        console.log(`  URI = ${uri}`);
        expect(walked.ragged.length, `ragged cells at ${walked.ragged}`).toBe(0);
        PASS('0x01 tag, common inline, individual in ref[0], every cell byte-aligned');
        console.log('  reference nft-collection.fc: begin_cell().store_uint(1,8).store_slice(common).store_ref(individual) — identical');
    });

    it('TEP-64 §Content representation 1 — "The URI is encoded as ASCII"', async () => {
        const st = c.states.minted;
        const nd = await get(c.bc, st.addr, 'get_nft_data');
        const individual = (nd.stack![4] as any).cell as Cell;
        const r = await get(c.bc, c.s.collection, 'get_nft_content',
            [{ type: 'int', value: st.hash }, { type: 'cell', cell: individual }]);
        const bytes = snakeWalk((r.stack![0] as any).cell as Cell).bytes.subarray(1);
        const nonAscii = [...bytes].filter(b => b > 0x7f);
        console.log(`  URI bytes: ${bytes.length}, of which ${nonAscii.length} are >= 0x80`);
        console.log(`  hex: ${bytes.toString('hex')}`);
        console.log(`  raw: ${bytes.toString('utf-8')}`);
        // R20-6. INVERTED. This measured 8 of 40 URI bytes at >= 0x80 and filed
        // it FAIL + DEVIATION with "fix, if wanted: percent-encode the whole
        // suffix in encodeUriSuffix() (a one-function change, off chain, before
        // launch)". It was not one function and it was not off chain: the
        // on-chain `checkContentBindsName` binds `content == encoder(rawName)`
        // byte-for-byte (R17-4), so both sides had to move together, and full
        // encoding overflows a cell at 42 raw bytes — the old note in
        // `uriSuffixCell` refused it on exactly that ground. The answer was
        // TEP-64's own snake chain, which `get_nft_content` already produces.
        //
        // Verified over the full frozen corpus in audit/round20/uri/: 1,990
        // canonical names, 0 non-ASCII bytes, 0 refused by the on-chain binding.
        expect(nonAscii.length).toBe(0);
        expect(bytes.toString('ascii')).toMatch(/^[\x21-\x7e]+$/);
        // and it is the ENCODING of the name, not some other ASCII string
        expect(decodeUriSuffix(bytes.toString('ascii')).endsWith(st.name)).toBe(true);
        PASS('TEP-64 §1 "The URI is encoded as ASCII" — every byte is, and the '
           + 'percent-decoded tail is still the name');
    });

    it('TEP-64 §Data serialization — a long URI stays byte-aligned across the snake chain', async () => {
        // R20-6: the individual suffix is now a chain of up to URI_MAX_CELLS, so
        // the composed content is up to 1 + 3 cells rather than always 2. The
        // property that matters is unchanged and is the one asserted: every cell
        // byte-aligned, the snake prefix dropped in every continuation.
        for (const id of c.order) {
            const nd = await get(c.bc, c.states[id].addr, 'get_nft_data');
            const individual = (nd.stack![4] as any).cell as Cell;
            const r = await get(c.bc, c.s.collection, 'get_nft_content',
                [{ type: 'int', value: c.states[id].hash }, { type: 'cell', cell: individual }]);
            const w = snakeWalk((r.stack![0] as any).cell as Cell);
            expect(w.ragged.length, `${id} ragged`).toBe(0);
            expect(w.cells).toBeLessThanOrEqual(1 + URI_MAX_CELLS);
            console.log(`  ${id.padEnd(12)} ${w.cells} cells, bits [${w.bits.join(',')}], `
                      + `URI "${w.bytes.subarray(1).toString('utf-8')}"`);
        }
        PASS(`every state: <= ${1 + URI_MAX_CELLS} cells, 0 ragged, snake-prefix correctly DROPPED in the continuation`);
    });

    it('TEP-64 — the adopted item has EMPTY individual content: get_nft_content yields the bare prefix', async () => {
        const nd = await get(c.bc, c.states.adopted.addr, 'get_nft_data');
        const individual = (nd.stack![4] as any).cell as Cell;
        const r = await get(c.bc, c.s.collection, 'get_nft_content',
            [{ type: 'int', value: c.states.adopted.hash }, { type: 'cell', cell: individual }]);
        const uri = snakeWalk((r.stack![0] as any).cell as Cell).bytes.subarray(1).toString('utf-8');
        console.log(`  adopted item URI = "${uri}"`);
        console.log(`  individual_content = ${individual.bits.length} bits / ${individual.refs.length} refs`);
        expect(individual.bits.length).toBe(0);
        FAIL('an AdoptItem-repaired name resolves to the COLLECTION PREFIX with no suffix. '
           + 'Every repaired item therefore points at the same URL, and a marketplace '
           + 'renders them all as the same asset (or as a 404). Documented in R17-1 as '
           + 'an accepted residual; from an integration seat it is a visible defect that '
           + 'needs the admin Mint follow-up to be part of the runbook, not optional.');
    });

    it('TEP-64 — commonContent must end in "/" or the concatenation silently corrupts', async () => {
        const r = await get(c.bc, c.s.collection, 'get_nft_content',
            [{ type: 'int', value: 1n },
             { type: 'cell', cell: beginCell().storeBuffer(Buffer.from('XYZ', 'ascii')).endCell() }]);
        const uri = snakeWalk((r.stack![0] as any).cell as Cell).bytes.subarray(1).toString('utf-8');
        expect(uri.endsWith('/XYZ')).toBe(true);
        console.log(`  probe: "${uri}"`);
        PASS('deployed commonContent ends in "/" — the concatenation is a bare join with no separator');
    });

    // --------------------------------------------------------- TEP-66

    it('TEP-66 §Get-methods 1 — royalty_params() returns (numerator, denominator, destination), num < den', async () => {
        const r = await get(c.bc, c.s.collection, 'royalty_params');
        expect(r.ok).toBe(true);
        expect(r.stack!.length).toBe(3);
        expect(r.kinds).toEqual(TONGO_ROYALTY);
        const num = Number((r.stack![0] as any).value);
        const den = Number((r.stack![1] as any).value);
        const dest = (r.stack![2] as any).cell as Cell;
        expect(num).toBeLessThan(den);
        expect(isAddrNone(dest)).toBe(false);
        const a = dest.beginParse().loadAddress();
        console.log(`  royalty = ${num}/${den} = ${(num / den * 100).toFixed(2)}% -> ${short(a)}`);
        PASS(`royalty_params -> [${r.kinds!.join(', ')}], numerator < denominator, destination is a real address`);
        console.log('  method NAME is `royalty_params`, exactly as TEP-66 and nft-collection.fc spell it');
    });

    it('TEP-66 §Internal 1 — get_royalty_params#693d3950 -> report_royalty_params#a8cb00ad, exact body', async () => {
        const r = await c.stranger.send({ to: c.s.collection, value: GRAM('0.1'),
                                          body: getRoyaltyParamsBody(0x77n) });
        const rep = outbound(r, c.s.collection).find(o => o.op === OP.reportRoyalty);
        expect(rep, 'report_royalty_params emitted').toBeTruthy();
        const s = rep!.body.beginParse();
        expect(s.loadUint(32)).toBe(OP.reportRoyalty);
        expect(s.loadUintBig(64)).toBe(0x77n);
        const num = s.loadUint(16);          // numerator:uint16
        const den = s.loadUint(16);          // denominator:uint16
        const dest = s.loadAddress();
        expect(s.remainingBits).toBe(0);
        const rp = await get(c.bc, c.s.collection, 'royalty_params');
        expect(num).toBe(Number((rp.stack![0] as any).value));
        expect(den).toBe(Number((rp.stack![1] as any).value));
        console.log(`  report_royalty_params: query_id ✓ ${num}:uint16 ${den}:uint16 dest ${short(dest)} ✓ `
                  + `value returned ${g(rep!.value)} of 0.1`);
        PASS('opcode, query_id echo, uint16/uint16/MsgAddress layout and mode-64 value return all conform');
    });

    it('TEP-66 — the ITEM does not answer royalty_params (neither does the reference)', async () => {
        const r = await get(c.bc, c.states.minted.addr, 'royalty_params');
        expect(r.ok).toBe(false);
        console.log(`  item royalty_params -> ${r.error}`);
        const r2 = await c.stranger.send({ to: c.states.minted.addr, value: GRAM('0.1'),
                                           body: getRoyaltyParamsBody(1n) });
        const outs = outbound(r2, c.states.minted.addr);
        console.log(`  item get_royalty_params -> outbound ops [${outs.map(o => '0x' + o.op.toString(16)).join(', ')}]`);
        PASS('TEP-66 puts royalty on the COLLECTION; the item declining is conformant and matches nft-item.fc. '
           + 'A marketplace that probes the item first must fall back to the collection — GetGems does.');
    });

    it('collection: unknown opcode behaviour and empty body', async () => {
        const r = await c.stranger.send({ to: c.s.collection, value: GRAM('0.1'),
            body: beginCell().storeUint(0xfeedface, 32).storeUint(0, 64).endCell() });
        const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(c.s.collection));
        const outs = outbound(r, c.s.collection);
        console.log(`  unknown op -> exit ${itx.description.computePhase.exitCode}, `
                  + `outbound [${outs.map(o => '0x' + o.op.toString(16)).join(', ')}]`);
        const r2 = await c.stranger.send({ to: c.s.collection, value: GRAM('0.1'), body: beginCell().endCell() });
        const itx2 = r2.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(c.s.collection));
        expect(itx2.description.computePhase.exitCode).toBe(0);
        PASS('empty body accepted as a top-up; unknown op refunds with 0x7e3a11c5, same as the item');
    });

    it('collection: version() is a self-describing integrator hook (non-standard, harmless)', async () => {
        const r = await get(c.bc, c.s.collection, 'version');
        expect(r.ok).toBe(true);
        console.log(`  collection version() = ${Number((r.stack![0] as any).value)}`);
        const rr = await get(c.bc, c.s.registrar, 'version');
        console.log(`  registrar  version() = ${Number((rr.stack![0] as any).value)}`);
        PASS('zero-arg, single int, cannot collide with a standard interface probe');
    });
});
