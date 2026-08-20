// R17 ECONOMIC / MEV harness.
//
// Everything here MEASURES against a mainnet-fee sandbox. The fee patch is a
// verbatim copy of audit/round17/gas/_g17.ts (itself copied from the repo's own
// green baseline, tests/R11Operability.spec.ts §E) so nothing here can drift from
// the numbers the rest of the suite is pinned to.
//
// Nothing under contracts/, wrappers/, tests/ or scripts/ is modified; the stack
// builder below is a local copy of tests/_fixture.ts's deployStack shape so this
// folder can vary the launch config (partners, referral bps, commit timing,
// funding) without touching the shared fixture.
import { Address, Cell, Dictionary, beginCell, contractAddress, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setAttestationClock, regNameHash, nameCell, uriSuffixCell,
} from '../../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell } from '../../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';

// R23 — the pessimistic (pre-2026-04-29) basechain row, asked for by name.
//
// MEV and economic-extraction results are only interesting at the schedule where
// the attacker's costs are highest relative to the prize, and every "the
// registrar stays net positive" figure this folder published was computed at 400
// nanoton/gas — six times the live cost, i.e. conservative. See
// tests/_chainfees.ts.
import { legacyFees, MAINNET_LEGACY_6X } from '../../../tests/_chainfees';
export { legacyFees, MAINNET_LEGACY_6X };
/** nanoton per unit of gas at the row `legacyFees` installs (400). */
export const NANOTON_PER_GAS = MAINNET_LEGACY_6X.gas.gasPrice / 65536n;

// ---------------------------------------------------------------------------
// code + stack
// ---------------------------------------------------------------------------
const ROOT = new URL('../../../', import.meta.url).pathname;
export const code = (n: string) => Cell.fromBase64(readFileSync(`${ROOT}build/${n}.boc.b64`, 'utf-8'));
export const REG_CODE = () => code('emoji_registrar_v4');
export const COL_CODE = () => code('emoji_nft_collection');
export const ITEM_CODE = () => code('emoji_nft_item');
export const RES_CODE = () => code('emoji_resolver_v2');

export const GRAM = (n: number | string) => toNano(n);
export const YEAR = 31536000;
export const GRACE = 7776000;
export const PERMANENT_EXPIRY = 0xffffffff;

// contract constants mirrored for arithmetic in the specs (each one is asserted
// against the chain at least once so a drift is a test failure, not a silent lie)
export const MIN_RAISE_BPS = 500n;
export const BPS_DENOM = 10000n;
export const MIN_AUCTION_START_BID = 150_000_000_000n;   // 150 GRAM
export const BID_EXTENSION = 3600;
export const AUCTION_MIN_DURATION = 21600;
export const AUCTION_MAX_DURATION = 2592000;
export const AUCTION_SETTLE_VALUE = 50_000_000n;
export const AUCTION_OPS_RESERVE = 500_000_000n;
export const RENT_RESERVE_PER_NAME = 1_600_000n;
// R23: R17-10 took this 0.05 -> 0.15 and the mirror never followed.
export const MIN_STORAGE = 150_000_000n;
export const SYNC_VALUE = 12_000_000n;
export const SYNC_RESERVE_TRANSFERS = 16n;
export const COMMIT_MIN_VALUE = 50_000_000n;
export const SWEEP_BOUNTY = 20_000_000n;
export const BID_REFUND_DUST = 10_000_000n;
export const REFUND_DUST = 10_000_000n;
export const PARTNER_BPS_CEIL = 3000;
export const REFERRAL_BPS_CEIL = 2000;
export const REFERRAL_KOL_BPS_CEIL = 3300;
export const MAX_PARTNERS = 4;

export interface EconStack {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: KeyPair;
    registrar: Address;
    collection: Address;
    resolver: Address;
    itemAddr: (nameHash: bigint) => Address;
}

export async function econStack(opts: {
    withCollection?: boolean;
    withResolver?: boolean;
    partners?: { addr: Address; bps: number }[];
    referralBps?: number;
    commitMinDelay?: number;
    commitMaxAge?: number;
    fund?: string;
    now?: number;
} = {}): Promise<EconStack> {
    const bc = await Blockchain.create();
    legacyFees(bc);
    bc.now = opts.now ?? 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('10000000') });
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    const regStorage0 = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address,
            signerPublicKey: signer.publicKey,
            nftCollection: null,
            prices: DEFAULT_PRICES,
            commitMinDelay: opts.commitMinDelay ?? DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: opts.commitMaxAge ?? DEFAULT_COMMIT_MAX_AGE,
            referralBps: opts.referralBps ?? 500,
            partners: opts.partners ?? [],
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: REG_CODE(), data: regStorage0 });

    const colStorage = collectionStorageCell({
        admin: admin.address,
        minter: registrar,
        itemCode: ITEM_CODE(),
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL_CODE(), data: colStorage });

    const resStorage = resolverStorageCell({ admin: admin.address, registrar });
    const resolver = contractAddress(0, { code: RES_CODE(), data: resStorage });

    await bc.sendMessage(internal({
        from: admin.address, to: registrar, value: GRAM(opts.fund ?? '50'),
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: regStorage0 },
    }));
    if (opts.withCollection !== false) {
        await bc.sendMessage(internal({
            from: admin.address, to: collection, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: COL_CODE(), data: colStorage },
        }));
    }
    if (opts.withResolver !== false) {
        await bc.sendMessage(internal({
            from: admin.address, to: resolver, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: resStorage },
        }));
    }
    return { bc, admin, signer, registrar, collection, resolver,
             itemAddr: (h: bigint) => itemAddress(ITEM_CODE(), h, collection) };
}

