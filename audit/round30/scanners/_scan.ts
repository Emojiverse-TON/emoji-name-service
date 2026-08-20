/**
 * R30 — BLOCK EXPLORER / SCANNER / INDEXER CONFORMANCE RIG.
 *
 * Every function in this file is a TRANSCRIPTION of a real indexer's parser,
 * from its own source, at the commit named below. Nothing here is a paraphrase
 * of documentation. If a check disagrees with the indexer, the indexer is right
 * and this file is a bug.
 *
 * SOURCES READ (cloned 2026-08-19, all at their default branch HEAD):
 *
 *   toncenter/ton-indexer                     eb9fbfa3  2026-07-17
 *     └─ vendored ton-index-worker (this is the PRODUCTION copy; the standalone
 *        toncenter/ton-index-worker repo's `main` is stale at 2f45efa4 / Mar 2025)
 *        tondb-scanner/src/smc-interfaces/Tokens.cpp
 *        tondb-scanner/src/parse_token_data.cpp
 *        tondb-scanner/src/smc-interfaces/execute-smc.h
 *        ton-index-postgres/src/migrate.cpp (the DDL: index numeric at :326,
 *          next_item_index numeric at :313, dns_entries at :602)
 *        ton-index-postgres/src/InsertManagerPostgres.cpp
 *        ton-index-go/index/crud/crud_dns.go, crud.go
 *   tonkeeper/tongo                           e6e47620  2026-08-13
 *        abi/get_methods.go, abi/inspect.go, abi/interfaces.go,
 *        abi/schemas/dns.xml, contract/dns/dns.go
 *   tonkeeper/opentonapi                      2c93e12f  2026-08-18
 *        pkg/api/dns_handlers.go, pkg/api/nft_converters.go,
 *        pkg/references/dns.go, pkg/bath/dns.go
 *   ton-blockchain/ton (master)               tonlib/tonlib/TonlibClient.cpp
 *   catchain/tonscan                          e8f61171  2025-03-25
 *
 * The one thing that could not be done from source is a live API probe: this
 * sandbox's egress policy allows github.com and tonapi.io (via the fetch tool)
 * but blocks toncenter.com / dton.io / api.ton.cat at CONNECT. Where a live
 * observation exists it is quoted inline with the URL it came from.
 */
import { Blockchain } from '@ton/sandbox';
import { Address, Cell, Dictionary, Slice, beginCell } from '@ton/core';
import { createHash } from 'crypto';

// ───────────────────────────────────────────────────── TVM stack sum-types

/**
 * tongo's names for the TVM stack sum-type.
 *
 * NOTE ON TinyInt vs Int: over a real liteserver an integer that does not fit
 * int64 is serialised as `VmStkInt`, not `VmStkTinyInt`. Every tongo NFT gate
 * accepts BOTH for its integer slots (`... != "VmStkTinyInt" && ... != "VmStkInt"`),
 * so the distinction is inert for the methods audited here — but it is modelled
 * anyway, because a gate that accepted only TinyInt would reject our 256-bit
 * index and that is exactly the class of bug this rig exists to catch.
 */
export type Kind = 'VmStkTinyInt' | 'VmStkInt' | 'VmStkNull' | 'VmStkCell'
    | 'VmStkSlice' | 'VmStkBuilder' | 'VmStkTuple' | 'VmStkNaN';

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

export function stackKinds(stack: any[]): Kind[] {
    return stack.map((e: any): Kind => {
        switch (e.type) {
            case 'int':
                return (e.value >= INT64_MIN && e.value <= INT64_MAX) ? 'VmStkTinyInt' : 'VmStkInt';
            case 'null': return 'VmStkNull';
            case 'cell': return 'VmStkCell';
            case 'slice': return 'VmStkSlice';
            case 'builder': return 'VmStkBuilder';
            case 'tuple': return 'VmStkTuple';
            case 'nan': return 'VmStkNaN';
            default: throw new Error(`unmodelled stack entry type ${e.type}`);
        }
    });
}

