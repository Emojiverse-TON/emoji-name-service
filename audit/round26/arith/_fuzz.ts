// =============================================================================
// R26 ARITHMETIC AND INVARIANT FUZZ CAMPAIGN — HARNESS
// =============================================================================
//
// WHAT THIS IS, AND — MORE IMPORTANTLY — WHAT IT IS NOT
// -----------------------------------------------------------------------------
// `scripts/tsa-gate.mjs` runs the TON Symbolic Analyzer over the compiled BOCs
// and enforces two things: `arithmetic == 0` on receivers (TSA ruleIds
// integer-overflow / integer-out-of-range / cell-overflow / division-by-zero),
// and a committed per-contract cell-underflow ceiling. R26 moved two of the four
// code hashes:
//
//     emoji_registrar_v4   EB32B1E63089E2BA  ->  B14FE09011DBA7E4
//     emoji_nft_item       6BDFC95F0726B9FB  ->  61C10A364B38EF07
//     emoji_nft_collection 83BF3A15E5CC2C9E  ->  650EAADF5DFC425A   (R26-5, found HERE)
//     emoji_resolver_v2    7BFE19CF5355A12E  ->  5313741FF4CCE412   (R26-6, found HERE)
//
// so the ceilings in `audit/round21/tsa/tsa-baseline.json` were measured against
// the R25 build, the gate correctly reports RATCHET STALE and SKIPS, and the
// gate's own words for that are "This is a skip, not a pass." The TSA CLI jar is
// not obtainable in this container.
//
// THIS CAMPAIGN IS NOT A SUBSTITUTE FOR THAT GATE AND MUST NOT BE READ AS ONE.
//
//   * Symbolic execution reasons over ALL inputs on a path. It answers "no input
//     whatsoever reaches an arithmetic fault here", by constraint solving.
//   * Fuzzing SAMPLES. It answers "none of the N concrete inputs I actually drove
//     reached one". N is finite, the sampler is biased by whatever its author
//     thought of, and a fault behind a 256-bit equality (a signature check, a
//     commitment preimage, an exact hash match) is unreachable by sampling at any
//     N a machine can run. TSA finds those; this cannot.
//   * TSA also reaches states no message sequence can construct — that is why the
//     gate insists on a DRIVEN c4 (`scripts/tsa-state.ts`), because an
//     unconstrained one produced 230 findings against 36 and none of the extra
//     194 were real. Conversely, everything this campaign drives is by
//     construction reachable, which is the one thing it has that TSA does not.
//
// So a green run here licenses exactly this sentence and no stronger one:
//
//     "Across N concrete adversarial inputs on the R26 bytecode, at both the live
//      and the pessimistic mainnet fee schedules, no TVM arithmetic fault was
//      observed on any reachable path, and the escrow / solvency / counter / term
//      invariants held on every one."
//
// It does NOT license "the R26 build has no arithmetic faults". Re-measuring the
// TSA ratchet remains a launch blocker (AUDIT_R26_LAUNCH_READINESS.md §5 item 2),
// and this file exists as partial cover for the window in which it cannot be run,
// not as its replacement.
//
// -----------------------------------------------------------------------------
// SEEDING, SCALE, AND HOW TO RUN IT
// -----------------------------------------------------------------------------
// Every spec is seeded and reproducible, following the `R17_SEED` convention set
// by audit/round17/econ/D_escrowfuzz.spec.ts:
//
//     R26_SEED=...        the master seed (printed by every spec, default 20260818)
//     R26_FUZZ_SCALE=...  iteration multiplier, default 1
//
// A failure prints the seed, the property, the step and the exact input, and
// re-running with the same R26_SEED replays it byte for byte. Each spec draws
// from an INDEPENDENT child stream (`Rng.child(tag)`), so adding a step to one
// property cannot shift the inputs another one draws.
//
//     # the default campaign — 17,492 inputs, 329s wall on 2 cores
//     npx vitest run --config audit/round26/arith/vitest.config.ts
//
//     # one property
//     npx vitest run --config audit/round26/arith/vitest.config.ts \
//         audit/round26/arith/P6_message_shapes.spec.ts
//
//     # harder: 3x the iterations at a fresh seed (26,074 shape inputs, ~320s
//     # for P6 alone). CI/overnight wants 10-50 here, and a different seed each
//     # night — the inventories in P6 are seed-independent and must stay so.
//     R26_SEED=31337 R26_FUZZ_SCALE=3 \
//         npx vitest run --config audit/round26/arith/vitest.config.ts
//
//     # replay a failure exactly
//     R26_SEED=<the seed the failing run printed> \
//         npx vitest run --config audit/round26/arith/vitest.config.ts
//
// The folder is also picked up by the repo's own `npm run test:audit`
// (audit/**/*.spec.ts) with no quarantine entry, because every spec here is a
// regression pin that passes on the shipped build.
//
// MEASURED, build 38A83B19 / 61C10A36 / 83BF3A15 / 7BFE19CF, SCALE=1:
//
//     P1a  6,120   getters across the int257 corpus              0 violations
//     P1b  1,264   every arm, well-formed shape, hostile values  0
//     P1c    140   every `coins` field at the varuint16 ceiling  0
//     P1d    226   bps + royalty splits incl. zero denominator   0
//     P2     465   escrow conservation, 4 interleavings          0
//     P3     180   the freeBalance withdrawal boundary           0
//     P4     179   counter integrity + underflow attempts        0
//     P5a-d  224   term arithmetic at every boundary             0
//     P6A  6,952   wallet-reachable shape surface                0
//     P6B  1,738   privileged shape surface                      0
//     P6R      4   the R26-FUZZ-1 minimal reproducer             0
//                  ------------------------------------------------
//                  17,492 inputs, 0 arithmetic faults, 0 invariant violations
//
// Re-run green at R26_SEED=777 (SCALE 1) and R26_SEED=31337 (SCALE 3, P6 only).
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, Cell, beginCell, contractAddress, toNano } from '@ton/core';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'node:url';
import { FeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, applyFeeSchedule } from '../../../tests/_chainfees';

