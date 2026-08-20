/**
 * preflightCore.ts — IS THIS DEPLOYMENT COHERENT?
 *
 * ============================================================================
 * R13-2. THE CHECKS, WRITTEN ONCE, RUNNABLE AGAINST A NODE *OR* A SANDBOX.
 * ============================================================================
 *
 * Everything here goes through `@ton/core`'s `ContractProvider`, which both
 * `TonClient` and `@ton/sandbox`'s `Blockchain` implement. So the exact code
 * `scripts/preflight-check.ts` runs against MyLocalTon is the code
 * `tests/R13LocalnetRehearsal.spec.ts` runs against a sandbox deploy. A check
 * that passes in CI and fails on the node is then a NETWORK difference, not a
 * "the test tested something else" difference.
 *
 * WHAT "COHERENT" MEANS HERE, AND WHY EACH ONE IS ON THE LIST
 * ----------------------------------------------------------
 * Every item below is something that has actually been wrong in this repo at
 * some point, in a way that read as a different problem:
 *
 *   code hash != build        you are debugging a bug you already fixed
 *   minter != registrar       Reveal takes the money, mints nothing (silent)
 *   registrar has no collection    same, from the other side
 *   resolverCount != 0        R12 split brain: the item says one wallet, the
 *                             legacy resolver says another, and which one a
 *                             client sees depends on the client
 *   item code drift           every item address moves; the router points at
 *                             addresses that will never be deployed
 *   router shape             two of the three shapes work and one does not,
 *                             which reads as "that wallet is broken"
 *   prices/timelock          you find out at the till
 *
 * FAIL vs WARN: a FAIL means a user-visible break or a loss of funds. A WARN is
 * a deployment that works but has an avoidable footgun in it. The CLI exits
 * non-zero on any FAIL.
 *
 * ============================================================================
 * R26-1. THE SEVERITY TABLE IS NOT THE SAME ON A REHEARSAL AND ON MAINNET.
 * ============================================================================
 *
 * Every check below used to carry ONE severity, chosen so a MyLocalTon rehearsal
 * could run to the end. That made the launch gate weaker than the rehearsal gate,
 * in the six places where being wrong costs money rather than time:
 *
 *   H-9 at the 0 sentinel   WARN. The CLI exits non-zero only on FAIL, so a
 *                           mainnet deploy that never published a ruleset printed
 *                           "deployment is coherent (1 warning)" and exited 0 —
 *                           and `SetNormalizationPolicy` refuses 0 with 466, so
 *                           that registrar can NEVER publish one. V7-29
 *                           (attestation revocation by ruleset change) is then off
 *                           for the life of the deployment, with no remedy but a
 *                           redeploy plus a registry migration.
 *   H-8 feeDestination      WARN. Wrong = ALL protocol revenue to an address the
 *                           operator does not control. Immutable per-name state is
 *                           not involved; the money simply lands elsewhere.
 *   I-1 royalty_params      WARN. Wrong = every secondary-market royalty, forever,
 *                           to the wrong address. Marketplaces read this getter.
 *   H-5 adminTimelock       WARN, and at 0 the 48 h staged-handover guard is
 *                           simply ABSENT — an admin key compromise is instant and
 *                           total instead of 48 h observable.
 *   H-2 permanentPrice      WARN. Wrong = a permanent name sells at the wrong
 *   H-6 referralBps         price / pays the wrong referral cut, on every sale.
 *   D-2 collection_resolver WARN. An integrator publishes an address no query
 *                           reaches (MyTonWallet reads exactly this getter).
 *
 * H-1 (firstYearPrices) was already FAIL, which is the same class of value as H-2
 * and H-8 — so the table was not just weak, it was inconsistent with itself.
 *
 * `preflight(providerFor, plan, { strict: true })` is therefore the MAINNET table:
 * those seven become FAIL. Without `strict` they stay WARN so a rehearsal still
 * runs to the end and still prints everything. `scripts/preflight-check.ts` picks
 * the mode from the environment (MAINNET=1, or a recognised mainnet endpoint host)
 * and PRINTS WHICH TABLE IT USED in its header — an operator must never have to
 * infer which gate just passed.
 *
 * SKIP is a fourth severity, and it exists so that "we could not look" can never
 * be printed as "we looked and it was fine". A skipped check is not `ok`, is not a
 * FAIL, and is counted separately in the summary line.
 *
 * ============================================================================
 * R26-2. THE ADDRESSES ARE KNOWN BEFORE THE DEPLOY, AND SO IS THE LIST THAT
 * CAN KILL THEM (config param 44).
 * ============================================================================
 *
 * Every address this system uses is deterministic and computable offline: the
 * registrar and the collection are hashes of (code, genesis storage), and every
 * item address is a hash of (itemCode, nameHash, collection). Network config
 * param 44 is a set of addresses that CANNOT BE INITIALIZED. The two facts meet
 * badly, because a collision does not look like an error:
 *
 *   the deploy transaction SUCCEEDS at the sending wallet — value leaves, the
 *   external message is accepted, the explorer shows a normal transfer — and the
 *   destination account simply never becomes `active`.
 *
 * What that costs, per address:
 *
 *   registrar    dead launch. Nothing can be registered; preflight A-1 goes red
 *                after the fact, having had no way to say so beforehand.
 *   collection   dead launch. Same, and the zone router never exists, so the
 *                parent delegation (J-1) points at nothing.
 *   ONE ITEM     worse than either, because it is survivable-looking and is not.
 *                The registrar takes the money and records the owner; the mint
 *                hop lands at an address that never initializes. That name is
 *                SOLD AND UNMINTABLE, with no recovery path — these contracts
 *                have no `set_code`, the item address is a pure function of the
 *                nameHash, and re-deriving it would move every other item too.
 *
 * M-1 below is the pre-deploy comparison. It is FAIL in both severity tables:
 * unlike the H/I money rows there is no reading of a collision under which the
 * deployment merely has a footgun in it.
 *
 * ============================================================================
 * R26-REVIEW-2. I-2 COMPARED THE CHAIN AGAINST THE PLAN AND NEVER ASKED WHETHER
 * THE PLAN WAS SANE.
 * ============================================================================
 *
 * Two rows join the I block, and both are true of the PLAN ALONE — like M-1 and
 * unlike everything else here, they mean something before anything is deployed:
 *
 *   I-3  the metadata URIs are not placeholders.   WARN / FAIL under strict.
 *        `deployPlan.ts` defaults both to `https://emojiverse.example/...`, and
 *        MEASURED on this build a default deploy is 39 checks / 0 FAIL with
 *        `https://emojiverse.example/item/🧪🧪` on chain — because I-2 compares
 *        the chain against the plan's OWN base and a placeholder plan agrees
 *        with itself. WARN on a rehearsal because `localhost` is correct there.
 *   I-4  no `#` or `?` in the item base URI.       FAIL in both tables.
 *        `https://api.example.xyz/item#/` passes all five of
 *        `assertDeployableCollection`'s rules and then serves every name in the
 *        collection from one byte-identical GET. There is no network on which
 *        that is the intended value, so there is no permissive reading.
 *
 * Both predicates live in `deployPlan.ts` and are IMPORTED, because the repo
 * already had two independently written copies of the placeholder regex
 * (verify-metadata.ts:59, mine-vanity-address.ts:145) and neither was reachable
 * from the deploy path.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Address, Cell, Dictionary, TupleItem, beginCell } from '@ton/core';
import type { ContractProvider, DictionaryValue } from '@ton/core';
import {
    DeployPlan, QueryShape, expectedRouterBits, readDnsRecord,
    DNS_NEXT_RESOLVER_TAG, CATEGORY_WALLET, nameHashOf, shortHash,
    // R26-REVIEW-2: I-3 and I-4's predicates. Imported, not restated — there were
    // already two hand-written copies of the placeholder regex in scripts/ and
    // neither ran on the deploy path (see the block above PLACEHOLDER_URI_RE).
    placeholderUriMarker, fragmentOrQueryByte,
} from './deployPlan';
// J-1 needs sha256("dns_next_resolver"). Imported rather than re-derived: four
// independent definitions of these category ids is the drift R15 cleaned up.
import { CATEGORY } from '../wrappers/EmojiResolverV2';
// R25-L8/L9: the ruleset THIS CODE enforces, fingerprinted. H-9 below compares it
// against the ruleset the CHAIN says it published — a comparison nothing in this
// repository made before.
import { policyHash as repoPolicyHash } from '../wrappers/normalization';

/**
 * FAIL  a user-visible break or a loss of funds. The CLI exits non-zero.
 * WARN  works, but carries an avoidable footgun. Promoted to FAIL under `strict`.
 * INFO  a measured fact about a bootstrap-stage deployment (C-5, H-4, G-2, G-3).
 * SKIP  THE CHECK DID NOT RUN. Not a pass. It has no verdict at all, because the
 *       input it needs (an env var naming an off-plan address) was absent, and a
 *       gate that prints "ok" for something it never looked at is the defect this
 *       whole file exists to prevent.
 */
export type Severity = 'FAIL' | 'WARN' | 'INFO' | 'SKIP';

export interface Check {
    /** stable id, so a runbook can say "preflight R-3 failed" */
    id: string;
    label: string;
    ok: boolean;
    severity: Severity;
    /** measured value, printed either way — this is the debugging surface */
    detail: string;
    /** what to do about it, printed only on failure */
    remedy?: string;
}

export interface PreflightResult {
    checks: Check[];
    failed: Check[];
    warned: Check[];
    /** severity SKIP: checks that could not run. Never counted as passing. */
    skipped: Check[];
    /** which severity table produced this result. Printed by formatPreflight. */
    strict: boolean;
}

/** Minimal chain access. `TonClient.provider(a)` and `Blockchain.provider(a)` both fit. */
export type ProviderFor = (a: Address) => ContractProvider;

export interface PreflightOptions {
    /**
     * THE MAINNET TABLE. Promotes the six money/security comparisons and H-9's
     * unpublished-ruleset case from WARN to FAIL, and turns the two lockdown
     * checks into a gate (with `expectLockdown`). Default false, so every
     * rehearsal path in this repo keeps its current behaviour.
     */
    strict?: boolean;
    /**
     * The `.ton` domain ITEM that delegates the zone to us (`emojiverse.ton`).
     * Not derivable from the deploy plan — it is an NFT in somebody else's
     * collection — so it arrives from the environment. When absent, J-1 is SKIP.
     */
    parentDomainItem?: Address | null;
    /**
     * The operator asserts this deployment is meant to be FULLY LOCKED DOWN:
     * the ruleset published and locked, the collection's authority handover
     * locked. Only meaningful with `strict`; locking is a deliberate late step
     * and both checks are INFO until somebody says the step has been taken.
     */
    expectLockdown?: boolean;
    /** Repo root for the offline integration-kit checks. Defaults to this file's package. */
    repoRoot?: string;
    /**
     * Network config param 44, the suspended-address list, as read from the
     * chain this deployment lives on (M-1). Not reachable through
     * `ContractProvider` — it is a masterchain config value, not a get-method —
     * so the caller fetches it and hands it in with a statement of where it came
     * from. ABSENT => M-1 is SKIP, never a pass.
     */
    suspended?: SuspendedListInput | null;
}

/**
 * Where config param 44 came from, and whether we actually got it.
 *
 * The three states are deliberately distinct. `absent` is a real, positive
 * answer ("this chain suspends nothing"); `unavailable` is the absence of an
 * answer, and the whole point of the SKIP severity is that the two must not
 * print the same way.
 */
