/**
 * tonapiClient.ts — A THIN, CORRECT WRAPPER OVER tonapi.io.
 *
 * ============================================================================
 * WHY THIS IS NOT `@ton-api/client`
 * ============================================================================
 *
 * The official SDK installs cleanly (`npm i @ton-api/client` → 0.4.0, 7 packages,
 * no native deps) and its types were used to derive every wire shape below. It
 * is not used at runtime, for three reasons, all of them measured offline on
 * 2026-08-11 against the installed package rather than reasoned about:
 *
 *  1. IT CANNOT REPRESENT OUR DNS RECORDS. `dnsResolve` runs every field
 *     tagged `format: address` through `Address.parse` (`dist/client.js:2556`).
 *     opentonapi emits `next_resolver: ""` for `addr_none`, and
 *     `Address.parse('')` throws `Unknown address type:`. There is no hook
 *     between the JSON and the parse, so a name whose zone answers with an
 *     empty next-resolver crashes the SDK rather than resolving.
 *
 *  2. IT CORRUPTS NAMES CONTAINING `#`. The path is interpolated raw —
 *     `` path: `/v2/dns/${domainName}/resolve` `` (`dist/client.js:3757`) — and
 *     `#` U+0023 is a legal keycap base in this namespace. Measured:
 *
 *         new URL('https://tonapi.io/v2/dns/#️⃣.emojiverse.ton/resolve').pathname
 *           === '/v2/dns/'
 *
 *     Everything after the `#` becomes a URL fragment and is never sent. The
 *     request silently goes to the wrong path.
 *
 *  3. `NftItem.index` IS TYPED `number`. The API truncates a 256-bit index to
 *     int64 and the SDK then narrows it to a JS double. Our index IS the name
 *     hash, so any identity round-tripped through it is destroyed.
 *
 * (1) and (2) are bugs worth reporting upstream and are written up in
 * `TONAPI_INTEGRATION.md`; (3) is a property of the OpenAPI schema. Until they
 * are fixed, a wrapper that shells out to `fetch` is both smaller and correct,
 * and it keeps this module dependency-free so it can be dropped into a
 * mini-app, a bot or a Vercel function unchanged.
 *
 * ============================================================================
 * WHAT COULD NOT BE VERIFIED
 * ============================================================================
 * `tonapi.io` is blocked by this session's egress policy (the proxy answers
 * 403 to CONNECT). Every endpoint path, request body and response field below
 * was taken from `@ton-api/client@0.4.0`'s generated client and from
 * `opentonapi` source read at `raw.githubusercontent.com`, both of which were
 * reachable. NO LIVE CALL WAS MADE FROM THIS SESSION. The shapes are
 * transcribed, not observed; treat the first live run as the confirmation.
 */

import {
    CANONICAL_ZONE,
    EmojiNameError,
    ZONE_SUFFIXES,
    labelHashBigInt,
    labelHashHex,
    toPathSegment,
    toTonapiQuery,
    type ParsedEmojiName,
} from './emojiNames';
import { EMOJI_COLLECTION_ADDRESS, isZoneDeployed } from './zoneDescriptor';

// ---------------------------------------------------------------------------
// Result types — "not indexed yet" is NOT "does not exist"
// ---------------------------------------------------------------------------

/**
 * THE DISTINCTION THIS TYPE EXISTS TO MAKE.
 *
 * A name service has four different negatives and a UI that collapses them
 * into one "not found" is a UI that tells a paying holder their name is gone.
 *
 *   'ok'            the answer is here
 *   'not_resolved'  THE CHAIN SAYS NO. tonapi 404 out of the TEP-81 walk: the
 *                   name is unregistered, expired past grace, or holds no
 *                   record in the category asked for. Authoritative.
 *   'not_indexed'   THE INDEX SAYS NOT YET. The NFT endpoints 404 while the
 *                   DNS walk (which reads the chain live, through a
 *                   get-method) succeeds. A brand-new mint is in this state
 *                   for as long as tonapi's indexer takes, and so is every
 *                   name in the zone until the collection is crawled at all.
 *                   NEVER render this as "does not exist".
 *   'unsupported'   THE FEATURE NEEDS A PATCH THAT IS NOT MERGED. `backresolve`
 *                   and `NftItem.dns` require an entry in opentonapi's
 *                   `references.DomainSuffixes`; `.emoji` and `.emj` sent RAW to
 *                   tonapi require the zone alias (this client never sends them
 *                   raw, so that limit is invisible here). Distinguished so a UI
 *                   can hide a control instead of showing it broken.
 *   'rejected'      WE REFUSED TO ASK. A client-side gate fired — a banned byte
 *                   length, a malformed name — or the API answered 400. Carries
 *                   the typed reason.
 *   'upstream_error' tonapi failed: 5xx, a timeout, a rate limit, or the
 *                   500-shaped answer that the zone contract is specifically
 *                   built never to provoke. Retryable; says nothing about the
 *                   name.
 */
