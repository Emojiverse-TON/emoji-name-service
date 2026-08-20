/**
 * r16-records-checks.ts — THE RECORD SURFACE AND TEP-81 RESOLUTION,
 * MEASURED ON A REAL NODE.
 *
 *   MNEMONIC="…24 words…" npx tsx scripts/r16-records-checks.ts
 *
 * Runs against a REAL MyLocalTon node, not @ton/sandbox. Everything here is
 * asynchronous: every read is polled, never taken immediately after a send.
 * Sibling of scripts/r16-localnet-checks.ts (record LIFECYCLE across renewal and
 * transfer) and scripts/r16-renewal-checks.ts (term, money, refusals); this one
 * is about the record DICT itself and the resolver that reads it.
 *
 * ============================================================================
 * WHAT "THE RESOLVER" IS, SINCE R12 — READ THIS FIRST
 * ============================================================================
 *
 * There is no resolver contract under test here, because there is no resolver
 * contract deployed. R12 moved every TEP-81 record out of the shared
 * `emoji_resolver_v2` and onto each name's OWN NFT item, and made the collection
 * a ROUTER over those items:
 *
 *     collection.dnsresolve("\0🚀🌙\0")  -> (consumed, dns_next_resolver -> ITEM)
 *     item.dnsresolve("\0", category)   -> (8, the record, from ITS OWN storage)
 *
 * So "the resolver" in this file means the ITEM + ROUTER PAIR:
 *   · contracts/emoji_nft_item.tolk       SetRecord (:747) and dnsresolve (:935)
 *   · contracts/emoji_nft_collection.tolk dnsresolve (:1111), the router
 *
 * `emoji_resolver_v2` is NOT deployed in an R12 configuration, nothing in the
 * resolution path visits it, and `registrar.resolverCount()` must read 0 —
 * scripts/preflightCore.ts:236 makes D-1 a FAIL-severity check for exactly that
 * reason. A wired legacy resolver is a SPLIT BRAIN: the holder can write a
 * different address there, and which one a user sees depends on which client
 * they happen to use. This script re-asserts D-1 as its own precondition (PRE-3,
 * FAIL) and refuses to interpret anything below it if it is not 0.
 *
 * `wrappers/EmojiResolverV2.ts` is still imported — but only for the pieces that
 * are protocol-level and contract-independent: `catId()`, `CATEGORY_*`,
 * `walletRecordCell`, `textRecordCell`. Its `setRecordBody` is deprecated and
 * aimed at the dead contract; the live builder is `itemSetRecordBody` from
 * `wrappers/EmojiNft.ts` (opcode 0x7e5a9c02, body EXACTLY 353 bits).
 *
 * ============================================================================
 * THE CHECKS
 * ============================================================================
 *   PRE-*    preconditions: node, registrar, D-1 resolverCount == 0 (FAIL),
 *            registrar->collection wiring, signer, and the wrapper's
 *            sha256("dns_next_resolver") against the item's hard-coded literal.
 *   FIX-*    fixtures: three names registered to wallet 1, one deliberately
 *            never registered.
 *   CRUD-*   set / overwrite / delete / re-add a wallet record. recordCount and
 *            the dict key set must agree at EVERY step, and a delete of a
 *            category that was never there must not underflow the counter.
 *   CATS-*   several distinct categories at once (wallet, site, storage), each
 *            resolving independently, none clobbering another; and category 0
 *            returning the WHOLE dict per TEP-81.
 *   CAP-*    the 8-category cap (MAX_CATEGORIES_PER_NAME, item :75): fill it, a
 *            9th is refused 407, an OVERWRITE at the cap is still accepted
 *            (V7-22's carve-out), delete one and the 9th lands.
 *   AUTH-*   SetRecord from a non-owner -> 401, and the money; SetRecord aimed
 *            at a name nobody owns at all (an unminted item).
 *   NR-*     R14-6: the `dns_next_resolver` CATEGORY is refused 422; a
 *            next-resolver-SHAPED cell filed under `wallet` is accepted and the
 *            walker treats it as a TERMINAL answer, never a hop. That is the
 *            anti-delegation-hijack property, and it is a property of the ITEM
 *            (`dnsresolve` returns totalBits for every answer, item :786-793),
 *            not of the record contents.
 *   BODY-*   the R12-3-GAP guard: a SetRecord body that is not exactly 353 bits
 *            is refused 418; category 0 as a WRITE target is refused 417.
 *   SIZE-*   record value at the bound (1023-bit root; a 4-cell / 4092-bit tree)
 *            accepted, over the bound (5 cells) refused 416.
 *   DNS-*    TEP-81: all three parent shapes (A zone-table, B root-walk,
 *            C .ton-parent) landing on the SAME address; the bare "\0" and the
 *            zone query "\0emoji\0"; an unregistered name failing at the ITEM
 *            and not at the router; a name with no records resolving to nothing
 *            without being an error; a ragged query throwing 70.
 *   CAT0-*   the category-0 collision probe. Two categories sharing a 254-bit
 *            prefix make the record dict's ROOT CELL open with the 16 bits
 *            0x9fd3 — the `dns_smc_address` tag. Reproduce it, then confirm the
 *            thing that actually saves an integrator is `parseRecord`'s 267-bit
 *            floor in wrappers/tonDnsClient.ts:102, measured through the shipped
 *            `resolve()` rather than re-implemented here.
 *   TF-*     the TEP-81 TOTAL-FUNCTION property, asserted LAST and over EVERY
 *            query this run issued — walks, malformed shapes, ragged slices and
 *            the category-0 probes alike: resolved_bits <= input bits, and
 *            resolved_bits % 8 == 0.
 *
 * Exit code is non-zero if any check FAILs. A WARN never fails the run.
 *
 * RUNTIME. Long, because it is a real node: three registrations each wait out
 * commitMinDelay (60s), and every one of ~50 record writes is sent and then
 * POLLED rather than assumed. Budget 45-75 minutes. Nothing is parallelised on
 * purpose — two sends from one wallet race its seqno.
 *
 * ============================================================================
 * SAFETY AND RE-RUNS
 * ============================================================================
 * Idempotent. Every section normalises its fixture's record state before it
 * measures, and the run ends by restoring each fixture to a known state, so a
 * second run starts from the same place a first one did — including after a
 * crash halfway through. Nothing here transfers a name, so it never collides
 * with r16-localnet-checks.ts's transfer, and it uses its OWN wallet-id range
 * (698983221+) and its OWN fixture names.
 *
 * Refusal probes are sent NON-BOUNCEABLE by default. That is what a real wallet
 * does (R8-12 verified OpenMask sending non-bounceable to a UQ address), and it
 * is the only way to tell a guard that REFUNDS from a guard that THROWS. The
 * item is NOT a paid path — it has no `refundAndStop` — so every guard here
 * throws, and a non-bounceable probe therefore leaves its value with the item.
 * That is measured and reported rather than assumed: AUTH-2 records what a real
 * wallet loses, AUTH-3 sends the same probe bounceable and requires the money
 * back. BOUNCEABLE_REFUSALS=1 flips the default.
 *
 * ============================================================================
 * ENV
 * ============================================================================
 *   MNEMONIC             24 words. REQUIRED. Wallet 1 holds every fixture.
 *   TON_ENDPOINT         default: the endpoint recorded in deploy-localnet.json
 *   TON_API_KEY          optional
 *   OUT                  deploy summary to read. Default deploy-localnet.json
 *   SIGNER_SEED          64 hex chars. Default: the seed in the deploy summary.
 *   WALLET_VERSION       v4 (default) or v5 — wallet 1 only.
 *   STRANGER_WALLET_ID   subwallet id for the stranger. Default 698983221. A
 *                        basechain V4 from the SAME mnemonic, so it needs no new
 *                        secret and lands at a deterministic address. This
 *                        script reserves 698983221..698983229; r16-localnet uses
 *                        698983192, r16-renewal 698983193, r16-auction
 *                        698983201..204.
 *   NAME_REC             the CRUD / cap / bounds / resolution fixture
 *   NAME_BARE            the fixture that must end with ZERO records
 *   NAME_CAT0            the category-0 collision fixture
 *   NAME_GHOST           a name that must NOT be registered (the router/item
 *                        boundary probe). Default is a SINGLE, which is
 *                        auction-only and so cannot be registered by accident.
 *   FUND_AMOUNT          minimum faucet top-up. Default 30.
 *   BOUNCEABLE_REFUSALS=1  send refusal probes with the bounce flag set.
 *   NO_CAT0=1            skip the category-0 collision section.
 *
 * TWO OF THESE MUST NEVER RUN AT ONCE against one mnemonic — both wallets are
 * derived from it and a concurrent run collides on seqno. Every send below polls
 * the seqno of the wallet that actually sent it.
 */
import { readFileSync, existsSync } from 'node:fs';
import {
    Address, Cell, Builder, Dictionary, beginCell, internal, toNano, fromNano, SendMode,
    type MessageRelaxed, type TupleItem, type TupleReader, type Transaction,
} from '@ton/core';
import { TonClient, WalletContractV3R2, WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed } from '@ton/crypto';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, ATT_PURPOSE, TIER_NAMES,
    // R25-4 moved the AdoptItem floor 0.1 -> 0.52. Imported rather than typed as a
    // literal so the remedy text below cannot drift from the wrapper again.
    ADOPT_ITEM_MIN_VALUE,
} from '../wrappers/EmojiRegistrarV4';
import {
    catId, walletRecordCell, parseWalletRecord, textRecordCell,
    CATEGORY_WALLET, CATEGORY,
} from '../wrappers/EmojiResolverV2';
import { itemAddress, itemSetRecordBody, Op as NftOp } from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';
import {
    resolve as dnsClientResolve, formatTrace,
    DNS_NEXT_RESOLVER_TAG, DNS_SMC_ADDRESS_TAG, type GetMethod,
} from '../wrappers/tonDnsClient';

// ================================ constants MIRRORED from the contracts
// Every number below is read back out of the .tolk source at the line noted.
// Nothing here is guessed; if a constant moves, this block is the diff.
//
// contracts/emoji_nft_item.tolk
const MAX_RECORD_BITS = 1023;              // :71
const MAX_RECORD_REFS = 4;                 // :72
const MAX_RECORD_CELLS = 4;                // :73
const MAX_RECORD_TOTAL_BITS = 4092;        // :74   (= 4 x 1023)
const MAX_CATEGORIES_PER_NAME = 8;         // :75
const SET_RECORD_BODY_BITS = 353;          // :763  32 + 64 + 256 + 1
const ERR_NOT_OWNER = 401;                 // :107
const ERR_NOT_INIT = 405;                  // :106
const ERR_NAME_EXPIRED_REC = 406;          // :129
const ERR_TOO_MANY_RECORDS = 407;          // :130
const ERR_RECORD_TOO_BIG = 416;            // :131
const ERR_BAD_CATEGORY = 417;              // :132
const ERR_BAD_RECORD_BODY = 418;           // :133
const ERR_BAD_SUBDOMAIN = 70;              // :134  (and collection :40)
const ERR_NEXT_RESOLVER_CAT = 422;         // :136
/** :138-139. The item hard-codes this rather than hashing at runtime. */
const ITEM_CATEGORY_DNS_NEXT_RESOLVER =
    0x19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ffn;
//
// contracts/emoji_nft_collection.tolk
const DNS_NEXT_RESOLVER = 0xba93;          // :41   (== tonDnsClient's tag)
const ZONE_SELF_BITS = 56;                 // :47   "\0emoji\0"
const ZONE_LABEL_BITS = 48;                // :48   what the router consumes
//
// wrappers/tonDnsClient.ts:102 — the floor that makes the CAT0 probe safe.
const PARSE_RECORD_ADDR_BITS = 267;        // addr_std$10 + anycast + wc:int8 + 256
//
// The item's SetRecord opcode. R12-3 gave it its own, DISTINCT from the legacy
// resolver's 0xd4255c7a, because the two bodies are prefix-compatible.
const OP_SET_RECORD = NftOp.setRecord;     // 0x7e5a9c02

// ---------------------------------------------------------------- plumbing
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const uq = (a: Address) => a.toString({ bounceable: false, urlSafe: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const die = (m: string): never => { console.error('\n  ✗ ' + m + '\n'); process.exit(1); };
const short = (a: Address | null) => (a ? eq(a).slice(0, 10) + '…' : '(none)');
const ton = (v: bigint) => `${fromNano(v)} TON`;
const hex = (n: bigint) => '0x' + n.toString(16).padStart(64, '0');
const hex12 = (n: bigint) => '0x' + n.toString(16).padStart(64, '0').slice(0, 12) + '…';
const ts = (t: number) => (t === 0 ? '0 (never expires)' : `${t}  ${new Date(t * 1000).toISOString()}`);

/** Pull a TVM exit code out of whatever the HTTP client wrapped it in. */
function exitOf(e: any): number | null {
    const m = /exit_code[":\s]*(-?\d+)/.exec(e?.message ?? String(e));
    return m ? Number(m[1]) : null;
}
function why(e: any): string {
    const c = exitOf(e);
    return c === null ? (e?.message ?? String(e)) : `exit ${c}`;
}
/** The inverse of `why()`: pull the code back out of the string it produced.
 *  `why()` renders "exit 407", NOT "exit_code 407", so `exitOf` cannot re-read
 *  its own output — which is the whole reason this exists as a second function. */
function codeOf(errText: string): number | null {
    const m = /^exit (-?\d+)$/.exec(errText.trim());
    return m ? Number(m[1]) : null;
}

/** Unique per send, so a probe's transaction can be found by (op, queryId). */
let QID = BigInt(Math.floor(Date.now() / 1000)) * 1000n;
const qid = (): bigint => { QID += 1n; return QID; };

// ---------------------------------------------------------------- the ledger
type Status = 'PASS' | 'FAIL' | 'WARN' | 'SKIP';
interface Result { id: string; label: string; status: Status; detail: string }
const RESULTS: Result[] = [];

function say(id: string, label: string, status: Status, detail = '') {
    RESULTS.push({ id, label, status, detail });
    const mark = status === 'PASS' ? '✓' : status === 'FAIL' ? '✗' : status === 'WARN' ? '⚠' : '·';
    console.log(`  ${mark} ${status.padEnd(4)} ${id.padEnd(9)} ${label}`);
    if (detail) for (const line of detail.split('\n')) console.log(`         ${line}`);
}
const assert = (id: string, label: string, ok: boolean, detail = '') =>
    say(id, label, ok ? 'PASS' : 'FAIL', ok ? '' : detail);

// ---------------------------------------------------------------- inputs
const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) die(`${DEP} not found — run scripts/deploy-localnet.ts first`);
let D: any;
try { D = JSON.parse(readFileSync(DEP, 'utf8')); }
catch (e: any) { die(`${DEP} is not valid JSON — ${e?.message ?? e}`); }
if (!D.registrar || !D.collection) die(`${DEP} has no registrar/collection — re-run scripts/deploy-localnet.ts`);

const RAW = process.env.TON_ENDPOINT ?? D.endpoint ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');

const FUND_AMOUNT = process.env.FUND_AMOUNT ?? '30';
try { toNano(FUND_AMOUNT); } catch { die(`FUND_AMOUNT is not a TON amount: "${FUND_AMOUNT}"`); }

function walletIdEnv(name: string, dflt: number): number {
    const v = Number(process.env[name] ?? dflt);
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff)
        die(`${name} must be a uint32; got "${process.env[name]}"`);
    return v;
}
// A FRESH range. 698983192 is r16-localnet's wallet 2, 698983193 r16-renewal's
// stranger, 698983201..204 r16-auction's bidders. 698983221..229 is reserved
// here so no two suites can ever derive the same address and race a seqno.
const STRANGER_WALLET_ID = walletIdEnv('STRANGER_WALLET_ID', 698983221);

const REFUSAL_BOUNCE = process.env.BOUNCEABLE_REFUSALS === '1';
const NO_CAT0 = process.env.NO_CAT0 === '1';

const words = (process.env.MNEMONIC ?? '').trim().split(/\s+/).filter(Boolean);
if (words.length !== 24) die(`MNEMONIC (24 words) is required; got ${words.length}`);

if (!existsSync('build/emoji_nft_item.boc.b64'))
    die('build/emoji_nft_item.boc.b64 missing — run: npm run build\n' +
        '    Every item ADDRESS is derived from its code, so this file is not optional.');

const SIGNER_SEED_HEX = process.env.SIGNER_SEED ?? D.signerSeed;
if (!SIGNER_SEED_HEX)
    die(`no SIGNER_SEED and ${DEP} records none. Every issuance path verifies an\n` +
        `    attestation, so the fixtures cannot be registered without it.`);

// ---------------------------------------------------------------- the names
interface NameCtx {
    key: string;          // human label used in output
    name: string;         // canonical form
    units: number;        // emoji count -> pricing tier
    hash: bigint;
    item: Address;
    content: Cell;        // the URI suffix cell the attestation commits to
    bytes: number;
}

function ctxOf(key: string, input: string): NameCtx {
    const n = normalizeEmojiName(input);
    if (!n.ok)
        die(`${key}: "${input}" is not a registrable name — reason: ${n.reason}` +
            (n.suggestion ? `\n    try instead: ${n.suggestion}` : '') +
            `\n    Override it: ${key}="<other emoji name>"`);
    return {
        key, name: n.canonical, units: n.emojiCount, hash: regNameHash(n.canonical),
        item: null as any, content: uriSuffixCell(n.canonical),
        bytes: Buffer.from(n.canonical, 'utf8').length,
    };
}

const REC   = ctxOf('NAME_REC',   process.env.NAME_REC   ?? '🎨🎧🎲🧵🪄🧭');
const BARE  = ctxOf('NAME_BARE',  process.env.NAME_BARE  ?? '🪴🧺🧸🪵🧊🪤');
const CAT0  = ctxOf('NAME_CAT0',  process.env.NAME_CAT0  ?? '🛼🧯🪛🪚🧲🪞');
const GHOST = ctxOf('NAME_GHOST', process.env.NAME_GHOST ?? '🫧');

const FIXTURES = [REC, BARE, CAT0];
for (const c of FIXTURES) {
    if (c.units < 2)
        die(`${c.key} is a SINGLE (${c.units} emoji). Singles are auction/AdminMint only —\n` +
            `    Reveal refuses them with ERR_SINGLE_LOCKED (427). Pick a 2..7 emoji name.`);
}
const ALL = [...FIXTURES, GHOST];
const dupe = ALL.find((a, i) => ALL.findIndex(b => b.hash === a.hash) !== i);
if (dupe) die(`the same name "${dupe.name}" is used for two fixtures. Each must be distinct.`);

// ---------------------------------------------------------------- categories
// Read from the wrappers, not retyped. `CATEGORY` in wrappers/EmojiResolverV2.ts
// is the project's published convention list; `catId()` is sha256(utf8) per
// TEP-81. The three ad-hoc ones exist only to fill the 8-slot cap with
// categories no real integration will ever want.
const CAT = {
    wallet:   CATEGORY_WALLET,             // sha256("wallet")
    site:     CATEGORY.site,               // sha256("site")
    storage:  CATEGORY.storage,            // sha256("storage")
    telegram: CATEGORY.telegram,
    profile:  CATEGORY.profile,
    avatar:   CATEGORY.avatar,
    next:     CATEGORY.dnsNextResolver,    // sha256("dns_next_resolver")
    pad1:     catId('emoji-ns:r16-records:1'),
    pad2:     catId('emoji-ns:r16-records:2'),
    ninth:    catId('emoji-ns:r16-records:3'),
} as const;
const CAT_NAME = new Map<bigint, string>([
    [CAT.wallet, 'wallet'], [CAT.site, 'site'], [CAT.storage, 'storage'],
    [CAT.telegram, 'telegram'], [CAT.profile, 'profile'], [CAT.avatar, 'avatar'],
    [CAT.next, 'dns_next_resolver'], [CAT.pad1, 'r16-pad-1'], [CAT.pad2, 'r16-pad-2'],
    [CAT.ninth, 'r16-ninth'],
]);
const catLabel = (k: bigint) => CAT_NAME.get(k) ?? hex12(k);

/** THE 8 that fill the cap. `dns_next_resolver` is deliberately not among them —
 *  it is refused by the item (422), which is what NR-1 measures. */
const EIGHT: bigint[] = [
    CAT.wallet, CAT.site, CAT.storage, CAT.telegram,
    CAT.profile, CAT.avatar, CAT.pad1, CAT.pad2,
];
if (EIGHT.length !== MAX_CATEGORIES_PER_NAME)
    die(`the cap fixture holds ${EIGHT.length} categories but MAX_CATEGORIES_PER_NAME is ` +
        `${MAX_CATEGORIES_PER_NAME}`);
if (new Set(EIGHT.map(String)).size !== EIGHT.length)
    die('the cap fixture contains a duplicate category');

// ---------------------------------------------------------------- connect
const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });

