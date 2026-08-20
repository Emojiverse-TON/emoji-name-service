// R17 gas/limits/storage harness.
//
// Everything here MEASURES. No constant from a contract comment, a prior audit
// or a script's conclusion is trusted: gas comes off the sandbox executor,
// cell/bit counts come off the real serialized account state, and the storage
// price schedule is READ OUT OF THE CONFIG DICTIONARY rather than assumed.
//
// The mainnet fee patch is a verbatim copy of the one the repo's own green
// baseline uses (tests/R11Operability.spec.ts §E / audit/round16/refute-high/_rig.ts),
// so nothing here can drift from the numbers the rest of the suite is pinned to.
import { Address, Cell, Dictionary, Slice, beginCell } from '@ton/core';
import { Blockchain } from '@ton/sandbox';

// R23 — the pessimistic (pre-2026-04-29) basechain row, asked for by name.
//
// This folder's job is ceilings: "how much gas can the worst case burn, and does
// the budget cover it". A ceiling measured at 400 nanoton/gas bounds the live
// 66.667 row six times over, so the expensive row is the right one and every
// number this folder has published stays valid. What was wrong was the label —
// see tests/_chainfees.ts.
import { legacyFees, MAINNET_LEGACY_6X, MAINNET_LIVE, nanotonPerGas, gasCost, gasBudget }
    from '../../../tests/_chainfees';
export { legacyFees, MAINNET_LEGACY_6X, MAINNET_LIVE, gasCost, gasBudget };

// R23b: what `gasUsed` COSTS on the row this folder installs, and how much gas a
// funding constant BUYS there. Both were written as `* 400n` / `/ 400` at the call
// sites — the pre-2026-04-29 price, hard-coded into log lines and into E4's sweep
// economics verdict. Exact against those literals; only the provenance changed.
export const LEGACY_GAS = (gas: bigint) => gasCost(MAINNET_LEGACY_6X, gas);
export const LEGACY_BUDGET = (value: bigint) => gasBudget(MAINNET_LEGACY_6X, value);

/** nanoton per unit of gas at the row `legacyFees` installs (400). */
export const NANOTON_PER_GAS = MAINNET_LEGACY_6X.gas.gasPrice / 65536n;
/** ...and at the row the chain actually charges today (66.6667, so this floors to 66). */
export const NANOTON_PER_GAS_LIVE = MAINNET_LIVE.gas.gasPrice / 65536n;

// ---------------------------------------------------------------------------
// config readers — the yardstick, read not assumed
// ---------------------------------------------------------------------------
export function configDict(bc: Blockchain) {
    const root = Cell.fromBoc(Buffer.from(bc.config.toBoc()))[0];
    return Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), root);
}

export interface StorageRow {
    utimeSince: number; bitPricePs: bigint; cellPricePs: bigint;
    mcBitPricePs: bigint; mcCellPricePs: bigint;
}
/** ConfigParam 18 = Hashmap 32 StoragePrices. Decoder copied from scripts/net-config.ts. */
export function readParam18(bc: Blockchain): StorageRow[] {
    const root = configDict(bc).get(18)!;
    const d = Dictionary.loadDirect(Dictionary.Keys.Uint(32), {
        serialize: () => { throw new Error('read-only'); },
        parse: (s: Slice): StorageRow => {
            const tag = s.loadUint(8);
            if (tag !== 0xcc) throw new Error(`unexpected StoragePrices tag 0x${tag.toString(16)}`);
            return {
                utimeSince: s.loadUint(32),
                bitPricePs: s.loadUintBig(64),
                cellPricePs: s.loadUintBig(64),
                mcBitPricePs: s.loadUintBig(64),
                mcCellPricePs: s.loadUintBig(64),
            };
        },
    }, root);
    return [...d.values()].sort((a, b) => a.utimeSince - b.utimeSince);
}

export function readGasParam(bc: Blockchain, id: 20 | 21) {
    const s = configDict(bc).get(id)!.beginParse();
    let flat: { flatGasLimit: bigint; flatGasPrice: bigint } | null = null;
    let tag = s.loadUint(8);
    if (tag === 0xd1) { flat = { flatGasLimit: s.loadUintBig(64), flatGasPrice: s.loadUintBig(64) }; tag = s.loadUint(8); }
    const gasPrice = s.loadUintBig(64);
    const gasLimit = s.loadUintBig(64);
    const specialGasLimit = tag === 0xde ? s.loadUintBig(64) : null;
    const gasCredit = s.loadUintBig(64);
    const blockGasLimit = s.loadUintBig(64);
    const freezeDueLimit = s.loadUintBig(64);
    const deleteDueLimit = s.loadUintBig(64);
    return { flat, gasPrice, gasLimit, specialGasLimit, gasCredit, blockGasLimit, freezeDueLimit, deleteDueLimit };
}

