// R17 off-chain angle — a CONFORMANT third-party reader.
//
// Nothing in here knows anything about this project. It is written the way the
// real readers are written:
//
//   STRICT   — @ton/core TupleReader used exactly as the TEP-62 stack signature
//              says (`owner_address: slice` -> readAddress()). This is what
//              tongo/tonapi does in Go (tlb.MsgAddress has no null case), what
//              the @ton/ton NFT examples do, and what a marketplace backend
//              copy-pasting from the TEP does.
//   LENIENT  — readAddressOpt(), i.e. a reader that has already been burned by
//              the reference nft-item.fc returning `null()` for an uninit item.
//
// Both are run against every item state the system can produce; the difference
// between them IS the GetGems `.ton` mis-attribution class.
import { Address, Cell, Slice, TupleReader } from '@ton/core';
import { Blockchain } from '@ton/sandbox';

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

export async function call(bc: Blockchain, addr: Address, method: string,
                           args: any[] = []): Promise<Outcome<TupleReader>> {
    try {
        const r = await bc.runGetMethod(addr, method, args as any);
        if (r.exitCode !== 0 && r.exitCode !== 1) {
            return { ok: false, error: `get-method exit ${r.exitCode}` };
        }
        return { ok: true, value: r.stackReader };
    } catch (e: any) {
        return { ok: false, error: `runGetMethod threw: ${e.message}` };
    }
}

export interface NftData {
    init: boolean;
    index: bigint;
    collection: Address | null;
    owner: Address | null;
    individualContent: Cell | null;
}

/** TEP-62 get_nft_data, read STRICTLY: owner_address is a slice, full stop. */
export async function readNftDataStrict(bc: Blockchain, a: Address): Promise<Outcome<NftData>> {
    const r = await call(bc, a, 'get_nft_data');
    if (!r.ok) return r;
    const s = r.value;
    try {
        const init = s.readBoolean();
        const index = s.readBigNumber();
        const collection = s.readAddress();
        const owner = s.readAddress();          // <- the GetGems line
        const individualContent = s.readCell();
        return { ok: true, value: { init, index, collection, owner, individualContent } };
    } catch (e: any) {
        return { ok: false, error: `stack decode threw: ${e.message}` };
    }
}

/** The same call read by a reader that tolerates the reference item's null(). */
export async function readNftDataLenient(bc: Blockchain, a: Address): Promise<Outcome<NftData>> {
    const r = await call(bc, a, 'get_nft_data');
    if (!r.ok) return r;
    const s = r.value;
    try {
        const init = s.readBoolean();
        const index = s.readBigNumber();
        const collection = s.readAddressOpt();
        const owner = s.readAddressOpt();
        const individualContent = s.readCellOpt();
        return { ok: true, value: { init, index, collection, owner, individualContent } };
    } catch (e: any) {
        return { ok: false, error: `stack decode threw: ${e.message}` };
    }
}

export interface CollectionData { nextItemIndex: bigint; content: Cell; owner: Address | null }

export async function readCollectionData(bc: Blockchain, a: Address): Promise<Outcome<CollectionData>> {
    const r = await call(bc, a, 'get_collection_data');
    if (!r.ok) return r;
    try {
        const nextItemIndex = r.value.readBigNumber();
        const content = r.value.readCell();
        const owner = r.value.readAddress();
        return { ok: true, value: { nextItemIndex, content, owner } };
    } catch (e: any) { return { ok: false, error: `stack decode threw: ${e.message}` }; }
}

export async function readRoyalty(bc: Blockchain, a: Address):
    Promise<Outcome<{ num: number; den: number; dest: Address }>> {
    const r = await call(bc, a, 'royalty_params');
    if (!r.ok) return r;
    try {
        const num = r.value.readNumber();
        const den = r.value.readNumber();
        const dest = r.value.readAddress();
        return { ok: true, value: { num, den, dest } };
    } catch (e: any) { return { ok: false, error: `stack decode threw: ${e.message}` }; }
}

