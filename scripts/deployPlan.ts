/**
 * deployPlan.ts — THE ONE DESCRIPTION OF WHAT A DEPLOYMENT IS.
 *
 * ============================================================================
 * R13-1. THE DEPLOY SCRIPT AND THE THING THAT VERIFIES IT MUST NOT BE TWO
 * DIFFERENT OPINIONS.
 * ============================================================================
 *
 * `scripts/deploy-localnet.ts` computed its storage cells inline, and
 * `tests/*` computed theirs inline, and `docs/*` described a third version in
 * prose. That is exactly how `SetResolver` went missing from the launch list for
 * a round (docs/LAUNCH_READINESS.md says so itself) and how the R12 delegation
 * inversion survived in five documents.
 *
 * So the deployment is DATA here, and everything else reads it:
 *
 *   scripts/deploy-localnet.ts    turns the plan into transactions on a node
 *   scripts/preflight-check.ts    checks a live chain against the plan
 *   tests/R13LocalnetRehearsal    runs the identical plan in @ton/sandbox
 *
 * A change to what we deploy is a change to ONE function, and the sandbox test
 * and the real deploy cannot drift.
 *
 * ---------------------------------------------------------------------------
 * WHAT R12 CHANGED ABOUT THIS FILE'S CONTENT, AND WHY THE DEFAULTS ARE WHAT
 * THEY ARE
 * ---------------------------------------------------------------------------
 * The resolution chain as of R12 is
 *
 *   .ton root -> .ton collection -> emojiverse.ton ITEM -> OUR COLLECTION
 *                -> our per-name ITEM -> wallet record
 *
 * The COLLECTION is the router. `emoji_resolver_v2.tolk` is legacy and inert:
 * `resolverCount()` is 0 in the shipping config and the collection's
 * `dnsresolve` does not read `dns.resolver` at all. Therefore:
 *
 *   - `withLegacyResolver` defaults to FALSE. The old deploy script deployed the
 *     resolver and pointed the collection at it, which cost 5 TON and produced a
 *     `collection_resolver()` that names a contract no query ever reaches
 *     (tests/R12FalloutAudit.spec.ts F-8, "a lying getter").
 *   - `SetResolver` is still sent, but it points the collection AT ITSELF, so
 *     the one getter an integrator reads to find "which contract does this zone
 *     delegate to" answers with the address that actually answers. `dnsresolve`
 *     ignores the field either way; this is about not publishing a wrong answer.
 *   - `AddResolver` is never sent. `resolvers: []` at construction, and it stays
 *     that way.
 */
import { Address, Cell, contractAddress } from '@ton/core';
import { createHash } from 'crypto';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    DEFAULT_ADMIN_TIMELOCK, DEFAULT_PERMANENT_PRICE, DEFAULT_REFERRAL_BPS, Prices,
    setNftCollectionBody,
} from '../wrappers/EmojiRegistrarV4';
import {
    collectionStorageCell, offchainContentCell, uriPrefixCell, setResolverBody, itemAddress,
    announceMinterBody,
} from '../wrappers/EmojiNft';
import { resolverStorageCell } from '../wrappers/EmojiResolverV2';

/** The four artifacts `node build.mjs` produces that this system deploys. */
export const ARTIFACTS = [
    'emoji_registrar_v4', 'emoji_nft_collection', 'emoji_nft_item', 'emoji_resolver_v2',
] as const;
export type Artifact = typeof ARTIFACTS[number];

/** 16 hex chars, upper case — the form README_BACKEND.md and the docs quote. */
export function shortHash(c: Cell): string {
    return c.hash().toString('hex').slice(0, 16).toUpperCase();
}

export interface DeployPlanOptions {
    /** Deployer / admin / royalty destination unless overridden. */
    admin: Address;
    /** Ed25519 public key of the attestation signer (32 bytes). */
    signerPublicKey: Buffer;
    /** Code loader: name -> Cell. Injected so tests and the CLI share this file. */
    code: (name: Artifact) => Cell;

