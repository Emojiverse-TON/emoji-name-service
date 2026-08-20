// Wrappers for the Emoji Name Service TEP-62 NFT layer.
// Message/storage builders mirror the Tolk auto-serialization layouts exactly.

import { Address, beginCell, Cell, contractAddress, StateInit } from '@ton/core';
import { createHash } from 'crypto';

// ---- opcodes (must match contracts) ----
export const Op = {
    // TEP-62 / TEP-66 standard
    transfer: 0x5fcc3d14,
    ownershipAssigned: 0x05138d91,
    excesses: 0xd53276db,
    getStaticData: 0x2fcb26a2,
    reportStaticData: 0x8b771735,
    getRoyaltyParams: 0x693d3950,
    reportRoyaltyParams: 0xa8cb00ad,
    // custom
    mint: 0x1f04537a,
    initOrReassign: 0x2b71c34f,
    updateExpiry: 0x3c81aa02,
    syncOwner: 0x4d92bb13,
    ownerSynced: 0x5ea3cc24,
    changeAdmin: 0x94e81068,
    setMinter: 0x61b4dd35,
    // R24-4. The two halves of the target-acknowledged collection wiring.
    //
    // `announceMinter` is the collection's own admin-only op; `confirmNftCollection`
    // is what it EMITS, addressed to `storage.minter`, and is the same opcode the
    // registrar accepts as an ingress (RegV4Op.confirmNftCollection). One shape,
    // two directions, so a single decoder reads it off either contract.
    announceMinter: 0x61b4dd3d,
    confirmNftCollection: 0x0000002a,
    setContent: 0x72c5ee46,
    setRoyalty: 0x83d6ff57,
    // R12: records moved into the item (the .ton architecture).
    //
    // R12-3: DISTINCT from the shared resolver's SetRecord (0xd4255c7a) on
    // purpose. The two shapes are prefix-compatible — the resolver's carries a
    // leading `labelHash:256` that the item's does not — and Tolk's `lazy` parsing
    // does not reject trailing bits. Sharing the opcode meant a front end that
    // aimed at the item but kept `setRecordBody` was ACCEPTED, storing an empty
    // record under a garbage category with exit 0. A distinct opcode turns that
    // into a loud failure on the first attempt.
    //
    // R12-3-GAP: the opcode alone was not enough — a front end that changed the
    // constant but kept the old builder landed back on exit 0. The item now also
    // asserts the body is exactly 353 bits (exit 418).
    setRecord: 0x7e5a9c02,
} as const;

// ===========================================================================
// EXIT CODES — ONE MAP PER CONTRACT, BECAUSE THE NUMBERS ARE PER-CONTRACT
// ===========================================================================
//
// R17-39. Nineteen error numbers mean different things in different contracts.
// 401 is "not admin" in the registrar, the collection and the resolver and "not
// owner" in the item; 402 is "bad signature", "not minter", "not registrar" and
// "not collection"; 405 is "name taken", "bad royalty", "record too big" and
// "not init". Per-contract namespaces are normal on TON — the hazard R17-39
// named is an integrator or explorer building ONE global table out of them, and
// the single flat `Err` below was exactly that table, shipped from this repo.
//
// So: four maps, named for the contract that throws them. Look the code up under
// the address that produced it. Anything imported from these is `as const`, so
// `ErrItem.notOwner` and `ErrCollection.notAdmin` are both literally 401 and
// TypeScript will tell you so — that is the point, not a defect.
//
// The old flat `Err` is kept as a deprecated alias (it is the item + collection
// halves, which is all it ever covered) so nothing breaks; new code should not
// use it.

/** `emoji_registrar_v4.tolk` — exit codes thrown by the REGISTRAR. */
export const ErrRegistrar = {
    notAdmin: 401,
    badSignature: 402,
    badYears: 404,
    nameTaken: 405,
    insufficientPayment: 406,
    nameNotFound: 407,
    nameExpired: 408,
    notNameOwner: 409,
    badPriceBound: 410,
    notCollection: 411,
    badEmojiCount: 412,
    noCommitment: 413,
    commitTooNew: 414,
    commitExpired: 415,
    badCommitTiming: 416,
    commitExists: 417,
    noPendingAdmin: 418,
    notPendingAdmin: 419,
    timelockActive: 420,
    badAdminTimelock: 421,
    zeroAddress: 422,
    badReferralBps: 423,
    badKolBps: 424,
    sigExpired: 425,
    commitNotExpired: 426,
    singleLocked: 427,
    auctionExists: 428,
    noAuction: 429,
    auctionEnded: 430,
    auctionLive: 431,
    bidTooLow: 432,
    badAuctionDuration: 433,
    nameUnavailable: 434,
    tooManyEmoji: 435,
    policyLocked: 438,
    nameBytesMismatch: 439,
    skinToneBlocked: 440,
    badPartnerBps: 441,
    alreadyPermanent: 442,
    permanentSinglesOnly: 443,
    badPermanentPrice: 444,
    tooManyPartners: 445,
    partnerNotFound: 446,
    pricesLocked: 447,
    termTooLong: 448,
    withdrawExceedsFree: 449,
    confusableVariant: 450,
    nameTooLong: 451,
    importsLocked: 452,
    badImportTerm: 453,
    tooManyResolvers: 454,
    importTermPast: 455,
    emojiCountMismatch: 456,
    nameNotUtf8: 457,
    badSignerKey: 458,
    noPendingSigner: 459,
    badContent: 460,
    badPartnerWc: 461,
    notEmojiCodepoint: 462,
    bareKeycapBase: 463,
    noNftCollection: 464,
    /** R13X-6: body this contract cannot interpret (refund, not confiscation). */
    unknownOp: 465,
    badPolicyHash: 466,
    // ---- R18 (the R17 fix batch) ----
    /** R17-9/R17-20: a config address pointing at this contract or a sibling. */
    selfReference: 467,
    /** R17-7: body length does not match the op's struct (was a bare exit 9). */
    badBody: 468,
    /** R17-13: cannot abandon a lot without paying the winner in full. */
    abortRefundShort: 469,
    /** R17-E1: a name length the public DNS API refuses to resolve. */
    badDnsLength: 470,
    /** R17-29: VS-16 stacked on VS-16, or opening the name. */
    badVariationSelector: 471,
    /** R17-4: the metadata URI does not encode the name being issued. */
    contentNotBound: 472,
    /** R15-9: the term would pass the uint32 expiry horizon (2106). */
    expiryOverflow: 473,
    /** R15-1: imported nonce with no room left to increment. */
    badSyncNonce: 474,
    /** R15-8: first-year price under the tier's immutable renewal price. */
    priceBelowRenewal: 475,
    /** R17-37: `WithdrawFees.to` disagrees with `cfg.feeDestination`. */
    wrongFeeDestination: 476,
    /** R21-1: a ref this op dereferences is not the shape its struct declares. */
    badBodyRef: 478,
    // ---- R24 ----
    // The item took 480 (R23-9), the highest code any of the four contracts held,
    // so this round continues at 481. Never reuse a low gap — R17-39.
    /** R24-4: `ConfirmNftCollection` arrived with nothing staged. */
    noPendingCollection: 481,
    /** R24-5: the account's estimated cell budget is exhausted (Commit / Reveal). */
    stateBudget: 482,
    /** R24-6: an unbid lot was reclaimed before `UNBID_RECLAIM_WINDOW` elapsed. */
    auctionNotStale: 483,
} as const;

