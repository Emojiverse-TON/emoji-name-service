// Wrapper for emoji_registrar_v2.tolk — patched registrar (NFT + multi-resolver
// + bounded pricing + reserved/premium singles + content attestation).
import { Address, beginCell, Cell, Dictionary, DictionaryValue } from '@ton/core';
import { sign, signVerify } from '@ton/crypto';
import { createHash } from 'crypto';

export const RegV4Op = {
    commit: 0x00000010,
    reveal: 0x00000011,
    renew: 0x00000002,
    withdrawFees: 0x00000004,
    updateSigner: 0x00000005,
    applySigner: 0x00000006,      // V7-30
    cancelSigner: 0x00000007,     // V7-30
    setNftCollection: 0x0000000a,
    // R24-4: the collection acknowledging that it is the staged pointer. Same
    // opcode as the collection's own egress `ConfirmNftCollection` — one shape,
    // two directions.
    confirmNftCollection: 0x0000002a,
    // R24-4b: retract a staged pointer. Admin-only, unlike the promote above —
    // the promote is authorised by the staging and must be sendable by the
    // target, the retraction is an ordinary admin decision.
    cancelNftCollection: 0x0000002b,
    addResolver: 0x0000000b,
    removeResolver: 0x0000000c,
    setFirstYearPrice: 0x0000000d,
    setFeeDestination: 0x0000000e,
    setCommitTiming: 0x0000000f,
    initiateAdminTransfer: 0x00000020,
    acceptAdminTransfer: 0x00000021,
    cancelAdminTransfer: 0x00000022,
    setAdminTimelock: 0x00000023,
    setReferralBps: 0x00000024,
    setReferrerRate: 0x00000025,
    removeReferrerRate: 0x00000026,
    sweepCommitment: 0x00000027,
    pushTerm: 0x00000028,
    adoptItem: 0x00000029,        // R14-3
    startAuction: 0x00000040,
    placeBid: 0x00000041,
    settleAuction: 0x00000042,
    cancelAuction: 0x00000043,
    adminMint: 0x00000044,
    setPartner: 0x0000004a,
    removePartner: 0x0000004d,
    makePermanent: 0x0000004b,
    setPermanentPrice: 0x0000004c,
    lockPrices: 0x0000004e,
    adminImport: 0x00000045,
    lockImports: 0x0000004f,
    setNormalizationPolicy: 0x00000048,
    lockNormalizationPolicy: 0x00000049,
} as const;


export function regNameHash(normalizedEmoji: string): bigint {
    return BigInt('0x' + createHash('sha256').update(Buffer.from(normalizedEmoji, 'utf-8')).digest('hex'));
}

/**
 * Raw UTF-8 name bytes with NO prefix, so the contract's `slice.bitsHash()`
 * (SHA256U over data bits) equals `regNameHash(name)`. Required by every
 * issuance path so the chain can verify the bytes and reject skin tones.
 */
export function nameCell(name: string): Cell {
    return beginCell().storeBuffer(Buffer.from(name, 'utf-8')).endCell();
}

/**
 * TEP-64 ContentData chunk: a 0x00 snake tag followed by the bytes. Correct for
 * a VALUE inside an onchain content dictionary. WRONG for anything that ends up
 * concatenated into a URI — see `uriSuffixCell`.
 *
 * R15 cleanup: named `snakeCell` until now, colliding with the DIFFERENTLY
 * ENCODED `snakeCell` in wrappers/EmojiNft.ts. That collision is what caused
 * V7-31 below; the name no longer permits it.
 */
export function tep64ValueCell(s: string): Cell {
    return beginCell().storeUint(0, 8).storeBuffer(Buffer.from(s, 'utf-8')).endCell();
}

/**
 * V7-31. The per-item URI SUFFIX — what the collection concatenates onto
 * `commonContent` inside `get_nft_content`.
 *
 * Two different exported functions were both called `snakeCell` (this file's
 * prepended 0x00, wrappers/EmojiNft.ts's did not) and every issuance path was
 * passing THIS one as the item's individual content. The minted URI therefore read
 *
 *     "\u0000https://emojiverse.example/item/\u0000🚀🌙"
 *
 * — a NUL at the front and another in the middle of the path. No marketplace can
 * fetch that, and it is baked into the item at mint time. The single test that
 * covered `get_nft_content` built BOTH halves with the NFT-layer builder and so
 * never saw it.
 *
 * R20-6 (LAUNCH BLOCKER, and the last moment it can be fixed). THE SUFFIX IS
 * NOW FULLY PERCENT-ENCODED, ACROSS A TEP-64 SNAKE CHAIN.
 *
 * What used to stand here was: "the suffix is the name's RAW UTF-8 bytes …
 * percent-encoding it on chain would treble the length and blow the 127-byte
 * cell at the 7-emoji tier. The FRONT END percent-encodes when it builds the
 * fetch URL — which is what every HTTP client does automatically anyway."
 *
 * Both halves were true and the conclusion was still wrong.
 *
 *   1. TEP-64 §"Off-chain content layout" says the URI "is encoded as ASCII".
 *      R19/T2 measured 8 of the 40 bytes of a `🚀🌙` item's URI at >= 0x80. A
 *      permissive fetcher repairs that; a strict one (or a CDN, or a signed-URL
 *      gateway that hashes the path before the WHATWG parser touches it) does
 *      not — and THE SUFFIX IS IMMUTABLE PER ITEM. There is no edit op, on any
 *      path, for any principal. A name minted with a non-ASCII URI is a name
 *      whose metadata is broken on that reader forever.
 *
 *   2. The cell ceiling is real and the old note measured it correctly — but a
 *      cell was never the bound. TEP-64's snake format is a REF CHAIN, and
 *      `get_nft_content` already returns the individual content as a ref off the
 *      root, so a chained suffix decodes on every standard snake reader with no
 *      client change. Measured over the frozen 2,055-unit table: the worst
 *      registrable name is three tag-sequence flags (🏴󠁧󠁢󠁥󠁮󠁧󠁿🏴󠁧󠁢󠁳󠁣󠁴󠁿🏴󠁧󠁢󠁷󠁬󠁳󠁿, 84 raw bytes,
 *      inside MAX_NAME_BYTES 110) at 252 encoded bytes, and the theoretical
 *      ceiling at 110 raw bytes is 330. Three cells (381 bytes) covers both.
 *
 * ONLY BYTES >= 0x80 ARE ADDED TO THE RULE, which is the minimum that satisfies
 * the standard and nothing more. `0-9` and `*` — the only other ASCII R9-2
 * leaves reachable in a name — are legal in a path segment and stay readable, so
 * `1️⃣2️⃣` still shows its digits in the URI. `#` and `?` keep their own encoding
 * for the structural reason below, which has nothing to do with ASCII-ness.
 *
 * R9-3 — TWO BYTES WERE ALREADY THE EXCEPTION, FOR A DIFFERENT REASON.
 *
 * A client escaping non-ASCII is automatic; a client "escaping" `#` is not,
 * because `#` is not an unsafe character to be escaped — it is a STRUCTURAL
 * DELIMITER that opens the fragment, and `?` opens the query. Neither reaches
 * the origin as part of the path:
 *
 *     🚀#️⃣  ->  https://emojiverse.xyz/item/🚀#️⃣  ->  origin sees /item/🚀
 *
 * That is not a 404, it is a metadata collision with a different real name. `#`
 * is reachable because it is the RGI keycap base for `#️⃣`.
 *
 * So this function percent-encodes those two as well, and the registrar refuses
 * them raw (`assertUriSuffix`, ERR_BAD_CONTENT) so no other code path can put an
 * unencoded one on chain. They would now be caught by the >= 0x80 rule only if
 * they were non-ASCII, and they are not — this clause is load-bearing on its own.
 *
 * Everything else is left alone deliberately: after R9-2 the only ASCII a name
 * can contain is `0-9`, `#` and `*`.
 */