    /** scripts/mine-vanity-address.ts output. Changes the collection ADDRESS only. */
    vanitySalt?: bigint;
    /** TEP-64 offchain URI for the collection itself. */
    collectionUri?: string;
    /** Base URI for items. MUST end in '/' — assertDeployableCollection enforces it. */
    commonUri?: string;
    royaltyNumerator?: number;
    royaltyDenominator?: number;
    royaltyDestination?: Address;
    feeDestination?: Address;
    referralBps?: number;
    prices?: Prices;
    commitMinDelay?: number;
    commitMaxAge?: number;
    adminTimelock?: number;
    permanentPrice?: bigint;
    /**
     * Deploy `emoji_resolver_v2.tolk` alongside. DEFAULT FALSE — see the header.
     * Even when true it is NOT added to the registrar (`AddResolver` is never in
     * the plan); it is deployed inert so a legacy integration can be exercised.
     */
    withLegacyResolver?: boolean;
    /** Deploy value per contract, in nanoton. */
    registrarValue?: bigint;
    collectionValue?: bigint;
    resolverValue?: bigint;
}

export interface PlanDeploy {
    label: string;
    address: Address;
    code: Cell;
    data: Cell;
    /** nanoton to attach to the deploying message */
    value: bigint;
}

export interface PlanWiring {
    label: string;
    to: Address;
    value: bigint;
    body: Cell;
    /** Human note printed alongside, and repeated in the runbook. */
    why: string;
}

export interface DeployPlan {
    admin: Address;
    registrar: Address;
    collection: Address;
    /** null unless withLegacyResolver — R12 ships without it. */
    resolver: Address | null;
    registrarStorage: Cell;
    collectionStorage: Cell;
    resolverStorage: Cell | null;
    itemCode: Cell;
    codeHashes: Record<string, string>;
    deploys: PlanDeploy[];
    wiring: PlanWiring[];
    /** Exactly what was baked in, for the machine-readable summary. */
    config: DeployedConfig;
    /** Where this name's NFT item — and therefore its records — will live. */
    itemFor: (nameHash: bigint) => Address;
}

/** The subset of the plan that a preflight check re-derives and compares. */
export interface DeployedConfig {
    admin: string;
    feeDestination: string;
    signerPublicKey: string;
    vanitySalt: string;
    collectionUri: string;
    commonUri: string;
    royalty: { numerator: number; denominator: number; destination: string };
    prices: { p2: string; p3: string; p4: string; p5: string; p67: string };
    permanentPrice: string;
    commitMinDelay: number;
    commitMaxAge: number;
    referralBps: number;
    adminTimelock: number;
    /** R12: always 0. If this is ever non-zero the deployment is wrong. */
    resolverCount: 0;
    withLegacyResolver: boolean;
}

export const DEFAULT_COLLECTION_URI = 'https://emojiverse.example/collection.json';
export const DEFAULT_COMMON_URI = 'https://emojiverse.example/item/';

/**
 * R26-REVIEW-2. THE PLACEHOLDER PREDICATE, EXPORTED ONCE, BECAUSE THERE WERE
 * ALREADY TWO OF THEM AND NEITHER ONE RAN ON THE DEPLOY PATH.
 *
 * The two defaults above are RFC 2606 reserved names. Two scripts already refuse
 * them, with two independently written regexes, neither exported:
 *
 *   scripts/verify-metadata.ts:59       /example|PLACEHOLDER|localhost/i
 *   scripts/mine-vanity-address.ts:145  /example\.(com|net|org)|emojiverse\.example
 *                                        |localhost|127\.0\.0\.1/i
 *
 * `scripts/deploy-localnet.ts` is on neither list: it takes both defaults
 * silently. MEASURED on this build, a default deploy into @ton/sandbox composes
 * `https://emojiverse.example/item/🧪🧪` and preflight reports 39 checks, 0 FAIL
 * — I-2 included, at FAIL severity — because I-2 compares the chain's composed
 * URI against THE PLAN'S OWN base, and a plan carrying the placeholder agrees
 * with itself. The one tool that would have caught it, verify-metadata.ts, is
 * not in the launch sequence.
 *
 * What ships: every NFT minted before somebody notices is a blank tile in
 * Tonkeeper, GetGems and tonviewer, because RFC 2606 §3 reserves `.example`
 * precisely so that it can never resolve. It IS recoverable — `get_nft_content`
 * reads `commonContent` at call time, so ONE `SetContent` repoints every item
 * ever minted — but only while `LockHandover` is unpulled (after it, the change
 * is staged 48 h), and only if somebody notices.
 *
 * This regex is the UNION of the two above plus the literal `PLACEHOLDER`. The
 * loopback spellings are the same five `deploy-localnet.ts`'s `LOCAL_ENDPOINT`
 * regex already enumerates: a guard that catches `localhost` and misses `[::1]`
 * is exactly the half-guard that file avoided.
 *
 * FALSE POSITIVES ARE THE CHEAP DIRECTION, deliberately. A wrongly flagged host
 * costs one argued-with preflight row; a miss costs every name minted between
 * launch and the first person to open GetGems.
 */
