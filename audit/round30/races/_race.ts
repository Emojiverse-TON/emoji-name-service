// R30 · MESSAGE ORDERING, CONCURRENCY, RACES AND SCALE — shared rig.
//
// WHY THIS FILE EXISTS
// --------------------
// Every prior round drove the stack with `blockchain.sendMessage(...)`, which
// runs the ENTIRE resulting message tree to quiescence before returning. That
// models a chain where one user's flow completes atomically before the next
// message is even considered. Mainnet is not that chain: TON orders messages
// only pairwise (same src -> same dst, same shard path), and everything else
// — a second user's message, a reply on a different edge, a bounce — can land
// anywhere in between.
//
// @ton/sandbox's MessageQueueManager is a plain FIFO array behind a lock, and
// `runQueueIter` advances it exactly one transaction at a time. So an
// interleaving is expressible as: push several roots, then step, and between
// steps permute / duplicate / delete entries in the pending queue. `Stepper`
// below is that, plus the bookkeeping to say what actually happened.
//
// WHAT THE SANDBOX CANNOT EXPRESS (stated here so specs can cite it):
//   * TRUE PARALLELISM. Two transactions never execute simultaneously; the
//     model is a serialisation of them, which is also what a real shard does.
//     So "concurrent" always reduces to "some order", and enumerating orders is
//     complete for that. No gap.
//   * SPLIT-SECOND CLOCK SKEW BETWEEN ACCOUNTS. `blockchain.now` is global; two
//     accounts cannot see different `now()` in the same step. Modelled instead
//     by moving `bc.now` between steps, which is the observable consequence.
//   * REORDERING TWO MESSAGES ON THE **SAME** src->dst EDGE. Mainnet guarantees
//     their relative order, so a spec that reorders them would be testing a
//     case the chain forbids. `permuteLegal()` is the ordering model that
//     RESPECTS the guarantee (bucket by src->dst, keep each bucket's order,
//     interleave buckets freely) and is what fuzzing should use; `reorder()` /
//     `lastFirst()` are unrestricted and can produce chain-impossible orders —
//     two specs use them deliberately and say so (B3b, G7).
//   * SNAPSHOT/RESTORE DOES NOT RESTORE THE PENDING QUEUE. `bc.loadFrom(snap)`
//     rewinds account state only; `Stepper.queue` survives it. A spec that
//     snapshots mid-flow must re-push its roots.
//   * MESSAGE LOSS. TON does not lose messages; `drop()` exists to model the
//     observable end state of a bounce that was itself unable to be delivered
//     (i.e. a NoBounce leg that failed), not a chain that ate a message.
import { Blockchain, BlockchainTransaction, SandboxContract, TreasuryContract, internal }
    from '@ton/sandbox';
import { Address, beginCell, Cell, Message, toNano } from '@ton/core';
import {
    deployStack, wireCollection, registerOps, attest, sigUntil, regNameHash,
    uriSuffixCell, GRAM, YEAR, GRACE, Stack, exitOf, rejectionReason, totalReceived,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, renewV2Body, pushTermBody, adoptItemBody,
    setNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    transferBody, readNftData, itemSetRecordBody, resyncOwnerBody, setResolverBody,
} from '../../../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell } from '../../../wrappers/EmojiResolverV2';
import { policyHash } from '../../../wrappers/normalization';

export { GRAM, YEAR, GRACE, regNameHash, transferBody, readNftData, itemSetRecordBody,
         resyncOwnerBody, renewV2Body, pushTermBody, adoptItemBody, exitOf,
         rejectionReason, totalReceived, CATEGORY_WALLET, walletRecordCell,
         commitBody, commitmentHash, revealBody, uriSuffixCell, attest, sigUntil,
         registerOps };

export const log = (s: string) => console.log('  ' + s);

export const OP = {
    transfer:          0x5fcc3d14,
    ownershipAssigned: 0x05138d91,
    excesses:          0xd53276db,
    getStaticData:     0x2fcb26a2,
    reportStaticData:  0x8b771735,
    rejectedRefund:    0x7e3a11c5,
    initOrReassign:    0x2b71c34f,
    updateExpiry:      0x3c81aa02,
    syncOwner:         0x4d92bb13,
    ownerSynced:       0x5ea3cc24,
    resyncOwner:       0x7e5a9c01,
    setRecord:         0x7e5a9c02,
    changeDnsRecord:   0x4eb1f0f9,
    mint:              0x1f04537a,
    commit:            0x00000010,
    reveal:            0x00000011,
    renew:             0x00000002,
    pushTerm:          0x00000028,
    adoptItem:         0x00000029,
};

