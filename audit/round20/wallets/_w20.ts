// R20 — WALLET-COMPATIBILITY RIG.
//
// R19 proved the contracts are standards-conformant and UNUSABLE from the two
// wallets that hold the TON retail market. This directory is the fix round, and
// the acceptance criterion is not "the spec says so" — it is "the wallet's
// hardcoded constant works".
//
// Every value below is transcribed from wallet source, read 2026-08-11. None of
// them is user-overridable and none has a per-collection hook, so a contract that
// does not clear them is a contract whose NFTs cannot be moved:
//
//   tonkeeper-web  packages/core/src/service/ton-blockchain/encoder/nft-encoder.ts
//     nftTransferBase          toNano('0.05')
//     nftTransferForwardAmount 1n
//     nftLinkAmount            toNano('0.02')     encodeNftLink   (record write)
//     nftRenewAmount           toNano('0.02')     renew button
//   mytonwallet    src/api/chains/ton/constants.ts
//     NFT_TRANSFER_AMOUNT          100_000_000n   (0.1)
//     NFT_TRANSFER_FORWARD_AMOUNT  1n
//     TON_GAS.changeDns             15_000_000n   (0.015)
//   getgems        nft-fixprice-sale-v3r3 / nft-fixprice-sale-v4r1
//     min_gas_amount                 100_000_000  (0.1), sale-contract legs only
//
// R29 CORRECTION TO THE getgems LINE. It used to read `nft-fixprice-sale-v3.fc`
// / `1_000_000_000 (1.0)`. That contract is filed under **"Deprecated sale
// contracts"** in getgems-io/nft-contracts' own readme.md; the two it lists as
// actual both use 0.1 TON. R29/GG-1 ran our item against their hash-verified
// production bytecode (v3r3 24221FA5…CFA1EB4D, v4r1 6B95A641…FB1FEB86) and
// measured what each leg DELIVERS to our item — which is the number that matters
// here, and is not the same as min_gas_amount:
//
//   v3r3 buy 0.098933   v3r3 cancel 0.149257   v4r1 buy 0.148562
//   auction v3r3 settle 0.252130 / no-bid 0.248811
//
// Our floor for the buy body is 0.070 (fwd 0.03 + NOTIFY 0.02 +
// MIN_TRANSFER_GAS 0.02), so the tightest real leg clears by 0.028933 — on a
// FUNDED item. On a storage-starved one it does not: see R29/GG-7 and the R29
// correction block in AUDIT_R28_INTEGRATION.md.
//
// The rig reuses R19's nine-state builder verbatim so the two rounds are
// comparable; `worldWithResolvers` adds the configuration R19 never built,
// because BLOCKER 1's whole argument rests on resolverCount() being 0.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, Stack, GRAM, YEAR, GRACE, registerOps, attest, sigUntil,
    ITEM_CODE, REG_CODE, COL_CODE, RES_CODE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, addResolverBody,
    regNameHash, uriSuffixCell, renewV2Body,
} from '../../../wrappers/EmojiRegistrarV4';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { itemAddress, resyncOwnerBody, mintBody, itemInitStateCell , announceMinterBody } from '../../../wrappers/EmojiNft';

export * from '../../round19/conformance/_c19';
export { GRAM, YEAR, GRACE, ITEM_CODE, REG_CODE, COL_CODE, RES_CODE };

// ---------------------------------------------------------------- wallet values
export const TONKEEPER = {
    transfer: toNano('0.05'),      // nftTransferBase
    fwd: 1n,                       // nftTransferForwardAmount
    link: toNano('0.02'),          // nftLinkAmount     (encodeNftLink)
    renew: toNano('0.02'),         // nftRenewAmount
};
export const MYTONWALLET = {
    transfer: toNano('0.1'),       // NFT_TRANSFER_AMOUNT
    fwd: 1n,                       // NFT_TRANSFER_FORWARD_AMOUNT
    changeDns: toNano('0.015'),    // TON_GAS.changeDns
};
export const GETGEMS = {
    /** `min_gas_amount()` on v3r3 and v4r1 — what a BUYER attaches to the sale. */
    minGasAmount: toNano('0.1'),
    /**
     * What the v3r3 BUY leg actually delivers to our item once the sale contract
     * has paid its own fees out of it. Measured in R29/GG-1 against getgems'
     * production bytecode; this, not `min_gas_amount`, is the number a test that
     * impersonates the sale contract must send.
     */
    saleLeg: 98933n * 1000n,
    /**
     * The pre-R29 figure, from the DEPRECATED `nft-fixprice-sale-v3.fc`. Retained
     * so a spec can keep the old row as an explicit control rather than have the
     * correction disappear into a diff — see audit/round28/A5_clamp_control.
     */
    legacyV3SaleLeg: toNano('1'),
};