/** The subset of a wallet both V4 and V5R1 expose, so the two can share `send`. */
interface WalletLike {
    getSeqno(): Promise<number>;
    getBalance(): Promise<bigint>;
    sendTransfer(args: {
        seqno: number; secretKey: Buffer; messages: MessageRelaxed[]; sendMode?: SendMode;
    }): Promise<void>;
}
interface Actor { label: string; address: Address; secretKey: Buffer; opened: WalletLike }

const kp = await mnemonicToPrivateKey(words);
let signer: { publicKey: Buffer; secretKey: Buffer };
try { signer = keyPairFromSeed(Buffer.from(SIGNER_SEED_HEX, 'hex')); }
catch (e: any) { die(`SIGNER_SEED is not a usable 32-byte hex seed — ${e?.message ?? e}`); }

const w1contract = (process.env.WALLET_VERSION ?? 'v4') === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });
// The STRANGER. Same key, different subwallet id: deterministic, needs no second
// mnemonic, basechain V4 by construction. It never owns anything here.
const w2contract = WalletContractV4.create({
    workchain: 0, publicKey: kp.publicKey, walletId: STRANGER_WALLET_ID,
});
const W1: Actor = {
    label: 'wallet 1 (holder)', address: w1contract.address, secretKey: kp.secretKey,
    opened: client.open(w1contract) as unknown as WalletLike,
};
const W2: Actor = {
    label: 'stranger', address: w2contract.address, secretKey: kp.secretKey,
    opened: client.open(w2contract) as unknown as WalletLike,
};
if (W1.address.equals(W2.address))
    die(`the holder and the stranger derived to the SAME address (${eq(W1.address)}).\n` +
        `    STRANGER_WALLET_ID=${STRANGER_WALLET_ID} collides with wallet 1's. Pick another.`);

let REGISTRAR: Address, COLLECTION: Address;
try {
    REGISTRAR = Address.parse(D.registrar);
    COLLECTION = Address.parse(D.collection);
} catch (e: any) { die(`${DEP} holds an unparseable address — ${e?.message ?? e}`); }

const ITEM_CODE = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8'));
for (const c of ALL) c.item = itemAddress(ITEM_CODE, c.hash, COLLECTION);

console.log(`\n  ══ R16 RECORD SURFACE / TEP-81 CHECKS ══`);
console.log(`  endpoint    ${BASE}`);
console.log(`  registrar   ${eq(REGISTRAR)}`);
console.log(`  collection  ${eq(COLLECTION)}   << the ROUTER, and the one address integrators need`);
console.log(`  wallet 1    ${eq(W1.address)}   (${process.env.WALLET_VERSION ?? 'v4'}) — holds every fixture`);
console.log(`  stranger    ${eq(W2.address)}   (v4, walletId ${STRANGER_WALLET_ID})`);
console.log(`  fixtures`);
for (const c of FIXTURES) {
    console.log(`    ${c.key.padEnd(11)} ${c.name}   ${c.units} emoji — ` +
                `${TIER_NAMES[c.units] ?? '?'}, ${c.bytes} bytes`);
    console.log(`    ${''.padEnd(11)} item ${eq(c.item)}`);
}
console.log(`    NAME_GHOST  ${GHOST.name}   MUST NOT be registered — the router/item boundary probe`);
console.log(`    ${''.padEnd(11)} item ${eq(GHOST.item)}   (expected: never minted)`);
console.log(`  refusals    sent ${REFUSAL_BOUNCE ? 'BOUNCEABLE (BOUNCEABLE_REFUSALS=1)'
                               : 'NON-BOUNCEABLE — what a real wallet does (R8-12)'}`);

// ---------------------------------------------------------------- sending
async function send(actor: Actor, to: Address, value: bigint, body: Cell, note: string,
                    bounce = true) {
    let seqno: number;
    try { seqno = await actor.opened.getSeqno(); }
    catch (e: any) { return die(`cannot read ${actor.label}'s seqno — ${e?.message ?? e}\n` +
                                `    Is ${BASE} reachable? curl ${BASE}/getMasterchainInfo`); }
    console.log(`     -> ${actor.label} seqno ${seqno}: ${note} (${ton(value)}${bounce ? '' : ', NON-bounceable'})`);
    // R25-L7. AN EXTERNAL THAT NEVER LANDS USED TO END THE RUN.
    //
    // @ton/ton signs an external with validUntil = now + 60s, and the wait below
    // is also 60s. So a node busy enough to drop or expire ONE external produced a
    // permanent stall: the seqno never moved, the check was lost, and every check
    // after it in the suite was lost with it. On the MyLocalTon rehearsal that took
    // FLOOR-1/2/3 out of r16-nft-checks and everything past AUTH-3 out of
    // r16-records-checks. Neither was a logic failure; both were a dropped packet.
    //
    // Resending is safe BY CONSTRUCTION: the retry reuses the SAME seqno, so if the
    // first external did land after all, the wallet rejects the duplicate as a
    // replay and nothing is sent twice. Set SEND_ATTEMPTS=1 to get the old
    // behaviour back when you WANT a stall to be fatal.
    const SEND_ATTEMPTS = Math.max(1, Number(process.env.SEND_ATTEMPTS ?? 3));
    for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt++) {
        try {
            await actor.opened.sendTransfer({
                seqno, secretKey: actor.secretKey,
                messages: [internal({ to, value, body, bounce })],
                sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
            });
        } catch (e: any) {
            return die(`${actor.label} could not send "${note}" — ${e?.message ?? e}\n` +
                       `    A 'not enough balance' here means the wallet is short; fund it and re-run:\n` +
                       `        npx tsx scripts/fund-localnet.ts ${uq(actor.address)} ${FUND_AMOUNT}`);
        }
        // Real node: the seqno bump only proves the EXTERNAL landed. The internal
        // message it carried is still in flight, so callers must poll afterwards.
        for (let i = 0; i < 40; i++) {
            await sleep(1500);
            let now: number;
            try { now = await actor.opened.getSeqno(); } catch { continue; }
            if (now > seqno) { await sleep(3000); return; }
        }
        if (attempt < SEND_ATTEMPTS)
            console.log(`     ⚠ ${actor.label}'s seqno did not move in 60s — the external most likely ` +
                        `expired (validUntil is 60s). Resending at the SAME seqno ${seqno} ` +
                        `(attempt ${attempt + 1}/${SEND_ATTEMPTS}).`);
    }
    die(`${actor.label}'s seqno never advanced after "${note}" — ${SEND_ATTEMPTS} attempt(s).\n` +
        `    Either the node stopped producing blocks, the wallet is unfunded, or a\n` +
        `    second copy of this script is racing the same mnemonic. Check:\n` +
        `      curl ${BASE}/getMasterchainInfo\n` +
        `      balance of ${eq(actor.address)}`);
}

/** Sleep FIRST, then read — never take a get-method straight off a send. */
async function until<T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean,
                        tries = 30, gapMs = 3000): Promise<{ hit: boolean; last: T }> {
    process.stdout.write(`     waiting for ${what} `);
    let last!: T;
    for (let i = 0; i < tries; i++) {
        await sleep(gapMs);
        process.stdout.write('.');
        try { last = await read(); } catch { continue; }
        if (ok(last)) { process.stdout.write(' ok\n'); return { hit: true, last }; }
    }
    process.stdout.write(` TIMEOUT after ${Math.round(tries * gapMs / 1000)}s\n`);
    return { hit: false, last };
}

// ---------------------------------------------------------------- reading
async function gm(at: Address, method: string, args: TupleItem[] = [])
        : Promise<{ ok: boolean; stack: TupleReader | null; err: string }> {
    try {
        const r = await client.runMethod(at, method, args);
        return { ok: true, stack: r.stack, err: '' };
    } catch (e: any) {
        return { ok: false, stack: null, err: why(e) };
    }
}
const intArg = (v: bigint): TupleItem => ({ type: 'int', value: v });
const sliceArg = (c: Cell): TupleItem => ({ type: 'slice', cell: c });
const cellArg = (c: Cell): TupleItem => ({ type: 'cell', cell: c });

/** One int off a getter, or null. Never throws. */
async function num(at: Address, method: string, args: TupleItem[] = []): Promise<number | null> {
    const r = await gm(at, method, args);
    if (!r.ok) return null;
    try { return r.stack!.readNumber(); } catch { return null; }
}
async function big(at: Address, method: string, args: TupleItem[] = []): Promise<bigint | null> {
    const r = await gm(at, method, args);
    if (!r.ok) return null;
    try { return r.stack!.readBigNumber(); } catch { return null; }
}

interface RegView { ok: boolean; exists: boolean; owner: Address | null; expiresAt: number; err: string }
async function readReg(c: NameCtx): Promise<RegView> {
    const out: RegView = { ok: false, exists: false, owner: null, expiresAt: 0, err: '' };
    const o = await gm(REGISTRAR, 'ownerOf', [intArg(c.hash)]);
    if (!o.ok) {
        // R23-6 MADE THIS ARM UNREACHABLE FOR A MISS, AND IT IS KEPT ANYWAY.
        //
        // `ownerOf` USED to be a mustGet: an unknown name threw ERR_NAME_NOT_FOUND
        // (407), so "the chain answered with an exit code" was how a miss arrived.
        // Since R23-6 (`emoji_registrar_v4.tolk:6573` — `get fun ownerOf(nameHash:
        // uint256): address?`) a miss returns `addr_none` on a SUCCESSFUL call, and
        // the miss is handled below instead. This arm now only catches a genuine
        // read failure, and `why()`/`codeOf()` still keep a real exit code apart
        // from a transport error so a node outage is never reported as "free".
        const code = codeOf(o.err);
        if (code !== null) { out.ok = true; out.exists = false; return out; }
        out.err = `ownerOf: ${o.err}`;
        return out;
    }
    // R23-6: `readAddressOpt()`, NOT `readAddress()`.
    //
    // This line was `readAddress()`, which is `readCell().beginParse().loadAddress()`
    // — it throws `Not a cell: null` on the addr_none the getter now answers with,
    // and it did: the live R25 run died here with
    //   "cannot read the registry for NAME_REC — ownerOf stack — Not a cell: null"
    // BEFORE any check ran, on the perfectly ordinary state of an unregistered
    // fixture. The contract is right and the reader was a round behind: R23-6's own
    // note is that "a getter which throws on a legitimate state is a getter that
    // removes the whole contract from an indexer's view", and a client that throws
    // on a legitimate addr_none is the same defect on the other side of the wire.
    //
    // null here means NOT REGISTERED. Nothing can be owned by addr_none — every
    // issuance path writes a real address (R23-6) — so the two are not ambiguous.
    try { out.owner = o.stack!.readAddressOpt(); }
    catch (e: any) { out.err = `ownerOf stack — ${e?.message ?? e}`; return out; }
    if (out.owner === null) { out.ok = true; out.exists = false; return out; }
    out.exists = true;
    const x = await num(REGISTRAR, 'expiryOf', [intArg(c.hash)]);
    if (x !== null) out.expiresAt = x;
    out.ok = true;
    return out;
}

interface ItemView {
    ok: boolean; deployed: boolean; owner: Address | null; expiresAt: number;
    withinGrace: boolean; index: bigint; recordCount: number; hasRecords: boolean; err: string;
}
async function readItem(c: NameCtx): Promise<ItemView> {
    const out: ItemView = {
        ok: false, deployed: false, owner: null, expiresAt: 0, withinGrace: false,
        index: 0n, recordCount: 0, hasRecords: false, err: '',
    };
    // get_name_data(): (index:uint256, owner:address?, expiresAt, emojiCount, isReserved)
    const d = await gm(c.item, 'get_name_data');
    if (!d.ok) { out.err = `get_name_data: ${d.err}`; return out; }
    try {
        out.index = d.stack!.readBigNumber();     // uint256 — NOT readNumber
        out.owner = d.stack!.readAddressOpt();
        out.expiresAt = d.stack!.readNumber();
    } catch (e: any) { out.err = `get_name_data stack shape changed — ${e?.message ?? e}`; return out; }
    out.deployed = out.owner !== null;
    // get_name_record(): (expiresAt:uint32, isReserved:bool, isWithinGrace:bool)
    const n = await gm(c.item, 'get_name_record');
    if (!n.ok) { out.err = `get_name_record: ${n.err}`; return out; }
    try { n.stack!.readNumber(); n.stack!.readBoolean(); out.withinGrace = n.stack!.readBoolean(); }
    catch (e: any) { out.err = `get_name_record stack shape changed — ${e?.message ?? e}`; return out; }
    // get_records(): (recordCount, records:cell?)
    const r = await gm(c.item, 'get_records');
    if (!r.ok) { out.err = `get_records: ${r.err}`; return out; }
    try { out.recordCount = r.stack!.readNumber(); out.hasRecords = r.stack!.readCellOpt() !== null; }
    catch (e: any) { out.err = `get_records stack shape changed — ${e?.message ?? e}`; return out; }
    out.ok = true;
    return out;
}

/**
 * The record dict, decoded. `get_records()` hands back the raw dict cell, so the
 * KEY SET can be compared against `recordCount` — which is the whole point: the
 * counter is a separate uint8 the contract maintains by hand (item :834-845),
 * and a counter that drifts from the dict is how a name silently loses a slot
 * forever or gains an extra one.
 */