export async function readNftContent(bc: Blockchain, coll: Address, index: bigint, indiv: Cell):
    Promise<Outcome<Cell>> {
    const r = await call(bc, coll, 'get_nft_content',
        [{ type: 'int', value: index }, { type: 'cell', cell: indiv }]);
    if (!r.ok) return r;
    try { return { ok: true, value: r.value.readCell() }; }
    catch (e: any) { return { ok: false, error: `stack decode threw: ${e.message}` }; }
}

export async function readNftAddressByIndex(bc: Blockchain, coll: Address, index: bigint):
    Promise<Outcome<Address>> {
    const r = await call(bc, coll, 'get_nft_address_by_index', [{ type: 'int', value: index }]);
    if (!r.ok) return r;
    try { return { ok: true, value: r.value.readAddress() }; }
    catch (e: any) { return { ok: false, error: `stack decode threw: ${e.message}` }; }
}

// ---------------------------------------------------------------- TEP-64
/** Read a TEP-64 content cell the way an indexer does. Returns the decoded URI
 *  (offchain) or a marker. Follows the snake chain; refuses non-conformance. */
export function parseTep64(root: Cell): { kind: 'offchain'; uri: string }
                                       | { kind: 'onchain' }
                                       | { kind: 'error'; error: string } {
    let s: Slice;
    try { s = root.beginParse(); } catch (e: any) { return { kind: 'error', error: e.message }; }
    if (s.remainingBits < 8) return { kind: 'error', error: `root has ${s.remainingBits} bits, need >= 8 for the tag` };
    const tag = s.loadUint(8);
    if (tag === 0x00) return { kind: 'onchain' };
    if (tag !== 0x01) return { kind: 'error', error: `unknown TEP-64 tag 0x${tag.toString(16)}` };
    // offchain#01 uri:Text ; Text = SnakeData
    const chunks: Buffer[] = [];
    let cur: Slice | null = s;
    let depth = 0;
    while (cur) {
        if (cur.remainingBits % 8 !== 0) {
            return { kind: 'error', error: `snake chunk at depth ${depth} has ${cur.remainingBits} bits (not byte aligned)` };
        }
        chunks.push(cur.loadBuffer(cur.remainingBits / 8));
        if (cur.remainingRefs > 1) {
            return { kind: 'error', error: `snake chunk at depth ${depth} has ${cur.remainingRefs} refs (snake allows <= 1)` };
        }
        cur = cur.remainingRefs === 1 ? cur.loadRef().beginParse() : null;
        depth++;
        if (depth > 32) return { kind: 'error', error: 'snake deeper than 32' };
    }
    return { kind: 'offchain', uri: Buffer.concat(chunks).toString('utf8') };
}

// ---------------------------------------------------------------- TEP-81
export async function dnsresolve(bc: Blockchain, at: Address, subdomain: Buffer, category: bigint):
    Promise<Outcome<{ bits: number; data: Cell | null }>> {
    const sd = subdomain.length
        ? { type: 'slice' as const, cell: (await import('@ton/core')).beginCell().storeBuffer(subdomain).endCell() }
        : { type: 'slice' as const, cell: (await import('@ton/core')).beginCell().endCell() };
    try {
        const r = await bc.runGetMethod(at, 'dnsresolve', [sd, { type: 'int', value: category } as any]);
        if (r.exitCode !== 0 && r.exitCode !== 1) return { ok: false, error: `dnsresolve exit ${r.exitCode}` };
        const bits = r.stackReader.readNumber();
        const data = r.stackReader.readCellOpt();
        return { ok: true, value: { bits, data } };
    } catch (e: any) {
        return { ok: false, error: `dnsresolve threw: ${e.message}` };
    }
}

export const short = (a: Address | null | undefined) =>
    a ? a.toString().slice(0, 6) + '…' + a.toString().slice(-4) : 'null';