export { MAINNET_LIVE, MAINNET_LEGACY_6X };
export type { FeeSchedule };

// -----------------------------------------------------------------------------
// seed / scale
// -----------------------------------------------------------------------------
export const SEED = Number(process.env.R26_SEED ?? 20260818);
export const SCALE = Number(process.env.R26_FUZZ_SCALE ?? 1);
/** Scale an iteration count. Never returns 0, so SCALE=0.01 still smoke-tests. */
export const N = (base: number) => Math.max(1, Math.round(base * SCALE));

/** mulberry32 — the PRNG the repo already fuzzes with (audit/round17/econ/_e17.ts). */
export function mulberry32(seed: number) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export class Rng {
    private r: () => number;
    constructor(public readonly seed: number) { this.r = mulberry32(seed); }
    next() { return this.r(); }
    int(n: number) { return Math.floor(this.r() * n); }
    /** inclusive both ends */
    range(lo: number, hi: number) { return lo + Math.floor(this.r() * (hi - lo + 1)); }
    pick<T>(a: readonly T[]): T { return a[Math.floor(this.r() * a.length)]; }
    chance(p: number) { return this.r() < p; }
    /** a uniformly random unsigned bigint of exactly `bits` bits (top bit free) */
    bigBits(bits: number): bigint {
        let v = 0n;
        for (let i = 0; i < bits; i += 30) {
            const take = BigInt(Math.min(30, bits - i));
            v = (v << take) | BigInt(Math.floor(this.r() * Number(1n << take)));
        }
        return v;
    }
    /** derive an independent child stream, so adding a step to one spec cannot
     *  shift the inputs another spec draws. */
    child(tag: string): Rng {
        let h = this.seed >>> 0;
        for (let i = 0; i < tag.length; i++) h = (Math.imul(h ^ tag.charCodeAt(i), 0x01000193) >>> 0);
        return new Rng(h);
    }
}

// -----------------------------------------------------------------------------
// THE EXIT-CODE CATALOGUE, PARSED FROM THE CONTRACTS RATHER THAN MIRRORED
// -----------------------------------------------------------------------------
// R21-I4's discipline (tests/_opcodes.ts): a hand-typed list of "every opcode" or
// "every error" cannot fail when the contract grows one more. Both tables below
// are derived from contracts/*.tolk, so a new arm or a new ERR_ constant is
// picked up on the next run and cannot silently fall outside the fuzz.
export type Which = 'registrar' | 'collection' | 'item' | 'resolver';
const SRC_FILE: Record<Which, string> = {
    registrar: 'emoji_registrar_v4',
    collection: 'emoji_nft_collection',
    item: 'emoji_nft_item',
    resolver: 'emoji_resolver_v2',
};
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const srcCache = new Map<Which, string>();
export function src(w: Which): string {
    if (!srcCache.has(w)) srcCache.set(w, readFileSync(`${REPO}contracts/${SRC_FILE[w]}.tolk`, 'utf-8'));
    return srcCache.get(w)!;
}

/** Every `const ERR_… = N;` the contract declares: N -> name. */
export function errorCatalogue(w: Which): Map<number, string> {
    const out = new Map<number, string>();
    for (const m of src(w).matchAll(/^const\s+(ERR_\w+)\s*(?::\s*int\s*)?=\s*(\d+);/gm)) {
        out.set(Number(m[2]), m[1]);
    }
    if (out.size < 5) throw new Error(`errorCatalogue(${w}) parsed only ${out.size} codes — the parser is stale, not the contract`);
    return out;
}

// -----------------------------------------------------------------------------
// TVM FAULT FAMILIES
// -----------------------------------------------------------------------------
// The gate's `ARITHMETIC` set is {integer-overflow, integer-out-of-range,
// cell-overflow, division-by-zero}. On the VM those surface as:
export const TVM_ARITH: ReadonlyMap<number, string> = new Map([
    [4, 'integer overflow / division by zero'],
    [5, 'integer out of range'],
    [8, 'cell overflow'],
]);
/** Every other bare VM fault. 9 (cell underflow) is the R26-3 class. */
export const TVM_RAW: ReadonlyMap<number, string> = new Map([
    [2, 'stack underflow'],
    [3, 'stack overflow'],
    [6, 'invalid opcode'],
    [7, 'type check error'],
    [9, 'cell underflow'],
    [10, 'dictionary error'],
    [11, 'unknown error / getmethod'],
]);
/**
 * Out of gas is NOT counted as a fault by this campaign, and that is a decision
 * with a reason rather than a convenience.
 *
 * `exit -14` is the executor saying the message did not pay for the work it
 * asked for. It is a FUNDING outcome, reachable on any contract by attaching too
 * little, and AUDIT_R26_LAUNCH_READINESS.md §4 records one instance as a
 * deliberately-unfixed open item ("`Reveal` has no early `msg_value` floor …
 * dies at `exit -14` inside the byte walk rather than refunding", bounded loss,
 * not fixed because a wrong constant would reject legitimate reveals). Counting
 * it as a fault would make every deliberately-underfunded probe in this campaign
 * a violation and drown the classes that matter. It is COUNTED AND REPORTED
 * separately instead, so a change in its frequency is still visible.
 */