export const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
export const OP_TRANSFER = 0x5fcc3d14;
export const OP_OWNERSHIP_ASSIGNED = 0x05138d91;
export const OP_EXCESSES = 0xd53276db;
export const OP_SYNC_OWNER = 0x4d92bb13;

/** Tonkeeper's nftTransferBody, transcribed line for line (nft-encoder.ts). */
export function tkTransfer(newOwner: Address, response: Address | null,
                           fwd: bigint, payload: Cell | null, queryId = 0n): Cell {
    const b = beginCell().storeUint(OP_TRANSFER, 32).storeUint(queryId, 64)
        .storeAddress(newOwner).storeAddress(response)
        .storeBit(false)              // custom_payload:(Maybe ^Cell) = null
        .storeCoins(fwd);
    if (payload) b.storeBit(true).storeRef(payload); else b.storeBit(false);
    return b.endCell();
}

/**
 * The `change_dns_record` body every client builds. NOT `(Maybe ^DNSRecord)`:
 * `dns-contract/func/nft-item.fc:207` reads `slice_refs() > 0`, so REF PRESENCE
 * is the discriminator and the body is 352 data bits with 0 or 1 refs.
 */
export function changeDnsRecord(key: bigint, record: Cell | null, queryId = 0n): Cell {
    const b = beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(queryId, 64).storeUint(key, 256);
    if (record) b.storeRef(record);
    return b.endCell();
}

/** TEP-81 `wallet` record: 0x9fd3 + MsgAddress + flags:uint8. */
export const walletRecord = (a: Address) =>
    beginCell().storeUint(0x9fd3, 16).storeAddress(a).storeUint(0, 8).endCell();
/** TEP-81 `site` record: 0xad01 + ADNL:256 + flags:uint8. */
export const siteRecord = (adnl: Buffer) =>
    beginCell().storeUint(0xad01, 16).storeBuffer(adnl).storeUint(0, 8).endCell();

// ---------------------------------------------------------------- tx helpers
export function txTo(r: any, to: Address) {
    return r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(to));
}
export function txsTo(r: any, to: Address) {
    return r.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(to));
}
export function exitOf(r: any, to: Address): number | undefined {
    return txTo(r, to)?.description?.computePhase?.exitCode;
}
export function gasOf(r: any, to: Address): bigint {
    return BigInt(txTo(r, to)?.description?.computePhase?.gasUsed ?? 0);
}
export interface OutMsg { op: number; dest: string; value: bigint; body: Cell }
export function outs(r: any, from: Address): OutMsg[] {
    const o: OutMsg[] = [];
    for (const tx of r.transactions)
        for (const m of tx.outMessages.values())
            if (m.info?.type === 'internal' && m.info.src?.equals?.(from))
                o.push({
                    op: m.body.beginParse().remainingBits >= 32 ? m.body.beginParse().preloadUint(32) : -1,
                    dest: m.info.dest.toString(), value: m.info.value.coins, body: m.body,
                });
    return o;
}
/** Every action the ACTION phase refused to emit, across the whole result. */
export function skippedActions(r: any): { to: string; skipped: number; code: number }[] {
    const out: { to: string; skipped: number; code: number }[] = [];
    for (const t of r.transactions) {
        const ap = (t.description as any)?.actionPhase;
        if (ap && (ap.skippedActions ?? 0) > 0)
            out.push({ to: t.inMessage?.info?.dest?.toString?.() ?? '?',
                       skipped: ap.skippedActions, code: ap.resultCode });
    }
    return out;
}
export function abortedTxs(r: any): string[] {
    return r.transactions.filter((t: any) => (t.description as any)?.aborted)
        .map((t: any) => t.inMessage?.info?.dest?.toString?.() ?? '?');
}
/**
 * Aborted transactions AT OUR OWN CONTRACTS.
 *
 * The unrestricted form is not usable against a wallet-shaped transfer, and the
 * reason is Tonkeeper's own constant: `nftTransferForwardAmount = 1n`. A
 * 1-nanoton `ownership_assigned` arrives at the recipient with less value than
 * one gas unit costs, so the RECIPIENT's compute phase is skipped
 * (`computePhase.type == 'skipped'`, reason NoGas) and the transaction is marked
 * aborted. Measured to be independent of the transfer value and of this round's
 * changes — it happens at 0.5 GRAM on a 1-nanoton forward and stops happening at
 * 0.0001 — so it is a property of the notification amount the wallet chose, not
 * of this item. The notification is still delivered and the transfer still
 * completes; what must never abort is a contract of ours.
 */
