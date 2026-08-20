/**
 * tonDnsClient.ts — A COMPLETE TEP-81 RESOLVER CLIENT.
 *
 * ============================================================================
 * THIS FILE IS THE INTEGRATION ASK.
 * ============================================================================
 *
 * It is written to be handed to a wallet team, an explorer, or the TON
 * Foundation, and it is deliberately boring: ~120 lines, one dependency
 * (`@ton/core` for cell parsing), and **not one line that knows anything about
 * emoji**. It is a generic TEP-81 walker. Point it at any root and it resolves
 * any name.
 *
 * That is the whole argument. Supporting `🚀🌙.emoji` does not require a wallet to
 * understand emoji, adopt our contracts, or trust us. It requires a wallet to do
 * what TEP-81 already says, and to stop rejecting the name before it tries.
 *
 * WHAT A WALLET ACTUALLY HAS TO CHANGE
 * -----------------------------------
 * Most TON wallets already contain something equivalent to `resolve()` below for
 * `.ton`. Two things block a non-`.ton` name:
 *
 *   1. INPUT VALIDATION. Wallets reject anything not ending in `.ton` before
 *      resolution is attempted. Our own testing found OpenMask does exactly this.
 *      This is the single blocking change, and it is a string check, not
 *      architecture.
 *
 *   2. A ROOT FOR THE TLD. Resolution starts at a root. For `.ton` that root is
 *      blockchain config param #4. A different TLD needs a root that answers for
 *      it — see `resolve()`'s `root` parameter, and the three options documented
 *      in docs/ROOT_STRATEGY.md.
 *
 * Nothing else. No new record types, no emoji-aware normalisation on the client
 * side, no dependency on our code. A name resolves to a `dns_smc_address` record
 * exactly as `.ton` names do.
 *
 * WHY THE CLIENT NEEDS NO EMOJI LOGIC
 * -----------------------------------
 * Normalisation happens at REGISTRATION, on chain, enforced by
 * `assertCanonicalName` and an off-chain signer attestation. By the time a name
 * exists, its canonical bytes are fixed. A client resolving it just sends the
 * UTF-8 bytes the user typed. If those bytes are not the canonical form, the
 * lookup misses — the same way a typo'd `.ton` name misses. There is no
 * client-side ruleset to keep in sync, ever.
 */
import { Address, Cell } from '@ton/core';

/** sha256("wallet") — the category holding a send-to address. */
export const CATEGORY_WALLET_HEX =
    'e8d44050873dba865aa7c170ab4cce64d90839a34dcfd6cf71d14e0205443b1b';

export const DNS_NEXT_RESOLVER_TAG = 0xba93;
export const DNS_SMC_ADDRESS_TAG = 0x9fd3;

/** The only thing a caller must supply: a way to run a get-method. */
export type GetMethod = (
    address: string,
    method: string,
    args: { subdomain: Buffer; category: bigint },
) => Promise<{ bits: number; data: Cell | null }>;

/**
 * TEP-81 internal name form: split on dots, append \0 to each label, reverse.
 *   "🚀🌙.emojiverse.ton"  ->  "ton\0emojiverse\0🚀🌙\0"
 */
export function toInternalName(fqdn: string): Buffer {
    return Buffer.concat(
        fqdn.split('.').reverse().map((label) =>
            Buffer.concat([Buffer.from(label, 'utf8'), Buffer.from([0])])),
    );
}

export interface Hop {
    resolver: string;
    /** exactly what this hop was asked, as hex — the field that matters when debugging */
    query: string;
    resolvedBits: number;
    record: 'dns_smc_address' | 'dns_next_resolver' | 'none' | 'other';
}

export interface ResolveResult {
    ok: boolean;
    /** the address the name points at, when ok */
    address: Address | null;
    hops: Hop[];
    /** why it stopped, when not ok */
    reason?: string;
}

/** Pull a record out of a dnsresolve reply. Handles both a bare record cell and
 *  the category dictionary a resolver may return for category 0. */