export const OUT_OF_GAS = new Set([-14, 13]);
export const isOutOfGas = (c: number | undefined) => c !== undefined && OUT_OF_GAS.has(c);
export const isArithFault = (c: number | undefined) => c !== undefined && TVM_ARITH.has(c);
export const isBareVmFault = (c: number | undefined) =>
    c !== undefined && (TVM_ARITH.has(c) || TVM_RAW.has(c));
export function faultName(c: number): string {
    return TVM_ARITH.get(c) ?? TVM_RAW.get(c) ?? (OUT_OF_GAS.has(c) ? 'out of gas' : `exit ${c}`);
}

// -----------------------------------------------------------------------------
// THE MESSAGE SURFACE, PARSED FROM THE CONTRACTS
// -----------------------------------------------------------------------------
export type FieldKind = 'uint' | 'int' | 'coins' | 'addr' | 'maybeaddr' | 'ref' | 'maybe-ref' | 'rest';
export interface Field { name: string; kind: FieldKind; bits: number; raw: string; }
export interface Arm {
    contract: Which;
    /** struct name, e.g. 'SetRecord' */
    name: string;
    opcode: number;
    fields: Field[];
    /** the arm is listed in the contract's incoming-message union */
    incoming: boolean;
    /** the handler body does `assert (…senderAddress == …admin) throw ERR_NOT_ADMIN` */
    adminOnly: boolean;
    /** the handler looks at the sender at all (any `senderAddress ==` / `!=`) */
    senderGated: boolean;
    body: string;
}

function parseField(line: string): Field | null {
    const s = line.replace(/\/\/.*$/, '').trim();
    const m = s.match(/^(\w+)\s*:\s*([A-Za-z_][\w?]*(?:<[\w, ]+>)?)\s*$/);
    if (!m) return null;
    const [, name, t] = m;
    if (t === 'coins') return { name, kind: 'coins', bits: 0, raw: t };
    if (t === 'bool') return { name, kind: 'uint', bits: 1, raw: t };
    if (t === 'address') return { name, kind: 'addr', bits: 267, raw: t };
    if (t === 'address?') return { name, kind: 'maybeaddr', bits: 268, raw: t };
    if (t === 'cell') return { name, kind: 'ref', bits: 0, raw: t };
    if (t === 'cell?') return { name, kind: 'maybe-ref', bits: 1, raw: t };
    if (t === 'RemainingBitsAndRefs') return { name, kind: 'rest', bits: 0, raw: t };
    if (/^Cell<\w+>$/.test(t)) return { name, kind: 'ref', bits: 0, raw: t };
    let u = t.match(/^uint(\d+)$/);
    if (u) return { name, kind: 'uint', bits: Number(u[1]), raw: t };
    u = t.match(/^int(\d+)$/);
    if (u) return { name, kind: 'int', bits: Number(u[1]), raw: t };
    // `bits512` is how `SignatureCell` declares its payload; without this the
    // typed-ref builder falls back to a 600-bit blob and the registrar's
    // SIG_CELL_BITS check underflows on a body that was supposed to be well formed.
    u = t.match(/^bits(\d+)$/);
    if (u) return { name, kind: 'uint', bits: Number(u[1]), raw: t };
    u = t.match(/^bytes(\d+)$/);
    if (u) return { name, kind: 'uint', bits: Number(u[1]) * 8, raw: t };
    return null;   // an atom this harness cannot build — reported, never skipped silently
}

/** The union name each contract dispatches on. */
const UNION: Record<Which, string> = {
    registrar: 'IncomingMessage', collection: 'AllowedMessage',
    item: 'AllowedMessage', resolver: 'AllowedMessage',
};

/** Body of the `{ … }` that starts at `open` (the index of the `{`), brace-matched. */
function braceBody(s: string, open: number): string {
    let depth = 0;
    for (let i = open; i < s.length; i++) {
        if (s[i] === '{') depth++;
        else if (s[i] === '}') { depth--; if (depth === 0) return s.slice(open + 1, i); }
    }
    throw new Error('unterminated brace — the parser is stale, not the contract');
}