export function uriSuffixCell(name: string): Cell {
    return uriSuffixCellFromBytes(encodeUriSuffix(name));
}

/** A cell holds 1023 bits; a byte-aligned payload therefore caps at 127 bytes. */
export const URI_BYTES_PER_CELL = 127;
/**
 * 330 bytes is `MAX_NAME_BYTES` (110) fully encoded, so three cells is the whole
 * reachable space and a fourth is unreachable rather than merely unused. The
 * on-chain `checkName` oracle asserts the same ceiling in bits, so a name whose
 * suffix could not be built is refused BEFORE the user pays for a Commit.
 *
 * R24-3: the cap moved 111 -> 110 (the TEP-81 budget forgot the leading self
 * byte), which only makes the fourth cell more unreachable. Three still covers it.
 */
export const URI_MAX_CELLS = 3;

/**
 * R24-3. THE TEP-81 NAME-BYTE CEILING, MIRRORED FROM THE CONTRACT.
 *
 * `MAX_NAME_BYTES` in emoji_registrar_v4.tolk. The old derivation was
 * `127 - len("ton\0emojiverse\0") - len("\0") = 111` and forgot the LEADING self
 * byte every root-walking client prepends, so the real budget is
 * `1 + 4 + 11 + N + 1 <= 127`, i.e. `N <= 110`. A 111-byte name was registrable,
 * mintable and permanently unresolvable — tonweb throws `BitString overflow`
 * building the query before anything is sent.
 */
export const MAX_NAME_BYTES = 110;

/**
 * Chain a byte string into TEP-64 snake cells: 127 bytes per cell, the tail in a
 * ref. A single-cell suffix is byte-identical to what this function produced
 * before R20-6, so short names are unchanged on the wire.
 */
export function uriSuffixCellFromBytes(bytes: Buffer): Cell {
    if (bytes.length > URI_BYTES_PER_CELL * URI_MAX_CELLS) {
        throw new Error(
            `URI suffix is ${bytes.length} bytes, over the ${URI_BYTES_PER_CELL * URI_MAX_CELLS}-byte `
            + `(${URI_MAX_CELLS}-cell) ceiling the chain enforces. checkName() refuses this name.`);
    }
    const chunks: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += URI_BYTES_PER_CELL) {
        chunks.push(bytes.subarray(i, i + URI_BYTES_PER_CELL));
    }
    if (chunks.length === 0) chunks.push(Buffer.alloc(0));
    let cell = beginCell().storeBuffer(chunks[chunks.length - 1]).endCell();
    for (let i = chunks.length - 2; i >= 0; i--) {
        cell = beginCell().storeBuffer(chunks[i]).storeRef(cell).endCell();
    }
    return cell;
}

/** Read a snake-chained suffix cell back into its bytes. Inverse of the above. */
export function uriSuffixBytes(content: Cell): Buffer {
    const parts: Buffer[] = [];
    let c: Cell | null = content;
    while (c) {
        const s = c.beginParse();
        parts.push(s.loadBuffer(s.remainingBits / 8));
        c = s.remainingRefs > 0 ? s.loadRef() : null;
    }
    return Buffer.concat(parts);
}

/**
 * The bytes that go on chain for `name`. Exported because the Vercel `/item/`
 * route has to perform the inverse, and the two must not drift — see
 * `docs/VERCEL_NFT_PIPELINE.md` and `tests/R9UriIntegrity.spec.ts`.
 *
 * R20-6: every byte >= 0x80 is now percent-encoded too, so the result is ASCII
 * by construction. Mirrored byte-for-byte on chain by `checkContentBindsName`.
 */
export function encodeUriSuffix(name: string): Buffer {
    const out: number[] = [];
    for (const b of Buffer.from(name, 'utf-8')) {
        if (b === 0x23 || b === 0x3f || b >= 0x80) {   // '#', '?', and all non-ASCII
            out.push(0x25, ...Buffer.from(b.toString(16).toUpperCase().padStart(2, '0'), 'ascii'));
        } else {
            out.push(b);
        }
    }
    return Buffer.from(out);
}

/**
 * Inverse of `encodeUriSuffix`. What the metadata route must do to the path.
 *
 * R20-6: decoding is now per-BYTE and then UTF-8, not per-character. `%F0%9F%9A%80`
 * is one codepoint spread over four escapes, so `decodeURIComponent`'s semantics
 * are the right ones and a `replace()` pair is not. Implemented by hand rather
 * than with `decodeURIComponent` so a malformed on-chain suffix returns bytes
 * instead of throwing URIError inside a metadata route.
 */
export function decodeUriSuffix(suffix: string): string {
    const parts: Buffer[] = [];
    let lit = 0;                                  // start of the current literal run
    for (let i = 0; i < suffix.length; i++) {
        if (suffix[i] !== '%' || !/^[0-9a-fA-F]{2}$/.test(suffix.slice(i + 1, i + 3))) continue;
        if (i > lit) parts.push(Buffer.from(suffix.slice(lit, i), 'utf-8'));
        parts.push(Buffer.from([parseInt(suffix.slice(i + 1, i + 3), 16)]));
        i += 2;
        lit = i + 1;
    }
    // The literal runs are sliced whole and encoded whole, NOT character by
    // character. Iterating a JS string per index yields UTF-16 CODE UNITS, so a
    // lone high surrogate goes through `Buffer.from(_, 'utf-8')` as U+FFFD and
    // every astral emoji in an already-decoded input comes back as `\ufffd\ufffd`.
    // Caught by tests/R9UriIntegrity.spec.ts, which decodes twice by design
    // (once for the client's own escaping, once for ours) and so hits exactly
    // that input.
    if (suffix.length > lit) parts.push(Buffer.from(suffix.slice(lit), 'utf-8'));
    return Buffer.concat(parts).toString('utf-8');
}

// PriceConfig cell (5 x uint64)
/** No p1: singles are never publicly registered (auction / AdminMint only). */
export interface Prices { p2: bigint; p3: bigint; p4: bigint; p5: bigint; p67: bigint; }
/** Launch schedule — every value sits inside the contract's hardcoded bounds. */
export const DEFAULT_PRICES: Prices = {
    p2: 20000000000n,   // 20   GRAM  Legendary  (bounds 5     – 80)
    p3: 15000000000n,   // 15   GRAM  Epic       (bounds 3.75  – 60)
    p4:  5000000000n,   //  5   GRAM  Rare       (bounds 1.25  – 20)
    p5:  3000000000n,   //  3   GRAM  Uncommon   (bounds 0.75  – 12)
    p67: 1500000000n,   //  1.5 GRAM  Common     (bounds 0.375 –  6)
};