/** An integer slot in a tongo gate: `!= "VmStkTinyInt" && != "VmStkInt"`. */
export const INT_SLOT = ['VmStkTinyInt', 'VmStkInt'] as const;

export interface GetOut {
    ok: boolean;
    exit?: number;
    stack?: any[];
    kinds?: Kind[];
    error?: string;
    gasUsed?: bigint;
}

/**
 * THE THREE GAS CEILINGS a get-method meets in the wild. Every number is a
 * compile-time constant in somebody's C++, not a config knob:
 *
 *   300_000    liteserver `liteServer.runSmcMethod`
 *              ton validator/impl/liteserver.hpp:81
 *                `client_method_gas_limit = 300000` — an `enum`, not settable.
 *              This is what tonapi/tongo, tonweb, @ton/ton over a liteserver,
 *              MyTonWallet and Tonkeeper all get.
 *   1_000_000  toncenter's ton-index-worker
 *              ton crypto/smc-envelope/SmartContract.cpp:450
 *                `args.limits = vm::GasLimits{1000000, 1000000};`
 *              set because execute-smc.cpp never sets limits itself.
 *  10_000_000  @ton/sandbox default (SmartContract.js:370). The whole test
 *              suite runs here, which is why a gas regression can hide.
 */
export const GAS_LITESERVER = 300_000n;
export const GAS_INDEX_WORKER = 1_000_000n;
export const GAS_SANDBOX_DEFAULT = 10_000_000n;

export async function get(bc: Blockchain, addr: Address, method: string, args: any[] = [],
                          gasLimit?: bigint): Promise<GetOut> {
    try {
        const r = await bc.runGetMethod(addr, method, args as any,
            gasLimit === undefined ? undefined : ({ gasLimit } as any));
        if (r.exitCode !== 0 && r.exitCode !== 1) {
            return { ok: false, exit: r.exitCode, error: `exit ${r.exitCode}`, gasUsed: (r as any).gasUsed };
        }
        return {
            ok: true, exit: r.exitCode, stack: r.stack as any[],
            kinds: stackKinds(r.stack as any[]), gasUsed: (r as any).gasUsed,
        };
    } catch (e: any) {
        // @ton/sandbox throws GetMethodError for a non-0/1 exit and a plain
        // Error("Trying to run get method on non-active contract") for an
        // uninitialised account — the second is what an explorer hits when it
        // probes a derived item address nobody has deployed.
        if (typeof e?.exitCode === 'number') {
            return { ok: false, exit: e.exitCode, error: `exit ${e.exitCode}`, gasUsed: e.gasUsed };
        }
        return { ok: false, error: e.message };
    }
}

// ─────────────────────────────────── tongo abi/get_methods.go stack gates
//
// Each gate below is the literal `if (stack.Len() ... || stack.Peek(i).SumType
// != ...)` condition from tongo, with the file:line it came from. `Peek(i)`
// counts DOWN from the top of the stack, and every NFT decoder addresses slot i
// as `Peek(stack.Len()-i-1)`, i.e. slot 0 is the FIRST value returned.

export interface Gate { name: string; src: string; minLen: number; slots: (readonly string[])[] }