const armsCache = new Map<Which, Arm[]>();
export function arms(w: Which): Arm[] {
    if (armsCache.has(w)) return armsCache.get(w)!;
    const s = src(w);
    const u = s.match(new RegExp(`type ${UNION[w]}\\s*=([\\s\\S]*?);`));
    if (!u) throw new Error(`${w}: union ${UNION[w]} not found — the parser is stale, not the contract`);
    const incoming = new Set(u[1].split('|').map(x => x.trim()).filter(Boolean));
    if (incoming.size < 5) throw new Error(`${w}: only ${incoming.size} union arms parsed — parser is broken`);

    const out: Arm[] = [];
    // Brace-matched rather than `\n}`-terminated: five structs in the collection
    // and the resolver are written on ONE line (`struct (0x…) AcceptAdmin
    // { queryId: uint64 }`) and a line-anchored regex swallowed the next 30 lines
    // of source as their field list, which silently dropped 13 collection arms
    // and 2 resolver arms out of the campaign.
    for (const m of s.matchAll(/struct\s+\((0x[0-9a-fA-F]+)\)\s+(\w+)\s*\{/g)) {
        const name = m[2];
        const inner = braceBody(s, m.index! + m[0].length - 1);
        const fields: Field[] = [];
        const unparsedNames: string[] = [];
        for (const line of inner.split('\n')) {
            const t = line.replace(/\/\/.*$/, '').trim();
            if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
            const f = parseField(t);
            if (f) fields.push(f); else unparsedNames.push(t.slice(0, 40));
        }
        // find the handler body, if this struct is an incoming arm
        let body = '';
        const open = s.indexOf(`\n        ${name} => {`);
        if (open >= 0) body = braceBody(s, s.indexOf('{', open));
        out.push({
            contract: w, name, opcode: Number(m[1]), fields,
            incoming: incoming.has(name) && unparsedNames.length === 0,
            adminOnly: /assert\s*\(?\s*in\.senderAddress\s*==\s*(?:st|storage)\.admin\s*\)?\s*throw ERR_NOT_ADMIN/.test(body),
            senderGated: /in\.senderAddress\s*[!=]=/.test(body),
            body,
        });
        if (incoming.has(name) && unparsedNames.length > 0) {
            // Loud, not silent: an atom the builder cannot express is a gap in the
            // campaign's coverage and has to be visible in the summary.
            unbuildable.add(`${w}.${name}: ${unparsedNames.join(' | ')}`);
        }
    }
    armsCache.set(w, out);
    return out;
}
export const unbuildable = new Set<string>();

/** Just the arms of `w`'s incoming union, in declaration order. */
export const incomingArms = (w: Which) => arms(w).filter(a => a.incoming);
export function armFor(w: Which, name: string): Arm {
    const a = arms(w).find(x => x.name === name);
    if (!a) throw new Error(`${w}.${name} not found — the parser is stale, not the contract`);
    return a;
}

/**
 * A named `const X: int = N;` read out of the contract, so no bound in this
 * campaign is a second copy of a contract constant (R21-I5: the mirrored
 * `REGISTER_COMPUTE_PER_BYTE` that was free to drift, and did).
 */
export function constOf(w: Which, name: string): bigint {
    const m = src(w).match(new RegExp(`^const\\s+${name}\\s*(?::\\s*int\\s*)?=\\s*(0[xX][0-9a-fA-F]+|\\d+);`, 'm'));
    if (!m) throw new Error(`${w}: const ${name} not found — the parser is stale, not the contract`);
    return BigInt(m[1]);
}

// -----------------------------------------------------------------------------
// BUILDING BODIES FROM THE PARSED STRUCT
// -----------------------------------------------------------------------------
export interface BuiltBody { cell: Cell; label: string; }

/** A "sane but adversarial" value for one field, at its declared width. */
export function fieldValue(f: Field, rng: Rng, hostile: boolean): bigint {
    const max = f.bits > 0 ? (1n << BigInt(f.bits)) - 1n : 0n;
    if (!hostile) return rng.bigBits(Math.min(f.bits, 16)) & max;
    // The corpus that finds narrowing and boundary faults: every edge of the
    // declared width, plus the small integers every semantic range starts at.
    const edges: bigint[] = [0n, 1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, max, max - 1n, max / 2n, max / 2n + 1n];
    for (const b of [7, 8, 15, 16, 31, 32, 63, 64, 119, 120, 127, 128, 255, 256]) {
        if (b <= f.bits) { edges.push((1n << BigInt(b)) - 1n, 1n << BigInt(b - 1)); }
    }
    const v = rng.pick(edges);
    return v < 0n ? 0n : v > max ? max : v;
}

/** varuint16 (`coins`) ceiling — 15 length bits' worth of bytes. */
export const MAX_COINS = (1n << 120n) - 1n;

export function buildBody(a: Arm, rng: Rng, opts: {
    hostile?: boolean;
    /** per-field override, keyed by field name */
    values?: Record<string, bigint>;
    addr?: Address;
    refCell?: Cell;
} = {}): BuiltBody {
    const b = beginCell().storeUint(a.opcode, 32);
    const parts: string[] = [];
    for (const f of a.fields) {
        switch (f.kind) {
            case 'uint': case 'int': {
                const v = opts.values?.[f.name] ?? fieldValue(f, rng, !!opts.hostile);
                b.storeUint(v, f.bits); parts.push(`${f.name}=${v}`); break;
            }
            case 'coins': {
                const v = opts.values?.[f.name]
                    ?? (opts.hostile ? rng.pick([0n, 1n, MAX_COINS, MAX_COINS - 1n, 1n << 119n,
                                                 toNano('150'), toNano('1'), (1n << 64n) - 1n])
                                     : toNano('1'));
                b.storeCoins(v); parts.push(`${f.name}=${v}`); break;
            }
            case 'addr': b.storeAddress(opts.addr ?? randomAddr(rng)); parts.push(`${f.name}=addr`); break;
            // fallthrough cases below are ordered as in FieldKind
            case 'maybeaddr':
                if (opts.hostile && rng.chance(0.3)) { b.storeUint(0, 2); parts.push(`${f.name}=none`); }
                else { b.storeAddress(opts.addr ?? randomAddr(rng)); parts.push(`${f.name}=addr`); }
                break;
            case 'ref': {
                const c = opts.refCell ?? defaultRef(f, rng, a.contract);
                b.storeRef(c); parts.push(`${f.name}=ref[${c.bits.length}b]`); break;
            }
            case 'maybe-ref': {
                const present = opts.refCell !== undefined || rng.chance(0.5);
                b.storeBit(present);
                if (present) b.storeRef(opts.refCell ?? defaultRef(f, rng, a.contract));
                parts.push(`${f.name}=${present ? 'ref' : 'null'}`); break;
            }
            case 'rest': break;
        }
    }
    return { cell: b.endCell(), label: `${a.name}{${parts.join(',')}}` };
}

/**
 * The default payload for a ref field.
 *
 * A `Cell<T>` field is a TYPED ref, and the handler deserialises T out of it
 * eagerly. Handing it an EMPTY cell — or a random blob, which is worse, because
 * a random `MsgAddress` tag can be `addr_var$11` and demand 512 more bits — is a
 * SHAPE defect, not a value. That belongs in P6, and letting it into P1 would
 * make P1's "well-formed body" claim untrue.
 *
 * So a `Cell<T>` payload is BUILT FROM T'S OWN FIELD LIST, parsed out of the
 * contract exactly as the message structs are. `SignatureCell`, `RevealParties`
 * and `RoyaltyParams` are ordinary `struct` declarations in the same files.
 *
 * A plain `cell` (rawName, content) is an opaque blob whose LENGTH is the input.
 * Capped at 256 bits deliberately: `assertCanonicalName` walks rawName at
 * ~3,215 gas/byte, so a 127-byte blob on every probe buys nothing but wall-clock
 * — MAX_NAME_BYTES is 110 and the length guard is P6's business, not P1's.
 */
export function defaultRef(f: Field, rng: Rng, w?: Which): Cell {
    const typed = f.raw.match(/^Cell<(\w+)>$/);
    if (typed && w) {
        const inner = structFields(w, typed[1]);
        if (inner) {
            const b = beginCell();
            for (const g of inner) {
                switch (g.kind) {
                    case 'uint': case 'int': b.storeUint(fieldValue(g, rng, true), g.bits); break;
                    case 'coins': b.storeCoins(rng.pick([0n, 1n, toNano('1')])); break;
                    case 'addr': b.storeAddress(randomAddr(rng)); break;
                    case 'maybeaddr': b.storeAddress(rng.chance(0.5) ? randomAddr(rng) : null); break;
                    case 'ref': case 'maybe-ref': b.storeRef(beginCell().endCell()); break;
                    case 'rest': break;
                }
            }
            return b.endCell();
        }
    }
    // untyped, or a type the parser could not resolve: an opaque blob
    const bits = typed ? 600 : rng.pick([0, 8, 32, 64, 128, 256]);
    const b = beginCell();
    for (let i = 0; i < bits; i += 8) b.storeUint(rng.int(256), Math.min(8, bits - i));
    return b.endCell();
}

/**
 * The field list of a PLAIN `struct Name { … }` (no opcode tag) — the payload
 * types that ride inside `Cell<T>` fields. Same parser, same guarantee: derived
 * from the contract, so it cannot drift.
 */
const plainCache = new Map<string, Field[] | null>();
export function structFields(w: Which, name: string): Field[] | null {
    const key = `${w}.${name}`;
    if (plainCache.has(key)) return plainCache.get(key)!;
    const s = src(w);
    const m = s.match(new RegExp(`(?:^|\\n)struct\\s+${name}\\s*\\{`));
    let out: Field[] | null = null;
    if (m) {
        const open = s.indexOf('{', m.index!);
        const inner = braceBody(s, open);
        const fs: Field[] = [];
        let bad = 0;
        for (const line of inner.split('\n')) {
            const t = line.replace(/\/\/.*$/, '').trim();
            if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
            const f = parseField(t);
            if (f) fs.push(f); else bad++;
        }
        out = bad === 0 ? fs : null;
    }
    plainCache.set(key, out);
    return out;
}

export function randomAddr(rng: Rng, wc = 0): Address {
    const buf = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) buf[i] = rng.int(256);
    return new Address(wc, buf);
}