/** Immutable renewal schedule, mirrored for the front end. No setter exists. */
export const RENEWAL_PRICES: Record<number, bigint> = {
    1: 50000000000n, 2: 10000000000n, 3: 7500000000n,
    4:  3000000000n, 5:  1500000000n, 6: 750000000n, 7: 750000000n,
};
export const TIER_NAMES: Record<number, string> = {
    1: 'Mythic', 2: 'Legendary', 3: 'Epic', 4: 'Rare', 5: 'Uncommon', 6: 'Common', 7: 'Common',
};
/** Immutable reserve on every singles lot. Admin may go higher, never lower. */
export const MIN_AUCTION_START_BID = 150000000000n;   // 150 GRAM
/**
 * Params cell: the §5.1 normalization commitment rides here alongside prices,
 * because Config already spends all four of its cell refs.
 */
export const DEFAULT_PERMANENT_PRICE = 1000000000000n;   // 1,000 GRAM
export function pricesCell(p: Prices, policyHash: bigint = 0n, policyLocked = false,
                           partners: { addr: Address; bps: number }[] = [],
                           permanentPrice: bigint = DEFAULT_PERMANENT_PRICE,
                           pricesLocked = false, importsLocked = false): Cell {
    const PartnerValue: DictionaryValue<{ addr: Address; bps: number }> = {
        serialize: (src, b) => { b.storeAddress(src.addr); b.storeUint(src.bps, 16); },
        parse: (src) => ({ addr: src.loadAddress(), bps: src.loadUint(16) }),
    };
    const pd = Dictionary.empty(Dictionary.Keys.BigUint(256), PartnerValue);
    for (const p of partners) pd.set(BigInt('0x' + p.addr.hash.toString('hex')), p);
    return beginCell()
        .storeUint(policyHash, 256)
        .storeBit(policyLocked)
        .storeDict(pd)
        .storeUint(permanentPrice, 64)
        .storeBit(pricesLocked)
        .storeBit(importsLocked)
        .storeUint(p.p2, 64).storeUint(p.p3, 64)
        .storeUint(p.p4, 64).storeUint(p.p5, 64).storeUint(p.p67, 64)
        .endCell();
}

// Config cell: feeDestination, signerPublicKey, nftCollection?, prices ref, reservationNote
export interface ConfigInit {
    feeDestination: Address;
    signerPublicKey: Buffer;   // 32 bytes
    nftCollection: Address | null;
    prices: Prices;
    commitMinDelay: number;
    commitMaxAge: number;
    referralBps?: number;      // default 5% if omitted
    normalizationPolicyHash?: bigint;   // §5.1 spec hash (0 = not yet published)
    partners?: { addr: Address; bps: number }[];   // up to 4, combined <= 30%
    permanentPrice?: bigint;            // default 1,000 GRAM
    referrerRates?: { referrer: Address; bps: number }[]; // KOL overrides
    resolvers?: Address[];      // v4: resolver set lives in Config
}
export const DEFAULT_COMMIT_MIN_DELAY = 60;
export const DEFAULT_COMMIT_MAX_AGE = 86400;
export const DEFAULT_REFERRAL_BPS = 500;   // 5%
export function configCell(c: ConfigInit): Cell {
    const b = beginCell()
        .storeAddress(c.feeDestination)
        .storeUint(BigInt('0x' + c.signerPublicKey.toString('hex')), 256)
        .storeAddress(c.nftCollection);   // null -> "00" (Tolk address? / STOPTSTDADDR)
    b.storeRef(pricesCell(c.prices, c.normalizationPolicyHash ?? 0n, false,
                          c.partners ?? [],
                          c.permanentPrice ?? DEFAULT_PERMANENT_PRICE));
    b.storeUint(c.commitMinDelay, 32);
    b.storeUint(c.commitMaxAge, 32);
    b.storeUint(c.referralBps ?? DEFAULT_REFERRAL_BPS, 16);
    const rates = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Uint(16));
    for (const r of c.referrerRates ?? []) {
        rates.set(BigInt('0x' + r.referrer.hash.toString('hex')), r.bps);
    }
    b.storeDict(rates);
    // v4: resolvers live in Config (root hit TON's 4-ref limit)
    const resolvers = Dictionary.empty(Dictionary.Keys.BigUint(256), AddressValue);
    for (const r of c.resolvers ?? []) {
        resolvers.set(BigInt('0x' + r.hash.toString('hex')), r);
    }
    b.storeDict(resolvers);
    return b.endCell();
}

// resolvers map value = address
const AddressValue: DictionaryValue<Address> = {
    serialize: (src, builder) => builder.storeAddress(src),
    parse: (src) => src.loadAddress(),
};

export const DEFAULT_ADMIN_TIMELOCK = 172800; // 48h
export { MAX_EMOJI_COUNT } from './normalization';   // fixed at deploy; no setter exists
/** Standard drop lot: 36-hour base window, measured from the FIRST bid. */
export const DEFAULT_AUCTION_DURATION = 86400;    // 24 hours
/** Every bid guarantees at least this much more bidding time (soft close). */
export const BID_EXTENSION = 3600;                // 1 hour
export interface RegistrarV2Config {
    admin: Address;
    config: ConfigInit;
    resolvers?: Address[];         // initial resolver set
    adminTimelock?: number;        // default 48h
}

/**
 * R17-11 (MEDIUM). The TOB-MSIG-1 shape: a governance parameter bounded by its
 * setter and unbounded by its constructor. `SetAdminTimelock` refuses anything
 * above 30 days; this builder wrote a raw uint32, so a genesis 4,000,000,000
 * deployed happily and then the ONLY repair op died with an arithmetic exit 5
 * (`nowTime + adminTimelock` overflows uint32 in `pendingTimelockAt`) — admin
 * rotation permanently bricked, with no SETCODE to undo it.
 *
 * REFUSE rather than silently clamp. A deploy tool that quietly rewrites the
 * operator's number produces a contract that does not match the config file the
 * runbook archived; `assertDeployableCollection` already states the governing
 * premise — the constructor must not accept what the setter refuses — and a
 * refusal is how the collection wrapper enforces it.
 */
export const ADMIN_TIMELOCK_CEIL = 2592000;   // 30 days — mirrors the contract constant

