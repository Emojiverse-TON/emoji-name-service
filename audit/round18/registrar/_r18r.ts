// R18 REGISTRAR — evidence rig for the twenty-two registrar fixes (A1..E4).
//
// Everything here drives `contracts/emoji_registrar_v4.tolk` AS BUILT, out of
// `build/emoji_registrar_v4.boc.b64`. Nothing patches, stubs or reimplements the
// contract; the two independent re-implementations that DO live here are
// deliberate and are the point of two of the fixes:
//
//   walkAuctions()      parses the raw c4 `auctions` dictionary and recomputes
//                       what `escrowAndCount` used to return. A1's whole claim is
//                       that the incremental counters equal that walk at every
//                       step, so the walk has to exist somewhere OTHER than the
//                       contract for the claim to be testable.
//   encodeUriSuffix()   already exists in the wrapper; E3's on-chain check is its
//                       inverse, so the corpus test drives one against the other.
//
// The fee schedule comes from tests/_chainfees.ts (R23), so nothing measured
// here can drift from the numbers the rest of the suite pins. See the note above
// `legacyFees` below for which of the two rows this rig installs and why.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, Dictionary, contractAddress, toNano } from '@ton/core';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setAttestationClock, regNameHash, nameCell, uriSuffixCell, signAttestationV2, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell } from '../../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';

export { regNameHash, nameCell, uriSuffixCell, signAttestationV2, ATT_PURPOSE };

// R23 — the pessimistic (pre-2026-04-29) basechain row, asked for by name.
//
// The header above says the fee schedule is "the repo's own mainnet patch (a
// verbatim copy of audit/round17/econ/_e17.ts, itself copied from
// tests/R11Operability.spec.ts section E) so nothing measured here can drift
// from the numbers the rest of the suite pins". That was true of the copying and
// false of the label: all twelve copies installed mainnet's PREVIOUS schedule.
// The single source of truth is now tests/_chainfees.ts, and the twenty-two
// registrar fixes are still evidenced at the expensive row, which is the one
// they should be evidenced at.
import { legacyFees, MAINNET_LEGACY_6X } from '../../../tests/_chainfees';
export { legacyFees, MAINNET_LEGACY_6X };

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

// contract constants mirrored for arithmetic in the specs. Every one is asserted
// against the chain at least once, so a drift is a failure and not a silent lie.
export const MIN_AUCTION_START_BID = GRAM('150');
export const AUCTION_SETTLE_VALUE = GRAM('0.05');
export const AUCTION_OPS_RESERVE = GRAM('0.5');
export const MIN_STORAGE = GRAM('0.15');            // R17-10, was 0.05
export const RENT_RESERVE_PER_NAME = 10_000_000n;   // R22-4, was 8_000_000 (R17-10), was 1_600_000
export const SYNC_VALUE = 12_000_000n;
export const SYNC_RESERVE_TRANSFERS = 16n;
export const COMMIT_MIN_VALUE = GRAM('0.05');
export const SWEEP_BOUNTY = GRAM('0.02');
export const NAMES_SOFT_CAP = 32000;
export const MIN_RAISE_BPS = 500n;
export const BPS_DENOM = 10000n;

export const ERR = {
    notAdmin: 401, badSignature: 402, badYears: 404, nameTaken: 405, insufficient: 406,
    nameNotFound: 407, badPriceBound: 410, badEmojiCount: 412, badCommitTiming: 416,
    zeroAddress: 422, sigExpired: 425, auctionLive: 431, nameUnavailable: 434,
    badPolicyHash: 466, badAdminTimelock: 421, badPartnerWc: 461, unknownOp: 465,
    nameNotUtf8: 457, badContent: 460, withdrawExceedsFree: 449, noAuction: 429,
    // R18
    selfReference: 467, badBody: 468, abortRefundShort: 469, badDnsLength: 470,
    badVariationSelector: 471, contentNotBound: 472, expiryOverflow: 473,
    badSyncNonce: 474, priceBelowRenewal: 475, wrongFeeDestination: 476,
};

export interface Stack {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: KeyPair;
    registrar: Address;
    collection: Address;
    resolver: Address;
    itemAddr: (nameHash: bigint) => Address;
}