export function abortedOurs(r: any, ours: Address[]): string[] {
    return r.transactions
        .filter((t: any) => (t.description as any)?.aborted)
        .filter((t: any) => ours.some(a => t.inMessage?.info?.dest?.equals?.(a)))
        .map((t: any) => t.inMessage?.info?.dest?.toString?.() ?? '?');
}
export const bal = async (bc: Blockchain, a: Address) => (await bc.getContract(a)).balance;
export const gm = (n: bigint) => (Number(n) / 1e9).toFixed(9);

// ------------------------------------------------------------- resolver worlds
export interface W20 extends Stack {
    admin: SandboxContract<TreasuryContract>;
    resolvers: Address[];
}

/**
 * The stack with N resolvers registered. BLOCKER 1's whole argument is that the
 * shipping configuration has ZERO (`scripts/deployPlan.ts` resolvers: [],
 * README_BACKEND "Do not AddResolver", preflight D-1 FAILs on
 * `resolverCount() != 0`), so both ends of the range are built and measured.
 */
export async function worldWithResolvers(nRes: number, fund = '200'): Promise<W20> {
    const s = await deployStack({ fund, withResolver: false });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    const resolvers: Address[] = [];
    for (let i = 0; i < nRes; i++) {
        const ra = await s.bc.treasury('r20res' + i);
        const data = resolverStorageCell({ admin: ra.address, registrar: s.registrar });
        const addr = contractAddress(0, { code: RES_CODE(), data });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: addr, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data },
        }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(addr) });
        resolvers.push(addr);
    }
    return { ...s, resolvers };
}

let saltCounter = 0x2000n;
/** commit -> reveal -> mint, at the contract's own quoted budget. */
export async function buyName(w: W20, name: string, count: number,
                              buyer: SandboxContract<TreasuryContract>, years = 5) {
    const h = regNameHash(name), content = uriSuffixCell(name);
    const salt = saltCounter++;
    await buyer.send({ to: w.registrar, value: GRAM('0.1'),
                       body: commitBody(commitmentHash(h, salt, buyer.address)) });
    w.bc.now! += 120;
    const price = (await w.bc.runGetMethod(w.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: BigInt(years) } as any]))
        .stackReader.readBigNumber();
    const ops = await registerOps(w.bc, w.registrar, name);
    const r = await buyer.send({
        to: w.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: years,
                           newOwner: buyer.address, name, content,
                           signature: attest(h, count, content, w.signer.secretKey, sigUntil(w.bc), w.registrar, buyer.address) }),
    });
    return { h, r, item: w.itemAddr(h), price, ops };
}

/** The registry's view of who owns a name. */
export async function registryOwner(w: W20, h: bigint): Promise<Address | null> {
    return (await w.bc.runGetMethod(w.registrar, 'ownerOf',
        [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
}
export async function resolverOwner(bc: Blockchain, res: Address, h: bigint): Promise<Address | null> {
    return (await bc.runGetMethod(res, 'name_owner',
        [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
}
export async function itemOwner(bc: Blockchain, item: Address): Promise<Address | null> {
    const r = await bc.runGetMethod(item, 'get_nft_data');
    const st = r.stack as any[];
    const s = (st[3].cell as Cell).beginParse();
    return s.remainingBits === 2 ? null : s.loadAddress();
}
export async function recordCount(bc: Blockchain, item: Address): Promise<number> {
    const r = await bc.runGetMethod(item, 'get_records');
    return Number((r.stack as any[])[0].value);
}
export { renewV2Body, regNameHash, uriSuffixCell, itemAddress, resyncOwnerBody, mintBody, itemInitStateCell };