// ---------------------------------------------------------------------------
// Stepper — one transaction at a time, with the pending queue exposed.
// ---------------------------------------------------------------------------
export interface Pending {
    type: 'message' | 'ticktock';
    info?: any;
    body?: Cell;
    [k: string]: any;
}

export class Stepper {
    constructor(readonly bc: Blockchain) {}

    private get mq(): any { return (this.bc as any).defaultQueueManager; }

    /** The live FIFO. Mutating this array IS the reordering primitive. */
    get queue(): Pending[] { return this.mq.messageQueue as Pending[]; }

    /** Enqueue a root message without running anything. */
    async push(msg: Message | Cell): Promise<void> { await this.mq.pushMessage(msg); }

    /** Enqueue an internal from a treasury-like address (no wallet tx, no fee). */
    async pushInternal(o: { from: Address; to: Address; value: bigint; body: Cell;
                            bounce?: boolean }): Promise<void> {
        await this.push(internal({
            from: o.from, to: o.to, value: o.value, body: o.body,
            bounce: o.bounce ?? true,
        }));
    }

    /** Run exactly one transaction. Returns undefined when the queue is empty. */
    async step(): Promise<BlockchainTransaction | undefined> {
        const it = this.mq.runQueueIter(true);
        const r = await it.next();
        return r.done ? undefined : (r.value as BlockchainTransaction);
    }

    /** Run until quiescent. */
    async drain(cap = 400): Promise<BlockchainTransaction[]> {
        const out: BlockchainTransaction[] = [];
        for (;;) {
            const t = await this.step();
            if (!t) break;
            out.push(t);
            if (out.length > cap) throw new Error('runaway message loop');
        }
        return out;
    }

    /** Run n transactions (or until quiescent). */
    async steps(n: number): Promise<BlockchainTransaction[]> {
        const out: BlockchainTransaction[] = [];
        for (let i = 0; i < n; i++) {
            const t = await this.step();
            if (!t) break;
            out.push(t);
        }
        return out;
    }

    // -- queue surgery ------------------------------------------------------
    /** Move the entry at `from` to index `to`. */
    reorder(from: number, to: number): void {
        const q = this.queue;
        const [m] = q.splice(from, 1);
        q.splice(to, 0, m);
    }
    /** Move the LAST pending entry to the FRONT (the classic "reply overtakes"). */
    lastFirst(): void { this.reorder(this.queue.length - 1, 0); }
    /** Duplicate the pending entry at `i` (models a replayed reply). */
    duplicate(i: number): void {
        const q = this.queue;
        q.splice(i, 0, structuredCloneMsg(q[i]));
    }
    /** Delete the pending entry at `i` (models a leg that never lands). */
    drop(i: number): Pending { return this.queue.splice(i, 1)[0]; }
    /** Index of the first pending message with this op, or -1. */
    findOp(op: number, dest?: Address): number {
        return this.queue.findIndex(m => {
            if (m.type !== 'message') return false;
            if (dest && !(m.info?.dest as Address | undefined)?.equals?.(dest)) return false;
            const b = m.body as Cell;
            const s = b.beginParse();
            return s.remainingBits >= 32 && s.preloadUint(32) === op;
        });
    }
    /**
     * TON'S ACTUAL ORDERING MODEL, AS A PERMUTATION.
     *
     * The chain guarantees only that messages sharing a (src, dst) pair are
     * delivered in creation order. Everything else may be interleaved freely.
     * So a LEGAL permutation is: bucket the queue by `src->dst`, keep each
     * bucket's internal order, and re-interleave the buckets arbitrarily.
     *
     * `permuteLegal` does exactly that with the supplied PRNG, which makes it
     * the right primitive for fuzzing a multi-hop flow: every ordering it can
     * produce is one mainnet could produce, and it can produce all of them.
     * `reorder`/`lastFirst` are the unrestricted versions and can produce
     * chain-IMPOSSIBLE orders — specs that use them must say so.
     */
    permuteLegal(rand: () => number): void {
        const q = this.queue;
        if (q.length < 2) return;
        const buckets = new Map<string, Pending[]>();
        const order: string[] = [];
        for (const m of q) {
            const i: any = m.info;
            const k = m.type !== 'message' ? 'tt'
                    : `${i?.src?.toString() ?? '?'}>${i?.dest?.toString() ?? '?'}`;
            if (!buckets.has(k)) { buckets.set(k, []); order.push(k); }
            buckets.get(k)!.push(m);
        }
        const out: Pending[] = [];
        while (out.length < q.length) {
            const live = order.filter(k => buckets.get(k)!.length > 0);
            const k = live[Math.floor(rand() * live.length) % live.length];
            out.push(buckets.get(k)!.shift()!);
        }
        q.length = 0;
        q.push(...out);
    }