export type TonapiResult<T> =
    | { status: 'ok'; value: T }
    | { status: 'not_resolved'; name: string }
    | { status: 'not_indexed'; name: string; detail: string }
    | { status: 'unsupported'; feature: string; needs: string }
    | { status: 'rejected'; reason: string; code?: string }
    | { status: 'upstream_error'; httpStatus: number; detail: string; retryable: boolean };

export type TonapiStatus = TonapiResult<unknown>['status'];

// ---------------------------------------------------------------------------
// Wire shapes (snake_case — what the HTTP API actually emits)
// ---------------------------------------------------------------------------

/** `GET /v2/dns/{name}/resolve` → `oas.DnsRecord`. */
interface RawDnsRecord {
    wallet?: RawWalletDNS;
    /** EMPTY STRING for addr_none. Never assume this parses as an address. */
    next_resolver?: string;
    sites?: string[];
    storage?: string;
    picture?: string;
}

interface RawWalletDNS {
    address: string;
    account?: { address: string; name?: string; is_scam?: boolean; icon?: string; is_wallet?: boolean };
    is_wallet: boolean;
    has_method_pubkey: boolean;
    has_method_seqno: boolean;
    names?: string[];
}

/** `GET /v2/nfts/{address}` → `oas.NftItem`. */
interface RawNftItem {
    address: string;
    /** LOSSY: 256-bit index truncated to int64 then JSON-numbered. Never read. */
    index: number;
    owner?: { address: string; name?: string; is_scam?: boolean; is_wallet?: boolean };
    collection?: { address: string; name?: string; description?: string };
    verified: boolean;
    metadata?: Record<string, unknown>;
    sale?: unknown;
    previews?: Array<{ resolution: string; url: string }>;
    dns?: string;
    approved_by?: string[];
    trust?: 'whitelist' | 'graylist' | 'blacklist' | 'none';
}

// ---------------------------------------------------------------------------
// Public, honest shapes
// ---------------------------------------------------------------------------

export interface ResolvedWallet {
    /** The name we actually asked tonapi, always the `.emojiverse.ton` form. */
    queriedName: string;
    /** The wallet address the `wallet` record points at, raw `0:…` form. */
    address: string;
    /** tonapi's own verdict on whether that address is a wallet contract. */
    isWallet: boolean;
    hasMethodPubkey: boolean;
    hasMethodSeqno: boolean;
    /**
     * `dns_next_resolver`, normalised: `null` where the server sent `""`
     * (addr_none) or omitted the field. Never an empty string.
     */
    nextResolver: string | null;
    sites: string[];
    storage: string | null;
    picture: string | null;
}

export interface ResolvedRecords {
    queriedName: string;
    /** `null` when the name resolves but has no `wallet` record set. */
    wallet: {
        address: string;
        isWallet: boolean;
        hasMethodPubkey: boolean;
        hasMethodSeqno: boolean;
    } | null;
    /** `null` where the server sent `""` (addr_none) or omitted the field. */
    nextResolver: string | null;
    sites: string[];
    storage: string | null;
    picture: string | null;
}