export function registrarV2StorageCell(cfg: RegistrarV2Config): Cell {
    const timelock = cfg.adminTimelock ?? DEFAULT_ADMIN_TIMELOCK;
    if (timelock < 0 || timelock > ADMIN_TIMELOCK_CEIL) {
        throw new Error(
            `R17-11: genesis adminTimelock ${timelock} is outside [0, ${ADMIN_TIMELOCK_CEIL}] — ` +
            `SetAdminTimelock would refuse it (421), and above ~4.2e9 the repair itself exits 5`);
    }
    return beginCell()
        .storeAddress(cfg.admin)
        .storeAddress(null)              // pendingAdmin = none (address? -> "00")
        .storeUint(0, 32)                // pendingAdminAt
        .storeUint(timelock, 32)
        .storeUint(0, 32)                // V7-19b pendingTimelock (none staged)
        .storeUint(0, 32)                // V7-19b pendingTimelockAt (0 = none)
        .storeRef(configCell({ ...cfg.config, resolvers: cfg.resolvers }))
        .storeDict(null)                 // auctions (empty)
        // aux is a REF cell holding
        // { commitments, pendingSigner, pendingSignerAt, pendingNftCollection,
        //   liveCommitments }
        //
        // R24-4 / R24-5 appended the last two. The struct is loaded eagerly, so a
        // genesis aux cell missing them underflows on the FIRST `auxData()` — i.e.
        // on the first Commit — rather than degrading; the two zero-value tails
        // below are not optional padding.
        .storeRef(beginCell()
            .storeDict(null)
            .storeUint(0, 256)           // V7-30 pendingSigner (none staged)
            .storeUint(0, 32)            // V7-30 pendingSignerAt (0 = none)
            .storeAddress(null)          // R24-4 pendingNftCollection (none staged)
            .storeUint(0, 32)            // R24-5 liveCommitments (none live)
            .endCell())
        .storeUint(0, 32)                // totalNames
        .storeUint(0, 128)               // totalRevenue
        .storeUint(0, 32)                // totalRegistrations
        .storeUint(0, 32)                // totalRenewals
        // R17-6: the two incremental auction counters that replaced `escrowAndCount`'s
        // unbounded walk. Fixed widths (uint64 + uint32 = 96 bits) so the c4 root
        // stays a fixed-size budget: 719/1023 at deploy, 984 with a pending admin.
        .storeUint(0, 64)                // escrowedTotal (no lots at genesis)
        .storeUint(0, 32)                // liveLots
        .storeDict(null)                 // names (empty)
        .endCell();
}

// --- attestation: H(nameHash || emojiCount || contentHash) ---
/**
 * V7-29. MUST mirror `attestationHash` in emoji_registrar_v4.tolk exactly.
 *
 * The domain cell binds the attestation to ONE registrar and ONE published
 * normalization policy. Omit either and a harvested signature is valid on every
 * deployment that shares the signer key (testnet, staging, a v5 successor, a
 * fork), and survives a policy change the admin has already locked in.
 *
 * The signer MUST read `normalizationPolicy()` from the registrar it is signing
 * for rather than caching it — a policy change invalidates every outstanding
 * attestation, which is the point.
 */
export const ATTESTATION_DOMAIN = 0x454e5303; // "ENS\x03" — R24-1 bumped from
                                              // 0x454E5301, so every signature
                                              // issued under the unbound preimage
                                              // is dead on arrival rather than
                                              // silently mis-scoped.

/**
 * R14-1 (HIGH, exploitable). WHICH DOOR THIS SIGNATURE OPENS.
 *
 * Before this existed, `Reveal`, `StartAuction`, `AdminMint` and `AdminImport`
 * verified the IDENTICAL preimage, so one signature was valid at all four.
 * Measured: an AdminImport attestation replayed verbatim in a public Reveal was
 * accepted (exit 0) and issued the name to the replayer.
 *
 * It needs no key leak. AdminImport attestations are necessarily produced in
 * bulk for the whole registry and handed to a migration script, so anyone who
 * sees one — a log line, a job queue, a CI artifact — could spend it on the
 * public path and take the migrant's name for the list price.
 *
 * THE SIGNER MUST SELECT THE RIGHT PURPOSE. Signing every request as `reveal`
 * because that is the default reintroduces the whole finding for the three admin
 * paths: those signatures simply stop working there, which fails safe, but a
 * signer that then "fixes" it by moving to a single shared purpose has undone the
 * fix. One purpose per op, always.
 */
export const ATT_PURPOSE = {
    reveal: 1,
    startAuction: 2,
    adminMint: 3,
    adminImport: 4,
} as const;

/**
 * R24-1 (HIGH). THE ATTESTATION NOW BINDS THE PAYER.
 *
 * Before this, the preimage named a name, a door and a ruleset — but not a
 * spender, which made it a BEARER CREDENTIAL. A failed `Reveal` publishes
 * `rawName`, `nameHash`, `content` and the full 512-bit signature on chain in
 * the clear, and roughly fifteen refund paths reach that state without consuming
 * the signature (406, 414, 415, 405, 428, 434 …). Anyone watching could submit
 * their OWN `Reveal` under their OWN aged commitment with the harvested
 * signature and take the name. Commit-reveal did not stop it: the commitment
 * proves "this sender reserved this name", never "the signer approved this name
 * FOR this sender".
 *
 * `boundSender` is the PAYER — the address in `in.senderAddress` on the message
 * that spends the signature — and is REQUIRED on purpose. An optional binding is
 * an unset field that silently means no protection, and (here, off chain) an
 * optional parameter would let every call site keep compiling while emitting the
 * old-format signature, which fails at runtime with an unexplained 402.
 *
 * THE PAYER, NOT THE RECIPIENT. `parties.newOwner` stays UNSIGNED so gifting
 * still works (pay from A, deliver to B), and `StartAuction` attests a lot whose
 * eventual owner is a bidder who does not exist yet — a recipient-binding is not
 * implementable uniformly across the four doors, a sender-binding is.
 *
 * ENCODING. `storeAddress` writes `addr_std$10 anycast:nothing workchain:int8
 * address:bits256` — 267 bits, byte-identical for raw `0:…`, `EQ…` and `UQ…`
 * forms (the bounceable flag lives only in the base64 wrapper, never in
 * `MsgAddressInt`), and it binds the WORKCHAIN, which a bare 256-bit account
 * hash would not. The binding is HASHED, NEVER TRANSMITTED — no message body
 * changed, `BODY_REVEAL` is still 704 bits. The domain cell goes 563 -> 830 bits
 * of 1023; the outer preimage cell stays 592 bits + 1 ref.
 */