/** `emoji_nft_collection.tolk` — exit codes thrown by the COLLECTION. */
export const ErrCollection = {
    notAdmin: 401,
    notMinter: 402,
    notItem: 403,
    badRoyalty: 405,
    lowRelayValue: 407,
    expiryOutOfRange: 408,
    badContent: 409,
    zeroAddress: 410,
    timelockActive: 411,
    nothingPending: 412,
    notSuccessor: 413,
    badSubdomain: 70,
    // The next three deliberately reuse the REGISTRAR's numbers because they
    // carry the registrar's exact meanings (contract comment, :41-46).
    /** R17-30: admin-`Mint` content is not a URI-safe suffix (registrar: badContent). */
    badUriSuffix: 460,
    /** R17-28: royalty/payout destination must be basechain. */
    badPayoutWc: 461,
    /** R17-34: body this contract cannot interpret — refund, not confiscation. */
    unknownOp: 465,
    // R28-C. TWO CODES THE COLLECTION THROWS THAT THIS MAP COULD NOT NAME.
    //
    // Both were reported in R27 §7 and left. A code absent from here is a code a
    // front end renders as a bare number, and 479 is the one an INDEXER hits: it
    // comes out of a get-method, not a message, so it reaches anything that walks
    // the collection by index rather than only a sender who mis-shaped a body.
    /** R21-2/R26-6: body length does not match the op's struct — `OwnerSynced`
     *  wants 651 bits / 0 refs, `AskRoyaltyParams` and `AnnounceMinter` want 96.
     *  Answered by `rejectAndRefund`, so the sender's value comes back. */
    badBody: 468,
    /** R21-3: `get_nft_address_by_index` was handed a negative index. The
     *  parameter is `uint256`, so -1 and 2^256-1 used to serialise to the same
     *  address; the guard turns a silent aliased answer into a named exit. This
     *  is a GET-METHOD exit code — no message, no refund, nothing on chain. */
    badItemIndex: 479,
    // R30-D7. THIS ROUND'S CODE, IN THIS ROUND'S MAP.
    //
    // R31-3 gave the collection and the resolver the `ERR_SELF_REFERENCE` guard the
    // registrar has had since R17-9/R17-20 — `ChangeAdmin(self)` at
    // `emoji_nft_collection.tolk:1003` and `SetMinter(self)` at `:1211`. The
    // contracts got the code; these two maps did not. The number is the
    // REGISTRAR's on purpose: same predicate, same code, so a front end that
    // translates one door translates all of them.
    /** R31-3: a config address pointing at this contract (registrar: `selfReference`). */
    selfReference: 467,
} as const;

/** `emoji_nft_item.tolk` — exit codes thrown by an ITEM. */
export const ErrItem = {
    notOwner: 401,
    notCollection: 402,
    reserved: 403,
    notInit: 405,
    expired: 410,
    stillValid: 411,
    insufficientValue: 412,
    expiryNotExtend: 414,
    badWorkchain: 333,
    noForwardPayload: 708,
    badSubdomain: 70,
    // R12 record ops on the item
    nameExpiredRec: 406,
    tooManyRecords: 407,
    recordTooBig: 416,
    badCategory: 417,
    badRecordBody: 418,     // R12-3-GAP: SetRecord body is not exactly 353 bits
    alreadyInSync: 421,     // R14-3: AdoptItem on an item that is NOT out of step
    nextResolverCat: 422,   // R14-6: a name cannot delegate to another resolver
    /** R17-3: syncNonce 0 — this item is not from any issuance, so it cannot be sold. */
    notInSync: 423,
    /** R17-34: body this contract cannot interpret — refund, not confiscation. */
    unknownOp: 465,
    // R26-I2. THREE CODES THE ITEM THROWS THAT THIS MAP COULD NOT NAME.
    //
    // A code absent from here is a code a front end shows as a bare number, and
    // 477 is the single most likely WALLET-ORIGINATED refusal the contract has:
    // it is what Tonkeeper's Renew button gets, every time, because that button
    // sends `change_dns_record` with `key = 0` and no ref at the ITEM while our
    // term lives in the registrar. See the `key == 0` arm of `ChangeDnsRecord`
    // in `contracts/emoji_nft_item.tolk` — measured exit 477, 0.019764 of 0.02
    // returned on a bounceable send.
    /** R21-2: body shape does not match the op's struct (registrar: `badBody`, same meaning). */
    badBody: 468,
    /** R20-4: `change_dns_record` key 0 — renewal is not an item op. Send `RenewName` to the registrar. */
    renewAtRegistrar: 477,
    /** R23-9: record shorter than 16 bits, so it cannot carry a TEP-81 tag. */
    recordTooSmall: 480,
} as const;

