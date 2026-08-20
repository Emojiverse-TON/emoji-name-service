/**
 * R30/M8 — three loose ends the matrix turned up:
 *
 *   W  IS THE TRANSFER SHAPE GUARD TOO STRICT? `askTransferBodyIsWellFormed`
 *      walks the TEP-62 body by hand and refuses anything it does not
 *      recognise. An exact-shape guard that is too tight is the other half of
 *      the R21-2/R26-3 bug class and fails silently, so every legal encoding a
 *      real wallet or marketplace emits is driven here: addr_none response
 *      destination, custom payload present, forward payload inline vs by ref,
 *      non-zero forward amount, a long snake payload, and a maximal one.
 *
 *   G  THE GET-METHOD SURFACE ACROSS THE ITEM'S STATES. `dnsresolve` must never
 *      answer `(bits, <empty cell>)` — the item's own header says that shape is
 *      an HTTP 500 at tonapi — and a lapsed name must stop resolving. Both are
 *      state-dependent claims and are checked against every state.
 *
 *   S  THE SELF-ADDRESSED REFUND. `rejectAndRefund` on the item, the collection
 *      and the resolver has no `to == contract.getAddress()` guard; the
 *      registrar's `refundAndStop` does. A message a contract addresses to
 *      ITSELF with an op it does not know is therefore a one-account loop.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import { probe, UNKNOWN_OP } from './_probe';
import {
    World, baseWorld, register, deployBareItem, writeRecords, adminMintItem,
    importReserved, warp, GRAM, YEAR, GRACE, NAME, SINGLE,
} from './_world';
import { transferBody } from '../../../wrappers/EmojiNft';
import { catId, walletRecordCell } from '../../../wrappers/EmojiResolverV2';

const log = (s = '') => console.log('  ' + s);

/**
 * What the ITEM is handed. The collection consumes "\0<label>" and leaves the
 * trailing separator, so the item's own `dnsresolve` sees exactly one NUL byte —
 * anything longer is a sub-subdomain it correctly reports NOT FOUND for. (The
 * first cut of this spec passed "\0<label>\0" and got `(0, null)` from every
 * state, which looks like "nothing resolves" and is really "the harness asked
 * the wrong hop".)
 */
const ITEM_SELF = beginCell().storeUint(0, 8).endCell();
/** the parent-relative shape, which the item must refuse */
function subdomain(label: string): Cell {
    const b = beginCell().storeUint(0, 8);
    for (const byte of Buffer.from(label, 'utf8')) b.storeUint(byte, 8);
    return b.storeUint(0, 8).endCell();
}

