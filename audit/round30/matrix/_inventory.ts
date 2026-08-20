/**
 * R30/matrix — THE OP INVENTORY, PARSED OUT OF THE FOUR CONTRACTS.
 *
 * Every prior round hand-listed the ops it was about to test. `tests/_opcodes.ts`
 * already proved why that is not good enough (R21-I4: a hand-typed "all 38
 * opcodes" table that a 39th arm would not have failed), but it only covers the
 * registrar. This extends the same discipline to all four files and adds the one
 * thing R21-I4 did not need: the FIELD LAYOUT, so a well-formed body and every
 * malformed neighbour of it can be MACHINE-GENERATED rather than written out.
 *
 * Nothing here is a copy of the contract. If a struct gains a field, the bodies
 * this module builds gain it too, and the truncation sweep covers the new
 * boundary automatically.
 */
import { readFileSync } from 'fs';
import { fileURLToPath } from 'node:url';
import { Address, beginCell, Builder, Cell } from '@ton/core';

export type ContractName =
    | 'emoji_registrar_v4'
    | 'emoji_nft_collection'
    | 'emoji_nft_item'
    | 'emoji_resolver_v2';

export const CONTRACTS: ContractName[] = [
    'emoji_registrar_v4', 'emoji_nft_collection', 'emoji_nft_item', 'emoji_resolver_v2',
];

const src = (c: ContractName) => readFileSync(
    fileURLToPath(new URL(`../../../contracts/${c}.tolk`, import.meta.url)), 'utf-8');

/**
 * Strip comments so field parsing sees code only.
 *
 * LINE comments first, then block comments. The other order is wrong on this
 * codebase: several `//` lines contain a literal `/*` (ASCII art and quoted
 * TL-B), and a block-first pass turns one of those into an opening delimiter
 * that swallows the next few hundred lines — which is exactly how the item's
 * `type AllowedMessage` went missing on the first run of this parser.
 */