    /** Delivery order of every message with `op`, as they were consumed. */
    /** Human-readable snapshot of what is pending. */
    describe(): string[] {
        return this.queue.map(m => {
            if (m.type !== 'message') return 'ticktock';
            const b = m.body as Cell;
            const s = b.beginParse();
            const op = s.remainingBits >= 32 ? s.preloadUint(32) : -1;
            const i: any = m.info;
            return `op=0x${op.toString(16).padStart(8, '0')} ` +
                   `${short(i.src)}->${short(i.dest)} ` +
                   `v=${i.value?.coins ?? 0n}${i.bounced ? ' BOUNCED' : ''}` +
                   `${i.bounce ? '' : ' nb'}`;
        });
    }
}

function structuredCloneMsg(m: Pending): Pending {
    // The queue entries are plain objects over immutable @ton/core values, so a
    // shallow copy with a fresh `info` is a faithful duplicate.
    return { ...m, info: { ...m.info } };
}

export const short = (a?: Address | null) =>
    a ? a.toString().slice(-6) : 'none';

// ---------------------------------------------------------------------------
// rig
// ---------------------------------------------------------------------------
export interface Rig extends Stack {
    alice: SandboxContract<TreasuryContract>;
    bob: SandboxContract<TreasuryContract>;
    carol: SandboxContract<TreasuryContract>;
    mallory: SandboxContract<TreasuryContract>;
    sale: SandboxContract<TreasuryContract>;
    policy: bigint;
    st: Stepper;
}

export async function rig(o: { withResolver?: boolean; fund?: string } = {}): Promise<Rig> {
    const s = await deployStack({ withResolver: o.withResolver ?? false, fund: o.fund ?? '200' });
    await wireCollection(s);
    await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
        body: setNormalizationPolicyBody(policyHash()) });
    const policy = (await s.bc.runGetMethod(s.registrar, 'normalizationPolicy', []))
        .stackReader.readBigNumber();
    return {
        ...s, policy,
        alice:   await s.bc.treasury('alice'),
        bob:     await s.bc.treasury('bob'),
        carol:   await s.bc.treasury('carol'),
        mallory: await s.bc.treasury('mallory'),
        sale:    await s.bc.treasury('gg-sale'),
        st: new Stepper(s.bc),
    };
}

export async function getStack(bc: Blockchain, at: Address, m: string, a: bigint[] = []) {
    return (await bc.runGetMethod(at, m, a.map(v => ({ type: 'int', value: v } as any)))).stackReader;
}
export const getInt = async (bc: Blockchain, at: Address, m: string, a: bigint[] = []) =>
    (await getStack(bc, at, m, a)).readBigNumber();
export const getAddrOpt = async (bc: Blockchain, at: Address, m: string, a: bigint[] = []) =>
    (await getStack(bc, at, m, a)).readAddressOpt();

/** Body for a Reveal, fully attested, for `name` at `units` emoji. */
export function revealFor(r: Rig, o: {
    name: string; units: number; years?: number; salt: bigint;
    owner: Address; payer: Address; queryId?: bigint;
}): { body: Cell; content: Cell; nameHash: bigint } {
    const nameHash = regNameHash(o.name);
    const content = uriSuffixCell(o.name);
    const su = sigUntil(r.bc);
    return {
        nameHash, content,
        body: revealBody({
            queryId: o.queryId ?? 0n,
            nameHash, salt: o.salt, emojiCount: o.units, numYears: o.years ?? 1,
            newOwner: o.owner, name: o.name, content, sigValidUntil: su,
            signature: attest(nameHash, o.units, content, r.signer.secretKey, su,
                              r.registrar, o.payer, r.policy),
        }),
    };
}