export interface EmojiNftItem {
    /** The item's own account address. */
    address: string;
    /** The name we asked for, canonical form. Identity comes from HERE. */
    name: string;
    /** `sha256(label)` as hex — the true 256-bit index. Derived, not fetched. */
    labelHashHex: string;
    owner: string | null;
    collection: string | null;
    /**
     * tonapi's `verified` flag: it called `get_nft_address_by_index(index)` on
     * the collection and got this item's address back
     * (`opentonapi/pkg/api/emulation.go:337`). FALSE means the collection does
     * not claim this item and every marketplace will treat it as a fake.
     */
    verified: boolean;
    /**
     * `whitelist` needs an entry in `tonkeeper/ton-assets/collections.json` or
     * GetGems verification. Everything else is `graylist`, which Tonkeeper
     * renders de-emphasised. Absent from older responses → treated as
     * `graylist`, which is the safe reading.
     */
    trust: 'whitelist' | 'graylist' | 'blacklist' | 'none';
    approvedBy: string[];
    /** Empty until `references.DomainSuffixes` carries our collection. */
    dns: string | null;
    metadata: Record<string, unknown>;
    previews: Array<{ resolution: string; url: string }>;
    /**
     * Deliberately NOT the API's `index`. Kept so a caller who reaches for it
     * gets a loud reminder instead of a truncated integer.
     */
    readonly indexIsLossyUseLabelHash: true;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface TonapiClientOptions {
    /** Default `https://tonapi.io`. Point at `https://testnet.tonapi.io` for testnet. */
    baseUrl?: string;
    /**
     * A tonapi API key. WITHOUT ONE THE FREE TIER IS 1 REQUEST / 4 SECONDS,
     * which this client enforces client-side rather than letting the server
     * 429 — a 429 costs the same wall-clock time and loses the request.
     */
    apiKey?: string;
    /** Override the pacing. Defaults: 4000 ms with no key, 100 ms with one. */
    minIntervalMs?: number;
    /** Injected for tests and for runtimes with a non-global fetch. */
    fetchImpl?: typeof fetch;
    /** Per-request timeout. Default 15 s. */
    timeoutMs?: number;
    /** The TEP-62 collection. Defaults to the zone descriptor's. */
    collection?: string;
    /**
     * Derives an item's account address from the 256-bit label hash. Required
     * by `getItem`, because the ONLY trustworthy identity for a name is
     * `contractAddress(0, {code: itemCode, data: itemInitState(hash, collection)})`
     * and this module refuses to depend on `@ton/core` to compute it.
     *
     * Supply the four-line implementation from `wrappers/EmojiNft.ts`:
     *
     *     import { itemAddress } from '../../wrappers/EmojiNft';
     *     new TonapiClient({ itemAddressOf: (h) => itemAddress(ITEM_CODE, h, COLLECTION).toRawString() })
     */
    itemAddressOf?: (labelHash: bigint) => string;
}

const DEFAULT_BASE = 'https://tonapi.io';
/** tonapi's documented free-tier rate. */
export const FREE_TIER_INTERVAL_MS = 4000;
/** `POST /v2/nfts/_bulk` accepts at most this many addresses per call. */
export const BULK_MAX_ADDRESSES = 1000;

export class TonapiClient {
    private readonly baseUrl: string;
    private readonly apiKey?: string;
    private readonly minIntervalMs: number;
    private readonly fetchImpl: typeof fetch;
    private readonly timeoutMs: number;
    private readonly collection: string;
    private readonly itemAddressOf?: (labelHash: bigint) => string;
    /** Serialises every request through one promise chain, so the pacing holds
     *  across concurrent callers instead of only within one loop. */
    private gate: Promise<void> = Promise.resolve();
    private lastAt = 0;

    constructor(opts: TonapiClientOptions = {}) {
        this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
        this.apiKey = opts.apiKey;
        this.minIntervalMs = opts.minIntervalMs
            ?? (opts.apiKey ? 100 : FREE_TIER_INTERVAL_MS);
        this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
        this.timeoutMs = opts.timeoutMs ?? 15_000;
        this.collection = opts.collection ?? EMOJI_COLLECTION_ADDRESS;
        this.itemAddressOf = opts.itemAddressOf;
        if (!this.fetchImpl) {
            throw new Error('tonapiClient: no fetch available; pass options.fetchImpl');
        }
    }

    // -- resolution ---------------------------------------------------------