export function readSizeLimits(bc: Blockchain) {
    const s = configDict(bc).get(43)!.beginParse();
    const tag = s.loadUint(8);
    const o: any = { tag };
    o.maxMsgBits = s.loadUint(32);
    o.maxMsgCells = s.loadUint(32);
    o.maxLibraryCells = s.loadUint(32);
    o.maxVmDataDepth = s.loadUint(16);
    o.maxExtMsgSize = s.loadUint(32);
    o.maxExtMsgDepth = s.loadUint(16);
    if (tag >= 0x02) { o.maxAccStateCells = s.loadUint(32); o.maxAccStateBits = s.loadUint(32); }
    return o;
}

/** The two published rows. sandbox row 0 = gen-zerostate defaults; the second is mainnet's. */
export const SCHEDULES = [
    { label: 'gen-zerostate (bit 1 / cell 500)', bit: 1n, cell: 500n },
    { label: 'mainnet param18 (bit 0 / cell 135)', bit: 0n, cell: 135n },
];
export const MC_SCHEDULE = { label: 'masterchain (bit 1000 / cell 500000)', bit: 1000n, cell: 500000n };

export const PS = 65536n;           // prices are "per second << 16"
export const YEAR_S = 31536000n;

/** nanoton per year of storage for a (cells, bits) account state at a given row */
export function rentPerYear(cells: number, bits: number, row: { bit: bigint; cell: bigint }): bigint {
    return (BigInt(cells) * row.cell + BigInt(bits) * row.bit) * YEAR_S / PS;
}

// ---------------------------------------------------------------------------
// cell-tree measurement
// ---------------------------------------------------------------------------
export interface TreeStats { cells: number; bits: number; maxDepth: number; maxBits: number; maxRefs: number }
export function treeStats(root: Cell): TreeStats {
    const seen = new Set<string>();
    let cells = 0, bits = 0, maxBits = 0, maxRefs = 0, maxDepth = 0;
    const stack: [Cell, number][] = [[root, 0]];
    while (stack.length) {
        const [c, d] = stack.pop()!;
        const h = c.hash().toString('hex');
        if (seen.has(h)) continue;
        seen.add(h);
        cells += 1; bits += c.bits.length;
        if (c.bits.length > maxBits) maxBits = c.bits.length;
        if (c.refs.length > maxRefs) maxRefs = c.refs.length;
        if (d > maxDepth) maxDepth = d;
        for (const r of c.refs) stack.push([r, d + 1]);
    }
    return { cells, bits, maxDepth, maxBits, maxRefs };
}

/** Account state as the chain counts it: code + data, deduplicated together. */
export async function accountState(bc: Blockchain, a: Address) {
    const acct = await bc.getContract(a);
    const st: any = (acct.account?.account?.storage?.state as any)?.state;
    const code: Cell | undefined = st?.code, data: Cell | undefined = st?.data;
    const seen = new Set<string>();
    let cells = 0, bits = 0;
    const walk = (c?: Cell) => {
        if (!c) return;
        const stack = [c];
        while (stack.length) {
            const x = stack.pop()!;
            const h = x.hash().toString('hex');
            if (seen.has(h)) continue;
            seen.add(h); cells++; bits += x.bits.length;
            for (const r of x.refs) stack.push(r);
        }
    };
    walk(code); walk(data);
    return {
        cells, bits, balance: acct.balance,
        codeStats: code ? treeStats(code) : null,
        dataStats: data ? treeStats(data) : null,
    };
}

// ---------------------------------------------------------------------------
// gas / phase readers
// ---------------------------------------------------------------------------
export function txsTo(res: any, addr: Address) {
    return res.transactions.filter((t: any) =>
        t.inMessage?.info?.dest?.toString() === addr.toString());
}
/** compute gas of the LAST transaction delivered to `addr` */
export function gasAt(res: any, addr: Address): number {
    let g = 0;
    for (const t of txsTo(res, addr)) {
        const c = (t.description as any)?.computePhase;
        if (c?.type === 'vm') g = Number(c.gasUsed ?? 0);
    }
    return g;
}
export function gasTotal(res: any): number {
    let g = 0;
    for (const t of res.transactions) {
        const c = (t.description as any)?.computePhase;
        if (c?.type === 'vm') g += Number(c.gasUsed ?? 0);
    }
    return g;
}
export function phasesAt(res: any, addr: Address) {
    const t = txsTo(res, addr).slice(-1)[0];
    if (!t) return null;
    const d: any = t.description;
    return {
        exit: d?.computePhase?.exitCode,
        gasUsed: Number(d?.computePhase?.gasUsed ?? 0),
        gasLimit: d?.computePhase?.gasLimit,
        vmSteps: d?.computePhase?.vmSteps,
        success: d?.computePhase?.success,
        actionSuccess: d?.actionPhase?.success,
        actionCode: d?.actionPhase?.resultCode,
        totalActions: d?.actionPhase?.totalActions,
        skipped: d?.actionPhase?.skippedActions,
        aborted: d?.aborted,
        storageFee: d?.storagePhase?.storageFeesCollected,
    };
}

export const g = (n: bigint | number) => (Number(n) / 1e9).toFixed(9);
export const pad = (s: any, n: number) => String(s).padStart(n);
export const padr = (s: any, n: number) => String(s).padEnd(n);