interface RecView {
    ok: boolean; count: number; keys: bigint[]; root: Cell | null;
    rootBits: number; rootRefs: number; values: Map<string, Cell>; err: string;
}
async function readRecords(c: NameCtx): Promise<RecView> {
    const out: RecView = {
        ok: false, count: 0, keys: [], root: null, rootBits: 0, rootRefs: 0,
        values: new Map(), err: '',
    };
    const r = await gm(c.item, 'get_records');
    if (!r.ok) { out.err = `get_records: ${r.err}`; return out; }
    try { out.count = r.stack!.readNumber(); out.root = r.stack!.readCellOpt(); }
    catch (e: any) { out.err = `get_records stack — ${e?.message ?? e}`; return out; }
    if (out.root === null) { out.ok = true; return out; }
    out.rootBits = out.root.bits.length;
    out.rootRefs = out.root.refs.length;
    try {
        const d = Dictionary.loadDirect(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell(), out.root);
        for (const k of d.keys()) { out.keys.push(k); out.values.set(k.toString(), d.get(k)!); }
        out.keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch (e: any) {
        out.err = `the records dict did not decode as uint256 -> ^Cell — ${e?.message ?? e}`;
        return out;
    }
    out.ok = true;
    return out;
}

const keySet = (v: RecView) => new Set(v.keys.map(String));
const sameKeys = (a: RecView, b: RecView) =>
    a.keys.length === b.keys.length && a.keys.every((k, i) => k === b.keys[i]);
const showKeys = (v: RecView) =>
    v.keys.length === 0 ? '(empty)' : v.keys.map(catLabel).join(', ');

/** recordCount and the dict must describe the same thing, always. */
function noDrift(id: string, label: string, v: RecView, expect?: number) {
    const agree = v.ok && v.count === v.keys.length;
    const expected = expect === undefined || v.count === expect;
    assert(id, label, agree && expected,
        `recordCount ${v.count}, dict holds ${v.keys.length} key(s)` +
        (expect === undefined ? '' : `, expected ${expect}`) + `\n` +
        `keys: ${showKeys(v)}\n` +
        (v.err ? `read error: ${v.err}\n` : '') +
        `The counter is maintained BY HAND (item :834-845): +1 only when the category\n` +
        `is new, -1 only when a delete removes one that existed. A drift means a name\n` +
        `either loses a slot of its ${MAX_CATEGORIES_PER_NAME} forever, or can exceed the cap.`);
}

// --------------------------------------------- what a transaction actually did
interface TxOutcome { found: boolean; exit: number | null; skipped: string | null; aborted: boolean | null; err: string }
const NO_TX: TxOutcome = { found: false, exit: null, skipped: null, aborted: null, err: '' };

function headOf(body: Cell): { op: number; q: bigint } | null {
    try {
        const s = body.beginParse();
        if (s.remainingBits < 96) return null;
        return { op: s.loadUint(32), q: s.loadUintBig(64) };
    } catch { return null; }
}

/**
 * Find the transaction ON THE ITEM whose inbound message carries (op, queryId),
 * and report its compute phase.
 *
 * This is the only way to read the exit code of a NON-BOUNCEABLE refusal: there
 * is no message back to the sender at all, so the sender's account tells you
 * nothing. It also distinguishes a THROW (compute vm, exit != 0) from an
 * uninitialised destination (compute SKIPPED, reason no-state) — which is
 * exactly the difference AUTH-4 is about.
 */
async function txFor(at: Address, op: number, wantQ: bigint,
                     tries = 20, gapMs = 3000): Promise<TxOutcome> {
    let lastErr = '';
    for (let i = 0; i < tries; i++) {
        await sleep(gapMs);
        let txs: Transaction[];
        try { txs = await client.getTransactions(at, { limit: 20 }); }
        catch (e: any) { lastErr = e?.message ?? String(e); continue; }
        for (const t of txs) {
            const im: any = t.inMessage;
            if (!im || im.info?.type !== 'internal') continue;
            const h = headOf(im.body);
            if (!h || h.op !== op || h.q !== wantQ) continue;
            const d: any = t.description;
            const cp = d?.computePhase;
            const o: TxOutcome = { found: true, exit: null, skipped: null, aborted: d?.aborted ?? null, err: '' };
            if (cp?.type === 'vm') o.exit = cp.exitCode ?? null;
            else if (cp?.type === 'skipped') o.skipped = String(cp.reason ?? 'unknown');
            return o;
        }
    }
    return { ...NO_TX, err: lastErr || `no tx on ${eq(at)} with op 0x${op.toString(16)} queryId ${wantQ}` };
}

/** Poll until the balance stops moving — a bounce lands AFTER the seqno bump. */
async function settledBalance(a: Address, gapMs = 4000, tries = 12): Promise<bigint> {
    let last: bigint;
    try { last = await client.getBalance(a); } catch { last = 0n; }
    let stable = 0;
    for (let i = 0; i < tries; i++) {
        await sleep(gapMs);
        let now: bigint;
        try { now = await client.getBalance(a); } catch { continue; }
        if (now === last) { if (++stable >= 2) return now; }
        else { stable = 0; last = now; }
    }
    return last;
}

// ------------------------------------------------- the instrumented resolver
/**
 * Every dnsresolve this run issues goes through here, and every one is recorded.
 * TF-1 and TF-2 at the end assert the TEP-81 TOTAL-FUNCTION property over the
 * whole ledger rather than over a hand-picked subset: a resolver may never claim
 * more bits than it was given, and a claim that is not a whole number of bytes
 * cannot address a next hop.
 */
interface Probe { at: Address; label: string; n: number; bits: number; exit: number | null; err: string }
const PROBES: Probe[] = [];

interface Answer { bits: number; cell: Cell | null; exit: number | null; err: string; n: number }

async function resolveCell(at: Address, sub: Cell, category: bigint, label: string): Promise<Answer> {
    const n = sub.bits.length;
    let a: Answer;
    try {
        const r = await client.runMethod(at, 'dnsresolve', [sliceArg(sub), intArg(category)]);
        const bits = r.stack.readNumber();
        const cell = r.stack.readCellOpt();
        a = { bits, cell, exit: 0, err: '', n };
    } catch (e: any) {
        a = { bits: -1, cell: null, exit: exitOf(e), err: why(e), n };
    }
    PROBES.push({ at, label, n, bits: a.bits, exit: a.exit, err: a.err });
    return a;
}
const subOf = (b: Buffer) => beginCell().storeBuffer(b).endCell();
const askBytes = (at: Address, b: Buffer, category: bigint, label: string) =>
    resolveCell(at, subOf(b), category, label);

/** Decode a record cell into (tag, address) the way every TEP-81 client does. */
function readRecord(c: Cell | null): { tag: number; addr: Address | null; bits: number; refs: number } {
    if (!c) return { tag: 0, addr: null, bits: 0, refs: 0 };
    const out = { tag: 0, addr: null as Address | null, bits: c.bits.length, refs: c.refs.length };
    try {
        const p = c.beginParse();
        if (p.remainingBits >= 16) out.tag = p.loadUint(16);
        if (p.remainingBits >= PARSE_RECORD_ADDR_BITS) out.addr = p.loadAddress();
    } catch { /* a poisoned record is not an exception here */ }
    return out;
}
const tagName = (t: number) =>
    t === DNS_NEXT_RESOLVER ? 'next_resolver'
    : t === DNS_SMC_ADDRESS_TAG ? 'smc_address'
    : t ? '0x' + t.toString(16) : '(none)';

// ---------------------------------------------------------------- the walk
const Z = Buffer.from([0]);
const showQ = (b: Buffer) => JSON.stringify(b.toString('latin1')).replace(/\\u0000/g, '\\0');

type WalkStatus = 'RESOLVED' | 'EMPTY' | 'NOTFOUND' | 'THREW' | 'PARTIAL' | 'OVERCLAIM' | 'HOPLIMIT';
interface WalkHop { at: Address; n: number; bits: number; tag: number; addr: Address | null; err: string }
interface WalkOutcome { status: WalkStatus; addr: Address | null; detail: string; hops: WalkHop[] }

/**
 * The TEP-81 walker, verbatim from the standard and identical in shape to
 * r16-localnet-checks.ts's — generalised over the START address, the QUERY and
 * the CATEGORY so the three parent models and the category-0 probe all share one
 * implementation, and returning the HOP LIST so a check can assert WHERE a walk
 * ended rather than only that it did.
 *
 *   m == 0  -> lookup failed        m == n  -> terminal; the record is the answer
 *   m  > n  -> a refusal (R14-6)    m <  n  -> read dns_next_resolver, re-ask
 */
async function walk(title: string, start: Address, query: Buffer,
                    category: bigint = CAT.wallet, maxHops = 6): Promise<WalkOutcome> {
    console.log(`\n  ${title}`);
    console.log(`     query  ${showQ(query)}   from ${eq(start)}` +
                (category === CAT.wallet ? '' : `   category ${catLabel(category)}`));
    const hops: WalkHop[] = [];
    let at = start, rest = query;
    for (let hop = 1; hop <= maxHops; hop++) {
        const r = await askBytes(at, rest, category, `${title} hop${hop}`);
        const rec = readRecord(r.cell);
        hops.push({ at, n: r.n, bits: r.bits, tag: rec.tag, addr: rec.addr, err: r.err });
        console.log(`     hop ${hop}  @${eq(at).slice(0, 8)}…  n=${r.n}  bits=${r.bits}  ` +
                    `${tagName(rec.tag)}  ${rec.addr ? eq(rec.addr) : r.err}`);
        if (r.bits < 0) return { status: 'THREW', addr: null, hops, detail: `hop ${hop} @${eq(at)}: ${r.err}` };
        if (r.bits === 0) return { status: 'NOTFOUND', addr: null, hops, detail: `hop ${hop} @${eq(at)} returned 0 resolved bits` };
        if (r.bits > r.n)
            return { status: 'OVERCLAIM', addr: null, hops,
                     detail: `hop ${hop} claimed ${r.bits} bits of a ${r.n}-bit query` };
        if (r.bits === r.n) {
            if (rec.tag === DNS_SMC_ADDRESS_TAG && rec.addr)
                return { status: 'RESOLVED', addr: rec.addr, hops, detail: '' };
            return { status: 'EMPTY', addr: null, hops,
                     detail: `hop ${hop} @${eq(at)} is terminal but carries no smc_address ` +
                             `(tag ${tagName(rec.tag)}) — the name exists and points nowhere` };
        }
        if (rec.tag !== DNS_NEXT_RESOLVER || !rec.addr)
            return { status: 'PARTIAL', addr: null, hops,
                     detail: `hop ${hop} consumed ${r.bits}/${r.n} bits with no next_resolver` };
        if (r.bits % 8 !== 0)
            return { status: 'PARTIAL', addr: null, hops,
                     detail: `hop ${hop} @${eq(at)} consumed ${r.bits} bits, which is not a whole ` +
                             `number of bytes — TEP-81 subdomains are byte-aligned and the next ` +
                             `hop cannot be addressed` };
        rest = rest.subarray(r.bits / 8);
        at = rec.addr;
    }
    return { status: 'HOPLIMIT', addr: null, hops, detail: `more than ${maxHops} hops` };
}

/** THE THREE PARENT SHAPES. See scripts/localnet-name.ts for what sends each. */
const queryA = (c: NameCtx) => Buffer.concat([Z, Buffer.from(c.name, 'utf8'), Z]);
const queryB = (c: NameCtx) => Buffer.concat([Z, Buffer.from('emoji', 'utf8'), Z, Buffer.from(c.name, 'utf8'), Z]);
const queryC = (c: NameCtx) => Buffer.concat([Buffer.from(c.name, 'utf8'), Z]);

// ------------------------------------------- the client we hand integrators
/** A `GetMethod` for wrappers/tonDnsClient.ts, so the SHIPPED walker — the file
 *  that is the integration ask — is the thing measured, not a copy of it. */
const dnsCall: GetMethod = async (address, method, args) => {
    const at = Address.parse(address);
    const a = await resolveCell(at, subOf(args.subdomain), args.category, `tonDnsClient ${method}`);
    if (a.bits < 0) throw new Error(a.err);
    return { bits: a.bits, data: a.cell };
};

// ---------------------------------------------------------------- the faucet
// mylocalton-docker's predefined MASTERCHAIN faucet — V3R2, walletId 42. These
// keys are published in that project's README, so they are public by
// construction. LOCALNET ONLY; never point this at testnet or mainnet.
const FAUCET = {
    workchain: -1,
    expected: '-1:22f53b7d9aba2cef44755f7078b01614cd4dde2388a1729c2c386cf8f9898afe',
    mnemonic: 'viable model canvas decade neck soap turtle asthma bench crouch bicycle grief '
            + 'history envelope valid intact invest like offer urban adjust popular draft coral',
    walletId: 42,
};

async function fundFromFaucet(label: string, to: Address, amount: bigint): Promise<boolean> {
    const fkp = await mnemonicToPrivateKey(FAUCET.mnemonic.split(/\s+/));
    const faucet = WalletContractV3R2.create({
        workchain: FAUCET.workchain, publicKey: fkp.publicKey, walletId: FAUCET.walletId,
    });
    if (faucet.address.toRawString() !== FAUCET.expected) {
        console.log(`     ⚠ faucet derived as ${faucet.address.toRawString()}`);
        console.log(`       expected ${FAUCET.expected} — the stack's predefined wallets changed.`);
        console.log(`       Re-read mylocalton-docker's README, or fund ${uq(to)} by hand.`);
        return false;
    }
    const opened = client.open(faucet);
    let bal: bigint;
    try { bal = await opened.getBalance(); }
    catch (e: any) { console.log(`     ⚠ cannot read the faucet — ${e?.message ?? e}`); return false; }
    if (bal < amount) {
        console.log(`     ⚠ faucet holds ${ton(bal)}, cannot send ${ton(amount)}.`);
        console.log(`       This is not a MyLocalTon stack, or the genesis wallets moved.`);
        return false;
    }
    let before: bigint;
    try { before = await client.getBalance(to); } catch { before = 0n; }
    console.log(`     faucet ${ton(bal)} -> ${uq(to)} (${ton(before)}), sending ${ton(amount)}`);
    try {
        const seqno = await opened.getSeqno();
        await opened.sendTransfer({
            seqno, secretKey: fkp.secretKey,
            sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
            // NON-bounceable: the target may never have been deployed, and a send to
            // the EQ form of a non-existent account bounces straight back. That is the
            // single most common way a localnet rehearsal appears to "lose" its funding.
            messages: [internal({ to, value: amount, bounce: false, body: 'r16 records funding' })],
        });
        for (let i = 0; i < 40; i++) { await sleep(1500); if (await opened.getSeqno() > seqno) break; }
    } catch (e: any) {
        console.log(`     ⚠ the faucet transfer failed — ${e?.message ?? e}`);
        return false;
    }
    const got = await until(`${label} to be funded`, () => client.getBalance(to),
                            b => b > before, 40, 1500);
    if (!got.hit) {
        console.log(`     ⚠ the funding transfer did not land within 60s. Are blocks advancing?`);
        return false;
    }
    console.log(`     ${label} balance ${ton(got.last)}`);
    return true;
}

/** Top the wallet up to at least `floor`. Returns whether it is now above it. */
async function ensureFunded(actor: Actor, floor: bigint): Promise<boolean> {
    let bal = 0n;
    try { bal = await client.getBalance(actor.address); }
    catch (e: any) { console.log(`     ⚠ cannot read ${actor.label}'s balance — ${e?.message ?? e}`); }
    console.log(`     ${actor.label} balance ${ton(bal)}`);
    if (bal >= floor) return true;
    // Ask for whatever actually clears the floor, not a fixed handout.
    const want = floor - bal + toNano('2');
    const amount = want > toNano(FUND_AMOUNT) ? want : toNano(FUND_AMOUNT);
    console.log(`     below the ${ton(floor)} floor — topping up from the localnet faucet`);
    if (!await fundFromFaucet(actor.label, actor.address, amount)) return false;
    try { bal = await client.getBalance(actor.address); } catch { return false; }
    if (bal < floor) {
        console.log(`     ⚠ ${actor.label} is still at ${ton(bal)}, under the ${ton(floor)} floor.`);
        return false;
    }
    return true;
}

// ================================================================== 0. SETUP
console.log('\n  ── 0. PRECONDITIONS ──');

// Separate "the node is down" from "the chain says no", so nothing below is
// blamed on a socket.
try {
    const mc = await client.getMasterchainInfo();
    console.log(`  ✓ node reachable, masterchain seqno ${mc.latestSeqno}`);
} catch (e: any) {
    die(`cannot reach ${BASE} — ${e?.message ?? e}\n` +
        `    Is the node up and are blocks advancing?\n` +
        `        curl ${BASE}/getMasterchainInfo\n` +
        `        docker ps`);
}

const chainVersion = await num(REGISTRAR, 'version');
if (chainVersion === null)
    die(`the registrar at ${eq(REGISTRAR)} does not answer version().\n` +
        `    Either ${DEP} names the wrong address or nothing is deployed there.`);
say('PRE-1', `registrar answers, version ${chainVersion}`, 'PASS');

const colVersion = await num(COLLECTION, 'get_collection_data');
say('PRE-2', 'collection answers get_collection_data (the router is alive)',
    colVersion === null ? 'FAIL' : 'PASS',
    colVersion === null
        ? `the collection at ${eq(COLLECTION)} did not answer. Every resolution below\n` +
          `starts there, so nothing in this run is interpretable. Check ${DEP}.` : '');

// --- D-1, restated. This is the R12 architecture assertion. -----------------
const RESOLVER_COUNT = await num(REGISTRAR, 'resolverCount');
if (RESOLVER_COUNT === null) {
    say('PRE-3', 'registrar.resolverCount() == 0   (preflight D-1, R12)', 'FAIL',
        `resolverCount() did not answer at all. It is a plain getter on a deployed\n` +
        `registrar, so an unreadable one means ${DEP} names the wrong address or the\n` +
        `build predates R12. Either way the split-brain question below is unanswered,\n` +
        `and this suite's whole premise — that the ITEM is the only record store — is\n` +
        `unverified. Run:  npx tsx scripts/preflight-check.ts`);
} else {
    assert('PRE-3', 'registrar.resolverCount() == 0   (preflight D-1, R12)',
        RESOLVER_COUNT === 0,
        `resolverCount() = ${RESOLVER_COUNT}.\n` +
        `\n` +
        `AddResolver WAS SENT AGAINST AN R12 DEPLOYMENT. R12 moved every record into\n` +
        `each name's own NFT item and made the collection a router over them; a wired\n` +
        `legacy resolver re-creates the per-name state that the ~16k-cell account\n` +
        `ceiling made unshippable AND creates a SPLIT BRAIN — the holder can write a\n` +
        `DIFFERENT address into emoji_resolver_v2, and any client still pointed there\n` +
        `reads that one instead of the item this suite measures.\n` +
        `\n` +
        `There is no RemoveResolver that un-writes state already fanned out. The\n` +
        `remedy in scripts/preflightCore.ts:236 is REDEPLOY. Nothing below this line\n` +
        `describes what a user would see until it reads 0.`);
}
if (D.resolver) {
    say('PRE-4', 'the deploy summary records a legacy resolver address', 'WARN',
        `${DEP} names resolver ${D.resolver}.\n` +
        `That is WITH_LEGACY_RESOLVER=1 — the contract is deployed but inert, and\n` +
        `nothing in the resolution path visits it (D-2 in the preflight checks the\n` +
        `collection's own pointer separately). Harmless while resolverCount() is 0,\n` +
        `but it is a live contract holding an admin slot, so it is worth saying out loud.`);
} else {
    say('PRE-4', 'no legacy emoji_resolver_v2 is deployed (the R12 shipping shape)', 'PASS');
}

// --- the wrapper's category hash vs the item's hard-coded literal -----------
// R14-6's guard is a single equality against a constant compiled INTO the item.
// If the wrapper and the contract ever disagreed about what
// sha256("dns_next_resolver") is, NR-1 below would aim at the wrong slot and
// pass while the real delegation category stayed wide open.
assert('PRE-5', 'wrapper catId("dns_next_resolver") == the item\'s CATEGORY_DNS_NEXT_RESOLVER',
    CAT.next === ITEM_CATEGORY_DNS_NEXT_RESOLVER,
    `wrappers/EmojiResolverV2.ts catId("dns_next_resolver")\n  ${hex(CAT.next)}\n` +
    `contracts/emoji_nft_item.tolk:138\n  ${hex(ITEM_CATEGORY_DNS_NEXT_RESOLVER)}\n` +
    `NR-1 aims at the wrapper's value. With the two out of step it would probe a\n` +
    `category the contract does not guard, report PASS, and leave the real\n` +
    `delegation slot writable.`);
assert('PRE-6', 'wrapper CATEGORY_WALLET == sha256("wallet") as tonDnsClient publishes it',
    CAT.wallet === catId('wallet'),
    `CATEGORY_WALLET ${hex(CAT.wallet)} != catId('wallet') ${hex(catId('wallet'))}`);

// --- wiring -----------------------------------------------------------------
const ncr = await gm(REGISTRAR, 'nftCollection');
let WIRED: Address | null = null;
let WIRED_KNOWN = false;
if (ncr.ok) { WIRED_KNOWN = true; try { WIRED = ncr.stack!.readAddressOpt(); } catch { WIRED_KNOWN = false; } }
if (!WIRED_KNOWN) {
    console.log(`  ⚠ could not read nftCollection() (${ncr.err}) — assuming it IS wired.`);
} else if (WIRED === null) {
    die(`the registrar has NO nftCollection set, so a Reveal mints nothing and no\n` +
        `    fixture can be created. R24-4: send setNftCollectionBody (stages) and then\n` +
        `    announceMinterBody() to the collection (promotes) — the pointer is not live\n` +
        `    until the collection acknowledges it.`);
} else if (!WIRED.equals(COLLECTION)) {
    die(`the registrar's nftCollection is ${eq(WIRED)}\n` +
        `    but ${DEP} names ${eq(COLLECTION)}. Every item address printed above is\n` +
        `    derived from the WRONG collection and every check below would mis-report.`);
} else {
    console.log(`  ✓ registrar -> collection wiring matches ${DEP}`);
}

// --- the signer -------------------------------------------------------------
let POLICY_HASH = 0n;
const np = await gm(REGISTRAR, 'normalizationPolicy');
if (np.ok) { try { POLICY_HASH = np.stack!.readBigNumber(); } catch { /* keep 0 */ } }
const chainSigner = await big(REGISTRAR, 'signerKey');
const ourSigner = BigInt('0x' + signer.publicKey.toString('hex'));
if (chainSigner !== null && chainSigner !== ourSigner)
    die(`the registrar trusts signer key ${hex(chainSigner)}\n` +
        `    but SIGNER_SEED derives   ${hex(ourSigner)}\n\n` +
        `    Every issuance path verifies an attestation, so no fixture can be registered.\n` +
        `    (${DEP} records the seed the deployment was made with, under "signerSeed".)`);
console.log(`  ✓ SIGNER_SEED matches the registrar's signerKey`);

let COMMIT_MIN_DELAY = 60, COMMIT_MAX_AGE = 86400;
const ct = await gm(REGISTRAR, 'commitTiming');
if (ct.ok) {
    try { COMMIT_MIN_DELAY = ct.stack!.readNumber(); COMMIT_MAX_AGE = ct.stack!.readNumber(); }
    catch { /* keep the defaults */ }
}
console.log(`  ✓ commit timing  minDelay ${COMMIT_MIN_DELAY}s  maxAge ${COMMIT_MAX_AGE}s`);

// ---------------------------------------------------------------- the money
const WRITE_VALUE  = toNano('0.1');    // a SetRecord that must land
const BIG_VALUE    = toNano('0.2');    // a SetRecord carrying a 4-cell record
const PROBE_VALUE  = toNano('0.05');   // a SetRecord that must be refused
// The two probes whose POINT is that the money comes back are sent large enough
// that "came back" and "was kept" are not within gas noise of each other. With
// 0.05 sent and a 0.03 tolerance the check would pass either way and prove
// nothing; at 0.2 sent against the same tolerance it cannot.
const BOUNCE_VALUE = toNano('0.2');    // must come back via the bounce phase
const GHOST_VALUE  = toNano('0.2');    // aimed at an address with no code at all
const BACK_TOLERANCE = toNano('0.03'); // gas + fwd fees a returned payment loses
// Counted from the sections below, rounded up. Every one of these is CONSUMED:
// SetRecord has no response message and no refund — the item keeps the value and
// pays its own rent out of it. That is not a leak, it is how the item is funded.
const EST_WRITES = 52;
const EST_PROBES = 14;

async function quoteRegister(units: number, years: number): Promise<bigint | null> {
    return big(REGISTRAR, 'priceRegister', [intArg(BigInt(units)), intArg(BigInt(years))]);
}
async function quoteRegOps(bytes: number): Promise<bigint> {
    const v = await big(REGISTRAR, 'registerOpsBudget', [intArg(BigInt(bytes))]);
    return v ?? toNano('0.4');
}

let REG_COST = 0n;
for (const c of FIXTURES) {
    const p = (await quoteRegister(c.units, 1)) ?? 0n;
    const o = await quoteRegOps(c.bytes);
    REG_COST += p + o + toNano('1');    // the registrar refunds the excess
}
const WRITE_COST = WRITE_VALUE * BigInt(EST_WRITES) + BIG_VALUE * 4n;
// Wallet 1 sends CAP-2, NR-1, BODY-1, BODY-2 and SIZE-3 as PROBE_VALUE refusals,
// plus the one GHOST_VALUE probe that is expected to bounce back.
const PROBE_COST = PROBE_VALUE * BigInt(EST_PROBES) + GHOST_VALUE;
const BUDGET_W1 = REG_COST + WRITE_COST + PROBE_COST + toNano('8');
// The stranger sends exactly two: AUTH-1 (kept by the item) and AUTH-3 (bounced).
const BUDGET_W2 = PROBE_VALUE * 2n + BOUNCE_VALUE * 2n + toNano('1.5');

console.log('\n  ── BUDGET (worst case; only the registrar refunds anything) ──');
console.log(`    3 registrations (1 year each)      ${ton(REG_COST)}`);
console.log(`    ~${EST_WRITES} record writes + 4 large ones   ${ton(WRITE_COST)}`);
console.log(`    ~${EST_PROBES} refusal probes                 ${ton(PROBE_COST)}`);
console.log(`    gas + headroom                     ${ton(toNano('8'))}`);
console.log(`    -------------------------------------------------`);
console.log(`    wallet 1 needs                     ${ton(BUDGET_W1)}`);
console.log(`    stranger needs                     ${ton(BUDGET_W2)}`);
console.log(`    NOTE  a SetRecord is not a paid path: the item keeps the value and pays`);
console.log(`          its own storage rent out of it. Nothing here comes back except the`);
console.log(`          registrar's registration excess and the bounces AUTH-3/AUTH-5 rely on.`);

if (!await ensureFunded(W1, BUDGET_W1)) {
    const ask = Math.ceil(Number(BUDGET_W1) / 1e9) + 20;
    die(`wallet 1 cannot cover this run and the localnet faucet could not top it up.\n\n` +
        `    Fund it by hand, then re-run:\n\n` +
        `        npx tsx scripts/fund-localnet.ts ${uq(W1.address)} ${ask}\n\n` +
        `    (the UQ form is deliberate — a faucet send to the EQ form of an account that\n` +
        `     does not exist yet BOUNCES BACK on a real node.)`);
}
if (!await ensureFunded(W2, BUDGET_W2)) {
    die(`the stranger wallet cannot pay for the authorization probes.\n\n` +
        `        npx tsx scripts/fund-localnet.ts ${uq(W2.address)} ` +
        `${Math.ceil(Number(BUDGET_W2) / 1e9) + 5}\n`);
}

// ============================================================ 1. THE FIXTURES
console.log('\n  ── 1. FIXTURES ──');
console.log('  Anything already registered to wallet 1 is reused, so this is re-runnable.');

async function chainNow(): Promise<number> {
    try {
        const txs = await client.getTransactions(REGISTRAR, { limit: 1 });
        if (txs.length && txs[0].now) return txs[0].now;
    } catch { /* fall through */ }
    return Math.floor(Date.now() / 1000);
}

/** commit -> wait commitMinDelay -> reveal, the localnet-name.ts flow, factored. */
async function registerName(c: NameCtx): Promise<void> {
    // R9-2: ask the CHAIN whether the name is registrable before spending anything.
    const cn = await gm(REGISTRAR, 'checkName', [
        cellArg(beginCell().storeBuffer(Buffer.from(c.name, 'utf8')).endCell()),
        intArg(BigInt(c.units))]);
    if (!cn.ok) {
        const codes: Record<number, string> = {
            440: 'contains a skin-tone modifier', 450: 'blocked look-alike emoji',
            451: 'over the 110-byte budget (MAX_NAME_BYTES, R24-3 — was 111)',
            456: 'emoji count mismatch',
            457: 'not well-formed UTF-8', 462: 'codepoint outside the emoji namespace',
            463: 'keycap base without its U+20E3 mark',
        };
        const code = Number((/exit (-?\d+)/.exec(cn.err) ?? [])[1] ?? NaN);
        if (code === 11) console.log(`     ⚠ registrar has no checkName — pre-R9-2 build. Continuing.`);
        else die(`the chain REFUSES ${c.key} "${c.name}": ${cn.err} — ${codes[code] ?? 'unknown'}\n` +
                 `    Pass another: ${c.key}="<other emoji name>"`);
    }

    const salt = BigInt('0x' + Buffer.from(c.name + ':r16-records').toString('hex')
                        .slice(0, 32).padEnd(32, '0'));
    const cmt = commitmentHash(c.hash, salt, W1.address);
    // A commitment from a previous, abandoned run is still live for commitMaxAge
    // and Commit refuses a duplicate (ERR_COMMIT_EXISTS 417). Reuse it instead.
    const at = await num(REGISTRAR, 'commitmentAt', [intArg(cmt)]);
    const now0 = await chainNow();
    const fresh = at !== null && at > 0 && now0 - at < COMMIT_MAX_AGE;
    if (fresh) {
        console.log(`  ${c.name}: a live commitment already exists (age ${now0 - at}s) — reusing it`);
        const waitFor = COMMIT_MIN_DELAY - (now0 - at);
        if (waitFor > 0) {
            console.log(`     waiting out the remaining ${waitFor}s of commitMinDelay …`);
            await sleep((waitFor + 5) * 1000);
        }
    } else {
        console.log(`  ${c.name}: commit`);
        await send(W1, REGISTRAR, toNano('0.1'), commitBody(cmt, qid()), `Commit ${c.name}`);
        console.log(`     waiting out commitMinDelay (${COMMIT_MIN_DELAY}s) …`);
        await sleep((COMMIT_MIN_DELAY + 8) * 1000);
    }

    const price = (await quoteRegister(c.units, 1)) ?? 0n;
    const ops = await quoteRegOps(c.bytes);
    const value = price + ops + toNano('1');   // excess is refunded by refundExcess
    const sigValidUntil = (await chainNow()) + 1800;   // MAX_SIG_WINDOW is 3600
    console.log(`  ${c.name}: reveal 1y — price ${ton(price)} + ops ${ton(ops)}, sending ${ton(value)}`);
    await send(W1, REGISTRAR, value, revealBody({
        queryId: qid(), nameHash: c.hash, salt, emojiCount: c.units, numYears: 1,
        newOwner: W1.address, name: c.name, content: c.content, sigValidUntil,
        signature: signAttestationV2(c.hash, c.units, c.content, signer.secretKey,
                                     sigValidUntil, REGISTRAR, W1.address, POLICY_HASH   /* R24-1: the payer */, ATT_PURPOSE.reveal),
    }), `Reveal ${c.name} +1y`);

    const got = await until(`${c.name} to appear in the registry`,
        () => readReg(c), v => v.ok && v.exists, 40, 3000);
    if (!got.hit)
        die(`the reveal of "${c.name}" did not register it.\n` +
            `    Reveal REFUNDS rather than throws, so a rejection is silent. The reasons are:\n` +
            `      427 single · 435 above the 7-emoji cap · 404 numYears outside 1..5 ·\n` +
            `      413 no commitment · 414 revealed before commitMinDelay · 415 commitment expired ·\n` +
            `      402 bad signature · 425 attestation window · 405 name taken · 428 auction live ·\n` +
            `      406 under-funded.\n` +
            `    Look for the RejectedRefund back to ${eq(W1.address)} and read its reason field.`);
    console.log(`  ✓ ${c.name} registered`);
}

for (const c of FIXTURES) {
    const r = await readReg(c);
    if (!r.ok) die(`cannot read the registry for ${c.key} — ${r.err}`);
    if (!r.exists) {
        await registerName(c);
    } else if (r.owner === null || !r.owner.equals(W1.address)) {
        die(`${c.key} "${c.name}" is registered to ${short(r.owner)}, not to this mnemonic's\n` +
            `    wallet 1 (${eq(W1.address)}). Every write below is an owner-only op, so the\n` +
            `    whole suite would measure nothing but 401s.\n` +
            `    Point MNEMONIC at the holder, or pass ${c.key}="<other emoji name>".`);
    } else {
        console.log(`  ✓ ${c.name} already registered to wallet 1, expiry ${ts(r.expiresAt)}`);
    }
    // The registry knowing the name and the ITEM existing are different
    // transactions — sendMint is a separate downstream message — so a write off
    // the registry read races the mint and lands as ERR_NOT_INIT (405).
    const up = await until(`${c.name}'s item to be minted`,
        () => readItem(c), v => v.ok && v.deployed, 30, 3000);
    if (!up.hit)
        die(`${c.key}'s item at ${eq(c.item)} is still uninitialised.\n` +
            `    sendMint is NoBounce and unacknowledged, so the registrar never learns a\n` +
            // R25-4 MOVED THIS FLOOR 0.1 -> 0.52 AND THIS REMEDY STILL SAID 0.1.
            // `MINT_VALUE` (0.08) was DELETED — `sendMint` now sends
            // `MINT_VALUE_FUNDED` (0.5) on every path, so the floor at registrar
            // :4365 is `MINT_VALUE_FUNDED + PUSH_TERM_GAS` = 0.52
            // (`ADOPT_ITEM_MIN_VALUE`, wrappers/EmojiRegistrarV4.ts:886).
            //
            // The stale figure fails in the worst direction: the guard is a
            // refundAndStop, not a throw, so an under-funded repair answers COMPUTE
            // EXIT 0 with a 406 in the RejectedRefund body — an operator who checks
            // the exit code reads success on a repair that did not happen.
            `    mint was dropped. The permissionless repair is AdoptItem (adoptItemBody,\n` +
            `    >= ${fromNano(ADOPT_ITEM_MIN_VALUE)} GRAM since R25-4 — it was 0.1), which re-mints from the\n` +
            `    record the registrar already holds. Under-funded it answers COMPUTE EXIT 0\n` +
            `    with a 406 in the RejectedRefund body, so read the body, not the exit code.`);
    if (!up.last.withinGrace)
        die(`${c.key} "${c.name}" is past expiry + grace. SetRecord refuses every write on it\n` +
            `    (ERR_NAME_EXPIRED_REC ${ERR_NAME_EXPIRED_REC}) and dnsresolve returns (0, null), so nothing\n` +
            `    here is measurable. Renew it, or pass ${c.key}="<other emoji name>".`);
}
say('FIX-1', 'three fixtures registered to wallet 1, all three items minted and in term', 'PASS');

// The router/item boundary probe needs a name that genuinely does not exist.
{
    const g = await readReg(GHOST);
    if (!g.ok) die(`cannot read the registry for the NAME_GHOST probe — ${g.err}`);
    assert('FIX-2', `${GHOST.name} is UNREGISTERED — usable as the router/item boundary probe`,
        !g.exists,
        `NAME_GHOST "${GHOST.name}" IS registered (owner ${short(g.owner)}), so DNS-7 would\n` +
        `measure a live name instead of a missing one.\n` +
        `Pass an unregistered one:  NAME_GHOST="<other emoji name>"`);
}

// -------------------------------------------------- record-state manipulation
/** Send a SetRecord and return its queryId, so the tx can be found afterwards. */
async function writeRecord(actor: Actor, c: NameCtx, category: bigint, record: Cell | null,
                           note: string, value = WRITE_VALUE, bounce = true): Promise<bigint> {
    const q = qid();
    await send(actor, c.item, value,
               itemSetRecordBody({ queryId: q, category, record }), note, bounce);
    return q;
}

/** Set a category and poll until the ITEM actually holds that exact cell. */
async function setAndWait(c: NameCtx, category: bigint, record: Cell,
                          note: string, value = WRITE_VALUE): Promise<boolean> {
    const want = record.hash().toString('hex');
    await writeRecord(W1, c, category, record, note, value);
    const got = await until(`${c.name}.${catLabel(category)} to hold the new value`,
        () => readRecords(c),
        v => v.ok && (v.values.get(category.toString())?.hash().toString('hex') === want),
        25, 3000);
    return got.hit;
}

/** Delete a category and poll until the ITEM no longer holds it. */
async function delAndWait(c: NameCtx, category: bigint, note: string): Promise<boolean> {
    await writeRecord(W1, c, category, null, note);
    const got = await until(`${c.name}.${catLabel(category)} to disappear`,
        () => readRecords(c), v => v.ok && !keySet(v).has(category.toString()), 25, 3000);
    return got.hit;
}

/** Empty a name's record dict, whatever is in it. Idempotent, and the first
 *  thing every section does — a crashed previous run must not poison this one. */
async function clearRecords(c: NameCtx): Promise<RecView> {
    let v = await readRecords(c);
    if (!v.ok) die(`cannot read ${c.name}'s records to clear them — ${v.err}`);
    if (v.count === 0 && v.keys.length === 0) return v;
    console.log(`  clearing ${c.name}: ${v.count} record(s) — ${showKeys(v)}`);
    for (const k of [...v.keys]) {
        if (!await delAndWait(c, k, `delete ${catLabel(k)} on ${c.name}`))
            die(`could not delete category ${catLabel(k)} on ${c.name}.\n` +
                `    The item THROWS on a bad SetRecord: 418 body not exactly 353 bits ·\n` +
                `    401 not the owner · 406 past expiry+grace · 417 category 0 ·\n` +
                `    422 the dns_next_resolver category · 407 more than 8 categories.`);
    }
    v = await readRecords(c);
    if (!v.ok || v.count !== 0 || v.keys.length !== 0)
        die(`${c.name} still reports recordCount=${v.count} with ${v.keys.length} dict key(s)\n` +
            `    after deleting every category the dict listed. That is a COUNTER DRIFT and\n` +
            `    nothing measured below it would be trustworthy.`);
    return v;
}

/** Leave a fixture holding exactly one wallet record pointing at wallet 1. */
async function restoreWalletRecord(c: NameCtx): Promise<boolean> {
    await clearRecords(c);
    return setAndWait(c, CAT.wallet, walletRecordCell(W1.address),
                      `SetRecord wallet -> wallet 1 on ${c.name}`);
}

// ============================================================ 2. RECORD CRUD
console.log('\n  ── 2. RECORD CRUD, AND A COUNTER THAT MUST NOT DRIFT ──');
console.log('  set -> overwrite -> delete -> re-add, on one category, with recordCount and');
console.log('  the decoded dict compared at EVERY step. V7-22: only a NEW category grows');
console.log('  the state, so an overwrite must leave the counter alone.');

const empty0 = await clearRecords(REC);
noDrift('CRUD-0', `${REC.name} starts empty`, empty0, 0);
{
    const v = await readItem(REC);
    assert('CRUD-0b', 'an emptied dict is stored as NULL, not as an empty dict cell',
        v.ok && !v.hasRecords,
        `get_records returned a records cell with recordCount ${v.recordCount}.\n` +
        `uDictDelete on the last key yields a null dict; a surviving empty cell would\n` +
        `mean dnsresolve takes the 'records != null' branch forever and every category\n` +
        `lookup pays for a dict walk that can never hit.`);
}

// --- set ---------------------------------------------------------------------
const walletRec1 = walletRecordCell(W1.address);
const set1 = await setAndWait(REC, CAT.wallet, walletRec1, `SetRecord wallet -> wallet 1 on ${REC.name}`);
const afterSet = await readRecords(REC);
assert('CRUD-1', 'a wallet record is stored and reads back byte-identical',
    set1 && afterSet.ok && afterSet.keys.length === 1 && afterSet.keys[0] === CAT.wallet,
    `keys ${showKeys(afterSet)}, recordCount ${afterSet.count}\n` +
    `The item THROWS on a bad SetRecord (it is not a paid path): ${ERR_BAD_RECORD_BODY} body not\n` +
    `exactly ${SET_RECORD_BODY_BITS} bits · ${ERR_NOT_OWNER} not the owner · ${ERR_NAME_EXPIRED_REC} past expiry+grace ·\n` +
    `${ERR_BAD_CATEGORY} category 0 · ${ERR_NEXT_RESOLVER_CAT} the dns_next_resolver category · ${ERR_TOO_MANY_RECORDS} over the cap.`);
noDrift('CRUD-1b', 'recordCount is 1 and the dict holds exactly one key', afterSet, 1);
{
    const a = await askBytes(REC.item, Z, CAT.wallet, 'CRUD-1 item self-query');
    const rec = readRecord(a.cell);
    assert('CRUD-1c', 'dnsresolve("\\0", wallet) on the item returns that record',
        a.bits === 8 && rec.tag === DNS_SMC_ADDRESS_TAG && rec.addr !== null
            && rec.addr.equals(W1.address),
        `bits=${a.bits} tag=${tagName(rec.tag)} addr=${short(rec.addr)}, expected ` +
        `bits=8 smc_address ${eq(W1.address)}${a.err ? `\nerror: ${a.err}` : ''}`);
}

// --- overwrite ---------------------------------------------------------------
const walletRec2 = walletRecordCell(W2.address);
const set2 = await setAndWait(REC, CAT.wallet, walletRec2, `OVERWRITE wallet -> stranger on ${REC.name}`);
const afterOver = await readRecords(REC);
assert('CRUD-2', 'overwriting an existing category replaces the value',
    set2 && afterOver.ok
        && afterOver.values.get(CAT.wallet.toString())?.hash().toString('hex')
           === walletRec2.hash().toString('hex'),
    `the stored cell is not the one just written. keys ${showKeys(afterOver)}`);
noDrift('CRUD-2b', 'an overwrite does NOT grow recordCount (V7-22 carve-out)', afterOver, 1);
{
    const a = await askBytes(REC.item, Z, CAT.wallet, 'CRUD-2 item self-query');
    const rec = readRecord(a.cell);
    assert('CRUD-2c', 'the overwritten record is what resolves',
        a.bits === 8 && rec.addr !== null && rec.addr.equals(W2.address),
        `resolved to ${short(rec.addr)}, expected ${eq(W2.address)} (bits=${a.bits})`);
}

// --- delete ------------------------------------------------------------------
const del1 = await delAndWait(REC, CAT.wallet, `DELETE wallet on ${REC.name} (empty value)`);
const afterDel = await readRecords(REC);
assert('CRUD-3', 'a null value deletes the category',
    del1 && afterDel.ok && afterDel.keys.length === 0,
    `keys ${showKeys(afterDel)}, recordCount ${afterDel.count}\n` +
    `itemSetRecordBody({record: null}) writes the Maybe bit as 0; the item takes the\n` +
    `else branch at :840 and calls uDictDelete.`);
noDrift('CRUD-3b', 'recordCount is back to 0', afterDel, 0);
{
    const a = await askBytes(REC.item, Z, CAT.wallet, 'CRUD-3 item self-query after delete');
    // The item returns (totalBits, null) — RESOLVED, no record — not (0, null).
    // The difference is the difference between "this name points nowhere" and
    // "this name does not exist", and a wallet renders them differently.
    assert('CRUD-3c', 'after the delete the name still RESOLVES, to nothing (8, null)',
        a.bits === 8 && a.cell === null,
        `bits=${a.bits} cell=${a.cell ? 'present' : 'null'}${a.err ? ` err=${a.err}` : ''}\n` +
        `Expected (8, null): the name exists and is in term, it simply has no records.\n` +
        `(0, null) would mean NOT FOUND, which is what a lapsed or unissued name returns.`);
}

// --- delete something that was never there -----------------------------------
// The counter is decremented only when `had` is true (item :841-844). A blind
// decrement here would underflow a uint8 to 255 and hand the name 255 slots.
{
    const before = await readRecords(REC);
    await writeRecord(W1, REC, CAT.site, null, `DELETE a category that was never set on ${REC.name}`);
    await sleep(8000);
    const after = await readRecords(REC);
    assert('CRUD-4', 'deleting a category that was never there does not move the counter',
        after.ok && after.count === before.count && after.keys.length === 0,
        `recordCount ${before.count} -> ${after.count}, keys ${showKeys(after)}\n` +
        `The item decrements only when the key existed (:841-844). An unconditional\n` +
        `decrement underflows the uint8 to 255 and the ${MAX_CATEGORIES_PER_NAME}-category cap stops binding.`);
}

// --- re-add ------------------------------------------------------------------
const set3 = await setAndWait(REC, CAT.wallet, walletRec1, `RE-ADD wallet -> wallet 1 on ${REC.name}`);
const afterRe = await readRecords(REC);
assert('CRUD-5', 're-adding the deleted category works and restores the original value',
    set3 && afterRe.ok
        && afterRe.values.get(CAT.wallet.toString())?.hash().toString('hex')
           === walletRec1.hash().toString('hex'),
    `keys ${showKeys(afterRe)}, recordCount ${afterRe.count}`);
noDrift('CRUD-5b', 'recordCount is 1 again — no drift across the whole cycle', afterRe, 1);

// ==================================================== 3. DISTINCT CATEGORIES
console.log('\n  ── 3. SEVERAL CATEGORIES AT ONCE ──');
console.log('  wallet / site / storage are the three standard TON DNS categories. The dict');
console.log('  is an OPEN map (no whitelist), so the property under test is isolation:');
console.log('  each resolves to its own value and none clobbers another.');

const SITE_VALUE = 'r16-records-site.example';
const STORE_VALUE = 'r16-records-storage-bag-id';
const siteRec = textRecordCell(SITE_VALUE);
const storeRec = textRecordCell(STORE_VALUE);
const okSite = await setAndWait(REC, CAT.site, siteRec, `SetRecord site on ${REC.name}`);
const okStore = await setAndWait(REC, CAT.storage, storeRec, `SetRecord storage on ${REC.name}`);
const three = await readRecords(REC);
assert('CATS-1', 'wallet + site + storage all present at once',
    okSite && okStore && three.ok && three.keys.length === 3
        && keySet(three).has(CAT.wallet.toString())
        && keySet(three).has(CAT.site.toString())
        && keySet(three).has(CAT.storage.toString()),
    `keys ${showKeys(three)}, recordCount ${three.count}`);
noDrift('CATS-1b', 'recordCount is 3 and the dict holds exactly those three keys', three, 3);

{
    const rows: string[] = [];
    let allOk = true;
    const want: [bigint, string][] = [
        [CAT.wallet, walletRec1.hash().toString('hex')],
        [CAT.site, siteRec.hash().toString('hex')],
        [CAT.storage, storeRec.hash().toString('hex')],
    ];
    for (const [k, h] of want) {
        const a = await askBytes(REC.item, Z, k, `CATS-2 ${catLabel(k)}`);
        const got = a.cell ? a.cell.hash().toString('hex') : '(null)';
        const ok = a.bits === 8 && got === h;
        allOk = allOk && ok;
        rows.push(`  ${catLabel(k).padEnd(9)} bits=${a.bits} cell=${got.slice(0, 12)}… ` +
                  `expected ${h.slice(0, 12)}…  ${ok ? 'ok' : 'MISMATCH'}`);
    }
    assert('CATS-2', 'each category resolves INDEPENDENTLY to its own record', allOk,
        rows.join('\n') + `\n` +
        `dnsresolve looks the category up with uDictGetRef (item :971). A mismatch means\n` +
        `either the dict is keyed differently from the write path or a write clobbered\n` +
        `a neighbour.`);
}
{
    // The wallet record is the one a send screen reads, so prove specifically
    // that writing site and storage did not disturb it.
    const a = await askBytes(REC.item, Z, CAT.wallet, 'CATS-3 wallet after two more writes');
    let parsed: Address | null = null;
    try { parsed = a.cell ? parseWalletRecord(a.cell) : null; } catch { parsed = null; }
    assert('CATS-3', 'writing two other categories did not clobber the wallet record',
        parsed !== null && parsed.equals(W1.address),
        `wallet now parses as ${short(parsed)}, expected ${eq(W1.address)}`);
}
{
    // TEP-81: category 0 means "give me the whole record dict".
    const a = await askBytes(REC.item, Z, 0n, 'CATS-4 category 0 whole dict');
    const rv = await readRecords(REC);
    assert('CATS-4', 'category 0 returns the WHOLE dict, not a single record (TEP-81)',
        a.bits === 8 && a.cell !== null && rv.root !== null
            && a.cell.hash().toString('hex') === rv.root.hash().toString('hex'),
        `bits=${a.bits}, cell ${a.cell ? a.cell.hash().toString('hex').slice(0, 16) + '…' : 'null'}, ` +
        `get_records root ${rv.root ? rv.root.hash().toString('hex').slice(0, 16) + '…' : 'null'}\n` +
        `The item intercepts category 0 BEFORE any lookup (:967) and returns storage.records\n` +
        `verbatim. CAT0-* below is about what a client must not do with that cell.`);
}

// ================================================== 4. THE 8-CATEGORY CAP
console.log('\n  ── 4. THE 8-CATEGORY CAP (MAX_CATEGORIES_PER_NAME) ──');
console.log(`  V7-22 bounds the NUMBER of categories at ${MAX_CATEGORIES_PER_NAME}, checked only when the category`);
console.log('  is NEW (item :834). Fill it, try a 9th, then free a slot and try again.');

{
    let filled = true;
    for (const k of EIGHT) {
        const cur = await readRecords(REC);
        if (keySet(cur).has(k.toString())) continue;
        const rec = k === CAT.wallet ? walletRec1 : textRecordCell(`r16:${catLabel(k)}`);
        if (!await setAndWait(REC, k, rec, `fill slot: ${catLabel(k)} on ${REC.name}`)) {
            filled = false;
            break;
        }
    }
    const full = await readRecords(REC);
    assert('CAP-1', `all ${MAX_CATEGORIES_PER_NAME} slots fill`,
        filled && full.ok && full.count === MAX_CATEGORIES_PER_NAME
            && full.keys.length === MAX_CATEGORIES_PER_NAME,
        `recordCount ${full.count}, keys ${showKeys(full)}\n` +
        `If this stopped short the cap is lower than ${MAX_CATEGORIES_PER_NAME}, or one of the eight was\n` +
        `refused for its own reason — read the exit code off the item's transaction.`);
    noDrift('CAP-1b', 'the counter agrees with the dict at the cap', full, MAX_CATEGORIES_PER_NAME);
}

// --- a 9th NEW category must be refused --------------------------------------
{
    const before = await readRecords(REC);
    const q = await writeRecord(W1, REC, CAT.ninth, textRecordCell('the ninth'),
        `a NINTH category on ${REC.name} — must be refused`, PROBE_VALUE, REFUSAL_BOUNCE);
    const tx = await txFor(REC.item, OP_SET_RECORD, q);
    await sleep(5000);
    const after = await readRecords(REC);
    console.log(`         item tx: exit ${tx.exit ?? '(none)'} ` +
                `${tx.skipped ? `computeSkipped=${tx.skipped} ` : ''}aborted=${tx.aborted}`);
    assert('CAP-2', `a 9th category is refused with ERR_TOO_MANY_RECORDS (${ERR_TOO_MANY_RECORDS})`,
        tx.found && tx.exit === ERR_TOO_MANY_RECORDS,
        tx.found
            ? `the item's compute phase exited ${tx.exit}, not ${ERR_TOO_MANY_RECORDS}. ` +
              `The assert is at item :835.\n` +
              (tx.exit === 0 ? `EXIT 0 MEANS IT WAS ACCEPTED — the cap did not bind. Check CAP-2b.` : '')
            : `could not find the item's transaction for queryId ${q}: ${tx.err}\n` +
              `CAP-2b beside this one is a state measurement and is unaffected.`);
    assert('CAP-2b', 'the refused 9th left the dict and the counter untouched',
        after.ok && after.count === before.count && sameKeys(before, after),
        `recordCount ${before.count} -> ${after.count}\n` +
        `before: ${showKeys(before)}\nafter:  ${showKeys(after)}\n` +
        `The cap is asserted BEFORE storage.recordCount is incremented and before\n` +
        `uDictSetRef (:835-839), so a refusal must be completely inert.`);
}

// --- an OVERWRITE at the cap is still allowed --------------------------------
{
    const before = await readRecords(REC);
    const newSite = textRecordCell(SITE_VALUE + '-v2');
    const ok = await setAndWait(REC, CAT.site, newSite, `OVERWRITE site at the cap on ${REC.name}`);
    const after = await readRecords(REC);
    assert('CAP-3', 'at the cap, OVERWRITING an existing category is still accepted',
        ok && after.ok && after.count === MAX_CATEGORIES_PER_NAME
            && after.values.get(CAT.site.toString())?.hash().toString('hex')
               === newSite.hash().toString('hex'),
        `recordCount ${before.count} -> ${after.count}, site value ` +
        `${after.values.get(CAT.site.toString())?.hash().toString('hex').slice(0, 12) ?? '(none)'}…\n` +
        `The cap check is inside 'if (!existed)' (:834). A holder at ${MAX_CATEGORIES_PER_NAME} categories who\n` +
        `cannot even CHANGE the address their name points at is locked out of their own name.`);
}

// --- free a slot, then the 9th lands -----------------------------------------
{
    const freed = await delAndWait(REC, CAT.pad2, `free a slot: delete ${catLabel(CAT.pad2)}`);
    const at7 = await readRecords(REC);
    assert('CAP-4', 'deleting one category takes the count back to 7',
        freed && at7.ok && at7.count === MAX_CATEGORIES_PER_NAME - 1
            && at7.keys.length === MAX_CATEGORIES_PER_NAME - 1,
        `recordCount ${at7.count}, keys ${showKeys(at7)}`);

    const ok = await setAndWait(REC, CAT.ninth, textRecordCell('the ninth, now that there is room'),
        `retry the ninth category on ${REC.name}`);
    const back8 = await readRecords(REC);
    assert('CAP-5', 'the previously refused category is accepted once a slot is free',
        ok && back8.ok && back8.count === MAX_CATEGORIES_PER_NAME
            && keySet(back8).has(CAT.ninth.toString()),
        `recordCount ${back8.count}, keys ${showKeys(back8)}\n` +
        `A cap that refuses permanently rather than while-full would mean a holder who\n` +
        `once hit ${MAX_CATEGORIES_PER_NAME} could never add another category even after deleting six.`);
    noDrift('CAP-5b', 'the counter still agrees with the dict', back8, MAX_CATEGORIES_PER_NAME);
}

// ================================================== 5. AUTHORIZATION
console.log('\n  ── 5. AUTHORIZATION ──');
console.log('  SetRecord is owner-only and the item THROWS rather than refunding — it is');
console.log('  not a paid path, so there is no refundAndStop. That makes the money question');
console.log('  separate from the refusal question, and both are measured.');

const stateBeforeAuth = await readRecords(REC);
{
    // --- the stranger, NON-bounceable (what a real wallet sends) -------------
    const balBefore = await settledBalance(W2.address);
    const q = await writeRecord(W2, REC, CAT.wallet, walletRecordCell(W2.address),
        `STRANGER SetRecord on ${REC.name} — must be refused`, PROBE_VALUE, REFUSAL_BOUNCE);
    const tx = await txFor(REC.item, OP_SET_RECORD, q);
    const balAfter = await settledBalance(W2.address);
    const net = balBefore - balAfter;
    await sleep(4000);
    const after = await readRecords(REC);
    console.log(`         item tx: exit ${tx.exit ?? '(none)'} aborted=${tx.aborted} · ` +
                `stranger sent ${ton(PROBE_VALUE)}, net cost ${ton(net)}`);

    assert('AUTH-1', `SetRecord from a NON-owner is refused with ERR_NOT_OWNER (${ERR_NOT_OWNER})`,
        tx.found && tx.exit === ERR_NOT_OWNER,
        tx.found
            ? `the item's compute phase exited ${tx.exit}, not ${ERR_NOT_OWNER}. The assert is at\n` +
              `item :765, 'in.senderAddress == storage.owner!'.\n` +
              (tx.exit === 0 ? `EXIT 0 MEANS THE STRANGER'S WRITE WAS ACCEPTED — see AUTH-1b.` : '')
            : `could not find the item's transaction for queryId ${q}: ${tx.err}`);
    assert('AUTH-1b', "a non-owner's write changed nothing",
        after.ok && after.count === stateBeforeAuth.count && sameKeys(stateBeforeAuth, after)
            && after.values.get(CAT.wallet.toString())?.hash().toString('hex')
               === stateBeforeAuth.values.get(CAT.wallet.toString())?.hash().toString('hex'),
        `recordCount ${stateBeforeAuth.count} -> ${after.count}\n` +
        `before: ${showKeys(stateBeforeAuth)}\nafter:  ${showKeys(after)}\n` +
        `A stranger who can write the wallet category can point ANY name at their own\n` +
        `address. This is the headline authorization property of the whole record layer.`);

    // The item throws, so a NON-bounceable probe leaves its value with the item.
    // That is not a defect in the guard — it is the R8-12 asymmetry, and it is
    // reported as a WARN so it is visible without failing a correct contract.
    const cameBack = net <= toNano('0.02');
    if (REFUSAL_BOUNCE) {
        assert('AUTH-2', 'the refused write was returned (probe sent BOUNCEABLE)', cameBack,
            `the stranger sent ${ton(PROBE_VALUE)} and is ${ton(net)} poorer. With the bounce\n` +
            `flag set a throwing guard must still return the value.`);
    } else {
        say('AUTH-2', 'what a real (non-bounceable) wallet loses on a refused write',
            cameBack ? 'PASS' : 'WARN',
            cameBack ? '' :
            `sent ${ton(PROBE_VALUE)} NON-BOUNCEABLE, net cost ${ton(net)} — the value stayed\n` +
            `with the item.\n` +
            `This is EXPECTED and is not a bug in the guard: SetRecord is not a paid path,\n` +
            `it has no refundAndStop, and every one of its guards throws. It is recorded\n` +
            `because R8-12 measured OpenMask sending NON-bounceable to a UQ address, so a\n` +
            `real user who mistypes an owner loses whatever they attached. The mitigations\n` +
            `are (a) attach the minimum, and (b) front ends must set the bounce flag on\n` +
            `owner-only ops. AUTH-3 proves the bounce path itself works.`);
    }
}
{
    // --- the same probe, BOUNCEABLE: the money must come back ----------------
    const balBefore = await settledBalance(W2.address);
    const q = await writeRecord(W2, REC, CAT.wallet, walletRecordCell(W2.address),
        `STRANGER SetRecord on ${REC.name}, BOUNCEABLE`, BOUNCE_VALUE, true);
    const tx = await txFor(REC.item, OP_SET_RECORD, q);
    const balAfter = await settledBalance(W2.address);
    const net = balBefore - balAfter;
    console.log(`         item tx: exit ${tx.exit ?? '(none)'} · net cost ${ton(net)} of ${ton(BOUNCE_VALUE)}`);
    assert('AUTH-3', 'a bounceable non-owner write is refused AND the money comes back',
        (!tx.found || tx.exit === ERR_NOT_OWNER) && net <= BACK_TOLERANCE,
        `item exit ${tx.exit ?? '(unread)'}, net cost ${ton(net)} of ${ton(BOUNCE_VALUE)} sent.\n` +
        `The item has no onBouncedMessage handling that would swallow this — it throws in\n` +
        `the compute phase, so the whole value bounces minus forward fees. A net cost near\n` +
        `the full amount means the throw is NOT reaching the bounce phase, and every\n` +
        `mistaken SetRecord on chain is a confiscation.`);
}
{
    // --- a name the sender does not own AT ALL ------------------------------
    // The ghost name was never registered, so its item was never minted: there is
    // no code at that address to refuse with. ERR_NOT_INIT (405) guards
    // `storage.owner != null` and is therefore unreachable from outside — an item
    // is deployed and initialised in the same message. What actually protects the
    // sender is the BOUNCE FLAG, which is why this one is sent bounceable.
    const balBefore = await settledBalance(W1.address);
    const q = await writeRecord(W1, GHOST, CAT.wallet, walletRecordCell(W1.address),
        `SetRecord on ${GHOST.name} — a name NOBODY owns (item never minted)`, GHOST_VALUE, true);
    const tx = await txFor(GHOST.item, OP_SET_RECORD, q, 12, 3000);
    const balAfter = await settledBalance(W1.address);
    const net = balBefore - balAfter;
    const gi = await readItem(GHOST);
    console.log(`         ghost item tx: ${tx.found ? `exit ${tx.exit ?? '-'} ` +
        `skipped=${tx.skipped ?? '-'} aborted=${tx.aborted}` : `not found (${tx.err})`}`);
    console.log(`         net cost ${ton(net)} of ${ton(GHOST_VALUE)} sent`);
    assert('AUTH-4', 'a write aimed at an unregistered name does not create a record',
        !gi.ok || !gi.deployed || gi.recordCount === 0,
        `the ghost item at ${eq(GHOST.item)} reports deployed=${gi.deployed} ` +
        `recordCount=${gi.recordCount}.\n` +
        `A message with no stateInit cannot deploy code, so this address must stay\n` +
        `uninitialised. If it did not, an item was minted for a name the registrar has\n` +
        `never issued — which is the forged-stateInit class R16 declared unreachable.\n` +
        `\n` +
        `WORTH RECORDING EITHER WAY: this makes ERR_NOT_INIT (${ERR_NOT_INIT}, item :764) STRUCTURALLY\n` +
        `UNREACHABLE on the SetRecord path. Its guard is 'storage.owner != null', but an\n` +
        `item is deployed and initialised by the SAME message (the collection sends\n` +
        `InitOrReassign with the stateInit), so there is no window in which an item has\n` +
        `code and a null owner. The code is a documented spare part, not a live guard, and\n` +
        `a test that claims to reach it is really reaching a compute-phase SKIP instead.`);
    assert('AUTH-5', 'and the payment came back, because the probe set the bounce flag',
        net <= BACK_TOLERANCE,
        `sent ${ton(GHOST_VALUE)} and wallet 1 is ${ton(net)} poorer.\n` +
        `There is NO CODE at ${eq(GHOST.item)} — the compute phase is SKIPPED (reason\n` +
        `${tx.skipped ?? 'no-state'}), so the only thing that returns the value is the bounce flag.\n` +
        `A wallet that strips it strands the payment at an address whose private key does\n` +
        `not exist. Worth saying in the integration notes: aim record writes at\n` +
        `itemAddress(itemCode, nameHash, collection) and check the item is minted first.`);
}

// ============================================ 6. R14-6 — NO DELEGATION
console.log('\n  ── 6. R14-6: A NAME CANNOT DELEGATE, AND CANNOT CLAIM IT DOES ──');
console.log('  Two halves. (a) The dns_next_resolver CATEGORY is refused outright — it is');
console.log('  the one slot that is specifically an instruction to hop. (b) A');
console.log('  next-resolver-SHAPED cell under some OTHER category is deliberately NOT');
console.log('  sniffed (records are opaque blobs), and is safe because the ITEM always');
console.log('  reports the WHOLE query as resolved, so it can only ever be a TERMINAL');
console.log('  answer — never a partial one, which is the only form TEP-81 gives a');
console.log('  next_resolver meaning in.');

{
    const before = await readRecords(REC);
    const q = await writeRecord(W1, REC, CAT.next,
        beginCell().storeUint(DNS_NEXT_RESOLVER, 16).storeAddress(CAT0.item).storeUint(0, 8).endCell(),
        `SetRecord dns_next_resolver on ${REC.name} — must be refused`, PROBE_VALUE, REFUSAL_BOUNCE);
    const tx = await txFor(REC.item, OP_SET_RECORD, q);
    await sleep(4000);
    const after = await readRecords(REC);
    console.log(`         item tx: exit ${tx.exit ?? '(none)'} aborted=${tx.aborted}`);
    assert('NR-1', `the dns_next_resolver category is refused with ${ERR_NEXT_RESOLVER_CAT} (R14-6)`,
        tx.found && tx.exit === ERR_NEXT_RESOLVER_CAT,
        tx.found
            ? `the item's compute phase exited ${tx.exit}, not ${ERR_NEXT_RESOLVER_CAT}.\n` +
              `The assert is at item :810 against the hard-coded literal PRE-5 cross-checked:\n` +
              `  ${hex(ITEM_CATEGORY_DNS_NEXT_RESOLVER)}\n` +
              (tx.exit === 0
                ? `EXIT 0 MEANS THE DELEGATION RECORD WAS STORED. A holder can then point a\n` +
                  `naive client at another resolver, and two names pointing at each other walk\n` +
                  `in a circle until the caller gives up (R14-6 measured exactly that).`
                : '')
            : `could not find the item's transaction for queryId ${q}: ${tx.err}`);
    assert('NR-1b', 'the refused delegation write left the dict untouched',
        after.ok && after.count === before.count && sameKeys(before, after),
        `recordCount ${before.count} -> ${after.count}\nbefore: ${showKeys(before)}\nafter:  ${showKeys(after)}`);
}

// --- (b) the same SHAPE, filed under `wallet` --------------------------------
// Point it at a real, live contract (another fixture's item) so that a walker
// which DID hop would get a plausible answer rather than a transport error. If
// the anti-hijack property were absent, the hijack would be observable.
const hijackCell = beginCell()
    .storeUint(DNS_NEXT_RESOLVER, 16).storeAddress(CAT0.item).storeUint(0, 8).endCell();
{
    const ok = await setAndWait(REC, CAT.wallet, hijackCell,
        `SetRecord wallet = a next_resolver-SHAPED cell pointing at ${eq(CAT0.item).slice(0, 10)}…`);
    assert('NR-2', 'a next-resolver-SHAPED cell IS accepted under the wallet category',
        ok,
        `the write was refused. The item deliberately does NOT sniff the 0xba93 tag under\n` +
        `other categories (item :802-809): records are opaque blobs, a tag check would be\n` +
        `incomplete (nest it one cell down and it disappears), and such a cell is simply a\n` +
        `malformed wallet record. Refusing it here would be a false sense of safety.`);

    const a = await askBytes(REC.item, Z, CAT.wallet, 'NR-3 item self-query, hijack cell');
    const rec = readRecord(a.cell);
    assert('NR-3', 'the ITEM still reports the WHOLE query resolved — a terminal answer',
        a.bits === 8 && a.n === 8 && rec.tag === DNS_NEXT_RESOLVER,
        `bits=${a.bits} of n=${a.n}, tag ${tagName(rec.tag)}.\n` +
        `This is the load-bearing half of R14-6's argument (item :786-793): dnsresolve\n` +
        `returns totalBits for EVERY answer because an item is one name and answers only\n` +
        `for itself. A next_resolver can therefore never come back as a PARTIAL\n` +
        `resolution — the only form in which TEP-81 says to hop.`);

    const w = await walk('MODEL C — with a next_resolver-shaped cell under `wallet`',
                         COLLECTION, queryC(REC));
    const hoppedOn = w.hops.some(h => h.at.equals(CAT0.item));
    assert('NR-4', 'the walker STOPS at the item and does not follow the shaped cell',
        w.status === 'EMPTY' && w.addr === null && !hoppedOn && w.hops.length === 2,
        `walk ended ${w.status} -> ${w.addr ? eq(w.addr) : '(none)'} in ${w.hops.length} hop(s)` +
        (hoppedOn ? `, AND IT QUERIED ${eq(CAT0.item)}` : '') + `\n${w.detail}\n` +
        `Expected EMPTY at hop 2: bits == n with a tag that is not dns_smc_address. A walk\n` +
        `that continued to a third hop is the delegation hijack — the holder of one name\n` +
        `steering resolution to a contract of their choosing.`);

    // The file we actually hand integrators, on the same state.
    const cr = await dnsClientResolve(dnsCall, eq(COLLECTION), `${REC.name}.emoji`, CAT.wallet);
    console.log(formatTrace(cr).split('\n').map(l => '         ' + l).join('\n'));
    assert('NR-5', 'wrappers/tonDnsClient.ts refuses it too, as a terminal non-address record',
        !cr.ok && cr.address === null && cr.hops.length <= 2,
        `resolve() returned ok=${cr.ok} address=${cr.address ? cr.address.toString() : 'null'} ` +
        `after ${cr.hops.length} hop(s), reason "${cr.reason}".\n` +
        `That file is the integration ask, so it is the one that must not hop. Its rule is\n` +
        `'if (r.bits === n) { if (rec.kind !== "dns_smc_address") return not-ok }'.`);
}

// restore the wallet record so everything below measures a healthy name
{
    const ok = await setAndWait(REC, CAT.wallet, walletRec1,
        `restore wallet -> wallet 1 on ${REC.name}`);
    assert('NR-6', 'the honest wallet record is restored after the hijack probe', ok,
        `${REC.name}'s wallet category could not be reset. Everything in section 9 resolves\n` +
        `against it, so those checks would fail for this reason rather than their own.`);
}

// ================================================ 7. THE BODY-SHAPE GUARDS
console.log('\n  ── 7. BODY SHAPE AND THE CATEGORY-0 WRITE ──');
console.log('  R12-3-GAP: the item asserts the SetRecord body is EXACTLY 353 bits, because');
console.log('  changing one opcode constant while keeping the old builder is the obvious');
console.log('  and wrong response to a rejected message.');

{
    // The exact shape R12-3-GAP is about: right opcode, wrong body. This mimics
    // the legacy resolver's builder, which carries a leading labelHash:256 the
    // item's layout does not have.
    const wrong = beginCell()
        .storeUint(OP_SET_RECORD, 32)
        .storeUint(qid(), 64)
        .storeUint(REC.hash, 256)          // <- the resolver's labelHash, which the item has not got
        .storeUint(CAT.wallet, 256)
        .storeMaybeRef(walletRecordCell(W2.address))
        .endCell();
    const wrongQ = headOf(wrong)!.q;
    console.log(`  body is ${wrong.bits.length} bits, the item demands exactly ${SET_RECORD_BODY_BITS}`);
    const before = await readRecords(REC);
    await send(W1, REC.item, PROBE_VALUE, wrong,
        `SetRecord with the LEGACY RESOLVER's body shape — must be refused`, REFUSAL_BOUNCE);
    const tx = await txFor(REC.item, OP_SET_RECORD, wrongQ);
    await sleep(4000);
    const after = await readRecords(REC);
    console.log(`         item tx: exit ${tx.exit ?? '(none)'} aborted=${tx.aborted}`);
    assert('BODY-1', `a body that is not exactly ${SET_RECORD_BODY_BITS} bits is refused with ${ERR_BAD_RECORD_BODY}`,
        tx.found && tx.exit === ERR_BAD_RECORD_BODY,
        tx.found
            ? `the item's compute phase exited ${tx.exit}, not ${ERR_BAD_RECORD_BODY}. The assert is item :763.\n` +
              (tx.exit === 0
                ? `EXIT 0 IS THE R12-3 FAILURE MODE ITSELF: Tolk's lazy union parsing does not\n` +
                  `check the body was fully consumed, so the first 256 bits of the labelHash were\n` +
                  `read as the category and a record landed under a garbage key.`
                : '')
            : `could not find the item's transaction for queryId ${wrongQ}: ${tx.err}`);
    assert('BODY-1b', 'the mis-shaped body wrote nothing',
        after.ok && after.count === before.count && sameKeys(before, after),
        `recordCount ${before.count} -> ${after.count}\nbefore: ${showKeys(before)}\nafter:  ${showKeys(after)}`);
}
{
    // R12-5: category 0 is TEP-81's whole-dict selector, so a record stored under
    // it could never be read back. Refuse the write rather than burn a slot.
    const before = await readRecords(REC);
    const q = await writeRecord(W1, REC, 0n, walletRecordCell(W1.address),
        `SetRecord under CATEGORY 0 on ${REC.name} — must be refused`, PROBE_VALUE, REFUSAL_BOUNCE);
    const tx = await txFor(REC.item, OP_SET_RECORD, q);
    await sleep(4000);
    const after = await readRecords(REC);
    console.log(`         item tx: exit ${tx.exit ?? '(none)'} aborted=${tx.aborted}`);
    assert('BODY-2', `writing to category 0 is refused with ERR_BAD_CATEGORY (${ERR_BAD_CATEGORY})`,
        tx.found && tx.exit === ERR_BAD_CATEGORY,
        tx.found
            ? `the item's compute phase exited ${tx.exit}, not ${ERR_BAD_CATEGORY}. The assert is item :771.\n` +
              `dnsresolve intercepts category 0 (:967) before any lookup, so a record stored\n` +
              `there is unreachable by construction — it would consume one of the ${MAX_CATEGORIES_PER_NAME} slots and\n` +
              `charge rent for data no client can ever read.`
            : `could not find the item's transaction for queryId ${q}: ${tx.err}`);
    assert('BODY-2b', 'the category-0 write changed nothing',
        after.ok && after.count === before.count && sameKeys(before, after),
        `recordCount ${before.count} -> ${after.count}`);
}

// ================================================ 8. RECORD SIZE BOUNDS
console.log('\n  ── 8. RECORD SIZE BOUNDS ──');
console.log(`  Root cell <= ${MAX_RECORD_BITS} bits and <= ${MAX_RECORD_REFS} refs, and then the WHOLE TREE via`);
console.log(`  calculateSize(${MAX_RECORD_CELLS}) — V7-5: a root at the limits can still carry an arbitrary`);
console.log(`  subtree, so the root check alone is not a bound.`);

/** Fill a builder with `bits` more bits, in <=256-bit chunks. */
function pad(b: Builder, bits: number): Builder {
    let left = bits;
    while (left > 0) { const n = Math.min(left, 256); b.storeUint(0, n); left -= n; }
    return b;
}
/** A wallet record padded out to exactly `bits` bits in its root cell. */
function walletRecordOfBits(a: Address, bits: number): Cell {
    const b = beginCell().storeUint(DNS_SMC_ADDRESS_TAG, 16).storeAddress(a).storeUint(0, 8);
    const used = b.bits;                       // 16 + 267 + 8 = 291
    if (bits < used) throw new Error(`cannot build a ${bits}-bit wallet record; the header is ${used}`);
    return pad(b, bits - used).endCell();
}
/** A chain of `cells` distinct cells, each `bits` bits wide. Distinctness matters:
 *  calculateSize counts DISTINCT cells, so identical children deduplicate to one. */
function chainOfCells(cells: number, bits: number): Cell {
    let tail: Cell | null = null;
    for (let i = cells - 1; i >= 0; i--) {
        const b = beginCell().storeUint(i, 16);          // makes every level distinct
        pad(b, bits - 16);
        if (tail) b.storeRef(tail);
        tail = b.endCell();
    }
    return tail!;
}

{
    // --- exactly MAX_RECORD_BITS in the root, no refs -----------------------
    const atBound = walletRecordOfBits(W1.address, MAX_RECORD_BITS);
    console.log(`  in-bound root: ${atBound.bits.length} bits, ${atBound.refs.length} refs`);
    const ok = await setAndWait(REC, CAT.pad1, atBound,
        `SetRecord a ${MAX_RECORD_BITS}-bit root (exactly at MAX_RECORD_BITS)`, BIG_VALUE);
    const v = await readRecords(REC);
    const stored = v.values.get(CAT.pad1.toString());
    assert('SIZE-1', `a root cell of exactly ${MAX_RECORD_BITS} bits is accepted`,
        ok && stored !== undefined && stored.bits.length === MAX_RECORD_BITS,
        `stored ${stored ? stored.bits.length : '(nothing)'} bits.\n` +
        `The bound is '<=' (item :821), so ${MAX_RECORD_BITS} must land. If this was refused ${ERR_RECORD_TOO_BIG},\n` +
        `the comparison is off by one and the documented limit is unreachable.`);
}
{
    // --- exactly MAX_RECORD_CELLS cells / MAX_RECORD_TOTAL_BITS bits --------
    const tree = chainOfCells(MAX_RECORD_CELLS, MAX_RECORD_BITS);
    console.log(`  in-bound tree: ${MAX_RECORD_CELLS} distinct cells x ${MAX_RECORD_BITS} bits = ` +
                `${MAX_RECORD_CELLS * MAX_RECORD_BITS} bits (MAX_RECORD_TOTAL_BITS is ${MAX_RECORD_TOTAL_BITS})`);
    const ok = await setAndWait(REC, CAT.pad1, tree,
        `SetRecord a ${MAX_RECORD_CELLS}-cell / ${MAX_RECORD_TOTAL_BITS}-bit tree (exactly at both bounds)`,
        BIG_VALUE);
    assert('SIZE-2', `a ${MAX_RECORD_CELLS}-cell, ${MAX_RECORD_TOTAL_BITS}-bit tree is accepted`, ok,
        `calculateSize(${MAX_RECORD_CELLS}) must report ok with cells=${MAX_RECORD_CELLS} and ` +
        `bits=${MAX_RECORD_TOTAL_BITS} (item :827-830).\n` +
        `A refusal here means either maxCells excludes the root, or the tree was\n` +
        `deduplicated — this builder makes every level distinct precisely so it is not.`);
}
{
    // --- one cell too many --------------------------------------------------
    const before = await readRecords(REC);
    const tooBig = chainOfCells(MAX_RECORD_CELLS + 1, MAX_RECORD_BITS);
    console.log(`  over-bound tree: ${MAX_RECORD_CELLS + 1} distinct cells`);
    const q = await writeRecord(W1, REC, CAT.pad1, tooBig,
        `SetRecord a ${MAX_RECORD_CELLS + 1}-cell tree — must be refused`, PROBE_VALUE, REFUSAL_BOUNCE);
    const tx = await txFor(REC.item, OP_SET_RECORD, q);
    await sleep(4000);
    const after = await readRecords(REC);
    console.log(`         item tx: exit ${tx.exit ?? '(none)'} aborted=${tx.aborted}`);
    assert('SIZE-3', `a ${MAX_RECORD_CELLS + 1}-cell record is refused with ERR_RECORD_TOO_BIG (${ERR_RECORD_TOO_BIG})`,
        tx.found && tx.exit === ERR_RECORD_TOO_BIG,
        tx.found
            ? `the item's compute phase exited ${tx.exit}, not ${ERR_RECORD_TOO_BIG}. calculateSize(${MAX_RECORD_CELLS})\n` +
              `returns not-ok once traversal exceeds maxCells, and that is itself the rejection\n` +
              `(item :827-828).\n` +
              (tx.exit === 0
                ? `EXIT 0 MEANS AN UNBOUNDED RECORD TREE WAS STORED, which is the V7-5 finding:\n` +
                  `the root-cell check alone bounds nothing.` : '')
            : `could not find the item's transaction for queryId ${q}: ${tx.err}`);
    assert('SIZE-3b', 'the over-size record did not replace the in-bound one',
        after.ok && after.count === before.count && sameKeys(before, after)
            && after.values.get(CAT.pad1.toString())?.hash().toString('hex')
               === before.values.get(CAT.pad1.toString())?.hash().toString('hex'),
        `recordCount ${before.count} -> ${after.count}. Every size assert precedes\n` +
        `uDictSetRef (:821-839), so a refusal must leave the previous value in place.`);
}
say('SIZE-4', `MAX_RECORD_REFS (${MAX_RECORD_REFS}) and MAX_RECORD_TOTAL_BITS (${MAX_RECORD_TOTAL_BITS}) cannot be hit independently`,
    'SKIP',
    `Not a gap, an observation, and it is why SIZE-3 attacks the CELL COUNT:\n` +
    `  · a TVM cell holds at most 4 refs, so 'remainingRefsCount() <= ${MAX_RECORD_REFS}' (:822) is\n` +
    `    true for every cell that can exist. The assert can never fire.\n` +
    `  · ${MAX_RECORD_CELLS} cells x ${MAX_RECORD_BITS} bits = ${MAX_RECORD_TOTAL_BITS} exactly, so 'rBits <= ${MAX_RECORD_TOTAL_BITS}' (:829) is\n` +
    `    implied by 'rCells <= ${MAX_RECORD_CELLS}'. It cannot fire independently either.\n` +
    `Both are harmless belt-and-braces. The ONE bound that actually binds the tree is\n` +
    `the cell count, which is what SIZE-2 and SIZE-3 straddle.`);

// leave REC in the shape section 9 needs
{
    const ok = await restoreWalletRecord(REC);
    const v = await readRecords(REC);
    assert('SIZE-5', `${REC.name} is back to exactly one honest wallet record`,
        ok && v.ok && v.count === 1 && v.keys.length === 1 && v.keys[0] === CAT.wallet,
        `recordCount ${v.count}, keys ${showKeys(v)}. Section 9 resolves against this.`);
}

// ================================================ 9. TEP-81 RESOLUTION
console.log('\n  ── 9. TEP-81 RESOLUTION ──');
console.log('  The three parent shapes a real client produces, and the edges around them.');
console.log('  Shapes are reused verbatim from scripts/localnet-name.ts:');
console.log('    MODEL A  MyTonWallet / tonapi / Tonkeeper (suffix stripped)   "\\0<label>\\0"');
console.log('    MODEL B  tonweb / OpenMask (whole name from the root)   "\\0emoji\\0<label>\\0"');
console.log('    MODEL C  a .ton DOMAIN ITEM parent (emojiverse.ton)             "<label>\\0"');

const wA = await walk('MODEL A — zone-table client', COLLECTION, queryA(REC));
const wB = await walk('MODEL B — root-walking client', COLLECTION, queryB(REC));
const wC = await walk('MODEL C — a .ton domain-item parent', COLLECTION, queryC(REC));

for (const [id, label, w, hint] of [
    ['DNS-1', 'MODEL A resolves to the holder', wA, ''],
    ['DNS-2', 'MODEL B resolves to the holder', wB,
        'B failing while A passes is a pre-R9-1 collection: the router does not recognise\n' +
        'its own zone label and hands "emoji\\0<label>\\0" downstream.'],
    ['DNS-3', 'MODEL C resolves to the holder', wC,
        'C failing while A passes is a pre-R12b collection. This is the one that matters:\n' +
        'model C is the shape the PRODUCTION chain produces, so `emojiverse.ton ->\n' +
        'collection` would be dead while both of the other checks stayed green.'],
] as [string, string, WalkOutcome, string][]) {
    assert(id, label,
        w.status === 'RESOLVED' && w.addr !== null && w.addr.equals(W1.address),
        (w.status === 'RESOLVED'
            ? `walk resolved to ${eq(w.addr!)}, expected ${eq(W1.address)}`
            : `walk ended ${w.status}: ${w.detail}`) + (hint ? '\n' + hint : ''));
}
assert('DNS-4', 'all three parent shapes land on the SAME address',
    wA.status === 'RESOLVED' && wB.status === 'RESOLVED' && wC.status === 'RESOLVED'
        && wA.addr !== null && wB.addr !== null && wC.addr !== null
        && wA.addr.equals(wB.addr) && wA.addr.equals(wC.addr),
    `A ${wA.addr ? eq(wA.addr) : wA.status}\nB ${wB.addr ? eq(wB.addr) : wB.status}\n` +
    `C ${wC.addr ? eq(wC.addr) : wC.status}\n` +
    `Three answers for one name means the address a user gets depends on which wallet\n` +
    `they opened, which is the same class of defect as a wired legacy resolver (PRE-3).`);

// --- the two self-referential queries ---------------------------------------
{
    const a = await askBytes(COLLECTION, Z, CAT.wallet, 'DNS-5 collection bare self byte');
    assert('DNS-5', 'the bare "\\0" on the COLLECTION resolves the zone itself: (8, null)',
        a.bits === 8 && a.cell === null,
        `bits=${a.bits} cell=${a.cell ? 'present' : 'null'}${a.err ? ` err=${a.err}` : ''}\n` +
        `collection :1119 answers a bare self byte as 8 resolved bits and no record — the\n` +
        `zone exists and holds nothing. 0 would mean the zone itself is NOT FOUND, which\n` +
        `some clients render as "this TLD does not exist".`);
    const b = await askBytes(REC.item, Z, CAT.wallet, 'DNS-5b item bare self byte');
    const rec = readRecord(b.cell);
    assert('DNS-5b', 'the bare "\\0" on the ITEM returns that name\'s record',
        b.bits === 8 && rec.tag === DNS_SMC_ADDRESS_TAG && rec.addr !== null
            && rec.addr.equals(W1.address),
        `bits=${b.bits} tag=${tagName(rec.tag)} addr=${short(rec.addr)}\n` +
        `"\\0" is the self-reference byte TEP-81 requires of every non-root resolver, and\n` +
        `it is exactly what the router leaves for the item.`);
}
{
    const zone = Buffer.concat([Z, Buffer.from('emoji', 'utf8'), Z]);
    const a = await askBytes(COLLECTION, zone, CAT.wallet, 'DNS-6 zone query');
    assert('DNS-6', `"\\0emoji\\0" resolves the ZONE: all ${ZONE_SELF_BITS} bits, no records`,
        a.bits === ZONE_SELF_BITS && a.cell === null,
        `bits=${a.bits} (expected ${ZONE_SELF_BITS}) cell=${a.cell ? 'present' : 'null'}` +
        `${a.err ? ` err=${a.err}` : ''}\n` +
        `collection :1175-1177. Note it reports the WHOLE ${ZONE_SELF_BITS} bits even though the zone\n` +
        `branch consumed only ZONE_LABEL_BITS = ${ZONE_LABEL_BITS} ("\\0emoji", separator left behind):\n` +
        `for a query that IS the zone there is no remainder to hand on, so the honest\n` +
        `answer is "all of it, terminal". Identical to how mainnet's config-#4 root answers\n` +
        `"\\0ton\\0", and unreachable as a NAME because every registered label is emoji-only\n` +
        `while 'emoji' is five ASCII letters.`);
}

// --- an UNREGISTERED name: the router answers, the item does not -------------
{
    const w = await walk('MODEL A — an UNREGISTERED name', COLLECTION, queryA(GHOST));
    const h1 = w.hops[0];
    const routerAnswered = h1 !== undefined && h1.bits > 0 && h1.bits < h1.n
        && h1.tag === DNS_NEXT_RESOLVER && h1.addr !== null && h1.addr.equals(GHOST.item);
    assert('DNS-7', 'an unregistered name fails at the ITEM, not at the router',
        routerAnswered && w.hops.length === 2 && w.addr === null,
        `hops: ${w.hops.map(h => `@${eq(h.at).slice(0, 8)}… n=${h.n} bits=${h.bits} ` +
            `${tagName(h.tag)}${h.err ? ` (${h.err})` : ''}`).join(' | ')}\n` +
        `status ${w.status}: ${w.detail}\n` +
        `The router is a PURE FUNCTION of the label — it computes sha256(label), derives\n` +
        `the item address and delegates, without any idea whether that name was ever\n` +
        `issued. That is deliberate (it is what makes the namespace unbounded), and it\n` +
        `means the "does this name exist" answer comes from the ITEM. Expected: hop 1\n` +
        `partial + next_resolver -> ${eq(GHOST.item)}, hop 2 unresolvable because there is\n` +
        `no code there. A router that answered 0 itself would be pre-computing existence\n` +
        `it cannot know.`);
    assert('DNS-7b', 'and nothing at all resolves for it',
        w.addr === null && (w.status === 'THREW' || w.status === 'NOTFOUND' || w.status === 'EMPTY'),
        `walk produced ${w.addr ? eq(w.addr) : '(none)'} with status ${w.status}.\n` +
        `An unregistered name that resolves to ANY address is a namespace-wide defect.`);
    // The shipped client must report this as a clean failure, not throw.
    const cr = await dnsClientResolve(dnsCall, eq(COLLECTION), `${GHOST.name}.emoji`, CAT.wallet);
    assert('DNS-7c', 'wrappers/tonDnsClient.ts reports it as a clean failure, not an exception',
        !cr.ok && cr.address === null && typeof cr.reason === 'string' && cr.reason.length > 0,
        `resolve() returned ok=${cr.ok}, address=${cr.address ? cr.address.toString() : 'null'}, ` +
        `reason=${JSON.stringify(cr.reason)}.\n` +
        `R8-9's lesson: an integrator's send screen must get a "not found", never an\n` +
        `uncaught throw from a name a user mistyped.`);
}

// --- a registered name with NO records --------------------------------------
{
    const cleared = await clearRecords(BARE);
    noDrift('DNS-8', `${BARE.name} is registered and carries ZERO records`, cleared, 0);
    const a = await askBytes(BARE.item, Z, CAT.wallet, 'DNS-8 no-record item');
    assert('DNS-8b', 'a name with no records answers (8, null) — resolved, pointing nowhere',
        a.bits === 8 && a.cell === null && a.exit === 0,
        `bits=${a.bits} cell=${a.cell ? 'present' : 'null'} exit=${a.exit}${a.err ? ` err=${a.err}` : ''}\n` +
        `item :962-965 returns (totalBits, null) when storage.records is null, which is\n` +
        `DISTINCT from (0, null). The name exists and is in term; it simply points\n` +
        `nowhere. A client that conflated the two would tell a buyer their freshly bought\n` +
        `name does not exist.`);
    const w = await walk('MODEL C — a name with NO records', COLLECTION, queryC(BARE));
    assert('DNS-8c', 'the walk ends EMPTY, not NOTFOUND and not an error',
        w.status === 'EMPTY' && w.addr === null,
        `walk ended ${w.status} -> ${w.addr ? eq(w.addr) : '(none)'}: ${w.detail}`);
}

// --- malformed queries -------------------------------------------------------
{
    // A slice whose bit count is not a multiple of 8. TEP-81's internal name form
    // is whole BYTES, and the reference root resolver throws 70 rather than
    // mis-parsing — both of our contracts match it.
    const ragged = beginCell().storeUint(0b101010101010, 12).endCell();
    const c = await resolveCell(COLLECTION, ragged, CAT.wallet, 'DNS-9 ragged @collection');
    const i = await resolveCell(REC.item, ragged, CAT.wallet, 'DNS-9 ragged @item');
    console.log(`         ragged 12-bit query: collection exit ${c.exit ?? '-'}, item exit ${i.exit ?? '-'}`);
    assert('DNS-9', `a non-byte-aligned query throws ${ERR_BAD_SUBDOMAIN} on the ROUTER`,
        c.bits < 0 && c.exit === ERR_BAD_SUBDOMAIN,
        `got bits=${c.bits} exit=${c.exit} err=${c.err}\n` +
        `collection :1114 'assert (totalBits % 8 == 0) throw ERR_BAD_SUBDOMAIN'. Returning\n` +
        `garbage instead would mean a ragged slice gets a resolved_bits a client then uses\n` +
        `to slice the query, at an offset that is not a byte.`);
    assert('DNS-9b', `a non-byte-aligned query throws ${ERR_BAD_SUBDOMAIN} on the ITEM too`,
        i.bits < 0 && i.exit === ERR_BAD_SUBDOMAIN,
        `got bits=${i.bits} exit=${i.exit} err=${i.err}\nitem :940, the same assert.`);
}
{
    const rows: [string, Buffer, string][] = [
        ['empty query', Buffer.alloc(0), '(0, null) — nothing to resolve'],
        ['"\\0\\0" (empty label)', Buffer.concat([Z, Z]), '(0, null) — a name may not be empty'],
        ['label with no terminator', Buffer.concat([Buffer.from(REC.name, 'utf8')]),
            '(0, null) — a name must be terminated'],
        ['a sub-subdomain', Buffer.concat([Z, Buffer.from(REC.name, 'utf8'), Z, Buffer.from('x'), Z]),
            '(0, null) — this zone serves names, not sub-zones'],
    ];
    const out: string[] = [];
    let ok = true;
    for (const [what, q, expect] of rows) {
        const a = await askBytes(COLLECTION, q, CAT.wallet, `DNS-10 ${what}`);
        const good = a.exit === 0 && a.bits === 0 && a.cell === null;
        ok = ok && good;
        out.push(`  ${what.padEnd(26)} n=${String(q.length * 8).padStart(4)} bits=` +
                 `${String(a.bits).padStart(4)} exit=${a.exit ?? '-'}   want ${expect}` +
                 `${good ? '' : '   << UNEXPECTED'}`);
    }
    assert('DNS-10', 'every malformed-but-aligned query returns NOT FOUND rather than guessing',
        ok, out.join('\n') + `\n` +
        `collection :1220. TEP-81 reads resolved_bits == 0 as LOOKUP FAILED, which is the\n` +
        `only honest answer for a query this zone cannot serve.`);
}
{
    const rows: [string, Buffer, string][] = [
        ['a sub-label at the item', Buffer.concat([Z, Buffer.from('x'), Z]),
            'one name is not a zone'],
        ['no leading self byte', Buffer.concat([Buffer.from('x'), Z]), 'residue after the label'],
    ];
    const out: string[] = [];
    let ok = true;
    for (const [what, q, expect] of rows) {
        const a = await askBytes(REC.item, q, CAT.wallet, `DNS-11 ${what}`);
        const good = a.exit === 0 && a.bits === 0 && a.cell === null;
        ok = ok && good;
        out.push(`  ${what.padEnd(26)} n=${String(q.length * 8).padStart(4)} bits=` +
                 `${String(a.bits).padStart(4)} exit=${a.exit ?? '-'}   want (0, null) — ${expect}` +
                 `${good ? '' : '   << UNEXPECTED'}`);
    }
    const unknown = await askBytes(REC.item, Z, CAT.ninth, 'DNS-11 unknown category');
    const unknownOk = unknown.exit === 0 && unknown.bits === 8 && unknown.cell === null;
    ok = ok && unknownOk;
    out.push(`  ${'a category with no record'.padEnd(26)} n=   8 bits=` +
             `${String(unknown.bits).padStart(4)} exit=${unknown.exit ?? '-'}   ` +
             `want (8, null) — resolved, no record${unknownOk ? '' : '   << UNEXPECTED'}`);
    assert('DNS-11', 'the ITEM answers only for itself, and misses are (bits, null) not errors',
        ok, out.join('\n') + `\n` +
        `item :958-961 returns (0, null) the moment anything remains after the self byte;\n` +
        `:972-973 returns (totalBits, null) for a category it simply has not got. The two\n` +
        `are different answers to different questions and a client renders them differently.`);
}

// ================================== 10. THE CATEGORY-0 COLLISION PROBE
console.log('\n  ── 10. CATEGORY-0: A DICT ROOT THAT LOOKS LIKE AN ADDRESS RECORD ──');
if (NO_CAT0) {
    for (const id of ['CAT0-1', 'CAT0-2', 'CAT0-3', 'CAT0-4'])
        say(id, 'the category-0 collision probe', 'SKIP', 'NO_CAT0=1 was set.');
} else {
    console.log('  Category 0 returns the WHOLE record dict, and a dict ROOT is a cell like any');
    console.log('  other. Two categories chosen to share a 254-bit prefix make the root\'s label');
    console.log(`  serialise as hml_long: 10 | 011111110 (=254) | 10011… — whose first 16 bits are`);
    console.log(`  0x${DNS_SMC_ADDRESS_TAG.toString(16)}, the dns_smc_address tag. A client that reads the tag and then`);
    console.log('  loads an address gets a poisoned answer, or an uncaught throw (R8-9).');
    console.log(`  What actually saves it is parseRecord's ${PARSE_RECORD_ADDR_BITS}-bit floor`);
    console.log('  (wrappers/tonDnsClient.ts:102), and this section measures that, not a copy of it.');

    // key bits 0..4 (MSB first) must be 1,0,0,1,1 so the root reads
    //   10 | 011111110 (=254) | 10011… = 0b1001111111010011 = 0x9fd3
    const PREFIX = 0b10011n << 251n;
    const K1 = PREFIX;              // ...differ only at bit index 254
    const K2 = PREFIX | 2n;
    console.log(`  k1 ${hex(K1)}`);
    console.log(`  k2 ${hex(K2)}`);
    if (K1 === 0n || K2 === 0n || K1 === CAT.next || K2 === CAT.next)
        die('the collision keys collided with a guarded category — adjust PREFIX');

    await clearRecords(CAT0);
    let wrote = true;
    for (const k of [K1, K2]) {
        if (!await setAndWait(CAT0, k, walletRecordCell(W1.address),
                              `SetRecord ${hex12(k)} on ${CAT0.name}`)) { wrote = false; break; }
    }
    const v = await readRecords(CAT0);
    assert('CAT0-1', 'two categories sharing a 254-bit prefix are both stored',
        wrote && v.ok && v.count === 2 && v.keys.length === 2,
        `recordCount ${v.count}, keys ${v.keys.map(hex12).join(', ')}\n` +
        `Neither is 0 and neither is dns_next_resolver, so both must be accepted — the\n` +
        `category space is an OPEN map by design.`);

    const a = await askBytes(CAT0.item, Z, 0n, 'CAT0 whole-dict query');
    const root = a.cell;
    const rootBits = root ? root.bits.length : -1;
    const first16 = root && root.bits.length >= 16 ? root.beginParse().preloadUint(16) : -1;
    const afterTag = rootBits >= 16 ? rootBits - 16 : -1;
    console.log(`  dict root: ${rootBits} bits, ${root ? root.refs.length : '-'} refs, ` +
                `first16 = 0x${first16 < 0 ? '?' : first16.toString(16)}`);
    console.log(`  after a 16-bit tag read: ${afterTag} bits remain, floor is ${PARSE_RECORD_ADDR_BITS} ` +
                `-> margin ${PARSE_RECORD_ADDR_BITS - afterTag} bits`);

    if (first16 === DNS_SMC_ADDRESS_TAG) {
        say('CAT0-2', `REPRODUCED: the dict root opens with 0x${DNS_SMC_ADDRESS_TAG.toString(16)}, the dns_smc_address tag`,
            'PASS');
    } else {
        say('CAT0-2', 'the tag collision did not reproduce on this node', 'WARN',
            `first 16 bits of the dict root are 0x${first16 < 0 ? '?' : first16.toString(16)}, not ` +
            `0x${DNS_SMC_ADDRESS_TAG.toString(16)}.\n` +
            `NOT A DEFECT — it means TVM chose a different label encoding for this root than\n` +
            `hml_long$10 (the shortest of the three for a 254-bit non-uniform label, hence the\n` +
            `expectation). CAT0-3 and CAT0-4 below still measure the guard, which is the part\n` +
            `that matters: the length floor does not care WHY the first 16 bits look like a tag.`);
    }

    // THE GUARD. A dict root's label is at most 2 + 9 + 256 = 267 bits and the
    // value is always a ref, so after a 16-bit tag read at most 251 bits remain —
    // structurally under the 267-bit floor, with 16 bits to spare in the worst
    // case and more than that here.
    const structuralMax = 2 + 9 + 256;
    assert('CAT0-3', `the dict root can never reach tag + ${PARSE_RECORD_ADDR_BITS} bits`,
        rootBits > 0 && rootBits < 16 + PARSE_RECORD_ADDR_BITS,
        `root is ${rootBits} bits; the floor needs ${16 + PARSE_RECORD_ADDR_BITS}.\n` +
        `Worst case for a uint256 dict: hml_long$10 label = 2 + 9 + 256 = ${structuralMax} bits, so\n` +
        `${structuralMax - 16} remain after the tag against a ${PARSE_RECORD_ADDR_BITS}-bit floor — ${PARSE_RECORD_ADDR_BITS - (structuralMax - 16)} bits of structural margin.\n` +
        `Measured here: ${afterTag} remain, margin ${PARSE_RECORD_ADDR_BITS - afterTag}. If a root COULD reach the floor,\n` +
        `loadAddress() would read 267 bits of somebody's category key as a wallet address\n` +
        `and hand it to a send screen.`);

    // Through the SHIPPED client, not a re-implementation.
    const cr = await dnsClientResolve(dnsCall, eq(COLLECTION), `${CAT0.name}.emoji`, 0n);
    console.log(formatTrace(cr).split('\n').map(l => '         ' + l).join('\n'));
    const terminal = cr.hops.length ? cr.hops[cr.hops.length - 1] : null;
    assert('CAT0-4', "parseRecord's length floor rejects the dict root — the guard holds",
        !cr.ok && cr.address === null
            && terminal !== null && terminal.record !== 'dns_smc_address',
        `resolve(category = 0) returned ok=${cr.ok} address=` +
        `${cr.address ? cr.address.toString() : 'null'}, terminal record classified as ` +
        `"${terminal ? terminal.record : '(no hops)'}", reason ${JSON.stringify(cr.reason)}.\n` +
        `\n` +
        `A non-null address here is the finding in full: a name holder chose two category\n` +
        `ids, and the client we hand integrators read the resulting DICT ROOT as a\n` +
        `dns_smc_address and returned an attacker-influenced address for a category-0\n` +
        `query. The guard is the '${PARSE_RECORD_ADDR_BITS}-bit floor' at wrappers/tonDnsClient.ts:104 —\n` +
        `'if (s.remainingBits < ADDR_BITS) return { kind: "other", address: null }' — added\n` +
        `by R8-9 for poisoned RECORDS. This proves it also covers poisoned DICT ROOTS.`);

    // Leave the fixture in a state a re-run can start from.
    await clearRecords(CAT0);
    const ok = await setAndWait(CAT0, CAT.wallet, walletRecordCell(W1.address),
                                `restore wallet -> wallet 1 on ${CAT0.name}`);
    if (!ok) console.log(`  ⚠ could not restore ${CAT0.name}'s wallet record; the next run clears it anyway.`);
}

// ================================== 11. THE TEP-81 TOTAL-FUNCTION PROPERTY
// LAST on purpose: it is asserted over EVERY dnsresolve this run issued —
// including the walks, the malformed shapes, the ragged slices and the
// category-0 probes above — rather than over a hand-picked subset.
console.log('\n  ── 11. THE TOTAL-FUNCTION PROPERTY, OVER EVERY QUERY THIS RUN MADE ──');
{
    const answered = PROBES.filter(p => p.bits >= 0);
    const over = answered.filter(p => p.bits > p.n);
    const ragged = answered.filter(p => p.bits % 8 !== 0);
    const threw = PROBES.filter(p => p.bits < 0);
    // TF-3 is about contracts that EXIST. A get-method against an account with no
    // code cannot be held to a contract's exit-code discipline — the node reports
    // that however it likes (-13, 11, or a plain transport error), and DNS-7 has
    // already asserted the meaning of that case. Judge only the four addresses
    // this run knows are deployed.
    const DEPLOYED = new Set([COLLECTION, REC.item, BARE.item, CAT0.item].map(eq));
    const badThrow = threw.filter(p =>
        DEPLOYED.has(eq(p.at)) && p.exit !== ERR_BAD_SUBDOMAIN && p.exit !== null && p.exit >= 0);
    console.log(`  ${PROBES.length} dnsresolve calls: ${answered.length} answered, ${threw.length} threw`);
    console.log(`  ${threw.filter(p => !DEPLOYED.has(eq(p.at))).length} of the throws were against ` +
                `an account with no code (the ghost item) and are excluded from TF-3`);
    assert('TF-1', 'resolved_bits <= input bits, for every query this run made',
        over.length === 0,
        over.map(p => `  @${eq(p.at).slice(0, 10)}… ${p.label}: claimed ${p.bits} of ${p.n}`).join('\n') +
        `\nA resolver cannot resolve more of a name than it was given. R14-6 showed this is\n` +
        `not pedantry: query.subarray(bits/8) on an over-claim yields an EMPTY buffer, after\n` +
        `which the query stops shrinking and A -> B -> A runs until maxHops alone stops it.`);
    assert('TF-2', 'resolved_bits % 8 == 0, for every query this run made',
        ragged.length === 0,
        ragged.map(p => `  @${eq(p.at).slice(0, 10)}… ${p.label}: ${p.bits} bits of ${p.n}`).join('\n') +
        `\nA partial resolution that is not a whole number of bytes cannot address the next\n` +
        `hop: the remainder is sliced at bits/8 and the fraction is silently dropped.`);
    assert('TF-3', `the only exit code any dnsresolve threw was ${ERR_BAD_SUBDOMAIN} (or an uninit account)`,
        badThrow.length === 0,
        badThrow.map(p => `  @${eq(p.at).slice(0, 10)}… ${p.label}: exit ${p.exit} — ${p.err}`).join('\n') +
        `\ndnsresolve is meant to be TOTAL over byte-aligned input: every question has an\n` +
        `answer, including "no". The single documented throw is the ragged-slice guard.\n` +
        `Any other exit code is a query shape that crashes a wallet's send screen.`);
}

// ---------------------------------------------------------------- final state
console.log('\n  ── FINAL STATE ──');
for (const c of FIXTURES) {
    const v = await readRecords(c);
    const it = await readItem(c);
    console.log(`  ${c.name}  owner ${short(it.owner)}  recordCount ${v.count}  ` +
                `keys ${showKeys(v)}`);
}
{
    const v = await readRecords(REC);
    assert('END-1', `${REC.name} ends with exactly one wallet record — a re-run starts here`,
        v.ok && v.count === 1 && v.keys.length === 1 && v.keys[0] === CAT.wallet,
        `recordCount ${v.count}, keys ${showKeys(v)}.\n` +
        `Not a protocol defect — it means this run did not finish tidying up, and the next\n` +
        `run's section 2 will clear it anyway. Reported so a surprising baseline is never\n` +
        `mistaken for a contract change.`);
    const b = await readRecords(BARE);
    assert('END-2', `${BARE.name} ends with ZERO records`,
        b.ok && b.count === 0 && b.keys.length === 0,
        `recordCount ${b.count}, keys ${showKeys(b)}`);
}

// ---------------------------------------------------------------- summary
console.log('\n  ══ SUMMARY ══');
const idW = Math.max(8, ...RESULTS.map(r => r.id.length));
for (const r of RESULTS) {
    const mark = r.status === 'PASS' ? '✓' : r.status === 'FAIL' ? '✗' : r.status === 'WARN' ? '⚠' : '·';
    console.log(`  ${mark} ${r.status.padEnd(4)}  ${r.id.padEnd(idW)}  ${r.label}`);
}
const failed = RESULTS.filter(r => r.status === 'FAIL');
const warned = RESULTS.filter(r => r.status === 'WARN');
const skipped = RESULTS.filter(r => r.status === 'SKIP');
console.log(`\n  ${RESULTS.length - failed.length - warned.length - skipped.length} passed · ` +
            `${failed.length} failed · ${warned.length} warned · ${skipped.length} skipped`);
console.log(`  ${PROBES.length} dnsresolve calls made, all held to resolved_bits <= n and % 8 == 0`);

if (failed.length) {
    console.log(`\n  ✗ ${failed.length} check(s) FAILED:`);
    for (const f of failed) console.log(`      ${f.id}  ${f.label}`);
    console.log('');
    process.exit(1);
}
console.log('\n  ✓ every check passed.\n');