    /**
     * `GET /v2/dns/{canonical}/resolve`, canonicalised and gated.
     *
     * BOTH SHORT FORMS ARE TRANSPARENTLY REWRITTEN. That is the whole point of
     * routing every call through `toTonapiQuery`: `<name>.emoji` and
     * `<name>.emj` work against unmodified tonapi TODAY, before any patch is
     * merged anywhere, because this client never sends either of them — it
     * sends `parsed.canonical`. The alias patch changes who does the rewrite,
     * not whether it happens, and it costs the caller nothing to hand us
     * whichever spelling the user typed.
     */
    async resolveWallet(name: string): Promise<TonapiResult<ResolvedWallet>> {
        let parsed: ParsedEmojiName;
        try {
            parsed = toTonapiQuery(name);
        } catch (e) {
            return rejectedFrom(e, name);
        }
        const r = await this.get<RawDnsRecord>(`/v2/dns/${toPathSegment(parsed.canonical)}/resolve`);
        if (r.status !== 'ok') {
            // A 404 out of the DNS walk is authoritative: `dns.go` wraps every
            // "no such name / no records" case in ErrNotResolved and the handler
            // maps exactly that to 404. It is NOT an indexing delay.
            if (r.status === 'upstream_error' && r.httpStatus === 404) {
                return { status: 'not_resolved', name: parsed.canonical };
            }
            return r as TonapiResult<ResolvedWallet>;
        }
        const rec = r.value;
        if (!rec.wallet?.address) {
            // Resolved, but the holder has set no `wallet` record. Distinct
            // from "no such name" and a UI must not conflate them.
            return { status: 'not_resolved', name: parsed.canonical };
        }
        return {
            status: 'ok',
            value: {
                queriedName: parsed.canonical,
                address: rec.wallet.address,
                isWallet: !!rec.wallet.is_wallet,
                hasMethodPubkey: !!rec.wallet.has_method_pubkey,
                hasMethodSeqno: !!rec.wallet.has_method_seqno,
                nextResolver: normaliseAddrNone(rec.next_resolver),
                sites: rec.sites ?? [],
                storage: rec.storage || null,
                picture: rec.picture || null,
            },
        };
    }

    /**
     * The whole record set, for a UI that shows more than the wallet.
     *
     * `wallet` is `null` — not an empty address — when the name resolves but
     * carries no `wallet` record. `resolveWallet` collapses that case into
     * `not_resolved` because a send flow has nothing to do with it; this one
     * keeps it, because a name-management screen does.
     */
    async resolveRecords(name: string): Promise<TonapiResult<ResolvedRecords>> {
        let parsed: ParsedEmojiName;
        try {
            parsed = toTonapiQuery(name);
        } catch (e) {
            return rejectedFrom(e, name);
        }
        const r = await this.get<RawDnsRecord>(`/v2/dns/${toPathSegment(parsed.canonical)}/resolve`);
        if (r.status !== 'ok') {
            if (r.status === 'upstream_error' && r.httpStatus === 404) {
                return { status: 'not_resolved', name: parsed.canonical };
            }
            return r as TonapiResult<ResolvedRecords>;
        }
        const rec = r.value;
        return {
            status: 'ok',
            value: {
                queriedName: parsed.canonical,
                wallet: rec.wallet?.address
                    ? {
                        address: rec.wallet.address,
                        isWallet: !!rec.wallet.is_wallet,
                        hasMethodPubkey: !!rec.wallet.has_method_pubkey,
                        hasMethodSeqno: !!rec.wallet.has_method_seqno,
                    }
                    : null,
                nextResolver: normaliseAddrNone(rec.next_resolver),
                sites: rec.sites ?? [],
                storage: rec.storage || null,
                picture: rec.picture || null,
            },
        };
    }

    // -- the NFT side -------------------------------------------------------

    /**
     * The item for a name, keyed on the NAME, never on `index`.
     *
     * Order of operations, and each step is load-bearing:
     *   1. canonicalise + gate the name
     *   2. derive `sha256(label)` locally
     *   3. derive the item's account address locally from that hash
     *   4. `GET /v2/nfts/{address}` and CHECK that what came back belongs to
     *      our collection before believing a word of it
     *
     * Step 4 is not paranoia: `/v2/nfts/{address}` will happily describe any
     * account, and an address collision or a mis-configured `collection`
     * option would otherwise hand a caller someone else's NFT under our name.
     */
    async getItem(name: string): Promise<TonapiResult<EmojiNftItem>> {
        let parsed: ParsedEmojiName;
        try {
            parsed = toTonapiQuery(name);
        } catch (e) {
            return rejectedFrom(e, name);
        }
        if (!this.itemAddressOf) {
            return {
                status: 'unsupported',
                feature: 'getItem',
                needs: 'TonapiClientOptions.itemAddressOf — the item address must be derived '
                    + 'from the name hash locally; NftItem.index cannot be trusted to carry it',
            };
        }
        if (!isZoneDeployed() && this.collection === EMOJI_COLLECTION_ADDRESS) {
            return {
                status: 'rejected',
                reason: 'the zone collection address is still the deploy placeholder',
                code: 'not_deployed',
            };
        }
        const hashHex = labelHashHex(parsed.label);
        const itemAddress = this.itemAddressOf(labelHashBigInt(parsed.label));
        const r = await this.get<RawNftItem>(`/v2/nfts/${encodeURIComponent(itemAddress)}`);
        if (r.status !== 'ok') {
            if (r.status === 'upstream_error' && r.httpStatus === 404) {
                // The item account may exist on chain and simply not be crawled
                // yet. That is the single most common state for a fresh mint and
                // it must not read as "this name does not exist".
                return {
                    status: 'not_indexed',
                    name: parsed.canonical,
                    detail: `tonapi has no record of ${itemAddress}; the chain is authoritative `
                        + 'until the collection is indexed',
                };
            }
            return r as TonapiResult<EmojiNftItem>;
        }
        const raw = r.value;
        if (raw.collection && !sameAccount(raw.collection.address, this.collection)) {
            return {
                status: 'rejected',
                reason: `address ${itemAddress} is an NFT in collection ${raw.collection.address}, `
                    + `not in ${this.collection}`,
                code: 'foreign_collection',
            };
        }
        return { status: 'ok', value: toEmojiNftItem(raw, parsed.canonical, hashHex) };
    }