export function attestationHashV2(nameHash: bigint, emojiCount: number, content: Cell,
                                  sigValidUntil: number, registrar: Address,
                                  boundSender: Address,
                                  policyHash: bigint = 0n,
                                  purpose: number = ATT_PURPOSE.reveal): Buffer {
    const domain = beginCell()
        .storeUint(ATTESTATION_DOMAIN, 32)
        .storeAddress(registrar)
        .storeUint(policyHash, 256)
        // R14-1: in the DOMAIN cell, next to the registrar address, because it
        // answers the same question at a finer scale — which deployment, and now
        // which door within it.
        .storeUint(purpose, 8)
        // R24-1: the spender, LAST in the domain cell — same cell, same
        // reasoning. "Who may spend this" is a scoping question, not a payload
        // one. Mirrors `.storeAddress(boundSender)` at the end of the contract's
        // domain builder exactly.
        .storeAddress(boundSender)
        .endCell();
    return beginCell()
        .storeUint(nameHash, 256)
        .storeUint(emojiCount, 16)
        .storeUint(BigInt('0x' + content.hash().toString('hex')), 256)
        .storeUint(sigValidUntil, 64)   // S-1
        .storeRef(domain)
        .endCell()
        .hash();
}
/**
 * R14B1-16 (HIGH). THE DEFAULT USED TO BE `4102444800` — THE YEAR 2100.
 *
 * The comment that stood here read: "sigValidUntil defaults to a far-future value
 * for test convenience; production signer issues SHORT-lived attestations." Both
 * halves were a problem. The chain bounded `sigValidUntil` only from BELOW, so
 * nothing made the second half true; and the value every example, every test and
 * every integrator's first copy-paste carried was a 73-YEAR BEARER CREDENTIAL for
 * (name, tier, URI) on a named registrar. Measured: a signature lifted out of a
 * SUCCESSFUL reveal's public message body re-registered the same name after it
 * lapsed a year later, with the signer never contacted.
 *
 * `MAX_SIG_WINDOW` in the contract is now 3600 seconds, enforced on all four
 * signature-verifying paths. So the wrapper cannot default to a constant at all —
 * it has to resolve the window against the CHAIN's clock at the moment of
 * signing. `setAttestationClock` takes anything with a live `now` (a sandbox
 * `Blockchain`, whose `now` a test advances freely) and the default becomes
 * `now + SIG_WINDOW_DEFAULT`, comfortably inside the ceiling.
 *
 * `deployStack` points the clock at the chain it creates. A suite that builds a
 * SECOND stack and then signs for the FIRST is signing against the wrong clock
 * and will see 425 — pass an explicit window from `sigUntil(bc)` in that case.
 */
export const SIG_WINDOW_DEFAULT = 1800;    // 30 min, half the on-chain ceiling

type AttestationClock = { now?: number | null } | (() => number) | number | null;
let _attClock: AttestationClock = null;
let _lastAttested = 0;

/** Point the wrapper's default `sigValidUntil` at a live clock (usually a Blockchain). */
export function setAttestationClock(src: AttestationClock): void {
    _attClock = src;
}

/** The "now" the default window is measured from. Falls back to wall-clock. */
export function attestationNow(): number {
    if (typeof _attClock === 'function') return _attClock();
    if (typeof _attClock === 'number') return _attClock;
    const n = _attClock?.now;
    if (typeof n === 'number') return n;
    return Math.floor(Date.now() / 1000);
}

/** The default window, recomputed on every call and remembered for the body. */
export function defaultSigValidUntil(): number {
    _lastAttested = attestationNow() + SIG_WINDOW_DEFAULT;
    return _lastAttested;
}

/**
 * The window the MOST RECENT defaulted signature committed to.
 *
 * The message body carries `sigValidUntil` as a plain field and the contract
 * re-derives the attestation hash from it, so a body that computes its own
 * default independently of the signature produces a hash mismatch (402) the
 * instant the clock ticks between the two calls. Every body builder below echoes
 * this instead.
 */
export function attestedSigValidUntil(): number {
    return _lastAttested || defaultSigValidUntil();
}

/**
 * R24-1: `boundSender` is REQUIRED and sits immediately after `registrar`,
 * because the two answer the same question — which registrar, and which spender
 * on it. Pass the address that will SEND the message this signature is spent on:
 * the buyer's wallet for `Reveal`, the admin for `StartAuction` / `AdminMint` /
 * `AdminImport`. A signature bound to anyone else fails the contract's existing
 * `isSignatureValid` and comes back as the existing ERR_BAD_SIGNATURE (402) —
 * refunded on `Reveal`, thrown on the three admin doors.
 */
export function signAttestationV2(nameHash: bigint, emojiCount: number, content: Cell,
                                  secretKey: Buffer, sigValidUntil: number = defaultSigValidUntil(),
                                  registrar: Address, boundSender: Address, policyHash: bigint = 0n,
                                  purpose: number = ATT_PURPOSE.reveal): Buffer {
    if (!registrar) throw new Error('signAttestationV2: registrar address is required (V7-29 domain separation)');
    // R24-1: same shape of guard, same reason. A caller that reaches here with no
    // bound sender has produced a signature nobody can spend; say so at the point
    // of signing rather than as a 402 three transactions later.
    if (!boundSender) throw new Error('signAttestationV2: boundSender is required (R24-1 payer binding)');
    _lastAttested = sigValidUntil;
    return sign(attestationHashV2(nameHash, emojiCount, content, sigValidUntil, registrar, boundSender,
                                  policyHash, purpose),
                secretKey);
}

/**
 * R24-1. CHECK A SIGNATURE BEFORE SPENDING GAS ON IT.
 *
 * The binding is invisible on the wire — the contract re-derives the hash from
 * `in.senderAddress` and answers a mismatch with a plain 402 — so a front end
 * that got the connected wallet wrong learns about it only from a failed
 * transaction. This is the same check the chain runs, runnable against the
 * address TonConnect actually returned, before the user is asked to sign.
 *
 * Typical use: fetch the attestation from the signer service keyed on the
 * connected address, then `verifyAttestation({ ..., boundSender: wallet.address,
 * signature, signerPublicKey })` and refuse to build the body if it is false.
 * `signerPublicKey` is `signerPublicKey()` read off the registrar, and
 * `policyHash` is `normalizationPolicy()` — read both per request rather than
 * caching them, because a policy change revokes every outstanding attestation.
 */
export function verifyAttestation(p: {
    nameHash: bigint;
    emojiCount: number;
    content: Cell;
    sigValidUntil: number;
    registrar: Address;
    boundSender: Address;
    /**
     * R25-L8. REQUIRED, and deliberately not defaulted.
     *
     * This was `policyHash?: bigint` resolved with `?? 0n` — the same default
     * `signAttestationV2` carries. That made this helper reproduce the exact
     * assumption it exists to catch: a caller who omitted the policy when
     * signing omits it here too, gets `true` back, and is then answered 402 by a
     * chain whose `normalizationPolicy()` is non-zero. A pre-spend check that
     * agrees with the mistake is worse than no pre-spend check, because it is
     * trusted — the same reasoning V7-21c applies to a fingerprint that cannot
     * see the change it exists to detect.
     *
     * Pass the value read from the registrar's `normalizationPolicy()` getter,
     * not a constant. Preflight H-9 checks that the chain's value is the one
     * this build enforces; this field is what makes a signature agree with it.
     *
     * `0n` is legitimate and means "this deployment has not published a ruleset
     * yet" — but it now has to be written down rather than assumed.
     */
    policyHash: bigint;
    purpose?: number;
    signature: Buffer;
    signerPublicKey: Buffer;
}): boolean {
    return signVerify(
        attestationHashV2(p.nameHash, p.emojiCount, p.content, p.sigValidUntil, p.registrar,
                          p.boundSender, p.policyHash, p.purpose ?? ATT_PURPOSE.reveal),
        p.signature, p.signerPublicKey);
}

