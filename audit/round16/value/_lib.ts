// R16 "value" angle — shared harness. Additive only; nothing under contracts/,
// wrappers/, tests/ or scripts/ is touched.
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, beginCell, contractAddress, toNano, Dictionary } from '@ton/core';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    regNameHash, uriSuffixCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    DEFAULT_ADMIN_TIMELOCK, registrarV2StorageCell, signAttestationV2, RegistrarV2Config,
    ATT_PURPOSE, SIG_WINDOW_DEFAULT,
} from '../../../wrappers/EmojiRegistrarV4';

export const REG_CODE = () =>
    Cell.fromBase64(readFileSync('build/emoji_registrar_v4.boc.b64', 'utf-8'));
export const COL_CODE = () =>
    Cell.fromBase64(readFileSync('build/emoji_nft_collection.boc.b64', 'utf-8'));
export const ITEM_CODE = () =>
    Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8'));

export const NOW0 = 1_800_000_000;
export const YEAR = 31536000;
export const GRACE = 7776000;
export const OP_REJECTED_REFUND = 0x7e3a11c5;
export const OP_OUTBID = 0x557cea20;

export interface Rig {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: KeyPair;
    reg: Address;
    sig: (name: string, count: number, purpose?: number) => Buffer;
}

export async function rig(opts: {
    referralBps?: number;
    partners?: { addr: Address; bps: number }[];
    fund?: string;
    now?: number;
} = {}): Promise<Rig> {
    const bc = await Blockchain.create();
    bc.now = opts.now ?? NOW0;
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 11));
    const cfg: RegistrarV2Config = {
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: opts.referralBps ?? 0,
            partners: opts.partners ?? [],
        },
        resolvers: [], adminTimelock: DEFAULT_ADMIN_TIMELOCK,
    };
    const init = { code: REG_CODE(), data: registrarV2StorageCell(cfg) };
    const reg = contractAddress(0, init);
    await admin.send({ to: reg, value: toNano(opts.fund ?? '5'), init, bounce: false });
    // R24-1: the attestation binds the PAYER. Every door this rig drives is
    // admin-only (StartAuction / AdminMint), so `admin` is the default; pass a
    // sender explicitly for anything spent from another wallet.
    const sig = (name: string, count: number, purpose: number = ATT_PURPOSE.reveal,
                 sender: Address = admin.address) =>
        signAttestationV2(regNameHash(name), count, uriSuffixCell(name), signer.secretKey,
                          (bc.now ?? NOW0) + SIG_WINDOW_DEFAULT, reg, sender, 0n, purpose);
    return { bc, admin, signer, reg, sig };
}

export function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) =>
        t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
}

/** refusal reason carried by a RejectedRefund emitted BY `from`, else undefined */
export function refusalFrom(res: any, from: Address): number | undefined {
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== from.hash.toString('hex')) continue;
        for (const m of t.outMessages?.values?.() ?? []) {
            const sl = (m.body as any)?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== OP_REJECTED_REFUND) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return undefined;
}

export function exitTo(res: any, to: Address): number | undefined {
    const refused = refusalFrom(res, to);
    if (refused !== undefined) return refused;
    const txs = txsTo(res, to);
    if (!txs.length) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}

/** total coin value of every message `from` sent to `to` in this result */
export function sentFromTo(res: any, from: Address, to: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== from.hash.toString('hex')) continue;
        for (const m of t.outMessages?.values?.() ?? []) {
            if ((m.info as any)?.dest?.toString() === to.toString()) {
                sum += (m.info as any).value?.coins ?? 0n;
            }
        }
    }
    return sum;
}

export async function bal(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}

export async function getInt(bc: Blockchain, a: Address, m: string, args: any[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) })) as any);
    return r.stackReader.readBigNumber();
}

export const g = (v: bigint) => (Number(v) / 1e9).toFixed(9);

// R23 — the pessimistic (pre-2026-04-29) basechain row. This harness measures
// escrow and refund solvency, which must hold at the expensive schedule, so the
// 6x row is the one it asks for. See tests/_chainfees.ts for the provenance.
import { legacyFees } from '../../../tests/_chainfees';
export { legacyFees };

export { regNameHash, uriSuffixCell, ATT_PURPOSE };