export const TONGO_GATES: Record<string, Gate> = {
    // abi/get_methods.go:4802
    get_nft_data: {
        name: 'DecodeGetNftDataResult', src: 'tongo abi/get_methods.go:4802', minLen: 5,
        slots: [INT_SLOT, INT_SLOT, ['VmStkSlice'], ['VmStkSlice'], ['VmStkCell']],
    },
    // abi/get_methods.go:2232
    get_collection_data: {
        name: 'DecodeGetCollectionDataResult', src: 'tongo abi/get_methods.go:2232', minLen: 3,
        slots: [INT_SLOT, ['VmStkCell'], ['VmStkSlice']],
    },
    // abi/get_methods.go:9127
    royalty_params: {
        name: 'DecodeRoyaltyParamsResult', src: 'tongo abi/get_methods.go:9127', minLen: 3,
        slots: [INT_SLOT, INT_SLOT, ['VmStkSlice']],
    },
    // abi/get_methods.go:4687
    get_nft_address_by_index: {
        name: 'DecodeGetNftAddressByIndexResult', src: 'tongo abi/get_methods.go:4687', minLen: 1,
        slots: [['VmStkSlice']],
    },
    // abi/get_methods.go:4765
    get_nft_content: {
        name: 'DecodeGetNftContentResult', src: 'tongo abi/get_methods.go:4765', minLen: 1,
        slots: [['VmStkCell']],
    },
    // abi/get_methods.go:2590
    get_domain: {
        name: 'DecodeGetDomainResult', src: 'tongo abi/get_methods.go:2590', minLen: 1,
        slots: [['VmStkSlice']],
    },
    // abi/get_methods.go:3288
    get_full_domain: {
        name: 'DecodeGetFullDomainResult', src: 'tongo abi/get_methods.go:3288', minLen: 1,
        slots: [['VmStkSlice']],
    },
};

/**
 * `dnsresolve` is the odd one out: its gate is `stack.Len() != 2` (EXACT, not
 * `< 2`) and it requires `Peek(0) == VmStkCell`, i.e. a TVM null in the record
 * slot fails the gate. abi/get_methods.go:650.
 */
export function tongoDnsresolveGate(kinds: Kind[]): { ok: boolean; why: string } {
    if (kinds.length !== 2) return { ok: false, why: `stack.Len() != 2 (got ${kinds.length})` };
    if (!INT_SLOT.includes(kinds[0] as any)) return { ok: false, why: `Peek(1) is ${kinds[0]}` };
    if (kinds[1] !== 'VmStkCell') return { ok: false, why: `Peek(0) is ${kinds[1]}, not VmStkCell` };
    return { ok: true, why: 'decodes' };
}

export function tongoGate(g: Gate, kinds: Kind[] | undefined): { ok: boolean; why: string } {
    if (!kinds) return { ok: false, why: 'get-method failed; tongo returns "method execution failed"' };
    if (kinds.length < g.minLen) return { ok: false, why: `stack.Len() < ${g.minLen}` };
    for (let i = 0; i < g.slots.length; i++) {
        if (!g.slots[i].includes(kinds[i])) {
            return { ok: false, why: `slot ${i} is ${kinds[i]}, gate wants ${g.slots[i].join('|')}` };
        }
    }
    return { ok: true, why: 'decodes' };
}

// ─────────────────────────── toncenter parse_token_data.cpp, transcribed
//
// tondb-scanner/src/parse_token_data.cpp. This is what fills `nft_items.content`
// and `nft_collections.collection_content` in toncenter's Postgres, and hence
// what /api/v3/nft/items returns.

const TOKEN_ATTRS = ['uri', 'name', 'description', 'image', 'image_data',
                     'symbol', 'decimals', 'amount_style', 'render_type'];

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

function checkUtf8(b: Buffer): boolean {
    return Buffer.compare(Buffer.from(b.toString('utf8'), 'utf8'), b) === 0;
}

/**
 * parse_snake_data(): concat THIS slice's bits, then descend ref 0, repeat, and
 * only at the very end require byte alignment. Bits are concatenated across
 * cells before the alignment check, exactly as td::BitPtr::concat does, so a
 * chain of non-byte-aligned cells that sums to a whole number of bytes is
 * accepted — and one that does not is rejected outright.
 */
export function parseSnakeData(s: Slice): { ok: true; value: Buffer } | { ok: false; err: string } {
    const bits: number[] = [];
    let cur: Slice | null = s;
    while (cur) {
        const n: number = cur.remainingBits;
        if (bits.length + n > 8192 * 8) break; // buffer overflow guard, verbatim
        for (let i = 0; i < n; i++) bits.push(cur.loadBit() ? 1 : 0);
        cur = cur.remainingRefs > 0 ? cur.loadRef().beginParse() : null;
    }
    if (bits.length % 8 !== 0) return { ok: false, err: 'Not byte aligned' };
    const out = Buffer.alloc(bits.length / 8);
    for (let i = 0; i < out.length; i++) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
        out[i] = b;
    }
    return { ok: true, value: out };
}