// --- commit-reveal ---
export function commitmentHash(nameHash: bigint, salt: bigint, committer: Address): bigint {
    const committerHash = BigInt('0x' + committer.hash.toString('hex'));
    return BigInt('0x' + beginCell()
        .storeUint(nameHash, 256).storeUint(salt, 256).storeUint(committerHash, 256)
        .endCell().hash().toString('hex'));
}
export function commitBody(commitment: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.commit, 32).storeUint(queryId, 64).storeUint(commitment, 256).endCell();
}
export function revealBody(p: {
    queryId?: bigint; nameHash: bigint; salt: bigint; emojiCount: number; numYears: number;
    sigValidUntil?: number; newOwner: Address; referrer?: Address | null;
    name?: string; rawName?: Cell; content: Cell; signature: Buffer;
}): Cell {
    const parties = beginCell().storeAddress(p.newOwner).storeAddress(p.referrer ?? null).endCell();
    return beginCell()
        .storeUint(RegV4Op.reveal, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.nameHash, 256)
        .storeUint(p.salt, 256)
        .storeUint(p.emojiCount, 16)
        .storeUint(p.numYears, 16)
        .storeUint(p.sigValidUntil ?? attestedSigValidUntil(), 64)
        .storeRef(parties)
        .storeRef(p.rawName ?? nameCell(p.name ?? ''))
        .storeRef(p.content)
        .storeRef(beginCell().storeBuffer(p.signature, 64).endCell())
        .endCell();
}
export function startAuctionBody(p: {
    queryId?: bigint; nameHash: bigint; emojiCount: number; numYears: number;
    startBid: bigint; duration: number; sigValidUntil?: number;
    name?: string; rawName?: Cell; content: Cell; signature: Buffer;
}): Cell {
    return beginCell()
        .storeUint(RegV4Op.startAuction, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.nameHash, 256)
        .storeUint(p.emojiCount, 16)
        .storeUint(p.numYears, 16)
        .storeCoins(p.startBid)
        .storeUint(p.duration, 32)
        .storeUint(p.sigValidUntil ?? attestedSigValidUntil(), 64)
        .storeRef(p.rawName ?? nameCell(p.name ?? ''))
        .storeRef(p.content)
        .storeRef(beginCell().storeBuffer(p.signature, 64).endCell())
        .endCell();
}
export function placeBidBody(nameHash: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.placeBid, 32).storeUint(queryId, 64).storeUint(nameHash, 256).endCell();
}
export function settleAuctionBody(nameHash: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.settleAuction, 32).storeUint(queryId, 64).storeUint(nameHash, 256).endCell();
}
export function cancelAuctionBody(nameHash: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.cancelAuction, 32).storeUint(queryId, 64).storeUint(nameHash, 256).endCell();
}
export function adminMintBody(p: {
    queryId?: bigint; nameHash: bigint; emojiCount: number; numYears: number;
    sigValidUntil?: number; owner: Address;
    name?: string; rawName?: Cell; content: Cell; signature: Buffer;
}): Cell {
    return beginCell()
        .storeUint(RegV4Op.adminMint, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.nameHash, 256)
        .storeUint(p.emojiCount, 16)
        .storeUint(p.numYears, 16)          // 0 = permanent
        .storeUint(p.sigValidUntil ?? attestedSigValidUntil(), 64)
        .storeAddress(p.owner)
        .storeRef(p.rawName ?? nameCell(p.name ?? ''))
        .storeRef(p.content)
        .storeRef(beginCell().storeBuffer(p.signature, 64).endCell())
        .endCell();
}

/**
 * MIGRATION. Re-issue a name from a predecessor registrar with its TRUE expiry.
 * Cannot overwrite: any name already present is refused. Admin-only, attested,
 * and disabled forever once lockImportsBody() is sent.
 */
export function adminImportBody(p: {
    queryId?: bigint; nameHash: bigint; emojiCount: number;
    expiresAt: number; isPermanent?: boolean; sigValidUntil?: number; owner: Address;
    /**
     * R14-4b. The migrant's REAL reserved flag. `sendMint` used to hardcode
     * `false`, so importing a reserved foundation single released it into the
     * market — measured `true -> false`, item deployed transferable — and R7-5
     * forbids flipping the flag back ON, so there was no way back.
     */
    isReserved?: boolean;
    /**
     * R14-4a. THE SINGLE HIGHEST-VALUE FIELD IN A MIGRATION.
     *
     * The nonce the ITEM still carries. Read it off the source item with
     * `get_tier()` (which returns `(emojiCount, syncNonce)`), or off the source
     * registrar with `syncNonceOf(nameHash)` — they agree unless that pair is
     * already broken.
     *
     * Omit it (or pass 0) ONLY for a name that has never had an NFT item. Any
     * name that has ever been transferred carries a nonce >= 2, and importing it
     * as 1 leaves the item and the new registry permanently unable to agree about
     * ownership: the item relays its own nonce on every transfer and the F-12
     * guard drops every one of them, so the registry keeps the SELLER forever.
     */
    syncNonce?: number;
    name?: string; rawName?: Cell; content: Cell; signature: Buffer;
}): Cell {
    return beginCell()
        .storeUint(RegV4Op.adminImport, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.nameHash, 256)
        .storeUint(p.emojiCount, 16)
        .storeUint(p.expiresAt, 32)
        .storeBit(p.isPermanent ?? false)
        .storeBit(p.isReserved ?? false)
        .storeUint(p.syncNonce ?? 0, 32)
        .storeUint(p.sigValidUntil ?? attestedSigValidUntil(), 64)
        .storeAddress(p.owner)
        .storeRef(p.rawName ?? nameCell(p.name ?? ''))
        .storeRef(p.content)
        .storeRef(beginCell().storeBuffer(p.signature, 64).endCell())
        .endCell();
}

/** ONE-WAY. Ends the migration window forever. */
export function lockImportsBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.lockImports, 32).storeUint(queryId, 64).endCell();
}

export function setNormalizationPolicyBody(policyHash: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setNormalizationPolicy, 32).storeUint(queryId, 64)
        .storeUint(policyHash, 256).endCell();
}
/** ONE-WAY. Freezes the §5.1 normalization policy forever. */
export function lockNormalizationPolicyBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.lockNormalizationPolicy, 32).storeUint(queryId, 64).endCell();
}



export function sweepCommitmentBody(commitment: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.sweepCommitment, 32).storeUint(queryId, 64).storeUint(commitment, 256).endCell();
}
/**
 * R13X-1. PERMISSIONLESS TERM HEAL — the mirror of the item's `ResyncOwner`.
 *
 * Re-pushes the term this registrar already holds for `nameHash` down to the NFT
 * item. Anyone may send it and it writes no state, so the worst it can do is make
 * the item agree with the registry.
 *
 * You need it when the registrar and the item disagree about `expiresAt`. That
 * happens because `sendMint` and the renewal's `UpdateExpiryReqFwd` are NoBounce
 * and unacknowledged: if the collection refused the hop (minter rotated) or the
 * item did not exist yet (name sold before `SetNftCollection` was wired), the
 * registrar took the money, extended its own record, and never learned. Past the
 * item's *stale* grace the name then resolves nowhere, cannot be transferred
 * (410), cannot be written to (406) and cannot be re-registered by anyone (405).
 *
 * Send at least `EXPIRY_VALUE + PUSH_TERM_GAS` = 0.07 GRAM. Under that it refunds
 * with 406 rather than throwing, so a bounce-stripping wallet does not forfeit it.
 * Replays are harmless — the item's `UpdateExpiry` is extend-only (414).
 */
