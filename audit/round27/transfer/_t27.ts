// R27 · OWNERSHIP MOVEMENT — shared rig.
//
// One question: can a user reliably buy, hold, sell and move their name,
// including through a marketplace?
//
// Everything here is measured at MAINNET_LIVE (tests/_chainfees.ts) unless a
// spec says otherwise. The wallet/marketplace constants are the transcribed
// ones from audit/round20/wallets/_w20.ts, re-stated here so this folder is
// self-contained and so the provenance line sits next to the number.
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, wireCollection, registerOps, attest, sigUntil, regNameHash,
    uriSuffixCell, GRAM, YEAR, GRACE, Stack, exitOf, rejectionReason,
    totalReceived,
} from '../../../tests/_fixture';
import { applyFeeSchedule, MAINNET_LIVE, FeeSchedule, gm } from '../../../tests/_chainfees';
import {
    commitBody, commitmentHash, revealBody, renewV2Body,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    setResolverBody, transferBody, readNftData, itemSetRecordBody, resyncOwnerBody,
} from '../../../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell } from '../../../wrappers/EmojiResolverV2';
import { policyHash } from '../../../wrappers/normalization';
import { setNormalizationPolicyBody } from '../../../wrappers/EmojiRegistrarV4';

export { GRAM, YEAR, GRACE, gm, MAINNET_LIVE };
export const g = gm;
export const log = (s: string) => console.log('  ' + s);

// ---------------------------------------------------------------------------
// WALLET / MARKETPLACE CONSTANTS — transcribed from source, not chosen.
//   tonkeeper-web  packages/core/src/service/ton-blockchain/encoder/nft-encoder.ts
//   mytonwallet    src/api/chains/ton/constants.ts
//   getgems        nft-fixprice-sale-v3r3 / -v4r1   (R29: NOT the plain v3 that
//                  getgems' own readme.md files under "Deprecated sale
//                  contracts" — that is where the old 1.0 figure came from)
// ---------------------------------------------------------------------------
export const TONKEEPER = { transfer: toNano('0.05'), fwd: 1n };
export const MYTONWALLET = { transfer: toNano('0.1'), fwd: 1n };
export const GETGEMS = {
    /** `min_gas_amount()` on v3r3 and v4r1 — what a BUYER attaches to the sale. */
    minGasAmount: toNano('0.1'),
    /**
     * R29 CORRECTION — was `toNano('1')`, transcribed from the deprecated v3.
     * What the v3r3 BUY leg actually delivers to our item, measured in R29/GG-1
     * against getgems' hash-verified production bytecode. Our floor for this body
     * is 0.070 (fwd 0.03 + NOTIFY 0.02 + MIN_TRANSFER_GAS 0.02), so the real
     * margin is 0.028933 — an order of magnitude tighter than these specs assumed.
     */
    saleLeg: 98933n * 1000n,
    /** the pre-R29 figure, kept for specs that want the old row as a control. */
    legacyV3SaleLeg: toNano('1'),
    /** the purchase leg's store_coins(30000000) forward amount. */
    buyFwd: 30000000n,
};

export const OP_TRANSFER = 0x5fcc3d14;
export const OP_OWNERSHIP_ASSIGNED = 0x05138d91;
export const OP_EXCESSES = 0xd53276db;
export const OP_SYNC_OWNER = 0x4d92bb13;
export const OP_OWNER_SYNCED = 0x5ea3cc24;

/** GetGems nft-fixprice-sale-v3 purchase leg, byte for byte. */
export const ggBuyTransfer = (buyer: Address, queryId = 0n) => beginCell()
    .storeUint(OP_TRANSFER, 32).storeUint(queryId, 64)
    .storeAddress(buyer).storeAddress(buyer)
    .storeBit(false)                 // custom_payload = null
    .storeCoins(GETGEMS.buyFwd)      // 0.03 forward
    .storeBit(false)                 // store_int(0,1) — 1-bit empty forward_payload
    .endCell();

/** GetGems cancel leg (and the shape a seller's LISTING uses). */
export const ggCancelTransfer = (to: Address, queryId = 0n) => beginCell()
    .storeUint(OP_TRANSFER, 32).storeUint(queryId, 64)
    .storeAddress(to).storeAddress(to)
    .storeBit(false).storeCoins(0n).storeBit(false)
    .endCell();

/** Tonkeeper's nftTransferBody, transcribed (nft-encoder.ts). */
export const tkTransfer = (newOwner: Address, response: Address | null,
                           fwd = TONKEEPER.fwd, payload: Cell | null = null, queryId = 0n) => {
    const b = beginCell().storeUint(OP_TRANSFER, 32).storeUint(queryId, 64)
        .storeAddress(newOwner).storeAddress(response)
        .storeBit(false).storeCoins(fwd);
    if (payload) b.storeBit(true).storeRef(payload); else b.storeBit(false);
    return b.endCell();
};

// ---------------------------------------------------------------------------
export interface Rig extends Stack {
    alice: SandboxContract<TreasuryContract>;   // the seller / first holder
    bob: SandboxContract<TreasuryContract>;     // the buyer
    carol: SandboxContract<TreasuryContract>;   // a bystander / healer / sniper
    sale: SandboxContract<TreasuryContract>;    // stands in for the sale contract
    sched: FeeSchedule;
    policy: bigint;
}