// Ordered specific-first: JS alternation is leftmost-FIRST, so at the position
// where `emojiverse.example` starts, listing it before the bare `\bexample\b`
// is what makes the reported marker name the whole placeholder host instead of
// five of its characters.
export const PLACEHOLDER_URI_RE =
    /emojiverse\.example|example\.(com|net|org)|\bexample\b|PLACEHOLDER|localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal/i;

/** The placeholder token `uri` tripped on, or null. Named so a check can print
 *  WHICH substring matched rather than "it looked wrong". */
export function placeholderUriMarker(uri: string): string | null {
    const m = PLACEHOLDER_URI_RE.exec(uri);
    return m ? m[0] : null;
}

/**
 * R26-REVIEW-2. `#` OR `?` IN THE BASE URI COLLAPSES THE ENTIRE COLLECTION ONTO
 * ONE URL, AND EVERY RULE THAT EXISTS TODAY ACCEPTS IT.
 *
 * `assertDeployableCollection` (wrappers/EmojiNft.ts:363) enforces five things
 * on `commonContent`: zero refs, <= 900 bits, non-empty, byte-aligned, and a
 * trailing `/`. MEASURED on this build, `https://api.example.xyz/item#/` passes
 * all five — 240 bits, 0 refs, byte-aligned, ends in `/` — and
 * `collectionStorageCell` accepts it.
 *
 * `get_nft_content` then concatenates with no separator, and the name becomes a
 * URI fragment:
 *
 *     https://api.example.xyz/item#/🚀🌙  ->  GET https://api.example.xyz/item
 *     https://api.example.xyz/item#/🧪🧪  ->  GET https://api.example.xyz/item
 *     https://api.example.xyz/item#/❤️❤️  ->  GET https://api.example.xyz/item
 *
 * Three names, one request, byte-identical on the wire: a fragment is never sent
 * to the origin at all. `?` is the same failure one degree weaker — the name
 * lands in the query string, so every name still hits ONE route, and any CDN
 * whose cache key ignores the query (the common default) serves one object for
 * the whole namespace. Both were measured; both were accepted.
 *
 * Scanned as BYTES rather than characters because that is the level the damage
 * happens at, and because it cannot false-positive: every byte of a multi-byte
 * UTF-8 sequence is >= 0x80, so an emoji inside the base URI can never produce a
 * 0x23 or a 0x3F.
 *
 * NOT a contract change. The bytes are already deployed-and-immutable by the
 * time TVM sees them, and `SetContent`'s on-chain rules are the same five; this
 * guard plus preflight I-4 is the whole remedy, as decided in R26-REVIEW.
 */
export function fragmentOrQueryByte(uri: string): { byte: number; char: string; at: number } | null {
    const b = Buffer.from(uri, 'utf8');
    for (let i = 0; i < b.length; i++) {
        if (b[i] === 0x23 || b[i] === 0x3f) {
            return { byte: b[i], char: String.fromCharCode(b[i]), at: i };
        }
    }
    return null;
}