/** `emoji_resolver_v2.tolk` — exit codes thrown by the shared RESOLVER. */
export const ErrResolver = {
    notAdmin: 401,
    notRegistrar: 402,
    notNameOwner: 403,
    nameUnknown: 404,
    recordTooBig: 405,
    nameExpired: 406,
    tooManyRecords: 407,
    expiryNotExtend: 408,
    zeroAddress: 410,
    timelockActive: 411,
    nothingPending: 412,
    notSuccessor: 413,
    badSubdomain: 70,
    // R28-C. FIVE CODES THE RESOLVER THROWS THAT THIS MAP COULD NOT NAME.
    //
    // This was the widest gap of the four maps — 13 of 18 — and it is the map an
    // OPTIONAL resolver deployment leans on: every one of these five is reachable
    // from a `SetRecord` a holder sends to a resolver rather than to the item, and
    // four of the five are the resolver twin of a code `ErrItem` already names, so
    // a front end that translated the item and not the resolver showed a number
    // for the same mistake made at the other door. Numbers are aligned with the
    // item on purpose (contract comment, :58-62) — same predicate, same code.
    /** R12-5: category 0 is the whole-dict selector, never a record key
     *  (item: `badCategory`). */
    badCategory: 417,
    /** R14-6: a name may not write `dns_next_resolver` — delegating a leaf would
     *  let a holder point resolution at a contract this system cannot police
     *  (item: `nextResolverCat`). */
    nextResolverCat: 422,
    /** R17-34/R23-3: body this contract cannot interpret. Answered with a
     *  `RejectedRefund`, not `throw 0xffff` — the last confiscating arm in the
     *  system was here and R23-3 removed it (item: `unknownOp`). */
    unknownOp: 465,
    /** R21-2/R26-6: body length does not match the op's struct. `rejectAndRefund`,
     *  so the value comes back (item: `badBody`). */
    badBody: 468,
    /** R23-9: record shorter than 16 bits, so it cannot carry a TEP-81
     *  constructor tag (item: `recordTooSmall`). */
    recordTooSmall: 480,
    // R30-D7, the resolver half. R31-3 added the guard at
    // `emoji_resolver_v2.tolk:538` (`ChangeAdmin(self)`) and `:618`
    // (`SetRegistrar(self)`); this map did not follow. Same number as the
    // registrar and the collection, same reason.
    /** R31-3: a config address pointing at this contract (registrar: `selfReference`). */
    selfReference: 467,
} as const;

/**
 * @deprecated R17-39 — this map merges the ITEM's and the COLLECTION's numbers
 * into one table, which is the exact shape the finding warned integrators away
 * from (`notOwner`/`notAdmin` are both 401 here and belong to different
 * contracts). Use {@link ErrItem}, {@link ErrCollection}, {@link ErrRegistrar}
 * or {@link ErrResolver}. Kept, unchanged, so existing call sites still compile.
 */
export const Err = {
    notInit: 405,
    notOwner: 401,
    notCollection: 402,
    reserved: 403,
    expired: 410,
    stillValid: 411,
    insufficientValue: 412,
    notAdmin: 401,
    notMinter: 402,
    notItem: 403,
    // R12 record ops on the item
    nameExpiredRec: 406,
    tooManyRecords: 407,
    recordTooBig: 416,
    badCategory: 417,
    badRecordBody: 418,     // R12-3-GAP: SetRecord body is not exactly 353 bits
    /** R17-3: item — syncNonce 0 is not sellable. */
    notInSync: 423,
    /** R17-34: item AND collection — unknown op refunds rather than confiscates. */
    unknownOp: 465,
} as const;

export const GRACE_PERIOD = 7776000; // 90 days

// nameHash = sha256 of the normalized emoji string (UTF-8) — same convention
// as registrar/resolver
export function nameHash(normalizedEmoji: string): bigint {
    const h = createHash('sha256').update(Buffer.from(normalizedEmoji, 'utf-8')).digest();
    return BigInt('0x' + h.toString('hex'));
}

// snake-string cell (single chunk is fine for short emoji suffixes/notes)
export function snakeCell(s: string): Cell {
    return beginCell().storeStringTail(s).endCell();
}

/**
 * V7-31. TEP-64 OFFCHAIN content — `offchain#01 uri:Text`.
 *
 * `collectionContent` is returned VERBATIM by `get_collection_data`, so it must
 * carry the tag itself. Nothing in the repo ever prefixed it: the fixture used
 * the registrar's `snakeCell` (leading 0x00 = the ONCHAIN dictionary tag, so a
 * conformant parser tries to read a Hashmap out of ASCII) and the deploy script
 * used this file's `snakeCell` (leading 'h', which is no tag at all).
 *
 * `commonContent` is the opposite: the collection prepends 0x01 itself inside
 * `get_nft_content`, so commonContent must be RAW, untagged bytes. Use
 * `uriPrefixCell` for it. That asymmetry is exactly what got confused, so the
 * two builders are named for their roles rather than their encoding.
 */
export function offchainContentCell(uri: string): Cell {
    return beginCell().storeUint(0x01, 8).storeStringTail(uri).endCell();
}

/** Raw, untagged base URI for `commonContent`. The collection adds the 0x01. */
export function uriPrefixCell(uri: string): Cell {
    return beginCell().storeStringTail(uri).endCell();
}

export interface RoyaltyParams {
    numerator: number;
    denominator: number;
    destination: Address;
}

export function royaltyCell(r: RoyaltyParams): Cell {
    return beginCell()
        .storeUint(r.numerator, 16)
        .storeUint(r.denominator, 16)
        .storeAddress(r.destination)
        .endCell();
}

// ---- collection ----

export interface CollectionConfig {
    /** Vanity salt — inert; only changes the deploy address. Mine before launch. */
    vanitySalt?: bigint;
    admin: Address;
    minter: Address;
    itemCode: Cell;
    collectionContent: Cell;
    commonContent: Cell;
    royalty: RoyaltyParams;
    /**
     * R8-1. The record contract this zone delegates to, returned by the
     * collection's `dnsresolve` stub. Defaults to `admin` as a deploy-time
     * placeholder; `SetResolver` repoints it during bootstrap wiring, and after
     * `LockHandover` every change is staged behind 48 hours.
     */
    resolver?: Address;
}