export interface SuspendedListInput {
    state: 'read' | 'absent' | 'unavailable';
    /** the raw param-44 cell, required when `state === 'read'` */
    cell?: Cell | null;
    /** printed verbatim in the check detail: the endpoint, or the exact reason */
    source: string;
}

/** config param 44. Named rather than inlined so a grep for it finds this file. */
export const SUSPENDED_PARAM_ID = 44;

/** `Unit` — the value half of `HashmapE 288 Unit`. Zero bits, zero refs. */
const UNIT: DictionaryValue<null> = {
    serialize: () => { throw new Error('preflight never writes config param 44'); },
    parse: () => null,
};

export interface SuspendedList {
    /** every 288-bit dictionary key, verbatim and undecoded */
    keys: bigint[];
    /** `suspended_until:uint32` — the unix time the list stops applying */
    until: number;
}

/**
 * Decode config param 44.
 *
 * THE SHAPE IS NOT GUESSED. `@ton/sandbox` ships a decoder generated from TON's
 * own `crypto/block/block.tlb`, and it carries the source line verbatim
 * (node_modules/@ton/sandbox/dist/config/config.tlb-gen.js, above
 * `loadSuspendedAddressList`):
 *
 *     suspended_address_list#00 addresses:(HashmapE 288 Unit)
 *                               suspended_until:uint32 = SuspendedAddressList;
 *     _ SuspendedAddressList = ConfigParam 44;
 *
 * MEASURED AGAINST REAL DATA, not just read: `@ton/sandbox`'s bundled
 * `defaultConfig` is a mainnet config snapshot and its param 44 decodes here to
 * 180 entries with `suspended_until = 1803189600` (2027-02-21T06:00:00Z) and
 * ZERO bits left over — so tag, key width, value width and trailing field are
 * all confirmed against a list somebody else serialised.
 *
 * THROWS rather than returning a partial answer. A param 44 this decoder cannot
 * read is the one case where "no collision found" would be a lie, so M-1 turns
 * the throw into a FAIL instead of scanning an empty key set.
 */
export function decodeSuspendedAddresses(cell: Cell): SuspendedList {
    const s = cell.beginParse();
    const tag = s.loadUint(8);
    if (tag !== 0x00) {
        throw new Error(`constructor tag 0x${tag.toString(16).padStart(2, '0')}, expected 0x00 `
                      + '(suspended_address_list#00) — param 44 is not the shape this decoder knows');
    }
    const d = s.loadDict(Dictionary.Keys.BigUint(288), UNIT);
    const until = s.loadUint(32);
    if (s.remainingBits !== 0 || s.remainingRefs !== 0) {
        throw new Error(`${s.remainingBits} bits and ${s.remainingRefs} ref(s) left over after `
                      + 'suspended_until:uint32 — the TL-B gained a field, so this decode is stale');
    }
    return { keys: [...d.keys()], until };
}

const MASK256 = (1n << 256n) - 1n;

/**
 * The 288-bit dictionary key for an address: `workchain_id:int32 ‖ account:uint256`,
 * the workchain in two's complement (basechain 0x00000000, masterchain 0xffffffff).
 *
 * The TL-B gives the WIDTH but not the composition, so this was read off real
 * data instead of assumed: across the 180 entries in the mainnet snapshot
 * described above, the leading 32 bits take exactly two values — 0x00000000 and
 * 0xffffffff — which is what a signed workchain id looks like and is not what
 * the high 32 bits of a hash look like.
 */
export function suspendedKeyFor(a: Address): bigint {
    return (BigInt.asUintN(32, BigInt(a.workChain)) << 256n)
         | BigInt('0x' + a.hash.toString('hex'));
}

/**
 * Fetch config param 44 over the toncenter-v2 REST surface, and CLASSIFY THE
 * ANSWER INTO THE THREE STATES ABOVE.
 *
 * It lives here rather than in `scripts/preflight-check.ts` for one reason: the
 * classification is the whole safety property, and a function inside a CLI that
 * self-executes on import cannot be driven by a test. The failure this must
 * never make is turning a failed lookup into `absent` — that would print "no
 * address is suspended" for a lookup that did not happen, on the one check whose
 * false pass costs a name that is sold and can never be minted. So:
 *
 *   read         200 + ok:true + config.bytes
 *   absent       200 + ok:true and NO bytes — a positive "this chain suspends
 *                nothing", which toncenter answers for an unset param
 *   unavailable  EVERYTHING ELSE. non-200, ok:false, a timeout, unparseable
 *                JSON, a base64 body that is not a cell, or a node that does not
 *                implement getConfigParam at all (MyLocalTon's ton-http-api may
 *                not). SKIP, never a pass.
 *
 * This is the same endpoint and the same shape `scripts/config-snapshot.mjs`
 * reads its eleven params from. It is deliberately NOT routed through
 * `TonClient`: masterchain config is not a get-method, `TonClient.api` is
 * `protected`, and a plain fetch against the same base URL is the honest way to
 * reuse the host the client is already talking to.
 */
export async function fetchSuspendedList(
    base: string, apiKey?: string, timeoutMs = 20_000,
): Promise<SuspendedListInput> {
    const url = `${base}/getConfigParam?config_id=${SUSPENDED_PARAM_ID}`
              + (apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : '');
    const where = `GET ${base}/getConfigParam?config_id=${SUSPENDED_PARAM_ID}`;
    try {
        const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!r.ok) return { state: 'unavailable', source: `${where} -> HTTP ${r.status}` };
        const j: any = await r.json();
        if (j?.ok !== true) {
            return { state: 'unavailable',
                     source: `${where} -> ok:false (${String(j?.error ?? 'no error field').slice(0, 80)})` };
        }
        const b64 = j?.result?.config?.bytes;
        if (typeof b64 !== 'string' || b64 === '') {
            return { state: 'absent', source: `${where} -> ok:true with no config.bytes` };
        }
        // A body that is not a cell is a BROKEN READ, not an empty list.
        try { return { state: 'read', cell: Cell.fromBase64(b64), source: where }; }
        catch (e: any) {
            return { state: 'unavailable',
                     source: `${where} -> config.bytes is not a BOC (${String(e?.message ?? e).slice(0, 60)})` };
        }
    } catch (e: any) {
        return { state: 'unavailable', source: `${where} -> ${e?.name ?? ''} ${e?.message ?? e}`.trim() };
    }
}

/**
 * Is `a` on the list? Returns the reason it matched, or null.
 *
 * The exact `wc‖account` key is the assertion. The two extra windows are a
 * deliberate belt-and-braces scan, and they are here because the two error
 * directions are not symmetric: a false positive costs one re-mined vanity salt
 * before deploy, and a false negative costs a name that is sold and can never be
 * minted. A 256-bit window colliding by accident has probability 2^-256, so the
 * extra arms cannot produce noise — they only remove the assumption that the
 * workchain field is where this file thinks it is.
 */
export function suspendedHit(list: SuspendedList, a: Address): string | null {
    const exact = suspendedKeyFor(a);
    const account = BigInt('0x' + a.hash.toString('hex'));
    for (const k of list.keys) {
        if (k === exact) return `exact key match (workchain ${a.workChain})`;
        if ((k & MASK256) === account) {
            return `account hash matches a suspended entry under a DIFFERENT workchain prefix `
                 + `(0x${(k >> 256n).toString(16).padStart(8, '0')})`;
        }
        if ((k >> 32n) === account) {
            return 'account hash matches the HIGH 256 bits of a suspended key — the key layout is '
                 + 'not wc‖account on this chain; treat this as a hit and re-derive the address';
        }
    }
    return null;
}

/** True/false words an operator actually types into an env var. */
const TRUTHY = new Set(['1', 'true', 'yes', 'y', 'on']);
const FALSY = new Set(['0', 'false', 'no', 'n', 'off']);

/**
 * Hosts that are mainnet and cannot be anything else. Deliberately an ALLOWLIST:
 * the inference may only ever turn strict mode ON for a host we can name, because
 * the failure mode of guessing is a mainnet launch that ran the rehearsal table.
 * Anything unrecognised is reported as unrecognised, not assumed to be safe.
 */
const MAINNET_API_HOSTS = [
    'toncenter.com', 'tonapi.io', 'tonhubapi.com', 'ton.org', 'dton.io',
    'tonxapi.com', 'ton.access.orbs.network',
];
/** Substrings that prove a host is NOT mainnet, checked before the allowlist. */
const NOT_MAINNET_MARKERS = ['testnet', 'sandbox', 'devnet', 'staging'];

export interface StrictModeDecision {
    strict: boolean;
    /** where the decision came from — printed, so it is never a guess */
    source: 'MAINNET env' | 'endpoint host' | 'unrecognised endpoint';
    /** one line for the CLI header */
    reason: string;
}

/**
 * WHICH TABLE ARE WE RUNNING? DECIDED IN ONE PLACE, AND SAID OUT LOUD.
 *
 * Two inputs, in this order:
 *
 *   1. MAINNET — explicit and final. `MAINNET=1` arms the launch gate on any
 *      endpoint (including a localnet, which is how the gate itself gets
 *      rehearsed). `MAINNET=0` disarms it on any endpoint, which an operator
 *      needs when reading a mainnet deployment they are not launching.
 *   2. the endpoint host recorded in the deploy summary. `deploy-localnet.json`
 *      carries `"endpoint": "http://127.0.0.1:8082/api/v2"`, so the host is
 *      always available and is the one fact that cannot be forgotten on the
 *      command line.
 *
 * A loopback or RFC1918 host is a rehearsal. A host carrying `testnet` is not
 * mainnet. A host on MAINNET_API_HOSTS is mainnet. ANYTHING ELSE IS UNRECOGNISED:
 * the mode stays permissive and the reason says so in those words, because a
 * silent guess in either direction is worse than a printed "I do not know".
 */
export function decideStrictMode(
    env: Record<string, string | undefined> = {}, endpoint?: string,
): StrictModeDecision {
    const raw = (env.MAINNET ?? '').trim().toLowerCase();
    if (raw !== '') {
        if (TRUTHY.has(raw)) return {
            strict: true, source: 'MAINNET env',
            reason: `MAINNET=${env.MAINNET} — the launch table, on every check`,
        };
        if (FALSY.has(raw)) return {
            strict: false, source: 'MAINNET env',
            reason: `MAINNET=${env.MAINNET} explicitly disarms the launch table`,
        };
        // Not a word we recognise. Do NOT fall through to the inference: the
        // operator clearly meant something, and acting on a different input than
        // the one they typed is how a launch gate lies.
        return {
            strict: false, source: 'MAINNET env',
            reason: `MAINNET=${env.MAINNET} is not one of ${[...TRUTHY].join('/')} or `
                  + `${[...FALSY].join('/')} — treated as UNSET; set MAINNET=1 for the launch table`,
        };
    }

    let host = '';
    try { host = new URL(endpoint ?? '').hostname.toLowerCase(); } catch { /* below */ }
    if (!host) return {
        strict: false, source: 'unrecognised endpoint',
        reason: `no endpoint host to judge (${endpoint ?? 'none'}) — permissive; set MAINNET=1 for the launch table`,
    };

    const local = host === 'localhost' || host.endsWith('.local') || host === '::1'
        || /^127\./.test(host) || /^0\.0\.0\.0$/.test(host) || /^10\./.test(host)
        || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (local) return {
        strict: false, source: 'endpoint host',
        reason: `${host} is loopback/private — a rehearsal network`,
    };
    const marker = NOT_MAINNET_MARKERS.find(m => host.includes(m));
    if (marker) return {
        strict: false, source: 'endpoint host',
        reason: `${host} contains "${marker}" — not mainnet`,
    };
    if (MAINNET_API_HOSTS.some(h => host === h || host.endsWith('.' + h))) return {
        strict: true, source: 'endpoint host',
        reason: `${host} is a known MAINNET public API — the launch table`,
    };
    return {
        strict: false, source: 'unrecognised endpoint',
        reason: `${host} is not a host this file can identify as mainnet OR as a rehearsal. `
              + `Running PERMISSIVE. If this is mainnet, re-run with MAINNET=1`,
    };
}