export type TokenData =
    | { ok: true; layout: 'offchain' | 'onchain'; map: Record<string, string> }
    | { ok: false; err: string };

/** parse_token_data(cell) — the whole function, including the two error exits. */
export function parseTokenData(cell: Cell | undefined | null): TokenData {
    if (!cell) return { ok: false, err: 'Failed to parse token data: null cell' };
    let cs: Slice;
    try { cs = cell.beginParse(); } catch (e: any) { return { ok: false, err: e.message }; }
    if (cs.remainingBits < 8) return { ok: false, err: 'Unknown token data type' };
    const tag = cs.loadUint(8);
    if (tag === 0x01) {
        const uri = parseSnakeData(cs);
        if (!uri.ok) return { ok: false, err: uri.err };
        if (!checkUtf8(uri.value)) return { ok: false, err: 'Invalid uri' };
        return { ok: true, layout: 'offchain', map: { uri: uri.value.toString('utf8') } };
    }
    if (tag === 0x00) {
        let dict: Dictionary<Buffer, Cell>;
        try {
            dict = cs.loadDict(Dictionary.Keys.Buffer(32), Dictionary.Values.Cell());
        } catch (e: any) { return { ok: false, err: `Failed to unpack onchain token data: ${e.message}` }; }
        const map: Record<string, string> = {};
        for (const attr of TOKEN_ATTRS) {
            const v = dict.get(sha256(attr));
            if (!v) continue;
            let vs = v.beginParse();
            // "some contracts store attributes as a direct value" — the C++ hop.
            if (vs.remainingBits === 0 && vs.remainingRefs === 1) vs = vs.loadRef().beginParse();
            if (vs.remainingBits < 8) continue;
            const inner = vs.loadUint(8);
            let data: Buffer;
            if (inner === 0x00) {
                const r = parseSnakeData(vs);
                if (!r.ok) continue;
                data = r.value;
            } else if (inner === 0x01) {
                // chunks
                try {
                    const cd = vs.loadDict(Dictionary.Keys.Uint(32), Dictionary.Values.Cell());
                    const bufs: Buffer[] = [];
                    let c = 0;
                    while (cd.has(c)) {
                        const r = parseSnakeData(cd.get(c)!.beginParse());
                        if (!r.ok) break;
                        bufs.push(r.value); c++;
                    }
                    data = Buffer.concat(bufs);
                } catch { continue; }
            } else { continue; }
            if (attr === 'image_data') { map[attr] = data.toString('base64'); continue; }
            if (!checkUtf8(data)) continue;
            map[attr] = data.toString('utf8');
        }
        return { ok: true, layout: 'onchain', map };
    }
    return { ok: false, err: 'Unknown token data type' };
}

// ───────────────────────── toncenter NftItemDetectorR / NftCollectionDetectorR
//
// Tokens.cpp:183-355 (item) and Tokens.cpp:642-704 (collection), transcribed.

/** Tokens.cpp:259 — the hardcoded mainnet `.ton` DNS root. */
export const DOT_TON_ROOT_MAINNET =
    Address.parseRaw('0:b774d95eb20543f186c06b371ab88ad704f7e256130caf96189368a7d0cb6ccf');
/** Tokens.cpp:261 — the hardcoded mainnet `.t.me` root. */
export const DOT_T_ME_ROOT_MAINNET =
    Address.parseRaw('0:80d78a35f955a14b679faa887ff4cd5bfc0f43b4a4eea2a7e6927f3701b273c2');

export interface WorkerDnsEntry {
    domain: string;
    wallet?: Address; next_resolver?: Address;
    site_adnl?: string; storage_bag_id?: string;
}
export interface WorkerNftItem {
    detected: boolean;
    error?: string;
    /** the step that produced `error` */
    stage?: string;
    address?: Address;
    init?: boolean;
    index?: bigint;
    collection_address?: Address | null;
    owner_address?: Address | null;
    content?: Record<string, string>;
    dns_entry?: WorkerDnsEntry;
}