function parseRecord(data: Cell | null): { kind: Hop['record']; address: Address | null } {
    if (!data) return { kind: 'none', address: null };
    const s = data.beginParse();
    if (s.remainingBits < 16) return { kind: 'other', address: null };
    const tag = s.loadUint(16);
    // R8-9. A record cell is attacker-chosen: any name owner can store a cell
    // carrying the right 16-bit tag and then nothing. loadAddress() on a short
    // slice THROWS, and this function runs outside resolve()'s try/catch, so a
    // poisoned record turned a clean "not found" into an uncaught exception on
    // an integrator's send screen. Fail closed instead.
    const ADDR_BITS = 267;   // addr_std$10 + anycast + int8 wc + 256-bit hash
    if (tag === DNS_SMC_ADDRESS_TAG || tag === DNS_NEXT_RESOLVER_TAG) {
        if (s.remainingBits < ADDR_BITS) return { kind: 'other', address: null };
        try {
            const address = s.loadAddress();
            return { kind: tag === DNS_SMC_ADDRESS_TAG ? 'dns_smc_address' : 'dns_next_resolver', address };
        } catch { return { kind: 'other', address: null }; }
    }
    return { kind: 'other', address: null };
}

/**
 * Resolve `fqdn` starting at `root`, following TEP-81 delegation.
 *
 * The algorithm, verbatim from the standard:
 *   n = query length in bits, m = resolved_bits returned
 *   m == 0  -> lookup failed
 *   m == n  -> done; the returned record is the answer
 *   m <  n  -> read dns_next_resolver, re-query the next resolver with ONLY the
 *              unresolved remainder
 */