/** R7-15. THE BOUNDS `SetContent` AND `SetRoyalty` ENFORCE, ENFORCED AT DEPLOY.
 *
 *  R7-6 and R7-7 bounded the two admin ops that can change royalty and
 *  commonContent after launch. Neither bound applies at CONSTRUCTION: the
 *  contract reads its initial storage cell verbatim, and this builder wrote
 *  whatever it was handed.
 *
 *  So the exact states those findings established as unacceptable were still
 *  reachable — by deploying into them:
 *
 *    - a `commonContent` carrying any ref makes `get_nft_content` return a root
 *      with a second ref, and a snake decoder that follows the first one reads
 *      commonContent's own tail instead of the item suffix. Every name in the
 *      collection resolves to the same metadata. Collection-wide, and there is
 *      no SETCODE.
 *    - a 100% royalty is refused by `SetRoyalty` and accepted by the
 *      constructor, which is the same value with a different door.
 *
 *  A deploy-time mistake here is worse than a runtime one, because `SetContent`
 *  can repair a bad `SetContent` and nothing can repair a bad genesis. Throwing
 *  in the builder is the only place this can be caught at all.
 */
function assertDeployableCollection(c: CollectionConfig): void {
    const cc = c.commonContent.beginParse();
    if (cc.remainingRefs !== 0) {
        throw new Error(
            'commonContent must carry ZERO refs (R7-7): get_nft_content copies them with ' +
            'storeSlice, so any ref makes every name in the collection resolve to the same ' +
            'metadata, permanently. Use uriPrefixCell() with a short base URI.');
    }
    if (cc.remainingBits > 900) {
        throw new Error(
            `commonContent is ${cc.remainingBits} bits; the cap is 900 (R7-7). Past that, ` +
            'get_nft_content cannot fit its 8-bit tag and aborts with exit 8 for every index.');
    }
    // R10-1. THE TWO RULES R9-4 ADDED TO `SetContent`, WHICH NEVER REACHED HERE.
    //
    // This function's whole premise is that the constructor must not accept what
    // the setter refuses. `SetContent` grew three more commonContent rules in
    // R9-4 — non-empty, byte-aligned, and a trailing `/` — and none of them were
    // mirrored, so the exact genesis state the setter rejects with
    // ERR_BAD_CONTENT was still deployable through this builder.
    //
    // The trailing slash is the one that matters. The chain concatenates prefix
    // and suffix with NO separator, so a base URI missing its `/` yields
    //
    //     https://emojiverse.xyz/item + 🚀🌙  ->  …/item🚀🌙
    //
    // for EVERY name in the collection, retroactively, because get_nft_content
    // reads commonContent at call time. R9-4 called forgetting the slash
    // "silent, and only visible once it is too late" and moved the rule out of
    // prose and into the contract; it stayed prose on this side.
    //
    // It is reachable, not theoretical: scripts/mine-vanity-address.ts takes
    // COMMON_URI straight from the environment and mines the collection ADDRESS
    // against the resulting storage cell, so the operator commits to the value
    // before anything can reject it.
    if (cc.remainingBits === 0) {
        throw new Error('commonContent must not be empty (R9-4): SetContent requires >= 8 bits.');
    }
    if (cc.remainingBits % 8 !== 0) {
        throw new Error(
            `commonContent is ${cc.remainingBits} bits, not a whole number of bytes (R9-4). ` +
            'A ragged prefix makes the composed root cell unparseable by a conformant ' +
            'snake reader for every index at once.');
    }
    const ccBytes = cc.preloadBuffer(cc.remainingBits / 8);
    if (ccBytes[ccBytes.length - 1] !== 0x2f) {
        throw new Error(
            `commonContent "${ccBytes.toString('utf-8')}" does not end in '/' (R9-4). ` +
            'get_nft_content concatenates prefix and per-item suffix with no separator, so ' +
            'every name in the collection would resolve to <base><name> instead of ' +
            '<base>/<name>. SetContent refuses this; the constructor must too.');
    }
    const { numerator, denominator, destination } = c.royalty;
    if (denominator === 0) throw new Error('royalty denominator must not be zero');
    if (numerator > denominator) throw new Error('royalty numerator exceeds denominator');
    if (numerator * 10000 > denominator * 3000) {
        throw new Error(
            `royalty ${numerator}/${denominator} exceeds the 30% ceiling SetRoyalty enforces ` +
            '(R7-6). The constructor must not accept what the setter refuses.');
    }
    // R17-28 / R18-C3. THE OTHER HALF OF `assertRoyaltyValid`, WHICH STOPPED AT
    // THE RATIO.
    //
    // `SetRoyalty` now refuses a zero hash (410 ERR_ZERO_ADDRESS) and a
    // non-basechain destination (461 ERR_BAD_PAYOUT_WC) —
    // `emoji_nft_collection.tolk:262-291`. This builder still validated only the
    // numbers, so the exact state the setter refuses stayed DEPLOYABLE: a
    // collection whose `royalty_params` publishes `EQAAAA…` to every marketplace,
    // with no SETCODE and — for the destination, unlike the ratio — no way to
    // notice, because the getter answers happily and the harm lands on the
    // seller's cut of somebody else's sale.
    //
    // Same premise as everything above it: the constructor must not accept what
    // the setter refuses.
    if (destination === undefined || destination === null) {
        throw new Error('royalty destination is required (R17-28): SetRoyalty refuses addr_none.');
    }
    if (destination.hash.equals(Buffer.alloc(32, 0))) {
        throw new Error(
            'royalty destination is the ZERO address (R17-28). SetRoyalty refuses it with 410 ' +
            'ERR_ZERO_ADDRESS; deployed, royalty_params publishes an unspendable payout account ' +
            'to every marketplace, permanently.');
    }
    if (destination.workChain !== 0) {
        throw new Error(
            `royalty destination is on workchain ${destination.workChain}, not basechain (R17-28). ` +
            'SetRoyalty refuses it with 461 ERR_BAD_PAYOUT_WC — a basechain marketplace cannot ' +
            'route the split.');
    }
}

/** R8-1. Repoint the zone at a new record contract. Instant while bootstrapping,
 *  staged behind 48h once `LockHandover` has been pulled. */