const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });

/** A label that cannot be registered, used for the "unregistered name" probes.
 *  Two test tubes: legal emoji, 2 units, and nobody is ever going to buy it. */
export const PROBE_LABEL = '🧪🧪';

/**
 * The two backends disagree about failure. `TonClient.provider().get()` THROWS on
 * a non-zero exit code; `@ton/sandbox`'s returns the result with `exitCode` set
 * and an empty stack, so the caller only finds out when the reader underflows —
 * a different exception, from a different line, with a useless message.
 *
 * Normalising here is what makes "the same checks run against both" true rather
 * than nearly true.
 */
async function tryGet(p: ContractProvider, method: string, args: TupleItem[] = []) {
    const r: any = await p.get(method, args);
    if (typeof r?.exitCode === 'number' && r.exitCode !== 0) {
        throw new Error(`get-method ${method} exit_code ${r.exitCode}`);
    }
    return r as { stack: any };
}

/** dnsresolve(subdomain, category) with the reply parsed, never throwing. */
export async function askDns(
    provider: ContractProvider, subdomain: Buffer, category: bigint,
): Promise<{ bits: number; cell: Cell | null; tag: number; address: Address | null; err?: string }> {
    try {
        const r = await tryGet(provider, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(subdomain).endCell() },
            { type: 'int', value: category },
        ]);
        const bits = r.stack.readNumber();
        const cell = r.stack.readCellOpt();
        const { tag, address } = readDnsRecord(cell);
        return { bits, cell, tag, address };
    } catch (e: any) {
        return { bits: -1, cell: null, tag: 0, address: null, err: e?.message ?? String(e) };
    }
}

/**
 * Run every coherence check against a live (or sandboxed) deployment.
 *
 * `plan` is the SAME object the deploy was built from, so this compares the
 * chain against the intent rather than against a second transcription of it.
 */