export async function resolve(
    call: GetMethod,
    root: string,
    fqdn: string,
    category: bigint = BigInt('0x' + CATEGORY_WALLET_HEX),
    maxHops = 8,
): Promise<ResolveResult> {
    // TEP-81: "the initial request must start with a null character so that all
    // types of implementations can return the correct result." Every production
    // client does this unconditionally — tonweb's `Dns.resolve()` and
    // MyTonWallet's `dnsResolve()` both prepend it before the first hop — and the
    // config-#4 root accounts for it, adding 8 to the resolved_bits it reports.
    //
    // We did not, which made this file the odd one out and meant it could not
    // reach a zone contract that (correctly) requires the self-reference byte.
    // tests/R8OneAddress.spec.ts caught it against our own collection.
    // R8-8. The prepend is conditional on it FITTING. A TEP-81 internal name is
    // carried in one cell: 1023 bits, i.e. 127 whole bytes. Our longest legal
    // name is MAX_NAME_BYTES plus a parent suffix. Prepending unconditionally
    // pushed the longest names to 128 bytes / 1024 bits, which `storeBuffer`
    // cannot encode, so the longest names a buyer could actually pay for became
    // unresolvable through the file we hand to integrators. Found by the round-8
    // security sweep.
    //
    // R24-3 moved MAX_NAME_BYTES 111 -> 110 for precisely this arithmetic: the
    // old budget forgot the leading self byte this function prepends, so a
    // 111-byte name produced "\0ton\0emojiverse\0<111>\0" = 128 bytes and the
    // guard below silently DROPPED the self byte rather than overflowing. At 110
    // the whole query is 127 bytes and the prepend always fits, so the guard is
    // now unreachable for any legal name — which is what makes every legal name
    // resolvable from the config-#4 root. It is kept as a belt-and-braces check
    // for names this client is handed from outside our namespace.
    //
    // tonweb has the same guard (`if (rawDomain.length < 126)`), but measures
    // UTF-16 units, so on an emoji name it never fires. Count BYTES.
    const internalName = toInternalName(fqdn);
    let query = internalName.length < 127
        ? Buffer.concat([Buffer.from([0]), internalName])
        : internalName;
    let at = root;
    const hops: Hop[] = [];
    // R14-6. THE WALK MUST TERMINATE FOR REASONS THAT DO NOT DEPEND ON `maxHops`.
    //
    // A name holder can write records on their own name, so every resolver past
    // the zone is ATTACKER-CONTROLLED. Two ways a hostile or broken one kept this
    // loop alive:
    //
    //   1. `resolved_bits > n`. `query.subarray(r.bits / 8)` on an over-long claim
    //      yields an EMPTY buffer, after which n is 0 forever and the query stops
    //      shrinking — so A -> B -> A -> B ran until `maxHops` alone stopped it.
    //      TEP-81 cannot mean this: a resolver cannot resolve more of a name than
    //      it was given. It is now a hard refusal.
    //   2. A cycle among resolvers that each return the same query. With (1)
    //      closed the query strictly shrinks on every delegation, so this cannot
    //      happen against a conforming reply — but "cannot happen" is exactly the
    //      kind of claim a walker handed hostile input should not rest on.
    //
    // `maxHops` stays as the outer bound and as the caller's cost control. It is
    // no longer the only thing between an integrator and a hang, which matters
    // because it is a DEFAULT PARAMETER on a function we hand to other teams.
    const seen = new Set<string>();

    for (let i = 0; i < maxHops; i++) {
        const n = query.length * 8;
        let r: { bits: number; data: Cell | null };
        try {
            r = await call(at, 'dnsresolve', { subdomain: query, category });
        } catch (e: any) {
            hops.push({ resolver: at, query: query.toString('hex'), resolvedBits: -1, record: 'none' });
            return { ok: false, address: null, hops, reason: `get-method threw: ${e.message}` };
        }
        const rec = parseRecord(r.data);
        hops.push({ resolver: at, query: query.toString('hex'), resolvedBits: r.bits, record: rec.kind });

        if (r.bits === 0) {
            return { ok: false, address: null, hops, reason: 'resolved_bits = 0 (name not found)' };
        }
        // R14-6: a resolver cannot resolve more than it was asked. Refusing this
        // is what makes `query` strictly shrink on every delegation below.
        if (r.bits > n) {
            return {
                ok: false, address: null, hops,
                reason: `resolver claimed ${r.bits} resolved bits for a ${n}-bit query`,
            };
        }
        if (r.bits === n) {
            if (rec.kind !== 'dns_smc_address') {
                return { ok: false, address: null, hops, reason: `terminal record was ${rec.kind}` };
            }
            return { ok: true, address: rec.address, hops };
        }
        // partial: delegate with the remainder only
        if (rec.kind !== 'dns_next_resolver' || !rec.address) {
            return { ok: false, address: null, hops, reason: 'partial resolution with no dns_next_resolver' };
        }
        if (r.bits % 8 !== 0) {
            return { ok: false, address: null, hops, reason: 'resolved_bits not byte-aligned' };
        }
        query = query.subarray(r.bits / 8);
        at = rec.address.toString();
        // R14-6: (resolver, remaining query) is the whole state of this loop. If
        // it repeats, the walk is in a cycle and no number of further hops can
        // change the outcome — say so, rather than burning the caller's remaining
        // budget on requests whose answers are already known.
        const state = `${at}|${query.toString('hex')}`;
        if (seen.has(state)) {
            return { ok: false, address: null, hops, reason: `resolver cycle at ${at}` };
        }
        seen.add(state);
    }
    return { ok: false, address: null, hops, reason: `exceeded ${maxHops} hops` };
}

/** Render a walk as a human-readable trace. Useful in a bug report to a wallet. */
export function formatTrace(res: ResolveResult): string {
    const rows = res.hops.map((h, i) =>
        `  ${i}. ${h.resolver}\n` +
        `       asked : ${h.query}\n` +
        `       got   : resolved_bits=${h.resolvedBits}  record=${h.record}`);
    const tail = res.ok
        ? `  => RESOLVED to ${res.address!.toString()}`
        : `  => FAILED: ${res.reason}`;
    return [...rows, tail].join('\n');
}