function sliceIsAddrNone(c: Cell | undefined): boolean {
    if (!c) return false;
    const s = c.beginParse();
    return s.remainingBits === 2 && s.remainingRefs === 0 && s.preloadUint(2) === 0;
}
function sliceToAddress(c: Cell | undefined): Address | null {
    if (!c) return null;
    try { return c.beginParse().loadAddress(); } catch { return null; }
}

/**
 * The whole toncenter NFT-item path: get_nft_data -> (collection) ->
 * get_nft_address_by_index verify -> get_nft_content -> parse_token_data ->
 * DNS-root gate. Any `detected:false` means the account does not appear in
 * toncenter's `nft_items` table at all.
 */
export async function workerNftItem(bc: Blockchain, addr: Address): Promise<WorkerNftItem> {
    const nd = await get(bc, addr, 'get_nft_data');
    // execute_smc_method<5>(..., {t_int, t_int, t_slice, t_slice, t_cell})
    if (!nd.ok) return { detected: false, stage: 'get_nft_data', error: nd.error };
    const want: Kind[][] = [['VmStkTinyInt', 'VmStkInt'], ['VmStkTinyInt', 'VmStkInt'],
                            ['VmStkSlice'], ['VmStkSlice'], ['VmStkCell']];
    if (nd.kinds!.length !== 5) {
        return { detected: false, stage: 'get_nft_data', error: 'get_nft_data unexpected result stack depth' };
    }
    for (let i = 0; i < 5; i++) {
        if (!want[i].includes(nd.kinds![i])) {
            return { detected: false, stage: 'get_nft_data',
                     error: `get_nft_data unexpected stack entry type (slot ${i} = ${nd.kinds![i]})` };
        }
    }
    const st = nd.stack!;
    const out: WorkerNftItem = { detected: false, address: addr };
    out.init = st[0].value !== 0n;
    out.index = st[1].value as bigint;

    const colCell = st[2].cell as Cell;
    if (sliceIsAddrNone(colCell)) out.collection_address = null;
    else {
        const a = sliceToAddress(colCell);
        if (!a) return { ...out, detected: false, stage: 'get_nft_data', error: 'nft collection address parsing failed' };
        out.collection_address = a;
    }
    const ownCell = st[3].cell as Cell;
    if (sliceIsAddrNone(ownCell)) out.owner_address = null;
    else {
        const a = sliceToAddress(ownCell);
        if (!a) return { ...out, detected: false, stage: 'get_nft_data', error: 'nft owner address parsing failed' };
        out.owner_address = a;
    }

    const indContent = st[4].cell as Cell;
    if (!out.collection_address) {
        const c = parseTokenData(indContent);
        if (!c.ok) return { ...out, detected: false, stage: 'parse_token_data(individual)', error: c.err };
        out.content = c.map;
        out.detected = true;
        return out;
    }

    // verify_with_collection — Tokens.cpp:303
    const ai = await get(bc, out.collection_address, 'get_nft_address_by_index',
        [{ type: 'int', value: out.index } as any]);
    if (!ai.ok) return { ...out, detected: false, stage: 'verify_with_collection', error: ai.error };
    if (ai.kinds!.length !== 1 || ai.kinds![0] !== 'VmStkSlice') {
        return { ...out, detected: false, stage: 'verify_with_collection',
                 error: 'get_nft_address_by_index unexpected stack entry type' };
    }
    const derived = sliceToAddress(ai.stack![0].cell as Cell);
    if (!derived) return { ...out, detected: false, stage: 'verify_with_collection',
                           error: 'get_nft_address_by_index parse address failed' };
    if (!derived.equals(addr)) {
        return { ...out, detected: false, stage: 'verify_with_collection',
                 error: "NFT Item doesn't belong to the referred collection" };
    }

    // get_content — Tokens.cpp:320
    const gc = await get(bc, out.collection_address, 'get_nft_content',
        [{ type: 'int', value: out.index } as any, { type: 'cell', cell: indContent } as any]);
    if (!gc.ok) return { ...out, detected: false, stage: 'get_nft_content', error: gc.error };
    if (gc.kinds!.length !== 1 || gc.kinds![0] !== 'VmStkCell') {
        return { ...out, detected: false, stage: 'get_nft_content',
                 error: 'get_nft_content unexpected stack entry type' };
    }
    const c = parseTokenData(gc.stack![0].cell as Cell);
    if (!c.ok) return { ...out, detected: false, stage: 'parse_token_data(collection)',
                        error: `failed to get nft item content: ${c.err}` };
    out.content = c.map;

    // process_domain_and_dns_data — Tokens.cpp:328. THE ROOT GATE.
    for (const [root, fn] of [[DOT_TON_ROOT_MAINNET, 'get_domain'],
                              [DOT_T_ME_ROOT_MAINNET, 'get_full_domain']] as const) {
        if (!out.collection_address.equals(root)) continue;
        const d = await get(bc, addr, fn);
        if (!d.ok || d.kinds![0] !== 'VmStkSlice') continue;
        const sl = (d.stack![0].cell as Cell).beginParse();
        if (sl.remainingBits % 8 !== 0) continue;
        const raw = sl.loadBuffer(sl.remainingBits / 8);
        const domain = fn === 'get_domain'
            ? raw.toString('utf8') + '.ton'
            : raw.toString('utf8').split('\0').filter((_, i, a) => i < a.length).reverse()
                  .filter(Boolean).join('.');
        out.content!['domain'] = domain;
        const dns = await workerDnsEntry(bc, addr);
        if (dns) { dns.domain = domain; out.dns_entry = dns; }
    }
    out.detected = true;
    return out;
}