    /**
     * `POST /v2/nfts/_bulk` — ONE request for up to 1,000 items.
     *
     * On the free tier this is the difference between 1,000 names taking 4,000
     * seconds and taking 4. The wire body key is `account_ids` (the SDK's
     * camelCase `accountIds` is converted before it leaves the process —
     * `dist/client.js:2659`).
     *
     * Returns one entry per REQUESTED name, in the order asked. A name whose
     * item the API did not return comes back `not_indexed`, not missing: a
     * caller zipping two arrays together must not silently shift.
     */
    async getItemsBulk(names: string[]): Promise<Array<TonapiResult<EmojiNftItem>>> {
        if (!this.itemAddressOf) {
            return names.map(() => ({
                status: 'unsupported' as const,
                feature: 'getItemsBulk',
                needs: 'TonapiClientOptions.itemAddressOf',
            }));
        }
        const out: Array<TonapiResult<EmojiNftItem>> = new Array(names.length);
        const wanted: Array<{ i: number; address: string; canonical: string; hashHex: string }> = [];

        for (let i = 0; i < names.length; i++) {
            try {
                const p = toTonapiQuery(names[i]);
                wanted.push({
                    i,
                    address: this.itemAddressOf(labelHashBigInt(p.label)),
                    canonical: p.canonical,
                    hashHex: labelHashHex(p.label),
                });
            } catch (e) {
                out[i] = rejectedFrom(e, names[i]) as TonapiResult<EmojiNftItem>;
            }
        }

        for (let off = 0; off < wanted.length; off += BULK_MAX_ADDRESSES) {
            const chunk = wanted.slice(off, off + BULK_MAX_ADDRESSES);
            const r = await this.post<{ nft_items?: RawNftItem[] }>(
                '/v2/nfts/_bulk', { account_ids: chunk.map((c) => c.address) });
            if (r.status !== 'ok') {
                for (const c of chunk) out[c.i] = r as TonapiResult<EmojiNftItem>;
                continue;
            }
            const byAddress = new Map<string, RawNftItem>();
            for (const it of r.value.nft_items ?? []) byAddress.set(normaliseAccount(it.address), it);
            for (const c of chunk) {
                const raw = byAddress.get(normaliseAccount(c.address));
                if (!raw) {
                    out[c.i] = {
                        status: 'not_indexed',
                        name: c.canonical,
                        detail: `${c.address} absent from the bulk response`,
                    };
                    continue;
                }
                if (raw.collection && !sameAccount(raw.collection.address, this.collection)) {
                    out[c.i] = {
                        status: 'rejected',
                        reason: `${c.address} belongs to ${raw.collection.address}`,
                        code: 'foreign_collection',
                    };
                    continue;
                }
                out[c.i] = { status: 'ok', value: toEmojiNftItem(raw, c.canonical, c.hashHex) };
            }
        }
        return out;
    }

