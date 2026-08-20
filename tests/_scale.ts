// Shared helpers for the R11 scale / read-surface audit.
//
// Everything here MEASURES. No constant is trusted: cell counts, bit counts and
// ref counts are walked off the real serialized tree, and gas is read off the
// sandbox executor rather than estimated.
import { Address, beginCell, Cell, Dictionary, DictionaryValue } from '@ton/core';
import { Blockchain, createShardAccount } from '@ton/sandbox';

/** TON account-state hard limits (config param 43 / block limits). */
export const MAX_ACCOUNT_CELLS = 65536;
export const MAX_CELL_BITS = 1023;
export const MAX_CELL_REFS = 4;

export interface TreeStats {
    /** distinct cells (deduplicated by hash, which is what the chain counts) */
    cells: number;
    /** total data bits across distinct cells */
    bits: number;
    maxDepth: number;
    /** widest single cell found */
    maxBits: number;
    maxRefs: number;
}

/** Walk a cell tree counting DISTINCT cells (TON dedupes by hash in a bag-of-cells). */
export function treeStats(root: Cell): TreeStats {
    const seen = new Set<string>();
    let cells = 0, bits = 0, maxBits = 0, maxRefs = 0, maxDepth = 0;
    const stack: [Cell, number][] = [[root, 0]];
    while (stack.length) {
        const [c, d] = stack.pop()!;
        const h = c.hash().toString('hex');
        if (seen.has(h)) continue;
        seen.add(h);
        cells += 1;
        bits += c.bits.length;
        if (c.bits.length > maxBits) maxBits = c.bits.length;
        if (c.refs.length > maxRefs) maxRefs = c.refs.length;
        if (d > maxDepth) maxDepth = d;
        for (const r of c.refs) stack.push([r, d + 1]);
    }
    return { cells, bits, maxDepth, maxBits, maxRefs };
}

/** Bits/refs of the ROOT cell alone — the "does this struct still fit" question. */
export function rootShape(c: Cell) {
    return { bits: c.bits.length, refs: c.refs.length };
}

// ---- registrar storage, built programmatically at arbitrary scale ----

export interface NameRec {
    owner: Address;
    expiresAt: number;
    emojiCount: number;
    isPermanent: boolean;
    syncNonce: number;
}

export const NameRecordValue: DictionaryValue<NameRec> = {
    serialize: (src, b) => {
        b.storeAddress(src.owner)
            .storeUint(src.expiresAt, 32)
            .storeUint(src.emojiCount, 16)
            .storeBit(src.isPermanent)
            .storeUint(src.syncNonce, 32);
    },
    parse: (src) => ({
        owner: src.loadAddress(),
        expiresAt: src.loadUint(32),
        emojiCount: src.loadUint(16),
        isPermanent: src.loadBit(),
        syncNonce: src.loadUint(32),
    }),
};

export interface AuctionRec {
    /** R24-6: WHEN THE LOT WAS LISTED, and the FIRST field in the struct — so a
     *  hand-built lot that omits it deserialises every later field one word out.
     *  `endsAt` cannot serve the same purpose: it is deliberately 0 until the
     *  first bid (F-4), which is exactly the state that had no exit. Anyone may
     *  `CancelAuction` an UNBID lot once `now >= listedAt + UNBID_RECLAIM_WINDOW`
     *  (30 days); before that, only the admin. */
    listedAt: number;
    highBidder: Address | null;
    highBid: bigint;
    startBid: bigint;
    duration: number;
    endsAt: number;
    numYears: number;
    emojiCount: number;
    // R24-7: `policyHash: bigint` STOOD HERE AND IS GONE FROM THE STRUCT.
    //
    // The docstring it carried read: "R14-5: the normalization policy the lot was
    // LISTED under. SettleAuction refuses to mint (refunding the winner and
    // dropping the lot) if the policy in force has moved since." R24-2 deleted
    // that comparison — it was only ever reachable with a bidder's money
    // custodied, i.e. an admin primitive for voiding a won auction — which left
    // 256 inline bits nothing read.
    //
    // Removing them is what pays for R24-6's `listedAt`. This struct is a DICT
    // VALUE, so the key label plus the WHOLE struct must fit one 1023-bit cell:
    // with the orphan present the leaf was `918 + coinsBits(startBid) +
    // coinsBits(highBid)`, which is 1,054 bits for the audit suite's 800M GRAM
    // lot — exit 8, after `PlaceBid` had already accepted the value. Without it
    // the worst case is 910 bits, safe for any `coins` up to 2^120-1.
    content: Cell;
    /** R20-7: the raw UTF-8 name, snapshotted at `StartAuction` for the same
     *  reason `policyHash` is — `SettleAuction` is PERMISSIONLESS and carries no
     *  attestation, so it has no rawName of its own and must not be given one by
     *  its caller. Bound to `nameHash` by `assertCanonicalName` at listing time. */
    label: Cell;
}