/** Ordinary, fully-drained commit->reveal registration. */
export async function register(r: Rig, o: {
    name: string; units: number; years?: number;
    buyer?: SandboxContract<TreasuryContract>; salt?: bigint;
}) {
    const buyer = o.buyer ?? r.alice;
    const salt = o.salt ?? 0xd0f1n;
    const nameHash = regNameHash(o.name);
    const price = await getInt(r.bc, r.registrar, 'priceRegister',
                               [BigInt(o.units), BigInt(o.years ?? 1)]);
    const ops = await registerOps(r.bc, r.registrar, o.name);
    await buyer.send({ to: r.registrar, value: GRAM('0.15'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    r.bc.now! += 120;
    const rv = revealFor(r, { name: o.name, units: o.units, years: o.years,
                              salt, owner: buyer.address, payer: buyer.address });
    const res = await buyer.send({ to: r.registrar, value: price + ops, body: rv.body });
    return { nameHash, item: r.itemAddr(nameHash), price, ops, res, content: rv.content };
}

/** Commit only — leaves the reveal to the caller so it can be interleaved. */
export async function commitOnly(r: Rig, o: {
    name: string; buyer: SandboxContract<TreasuryContract>; salt: bigint;
}) {
    const nameHash = regNameHash(o.name);
    await o.buyer.send({ to: r.registrar, value: GRAM('0.15'),
        body: commitBody(commitmentHash(nameHash, o.salt, o.buyer.address)) });
    return nameHash;
}

/** Both sides' view of who owns a name, and the terms. */
export async function ownership(r: Rig, nameHash: bigint, item?: Address) {
    const at = item ?? r.itemAddr(nameHash);
    let itemOwner: Address | null = null, itemExpiry = -1, itemNonce = -1, itemInit = false;
    try {
        const nft = readNftData(await getStack(r.bc, at, 'get_nft_data'));
        itemOwner = nft.owner; itemInit = nft.init;
        const nd = await getStack(r.bc, at, 'get_name_data');
        nd.readNumber();                     // index-ish / expiresAt per wrapper
    } catch { /* uninit */ }
    try {
        const nr = await getStack(r.bc, at, 'get_name_record');
        itemExpiry = nr.readNumber();
    } catch { /* uninit */ }
    try {
        const t = await getStack(r.bc, at, 'get_tier');
        t.readNumber();                       // emojiCount
        itemNonce = t.readNumber();           // syncNonce
    } catch { /* uninit */ }
    const regOwner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nameHash]);
    const regExpiry = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
    const regNonce = Number(await getInt(r.bc, r.registrar, 'syncNonceOf', [nameHash]));
    return {
        itemOwner, itemInit, itemExpiry, itemNonce,
        regOwner, regExpiry, regNonce,
        agree: (itemOwner?.toString() ?? 'none') === (regOwner?.toString() ?? 'none'),
    };
}

/** every internal out-message across a tx list */
export function outs(txs: BlockchainTransaction[]) {
    const o: { op: number; src: string; dest: string; value: bigint; body: Cell }[] = [];
    for (const t of txs)
        for (const m of t.outMessages.values()) {
            if ((m.info as any)?.type !== 'internal') continue;
            const s = (m.body as Cell).beginParse();
            o.push({
                op: s.remainingBits >= 32 ? s.preloadUint(32) : -1,
                src: (m.info as any).src?.toString() ?? '?',
                dest: (m.info as any).dest?.toString() ?? '?',
                value: (m.info as any).value?.coins ?? 0n,
                body: m.body as Cell,
            });
        }
    return o;
}

export function verdictOf(tx?: BlockchainTransaction) {
    if (!tx) return { exit: undefined as number | undefined, action: undefined as number | undefined,
                      aborted: undefined as boolean | undefined, bounced: false };
    const d: any = tx.description;
    return {
        exit: d?.computePhase?.exitCode as number | undefined,
        action: d?.actionPhase?.resultCode as number | undefined,
        aborted: !!d?.aborted,
        bounced: !!(tx.inMessage?.info as any)?.bounced,
    };
}

export function txsTo(txs: BlockchainTransaction[], to: Address) {
    return txs.filter(t => (t.inMessage?.info as any)?.dest?.equals?.(to));
}
export function lastTo(txs: BlockchainTransaction[], to: Address) {
    const a = txsTo(txs, to); return a[a.length - 1];
}
export const balOf = async (bc: Blockchain, a: Address) =>
    (await bc.getContract(a)).balance;

export const g = (v: bigint) => (Number(v) / 1e9).toFixed(6);