export function setResolverBody(newResolver: Address, queryId = 0n): Cell {
    return beginCell().storeUint(0x61b4dd3a, 32).storeUint(queryId, 64)
        .storeAddress(newResolver).endCell();
}
/** Permissionless — the change was authorised when it was staged. */
export function applyResolverBody(queryId = 0n): Cell {
    return beginCell().storeUint(0x61b4dd3b, 32).storeUint(queryId, 64).endCell();
}
export function cancelResolverBody(queryId = 0n): Cell {
    return beginCell().storeUint(0x61b4dd3c, 32).storeUint(queryId, 64).endCell();
}

export function collectionStorageCell(c: CollectionConfig): Cell {
    assertDeployableCollection(c);
    // R7-11: the last ref is now `ops`, which carries the royalty inline
    // followed by the staged-handover slots. CollectionStorage was already at
    // TON's four-reference ceiling, so the new state nests here rather than
    // claiming a fifth ref that does not exist.
    //
    // CollectionStorage { vanitySalt, admin, minter, itemCode, collectionContent,
    //                     commonContent, ops }
    // CollectionOps     { royalty, dns(^), handoverLocked, pendingAdmin,
    //                     pendingAdminAt, pendingMinter, pendingMinterAt }
    // DnsConfig         { resolver, pendingResolver, pendingResolverAt }
    //
    // R8-1: the DNS pointer nests one level down because CollectionOps was
    // already ~900 bits and three more address-sized fields would overflow 1023.
    // `resolver` may be deployed as the collection's own address as a
    // placeholder; SetResolver repoints it during bootstrap wiring.
    const dns = beginCell()
        .storeAddress(c.resolver ?? c.admin)   // repointed by SetResolver
        .storeAddress(null)                    // pendingResolver = none
        .storeUint(0, 32)                      // pendingResolverAt
        .endCell();
    const ops = beginCell()
        .storeUint(c.royalty.numerator, 16)
        .storeUint(c.royalty.denominator, 16)
        .storeAddress(c.royalty.destination)
        .storeRef(dns)
        // R9-5: pendingContent, an optional ref. Declared AFTER `dns` in
        // CollectionOps, so it serialises here — Maybe flag then (no) ref.
        .storeMaybeRef(null)         // pendingContent = none
        // R14-7: pendingRoyalty, an optional ref declared immediately after
        // pendingContent in CollectionOps. SetRoyalty was the last instant setter
        // on this contract and now stages behind the same 48h as its six siblings.
        .storeMaybeRef(null)         // pendingRoyalty = none
        .storeBit(false)             // handoverLocked = false (bootstrap open)
        .storeAddress(null)          // pendingAdmin = none
        .storeUint(0, 32)            // pendingAdminAt
        .storeAddress(null)          // pendingMinter = none
        .storeUint(0, 32)            // pendingMinterAt
        .endCell();
    return beginCell()
        .storeUint(c.vanitySalt ?? 0n, 64)
        .storeAddress(c.admin)
        .storeAddress(c.minter)
        .storeRef(c.itemCode)
        .storeRef(c.collectionContent)
        .storeRef(c.commonContent)
        .storeRef(ops)
        .endCell();
}

export function collectionStateInit(code: Cell, c: CollectionConfig): StateInit {
    return { code, data: collectionStorageCell(c) };
}

export function collectionAddress(code: Cell, c: CollectionConfig): Address {
    return contractAddress(0, collectionStateInit(code, c));
}

// ---- item ----

export function itemInitStateCell(index: bigint, collection: Address): Cell {
    // ItemInitState { index, collection, owner: null, expiresAt: 0, isReserved: false,
    //                 emojiCount: 0, syncNonce: 0, content: null, label: null,
    //                 recordCount: 0, records: null }
    //
    // This cell is hashed into the item's ADDRESS, so it must byte-match
    // emoji_nft_item.tolk's ItemStorage and emoji_nft_collection.tolk's
    // ItemInitState field-for-field and in order. R12 appended the two record
    // fields to all three; tests/R10WireFormat.spec.ts derives the layout from the
    // contract source and will fail if they ever drift again.
    return beginCell()
        .storeUint(index, 256)
        .storeAddress(collection)
        .storeAddress(null)       // owner = addr_none
        .storeUint(0, 32)         // expiresAt
        .storeBit(false)          // isReserved
        .storeUint(0, 8)          // emojiCount (tier) — set on first mint
        .storeUint(0, 32)         // syncNonce  — set on first mint
        .storeBit(false)          // content = null (maybe-ref)
        .storeBit(false)          // R20-7 label = null (maybe-ref)
        .storeUint(0, 8)          // R12 recordCount
        .storeBit(false)          // R12 records = null (maybe-ref)
        .endCell();
}

export function itemAddress(itemCode: Cell, index: bigint, collection: Address): Address {
    return contractAddress(0, { code: itemCode, data: itemInitStateCell(index, collection) });
}

// ---- typed get-method readers ----
//
// R17-1's TEP-62 half. The item used to return the owner as a TVM `null` and the
// content as a `null` cell on an un-issued item, so `readAddress()` on
// `owner_address` — which is what the TEP says, what tongo/tonapi do, and what
// every copy-paste from the standard does — THREW ("Not a cell: null"). An
// indexer then had to choose between skipping the item, erroring the crawl, and
// attributing it to the collection; that is the literal GetGems `.ton`
// mis-attribution shape.
//
// Both methods now answer `any_address` (so an un-issued item is `addr_none`, a
// value every conformant reader already handles) and a non-null content cell.
// Emptiness is still readable: `addr_none`, or `expiresAt == 0 && !isReserved`,
// is an item that has never been issued.
//
// USE `readAddressOpt()` FOR THE OWNER, NEVER `readAddress()`. `@ton/core`'s
// `readAddress()` throws on `addr_none`; `readAddressOpt()` returns `null`. The
// collection slot is a real address and is safe to read strictly.

export interface NftData {
    /** TEP-62 `init?`. False on a deployed-but-never-issued shell. */
    init: boolean;
    /** The name hash. uint256 — read it as a bigint, never `readNumber()`. */
    index: bigint;
    collection: Address;
    /** `null` when the item exists but has never been issued (addr_none). */
    owner: Address | null;
    /** The TEP-64 URI suffix. Zero-length on an un-issued item, or on one
     *  repaired by `AdoptItem` (which has no truthful source for a suffix). */
    content: Cell;
}