export async function preflight(
    providerFor: ProviderFor, plan: DeployPlan, opts: PreflightOptions = {},
): Promise<PreflightResult> {
    const checks: Check[] = [];
    const add = (c: Check) => { checks.push(c); return c; };
    const reg = providerFor(plan.registrar);
    const col = providerFor(plan.collection);

    const strict = opts.strict === true;
    /**
     * The six comparisons whose severity depends on the table. Every one of them
     * is "the chain holds a different number than the plan you are checking
     * against", and on mainnet every one of them costs money rather than time —
     * see the R26-1 block in the header for what each one costs.
     */
    const money: Severity = strict ? 'FAIL' : 'WARN';
    /** The lockdown gate is armed only when the operator says the locks are pulled. */
    const lockdown: Severity = strict && opts.expectLockdown === true ? 'FAIL' : 'INFO';
    /**
     * R26-REVIEW-2. I-3 SPLITS FOR A DIFFERENT REASON THAN `money`, WHICH IS WHY
     * IT IS NOT `money`.
     *
     * Every row on the `money` list is "the chain holds a different number than
     * the plan", and none of those is ever CORRECT on a rehearsal — a wrong
     * feeDestination on localnet is still wrong, it just costs nothing. A
     * placeholder metadata URI is the opposite: `http://localhost:3000/item/` is
     * the RIGHT value on a MyLocalTon rehearsal and a launch-stopping one on
     * mainnet. Same measurement, opposite verdict, so it gets its own name rather
     * than quietly widening what `money` means.
     */
    const placeholderUri: Severity = strict ? 'FAIL' : 'WARN';

    // ---------------------------------------------------------------- A. alive
    for (const [id, label, addr] of [
        ['A-1', 'registrar account is active', plan.registrar],
        ['A-2', 'collection account is active', plan.collection],
    ] as [string, string, Address][]) {
        let state = 'unreachable', detail = '';
        try {
            const st = await providerFor(addr).getState();
            state = st.state.type;
            detail = `${eq(addr)}  state=${state}  balance=${(Number(st.balance) / 1e9).toFixed(4)} TON`;
        } catch (e: any) { detail = `${eq(addr)}  ${e?.message ?? e}`; }
        add({
            id, label, ok: state === 'active', severity: 'FAIL', detail,
            remedy: 'the contract was never deployed at this address, or the deploy '
                  + 'value was too low and it was never activated. Re-run '
                  + 'scripts/deploy-localnet.ts — it is safe to re-run.',
        });
    }

    // ------------------------------------------------------- B. code == build
    for (const [id, label, addr, artifact] of [
        ['B-1', 'registrar code hash matches build/', plan.registrar, 'emoji_registrar_v4'],
        ['B-2', 'collection code hash matches build/', plan.collection, 'emoji_nft_collection'],
    ] as [string, string, Address, string][]) {
        let got = '(no code)';
        try {
            const st = await providerFor(addr).getState();
            if (st.state.type === 'active' && st.state.code) {
                got = shortHash(Cell.fromBoc(st.state.code)[0]);
            }
        } catch (e: any) { got = `error: ${e?.message ?? e}`; }
        const want = plan.codeHashes[artifact];
        add({
            id, label, ok: got === want, severity: 'FAIL',
            detail: `on chain ${got}   build ${want}`,
            remedy: 'the deployed bytecode is not what `node build.mjs` currently produces. '
                  + 'Either the chain is stale (redeploy) or your working tree changed since '
                  + 'the deploy (rebuild, then redeploy). Do not debug behaviour until these '
                  + 'agree — you would be debugging two different contracts.',
        });
    }

    // ------------------------------------------------------------- C. wiring
    let collectionOnRegistrar: Address | null = null;
    try {
        const r = await tryGet(reg, 'nftCollection');
        collectionOnRegistrar = r.stack.readAddressOpt();
    } catch { /* handled by the check */ }
    add({
        id: 'C-1', label: 'registrar.nftCollection() == collection',
        ok: collectionOnRegistrar !== null && collectionOnRegistrar.equals(plan.collection),
        severity: 'FAIL',
        detail: collectionOnRegistrar ? eq(collectionOnRegistrar) : 'null (never set)',
        remedy: 'SetNftCollection was never delivered. Until it is, a Reveal CHARGES THE '
              + 'BUYER and mints no NFT — and since R12 the NFT item is where records live, '
              + 'so the name also never resolves. Re-run the deploy script.',
    });

    let minter: Address | null = null;
    try { minter = (await tryGet(col, 'minter')).stack.readAddress(); } catch { /* below */ }
    add({
        id: 'C-2', label: 'collection.minter() == registrar', severity: 'FAIL',
        ok: minter !== null && minter.equals(plan.registrar),
        detail: minter ? eq(minter) : 'unreadable',
        remedy: 'the collection will refuse every Mint the registrar sends (ERR_NOT_MINTER). '
              + 'The registrar cannot fix this — `minter` is set in the collection\'s storage '
              + 'at construction, so a mismatch means the collection was built against a '
              + 'DIFFERENT registrar address. Redeploy the collection.',
    });

    let colAdmin: Address | null = null, handoverLocked: boolean | null = null;
    let pendingAdmin: Address | null = null, pendingMinter: Address | null = null;
    // R26-1 (P3). `handoverRead` IS THE POINT OF THIS VARIABLE.
    //
    // C-4 asserted `pendingAdmin === null && pendingMinter === null`, and both
    // locals stay null when the getter THROWS — an uninit collection, a wrong
    // address in the summary, a build without the getter. So the one check that
    // exists to say "no authority change is staged" answered "none staged" for a
    // collection it could not read at all. The absence of evidence was reported as
    // evidence of absence, on an authority check.
    let handoverRead = false, handoverErr = '';
    try {
        const h = await tryGet(col, 'handover');
        colAdmin = h.stack.readAddress();
        pendingAdmin = h.stack.readAddressOpt();
        h.stack.readNumber();                        // pendingAdminAt
        h.stack.readAddress();                       // minter (already checked)
        pendingMinter = h.stack.readAddressOpt();
        h.stack.readNumber();                        // pendingMinterAt
        handoverLocked = h.stack.readBoolean();
        handoverRead = true;
    } catch (e: any) { handoverErr = e?.message ?? String(e); }
    add({
        id: 'C-3', label: 'collection.admin == the deployer/admin', severity: 'FAIL',
        ok: colAdmin !== null && colAdmin.equals(plan.admin),
        detail: colAdmin ? eq(colAdmin) : 'unreadable',
        remedy: 'you cannot send SetResolver/SetContent/SetMinter to this collection.',
    });
    add({
        id: 'C-4', label: 'no admin/minter handover is staged', severity: 'FAIL',
        ok: handoverRead && pendingAdmin === null && pendingMinter === null,
        detail: handoverRead
            ? `pendingAdmin=${pendingAdmin ? eq(pendingAdmin) : 'none'}  `
              + `pendingMinter=${pendingMinter ? eq(pendingMinter) : 'none'}`
            : `handover() UNREADABLE: ${handoverErr.slice(0, 90)}`,
        remedy: handoverRead
            ? 'a staged authority change is waiting to fire. Cancel it (cancelAdminBody / '
            + 'cancelMinterBody) before going further.'
            : 'handover() did not answer, so NOTHING IS KNOWN about staged authority changes '
            + 'on this collection — this check has no opinion and must not be read as one. '
            + 'Fix C-2/C-3 (usually: the collection address in the summary is not this build\'s) '
            + 'and re-run.',
    });
    add({
        id: 'C-5', label: 'collection handover is UNLOCKED (bootstrap)', severity: 'INFO',
        ok: handoverLocked === false,
        detail: `handoverLocked=${handoverLocked}`,
        remedy: 'LockHandover() has been pulled — every authority change from here is staged '
              + 'behind 48 hours. That is correct for mainnet and wrong for a rehearsal you '
              + 'want to be able to re-wire.',
    });

    let registrarAdmin: Address | null = null;
    try { registrarAdmin = (await tryGet(reg, 'adminAddress')).stack.readAddress(); } catch { /**/ }
    add({
        id: 'C-6', label: 'registrar.adminAddress() == the deployer/admin', severity: 'FAIL',
        ok: registrarAdmin !== null && registrarAdmin.equals(plan.admin),
        detail: registrarAdmin ? eq(registrarAdmin) : 'unreadable',
    });

    // --------------------------------------------------- D. R12: ZERO resolvers
    let resolverCount: number | null = null;
    try { resolverCount = (await tryGet(reg, 'resolverCount')).stack.readNumber(); } catch { /**/ }
    add({
        id: 'D-1', label: 'registrar.resolverCount() == 0   (R12)', severity: 'FAIL',
        ok: resolverCount === 0,
        detail: `count=${resolverCount}`,
        remedy: 'AddResolver was sent. R12 moved records into each name\'s own NFT item; a '
              + 'wired legacy resolver takes per-name state (the ~16k ceiling R12 removed) '
              + 'AND creates a split brain — the holder can write a DIFFERENT address there '
              + 'and any client still pointed at it reads that one. There is no RemoveResolver '
              + 'path that un-writes the state already fanned out; REDEPLOY.',
    });

    let pointedResolver: Address | null = null;
    try { pointedResolver = (await tryGet(col, 'collection_resolver')).stack.readAddress(); } catch { /**/ }
    add({
        id: 'D-2', label: 'collection_resolver() names an address queries actually reach',
        // R26-1: FAIL on mainnet. Nothing on chain breaks, but this is the getter
        // an integrator READS to publish our zone, so on mainnet a wrong value
        // ships a wrong address into wallet configs — and un-shipping it means
        // waiting for every consumer to re-read.
        severity: money,
        ok: pointedResolver !== null && pointedResolver.equals(plan.collection),
        detail: pointedResolver ? eq(pointedResolver) : 'unreadable',
        remedy: 'R12 made dnsresolve route to the per-name ITEM and stop reading this field, '
              + 'so it is now a getter that can name a contract no query ever reaches '
              + '(tests/R12FalloutAudit.spec.ts F-8). Nothing breaks, but an integrator who '
              + 'reads it — MyTonWallet reads exactly this shape — publishes the wrong '
              + 'address. Send setResolverBody(collection).',
    });

    // ------------------------------------------ E. item code / address derivation
    const probeHash = nameHashOf(PROBE_LABEL);
    const wantItem = plan.itemFor(probeHash);
    let gotItem: Address | null = null;
    try {
        const r = await tryGet(col, 'get_nft_address_by_index', [{ type: 'int', value: probeHash }]);
        gotItem = r.stack.readAddress();
    } catch { /**/ }
    add({
        id: 'E-1', label: 'collection derives the item address the wrappers derive',
        severity: 'FAIL',
        ok: gotItem !== null && gotItem.equals(wantItem),
        detail: `chain ${gotItem ? eq(gotItem) : 'unreadable'}\n      local ${eq(wantItem)}`,
        remedy: 'the itemCode baked into the collection\'s storage is not build/'
              + 'emoji_nft_item.boc.b64, or ItemInitState drifted. Every item address in the '
              + 'collection is therefore different from what every wrapper, script and front '
              + 'end computes — mints land at addresses nothing can find. This is what R12 '
              + 'did to the vanity address. Rebuild and REDEPLOY THE COLLECTION.',
    });

    // ------------------------------------------------- F. the three router shapes
    const routerShapes: [string, keyof typeof QueryShape, string][] = [
        ['F-1', 'zoneTable', 'MyTonWallet / tonapi / Tonkeeper  "\\0<label>\\0"'],
        ['F-2', 'rootWalk', 'tonweb / OpenMask root walk        "\\0emoji\\0<label>\\0"'],
        ['F-3', 'tonParent', '.ton domain-item parent            "<label>\\0"'],
    ];
    for (const [id, shape, who] of routerShapes) {
        const q = QueryShape[shape](PROBE_LABEL);
        const want = expectedRouterBits(shape, PROBE_LABEL);
        const r = await askDns(col, q, CATEGORY_WALLET);
        const pointsAtItem = r.address !== null && r.address.equals(wantItem);
        add({
            id, label: `router answers ${who}`, severity: 'FAIL',
            ok: r.bits === want && r.tag === DNS_NEXT_RESOLVER_TAG && pointsAtItem,
            detail: `bits=${r.bits} (want ${want})  tag=0x${r.tag.toString(16)} `
                  + `(want 0xba93)  -> ${r.address ? eq(r.address) : r.err ?? 'no address'}`
                  + (r.bits === 48 ? '\n      << bits=48 is a PRE-R12 build: the stub consumed only the zone label'
                     : r.bits === 8 ? '\n      << bits=8 is a PRE-R9-1 build'
                     : ''),
            remedy: 'this client class gets "name not found" for every name in the zone. '
                  + 'bits=0 with the tonParent shape specifically means the collection is a '
                  + 'pre-R12b pass-through stub and `emojiverse.ton` CANNOT be delegated to '
                  + 'it. Rebuild and redeploy.',
        });
    }

    // the zone's own two self-queries
    const selfByte = await askDns(col, Buffer.from([0]), CATEGORY_WALLET);
    add({
        id: 'F-4', label: 'router answers the bare self-reference "\\0"', severity: 'FAIL',
        ok: selfByte.bits === 8 && selfByte.cell === null,
        detail: `bits=${selfByte.bits} (want 8)  record=${selfByte.cell ? 'present' : 'null'}`,
        remedy: 'TEP-81 requires a non-root resolver to accept the self byte. bits=0 here is '
              + '"lookup failed" and some clients probe the zone this way before walking it.',
    });
    const zoneSelf = Buffer.concat([Buffer.from([0]), Buffer.from('emoji'), Buffer.from([0])]);
    const zq = await askDns(col, zoneSelf, CATEGORY_WALLET);
    add({
        id: 'F-5', label: 'router answers "\\0emoji\\0" as the zone itself', severity: 'WARN',
        ok: zq.bits === zoneSelf.length * 8 && zq.cell === null,
        detail: `bits=${zq.bits} (want ${zoneSelf.length * 8})  record=${zq.cell ? 'present' : 'null'}`,
        remedy: 'mainnet\'s config-#4 root answers "\\0ton\\0" this way (resolved, no records); '
              + 'a root-walking client that probes the zone before the name expects the same.',
    });

    // -------------------------------------------- G. an UNREGISTERED name is sane
    let available: boolean | null = null;
    try {
        const r = await tryGet(reg, 'isAvailable', [{ type: 'int', value: probeHash }]);
        available = r.stack.readBoolean();
    } catch { /**/ }
    add({
        id: 'G-1', label: `unregistered probe name ${PROBE_LABEL} reads as available`,
        severity: 'FAIL', ok: available === true,
        detail: `isAvailable(${PROBE_LABEL})=${available}`,
        remedy: 'either somebody registered the probe name on this deployment (harmless, pick '
              + 'another) or the registrar is not answering — check B-1.',
    });

    let probeItemState = 'unknown';
    try { probeItemState = (await providerFor(wantItem).getState()).state.type; } catch { /**/ }
    add({
        id: 'G-2', label: 'the unregistered name\'s item account does not exist yet',
        severity: 'INFO', ok: probeItemState === 'uninit',
        detail: `${eq(wantItem)} state=${probeItemState}`,
    });

    // THE ONE THAT SURPRISES PEOPLE: the router answers for a name that does not
    // exist. It must — routing is a pure address derivation and the collection
    // holds no registry. The walk then dies at the uninit item, which is a
    // get-method failure, NOT resolved_bits=0.
    const unregWalk = await askDns(providerFor(wantItem), Buffer.from([0]), CATEGORY_WALLET);
    add({
        id: 'G-3', label: 'walking an unregistered name fails AT THE ITEM, not at the router',
        severity: 'INFO', ok: unregWalk.bits <= 0,
        detail: unregWalk.err
            ? `item get-method threw: ${String(unregWalk.err).slice(0, 90)}`
            : `bits=${unregWalk.bits}`,
        remedy: 'expected. tests/R12FalloutAudit.spec.ts F-5 documents it: a client walking an '
              + 'unregistered name gets a THROWN get-method at an uninit account rather than a '
              + 'clean resolved_bits=0. Integrators must treat a get-method failure at hop N>0 '
              + 'as "not found" — wrappers/tonDnsClient.ts does.',
    });

    // ---------------------------------------------- H. the money config reads back
    /**
     * R26-1 (P3). `num()` RETURNED `null` ON ANY EXCEPTION, AND `Number(null)` IS 0.
     *
     * H-5 asserted `Number(timelock) === plan.config.adminTimelock` and H-6
     * asserted `Number(refBps) === plan.config.referralBps`. When the getter threw
     * — uninit account, wrong address in the summary, a registrar built without the
     * getter — both read GREEN for any plan whose value happened to be 0. That is
     * not a hypothetical pairing: `referralBps: 0` is a plausible launch choice, and
     * `adminTimelock: 0` is precisely the dangerous configuration H-5 exists to
     * catch, so the two checks were at their most confident exactly where they were
     * blind. A read now reports WHETHER IT HAPPENED, separately from what it said.
     */
    interface Reading { read: boolean; value: bigint | null; err: string }
    const num = async (m: string, args: TupleItem[] = []): Promise<Reading> => {
        try { return { read: true, value: (await tryGet(reg, m, args)).stack.readBigNumber(), err: '' }; }
        catch (e: any) { return { read: false, value: null, err: e?.message ?? String(e) }; }
    };
    /** "chain 172800s" or "chain UNREADABLE(...)" — the same shape either way. */
    const shown = (r: Reading, unit = '') =>
        r.read ? `${r.value}${unit}` : `UNREADABLE(${r.err.slice(0, 60)})`;
    let p2: bigint | null = null, p3: bigint | null = null, p4: bigint | null = null;
    let p5: bigint | null = null, p67: bigint | null = null;
    try {
        const r = await tryGet(reg, 'firstYearPrices');
        p2 = r.stack.readBigNumber(); p3 = r.stack.readBigNumber(); p4 = r.stack.readBigNumber();
        p5 = r.stack.readBigNumber(); p67 = r.stack.readBigNumber();
    } catch { /**/ }
    const wantPrices = plan.config.prices;
    const priceOk = p2?.toString() === wantPrices.p2 && p3?.toString() === wantPrices.p3
                 && p4?.toString() === wantPrices.p4 && p5?.toString() === wantPrices.p5
                 && p67?.toString() === wantPrices.p67;
    add({
        id: 'H-1', label: 'firstYearPrices() are the prices in the plan', severity: 'FAIL',
        ok: priceOk,
        detail: `chain  ${[p2, p3, p4, p5, p67].map(x => x === null ? '?' : (Number(x) / 1e9)).join(' / ')} TON\n`
              + `      plan   ${[wantPrices.p2, wantPrices.p3, wantPrices.p4, wantPrices.p5, wantPrices.p67]
                    .map(x => Number(BigInt(x)) / 1e9).join(' / ')} TON  (2 / 3 / 4 / 5 / 6-7 emoji)`,
        remedy: 'the registrar was deployed with a different price table than the one you are '
              + 'checking against. SetFirstYearPrice can fix it in place while prices are '
              + 'unlocked; check H-4 first.',
    });

    const permanent = await num('permanentPrice');
    add({
        id: 'H-2', label: 'permanentPrice() matches the plan', severity: money,
        ok: permanent.read && permanent.value?.toString() === plan.config.permanentPrice,
        detail: `chain ${shown(permanent, ' nanoton')}   plan ${plan.config.permanentPrice}`,
        remedy: 'a permanent registration is the largest single payment this contract takes and '
              + 'this is the number it takes. A mismatch means the registrar was deployed from a '
              + 'different plan than the one you are checking against — find out which of the two '
              + 'is wrong before anyone buys anything. SetPermanentPrice can fix it in place '
              + 'while prices are unlocked (H-4).',
    });

    let minDelay: number | null = null, maxAge: number | null = null;
    try {
        const r = await tryGet(reg, 'commitTiming');
        minDelay = r.stack.readNumber(); maxAge = r.stack.readNumber();
    } catch { /**/ }
    add({
        id: 'H-3', label: 'commitTiming() is the commit window in the plan', severity: 'FAIL',
        ok: minDelay === plan.config.commitMinDelay && maxAge === plan.config.commitMaxAge,
        detail: `chain minDelay=${minDelay}s maxAge=${maxAge}s   `
              + `plan minDelay=${plan.config.commitMinDelay}s maxAge=${plan.config.commitMaxAge}s`,
        remedy: 'a Reveal sent before minDelay is REFUNDED, not thrown (R8-12), so a wrong '
              + 'value here reads as "registration silently did nothing".',
    });

    let pricesLocked: boolean | null = null, importsLocked: boolean | null = null;
    try { pricesLocked = (await tryGet(reg, 'pricesLocked')).stack.readBoolean(); } catch { /**/ }
    try { importsLocked = (await tryGet(reg, 'importsLocked')).stack.readBoolean(); } catch { /**/ }
    add({
        id: 'H-4', label: 'prices and imports are still UNLOCKED (pre-launch)', severity: 'INFO',
        ok: pricesLocked === false && importsLocked === false,
        detail: `pricesLocked=${pricesLocked}  importsLocked=${importsLocked}`,
        remedy: 'these are ONE-WAY. If either reads true on a rehearsal deployment you cannot '
              + 'adjust prices or import names on it any more — redeploy.',
    });

    const timelock = await num('adminTimelock');
    add({
        id: 'H-5', label: 'adminTimelock() matches the plan', severity: money,
        // `timelock.read &&` is the P3 fix. ADMIN_TIMELOCK_FLOOR is 0 ("expedited",
        // registrar :91), so `adminTimelock: 0` is a LEGAL plan value — which is
        // exactly why `Number(null) === 0` made this check confirm the most
        // dangerous configuration it can see, from a getter that never answered.
        ok: timelock.read && Number(timelock.value) === plan.config.adminTimelock,
        detail: `chain ${shown(timelock, 's')}   plan ${plan.config.adminTimelock}s`,
        remedy: 'this is the staged-handover window. At 0 an admin-key compromise is instant and '
              + 'total — nominate, accept, done, with no cancel window — instead of 48 h during '
              + 'which `pendingAdmin()` is public and cancelAdminTransferBody still works. '
              + 'RAISING it is immediate; LOWERING it is itself subject to the window in force '
              + '(V7-19b), so fix this BEFORE the key is worth anything.',
    });

    const refBps = await num('referralBps');
    add({
        id: 'H-6', label: 'referralBps() matches the plan', severity: money,
        // Same P3 shape as H-5: `referralBps: 0` is a plausible launch choice, so
        // an unreadable getter agreed with the plan for free.
        ok: refBps.read && Number(refBps.value) === plan.config.referralBps,
        detail: `chain ${shown(refBps, ' bps')}   plan ${plan.config.referralBps} bps`,
        remedy: 'every registration pays this share to the referrer named in the message. Wrong '
              + 'here means either the partner programme silently pays nothing (0) or it pays out '
              + 'of the protocol\'s side of every sale. setReferralBpsBody fixes it in place.',
    });

    const signerKey = await num('signerKey');
    const wantKey = BigInt('0x' + plan.config.signerPublicKey);
    add({
        id: 'H-7', label: 'signerKey() is the attestation key in the plan', severity: 'FAIL',
        ok: signerKey.read && signerKey.value === wantKey,
        detail: `chain ${signerKey.read ? signerKey.value!.toString(16).padStart(64, '0') : shown(signerKey)}\n`
              + `      plan  ${plan.config.signerPublicKey}`,
        remedy: 'every Reveal will be refused with exit 402 (bad attestation signature). This '
              + 'is the single most common "registration does nothing" cause on a rehearsal: '
              + 'the deploy used one SIGNER_SEED and the registration script another.',
    });

    let feeDest: Address | null = null;
    try { feeDest = (await tryGet(reg, 'feeDestination')).stack.readAddress(); } catch { /**/ }
    add({
        id: 'H-8', label: 'feeDestination() matches the plan', severity: money,
        ok: feeDest !== null && feeDest.toString({ bounceable: true, urlSafe: true }) === plan.config.feeDestination,
        detail: `chain ${feeDest ? eq(feeDest) : 'unreadable'}   plan ${plan.config.feeDestination}`,
        remedy: 'THIS ONE FIELD IS WHERE ALL PROTOCOL REVENUE GOES. R17-37 measured the reason it '
              + 'cannot be worked around at withdraw time: `Withdraw.to` is a CROSS-CHECK, not a '
              + 'routing argument — the money is sent to cfg.feeDestination whatever the operator '
              + 'writes in the message. An operator withdrawing "to the multisig" while this still '
              + 'names an old EOA got it at the old EOA, silently. setFeeDestinationBody fixes it, '
              + 'and it is admin-only, so fix it before the first sale rather than after.',
    });

    // =========================================================================
    // R25-L8 / R25-L9. THE ONE ATTESTATION INPUT NOBODY EVER COMPARED.
    // =========================================================================
    //
    // H-7 above compares the chain's signerKey() against the plan's. The
    // attestation preimage binds FOUR things — registrar, policyHash, purpose,
    // boundSender (V7-29 + R14-1 + R24-1) — and until now preflight checked
    // exactly one of them.
    //
    // `policyHash` is the one that fails silently AND permanently:
    //
    //   SILENTLY, because `signAttestationV2(..., policyHash: bigint = 0n, ...)`
    //   DEFAULTS it. Omitting it is not a type error and not a runtime error; it
    //   is a correct-looking signature that the chain answers with a plain 402,
    //   which reads as a signer-KEY problem. There are ~500 call sites, so this
    //   cannot be fixed by inspecting call sites — it has to be caught by
    //   comparing the two values that must agree. `verifyAttestation`, the
    //   helper that exists to catch a bad signature BEFORE gas is spent, carried
    //   the identical `?? 0n` default: the safety net had the same hole as the
    //   thing it was catching. (Fixed with this round — it now requires the
    //   field.)
    //
    //   PERMANENTLY, because `SetNormalizationPolicy` refuses `policyHash == 0`
    //   with 466 ERR_BAD_POLICY_HASH (registrar :6122, R17-27) — writing the
    //   sentinel back un-publishes the ruleset and voids V7-29 silently. The
    //   policy is WRITE-ONCE-NONZERO: a deployment can move forward to another
    //   hash but can never return to "not yet published". There is no undo.
    //
    // So the comparison below is between the ruleset THIS BUILD enforces
    // (`wrappers/normalization.policyHash()`, which fingerprints the frozen
    // `emoji-table.json` plus the rule set — V7-21c) and the ruleset the CHAIN
    // claims to have published. Those two must be the same number on launch day,
    // and nothing in this repository asked.
    //
    // R26-1 (P3). THE LOCK STATE WAS READ FROM A GET-METHOD THAT DOES NOT EXIST.
    //
    // This block asked `policyLocked()`. The registrar has 51 get-methods and that
    // is not one of them: the lock ships as the SECOND element of
    // `normalizationPolicy(): (int, bool)` (registrar :6803). So `tryGet` threw on
    // every deployment ever checked, `policyLocked` was permanently null, and:
    //
    //   * H-9's detail never printed the lock state — the single fact that decides
    //     whether a wrong published digest is still fixable;
    //   * H-10 (`policyLocked === true && chainPolicy === 0n`) could not be false,
    //     so the check for the ONE unrecoverable policy state was a tautology. It
    //     was green on the deployment it exists to stop, for the same reason the
    //     R16 finding above was: nothing was actually compared.
    //
    // Both values now come from ONE read of the getter that exists, and both checks
    // require that read to have succeeded.
    //
    // R31-F8b then found that fixing the INPUT left H-10 unreachable anyway — the
    // chain refuses to lock hash 0 (466), so the conjunction above cannot occur —
    // while the reachable unrecoverable state (locked at the WRONG hash) left it
    // green. H-10's condition is widened at its own definition below; read that
    // comment for the current test.
    let chainPolicy: bigint | null = null, policyLocked: boolean | null = null;
    let policyRead = false, policyErr = '';
    try {
        const r = await tryGet(reg, 'normalizationPolicy');
        chainPolicy = r.stack.readBigNumber();
        policyLocked = r.stack.readBoolean();
        policyRead = true;
    } catch (e: any) { policyErr = e?.message ?? String(e); }
    const wantPolicy = repoPolicyHash();
    const hex64 = (v: bigint | null) => v === null ? '?' : '0x' + v.toString(16).padStart(64, '0');

    add({
        id: 'H-9', label: 'normalizationPolicy() is the ruleset this build enforces',
        // The severity splits, but `ok` does NOT: a deployment at the sentinel
        // has not published a ruleset, and preflight must say so every time.
        //
        //   at 0, rehearsal   WARN — expected while nothing is for sale.
        //   at 0, STRICT      FAIL. R26-1: this was WARN in every mode, and the CLI
        //               exits non-zero only on FAIL, so the launch blocker this
        //               check's own remedy describes printed "deployment is
        //               coherent (1 warning)" and exited 0. A mainnet registrar
        //               left at the sentinel can never publish a ruleset at all
        //               (SetNormalizationPolicy refuses 0 with 466), so the gate
        //               was open on the one state with no remedy but a redeploy.
        //   non-zero    FAIL — the chain published something, and it is not what
        //               this build normalises with. Every Reveal 402s.
        //   unreadable  FAIL — no verdict is possible, so it cannot be a warning.
        severity: chainPolicy === 0n && !strict ? 'WARN' : 'FAIL',
        ok: policyRead && chainPolicy === wantPolicy,
        detail: (policyRead ? `chain ${hex64(chainPolicy)}` : `chain UNREADABLE(${policyErr.slice(0, 60)})`)
              + (chainPolicy === 0n ? '   <- the documented "not yet published" sentinel\n' : '\n')
              + `      build ${hex64(wantPolicy)}   (wrappers/emoji-table.json + the rule set)`
              + (policyRead ? `\n      policyLocked=${policyLocked}` : ''),
        remedy: !policyRead
            ? 'normalizationPolicy() did not answer, so the ruleset the chain published is '
            + 'UNKNOWN — this row is not a verdict. Check A-1/B-1 first: the usual cause is that '
            + 'the registrar address in the summary is not this build\'s, in which case every '
            + 'comparison below it is against the wrong contract.'
            : chainPolicy === 0n
            ? 'BEFORE MAINNET ISSUANCE: send SetNormalizationPolicy with the build hash above. '
            + 'At 0 every attestation binds a policy hash that commits to nothing, so V7-29 — '
            + '"change the ruleset and every signature issued under the old one dies" — is off. '
            + 'It is also ONE-WAY: once set it can never be returned to 0 (466), so publish the '
            + 'RIGHT value, and re-run this check before the first Reveal.'
            : 'the chain published a ruleset that is not the one this build normalises with. '
            + 'Every attestation signed here binds the build value and the contract re-derives '
            + 'the chain value, so EVERY Reveal fails 402 and refunds — which looks like a signer-'
            + 'key failure and is not one. Either the table was regenerated after the policy was '
            + 'published, or the wrong hash was published. It cannot be unset; publish the correct '
            + 'hash (SetNormalizationPolicy) unless policyLocked is already true.',
    });

    // =========================================================================
    // R31-F8b. H-10 WAS STRUCTURALLY UNREACHABLE, AND THE STATE IT IS NAMED FOR
    // WAS NOT THE UNRECOVERABLE ONE.
    // =========================================================================
    //
    // R26-1 (P3) fixed H-10's INPUT — the lock came from a getter that does not
    // exist, so `policyLocked` was permanently null and the row was green on
    // every deployment in this repo's history. What survived is the CONDITION.
    //
    // The old test was `policyLocked === true && chainPolicy === 0n`, i.e. "locked
    // at the 0 sentinel", R14B1-11's transposed-runbook hazard. Measured on this
    // build (audit/round30/admin/P1_preflight_fires.spec.ts P1-16): sending
    // `LockNormalizationPolicy` to a fresh registrar leaves `normalizationPolicy()`
    // = (0, false) — the contract refuses to lock the sentinel with 466 — and
    // there is no op anywhere that writes hash 0 or clears policyLocked. So that
    // conjunction cannot occur on any chain running this bytecode: a FAIL-severity
    // row with a severity it can never spend.
    //
    // Meanwhile the state that IS reachable and IS unrecoverable — locked at a
    // hash this build does not implement — left H-10 GREEN and was caught only by
    // H-9. H-9 is the right row for "the published ruleset is not ours", but its
    // remedy is "publish the correct hash", which is exactly the thing that is no
    // longer possible once the lock is on (438).
    //
    // So H-10 is WIDENED to `!(locked && hash != buildHash)`. That subsumes the
    // old condition — `wantPolicy` is never 0 (it fingerprints the frozen emoji
    // table plus the rule set) so locked-at-0 still fires — and adds the reachable
    // case. The split between the two rows is now the split between the two
    // remedies: H-9 says the digest is wrong, H-10 says it is wrong AND frozen,
    // and only H-10's answer is "redeploy".
    //
    // Fired against a live chain in that exact state by
    // audit/round31/deploy/H10_policy_lock.spec.ts.
    add({
        id: 'H-10', label: 'the normalization policy is not LOCKED at a hash this build cannot use',
        severity: 'FAIL',
        // `policyRead &&` is the P3 fix, and here it was not a hypothetical: the
        // lock came from a getter that does not exist, so this check was green
        // unconditionally on every deployment in this repo's history.
        ok: policyRead && !(policyLocked === true && chainPolicy !== wantPolicy),
        detail: policyRead
            ? `policyLocked=${policyLocked}   normalizationPolicy()=${hex64(chainPolicy)}`
                + (chainPolicy === 0n ? '   <- the 0 sentinel; locking it is refused (466)' : '')
                + `\n      build ${hex64(wantPolicy)}`
            : `normalizationPolicy() UNREADABLE(${policyErr.slice(0, 60)}) — lock state unknown`,
        remedy: 'this deployment can NEVER publish the ruleset it normalises with: policyLocked '
              + 'is one-way, nothing clears it, and SetNormalizationPolicy is refused while it is '
              + 'set (438). Every attestation this registrar accepts binds the LOCKED hash, and '
              + 'the signer binds the build hash, so every Reveal fails 402 and refunds — '
              + 'permanently. That is the difference between this row and H-9: H-9 says the '
              + 'published digest is wrong, and its remedy (publish the right one) still works. '
              + 'Here it does not. Redeploy the registrar. R14B1-11 exists to make the transposed '
              + 'runbook order fail loudly instead of succeeding silently — if you are reading '
              + 'this, it did not.',
    });

    // ---------------------------------------------------------- I. collection meta
    let royN: number | null = null, royD: number | null = null, royDest: Address | null = null;
    try {
        const r = await tryGet(col, 'royalty_params');
        royN = r.stack.readNumber(); royD = r.stack.readNumber(); royDest = r.stack.readAddress();
    } catch { /**/ }
    add({
        id: 'I-1', label: 'royalty_params() matches the plan', severity: money,
        ok: royN === plan.config.royalty.numerator && royD === plan.config.royalty.denominator
            && royDest !== null
            && royDest.toString({ bounceable: true, urlSafe: true }) === plan.config.royalty.destination,
        detail: `chain ${royN}/${royD} -> ${royDest ? eq(royDest) : 'unreadable'}\n`
              + `      plan  ${plan.config.royalty.numerator}/${plan.config.royalty.denominator} `
              + `-> ${plan.config.royalty.destination}`,
        remedy: 'this is TEP-66: every marketplace reads this getter to decide who gets the cut of '
              + 'each secondary sale, so a wrong destination pays somebody else\'s address for the '
              + 'life of the collection and no per-sale correction is possible. Changing it later '
              + 'is a STAGED change once LockHandover is pulled (R14-7, handover_royalty()), so '
              + 'the cheap moment to be right about it is now — before the first mint.',
    });

    // get_nft_content composes commonContent + the per-item suffix. A missing
    // trailing '/' here is retroactive across the whole collection (R9-4) and the
    // wrapper refuses to build it, so this is really a "did somebody deploy an
    // older storage cell" probe.
    let composedUri = '', composedRead = false;
    try {
        const suffix = beginCell().storeBuffer(Buffer.from(PROBE_LABEL, 'utf8')).endCell();
        const r = await tryGet(col, 'get_nft_content', [
            { type: 'int', value: probeHash }, { type: 'cell', cell: suffix }]);
        const c = r.stack.readCell();
        const s = c.beginParse();
        s.loadUint(8);                                   // the 0x01 offchain tag
        const head = s.loadBuffer(s.remainingBits / 8).toString('utf8');
        const tail = c.refs[0].beginParse().loadBuffer(c.refs[0].bits.length / 8).toString('utf8');
        composedUri = head + tail;
        composedRead = true;
    } catch (e: any) { composedUri = `unreadable: ${e?.message ?? e}`; }
    add({
        id: 'I-2', label: 'get_nft_content() composes <base>/<name> with the slash', severity: 'FAIL',
        ok: composedUri === plan.config.commonUri + PROBE_LABEL,
        detail: composedUri,
        remedy: 'the base URI is missing its trailing "/" (R9-4) or is not the one in the plan. '
              + 'This applies to EVERY name in the collection at read time, retroactively.',
    });

    // =========================================================================
    // R26-REVIEW-2. I-2 IS A SELF-CONSISTENCY CHECK, AND A PLACEHOLDER PLAN
    // AGREES WITH ITSELF.
    // =========================================================================
    //
    // I-2 above compares the chain's composed URI against `plan.config.commonUri`.
    // That comparison is right and stays unchanged — but it cannot see the value
    // being WRONG, only the two sides DISAGREEING. MEASURED on a default
    // @ton/sandbox deploy of this build: the collection composes
    // `https://emojiverse.example/item/🧪🧪`, I-2 reports ok=true at FAIL severity,
    // and the whole run is 39 checks / 0 FAIL even under `strict`. The predicate
    // that would have caught it already existed twice (verify-metadata.ts:59,
    // mine-vanity-address.ts:145) and neither copy is on the deploy path.
    //
    // WHY TWO SIBLING ROWS AND NOT ONE MORE CLAUSE ON I-2's `ok`:
    //
    //  * the SEVERITIES cannot be the same. I-2 is FAIL in both tables (a base
    //    URI without its slash is broken on localnet too). I-3 must be WARN on a
    //    rehearsal, because `http://localhost:3000/item/` is the correct value
    //    there. Folding them makes one boolean carry two severity tables.
    //  * the REMEDIES are different and both are long. "add the trailing slash",
    //    "point COMMON_URI at the real host" and "the name is a fragment, not a
    //    path segment" are three different repairs; a row that prints all three
    //    tells an operator nothing about which one they need.
    //  * I-3 and I-4 are TRUE OF THE PLAN ALONE, so they are meaningful BEFORE
    //    anything is deployed — the same property that makes M-1 worth its
    //    length. I-2 needs a live collection. Folding them would throw that away.
    //
    // I-3 also covers `collectionUri`, which NOTHING in preflight has ever read:
    // it is the collection's own TEP-64 content, i.e. the collection tile itself
    // on GetGems, and it carries the identical placeholder default.
    const uriRows: [string, string][] = [
        ['commonUri', plan.config.commonUri],
        ['collectionUri', plan.config.collectionUri],
    ];
    const marked = uriRows.map(([what, u]) => [what, u, placeholderUriMarker(u)] as const);
    add({
        id: 'I-3', label: 'the metadata URIs are not placeholders', severity: placeholderUri,
        ok: marked.every(([, , m]) => m === null),
        // M-1's shape: a one-line verdict, then one indented row per subject, so
        // the two URIs line up under each other however many of them are red.
        detail: `${marked.filter(([, , m]) => m !== null).length} of ${marked.length} `
              + 'metadata URIs look like placeholders\n'
              + marked.flatMap(([what, u, m]) => [
                    `      ${(m ? 'PLACEHOLDER' : 'clear').padEnd(12)}${what.padEnd(14)} ${u}`,
                    ...(m ? [`      ${' '.repeat(12)}<- matched "${m}"`] : []),
                ]).join('\n'),
        remedy: 'these are the URIs a wallet, a marketplace and an explorer fetch to draw the '
              + 'name. RFC 2606 reserves `.example` SO THAT IT CANNOT RESOLVE, so every item '
              + 'minted against this base is a blank tile in Tonkeeper, GetGems and tonviewer, '
              + 'and the collection tile itself is blank too (collectionUri). It is recoverable '
              + 'and it is recoverable ONLY EARLY: get_nft_content reads commonContent at call '
              + 'time, so a single SetContent repoints every item ever minted, retroactively — '
              + 'instantly while LockHandover is unpulled, staged behind 48 h after. Set '
              + 'COLLECTION_URI and COMMON_URI to the real host and re-run. Then run '
              + '`npx tsx scripts/verify-metadata.ts 🚀🌙`, which is the only thing that proves '
              + 'the host actually ANSWERS — this row only proves it is not obviously fake.',
    });

    // I-4 is FAIL in BOTH tables, unlike I-3: there is no network on which a `#`
    // in the concatenation base is the right value. See `fragmentOrQueryByte` in
    // deployPlan.ts for the measurement — three distinct names, one byte-identical
    // GET. `buildDeployPlan` now throws on it, so reaching this row red means the
    // collection was deployed from a plan built before that guard, or SetContent
    // was sent afterwards; the chain arm below is what catches the second case.
    const planBreaker = fragmentOrQueryByte(plan.config.commonUri);
    const chainBreaker = composedRead ? fragmentOrQueryByte(composedUri) : null;
    add({
        id: 'I-4', label: 'the item base URI carries no "#" or "?"', severity: 'FAIL',
        ok: planBreaker === null && chainBreaker === null,
        detail: `plan  ${planBreaker
                    ? `'${planBreaker.char}' (0x${planBreaker.byte.toString(16)}) at byte ${planBreaker.at} of `
                    : 'clean  '}${plan.config.commonUri}\n`
              + `      chain ${!composedRead ? 'UNREADABLE (see I-2) — the plan side above still stands'
                    : chainBreaker
                    ? `'${chainBreaker.char}' (0x${chainBreaker.byte.toString(16)}) at byte ${chainBreaker.at} of ${composedUri}`
                    : `clean  ${composedUri}`}`,
        remedy: 'everything after the first "#" or "?" is a fragment or a query, never a path '
              + 'segment, so the composed URI is ONE URL for every name in the collection: '
              + 'a fragment is not even transmitted to the origin, and a query is ignored by '
              + 'the cache key of every CDN whose default it is. Measured on this build, '
              + '"https://api.example.xyz/item#/" satisfies all five of '
              + 'assertDeployableCollection\'s commonContent rules (0 refs, 240 bits, '
              + 'byte-aligned, non-empty, trailing "/") and then answers 🚀🌙, 🧪🧪 and ❤️❤️ '
              + 'with the byte-identical request GET https://api.example.xyz/item. If the CHAIN '
              + 'side is the one that is dirty, SetContent repairs it (retroactively, and '
              + 'instantly only while LockHandover is unpulled). If the PLAN side is dirty, the '
              + 'deploy you are about to make is the broken one — and if you mined a vanity '
              + 'salt against it, that salt has to be re-mined, because the collection address '
              + 'is a function of this string.',
    });

    // =========================================================================
    // J. THE PARENT. ONE RECORD, AND THE WHOLE ZONE IS BEHIND IT.
    // =========================================================================
    //
    // Every check above verifies a contract we deployed. The resolution chain the
    // product actually depends on has one hop we do NOT own:
    //
    //   .ton root -> .ton collection -> emojiverse.ton ITEM -> OUR COLLECTION
    //
    // That third arrow is a single `change_dns_record` (op 0x4eb1f0f9, category
    // sha256("dns_next_resolver")) on somebody's `.ton` NFT item, and
    // docs/ROOT_STRATEGY.md is explicit about the failure: R12 moved records into
    // each name's own item and made the COLLECTION the router, so a parent still
    // pointed at the legacy resolver "returns resolved_bits = 0 and the entire zone
    // goes dark" — measured against real mainnet bytecode in
    // tests/MainnetDnsChain.spec.ts. Every name resolves or none does, and nothing
    // in our own contracts can detect it, because the record is not in our state.
    //
    // The parent item address is NOT derivable from the deploy plan (it is an NFT in
    // the `.ton` collection, bought separately), so it comes from the environment.
    // WHEN IT IS ABSENT THIS CHECK IS SKIP, NOT PASS: "we did not look" and "we
    // looked and the zone is wired" must not print the same way, which is the same
    // principle as the P3 fixes above.
    //
    // The probe is the shape production actually produces. ROOT_STRATEGY's measured
    // table: a `.ton` DOMAIN ITEM asked `\0sub\0` consumes exactly the leading `\0`
    // (8 bits) and hands `sub\0` onward with a dns_next_resolver record. So we ask
    // the item the query a real client's walk gives it, and require it to name the
    // collection — not the registrar, not the legacy resolver, not the admin.
    const parentItem = opts.parentDomainItem ?? null;
    if (!parentItem) {
        add({
            id: 'J-1', label: 'parent .ton domain item delegates the zone to the collection',
            severity: 'SKIP', ok: false,
            detail: 'PARENT_DOMAIN_ITEM is not set — THIS WAS NOT CHECKED. The zone\'s reachability '
                  + 'from the .ton root is unverified by this run.',
            remedy: 'set PARENT_DOMAIN_ITEM=<the emojiverse.ton NFT ITEM address> and re-run. Find '
                  + 'it by resolving the domain in an explorer (it is the NFT item in the .ton '
                  + 'collection, not the wallet that owns it). Until this check runs, "deployment '
                  + 'is coherent" means "the contracts we deployed are coherent" and says nothing '
                  + 'about whether any client can reach them.',
        });
    } else {
        const q = QueryShape.zoneTable(PROBE_LABEL);      // "\0<label>\0" — what the item is handed
        const hop = await askDns(providerFor(parentItem), q, CATEGORY_WALLET);
        const pointsAtUs = hop.address !== null && hop.address.equals(plan.collection);
        const ok = hop.bits === 8 && hop.tag === DNS_NEXT_RESOLVER_TAG && pointsAtUs;
        let parentState = 'unknown';
        try { parentState = (await providerFor(parentItem).getState()).state.type; } catch { /**/ }
        // Only on failure, and only because it is the one extra fact that separates
        // "no record at all" from "a record naming the wrong contract".
        let direct = '';
        if (!ok) {
            const d = await askDns(providerFor(parentItem), Buffer.from([0]), CATEGORY.dnsNextResolver);
            direct = `\n      self-probe "\\0" @ sha256("dns_next_resolver"): bits=${d.bits} `
                   + `tag=0x${d.tag.toString(16)} -> ${d.address ? eq(d.address) : d.err ?? 'no address'}`;
        }
        add({
            id: 'J-1', label: 'parent .ton domain item delegates the zone to the collection',
            severity: 'FAIL', ok,
            detail: `${eq(parentItem)}  state=${parentState}\n`
                  + `      asked "\\0${PROBE_LABEL}\\0": bits=${hop.bits} (want 8)  `
                  + `tag=0x${hop.tag.toString(16)} (want 0xba93)  -> `
                  + `${hop.address ? eq(hop.address) : hop.err ?? 'no address'}\n`
                  + `      want -> ${eq(plan.collection)}   (the COLLECTION, not the registrar)`
                  + direct,
            remedy: 'this is the one wiring whose failure takes the ENTIRE zone dark — every name at '
                  + 'once, with no on-chain symptom on our side. Send change_dns_record (op '
                  + '0x4eb1f0f9) from the domain\'s OWNER to the item, category '
                  + 'sha256("dns_next_resolver"), record = dns_next_resolver(collection). Two things '
                  + 'to check before assuming the record is missing: (1) the target must be the '
                  + 'COLLECTION — R12 made it the router and a parent pointed at emoji_resolver_v2 '
                  + 'returns resolved_bits=0 for every name (docs/ROOT_STRATEGY.md, verified in '
                  + 'tests/MainnetDnsChain.spec.ts); (2) PARENT_DOMAIN_ITEM must be the NFT ITEM, '
                  + 'not the owner wallet and not the .ton collection — an owner wallet has no '
                  + 'dnsresolve at all and shows up here as a thrown get-method.',
        });
    }

    // =========================================================================
    // K. THE INTEGRATION KIT SHIPS A PLACEHOLDER, AND IT IS OFFLINE-CHECKABLE.
    // =========================================================================
    //
    // `integration/` is the material handed to wallets and indexers, and TWO files
    // carry an independent copy of the collection address:
    //
    //   integration/tonapi/zoneDescriptor.ts  EMOJI_COLLECTION_ADDRESS
    //   integration/emojiZone.ts              PLACEHOLDER  (its own const)
    //
    // Both ship as a deliberately INVALID address so a consumer fails loudly rather
    // than resolving against nothing — good design, and exactly why nothing goes red
    // when they are forgotten: the files compile, the tests pass, and the failure
    // surfaces in a partner's build days after launch. Two copies also means
    // substituting one and not the other is a silent half-fix.
    //
    // This costs no network access, so it runs on every invocation. INFO on a
    // rehearsal (the kit is legitimately unsubstituted while nothing is deployed);
    // FAIL under the mainnet table.
    const repoRoot = (opts.repoRoot ?? fileURLToPath(new URL('../', import.meta.url))).replace(/\/$/, '');
    const kit: [string, string, RegExp][] = [
        ['K-1', 'integration/tonapi/zoneDescriptor.ts', /export const EMOJI_COLLECTION_ADDRESS[^'"]*['"]([^'"]*)['"]/],
        ['K-2', 'integration/emojiZone.ts', /export const PLACEHOLDER[^'"]*['"]([^'"]*)['"]/],
        // R28-K3. `integration/zone.json` is the machine-readable descriptor an
        // indexer can `curl` with no TypeScript toolchain — and it is therefore a
        // THIRD independent copy of the collection address, sitting behind no
        // compiler. K-1 and K-2 exist because the address was already in two
        // hand-edited places and a half-substituted kit ships a zone that
        // resolves for nobody. Adding a copy that only a hand-run script checked
        // would have re-opened that hole one file over.
        ['K-3', 'integration/zone.json', /"collection"\s*:\s*"([^"]*)"/],
    ];
    for (const [id, rel, re] of kit) {
        let literal: string | null = null, why = '';
        try {
            const m = re.exec(readFileSync(`${repoRoot}/${rel}`, 'utf8'));
            if (m) literal = m[1]; else why = 'the exported constant was not found — the file changed shape';
        } catch (e: any) { why = `unreadable: ${e?.message ?? e}`; }
        let parsed: Address | null = null;
        if (literal !== null) {
            try { parsed = Address.parse(literal); }
            catch { why = 'still the placeholder (it is not a parseable address, by design)'; }
        }
        const matches = parsed !== null && parsed.equals(plan.collection);
        add({
            id, label: `${rel} carries the real collection address`,
            severity: strict ? 'FAIL' : 'INFO', ok: matches,
            detail: `${literal === null ? '(not found)' : literal}`
                  + (matches ? '   == the deployed collection' : `   ${why || 'is not the deployed collection'}`)
                  + `\n      plan  ${eq(plan.collection)}`,
            remedy: 'substitute the deployed collection address in this file before the kit goes to '
                  + 'anyone. Both copies must move together: zoneDescriptor.ts is what tonapi and '
                  + 'the MyTonWallet entry are generated from, emojiZone.ts is the descriptor an '
                  + 'integrator reads directly, and a half-substituted kit is a partner shipping '
                  + 'a zone that resolves for nobody.',
        });
    }

    // K-4. THE RAW FORM, WHICH K-3 DOES NOT SEE.
    //
    // K-3 greps `"collection"` out of zone.json. The same file also carries
    // `"collectionRaw"`, and nothing looked at it — so on 2026-08-19 the kit went
    // through a green STRICT launch gate, and the cutover, with
    // `"collectionRaw": "0:PLACEHOLDER_COLLECTION_RAW"` still in it. Found by
    // hand while preparing the integrator PRs, which is exactly the moment this
    // check exists to pre-empt.
    //
    // It is the form that matters most to the audience zone.json is FOR. The
    // TypeScript artifacts carry the friendly EQ… form because TS integrators
    // parse it; opentonapi's `DomainSuffixes` map is keyed by `ton.AccountID`, so
    // the Go reviewer pastes the raw one. A kit whose friendly address is right
    // and whose raw address is a placeholder fails in precisely the PR we are
    // asking a stranger to merge.
    //
    // Compared as ADDRESSES, not as strings: the raw form is case-insensitive hex
    // with a workchain prefix, and `0:A056…` and `0:a056…` are the same account.
    try {
        const raw = /"collectionRaw"\s*:\s*"([^"]*)"/
            .exec(readFileSync(`${repoRoot}/integration/zone.json`, 'utf8'))?.[1] ?? null;
        let parsed: Address | null = null;
        try { parsed = raw === null ? null : Address.parseRaw(raw); } catch { /* placeholder */ }
        const matches = parsed !== null && parsed.equals(plan.collection);
        add({
            id: 'K-4', label: 'integration/zone.json carries the real collection address in RAW form',
            severity: strict ? 'FAIL' : 'INFO', ok: matches,
            detail: `${raw ?? '(not found)'}`
                  + (matches ? '   == the deployed collection'
                             : parsed === null ? '   still the placeholder (not a parseable raw address)'
                             : '   is not the deployed collection')
                  + `\n      plan  ${plan.collection.toRawString()}`,
            remedy: 'substitute the raw form too. K-3 only reads the friendly `collection` key, so '
                  + 'the raw one can stay a placeholder through a fully green launch gate — it did. '
                  + 'Go integrators key on the raw form (opentonapi DomainSuffixes is a '
                  + 'map[ton.AccountID]string), so this is the copy the reviewer of our own PR pastes.',
        });
    } catch (e: any) {
        add({
            id: 'K-4', label: 'integration/zone.json carries the real collection address in RAW form',
            severity: strict ? 'FAIL' : 'INFO', ok: false,
            detail: `unreadable: ${e?.message ?? e}`,
            remedy: 'integration/zone.json must be present and readable — it is the machine-readable '
                  + 'descriptor handed to non-TypeScript integrators.',
        });
    }

    // =========================================================================
    // L. THE LOCKDOWN GATE — OFF BY DEFAULT, BECAUSE LOCKING IS A LATE STEP.
    // =========================================================================
    //
    // C-5 and H-4 assert the BOOTSTRAP direction: handover unlocked, prices and
    // imports unlocked, "correct for mainnet and wrong for a rehearsal you want to
    // be able to re-wire". The launch has the opposite requirement, and until now
    // nothing checked it — so the last runbook step had no gate at all.
    //
    // These two therefore contradict C-5 by design, and only one of the two
    // directions is ever armed: they are INFO (a printed measurement) unless the
    // operator passes BOTH the mainnet table and `expectLockdown` — i.e. says, in
    // this invocation, "the locks are supposed to be pulled now". Locking is
    // ONE-WAY on both contracts, so an unconditional FAIL here would push operators
    // to pull the locks early to make preflight quiet, which is worse than no check.
    //
    // NOTE ON WHAT "handover locked" MEANS. The registrar has no handover lock: its
    // 51 getters expose pricesLocked/importsLocked (H-4) and the staged admin
    // transfer (pendingAdmin/adminTimelock, H-5), and no lock over them. The
    // authority-handover lock exists on the COLLECTION (`handover()`'s 7th field),
    // which is what L-2 reads. Both are stated here rather than left as an
    // asymmetry a future reader has to rediscover.
    add({
        id: 'L-1', label: 'normalization policy is published AND locked (launch lockdown)',
        severity: lockdown,
        ok: policyRead && chainPolicy !== 0n && chainPolicy === wantPolicy && policyLocked === true,
        detail: policyRead
            ? `normalizationPolicy()=${hex64(chainPolicy)}  locked=${policyLocked}`
              + `\n      build ${hex64(wantPolicy)}`
            : `normalizationPolicy() UNREADABLE(${policyErr.slice(0, 60)})`,
        remedy: 'the lockdown step is: SetNormalizationPolicy(build hash) -> re-run preflight (H-9 '
              + 'green) -> LockNormalizationPolicy. In that order, because the lock is one-way: '
              + 'locking a hash this build does not implement is the unrecoverable state H-10 '
              + 'guards, and locking the 0 sentinel is refused outright (466). Until the lock is '
              + 'pulled the admin key can silently re-point the ruleset '
              + 'every attestation commits to, which is the authority V7-29 exists to remove.',
    });
    add({
        id: 'L-2', label: 'collection authority handover is LOCKED (launch lockdown)',
        severity: lockdown,
        ok: handoverRead && handoverLocked === true,
        detail: handoverRead
            ? `handoverLocked=${handoverLocked}   (C-5 asserts the opposite, for a rehearsal)`
              + `\n      registrar side: pricesLocked=${pricesLocked} importsLocked=${importsLocked} (H-4)`
            : `handover() UNREADABLE(${handoverErr.slice(0, 60)})`,
        remedy: 'send lockHandoverBody() to the collection. Until it lands, admin and minter can be '
              + 'reassigned in ONE message with no waiting period and nothing published in advance; '
              + 'after it lands every authority change is staged behind 48 h and visible in '
              + 'handover(). One-way: do it when the wiring is final, and only then.',
    });

    // =========================================================================
    // M. CONFIG PARAM 44 — CAN THESE ADDRESSES EVEN BE INITIALIZED?
    // =========================================================================
    //
    // See the R26-2 block in the header for the failure and its cost. Three
    // things make this check worth its length rather than a one-liner:
    //
    //  1. IT MUST RUN BEFORE THE DEPLOY, and it can: the addresses below are
    //     pure functions of code + genesis storage, so this row is meaningful on
    //     a plan that has never been sent anywhere. Every other chain check here
    //     is a post-mortem by comparison.
    //  2. A SKIP IS NOT A PASS. The param does not come through
    //     `ContractProvider` — it is masterchain config, not a get-method — so
    //     the caller has to fetch it, and a caller that did not is SKIP.
    //     `scripts/preflight-check.ts` under MAINNET=1 already exits non-zero on
    //     any SKIP, which is what makes this reach the launch gate.
    //  3. AN UNREADABLE PARAM 44 IS A FAIL, NOT A SKIP. "I have the bytes and
    //     cannot parse them" is the one state where scanning an empty key set
    //     and reporting "no collision" would be an actual lie. `decodeSuspended-
    //     Addresses` throws; this turns the throw into a red row that names the
    //     bytes so somebody can decode them by hand.
    //
    // The probe item is E-1's `wantItem` — the same 🧪🧪 address the router
    // checks route to — reused rather than re-derived, because a second
    // derivation is a second thing that can drift (R21-I5). Checking ONE item
    // address is not checking all of them, and the detail says so: 180 entries
    // against a 2^256 space means a collision is a targeted act, and a targeted
    // act aims at the two addresses that are published in advance.
    const suspended = opts.suspended ?? null;
    const targets: [string, Address][] = [
        ['registrar', plan.registrar],
        ['collection', plan.collection],
        [`probe item (${PROBE_LABEL})`, wantItem],
        ...(plan.resolver ? [['legacy resolver', plan.resolver] as [string, Address]] : []),
    ];
    if (!suspended || suspended.state === 'unavailable') {
        add({
            id: 'M-1', label: 'no plan address is on the config-44 suspended list',
            severity: 'SKIP', ok: false,
            detail: `config param ${SUSPENDED_PARAM_ID} was NOT read — THIS WAS NOT CHECKED.\n`
                  + `      ${suspended?.source ?? 'the caller passed no suspended-list source'}\n`
                  + '      unchecked: ' + targets.map(([w]) => w).join(', '),
            remedy: 'fetch config param 44 from the chain you are deploying to and re-run — '
                  + '`scripts/preflight-check.ts` does this automatically from the endpoint in the '
                  + 'deploy summary (GET <endpoint>/getConfigParam?config_id=44), and a node that '
                  + 'does not serve that method needs the value supplied another way. Until it '
                  + 'runs, nothing has verified that these addresses can be initialized at all — '
                  + 'and for an item address the failure is a name that is sold and unmintable, '
                  + 'with no set_code and therefore no remedy.',
        });
    } else if (suspended.state === 'absent') {
        add({
            id: 'M-1', label: 'no plan address is on the config-44 suspended list',
            severity: 'FAIL', ok: true,
            detail: `config param ${SUSPENDED_PARAM_ID} is ABSENT from this network's config — no `
                  + 'address is suspended anywhere on this chain.\n'
                  + `      ${suspended.source}\n`
                  + '      checked anyway: ' + targets.map(([w]) => w).join(', '),
        });
    } else {
        let list: SuspendedList | null = null, decodeErr = '';
        try { list = decodeSuspendedAddresses(suspended.cell!); }
        catch (e: any) { decodeErr = e?.message ?? String(e); }

        const hits = list
            ? targets.map(([what, a]) => [what, a, suspendedHit(list!, a)] as const)
                     .filter(([, , why]) => why !== null)
            : [];
        const now = Math.floor(Date.now() / 1000);
        const window = list
            ? `${list.keys.length} entries, suspended_until=${list.until} `
              + `(${new Date(list.until * 1000).toISOString()}${list.until <= now ? ' — ALREADY LAPSED' : ''})`
            : `UNPARSEABLE: ${decodeErr}`;

        add({
            id: 'M-1', label: 'no plan address is on the config-44 suspended list',
            severity: 'FAIL', ok: list !== null && hits.length === 0,
            detail: `param ${SUSPENDED_PARAM_ID}: ${window}\n`
                  + `      ${suspended.source}\n`
                  + targets.map(([what, a]) => {
                        const why = list ? suspendedHit(list, a) : null;
                        return `      ${(why ? 'SUSPENDED' : list ? 'clear' : '?').padEnd(10)}`
                             + `${what.padEnd(22)} ${eq(a)}${why ? `\n      ${' '.repeat(10)}<- ${why}` : ''}`;
                    }).join('\n')
                  + (list ? '' : `\n      raw BOC (decode it by hand): ${suspended.cell!.toBoc().toString('base64')}`),
            remedy: !list
                ? 'param 44 came back and this decoder could not read it, so the suspended set is '
                + 'UNKNOWN and this row is a refusal, not a verdict. The TL-B this decoder '
                + 'implements is suspended_address_list#00 addresses:(HashmapE 288 Unit) '
                + 'suspended_until:uint32 — if the chain has moved past it, fix '
                + 'decodeSuspendedAddresses before deploying, because the alternative is deploying '
                + 'against a list nobody read.'
                : 'DO NOT DEPLOY. A suspended address cannot be initialized: the deploy message is '
                + 'accepted, the value leaves the wallet, and the destination account stays uninit '
                + 'forever. For the registrar or the collection that is a dead launch you pay for. '
                + 'For an ITEM it is worse and it is permanent — the registrar takes the money, '
                + 'records the owner and sends a mint hop to an address that will never exist, and '
                + 'there is no set_code and no way to move the item, because its address is a pure '
                + 'function of (itemCode, nameHash, collection). Change the collection address by '
                + 're-mining the vanity salt (scripts/mine-vanity-address.ts) — that moves every '
                + 'item address with it — and re-run this check before sending anything.',
        });
    }

    return {
        checks,
        failed: checks.filter(c => !c.ok && c.severity === 'FAIL'),
        warned: checks.filter(c => !c.ok && c.severity === 'WARN'),
        skipped: checks.filter(c => c.severity === 'SKIP'),
        strict,
    };
}