export function buildDeployPlan(o: DeployPlanOptions): DeployPlan {
    const admin = o.admin;
    const feeDestination = o.feeDestination ?? admin;
    const royaltyDestination = o.royaltyDestination ?? admin;
    const prices = o.prices ?? DEFAULT_PRICES;
    const commitMinDelay = o.commitMinDelay ?? DEFAULT_COMMIT_MIN_DELAY;
    const commitMaxAge = o.commitMaxAge ?? DEFAULT_COMMIT_MAX_AGE;
    const referralBps = o.referralBps ?? DEFAULT_REFERRAL_BPS;
    const adminTimelock = o.adminTimelock ?? DEFAULT_ADMIN_TIMELOCK;
    const permanentPrice = o.permanentPrice ?? DEFAULT_PERMANENT_PRICE;
    const vanitySalt = o.vanitySalt ?? 0n;
    const collectionUri = o.collectionUri ?? DEFAULT_COLLECTION_URI;
    const commonUri = o.commonUri ?? DEFAULT_COMMON_URI;
    const royaltyNumerator = o.royaltyNumerator ?? 5;
    const royaltyDenominator = o.royaltyDenominator ?? 100;
    const withLegacyResolver = o.withLegacyResolver ?? false;

    if (o.signerPublicKey.length !== 32) {
        throw new Error(`signerPublicKey must be 32 bytes, got ${o.signerPublicKey.length}`);
    }

    // R26-REVIEW-2. The byte scan described above `fragmentOrQueryByte`, on the
    // one value that gets CONCATENATED with every name in the collection.
    //
    // It throws HERE and not only in `assertDeployableCollection` because the
    // plan is the layer every deploy path shares: scripts/deploy-localnet.ts,
    // scripts/preflight-check.ts's plan rebuild, tests/R13LocalnetRehearsal and —
    // the one that matters — scripts/mine-vanity-address.ts, which goes through
    // `vanityProbe` -> `buildDeployPlan` and mines the collection ADDRESS against
    // the resulting storage cell. That miner commits the operator to the URI
    // before anything downstream could reject it, and after the first mint the
    // salt cannot be changed at all, because every item address derives from the
    // collection address.
    //
    // `collectionUri` is deliberately NOT scanned: it is a complete URL that is
    // fetched as-is, not a prefix, so a `#` in it costs one broken collection
    // tile rather than collapsing every name in the namespace onto one URL.
    const breaker = fragmentOrQueryByte(commonUri);
    if (breaker) {
        throw new Error(
            `commonUri "${commonUri}" contains '${breaker.char}' (0x${breaker.byte.toString(16)}) `
          + `at byte ${breaker.at}. get_nft_content concatenates this prefix with the name and no `
          + `separator, so EVERY name in the collection composes one URL: everything after `
          + `'${breaker.char}' is a fragment/query, never a path segment. Measured: `
          + `"https://api.example.xyz/item#/" passes all five assertDeployableCollection rules `
          + `(240 bits, 0 refs, byte-aligned, trailing '/') and then answers 🚀🌙, 🧪🧪 and ❤️❤️ `
          + `with the byte-identical request GET https://api.example.xyz/item. Use a base URI `
          + `whose per-name part is a PATH segment.`);
    }

    const regCode = o.code('emoji_registrar_v4');
    const colCode = o.code('emoji_nft_collection');
    const itemCode = o.code('emoji_nft_item');
    const resCode = o.code('emoji_resolver_v2');

    // The registrar's address depends on its storage, which names the collection
    // as `null` — the collection is wired in afterwards with SetNftCollection.
    // The collection's address depends on the registrar (its `minter`). So the
    // order is forced: registrar storage first, then collection, then one message.
    const registrarStorage = registrarV2StorageCell({
        admin,
        adminTimelock,
        config: {
            feeDestination,
            signerPublicKey: o.signerPublicKey,
            nftCollection: null,          // SetNftCollection, below
            prices,
            commitMinDelay,
            commitMaxAge,
            referralBps,
            permanentPrice,
            partners: [],
        },
        resolvers: [],                    // R12: ZERO. Never AddResolver.
    });
    const registrar = contractAddress(0, { code: regCode, data: registrarStorage });

    const collectionStorage = collectionStorageCell({
        vanitySalt,
        admin,
        minter: registrar,
        itemCode,
        // V7-31: collectionContent carries the TEP-64 0x01 tag itself because
        // get_collection_data returns it verbatim; commonContent must stay RAW
        // because get_nft_content prepends the tag. Not symmetric on purpose.
        collectionContent: offchainContentCell(collectionUri),
        commonContent: uriPrefixCell(commonUri),
        royalty: {
            numerator: royaltyNumerator,
            denominator: royaltyDenominator,
            destination: royaltyDestination,
        },
    });
    const collection = contractAddress(0, { code: colCode, data: collectionStorage });

    const resolverStorage = withLegacyResolver
        ? resolverStorageCell({ admin, registrar })
        : null;
    const resolver = resolverStorage
        ? contractAddress(0, { code: resCode, data: resolverStorage })
        : null;

    const deploys: PlanDeploy[] = [
        {
            label: 'registrar', address: registrar, code: regCode, data: registrarStorage,
            value: o.registrarValue ?? 20_000_000_000n,
        },
        {
            label: 'collection', address: collection, code: colCode, data: collectionStorage,
            value: o.collectionValue ?? 5_000_000_000n,
        },
    ];
    if (resolver && resolverStorage) {
        deploys.push({
            label: 'resolver(legacy)', address: resolver, code: resCode, data: resolverStorage,
            value: o.resolverValue ?? 5_000_000_000n,
        });
    }

    const wiring: PlanWiring[] = [
        {
            label: 'SetNftCollection -> registrar  (R24-4: STAGES the pointer)',
            to: registrar, value: 200_000_000n,
            body: setNftCollectionBody(collection),
            why: 'without it, a Reveal takes the money and mints no NFT — and the NFT '
               + 'item is where the name\'s records live, so nothing resolves either. '
               + 'R24-4: this only STAGES the pointer into Aux.pendingNftCollection; '
               + 'the live cfg.nftCollection is written by the AnnounceMinter step below',
        },
        {
            // R24-4. THE SECOND HALF OF THE HANDSHAKE, AND IT IS NOT OPTIONAL.
            //
            // The registrar promotes the staged pointer only on a
            // ConfirmNftCollection that arrives FROM the staged address, and the
            // only thing that can send one is the collection's own AnnounceMinter
            // — addressed to `storage.minter`, so neither contract is told an
            // address it does not already hold. A wrong-but-live pointer (a
            // wallet, a stale collection, a typo onto a real account) therefore
            // cannot complete the handshake, which is the failure this replaces:
            // such an address silently accepted the first MintFwd, the reveal
            // still returned exit 0 with totalNames = 1, and V7-18b's
            // `totalNames == 0` gate then answered 405 to the repair FOREVER.
            //
            // Value is carried onward with mode 64, so this message pays for the
            // registrar's promotion too.
            label: 'AnnounceMinter -> collection  (R24-4: the collection ACKNOWLEDGES)',
            to: collection, value: 200_000_000n,
            body: announceMinterBody(),
            why: 'nftCollection() reads null until this lands, and the registrar mints '
               + 'nothing before it. Re-staging is free while unconfirmed, so this step '
               + 'is retryable rather than one-shot — that is the whole operability win',
        },
        {
            label: 'SetResolver -> collection (points at ITSELF)',
            to: collection, value: 200_000_000n,
            body: setResolverBody(collection),
            why: 'R12: dnsresolve routes to the per-name ITEM and never reads this field, '
               + 'but collection_resolver() is the getter integrators read to find the '
               + 'zone\'s delegation target. It ships pointing at `admin`. Pointing it at '
               + 'the collection makes the published answer the true one '
               + '(tests/R12FalloutAudit.spec.ts F-8)',
        },
    ];
    // NOTE the absence of AddResolver. It is not an oversight; see the header.

    const config: DeployedConfig = {
        admin: admin.toString({ bounceable: true, urlSafe: true }),
        feeDestination: feeDestination.toString({ bounceable: true, urlSafe: true }),
        signerPublicKey: o.signerPublicKey.toString('hex'),
        vanitySalt: vanitySalt.toString(),
        collectionUri,
        commonUri,
        royalty: {
            numerator: royaltyNumerator,
            denominator: royaltyDenominator,
            destination: royaltyDestination.toString({ bounceable: true, urlSafe: true }),
        },
        prices: {
            p2: prices.p2.toString(), p3: prices.p3.toString(), p4: prices.p4.toString(),
            p5: prices.p5.toString(), p67: prices.p67.toString(),
        },
        permanentPrice: permanentPrice.toString(),
        commitMinDelay, commitMaxAge, referralBps, adminTimelock,
        resolverCount: 0,
        withLegacyResolver,
    };

    return {
        admin, registrar, collection, resolver,
        registrarStorage, collectionStorage, resolverStorage,
        itemCode,
        codeHashes: {
            emoji_registrar_v4: shortHash(regCode),
            emoji_nft_collection: shortHash(colCode),
            emoji_nft_item: shortHash(itemCode),
            emoji_resolver_v2: shortHash(resCode),
        },
        deploys, wiring, config,
        itemFor: (h: bigint) => itemAddress(itemCode, h, collection),
    };
}