export async function deployStack(opts: {
    withCollection?: boolean;
    withResolver?: boolean;
    fund?: string;
    now?: number;
    /** R23: install the PESSIMISTIC 6x row (default). `false` leaves the sandbox
     *  zerostate, which is the LIVE mainnet row. */
    legacy?: boolean;
} = {}): Promise<Stack> {
    const bc = await Blockchain.create();
    bc.now = opts.now ?? 1800000000;
    if (opts.legacy !== false) legacyFees(bc);
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    const regStorage = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address,
            signerPublicKey: signer.publicKey,
            nftCollection: null,
            prices: DEFAULT_PRICES,
            commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
            referralBps: 500,
            partners: [],
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: REG_CODE(), data: regStorage });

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
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: regStorage },
    }));
    if (opts.withCollection !== false) {
        await bc.sendMessage(internal({
            from: admin.address, to: collection, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: COL_CODE(), data: colStorage },
        }));
    }
    if (opts.withResolver) {
        await bc.sendMessage(internal({
            from: admin.address, to: resolver, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: resStorage },
        }));
    }
    return { bc, admin, signer, registrar, collection, resolver,
             itemAddr: (h: bigint) => itemAddress(ITEM_CODE(), h, collection) };
}

// ---------------------------------------------------------------------------
// reading the chain
// ---------------------------------------------------------------------------
export const OP_REJECTED_REFUND = 0x7e3a11c5;
export const OP_OUTBID = 0x557cea20;

export function exitOf(res: any, to: Address): number | undefined {
    let out: number | undefined;
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() === to.toString()) {
            out = (t.description as any)?.computePhase?.exitCode;
        }
    }
    return out;
}

/** The R8-12 world: "was this refused, and why", regardless of mechanism. */
export function refusal(r: { transactions: any[] }, contract: Address): number | undefined {
    for (const t of r.transactions) {
        if ((t as any).address?.toString(16).padStart(64, '0') !== contract.hash.toString('hex')) continue;
        for (const m of ((t as any).outMessages?.values?.() ?? [])) {
            const sl = ((m as any).body as Cell)?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== OP_REJECTED_REFUND) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return exitOf(r, contract);
}

/** Full transaction shape for a tx delivered to `to` — the R17-35 evidence. */
export function phaseOf(res: any, to: Address) {
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() !== to.toString()) continue;
        const d: any = t.description;
        return {
            exit: d?.computePhase?.exitCode,
            aborted: !!d?.aborted,
            actionSuccess: d?.actionPhase?.success,
            actionCode: d?.actionPhase?.resultCode,
            skipped: d?.actionPhase?.skippedActions ?? 0,
            outMsgs: d?.actionPhase?.totalActions ?? 0,
        };
    }
    return undefined;
}

export function totalReceived(res: any, who: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if (m.info.dest?.toString() === who.toString()) sum += (m.info as any).value?.coins ?? 0n;
        }
    }
    return sum;
}

export function bounced(res: any, to: Address): boolean {
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if (m.info.dest?.toString() === to.toString() && (m.info as any).bounced) return true;
        }
    }
    return false;
}

export async function balanceOf(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}

export async function getInt(bc: Blockchain, a: Address, method: string, args: any[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, method, args as any);
    return r.stackReader.readBigNumber();
}

/** A get method that may legitimately blow the 1M-gas read limit. */
export async function tryGetInt(bc: Blockchain, a: Address, method: string,
                                args: any[] = []): Promise<{ ok: boolean; value?: bigint; gas?: number; err?: string }> {
    try {
        const r = await bc.runGetMethod(a, method, args as any);
        if (r.exitCode !== 0 && r.exitCode !== 1) return { ok: false, err: `exit ${r.exitCode}`, gas: Number(r.gasUsed) };
        return { ok: true, value: r.stackReader.readBigNumber(), gas: Number(r.gasUsed) };
    } catch (e: any) {
        return { ok: false, err: e.message };
    }
}

// ---------------------------------------------------------------------------
// A1: the INDEPENDENT auction walk. This is the deleted `escrowAndCount`,
// reimplemented off chain against the raw c4 dictionary, so "the counter equals
// the walk" is a claim about two different implementations rather than a
// tautology.
// ---------------------------------------------------------------------------
const auctionValue = {
    serialize: () => { throw new Error('read-only'); },
    parse: (src: any) => {
        // R24-6: `listedAt` is the struct's FIRST field now. Reading it out of
        // order made `loadMaybeAddress` see the top of a uint32 and throw
        // "Invalid address" — which is the right failure for a layout change and
        // exactly why this parser asserts the whole root below.
        const listedAt = src.loadUint(32);
        const highBidder = src.loadMaybeAddress();
        const highBid = src.loadCoins();
        const startBid = src.loadCoins();
        const duration = src.loadUint(32);
        const endsAt = src.loadUint(32);
        const numYears = src.loadUint(16);
        const emojiCount = src.loadUint(16);
        // R24-7: `const policyHash = src.loadUintBig(256)` was here. R24-2 orphaned
        // the field (nothing read it after the settle-time policy comparison was
        // removed) and R24-7 deleted it, which is what buys the 1023-bit leaf the
        // room R24-6's `listedAt` needs. Reading 256 bits that are not there walks
        // straight into `content`'s ref boundary and underflows, so the removal is
        // load-bearing for this parser, not cosmetic.
        const content = src.loadRef();
        // R20-7: the snapshotted rawName. It was never read here, but leaving the
        // ref unconsumed makes any future "did the value parse fully" check lie.
        const label = src.remainingRefs > 0 ? src.loadRef() : null;
        return { listedAt, highBidder, highBid, startBid, duration, endsAt, numYears,
                 emojiCount, content, label };
    },
};