export function pushTermBody(nameHash: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.pushTerm, 32).storeUint(queryId, 64)
        .storeUint(nameHash, 256).endCell();
}
export const PUSH_TERM_MIN_VALUE = 70000000n;   // EXPIRY_VALUE + PUSH_TERM_GAS

/**
 * R14-3. PERMISSIONLESS ISSUANCE HEAL — the third and last of the repair ops.
 *
 * `PushTerm` moves the TERM down (registrar -> item). `ResyncOwner` moves the
 * OWNER up (item -> registrar). Neither could fix an item that is not from the
 * CURRENT ISSUANCE at all, which happens two ways and used to be permanent:
 *
 *   - the mint never landed. `sendMint` is NoBounce and unacknowledged, so a name
 *     registered before `SetNftCollection` was wired, or across a minter
 *     rotation, leaves the registry on nonce N and the item on nonce M (or with
 *     no item at all). The holder's name is then non-transferable for its whole
 *     term and every renewal strands 0.05 GRAM at an uninitialised address.
 *   - R13X-2 stamps nonce 0 on an ADMIN-originated collection mint. 0 can never
 *     equal a live record's nonce, so the F-12 guard drops that item's relays
 *     forever, and the only previous repair (an admin mint) is the thing that
 *     causes it.
 *
 * This re-mints the item from the record the registrar already holds, carrying
 * the record's OWN nonce. The ITEM refuses it (exit 421) unless its nonce differs
 * from the record's — so it can never reassign a name whose item is in step, and
 * a replay of a successful adopt is a no-op. Records survive when the owner does
 * not change, so it is not a wipe primitive either.
 *
 * R17-1 (HIGH), FIXED IN R18 — the "(or with no item at all)" clause above was
 * FALSE until this round. The item's adopt branch asserted `owner != null` first
 * and answered 405 ERR_NOT_INIT, so the one state this op is documented to repair
 * was the one state it could not: a buyer whose mint died at the collection held
 * a registry record they could never sell, never set a record on, and never
 * repair. Three independent R17 specialists found it. The branch now treats
 * `owner == null` as a first init — the nonce guard is vacuous when there is
 * nothing to seize.
 *
 * ONE RESIDUAL, BY DESIGN: a repaired orphan carries NO individual content. The
 * registrar does not hold the TEP-64 suffix (it lives on the item) and this op is
 * permissionless, so there is no truthful source for one and inventing it would
 * let a stranger write the string a marketplace renders (R17-4's hazard). The
 * name is owned, transferable, renewable and resolvable; the collection's admin
 * `Mint` supplies the suffix afterwards.
 *
 * Send at least `MINT_VALUE_FUNDED + PUSH_TERM_GAS` = **0.52 GRAM**. Under that
 * it refunds with 406 rather than throwing (R10-1), so a bounce-stripping wallet
 * keeps its money.
 *
 * R25-4 RAISED THIS FROM 0.1, and that is the whole cost of the fix. The repair
 * used to forward the deleted `MINT_VALUE` (0.08), which landed the repaired item
 * on 0.077829 — a 9.41-year freeze horizon against a term the registrar sells for
 * ten, with every getter reading healthy. It now forwards `MINT_VALUE_FUNDED`,
 * the same value an issuance sends, so a repaired item is funded exactly like a
 * purchased one. Overpaying does NOT fund the item further (the forwarded value
 * is fixed); the surplus stays with the registrar. To add rent to an item, send
 * the ITEM a plain GRAM transfer with an empty body — it accepts one from anyone.
 */
export function adoptItemBody(nameHash: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.adoptItem, 32).storeUint(queryId, 64)
        .storeUint(nameHash, 256).endCell();
}
export const ADOPT_ITEM_MIN_VALUE = 520000000n;   // R25-4: MINT_VALUE_FUNDED + PUSH_TERM_GAS
/** Configure the ecosystem-partner revenue share. bps=0 or address=null disables it. */
/** Owner-only, singles-only, one-way upgrade to a never-expiring name. */
export function makePermanentBody(nameHash: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.makePermanent, 32).storeUint(queryId, 64)
        .storeUint(nameHash, 256).endCell();
}
/**
 * ONE-WAY. Freezes every first-year tier price and the permanent price forever.
 * No unlock exists. Referral and partner rates are NOT affected.
 */
export function lockPricesBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.lockPrices, 32).storeUint(queryId, 64).endCell();
}

export function setPermanentPriceBody(price: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setPermanentPrice, 32).storeUint(queryId, 64)
        .storeUint(price, 64).endCell();
}

/** Add or update one partner's share. bps = 0 removes them. Max 4, combined <= 30%. */
export function setPartnerBody(partner: Address, bps: number, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setPartner, 32).storeUint(queryId, 64)
        .storeAddress(partner).storeUint(bps, 16).endCell();
}
export function removePartnerBody(partner: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.removePartner, 32).storeUint(queryId, 64)
        .storeAddress(partner).endCell();
}

export function setReferralBpsBody(bps: number, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setReferralBps, 32).storeUint(queryId, 64).storeUint(bps, 16).endCell();
}
export function setReferrerRateBody(referrer: Address, bps: number, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setReferrerRate, 32).storeUint(queryId, 64)
        .storeAddress(referrer).storeUint(bps, 16).endCell();
}
export function removeReferrerRateBody(referrer: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.removeReferrerRate, 32).storeUint(queryId, 64)
        .storeAddress(referrer).endCell();
}
export function setCommitTimingBody(minDelay: number, maxAge: number, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setCommitTiming, 32).storeUint(queryId, 64)
        .storeUint(minDelay, 32).storeUint(maxAge, 32).endCell();
}
export function initiateAdminTransferBody(newAdmin: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.initiateAdminTransfer, 32).storeUint(queryId, 64)
        .storeAddress(newAdmin).endCell();
}
export function acceptAdminTransferBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.acceptAdminTransfer, 32).storeUint(queryId, 64).endCell();
}
export function cancelAdminTransferBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.cancelAdminTransfer, 32).storeUint(queryId, 64).endCell();
}
export function setAdminTimelockBody(timelock: number, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setAdminTimelock, 32).storeUint(queryId, 64)
        .storeUint(timelock, 32).endCell();
}

// --- message bodies ---

export function renewV2Body(p: { queryId?: bigint; nameHash: bigint; numYears: number }): Cell {
    return beginCell().storeUint(RegV4Op.renew, 32).storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.nameHash, 256).storeUint(p.numYears, 16).endCell();
}