    /**
     * `GET /v2/nfts/collections/{collection}/items`.
     *
     * NOTE THE NAME SOURCE. Each item's `name` here comes from the item's own
     * METADATA, not from a hash we derived, because we are enumerating rather
     * than looking up — there is no input name to hash. That makes it the one
     * place in this module where the name is only as trustworthy as the
     * metadata endpoint. `labelHashHex` is therefore left empty rather than
     * filled with a guess; call `getItem(name)` to bind a name to an address.
     */
    async getCollectionItems(opts: { limit?: number; offset?: number } = {}):
        Promise<TonapiResult<EmojiNftItem[]>> {
        const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 1000);
        const offset = Math.max(opts.offset ?? 0, 0);
        if (!isZoneDeployed() && this.collection === EMOJI_COLLECTION_ADDRESS) {
            return {
                status: 'rejected',
                reason: 'the zone collection address is still the deploy placeholder',
                code: 'not_deployed',
            };
        }
        const r = await this.get<{ nft_items?: RawNftItem[] }>(
            `/v2/nfts/collections/${encodeURIComponent(this.collection)}/items`
            + `?limit=${limit}&offset=${offset}`);
        if (r.status !== 'ok') {
            if (r.status === 'upstream_error' && r.httpStatus === 404) {
                return {
                    status: 'not_indexed',
                    name: this.collection,
                    detail: 'the collection is not in tonapi\'s index yet',
                };
            }
            return r as TonapiResult<EmojiNftItem[]>;
        }
        return {
            status: 'ok',
            value: (r.value.nft_items ?? []).map((raw) =>
                toEmojiNftItem(raw, metadataName(raw) ?? '', '')),
        };
    }

    /**
     * `GET /v2/accounts/{address}/dns/backresolve` — "what names point here".
     *
     * REQUIRES THE SUFFIX PATCH AND CANNOT WORK WITHOUT IT. The handler passes
     * `references.DomainSuffixes` straight into
     * `storage.FindAllDomainsResolvedToAddress`
     * (`opentonapi/pkg/api/dns_handlers.go:47`), so a zone that is not in that
     * map contributes zero candidate domains and the endpoint returns `[]` —
     * indistinguishable from "nothing points here".
     *
     * That ambiguity is surfaced rather than hidden: an empty list comes back
     * as `unsupported` while the patch is unmerged, because reporting "no names
     * point at this address" would be a claim this client cannot support.
     */
    async backresolve(address: string, opts: { suffixPatchMerged?: boolean } = {}):
        Promise<TonapiResult<string[]>> {
        const r = await this.get<{ domains?: string[] }>(
            `/v2/accounts/${encodeURIComponent(address)}/dns/backresolve`);
        if (r.status !== 'ok') return r as TonapiResult<string[]>;
        // FILTERED ON EVERY SUFFIX WE OWN, NOT JUST THE ONE WE EXPECT.
        //
        // What tonapi actually returns is the canonical form and only that:
        // `references.DomainSuffixes` is `map[AccountID]string`, one collection
        // to one display suffix, so `.emoji` and `.emj` cannot both be
        // registered there and we ask for `.emojiverse.ton` (see
        // `zoneDescriptor.ts`). But this is a filter that DISCARDS, and the cost
        // of the two possible mistakes is not symmetric: an over-broad filter
        // keeps a name that is ours under a spelling we did not predict, while a
        // narrow one silently drops a name the holder owns and reports "nothing
        // points here". Accept all three spellings and let the suffix list stay
        // the single place that defines what "ours" means.
        const domains = (r.value.domains ?? []).filter(
            (d) => ZONE_SUFFIXES.some((s) => d.endsWith(`.${s}`)));
        if (domains.length === 0 && !opts.suffixPatchMerged) {
            return {
                status: 'unsupported',
                feature: 'backresolve',
                needs: `an entry for the collection in opentonapi's references.DomainSuffixes `
                    + `mapping it to ".${CANONICAL_ZONE}"; until then an empty list is `
                    + 'uninformative rather than negative',
            };
        }
        return { status: 'ok', value: domains };
    }

    // -- transport ----------------------------------------------------------

    private async get<T>(path: string): Promise<TonapiResult<T>> {
        return this.request<T>('GET', path);
    }

    private async post<T>(path: string, body: unknown): Promise<TonapiResult<T>> {
        return this.request<T>('POST', path, body);
    }