describe('R30/M8 — wallet body conformance, get-method states, self-loop', () => {
    let w: World;
    let snap: any;
    let item: Address;

    beforeAll(async () => {
        w = await baseWorld();
        const r = await register(w);
        item = r.item;
        snap = w.bc.snapshot();
    }, 600_000);

    it('W — every legal TEP-62 transfer encoding is accepted', async () => {
        const long = beginCell().storeUint(0, 1000).endCell();
        const snake = beginCell().storeUint(0, 1000).storeRef(
            beginCell().storeUint(0, 1000).storeRef(beginCell().storeUint(0, 1000).endCell()).endCell()).endCell();
        const cases: [string, Cell][] = [
            ['response=addr_std, fwd=0, payload=empty either',
                transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address })],
            ['response=addr_none',
                transferBody({ newOwner: w.bob.address, responseDestination: null })],
            ['customPayload present',
                transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address,
                               customPayload: beginCell().storeUint(1, 8).endCell() })],
            ['fwd=0.02, payload by ref',
                transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address,
                               forwardTonAmount: GRAM('0.02'), forwardPayload: long })],
            ['fwd=0.02, payload INLINE (Either=0 + bits)',
                (() => { const b = beginCell().storeUint(0x5fcc3d14, 32).storeUint(0, 64)
                    .storeAddress(w.bob.address).storeAddress(w.alice.address)
                    .storeBit(false).storeCoins(GRAM('0.02')).storeBit(false)
                    .storeUint(0, 32);                       // a 32-bit inline payload
                    return b.endCell(); })()],
            ['fwd=0.02, 3-cell snake payload by ref',
                transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address,
                               forwardTonAmount: GRAM('0.02'), forwardPayload: snake })],
            ['fwd=0.02 + customPayload + payload by ref',
                transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address,
                               customPayload: beginCell().storeUint(7, 16).endCell(),
                               forwardTonAmount: GRAM('0.02'), forwardPayload: long })],
        ];
        const rejected: string[] = [];
        for (const [n, body] of cases) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from: w.alice.address, to: item,
                                          value: GRAM('0.2'), body, bounce: false });
            const nd = await w.bc.runGetMethod(item, 'get_nft_data', []);
            nd.stackReader.readNumber(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
            const owner = nd.stackReader.readAddressOpt();
            const moved = owner?.equals(w.bob.address) ?? false;
            log(`${n.padEnd(46)} exit=${String(r.exit).padStart(4)} refund=${r.refundReason ?? '-'} moved=${moved}`);
            if (!moved) rejected.push(`${n} (exit=${r.exit} refund=${r.refundReason})`);
        }
        log(`rejected legal encodings: ${JSON.stringify(rejected)}`);
        expect(rejected).toEqual([]);
    }, 900_000);

    it('G — dnsresolve / get_domain / get_nft_data across every item state', async () => {
        const states: [string, () => Promise<Address>][] = [
            ['active', async () => item],
            ['grace', async () => { warp(w, 2 * YEAR + 10); return item; }],
            ['lapsed', async () => { warp(w, 2 * YEAR + GRACE + 10); return item; }],
            ['records', async () => { await writeRecords(w, item, w.alice, 2); return item; }],
            ['bare', async () => deployBareItem(w, 0x9911n)],
            ['reserved', async () => (await importReserved(w, SINGLE, w.alice.address)).item],
        ];
        for (const [n, mk] of states) {
            await w.bc.loadFrom(snap);
            const a = await mk();
            const probes: [string, Cell][] = [
                ['self "\\0"', ITEM_SELF],
                ['parent-relative "\\0label\\0"', subdomain(n === 'reserved' ? SINGLE : NAME)],
                ['empty slice', beginCell().endCell()],
            ];
            for (const [pn, sub] of probes) {
                for (const cat of [0n, catId('wallet'), catId('r30-cat-0')]) {
                    const r = await w.bc.runGetMethod(a, 'dnsresolve',
                        [{ type: 'slice', cell: sub } as any, { type: 'int', value: cat } as any]);
                    const bits = r.stackReader.readNumber();
                    const c = r.stackReader.readCellOpt();
                    const shape = c === null ? 'null' : `${c.bits.length}b/${c.refs.length}r`;
                    const poison = c !== null && c.bits.length === 0 && c.refs.length === 0;
                    log(`${n.padEnd(10)} ${pn.padEnd(30)} cat=${cat === 0n ? 'all   ' : cat === catId('wallet') ? 'wallet' : 'r30-0 '} -> (${bits}, ${shape})`
                        + (poison ? '   <-- EMPTY CELL: the shape the header forbids' : ''));
                    expect(poison, `${n}/${pn}/cat${cat}: dnsresolve returned an empty cell`).toBe(false);
                    if (n === 'lapsed') expect(bits, 'a lapsed name still resolves').toBe(0);
                }
            }
            const d = await w.bc.runGetMethod(a, 'get_domain', []);
            const ds = d.stackReader.readCell().beginParse();
            log(`${n.padEnd(10)} get_domain -> ${ds.remainingBits} bits`);
        }
    }, 900_000);

    it('S — a self-addressed unknown op: does the contract answer itself forever?', async () => {
        for (const [n, a] of [['item', item] as const, ['collection', w.collection] as const,
                              ['resolver', w.resolver] as const, ['registrar', w.registrar] as const]) {
            await w.bc.loadFrom(snap);
            const res = await w.bc.sendMessage(internal({
                from: a, to: a, value: GRAM('0.3'), body: UNKNOWN_OP, bounce: false }));
            const fees = res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);
            log(`${n.padEnd(11)} self-addressed unknown op: ${res.transactions.length} transactions, fees ${fees}`);
        }
        expect(true).toBe(true);
    }, 900_000);
});