/** Human-readable report. Returns the text; the CLI prints it and exits on `failed`. */
export function formatPreflight(r: PreflightResult): string {
    const out: string[] = [];
    for (const c of r.checks) {
        // SKIP is marked before `ok` is consulted: a skipped check has no verdict,
        // and the whole point of the severity is that it cannot be read as one.
        const mark = c.severity === 'SKIP' ? ' SKIP '
            : c.ok ? '  ok  '
            : c.severity === 'FAIL' ? ' FAIL ' : c.severity === 'WARN' ? ' warn ' : ' note ';
        out.push(`[${mark}] ${c.id}  ${c.label}`);
        if (c.detail) out.push(`         ${c.detail.replace(/\n/g, '\n         ')}`);
        if (!c.ok && c.remedy) out.push(`         -> ${c.remedy.replace(/\n/g, '\n            ')}`);
    }
    const skipped = r.checks.filter(c => c.severity === 'SKIP');
    out.push('');
    // The mode is on the summary line as well as in the CLI header, because this
    // string is what gets pasted into a runbook or an issue — and a severity table
    // quoted without the table it came from is unreadable evidence.
    out.push(`  ${r.checks.filter(c => c.ok).length}/${r.checks.length} checks passed`
           + `   ${r.failed.length} FAIL   ${r.warned.length} warn`
           + (skipped.length ? `   ${skipped.length} SKIPPED (not verified: `
                             + `${skipped.map(c => c.id).join(', ')})` : '')
           + `   mode=${r.strict ? 'STRICT/mainnet' : 'permissive/rehearsal'}`);
    return out.join('\n');
}