/**
 * R13-4. A FAST PATH FOR THE VANITY MINER, WHICH IS THE SAME PATH.
 *
 * `buildDeployPlan` re-derives the registrar address on every call, and the
 * registrar's code cell is 13 KB. Calling it 33 million times (a 5-char
 * case-insensitive suffix) is a week of CPU. But the only thing a salt changes is
 * the first 64 bits of the collection's storage cell, so everything else can be
 * hoisted — while still going through `collectionStorageCell`, so the miner and
 * the deployer cannot build different cells.
 *
 * Returns the derived registrar (the minter) and a closure that costs one
 * storage-cell build + one address derivation per attempt.
 */
export function vanityProbe(o: DeployPlanOptions): {
    registrar: Address;
    collectionCode: Cell;
    addressForSalt: (salt: bigint) => Address;
    plan0: DeployPlan;
} {
    const plan0 = buildDeployPlan({ ...o, vanitySalt: 0n });
    const colCode = o.code('emoji_nft_collection');
    const cfg = {
        admin: plan0.admin,
        minter: plan0.registrar,
        itemCode: plan0.itemCode,
        collectionContent: offchainContentCell(o.collectionUri ?? DEFAULT_COLLECTION_URI),
        commonContent: uriPrefixCell(o.commonUri ?? DEFAULT_COMMON_URI),
        royalty: {
            numerator: o.royaltyNumerator ?? 5,
            denominator: o.royaltyDenominator ?? 100,
            destination: o.royaltyDestination ?? o.admin,
        },
    };
    return {
        registrar: plan0.registrar,
        collectionCode: colCode,
        plan0,
        addressForSalt: (salt: bigint) =>
            contractAddress(0, { code: colCode, data: collectionStorageCell({ ...cfg, vanitySalt: salt }) }),
    };
}