export const AuctionValue: DictionaryValue<AuctionRec> = {
    serialize: (src, b) => {
        b.storeUint(src.listedAt, 32)           // R24-6 — FIRST, per the struct
            .storeAddress(src.highBidder)
            .storeCoins(src.highBid)
            .storeCoins(src.startBid)
            .storeUint(src.duration, 32)
            .storeUint(src.endsAt, 32)
            .storeUint(src.numYears, 16)
            .storeUint(src.emojiCount, 16)
            // R24-7: `.storeUint(src.policyHash, 256)` was here. See AuctionRec.
            .storeRef(src.content)
            .storeRef(src.label);               // R20-7
    },
    parse: (src) => ({
        listedAt: src.loadUint(32),             // R24-6
        highBidder: src.loadMaybeAddress(),
        highBid: src.loadCoins(),
        startBid: src.loadCoins(),
        duration: src.loadUint(32),
        endsAt: src.loadUint(32),
        numYears: src.loadUint(16),
        emojiCount: src.loadUint(16),
        // R24-7: `policyHash: src.loadUintBig(256)` was here. See AuctionRec.
        content: src.loadRef(),
        label: src.loadRef(),                   // R20-7
    }),
};

/**
 * R24-4 / R24-5. THE `Aux` REF CELL, WHICH GREW TWO FIELDS.
 *
 * `Aux` is `{ commitments, pendingSigner:256, pendingSignerAt:32,
 * pendingNftCollection:address?, liveCommitments:32 }` and it is loaded EAGERLY,
 * so an aux cell built to the old four-field shape underflows on the first
 * `auxData()` — i.e. on the first Commit — rather than degrading quietly. Every
 * hand-built account in the scale rigs goes through here so there is exactly one
 * place to change when it grows again.
 *
 * `liveCommitments` MUST agree with the injected `commitments` map or the
 * account is inconsistent, not merely short: `estimatedStateCells` is computed
 * from the counter, never from a dict walk, so a zero counter under a large map
 * silently buys back the whole cell budget the R24-5 guard exists to enforce.
 * It defaults to `commitments.size` for that reason.
 */
export function auxCell(p: {
    commitments?: Dictionary<bigint, number> | null;
    pendingSigner?: bigint;
    pendingSignerAt?: number;
    pendingNftCollection?: Address | null;
    /** Override the derived count, to build a deliberately skewed account. */
    liveCommitments?: number;
} = {}): Cell {
    return beginCell()
        .storeDict(p.commitments ?? null)
        .storeUint(p.pendingSigner ?? 0n, 256)
        .storeUint(p.pendingSignerAt ?? 0, 32)
        .storeAddress(p.pendingNftCollection ?? null)   // R24-4
        .storeUint(p.liveCommitments ?? p.commitments?.size ?? 0, 32)   // R24-5
        .endCell();
}

export type NameDict = Dictionary<bigint, NameRec>;
export type AuctionDict = Dictionary<bigint, AuctionRec>;

export const emptyNames = () => Dictionary.empty(Dictionary.Keys.BigUint(256), NameRecordValue);
export const emptyAuctions = () => Dictionary.empty(Dictionary.Keys.BigUint(256), AuctionValue);