/** get_dns_entry_data() — Tokens.cpp:355-410. */
export async function workerDnsEntry(bc: Blockchain, addr: Address): Promise<WorkerDnsEntry | null> {
    const zero = beginCell().storeUint(0, 8).endCell();
    const r = await get(bc, addr, 'dnsresolve',
        [{ type: 'slice', cell: zero } as any, { type: 'int', value: 0n } as any]);
    if (!r.ok) return null;
    if (r.kinds!.length !== 2) return null;
    if (!INT_SLOT.includes(r.kinds![0] as any)) return null;
    if (Number(r.stack![0].value) !== 8) return null;           // "unexpected bits cnt resolved"
    const rec = r.stack![1];
    if (rec.type !== 'cell') return { domain: '' };             // recordset null -> empty entry
    const out: WorkerDnsEntry = { domain: '' };
    let d: Dictionary<Buffer, Cell>;
    try {
        d = Dictionary.loadDirect(Dictionary.Keys.Buffer(32), Dictionary.Values.Cell(), rec.cell as Cell);
    } catch { return out; }
    const wallet = d.get(sha256('wallet'));
    if (wallet) {
        const s = wallet.beginParse();
        if (s.remainingBits >= 16 && s.preloadUint(16) === 0x9fd3) {
            s.loadUint(16);
            try { out.wallet = s.loadAddress(); } catch { /* MsgAddressInt required */ }
        }
    }
    const nr = d.get(sha256('dns_next_resolver'));
    if (nr) {
        const s = nr.beginParse();
        if (s.remainingBits >= 16 && s.preloadUint(16) === 0xba93) {
            s.loadUint(16);
            try { out.next_resolver = s.loadAddress(); } catch { /* */ }
        }
    }
    return out;
}

export interface WorkerNftCollection {
    detected: boolean; error?: string; stage?: string;
    next_item_index?: bigint;
    owner_address?: Address | null;
    collection_content?: Record<string, string>;
}

