// R25 auction/escrow audit harness.
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano, contractAddress, beginCell } from '@ton/core';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import {
    regNameHash, uriSuffixCell, nameCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY,
    DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK, registrarV2StorageCell,
    signAttestationV2, RegistrarV2Config, startAuctionBody, placeBidBody,
    settleAuctionBody, cancelAuctionBody, withdrawFeesBody, ATT_PURPOSE,
} from '../../wrappers/EmojiRegistrarV4';

export const REG_CODE = () => Cell.fromBase64(readFileSync('build/emoji_registrar_v4.boc.b64', 'utf-8'));

export const NOW0 = 1_800_000_000;

export interface Rig {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    reg: Address;
    signer: KeyPair;
}

export async function rig(opts: { deployValue?: string } = {}): Promise<Rig> {
    const bc = await Blockchain.create();
    bc.now = NOW0;
    const admin = await bc.treasury('admin', { balance: toNano('100000000') });
    const signer = keyPairFromSeed(randomBytes(32));
    const cfg: RegistrarV2Config = {
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 0,
        },
        resolvers: [], adminTimelock: DEFAULT_ADMIN_TIMELOCK,
    };
    const init = { code: REG_CODE(), data: registrarV2StorageCell(cfg) };
    const reg = contractAddress(0, init);
    await admin.send({ to: reg, value: toNano(opts.deployValue ?? '1'), init, bounce: false });
    return { bc, admin, reg, signer };
}

export function sigFor(r: Rig, name: string, count: number, sender: Address, purpose: number) {
    return signAttestationV2(regNameHash(name), count, uriSuffixCell(name), r.signer.secretKey,
        (r.bc.now as number) + 900, r.reg, sender, 0n, purpose);
}

export function startBody(r: Rig, name: string, startBid: bigint, duration = 86400, years = 1, count = 1) {
    return startAuctionBody({
        nameHash: regNameHash(name), emojiCount: count, numYears: years, startBid,
        duration, name, content: uriSuffixCell(name), sigValidUntil: (r.bc.now as number) + 900,
        signature: sigFor(r, name, count, r.admin.address, ATT_PURPOSE.startAuction),
    });
}

export const start = (r: Rig, name: string, startBid: bigint, duration = 86400, years = 1, count = 1, value = '0.5') =>
    r.admin.send({ to: r.reg, value: toNano(value), body: startBody(r, name, startBid, duration, years, count) });

export const bid = (r: Rig, who: SandboxContract<TreasuryContract>, name: string, amt: bigint) =>
    who.send({ to: r.reg, value: amt, body: placeBidBody(regNameHash(name)) });

export const settle = (r: Rig, who: SandboxContract<TreasuryContract>, name: string, gas = '0.1') =>
    who.send({ to: r.reg, value: toNano(gas), body: settleAuctionBody(regNameHash(name)) });

export const cancel = (r: Rig, who: SandboxContract<TreasuryContract>, name: string, value = '0.3') =>
    who.send({ to: r.reg, value: toNano(value), body: cancelAuctionBody(regNameHash(name)) });

export function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
}
export function valueTo(res: any, to: Address): bigint {
    return txsTo(res, to).reduce((s: bigint, t: any) => s + (t.inMessage?.info?.value?.coins ?? 0n), 0n);
}
export function refusalFrom(res: any, from: Address): number | undefined {
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== from.hash.toString('hex')) continue;
        for (const m of t.outMessages?.values?.() ?? []) {
            const sl = (m.body as any)?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return undefined;
}
export function exitTo(res: any, to: Address): number | undefined {
    const refused = refusalFrom(res, to);
    if (refused !== undefined) return refused;
    const txs = txsTo(res, to); if (!txs.length) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}
/** raw compute exit of the last tx at `to`, ignoring RejectedRefund wrapping */
export function rawExitTo(res: any, to: Address): number | undefined {
    const txs = txsTo(res, to); if (!txs.length) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}

export async function getNum(bc: Blockchain, addr: Address, m: string, args: any[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(addr, m, args as any);
    return r.stackReader.readBigNumber();
}
export async function balanceOf(bc: Blockchain, addr: Address): Promise<bigint> {
    return (await bc.getContract(addr)).balance;
}
export async function stateOf(bc: Blockchain, addr: Address): Promise<Cell> {
    const c = await bc.getContract(addr);
    return (c.accountState as any).state.data as Cell;
}

/** Walk a cell tree and return the set of unique cells (by hash). */
export function uniqueCells(root: Cell): Map<string, Cell> {
    const seen = new Map<string, Cell>();
    const walk = (c: Cell) => {
        const h = c.hash().toString('hex');
        if (seen.has(h)) return;
        seen.set(h, c);
        for (const r of c.refs) walk(r);
    };
    walk(root);
    return seen;
}

/** Deepest / widest cell in a tree, for dict-leaf bounding. */
export function maxBits(root: Cell): number {
    let m = 0;
    for (const c of uniqueCells(root).values()) m = Math.max(m, c.bits.length);
    return m;
}

export { toNano, Address, Cell, beginCell, regNameHash, uriSuffixCell, nameCell, ATT_PURPOSE,
         withdrawFeesBody, placeBidBody, settleAuctionBody, cancelAuctionBody, startAuctionBody,
         signAttestationV2 };