/** Deterministic pseudo-random 256-bit keys (registrations are sha256 hashes). */
export function keyAt(i: number): bigint {
    // splitmix-ish spread over the full 256-bit space so the dict shape matches
    // real sha256 keys rather than a degenerate dense prefix.
    let x = BigInt(i + 1) * 0x9e3779b97f4a7c15n;
    let acc = 0n;
    for (let k = 0; k < 4; k++) {
        x = (x ^ (x >> 30n)) * 0xbf58476d1ce4e5b9n & ((1n << 64n) - 1n);
        x = (x ^ (x >> 27n)) * 0x94d049bb133111ebn & ((1n << 64n) - 1n);
        x = x ^ (x >> 31n);
        acc = (acc << 64n) | (x & ((1n << 64n) - 1n));
    }
    return acc;
}

/**
 * The two R17-6 counters, derived from an injected `auctions` map so a
 * hand-built account satisfies the contract's own stated invariant:
 *
 *     escrowedTotal == SUM(a.highBid) over lots with a.highBidder != null
 *     liveLots      == COUNT(lots)
 *
 * (`contracts/emoji_registrar_v4.tolk:683-684`.) Injecting lots without the
 * counters is now an INCONSISTENT account, not merely a short one — the walk
 * that used to recompute this on demand is gone.
 */
export function escrowCountersOf(auctions: AuctionDict): { escrowedTotal: bigint; liveLots: number } {
    let escrowedTotal = 0n;
    for (const k of auctions.keys()) {
        const a: any = auctions.get(k);
        if (a?.highBidder) escrowedTotal += BigInt(a.highBid ?? 0n);
    }
    return { escrowedTotal, liveLots: auctions.size };
}

/**
 * Registrar Storage cell, fully parameterised. Mirrors
 * `registrarV2StorageCell` but lets a test inject arbitrary maps.
 */
export function bigRegistrarStorage(p: {
    admin: Address;
    config: Cell;
    names: NameDict;
    auctions: AuctionDict;
    commitments?: Dictionary<bigint, number>;
    adminTimelock?: number;
    totalNames?: number;
    totalRevenue?: bigint;
    /** Override the derived R17-6 counters (to build a deliberately skewed account). */
    escrowedTotal?: bigint;
    liveLots?: number;
    /** R24-5: override the derived `liveCommitments` (defaults to `commitments.size`). */
    liveCommitments?: number;
}): Cell {
    const derived = escrowCountersOf(p.auctions);
    return beginCell()
        .storeAddress(p.admin)
        .storeAddress(null)
        .storeUint(0, 32)
        .storeUint(p.adminTimelock ?? 172800, 32)
        .storeUint(0, 32)
        .storeUint(0, 32)
        .storeRef(p.config)
        .storeDict(p.auctions)
        // R24-4 / R24-5: `Aux` grew `pendingNftCollection` and `liveCommitments`.
        .storeRef(auxCell({ commitments: p.commitments, liveCommitments: p.liveCommitments }))
        .storeUint(p.totalNames ?? p.names.size, 32)
        .storeUint(p.totalRevenue ?? 0n, 128)
        .storeUint(0, 32)
        .storeUint(0, 32)
        // R17-6: escrowedTotal (uint64) + liveLots (uint32) replaced the
        // `escrowAndCount` walk. 96 bits, before `names`.
        .storeUint(p.escrowedTotal ?? derived.escrowedTotal, 64)
        .storeUint(p.liveLots ?? derived.liveLots, 32)
        .storeDict(p.names)
        .endCell();
}

/** Drop a fully-formed account into the sandbox without paying for N transactions. */
export async function implant(bc: Blockchain, address: Address, code: Cell, data: Cell, balance: bigint) {
    await bc.setShardAccount(address, createShardAccount({
        address, code, data, balance, workchain: address.workChain,
    }));
}

export function addrOf(i: number): Address {
    const h = Buffer.alloc(32);
    h.writeUInt32BE(0xa11ce000 + i, 0);
    h.writeUInt32BE(i, 28);
    return new Address(0, h);
}