export async function workerNftCollection(bc: Blockchain, addr: Address): Promise<WorkerNftCollection> {
    const r = await get(bc, addr, 'get_collection_data');
    if (!r.ok) return { detected: false, stage: 'get_collection_data', error: r.error };
    if (r.kinds!.length !== 3) return { detected: false, stage: 'get_collection_data',
                                        error: 'get_collection_data unexpected result stack depth' };
    const want: Kind[][] = [['VmStkTinyInt', 'VmStkInt'], ['VmStkCell'], ['VmStkSlice']];
    for (let i = 0; i < 3; i++) {
        if (!want[i].includes(r.kinds![i])) {
            return { detected: false, stage: 'get_collection_data',
                     error: `get_collection_data unexpected stack entry type (slot ${i} = ${r.kinds![i]})` };
        }
    }
    const out: WorkerNftCollection = { detected: false };
    out.next_item_index = r.stack![0].value as bigint;
    const ownCell = r.stack![2].cell as Cell;
    out.owner_address = sliceIsAddrNone(ownCell) ? null : sliceToAddress(ownCell);
    if (!sliceIsAddrNone(ownCell) && !out.owner_address) {
        return { ...out, detected: false, stage: 'get_collection_data', error: 'owner address parse failed' };
    }
    const c = parseTokenData(r.stack![1].cell as Cell);
    if (!c.ok) return { ...out, detected: false, stage: 'parse_token_data(collection_content)',
                        error: `get_collection_data collection_content parsing failed: ${c.err}` };
    out.collection_content = c.map;
    out.detected = true;
    return out;
}

// ───────────────────────────── tongo abi/inspect.go GetCodeInfo, transcribed
//
// `root.NextRef()` -> Hashmap<Uint19, Cell>. `isMethodOkToTry(name)` is
// `methods[crc16_xmodem(name)|0x10000]`. If this dictionary cannot be walked,
// tonapi tries NO get-methods at all and the account is interface-less.