/** TEP-62 `get_nft_data`. `st` is a `TupleReader` (`result.stack` / `.stackReader`). */
export function readNftData(st: {
    readBoolean(): boolean; readBigNumber(): bigint;
    readAddress(): Address; readAddressOpt(): Address | null; readCell(): Cell;
}): NftData {
    return {
        init: st.readBoolean(),
        index: st.readBigNumber(),
        collection: st.readAddress(),
        owner: st.readAddressOpt(),     // any_address: addr_none on an un-issued item
        content: st.readCell(),         // never null since R18
    };
}

export interface NameData {
    index: bigint;
    /** `null` when the item exists but has never been issued (addr_none). */
    owner: Address | null;
    expiresAt: number;
    emojiCount: number;
    isReserved: boolean;
}

/** Project-specific `get_name_data` — same `any_address` house rule. */
export function readNameData(st: {
    readBigNumber(): bigint; readNumber(): number;
    readAddressOpt(): Address | null; readBoolean(): boolean;
}): NameData {
    return {
        index: st.readBigNumber(),
        owner: st.readAddressOpt(),
        expiresAt: st.readNumber(),
        emojiCount: st.readNumber(),
        isReserved: st.readBoolean(),
    };
}

// ---- message bodies ----

export function mintBody(p: {
    queryId?: bigint;
    nameHash: bigint;
    owner: Address;
    expiresAt: number;      // 0 = never (reserved)
    isReserved: boolean;
    emojiCount?: number;    // tier stored on the item (1..7)
    syncNonce?: number;     // F-12 anti-stale-sync
    /** R14-3: the registrar's AdoptItem repair bit. The collection zeroes it for
     *  any sender that is not the minter, so setting it here from an admin key
     *  proves nothing — which is exactly the property tests should attack. */
    adopt?: boolean;
    individualContent: Cell;
    /** R20-7: raw UTF-8 name bytes, one cell, so the item can serve get_domain.
     *  The collection ZEROES it for any sender that is not the minter — an admin
     *  Mint's nameHash has no preimage it can check — so passing it from an admin
     *  key proves nothing, which is the property tests should attack. */
    label?: Cell | null;
}): Cell {
    return beginCell()
        .storeUint(Op.mint, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.nameHash, 256)
        .storeAddress(p.owner)
        .storeUint(p.expiresAt, 32)
        .storeBit(p.isReserved)
        .storeUint(p.emojiCount ?? 0, 8)
        .storeUint(p.syncNonce ?? 1, 32)
        .storeBit(p.adopt ?? false)
        .storeRef(p.individualContent)
        .storeMaybeRef(p.label ?? null)      // R20-7
        .endCell();
}

/** The COLLECTION's `UpdateExpiryReq`: it is routing, so it carries the nameHash. */
export function updateExpiryBody(p: {
    queryId?: bigint;
    nameHash: bigint;
    newExpiresAt: number;
    /** R16-2: the issuance the REGISTRY records for this name. The collection is a
     *  pure relay for it; the item compares it against its own. Defaults to 0,
     *  which is the nonce a hammer-issued item carries, so an ad-hoc adversarial
     *  call cannot accidentally land on the exempt path for a re-issued name. */
    syncNonce?: number;
}): Cell {
    return beginCell()
        .storeUint(Op.updateExpiry, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.nameHash, 256)
        .storeUint(p.newExpiresAt, 32)
        .storeUint(p.syncNonce ?? 0, 32)
        .endCell();
}

/** The ITEM's `UpdateExpiry` — SAME OPCODE, DIFFERENT SHAPE.
 *
 *  An item already knows which name it is, so its layout has no `nameHash`:
 *      collection : op | queryId | nameHash:256 | newExpiresAt:32
 *      item       : op | queryId |                newExpiresAt:32
 *
 *  Only `updateExpiryBody` existed, so any test aiming this at an item sent 256
 *  extra bits: the item read the top 32 bits of the nameHash as `newExpiresAt`
 *  and left the rest as residue. The item's own
 *  `assert(senderAddress == collection) throw ERR_NOT_COLLECTION` was therefore
 *  never attacked directly — and an ad-hoc attempt with the wrong builder would
 *  have failed for the wrong reason and read as a pass.
 *
 *  That guard is the only thing standing between a stranger and an arbitrary
 *  expiry write on any item, so it needs a builder that can actually reach it.
 *
 *  R12-1-FIX added the trailing `authoritative` bit. It means the same thing it
 *  means on `InitOrReassign`: the write originated at the MINTER (the registrar),
 *  which owns the term and has already ruled on it, so the item must not re-rule
 *  on its own stale replica and wipe the holder's records. The collection sets it
 *  from `senderAddress == minter`; it is NOT settable from outside. Defaults to
 *  false here so an ad-hoc adversarial call gets the conservative path.
 */
export function itemUpdateExpiryBody(p: {
    queryId?: bigint;
    newExpiresAt: number;
    authoritative?: boolean;
    /** R16-2: the registry's nonce for this name. The item exempts the record wipe
     *  only when the write is authoritative AND this matches its own `syncNonce` —
     *  i.e. the extension is about the issuance this item actually holds. Defaults
     *  to 0 for the same conservative reason `authoritative` defaults to false. */
    syncNonce?: number;
}): Cell {
    return beginCell()
        .storeUint(Op.updateExpiry, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.newExpiresAt, 32)
        .storeBit(p.authoritative ?? false)
        .storeUint(p.syncNonce ?? 0, 32)
        .endCell();
}

/** The ITEM's `InitOrReassign`, as the collection emits it. Only reachable via a
 *  mint in production; a builder exists so the item's `ERR_NOT_COLLECTION` arm
 *  can be attacked directly rather than only transitively. */