// ---------------------------------------------------------------------------
// name generation — derived from the FROZEN table, not guessed
// ---------------------------------------------------------------------------
const TABLE = JSON.parse(readFileSync(`${ROOT}wrappers/emoji-table.json`, 'utf-8'));
/** single codepoints that need no VS16, are not skin tones and are not flags */
export const SAFE_CPS: number[] = TABLE.codepoints
    .map((s: string) => parseInt(s.slice(2), 16))
    .filter((c: number) => c >= 0x1f300 && c <= 0x1faff
        && !(c >= 0x1f3fb && c <= 0x1f3ff) && !(c >= 0x1f1e6 && c <= 0x1f1ff));

/** deterministic distinct name of `units` emoji, indexed by `i` */
export function genName(i: number, units = 2): string {
    let s = '';
    let n = i;
    for (let u = 0; u < units; u++) {
        s += String.fromCodePoint(SAFE_CPS[(n + u * 137) % SAFE_CPS.length]);
        n = Math.floor(n / SAFE_CPS.length) + 1;
    }
    return s;
}
export function genSingle(i: number): string {
    return String.fromCodePoint(SAFE_CPS[i % SAFE_CPS.length]);
}

// ---------------------------------------------------------------------------
// seeded PRNG (mulberry32) — every fuzz run prints its seed
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// readers
// ---------------------------------------------------------------------------
export async function getInt(bc: Blockchain, addr: Address, method: string, args: bigint[] = []) {
    const r = await bc.runGetMethod(addr, method, args.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader.readBigNumber();
}
export async function getBool(bc: Blockchain, addr: Address, method: string, args: bigint[] = []) {
    const r = await bc.runGetMethod(addr, method, args.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader.readBoolean();
}
export async function auctionOf(bc: Blockchain, reg: Address, h: bigint) {
    const r = await bc.runGetMethod(reg, 'auctionOf', [{ type: 'int', value: h } as any]);
    const s = r.stackReader;
    const bidder = s.readAddressOpt();
    return { highBidder: bidder, highBid: s.readBigNumber(), startBid: s.readBigNumber(),
             endsAt: Number(s.readBigNumber()), numYears: Number(s.readBigNumber()) };
}
export async function balanceOf(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}

// ---------------------------------------------------------------------------
// result inspection
// ---------------------------------------------------------------------------
export const OP_REJECTED_REFUND = 0x7e3a11c5;
export const OP_OUTBID = 0x557cea20;
export const OP_SWEEP_BOUNTY = 0x5be3a077;

export function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => t.inMessage?.info?.dest instanceof Address
        && (t.inMessage.info.dest as Address).equals(to));
}
/** RejectedRefund reason emitted BY `from` in this result, else undefined */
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
/** total coins delivered to `who` anywhere in the result */
export function received(res: any, who: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if (m.info.dest?.toString() === who.toString()) sum += (m.info as any).value?.coins ?? 0n;
        }
    }
    return sum;
}
/** messages emitted by `from` carrying opcode `op` */
export function msgsWithOp(res: any, from: Address, op: number): { dest: string; value: bigint }[] {
    const out: { dest: string; value: bigint }[] = [];
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== from.hash.toString('hex')) continue;
        for (const m of t.outMessages?.values?.() ?? []) {
            const sl = (m.body as any)?.beginParse?.();
            if (!sl || sl.remainingBits < 32) continue;
            if (sl.preloadUint(32) !== op) continue;
            out.push({ dest: (m.info as any).dest?.toString() ?? '', value: (m.info as any).value?.coins ?? 0n });
        }
    }
    return out;
}
/** total gas fees burnt across every tx in the result */
export function totalFees(res: any): bigint {
    let f = 0n;
    for (const t of res.transactions) f += t.totalFees?.coins ?? 0n;
    return f;
}
export function actionOf(res: any, to: Address) {
    const txs = txsTo(res, to);
    if (!txs.length) return undefined;
    const d = txs[txs.length - 1].description as any;
    return d?.actionPhase;
}
export function abortedOf(res: any, to: Address): boolean | undefined {
    const txs = txsTo(res, to);
    if (!txs.length) return undefined;
    return (txs[txs.length - 1].description as any)?.aborted;
}

export { regNameHash, nameCell, uriSuffixCell };
export const fmt = (v: bigint) => (Number(v) / 1e9).toFixed(9);
