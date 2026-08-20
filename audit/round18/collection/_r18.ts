// R18 / emoji_nft_collection.tolk — proof harness for the round-18 collection fixes.
//
// Additive only: nothing under contracts/ (other than the collection itself),
// wrappers/, tests/ or scripts/ is touched by this directory.
//
// The collection is the one contract in the system with no per-name state, so
// every claim here is a message-in / message-out claim: who may send what, what
// the item's state is afterwards, and where the value went. The probes below are
// deliberately the same three the round-17 specs used — exit code, account type,
// balance delta — so a reader can diff the numbers against AUDIT_R17_WIDE_ANGLE.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, GRAM, YEAR, GRACE, PERMANENT_EXPIRY, ITEM_CODE, COL_CODE, REG_CODE,
    exitOf, exitOrRefusal, rejectionReason, regNameHash, uriSuffixCell, Stack,
} from '../../../tests/_fixture';
import * as N from '../../../wrappers/EmojiNft';

export {
    deployStack, GRAM, YEAR, GRACE, PERMANENT_EXPIRY, ITEM_CODE, COL_CODE, REG_CODE,
    exitOf, exitOrRefusal, rejectionReason, regNameHash, uriSuffixCell, internal, N,
};
export type { Stack };

/** Collection exit codes this round asserts on. Mirrors emoji_nft_collection.tolk. */
export const E = {
    NOT_ADMIN: 401,
    NOT_MINTER: 402,
    BAD_ROYALTY: 405,
    EXPIRY_OUT_OF_RANGE: 408,
    ZERO_ADDRESS: 410,
    BAD_URI_SUFFIX: 460,   // R17-30, = the registrar's ERR_BAD_CONTENT
    BAD_PAYOUT_WC: 461,    // R17-28, = the registrar's ERR_BAD_PARTNER_WC
    UNKNOWN_OP: 465,       // R17-34, = the registrar's ERR_UNKNOWN_OP
    ITEM_NOT_INIT: 405,    // the ITEM's ERR_NOT_INIT
    ITEM_NOT_COLLECTION: 402,
    ITEM_NOT_EXTEND: 414,
} as const;

export const g = (v: bigint | undefined | null) =>
    v === undefined || v === null ? 'n/a' : (Number(v) / 1e9).toFixed(9);

// ------------------------------------------------------------- state probes
export async function bal(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}

export async function accType(bc: Blockchain, a: Address): Promise<string> {
    const c = await bc.getContract(a);
    return (c.accountState as any)?.type ?? 'uninit/none';
}

export async function itemData(bc: Blockchain, it: Address) {
    const r = await bc.runGetMethod(it, 'get_nft_data', []);
    return {
        init: r.stackReader.readBoolean(),
        index: r.stackReader.readBigNumber(),
        collection: r.stackReader.readAddress(),
        owner: r.stackReader.readAddressOpt(),
        content: r.stackReader.readCellOpt(),
    };
}

export async function itemTerm(bc: Blockchain, it: Address) {
    const r = await bc.runGetMethod(it, 'get_name_record', []);
    return {
        expiresAt: r.stackReader.readNumber(),
        reserved: r.stackReader.readBoolean(),
        inGrace: r.stackReader.readBoolean(),
    };
}

export async function royaltyParams(bc: Blockchain, coll: Address) {
    const r = await bc.runGetMethod(coll, 'royalty_params', []);
    return {
        numerator: r.stackReader.readNumber(),
        denominator: r.stackReader.readNumber(),
        destination: r.stackReader.readAddress(),
    };
}

/** Every transaction delivered to `to`, in order, with the three phase facts. */
export function txsTo(res: any, to: Address) {
    const hex = to.hash.toString('hex');
    const out: {
        exit: number | undefined; aborted: boolean; bounced: boolean;
        sent: number | undefined; inValue: bigint | undefined;
    }[] = [];
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== hex) continue;
        const d: any = t.description;
        out.push({
            exit: d?.computePhase?.type === 'vm' ? d.computePhase.exitCode : undefined,
            aborted: !!d?.aborted,
            bounced: !!(t.inMessage?.info as any)?.bounced,
            sent: d?.actionPhase?.totalActions,
            inValue: (t.inMessage?.info as any)?.value?.coins,
        });
    }
    return out;
}

/** True if any message in the result is a bounce delivered to `to`. */
export function bouncedTo(res: any, to: Address): boolean {
    return txsTo(res, to).some(t => t.bounced);
}

/**
 * Forge an internal message with an arbitrary `src`. The registrar is the
 * collection's `minter`, and every minter-arm control in this directory needs to
 * exercise that arm without paying for a full commit/reveal — so the sender is
 * forged rather than earned. Sandbox-only; it proves nothing about authorisation
 * that the paired admin/stranger case does not already fix.
 */
export async function sendFrom(bc: Blockchain, from: Address, to: Address,
                               value: bigint, body: Cell, bounce = true) {
    return bc.sendMessage(internal({ from, to, value, body, bounce }));
}

/** An item's StateInit, exactly as the collection's `calcItemDeploy` builds it. */
export function itemInit(index: bigint, collection: Address) {
    return { code: ITEM_CODE(), data: N.itemInitStateCell(index, collection) };
}

/** A raw cell of `bits` bits — used to build non-byte-aligned content. */
export function raggedCell(bits: number): Cell {
    const b = beginCell();
    for (let i = 0; i < bits; i++) b.storeBit(i % 2 === 1);
    return b.endCell();
}

export const ZERO_ADDR = new Address(0, Buffer.alloc(32, 0));
export const MASTERCHAIN_ADDR = new Address(-1, Buffer.alloc(32, 0x11));