export function initOrReassignBody(p: {
    queryId?: bigint;
    owner: Address;
    expiresAt: number;
    isReserved?: boolean;
    emojiCount?: number;
    syncNonce?: number;
    authoritative?: boolean;
    /** R14-3: repair re-stamp. See the item's adopt branch. */
    adopt?: boolean;
    individualContent: Cell;
    /** R20-7: raw UTF-8 name bytes, one cell. Null on the adopt/repair path. */
    label?: Cell | null;
}): Cell {
    return beginCell()
        .storeUint(Op.initOrReassign, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeAddress(p.owner)
        .storeUint(p.expiresAt, 32)
        .storeBit(p.isReserved ?? false)
        .storeUint(p.emojiCount ?? 2, 8)
        .storeUint(p.syncNonce ?? 1, 32)
        // R9-4. FIELD ORDER, AND THE MAYBE BIT.
        //
        // The struct is `content: cell?` THEN `authoritative: bool`, and a Tolk
        // `cell?` serialises as a Maybe: one flag bit, then the ref. This builder
        // wrote the bool first and a bare `storeRef` — 437 bits against the
        // collection's real 438, with the parser reading the authoritative bit as
        // the content Maybe-flag.
        //
        // Not exploitable: only the collection may send this op, and the
        // collection builds it correctly. It is an AUDIT-SURFACE defect, which is
        // worse than it sounds — the item's `InitOrReassign` handler holds the
        // reassign guard, the R8-11 isReserved monotonicity and the R7-10
        // authoritative bypass, and none of them could be driven directly from
        // this repo. A test using this builder got exit 9 and read as "correctly
        // rejected". Exactly what `itemUpdateExpiryBody`'s docstring warns about.
        .storeMaybeRef(p.individualContent)
        .storeMaybeRef(p.label ?? null)      // R20-7
        .storeBit(p.authoritative ?? false)
        // R14-3: same lesson as R9-4 above — the adopt branch carries the item's
        // only nonce-mismatch guard, so a builder that cannot reach it means the
        // guard cannot be attacked directly. Defaults false: an ad-hoc call gets
        // the conservative (re)issuance path.
        .storeBit(p.adopt ?? false)
        .endCell();
}

/** TEP-62 `transfer`.
 *
 *  `forward_payload` is declared `(Either Cell ^Cell)` in the TEP-62 TL-B, so a
 *  conformant body carries a prefix bit: 0 = the payload is inline in the
 *  remaining bits, 1 = it is in a ref. This builder wrote NEITHER — no bit when
 *  there was no payload, and a bare `storeSlice` when there was.
 *
 *  The contract parses `forwardPayload: RemainingBitsAndRefs` and so accepts
 *  both, which is why nothing broke. But it meant every transfer in the repo was
 *  a non-conformant body, and the shape a real marketplace sends — Either bit
 *  set, payload in a ref, `custom_payload` present — had never been run through
 *  this contract at all.
 *
 *  `conformant` defaults to true and emits the standards shape. Pass false to
 *  reproduce the legacy body.
 *
 *  =========================================================================
 *  R16-5 / FLOOR-3 — THE VALUE FLOOR, WHICH WAS IN NO DOCUMENT UNTIL R25
 *  =========================================================================
 *  The message carrying this body must attach at least
 *
 *      forward_amount + 0.04 GRAM     (NOTIFY_VALUE 0.02 + MIN_TRANSFER_GAS 0.02)
 *
 *  Measured on a live node by bisection, to the nanoton: the largest REFUSED
 *  value is 39,999,999 and the smallest ACCEPTED is 40,000,000.
 *
 *  AND THE REFUSAL IS A `throw`, NOT A REFUND. `emoji_nft_item.tolk` has no
 *  `refundAndStop` anywhere — every `AskTransfer` guard is `assert … throw`
 *  (412 `ERR_INSUFFICIENT_VALUE`). On TVM a throw returns the value only if the
 *  SENDER set the bounce flag, and R8-12 measured OpenMask stripping it live.
 *  So a bounce-stripping wallet that under-funds loses its whole attachment,
 *  silently, with the name still where it was.
 *
 *  R20-1 closed the sharp half: the floor was 0.21 GRAM when the finding was
 *  written, which no mainstream wallet's default cleared. At 0.04 it sits under
 *  Tonkeeper's 0.05 and MyTonWallet's 0.1 defaults, so the common paths are
 *  safe. What remains is the hand-rolled integration — attach at least
 *  `forward_amount + 0.04`, and SET THE BOUNCE FLAG.
 *
 *  `ResyncOwner` carries the same 0.04 floor, for the same reason.
 */
export function transferBody(p: {
    queryId?: bigint;
    newOwner: Address;
    responseDestination?: Address | null;
    customPayload?: Cell | null;
    forwardTonAmount?: bigint;
    forwardPayload?: Cell | null;
    /** true (default): Either-bit encoding. false: the pre-R7-14 raw layout. */
    conformant?: boolean;
}): Cell {
    const conformant = p.conformant ?? true;
    const b = beginCell()
        .storeUint(Op.transfer, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeAddress(p.newOwner)
        .storeAddress(p.responseDestination ?? null);

    if (p.customPayload) b.storeBit(true).storeRef(p.customPayload);
    else b.storeBit(false);

    b.storeCoins(p.forwardTonAmount ?? 0n);

    if (!conformant) {
        if (p.forwardPayload) b.storeSlice(p.forwardPayload.beginParse());
        return b.endCell();
    }
    // Either Cell ^Cell — a ref keeps the payload intact regardless of size,
    // which is what wallets and marketplaces actually send.
    if (p.forwardPayload) b.storeBit(true).storeRef(p.forwardPayload);
    else b.storeBit(false);
    return b.endCell();
}

export function getStaticDataBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(Op.getStaticData, 32).storeUint(queryId, 64).endCell();
}

export function getRoyaltyParamsBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(Op.getRoyaltyParams, 32).storeUint(queryId, 64).endCell();
}

/**
 * R7-11. ChangeAdmin and SetMinter now STAGE a change behind a fixed 48-hour
 * timelock; these finish or abort it.
 *
 *   ChangeAdmin(next) -> wait 48h -> AcceptAdmin() sent BY `next` itself
 *   SetMinter(next)   -> wait 48h -> ApplyMinter() sent by anyone
 *
 * The admin handover requires the successor to accept from their own address,
 * so a handover to a typo'd address can never complete. The minter change is
 * finished permissionlessly, because the change was already authorised when it
 * was staged and a lost admin key should not be able to strand it.
 *
 * Watch `handover()` for both pending slots — that getter is the whole point of
 * the delay.
 */