// -----------------------------------------------------------------------------
// SHAPE MUTATION — THE R26-3 FINDER
// -----------------------------------------------------------------------------
export type MutKind =
    | 'truncate' | 'extend' | 'drop-ref' | 'add-ref' | 'empty-ref' | 'deep-ref'
    | 'flip-bit' | 'maybe-on-no-ref' | 'maybe-off-keep-ref' | 'op-only' | 'exact-len-wrong-refs';

export const MUTATIONS: readonly MutKind[] = [
    'truncate', 'extend', 'drop-ref', 'add-ref', 'empty-ref', 'deep-ref',
    'flip-bit', 'maybe-on-no-ref', 'maybe-off-keep-ref', 'op-only', 'exact-len-wrong-refs',
];

/** Split a cell into its bit string and refs so a mutation can rebuild it. */
function explode(c: Cell): { bits: number[]; refs: Cell[] } {
    const s = c.beginParse();
    const bits: number[] = [];
    while (s.remainingBits > 0) bits.push(s.loadBit() ? 1 : 0);
    return { bits, refs: [...c.refs] };
}
function implode(bits: number[], refs: Cell[]): Cell {
    const b = beginCell();
    for (const x of bits) b.storeBit(x === 1);
    for (const r of refs.slice(0, 4)) b.storeRef(r);
    return b.endCell();
}

/**
 * Apply one mutation. The three interesting ones are named for what they model:
 *
 *   maybe-on-no-ref     R26-3 EXACTLY, generalised to every `Maybe ^Cell` in the
 *                       system: a builder that sets the presence bit before it
 *                       decides on the payload. Keeps the body length identical,
 *                       which is what defeated `SetRecord`'s 353-bit assert.
 *   exact-len-wrong-refs  the same idea for a fixed-length body with a required
 *                       ref: right bits, wrong ref count.
 *   op-only             the R23-4 class: a body carrying only the 32-bit opcode.
 */