function stripComments(s: string): string {
    const noLine = s.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
    return noLine.replace(/\/\*[\s\S]*?\*\//g, '');
}

export interface Field {
    name: string;
    type: string;
}

export interface StructDef {
    name: string;
    opcode: number | null;    // null for a struct with no `(0x..)` tag
    fields: Field[];
}

/** Every `struct [(0x..)] Name { ... }` in one file. */
export function structs(c: ContractName): Map<string, StructDef> {
    const s = stripComments(src(c));
    const out = new Map<string, StructDef>();
    const re = /struct\s*(?:\((0x[0-9a-fA-F]+)\)\s*)?(\w+)\s*\{([^{}]*)\}/g;
    for (const m of s.matchAll(re)) {
        const fields: Field[] = [];
        for (const line of m[3].split('\n')) {
            const f = line.trim().match(/^(\w+)\s*:\s*(.+?)\s*$/);
            if (f) fields.push({ name: f[1], type: f[2].replace(/,$/, '').trim() });
        }
        out.set(m[2], { name: m[2], opcode: m[1] ? Number(m[1]) : null, fields });
    }
    return out;
}

/** The arms of the file's inbound union, in declaration order. */
export function unionArms(c: ContractName): string[] {
    const s = stripComments(src(c));
    const m = s.match(/type\s+(?:AllowedMessage|IncomingMessage)\s*=([\s\S]*?);/);
    if (!m) throw new Error(`${c}: no inbound union found`);
    const names = m[1].split('|').map((x) => x.trim()).filter(Boolean);
    if (names.length === 0) throw new Error(`${c}: union parsed empty`);
    return names;
}

/** The `Name => { ... }` handler body, sliced by indentation. */
export function handlerBody(c: ContractName, arm: string): string {
    const s = src(c);
    const open = s.indexOf(`\n        ${arm} => {`);
    if (open < 0) throw new Error(`${c}: no handler for ${arm}`);
    const close = s.indexOf('\n        }', open);
    if (close < 0) throw new Error(`${c}: unterminated handler for ${arm}`);
    return s.slice(open, close);
}

export interface OpInfo {
    contract: ContractName;
    name: string;
    opcode: number;
    fields: Field[];
    body: string;
    /** the handler runs an explicit remainingBitsCount()/remainingRefsCount() gate */
    hasShapeGuard: boolean;
    /** the shape gate answers with rejectAndRefund/refundAndStop rather than a throw */
    shapeGuardRefunds: boolean;
    /** the handler reads at least one `msg.<field>` (i.e. a lazy load fires) */
    readsFields: boolean;
    /** first `msg.<field>` mentioned in the handler, or null */
    firstFieldRead: string | null;
    /** the handler compares in.senderAddress against something */
    hasSenderGate: boolean;
    /** character offset of the first sender comparison, -1 if none */
    senderGateAt: number;
    /** character offset of the first shape gate, -1 if none */
    shapeGuardAt: number;
    /** character offset of the first msg.<field> read, -1 if none */
    firstFieldAt: number;
}

const SHAPE_RE = /remaining(Bits|Refs)Count\s*\(\s*\)/;

export function ops(c: ContractName): OpInfo[] {
    const defs = structs(c);
    return unionArms(c).map((name) => {
        const d = defs.get(name);
        if (!d) throw new Error(`${c}: union arm ${name} has no struct`);
        if (d.opcode === null) throw new Error(`${c}: ${name} has no opcode tag`);
        const body = handlerBody(c, name);
        // in.body.remainingBitsCount() gates only; msg-side probes come after.
        const shapeM = body.match(/in\.body\.remaining(?:Bits|Refs)Count\s*\(\s*\)/);
        const shapeGuardAt = shapeM ? shapeM.index! : -1;
        const fieldM = body.match(/\bmsg\.(\w+)/);
        const senderM = body.match(/in\.senderAddress\s*[!=]=/);
        // does the FIRST shape gate answer with a refund?
        let shapeGuardRefunds = false;
        if (shapeGuardAt >= 0) {
            const around = body.slice(shapeGuardAt, shapeGuardAt + 400);
            shapeGuardRefunds = /rejectAndRefund|refundAndStop|RejectedRefund/.test(around)
                && !/^\s*assert/.test(body.slice(Math.max(0, shapeGuardAt - 40), shapeGuardAt));
        }
        return {
            contract: c,
            name,
            opcode: d.opcode,
            fields: d.fields,
            body,
            hasShapeGuard: shapeGuardAt >= 0 || SHAPE_RE.test(body),
            shapeGuardRefunds,
            readsFields: !!fieldM,
            firstFieldRead: fieldM ? fieldM[1] : null,
            hasSenderGate: !!senderM,
            senderGateAt: senderM ? senderM.index! : -1,
            shapeGuardAt,
            firstFieldAt: fieldM ? fieldM.index! : -1,
        };
    });
}

// ---------------------------------------------------------------------------
// BODY BUILDER — a well-formed body for any parsed struct, plus its bit/ref shape
// ---------------------------------------------------------------------------

export interface FieldPlan {
    name: string;
    type: string;
    /** bits this field contributes with the chosen value */
    bits: number;
    /** refs this field contributes with the chosen value */
    refs: number;
}

export interface BodyPlan {
    bits: number;
    refs: number;
    plan: FieldPlan[];
}

export interface BuildOpts {
    /** basechain address to use for every `address` field */
    addr: Address;
    /** value for `coins` fields */
    coins?: bigint;
    /** set `address?` fields (default true = addr_std, false = addr_none) */
    optAddrSet?: boolean;
    /** set `cell?` fields (default true) */
    optCellSet?: boolean;
    /** ref payload used for `cell` / `Cell<X>` / `cell?` fields */
    refCell?: Cell;
    /** per-field override of the ref payload */
    refFor?: (fieldName: string, type: string) => Cell | undefined;
    /** bits placed in a `RemainingBitsAndRefs` tail */
    tailBits?: number;
}

function writeVarCoins(b: Builder, v: bigint): number {
    b.storeCoins(v);
    // VarUInteger 16: 4-bit length + 8*len
    let n = 0; let x = v;
    while (x > 0n) { n++; x >>= 8n; }
    return 4 + n * 8;
}

/** Serialise a well-formed body for `def`, and report its exact shape. */
export function buildBody(def: StructDef, o: BuildOpts): { cell: Cell; shape: BodyPlan } {
    const b = beginCell();
    const plan: FieldPlan[] = [];
    let bits = 0, refs = 0;
    const push = (name: string, type: string, db: number, dr: number) => {
        plan.push({ name, type, bits: db, refs: dr }); bits += db; refs += dr;
    };
    if (def.opcode === null) throw new Error(`${def.name}: no opcode`);
    b.storeUint(def.opcode, 32); push('<op>', 'uint32', 32, 0);

    const refCell = o.refCell ?? beginCell().storeUint(0xdead, 16).endCell();
    for (const f of def.fields) {
        const t = f.type;
        const ref = o.refFor?.(f.name, t) ?? refCell;
        const um = t.match(/^u?int(\d+)$/);
        if (um) { b.storeUint(0, Number(um[1])); push(f.name, t, Number(um[1]), 0); continue; }
        if (t === 'bool') { b.storeBit(false); push(f.name, t, 1, 0); continue; }
        if (t === 'coins') { const n = writeVarCoins(b, o.coins ?? 0n); push(f.name, t, n, 0); continue; }
        if (t === 'address') { b.storeAddress(o.addr); push(f.name, t, 267, 0); continue; }
        if (t === 'address?') {
            if (o.optAddrSet === false) { b.storeAddress(null); push(f.name, t, 2, 0); }
            else { b.storeAddress(o.addr); push(f.name, t, 267, 0); }
            continue;
        }
        if (t === 'cell') { b.storeRef(ref); push(f.name, t, 0, 1); continue; }
        if (t === 'cell?') {
            if (o.optCellSet === false) { b.storeBit(false); push(f.name, t, 1, 0); }
            else { b.storeBit(true); b.storeRef(ref); push(f.name, t, 1, 1); }
            continue;
        }
        if (/^Cell<.+>$/.test(t)) { b.storeRef(ref); push(f.name, t, 0, 1); continue; }
        if (t === 'RemainingBitsAndRefs') {
            const n = o.tailBits ?? 1;
            if (n > 0) b.storeUint(0, n);
            push(f.name, t, n, 0);
            continue;
        }
        if (t === 'bits512') { b.storeBuffer(Buffer.alloc(64)); push(f.name, t, 512, 0); continue; }
        throw new Error(`buildBody: unhandled field type "${t}" on ${def.name}.${f.name}`);
    }
    return { cell: b.endCell(), shape: { bits, refs, plan } };
}

/** Rebuild `cell` keeping only the first `keepBits` bits and `keepRefs` refs. */
export function truncate(cell: Cell, keepBits: number, keepRefs: number): Cell {
    const s = cell.beginParse();
    const bits = Math.min(keepBits, s.remainingBits);
    const b = beginCell().storeBits(s.loadBits(bits));
    for (let i = 0; i < Math.min(keepRefs, cell.refs.length); i++) b.storeRef(cell.refs[i]);
    return b.endCell();
}

/** `cell` with `extraBits` zero bits and `extraRefs` dummy refs appended. */
export function extend(cell: Cell, extraBits: number, extraRefs: number): Cell {
    const s = cell.beginParse();
    const b = beginCell().storeBits(s.loadBits(s.remainingBits));
    for (const r of cell.refs) b.storeRef(r);
    if (extraBits > 0) b.storeUint(0, extraBits);
    for (let i = 0; i < extraRefs; i++) b.storeRef(beginCell().storeUint(i, 8).endCell());
    return b.endCell();
}
