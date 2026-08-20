/**
 * R30/matrix — the probe. One raw message in, one normalised outcome out.
 *
 * Everything the assignment asks to be asserted on is captured here in one
 * record — exit code, action-phase code, whether the value came back, what was
 * emitted, and whether storage moved — so a matrix row is a data comparison
 * rather than a hand-written expectation.
 *
 * `from` is a raw `Address`, not a treasury, because half the sender classes in
 * this round (the contract itself, a one-bit-different impostor, a masterchain
 * twin) have no wallet behind them and cannot be `bc.treasury(...)`.
 */
import { Address, Cell, beginCell } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';

export const OP_REJECTED_REFUND = 0x7e3a11c5;

export interface OutMsg {
    dest: string | null;
    op: number | null;
    value: bigint;
    bounce: boolean;
    bits: number;
    refs: number;
}

export interface Outcome {
    /** compute-phase exit of the transaction the probe landed in (undefined = no tx) */
    exit: number | undefined;
    /** true when the compute phase was skipped entirely */
    computeSkipped: boolean;
    /** action-phase result code (0 = ok) */
    action: number | undefined;
    aborted: boolean;
    /** RejectedRefund reason sent back to `from`, or null */
    refundReason: number | null;
    /** total coins the target sent back to `from` */
    valueBack: bigint;
    /** every message the target emitted */
    out: OutMsg[];
    /** did contract.getData() change? */
    stateChanged: boolean;
    /** target balance before/after */
    balBefore: bigint;
    balAfter: bigint;
    /** convenience: exit if non-zero, else the refund reason, else 0 */
    code: number;
}

function opOf(c: Cell | undefined): number | null {
    if (!c) return null;
    const s = c.beginParse();
    return s.remainingBits >= 32 ? s.preloadUint(32) : null;
}

export async function stateOf(bc: Blockchain, a: Address): Promise<{ data: string; bal: bigint }> {
    const c = await bc.getContract(a);
    return {
        data: c.accountState?.type === 'active'
            ? (c.accountState.state.data?.hash().toString('hex') ?? 'nodata') : 'inactive',
        bal: c.balance,
    };
}

export interface ProbeOpts {
    from: Address;
    to: Address;
    value: bigint;
    body: Cell;
    bounce?: boolean;
    bounced?: boolean;
}

export async function probe(bc: Blockchain, o: ProbeOpts): Promise<Outcome> {
    const before = await stateOf(bc, o.to);
    const res = await bc.sendMessage(internal({
        from: o.from, to: o.to, value: o.value, body: o.body,
        bounce: o.bounce ?? true, bounced: o.bounced ?? false,
    }));
    const after = await stateOf(bc, o.to);

    let exit: number | undefined;
    let action: number | undefined;
    let aborted = false;
    let computeSkipped = false;
    const out: OutMsg[] = [];
    let valueBack = 0n;
    let refundReason: number | null = null;

    for (const t of res.transactions) {
        const isTarget = t.address.toString(16).padStart(64, '0') === o.to.hash.toString('hex');
        if (!isTarget) continue;
        const d: any = t.description;
        if (d?.computePhase?.type === 'vm') exit = d.computePhase.exitCode;
        else if (d?.computePhase?.type === 'skipped') { computeSkipped = true; exit = undefined; }
        action = d?.actionPhase?.resultCode;
        aborted = !!d?.aborted;
        for (const m of t.outMessages.values()) {
            const info: any = m.info;
            const dest = info?.dest?.toString?.() ?? null;
            const op = opOf(m.body as Cell);
            out.push({
                dest, op,
                value: info?.value?.coins ?? 0n,
                bounce: !!info?.bounce,
                bits: (m.body as Cell).bits.length,
                refs: (m.body as Cell).refs.length,
            });
            if (dest === o.from.toString()) {
                valueBack += info?.value?.coins ?? 0n;
                if (op === OP_REJECTED_REFUND) {
                    const s = (m.body as Cell).beginParse();
                    s.loadUint(32); s.loadUint(64);
                    refundReason = s.remainingBits >= 32 ? s.loadUint(32) : -1;
                }
            }
        }
    }
    return {
        exit, computeSkipped, action, aborted, refundReason, valueBack, out,
        stateChanged: before.data !== after.data,
        balBefore: before.bal, balAfter: after.bal,
        code: (exit ?? 0) !== 0 ? exit! : (refundReason ?? 0),
    };
}

// --- sender-class construction ---------------------------------------------

/** Same account id, workchain -1. The "different workchain, same hash" impostor. */
export function masterchainTwin(a: Address): Address {
    return new Address(-1, a.hash);
}

/** One bit flipped in the account id. The "one bit different" impostor. */
export function oneBitOff(a: Address, bit = 0): Address {
    const h = Buffer.from(a.hash);
    h[31] ^= (1 << (bit & 7));
    return new Address(a.workChain, h);
}

export const EMPTY_BODY = beginCell().endCell();
export const OP_ONLY = (op: number) => beginCell().storeUint(op, 32).endCell();
/** an `op == 0` text comment, the shape a wallet's "send with message" produces */
export const COMMENT = (t = 'hi') =>
    beginCell().storeUint(0, 32).storeStringTail(t).endCell();
/** a 32-bit body carrying an op no contract in the system claims */
export const UNKNOWN_OP = beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell();