/** Total nanoton the deploys and the wiring will move. Not a balance requirement —
 *  add fees and a working margin on top (the CLI does). */
export function planCost(plan: DeployPlan): bigint {
    return plan.deploys.reduce((a, d) => a + d.value, 0n)
         + plan.wiring.reduce((a, w) => a + w.value, 0n);
}

/** sha256 of the canonical UTF-8 bytes — the registrar's nameHash, the item's index,
 *  and the label hash the collection router computes. All three are the same number.
 *  R15 cleanup: re-exported, not re-implemented. A second copy of this is exactly
 *  the drift R12-3 cost a round of debugging. */
export { regNameHash as nameHashOf } from '../wrappers/EmojiRegistrarV4';

// ---------------------------------------------------------------- query shapes

/**
 * THE THREE SHAPES THE ROUTER MUST ANSWER, and who sends each one.
 *
 * All three are pinned by tests/R12RouterAudit.spec.ts; they are re-checked live
 * by scripts/preflight-check.ts because a wrong build answers two of them and
 * fails the third, which is indistinguishable from a wallet bug in the field.
 */
export const QueryShape = {
    /** MyTonWallet / tonapi / Tonkeeper: suffix stripped by the client. */
    zoneTable: (label: string) =>
        Buffer.concat([Buffer.from([0]), Buffer.from(label, 'utf8'), Buffer.from([0])]),
    /** tonweb / OpenMask: the whole internal name from a configured root. */
    rootWalk: (label: string) =>
        Buffer.concat([Buffer.from([0]), Buffer.from('emoji', 'ascii'), Buffer.from([0]),
                       Buffer.from(label, 'utf8'), Buffer.from([0])]),
    /**
     * R12b. A `.ton` DOMAIN ITEM parent (emojiverse.ton) eats the separator and
     * hands the remainder BARE. This is the shape the live `.ton` chain produces
     * and the one the pre-R12 pass-through stub could not serve at all.
     */
    tonParent: (label: string) =>
        Buffer.concat([Buffer.from(label, 'utf8'), Buffer.from([0])]),
} as const;

/** Bits the collection must consume for each shape (everything but the trailing \0). */
export function expectedRouterBits(shape: keyof typeof QueryShape, label: string): number {
    return (QueryShape[shape](label).length - 1) * 8;
}

// R15 cleanup: re-exported from the wrappers rather than restated. These had
// drifted into four independent definitions of the same three constants.
export { DNS_NEXT_RESOLVER_TAG, DNS_SMC_ADDRESS_TAG } from '../wrappers/tonDnsClient';
export { CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';

/** Read a `dns_next_resolver` / `dns_smc_address` cell without throwing on a
 *  hostile one (R8-9: a record cell is attacker-chosen). */
export function readDnsRecord(c: Cell | null): { tag: number; address: Address | null } {
    if (!c) return { tag: 0, address: null };
    const s = c.beginParse();
    if (s.remainingBits < 16) return { tag: 0, address: null };
    const tag = s.loadUint(16);
    if (s.remainingBits < 267) return { tag, address: null };
    try { return { tag, address: s.loadAddress() }; } catch { return { tag, address: null }; }
}

/**
 * A wallet record cell: `dns_smc_address#9fd3 addr:MsgAddressInt flags:(## 8)`.
 * Re-exported rather than re-implemented — a second copy of this builder is
 * exactly the kind of drift R12-3 cost a round of debugging.
 */
export { walletRecordCell } from '../wrappers/EmojiResolverV2';