export function acceptAdminBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x94e81069, 32).storeUint(queryId, 64).endCell();
}
export function cancelAdminBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x94e8106a, 32).storeUint(queryId, 64).endCell();
}
export function applyMinterBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x61b4dd36, 32).storeUint(queryId, 64).endCell();
}
export function cancelMinterBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x61b4dd37, 32).storeUint(queryId, 64).endCell();
}
/** ONE-WAY. Pull this once deploy-time wiring is verified — after it, every
 *  admin/minter change is staged behind the 48h timelock, forever. */
export function lockHandoverBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x61b4dd38, 32).storeUint(queryId, 64).endCell();
}
export const COLLECTION_HANDOVER_TIMELOCK = 172800;   // 48h, fixed in the contract

/**
 * R24-4. "COLLECTION, TELL YOUR MINTER YOU EXIST." — step 2 of wiring.
 *
 * The registrar's `SetNftCollection` no longer writes the live pointer; it
 * STAGES it (`pendingNftCollection()`), and promotes it only on a
 * `ConfirmNftCollection` that arrives FROM the staged address. This op is what
 * sends that message. So the deploy runbook is two messages, from two admins:
 *
 *   1. registrar admin  -> registrar:  `setNftCollectionBody(collection)`
 *   2. collection admin -> collection: `announceMinterBody()`
 *
 * It carries NO address argument on purpose. The destination is
 * `storage.minter` — the field this contract already maintains, already guards
 * with the 48h staged handover, and already trusts as the only address allowed
 * to mint. The two contracts therefore verify each other from opposite
 * directions using only state each already owns ("I accept only from the address
 * I staged" / "I announce only to the address I already obey"), and an address
 * parameter would reintroduce exactly the fat-finger surface the handshake
 * exists to remove.
 *
 * Admin-only (a deploy-runbook step, not an operating lever) and freely
 * REPEATABLE: the registrar's side is idempotent — a second announce for an
 * already-promoted pointer finds nothing staged and refuses with 481 — so an
 * under-funded or lost message is retried, never recovered from. Send enough
 * value to cover the onward message; the collection forwards, it does not fund.
 */
export function announceMinterBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(Op.announceMinter, 32).storeUint(queryId, 64).endCell();
}

export function setMinterBody(newMinter: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(Op.setMinter, 32).storeUint(queryId, 64).storeAddress(newMinter).endCell();
}

export function changeAdminBody(newAdmin: Address, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(Op.changeAdmin, 32).storeUint(queryId, 64).storeAddress(newAdmin).endCell();
}

export function setContentBody(collectionContent: Cell, commonContent: Cell, queryId: bigint = 0n): Cell {
    return beginCell()
        .storeUint(Op.setContent, 32)
        .storeUint(queryId, 64)
        .storeRef(collectionContent)
        .storeRef(commonContent)
        .endCell();
}

/** R9-5. Permissionless — the change was authorised when it was staged. */
export function applyContentBody(queryId = 0n): Cell {
    return beginCell().storeUint(0x72c5ee47, 32).storeUint(queryId, 64).endCell();
}
export function cancelContentBody(queryId = 0n): Cell {
    return beginCell().storeUint(0x72c5ee48, 32).storeUint(queryId, 64).endCell();
}

/**
 * R14-7. STAGED behind the 48h handover timelock once `LockHandover` is pulled,
 * exactly like SetMinter / SetResolver / SetContent. Before the lock it still
 * applies immediately — that is the deploy-time bootstrap carve-out.
 *
 * It used to apply INSTANTLY and RETROACTIVELY at all times, and it was the last
 * setter on this contract that did: `get_royalty_params` is read at SALE time by
 * every marketplace, so one message re-priced the secondary cut of every item
 * ever minted, on the next block, with `LockHandover` not covering it at all.
 *
 * Finish with `applyRoyaltyBody()` after 48h (permissionless), or abandon with
 * `cancelRoyaltyBody()` (admin). `handover_royalty()` reads the staged value.
 */
export function setRoyaltyBody(r: RoyaltyParams, queryId: bigint = 0n): Cell {
    return beginCell().storeUint(Op.setRoyalty, 32).storeUint(queryId, 64).storeRef(royaltyCell(r)).endCell();
}
/** R14-7. Permissionless — the change was authorised when it was staged. */
export function applyRoyaltyBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x83d6ff58, 32).storeUint(queryId, 64).endCell();
}
export function cancelRoyaltyBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x83d6ff59, 32).storeUint(queryId, 64).endCell();
}

// --- hardening additions ---

// Fix #1: permissionless desync heal on the item
/**
 * R12. The holder writes a TEP-81 record on their OWN name's item.
 *
 * DISTINCT opcode from the shared resolver's SetRecord, and a distinct shape:
 *
 *     resolver (0xd4255c7a) : op | queryId | labelHash:256 | category:256 | Maybe
 *     item     (0x7e5a9c02) : op | queryId |                 category:256 | Maybe
 *
 * An item already knows which name it is, so it has no `labelHash`. The two are
 * prefix-compatible and Tolk's `lazy` parsing does not reject trailing bits, so
 * the resolver's body aimed at an item used to be silently misread (R12-3). The
 * item now (a) has its own opcode and (b) asserts the body is EXACTLY 353 bits —
 * 32+64+256+1 — rejecting anything else with exit 418 (R12-3-GAP), because
 * changing one opcode constant while keeping the old builder is the obvious and
 * wrong response to a rejected message.
 *
 * Aim this at `itemAddress(itemCode, nameHash, collection)`, not at the collection.
 *
 *   record = null deletes the category.
 */
export function itemSetRecordBody(p: {
    queryId?: bigint;
    category: bigint;
    record?: Cell | null;
}): Cell {
    return beginCell()
        .storeUint(Op.setRecord, 32)
        .storeUint(p.queryId ?? 0n, 64)
        .storeUint(p.category, 256)
        .storeMaybeRef(p.record ?? null)
        .endCell();
}

export function resyncOwnerBody(queryId: bigint = 0n): Cell {
    return beginCell().storeUint(0x7e5a9c01, 32).storeUint(queryId, 64).endCell();
}