export function crc16xmodem(buf: Buffer): number {
    let crc = 0;
    for (const b of buf) {
        crc ^= b << 8;
        for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc & 0xffff;
}
export const methodId = (name: string) => (crc16xmodem(Buffer.from(name, 'utf8')) & 0xffff) | 0x10000;

function readLabel(sl: Slice, m: number): string {
    const nBits = Math.ceil(Math.log2(m + 1));
    if (!sl.loadBit()) {
        let n = 0; while (sl.loadBit()) n++;
        let s = ''; for (let i = 0; i < n; i++) s += sl.loadBit() ? '1' : '0';
        return s;
    } else if (!sl.loadBit()) {
        const n = sl.loadUint(nBits);
        let s = ''; for (let i = 0; i < n; i++) s += sl.loadBit() ? '1' : '0';
        return s;
    } else {
        const v = sl.loadBit() ? '1' : '0';
        return v.repeat(sl.loadUint(nBits));
    }
}
function walkDict(cell: Cell, m: number, prefix: string, out: number[]) {
    const sl = cell.beginParse();
    const label = readLabel(sl, m);
    const pfx = prefix + label;
    const mm = m - label.length;
    if (mm === 0) { out.push(parseInt(pfx, 2)); return; }
    walkDict(sl.loadRef(), mm - 1, pfx + '0', out);
    walkDict(sl.loadRef(), mm - 1, pfx + '1', out);
}

/** tongo GetCodeInfo(): the method-id set an inspector will consider. */
export function codeMethodIds(code: Cell): number[] {
    if (code.refs.length === 0) return [];      // "we are OK, if there is no information"
    const out: number[] = [];
    walkDict(code.refs[0], 19, '', out);
    return out.sort((a, b) => a - b);
}

// ───────────────────────── Go semantics that leak into explorer output

/**
 * Go `big.Int.Int64()`: "If x cannot be represented in an int64, the result is
 * undefined." The gc implementation returns low64(x), negated when x is
 * negative — i.e. the low 64 bits reinterpreted as a signed int64.
 *
 * opentonapi pkg/api/nft_converters.go:24 does exactly this to our 256-bit
 * index before putting it in the REST response.
 */
export function goBigIntToInt64(v: bigint): bigint {
    const low = ((v < 0n ? -v : v) & (2n ** 64n - 1n));
    const signed = low >= 2n ** 63n ? low - 2n ** 64n : low;
    return v < 0n ? -signed : signed;
}

/**
 * opentonapi pkg/api/dns_handlers.go:78 — the anti-phishing length guard on
 * /v2/dns/{domain_name}. `len()` on a Go string is BYTES.
 */
export function tonapiDnsResolveRejects(fqdn: string): false | string {
    const n = Buffer.byteLength(fqdn, 'utf8');
    if (n === 48 || n === 52 || (n === 46 && fqdn.startsWith('0x'))) {
        return `400 "domains with length 46, 48 and 52 can't be resolved by security issues" (len=${n})`;
    }
    if (n > 127) return `400 "domain name is too long" (len=${n})`;
    if (/^sei1[a-z0-9]{38}.*/.test(fqdn)) return '400 "domain is not allowed"';
    return false;
}

/** tongo contract/dns/dns.go convertDomain(): "a.b.c" -> "c\0b\0a\0". */
export function convertDomain(domain: string): Buffer {
    return Buffer.from(domain.split('.').reverse().join('\0') + '\0', 'utf8');
}

/**
 * tongo contract/dns/dns.go resolve(), one hop. Returns what the CALLER sees,
 * which is what tonapi turns into an HTTP status.
 */
export type DnsHop =
    | { kind: 'ErrNotResolved'; why: string }
    | { kind: 'raw-error'; why: string }          // NOT wrapped -> tonapi 500
    | { kind: 'panic'; why: string }
    | { kind: 'records'; cell: Cell }
    | { kind: 'next'; consumed: number };

export async function tongoDnsHop(bc: Blockchain, resolver: Address, dom: Buffer): Promise<DnsHop> {
    const n = dom.length;
    const r = await get(bc, resolver, 'dnsresolve',
        [{ type: 'slice', cell: beginCell().storeBuffer(dom).endCell() } as any,
         { type: 'int', value: 0n } as any]);
    if (!r.ok) return { kind: 'ErrNotResolved', why: `exit ${r.exit ?? '?'} -> "method execution failed"` };
    const kinds = r.kinds!;
    if (kinds.length === 2 && kinds[0] === 'VmStkTinyInt' && r.stack![0].value === 0n && kinds[1] === 'VmStkNull') {
        return { kind: 'ErrNotResolved', why: 'dns.go explicit (0, null) arm' };
    }
    if (kinds.length !== 2 || kinds[1] === 'VmStkNull') {
        return { kind: 'ErrNotResolved', why: 'stack.Unmarshal failed -> wrapped ErrNotResolved' };
    }
    const bits = Number(r.stack![0].value);
    if (bits % 8 !== 0) return { kind: 'ErrNotResolved', why: 'invalid qty of resolved bits' };
    if (bits === 0) return { kind: 'ErrNotResolved', why: 'ResolvedBits == 0' };
    const cell = r.stack![1].cell as Cell;
    if (bits / 8 === n) {
        const s = cell.beginParse();
        if (s.remainingBits === 0 && s.remainingRefs === 0) {
            return { kind: 'raw-error', why: 'tlb.Unmarshal(DNSRecordSet) on an empty cell -> RAW error, tonapi 500' };
        }
        return { kind: 'records', cell };
    }
    if (bits / 8 > n) return { kind: 'panic', why: `dom[${bits / 8}:] on a ${n}-byte slice -> Go slice bounds panic` };
    return { kind: 'next', consumed: bits / 8 };
}

// ─────────────────────────────────────────────────────────── small helpers

export const short = (a: Address | null | undefined) =>
    a ? a.toString().slice(0, 6) + '…' + a.toString().slice(-4) : 'null';
export const log = (s = '') => console.log('  ' + s);
export function row(cells: (string | number)[], widths: number[]) {
    return cells.map((c, i) => String(c).padEnd(widths[i])).join(' | ');
}