export function mutate(c: Cell, kind: MutKind, rng: Rng): Cell {
    const { bits, refs } = explode(c);
    switch (kind) {
        case 'truncate': {
            // never below the opcode, so the arm is still selected
            const keep = 32 + rng.int(Math.max(1, bits.length - 32));
            return implode(bits.slice(0, keep), refs);
        }
        case 'extend': {
            const add = rng.range(1, Math.min(64, Math.max(1, 1023 - bits.length)));
            const ext = bits.slice();
            for (let i = 0; i < add; i++) ext.push(rng.int(2));
            return implode(ext, refs);
        }
        case 'drop-ref': return implode(bits, refs.slice(0, Math.max(0, refs.length - 1)));
        case 'add-ref': return implode(bits, [...refs, beginCell().storeUint(rng.int(255), 8).endCell()].slice(0, 4));
        case 'empty-ref': return implode(bits, refs.map(() => beginCell().endCell()));
        case 'deep-ref': {
            let d = beginCell().storeUint(0xdeadbeef, 32).endCell();
            for (let i = 0; i < 6; i++) d = beginCell().storeUint(i, 8).storeRef(d).endCell();
            return implode(bits, refs.length ? [d, ...refs.slice(1)] : [d]);
        }
        case 'flip-bit': {
            if (bits.length <= 32) return implode(bits, refs);
            const i = 32 + rng.int(bits.length - 32);
            const f = bits.slice(); f[i] ^= 1;
            return implode(f, refs);
        }
        case 'maybe-on-no-ref': {
            // set the LAST bit (where a trailing `Maybe ^Cell` lives) and strip
            // every ref, keeping the body length exactly as the struct declares.
            const f = bits.slice();
            if (f.length) f[f.length - 1] = 1;
            return implode(f, []);
        }
        case 'maybe-off-keep-ref': {
            const f = bits.slice();
            if (f.length) f[f.length - 1] = 0;
            return implode(f, refs.length ? refs : [beginCell().endCell()]);
        }
        case 'op-only': return implode(bits.slice(0, 32), []);
        case 'exact-len-wrong-refs': {
            const want = rng.pick([0, 1, 2, 3, 4]);
            const r: Cell[] = [];
            for (let i = 0; i < want; i++) r.push(beginCell().storeUint(i, 8).endCell());
            return implode(bits, r);
        }
    }
}

// -----------------------------------------------------------------------------
// READING THE ANSWER
// -----------------------------------------------------------------------------
export const OP_REJECTED_REFUND = 0x7e3a11c5;

export interface Outcome {
    /** compute-phase exit of the tx delivered to `to` (last match) */
    exit?: number;
    /** the reason inside a RejectedRefund the contract emitted, if any */
    refusal: number | null;
    /** action phase succeeded (false = the send list was rejected) */
    actionOk: boolean;
    /** the effective answer: the refusal if there is one, else the exit code */
    code?: number;
}

export function outcome(res: { transactions: any[] }, to: Address): Outcome {
    let exit: number | undefined;
    let actionOk = true;
    let refusal: number | null = null;
    for (const t of res.transactions) {
        const isTo = t.inMessage?.info?.dest?.toString() === to.toString();
        if (isTo) {
            const d: any = t.description;
            if (d?.computePhase?.type === 'vm') exit = d.computePhase.exitCode;
            else if (d?.computePhase?.exitCode !== undefined) exit = d.computePhase.exitCode;
            if (d?.actionPhase && d.actionPhase.success === false) actionOk = false;
        }
        // a RejectedRefund emitted BY `to` carries the reason
        if (t.address?.toString(16).padStart(64, '0') === to.hash.toString('hex')) {
            for (const m of (t.outMessages?.values?.() ?? [])) {
                const sl = (m as any).body?.beginParse?.();
                if (!sl || sl.remainingBits < 96) continue;
                if (sl.loadUint(32) !== OP_REJECTED_REFUND) continue;
                sl.skip(64);                       // queryId — echoed, may be 2^64-1
                refusal = sl.loadUint(32);
            }
        }
    }
    return { exit, refusal, actionOk, code: refusal ?? exit };
}

/** Total nanoton that arrived at `who` across the whole result. */
export function received(res: { transactions: any[] }, who: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            if ((m as any).info?.dest?.toString() === who.toString()) sum += (m as any).info?.value?.coins ?? 0n;
        }
    }
    return sum;
}

// -----------------------------------------------------------------------------
// GETTERS
// -----------------------------------------------------------------------------
export interface GetResult { ok: true; exit: number; stack: any; unrepresentable?: false }
export interface GetFail { ok: false; exit: number; msg: string;
    /** the ARGUMENT could not be put on a TVM stack at all (|v| > int257) — a
     *  client-library refusal, not a contract behaviour, and counted separately
     *  so it cannot be mistaken for one. */
    unrepresentable: boolean }