export async function rig(o: { sched?: FeeSchedule; fund?: string } = {}): Promise<Rig> {
    const sched = o.sched ?? MAINNET_LIVE;
    const s = await deployStack({ withResolver: false, fund: o.fund ?? '50' });
    applyFeeSchedule(s.bc, sched);
    await wireCollection(s);
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.collection) });
    await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
        body: setNormalizationPolicyBody(policyHash()) });
    const policy = (await s.bc.runGetMethod(s.registrar, 'normalizationPolicy', []))
        .stackReader.readBigNumber();
    return {
        ...s, sched, policy,
        alice: await s.bc.treasury('alice'),
        bob: await s.bc.treasury('bob'),
        carol: await s.bc.treasury('carol'),
        sale: await s.bc.treasury('gg-sale'),
    };
}

export async function getStack(bc: Blockchain, at: Address, m: string, a: bigint[] = []) {
    return (await bc.runGetMethod(at, m, a.map(v => ({ type: 'int', value: v } as any)))).stackReader;
}
export const getInt = async (bc: Blockchain, at: Address, m: string, a: bigint[] = []) =>
    (await getStack(bc, at, m, a)).readBigNumber();
export const getAddrOpt = async (bc: Blockchain, at: Address, m: string, a: bigint[] = []) =>
    (await getStack(bc, at, m, a)).readAddressOpt();

/** Commit -> reveal, funded from the chain's own quotes. */
export async function register(r: Rig, o: {
    name: string; units: number; years?: number;
    buyer?: SandboxContract<TreasuryContract>; salt?: bigint;
}) {
    const buyer = o.buyer ?? r.alice;
    const years = o.years ?? 1;
    const nameHash = regNameHash(o.name);
    const salt = o.salt ?? 0xd0f1n;
    const content = uriSuffixCell(o.name);
    const price = await getInt(r.bc, r.registrar, 'priceRegister', [BigInt(o.units), BigInt(years)]);
    const ops = await registerOps(r.bc, r.registrar, o.name);
    await buyer.send({ to: r.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    r.bc.now! += 120;
    const reveal = await buyer.send({ to: r.registrar, value: price + ops,
        body: revealBody({
            nameHash, salt, emojiCount: o.units, numYears: years,
            newOwner: buyer.address, name: o.name, content,
            sigValidUntil: sigUntil(r.bc),
            signature: attest(nameHash, o.units, content, r.signer.secretKey,
                              sigUntil(r.bc), r.registrar, buyer.address, r.policy),
        }) });
    return { nameHash, item: r.itemAddr(nameHash), price, ops, reveal, content };
}

/** Owner as the ITEM sees it, owner as the REGISTRAR sees it, and the term. */
export async function ownership(r: Rig, nameHash: bigint, item: Address) {
    const nft = readNftData(await getStack(r.bc, item, 'get_nft_data'));
    const nr = await getStack(r.bc, item, 'get_name_record');
    const itemExpiry = nr.readNumber();
    const regOwner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nameHash]);
    const regExpiry = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
    return {
        itemOwner: nft.owner, regOwner, itemExpiry, regExpiry,
        agree: (nft.owner?.toString() ?? 'none') === (regOwner?.toString() ?? 'none'),
    };
}

/** Every internal out-message in a result, with op/src/dest/value. */
export function allOuts(res: any) {
    const out: { op: number; src: string; dest: string; value: bigint; body: Cell }[] = [];
    for (const t of res.transactions)
        for (const m of t.outMessages.values()) {
            if ((m.info as any)?.type !== 'internal') continue;
            const sl = (m.body as Cell).beginParse();
            out.push({
                op: sl.remainingBits >= 32 ? sl.preloadUint(32) : -1,
                src: (m.info as any).src?.toString() ?? '?',
                dest: (m.info as any).dest?.toString() ?? '?',
                value: (m.info as any).value?.coins ?? 0n,
                body: m.body as Cell,
            });
        }
    return out;
}

export function txTo(res: any, to: Address) {
    return res.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(to));
}
export function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(to));
}
/** compute exit / action code / aborted, for the LAST tx delivered to `to`. */
export function verdict(res: any, to: Address) {
    const all = txsTo(res, to);
    const t = all[all.length - 1];
    if (!t) return { exit: undefined as number | undefined, action: undefined as number | undefined,
                     aborted: undefined as boolean | undefined, bounced: false };
    const d: any = t.description;
    return {
        exit: d?.computePhase?.exitCode as number | undefined,
        action: d?.actionPhase?.resultCode as number | undefined,
        aborted: !!d?.aborted,
        bounced: !!t.inMessage?.info?.bounced,
    };
}
/** Value that came BACK to `who` across the whole result (bounce or refund). */
export const backTo = (res: any, who: Address) => totalReceived(res, who);

export { exitOf, rejectionReason, transferBody, itemSetRecordBody, resyncOwnerBody,
         renewV2Body, CATEGORY_WALLET, walletRecordCell, readNftData, regNameHash };