/**
 * R24-4. THIS ONLY *STAGES* THE POINTER NOW — WIRING IS TWO MESSAGES.
 *
 * The three guards this op already carried (non-zero hash, not the registrar
 * itself, basechain) cannot reject the case that actually happens: a WRONG BUT
 * LIVE address — a wallet, a stale collection from a previous deploy, a typo
 * that lands on an existing account. Such an address silently accepts a
 * `MintFwd`, the mint is `NoBounce` so nothing comes back, the reveal returns
 * exit 0 with `totalNames = 1`, and V7-18b's `totalNames == 0` gate then answers
 * 405 to `SetNftCollection(real)` FOREVER.
 *
 * So the pointer is STAGED (readable via `pendingNftCollection()`) and promoted
 * only by a `ConfirmNftCollection` that arrives FROM the staged address —
 * ton-blockchain/stablecoin-contract's `change_admin`/`claim_admin` shape. The
 * deploy runbook is therefore:
 *
 *   1. registrar admin -> registrar:  `setNftCollectionBody(collection)`
 *   2. collection admin -> collection: `announceMinterBody()`   (wrappers/EmojiNft)
 *
 * Step 2 makes the collection send `ConfirmNftCollection` to its own
 * `storage.minter`, so both ends verify the other using only state each already
 * owns. Until step 2 lands, `nftCollection()` still reads null and the registrar
 * mints nothing. Re-staging while unconfirmed is free — the deploy step became
 * retryable instead of one-shot.
 */
export function setNftCollectionBody(collection: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setNftCollection, 32).storeUint(queryId, 64)
        .storeAddress(collection).endCell();
}
/**
 * R24-4. Step 2's payload, as the REGISTRAR sees it: op32 + queryId64, nothing
 * else — the sender is the whole argument.
 *
 * You almost never build this by hand. The collection emits it from
 * `announceMinterBody()`, addressed to `storage.minter`, and the registrar
 * accepts it ONLY from `pendingNftCollection()`. Sending it from anywhere else
 * throws 402 ERR_NOT_COLLECTION; sending it with nothing staged throws 481
 * ERR_NO_PENDING_COLLECTION. It is exported for tests and for an operator
 * driving the handshake from a collection they control by hand.
 */
export function confirmNftCollectionBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.confirmNftCollection, 32).storeUint(queryId, 64).endCell();
}
/**
 * R24-4b. THE STAGED POINTER'S EXIT. Same 96-bit shape as the promote above
 * (op32 + queryId64), ADMIN-ONLY rather than target-only.
 *
 * `pendingSigner` has `CancelSigner` and `pendingAdmin` has
 * `CancelAdminTransfer`; `pendingNftCollection` shipped with neither, so a
 * pointer staged and then overtaken by the first registration was frozen
 * non-null forever — promotion needs `totalNames == 0` and so does re-staging,
 * which left `pendingNftCollection()` permanently advertising an address that
 * could never land. Inert, but this system's rule (R7-11 / V7-30) is that staged
 * state must be both READABLE and RETRACTABLE.
 *
 * Throws 401 ERR_NOT_ADMIN from anyone else, and 481 ERR_NO_PENDING_COLLECTION
 * with nothing staged — an admin op, so it throws rather than refunds, matching
 * `CancelSigner`.
 */
export function cancelNftCollectionBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.cancelNftCollection, 32).storeUint(queryId, 64).endCell();
}
export function addResolverBody(resolver: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.addResolver, 32).storeUint(queryId, 64)
        .storeAddress(resolver).endCell();
}
export function removeResolverBody(resolver: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.removeResolver, 32).storeUint(queryId, 64)
        .storeAddress(resolver).endCell();
}
/**
 * R15-8. TWO lower bounds, not one. The tier's [floor, ceiling] band (410
 * ERR_BAD_PRICE_BOUND) AND the tier's IMMUTABLE renewal price (475
 * ERR_PRICE_BELOW_RENEWAL) — a first year cheaper than the renewal it precedes
 * inverts the product, because the rational holder lapses and re-registers
 * instead of renewing.
 *
 * Every band floor is below its tier's renewal price, so the BAND FLOOR IS
 * UNREACHABLE FOR EVERY TIER and the effective floor is exactly `RENEW_*`:
 *
 *   tier | band floor | RENEW_* | effective floor
 *      2 |  5         | 10      | 10
 *      3 |  3.75      |  7.5    |  7.5
 *      4 |  1.25      |  3      |  3
 *      5 |  0.75      |  1.5    |  1.5
 *    6/7 |  0.375     |  0.75   |  0.75
 */
export function setFirstYearPriceBody(tier: number, price: bigint, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setFirstYearPrice, 32).storeUint(queryId, 64)
        .storeUint(tier, 16).storeUint(price, 64).endCell();
}
export function setFeeDestinationBody(dest: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.setFeeDestination, 32).storeUint(queryId, 64)
        .storeAddress(dest).endCell();
}
/**
 * R17-37, FIXED IN R18. `to` IS A CROSS-CHECK, NOT A ROUTING ARGUMENT.
 *
 * The field was declared here and never loaded on chain (the Fift showed
 * `64 LDU / NIP / LDGRAMS / DROP`), so the money went to `cfg.feeDestination`
 * whatever the operator wrote — on the one op in the contract that moves money.
 * An operator writing "withdraw to the multisig" while `feeDestination` still
 * pointed at the old EOA got it wherever the config pointed, silently.
 *
 * The handler now asserts `to == cfg.feeDestination` and throws 476
 * ERR_WRONG_FEE_DESTINATION on a mismatch. Read `feeDestination()` and pass it;
 * a disagreement is a refusal, and nothing is paid out. (Admin-only, so this is
 * a plain `assert` rather than a `refundAndStop`.)
 */
export function withdrawFeesBody(amount: bigint, to: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.withdrawFees, 32).storeUint(queryId, 64)
        .storeCoins(amount).storeAddress(to).endCell();
}
/**
 * V7-30. Rotation is STAGED: this message only nominates. The new key becomes
 * live after `adminTimelock` seconds, when anyone sends `applySignerBody()`.
 *
 * `proof` must be the NEW key's signature over
 * H(0x454E5302 ‖ registrarAddress ‖ newKey) — the contract will not stage a key
 * whose holder has not demonstrated possession, because a key nobody holds
 * disables issuance permanently and irreversibly.
 */
export const ROTATION_DOMAIN = 0x454e5302; // "ENS\x02"

export function signerRotationHash(newKey: Buffer, registrar: Address): Buffer {
    return beginCell()
        .storeUint(ROTATION_DOMAIN, 32)
        .storeAddress(registrar)
        .storeUint(BigInt('0x' + newKey.toString('hex')), 256)
        .endCell()
        .hash();
}

export function signSignerRotation(newSecretKey: Buffer, newPublicKey: Buffer, registrar: Address): Buffer {
    return sign(signerRotationHash(newPublicKey, registrar), newSecretKey);
}

export function updateSignerBody(newKey: Buffer, proof: Buffer, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.updateSigner, 32).storeUint(queryId, 64)
        .storeUint(BigInt('0x' + newKey.toString('hex')), 256)
        .storeRef(beginCell().storeBuffer(proof, 64).endCell())
        .endCell();
}
export function applySignerBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.applySigner, 32).storeUint(queryId, 64).endCell();
}
export function cancelSignerBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(RegV4Op.cancelSigner, 32).storeUint(queryId, 64).endCell();
}