/** Never throws: a getter fault is DATA here, because it is the thing under test. */
export async function tryGet(bc: Blockchain, addr: Address, method: string,
                             args: (bigint | Cell)[] = []): Promise<GetResult | GetFail> {
    try {
        const r = await bc.runGetMethod(addr, method, args.map(v =>
            typeof v === 'bigint' ? { type: 'int', value: v } as any
                                  : { type: 'slice', cell: v } as any));
        return { ok: true, exit: (r as any).exitCode ?? 0, stack: r.stackReader };
    } catch (e: any) {
        const msg = String(e?.message ?? e).slice(0, 160);
        return { ok: false, exit: e?.exitCode ?? -1, msg,
                 unrepresentable: /out of range for 257 bits/.test(msg) };
    }
}
export async function getInt(bc: Blockchain, addr: Address, method: string, args: bigint[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(addr, method, args.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader.readBigNumber();
}
export const balanceOf = async (bc: Blockchain, a: Address) => (await bc.getContract(a)).balance;

// -----------------------------------------------------------------------------
// PROPERTY BOOKKEEPING — every property is an ASSERTION; the counters are for the
// one compact summary line the house style asks for.
// -----------------------------------------------------------------------------
export class Prop {
    driven = 0;
    readonly violations: string[] = [];
    readonly seen = new Map<string, number>();
    private t0 = Date.now();
    constructor(readonly id: string, readonly what: string) {}

    /** one input driven; `code` is what came back, for the observed-code census */
    tick(code?: number | string) {
        this.driven++;
        if (code !== undefined) {
            const k = String(code);
            this.seen.set(k, (this.seen.get(k) ?? 0) + 1);
        }
    }
    fail(msg: string) { if (this.violations.length < 60) this.violations.push(msg); }

    /** the compact per-property summary line */
    report(extra = '') {
        const codes = [...this.seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
            .map(([k, v]) => `${k}x${v}`).join(' ');
        const secs = ((Date.now() - this.t0) / 1000).toFixed(1);
        console.log(`${this.id.padEnd(6)} driven=${String(this.driven).padStart(7)} `
            + `violations=${this.violations.length} ${secs}s  ${this.what}`);
        if (codes) console.log(`       codes: ${codes}`);
        if (extra) console.log(`       ${extra}`);
        for (const v of this.violations.slice(0, 20)) console.log(`   !!! ${v}`);
    }
}

/** Printed once per spec so a failure is always replayable. */
export function banner(spec: string) {
    console.log(`\n=== ${spec} · R26_SEED=${SEED} R26_FUZZ_SCALE=${SCALE} `
        + `· build ${codeHash('registrar')}/${codeHash('item')}/`
        + `${codeHash('collection')}/${codeHash('resolver')} ===`);
    console.log('    NOT symbolic execution — this samples, TSA proves. See _fuzz.ts header.');
}

export function codeHash(w: Which): string {
    return Cell.fromBase64(readFileSync(`${REPO}build/${SRC_FILE[w]}.boc.b64`, 'utf-8').trim())
        .hash().toString('hex').slice(0, 8).toUpperCase();
}

// -----------------------------------------------------------------------------
// THE STACK, AT A CHOSEN FEE SCHEDULE
// -----------------------------------------------------------------------------
// Local copy of tests/_fixture.ts's shape (the fixture cannot take a fee
// schedule), so the campaign can drive BOTH rows of tests/_chainfees.ts —
// MAINNET_LIVE and the pessimistic MAINNET_LEGACY_6X — without touching it.
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setAttestationClock, regNameHash, uriSuffixCell, signAttestationV2, ATT_PURPOSE,
    setNftCollectionBody, commitBody, commitmentHash, revealBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell,
         announceMinterBody } from '../../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { keyPairFromSeed, KeyPair } from '@ton/crypto';

export { regNameHash, uriSuffixCell, signAttestationV2, ATT_PURPOSE };
export const GRAM = (n: number | string) => toNano(n);
export const YEAR = 31536000;
export const GRACE = 7776000;
export const NOW0 = 1_800_000_000;

export const codeOf = (n: string) => Cell.fromBase64(readFileSync(`${REPO}build/${n}.boc.b64`, 'utf-8'));

export interface FStack {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: KeyPair;
    registrar: Address;
    collection: Address;
    resolver: Address;
    sched: FeeSchedule;
    itemAddr: (h: bigint) => Address;
}

export async function fuzzStack(opts: {
    sched?: FeeSchedule; fund?: string; wire?: boolean; now?: number;
} = {}): Promise<FStack> {
    const bc = await Blockchain.create();
    const sched = opts.sched ?? MAINNET_LIVE;
    applyFeeSchedule(bc, sched);
    bc.now = opts.now ?? NOW0;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('100000000') });
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    const regStorage = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: codeOf('emoji_registrar_v4'), data: regStorage });

    const colStorage = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode: codeOf('emoji_nft_item'),
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: codeOf('emoji_nft_collection'), data: colStorage });
    const resStorage = resolverStorageCell({ admin: admin.address, registrar });
    const resolver = contractAddress(0, { code: codeOf('emoji_resolver_v2'), data: resStorage });

    await bc.sendMessage(internal({
        from: admin.address, to: registrar, value: GRAM(opts.fund ?? '200'),
        body: beginCell().endCell(),
        stateInit: { code: codeOf('emoji_registrar_v4'), data: regStorage } }));
    await bc.sendMessage(internal({
        from: admin.address, to: collection, value: GRAM('20'), body: beginCell().endCell(),
        stateInit: { code: codeOf('emoji_nft_collection'), data: colStorage } }));
    await bc.sendMessage(internal({
        from: admin.address, to: resolver, value: GRAM('5'), body: beginCell().endCell(),
        stateInit: { code: codeOf('emoji_resolver_v2'), data: resStorage } }));

    if (opts.wire !== false) {
        await admin.send({ to: registrar, value: GRAM('0.3'), body: setNftCollectionBody(collection) });
        await admin.send({ to: collection, value: GRAM('0.3'), body: announceMinterBody() });
    }
    return { bc, admin, signer, registrar, collection, resolver, sched,
             itemAddr: (h: bigint) => itemAddress(codeOf('emoji_nft_item'), h, collection) };
}