/**
 * Parse the registrar's c4 root and walk `auctions` the way the contract used to.
 *
 * The root layout is asserted here on purpose: if the storage struct changes
 * again, this throws rather than silently reporting zeroes.
 */
export async function readRoot(bc: Blockchain, reg: Address) {
    const st = (await bc.getContract(reg)).accountState as any;
    const c4: Cell = st.state.data;
    const s = c4.beginParse();
    s.loadAddress();                                  // admin
    const pendingAdmin = s.loadMaybeAddress();        // pendingAdmin
    s.loadUint(32);                                   // pendingAdminAt
    const adminTimelock = s.loadUint(32);
    s.loadUint(32); s.loadUint(32);                   // pendingTimelock, pendingTimelockAt
    const config = s.loadRef();
    const auctions = s.loadDict(Dictionary.Keys.BigUint(256), auctionValue as any);
    const aux = s.loadRef();
    const totalNames = s.loadUint(32);
    const totalRevenue = s.loadUintBig(128);
    const totalRegistrations = s.loadUint(32);
    const totalRenewals = s.loadUint(32);
    const escrowedTotal = s.loadUintBig(64);          // R17-6
    const liveLots = s.loadUint(32);                  // R17-6
    // `names` is taken as a raw Maybe^Cell: NameRecord values are INLINE, so any
    // @ton/core value parser would try to read a ref that is not there. Nothing
    // here needs the contents — `totalNames` is a field two lines up.
    const names = s.loadMaybeRef();
    if (s.remainingBits !== 0 || s.remainingRefs !== 0) {
        throw new Error(`c4 root not fully consumed: ${s.remainingBits} bits / ${s.remainingRefs} refs left`);
    }
    return { c4, bits: c4.bits.length, refs: c4.refs.length, pendingAdmin, adminTimelock,
             config, auctions, aux, totalNames, totalRevenue, totalRegistrations,
             totalRenewals, escrowedTotal, liveLots, names };
}

/** The deleted `escrowAndCount`, off chain. */
export async function walkAuctions(bc: Blockchain, reg: Address): Promise<{ escrowed: bigint; lots: number }> {
    const { auctions } = await readRoot(bc, reg);
    let escrowed = 0n;
    let lots = 0;
    for (const k of auctions.keys()) {
        const a: any = auctions.get(k);
        if (a.highBidder) escrowed += a.highBid;
        lots += 1;
    }
    return { escrowed, lots };
}

// ---------------------------------------------------------------------------
// names
// ---------------------------------------------------------------------------
const POOL = ['\u{1F680}', '\u{1F319}', '\u{1F31F}', '\u{1F984}', '\u{1F438}', '\u{1F436}',
              '\u{1F431}', '\u{1F98A}', '\u{1F451}', '\u{1F3A8}', '\u{1F3AD}', '\u{1F525}',
              '\u{1F3AF}', '\u{1F381}', '\u{1F48E}', '\u{1F3C6}', '\u{1F308}', '\u{1F30D}'];

/** Deterministic distinct 2-emoji name #i. 18*18 = 324 available. */
export function genName(i: number): string {
    return POOL[i % POOL.length] + POOL[Math.floor(i / POOL.length) % POOL.length];
}
/** Deterministic distinct SINGLE (auction/AdminMint only). 96 available. */
export function genSingle(i: number): string {
    const base = 0x1F400 + (i % 0x60);
    return String.fromCodePoint(base);
}

/**
 * Deterministic distinct 3-emoji AUCTION LOT name — 18^3 = 5,832 available, which
 * is what the 400-lot ceiling tests need. Singles run out at 96. Auctions are not
 * singles-only (StartAuction takes emojiCount 1..7); the singles POLICY is about
 * what the public may register, and every lot here is admin-listed either way.
 */
export const LOT_UNITS = 3;
export function genLotName(i: number): string {
    return POOL[i % POOL.length]
         + POOL[Math.floor(i / POOL.length) % POOL.length]
         + POOL[Math.floor(i / (POOL.length * POOL.length)) % POOL.length];
}

export function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export const sigUntil = (bc: Blockchain) => (bc.now as number) + 1800;