    private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown):
        Promise<TonapiResult<T>> {
        await this.pace();
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
        if (body !== undefined) headers['Content-Type'] = 'application/json';

        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), this.timeoutMs);
        try {
            const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
                method, headers, signal: ac.signal,
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            const text = await res.text();
            if (!res.ok) {
                return {
                    status: 'upstream_error',
                    httpStatus: res.status,
                    detail: describeHttp(res.status, text),
                    // 429 and 5xx are worth retrying; 4xx are not, with the
                    // exception of 404, which the callers above reinterpret.
                    retryable: res.status === 429 || res.status >= 500,
                };
            }
            // A 200 with an unparseable body is an upstream failure, not a name
            // that does not exist.
            try {
                return { status: 'ok', value: JSON.parse(text) as T };
            } catch {
                return {
                    status: 'upstream_error', httpStatus: res.status, retryable: true,
                    detail: `200 with a body that is not JSON (${text.slice(0, 120)})`,
                };
            }
        } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            return {
                status: 'upstream_error', httpStatus: 0, retryable: true,
                detail: ac.signal.aborted ? `timed out after ${this.timeoutMs} ms` : msg,
            };
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * The free tier is 1 request / 4 seconds and answers 429 above it. Waiting
     * client-side costs the same wall clock and does not throw away the
     * request, so it is strictly better than discovering the limit on the
     * server. Chained through one promise so N concurrent callers are paced as
     * a group rather than each pacing itself.
     */
    private pace(): Promise<void> {
        const mine = this.gate.then(async () => {
            const wait = this.lastAt + this.minIntervalMs - Date.now();
            if (wait > 0) await new Promise((r) => setTimeout(r, wait));
            this.lastAt = Date.now();
        });
        this.gate = mine.catch(() => undefined);
        return mine;
    }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * `""` is how opentonapi renders `addr_none` for an address-typed field. The
 * official SDK feeds it to `Address.parse` and throws; here it becomes `null`,
 * which is what it means.
 */
export function normaliseAddrNone(v: string | undefined | null): string | null {
    if (v === undefined || v === null) return null;
    const t = v.trim();
    if (t === '' || t === '0:' || t === 'addr_none') return null;
    return t;
}

function normaliseAccount(a: string): string {
    return a.trim().toLowerCase();
}

function sameAccount(a: string | undefined, b: string | undefined): boolean {
    if (!a || !b) return false;
    // Raw `0:hex` comparison only. Base64 forms differ by flags for the same
    // account, so a caller mixing forms should normalise before constructing
    // the client rather than have this function guess.
    return normaliseAccount(a) === normaliseAccount(b);
}

function metadataName(raw: RawNftItem): string | undefined {
    const n = raw.metadata?.name;
    return typeof n === 'string' ? n : undefined;
}

function toEmojiNftItem(raw: RawNftItem, name: string, hashHex: string): EmojiNftItem {
    return {
        address: raw.address,
        name,
        labelHashHex: hashHex,
        owner: raw.owner?.address ?? null,
        collection: raw.collection?.address ?? null,
        verified: !!raw.verified,
        trust: raw.trust ?? 'graylist',
        approvedBy: raw.approved_by ?? [],
        dns: raw.dns || null,
        metadata: (raw.metadata ?? {}) as Record<string, unknown>,
        previews: raw.previews ?? [],
        indexIsLossyUseLabelHash: true,
    };
}

function rejectedFrom(e: unknown, input: string): TonapiResult<never> {
    if (e instanceof EmojiNameError) {
        return { status: 'rejected', reason: e.message, code: e.code };
    }
    return {
        status: 'rejected',
        reason: e instanceof Error ? e.message : `could not parse ${JSON.stringify(input)}`,
    };
}

function describeHttp(code: number, body: string): string {
    const short = body.slice(0, 200);
    switch (code) {
        case 400:
            return '400 — tonapi refused the domain name. The 48-byte, 52-byte, 46-byte-"0x" '
                + `and >127-byte rules are gated client-side, so a 400 here means something else: ${short}`;
        case 404:
            return `404 — not resolved / not indexed: ${short}`;
        case 429:
            return '429 — rate limited. The free tier is 1 request / 4 s; pass an apiKey '
                + `or raise minIntervalMs: ${short}`;
        case 500:
            return '500 — tonapi failed to decode the zone\'s answer. The known cause is a '
                + 'resolver returning a full match with an EMPTY cell, which tongo unmarshals '
                + 'as tlb.DNSRecordSet and fails RAW rather than wrapped. This zone\'s contracts '
                + `are audited never to emit that shape (audit/round18/tonapi): ${short}`;
        default:
            return `${code} — ${short}`;
    }
}