// -----------------------------------------------------------------------------
// NAMES — from the FROZEN table, so nothing here can invent an invalid one
// -----------------------------------------------------------------------------
const TABLE = JSON.parse(readFileSync(`${REPO}wrappers/emoji-table.json`, 'utf-8'));
export const SAFE_CPS: number[] = TABLE.codepoints
    .map((s: string) => parseInt(s.slice(2), 16))
    .filter((c: number) => c >= 0x1f300 && c <= 0x1faff
        && !(c >= 0x1f3fb && c <= 0x1f3ff) && !(c >= 0x1f1e6 && c <= 0x1f1ff));

export function genName(i: number, units = 2): string {
    let s = '', n = i;
    for (let u = 0; u < units; u++) {
        s += String.fromCodePoint(SAFE_CPS[(n + u * 137) % SAFE_CPS.length]);
        n = Math.floor(n / SAFE_CPS.length) + 1;
    }
    return s;
}
export const genSingle = (i: number) => String.fromCodePoint(SAFE_CPS[i % SAFE_CPS.length]);

/** Commit + reveal one name to `who`. Returns the item address, or null if refused. */
export async function register(s: FStack, who: SandboxContract<TreasuryContract>,
                               name: string, units: number, years = 1): Promise<Address | null> {
    const h = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name, 'utf8').toString('hex')) + 7n;
    const c = await who.send({ to: s.registrar, value: GRAM('0.2'),
        body: commitBody(commitmentHash(h, salt, who.address)) });
    if (outcome(c, s.registrar).code !== 0) return null;
    s.bc.now = (s.bc.now as number) + 120;
    const price = await getInt(s.bc, s.registrar, 'priceRegister', [BigInt(units), BigInt(years)]);
    const ops = await getInt(s.bc, s.registrar, 'registerOpsBudget',
                             [BigInt(Buffer.byteLength(name, 'utf8'))]);
    const until = (s.bc.now as number) + 1800;
    const content = uriSuffixCell(name);
    const r = await who.send({ to: s.registrar, value: price + ops + GRAM('0.2'), body: revealBody({
        nameHash: h, salt, emojiCount: units, numYears: years, sigValidUntil: until,
        newOwner: who.address, referrer: null, name, content,
        signature: signAttestationV2(h, units, content, s.signer.secretKey, until,
                                     s.registrar, who.address, 0n, ATT_PURPOSE.reveal) }) });
    return outcome(r, s.registrar).code === 0 ? s.itemAddr(h) : null;
}

export const fmt = (n: bigint) => (Number(n) / 1e9).toFixed(9);

/** Raw send with a chosen `from`, so an arm can be driven by the identity it gates on. */
export function drive(s: FStack, from: Address, to: Address, body: Cell,
                      value = GRAM('0.5'), bounce = true) {
    return s.bc.sendMessage(internal({ from, to, value, body, bounce }));
}

/**
 * WHO A GIVEN CONTRACT GATES ON — the identities worth driving each surface from.
 *
 * A shape fuzz that only ever sends from a stranger measures the sender check and
 * nothing behind it: 26 of the registrar's 40 arms answer 401 before they read a
 * single payload bit. Each contract is therefore driven from every identity that
 * can get past its own front door, and the results are bucketed by which.
 */
export type SenderClass = 'stranger' | 'wallet-owner' | 'admin' | 'peer';
export function senderClasses(s: FStack, w: Which, ctx: {
    stranger: Address; owner?: Address;
}): { cls: SenderClass; from: Address }[] {
    const out: { cls: SenderClass; from: Address }[] = [
        { cls: 'stranger', from: ctx.stranger },
        { cls: 'admin', from: s.admin.address },
    ];
    if (w === 'registrar') out.push({ cls: 'peer', from: s.collection });
    if (w === 'collection') out.push({ cls: 'peer', from: s.registrar });
    if (w === 'resolver') out.push({ cls: 'peer', from: s.registrar });
    if (w === 'item') out.push({ cls: 'peer', from: s.collection });
    if (ctx.owner) out.push({ cls: 'wallet-owner', from: ctx.owner });
    return out;
}

/**
 * How much to attach, given WHO is sending.
 *
 * A `peer` send is capped at dust ON PURPOSE, and the reason is measured rather
 * than assumed. R17-36 (and R25-6b's costing table) records that two contracts
 * in this system with no ingress arm for `0x7e3a11c5` trade `RejectedRefund`s
 * until the fees consume the attached value:
 *
 *     0.05 GRAM ->  99 txs      0.2 GRAM -> 389 txs
 *     0.10 GRAM -> 195 txs      0.5 GRAM -> 969 txs
 *
 * so a fuzz that attaches 0.5 GRAM to a collection -> item `AskStaticData`
 * spends eight seconds emulating a documented, accepted, terminating exchange.
 * Measured here at 16.5s for four such sends. Capping the peer value keeps the
 * arm covered and the exchange short; it changes nothing about which code path
 * the first hop takes, which is what the fuzz is for.
 */
export function fuzzValue(rng: Rng, cls: SenderClass): bigint {
    if (cls === 'peer') return rng.pick([GRAM('0.01'), GRAM('0.02'), GRAM('0.05')]);
    return rng.pick([0n, 1n, GRAM('0.01'), GRAM('0.05'), GRAM('0.5'),
                     GRAM('2'), GRAM('160'), GRAM('1200')]);
}
