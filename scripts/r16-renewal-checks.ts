/**
 * r16-renewal-checks.ts — RENEWALS, TERM BOUNDS AND MakePermanent, MEASURED ON A
 * REAL NODE.
 *
 *   MNEMONIC="…24 words…" npx tsx scripts/r16-renewal-checks.ts
 *
 * Sibling of scripts/r16-localnet-checks.ts and built to the same rules: a REAL
 * MyLocalTon node rather than @ton/sandbox, every read polled and never taken
 * straight off a send, one mnemonic deriving every wallet it needs, and a
 * check-id ledger that prints a summary table and sets the exit code.
 *
 * Unlike its sibling this script has NO precondition on a prior run of
 * scripts/localnet-name.ts — it registers its own fixture names through the same
 * commit / reveal / attestation flow (factored below, because localnet-name.ts is
 * a top-level script and cannot be imported). Anything already registered to this
 * mnemonic is reused, so the script is re-runnable.
 *
 * ============================================================================
 * WHAT THIS IS FOR
 * ============================================================================
 *
 * Three properties, all of which cost real money when they are wrong:
 *
 *   1. THE QUOTE IS THE PRICE. `priceRenew()` is what every front end shows;
 *      PRICING.md says "never hardcode, call the getter". If the contract charges
 *      anything else, the difference is silently taken from the payer. Measured
 *      here against `traction()`'s totalRevenue, which moves by exactly the fee
 *      the contract booked, and against the payer's own wallet balance.
 *
 *   2. A RENEWAL EXTENDS, IT DOES NOT RESET. ENS semantics: the new term is
 *      `currentExpiry + years`, not `now + years`. Renew a name with 11 months
 *      left under the wrong rule and the holder pays a year to gain one month.
 *      Proved by renewing twice and asserting the CUMULATIVE total.
 *
 *   3. A REFUSAL RETURNS THE MONEY. R8-12 / R10-1 / R13-2 / R14B1-1 converted
 *      every paid handler from `throw` to `refundAndStop`, because on TVM a throw
 *      returns the value ONLY if the SENDER set the bounce flag, and real wallets
 *      strip it. "Refused" and "refused but kept the payment" are different
 *      outcomes, and several findings in this repo's audit history live exactly
 *      there — MakePermanent alone once kept 1000.1136 GRAM on all six of its
 *      guards.
 *
 * SO EVERY REFUSAL PROBE BELOW IS SENT **NON-BOUNCEABLE** ON PURPOSE.
 * ------------------------------------------------------------------
 * With `bounce: true` a handler that THROWS also returns the money, which masks
 * exactly the defect refundAndStop exists to prevent. Non-bounceable is what
 * OpenMask was verified doing live (R8-12), so it is the shape that tells the
 * truth: money that comes back came back because the CONTRACT sent it back.
 * `BOUNCEABLE_REFUSALS=1` flips this for an A/B comparison.
 *
 * ============================================================================
 * NOT TESTABLE HERE — EXPLICITLY OUT OF SCOPE, WITH THE REASON
 * ============================================================================
 *
 * MyLocalTon exposes NO clock control. There is no `blockchain.now = …`, no
 * warp, no fast-forward: the node's clock is the wall clock. The shortest term
 * this registrar will issue is ONE YEAR (`MAX_YEARS`/`numYears >= 1`, and
 * `AdminImport` — the only op that can set an arbitrary `expiresAt` — refuses a
 * term in the past, V7-17b/ERR_IMPORT_TERM_PAST 455). GRACE is a further 90 days.
 *
 * Therefore anything that needs a name to be AT or PAST its expiry, or inside
 * grace, cannot be reached on this stack without waiting a real year or hand-
 * doctoring a deployment. Those checks are reported as SKIP with this reason
 * rather than quietly omitted — see the OOS-* rows in the summary. They are:
 *
 *   OOS-1  RenewName inside grace still succeeds and un-lapses the name
 *   OOS-2  RenewName past expiry+GRACE  -> ERR_NAME_EXPIRED (408), refunded
 *   OOS-3  MakePermanent past expiry+GRACE -> ERR_NAME_EXPIRED (408), refunded
 *   OOS-4  R12-1-FIX: a renewal landing in the LAST SECONDS of grace must not
 *          cost the paying holder their records
 *   OOS-5  R16-2: the MISMATCHED-nonce branch of the item's wipe condition
 *   OOS-6  the item's own isWithinGrace() boundary at expiresAt + GRACE exactly
 *
 * Run those in @ton/sandbox, where the clock is writable. This script proves the
 * half a real holder hits, on the chain they hit it on.
 *
 * ============================================================================
 * THE CHECKS
 * ============================================================================
 *   BASE-1..3    fixtures exist, are owned by wallet 1, item and registry agree
 *                on owner and syncNonce, and the main name carries a record
 *   PRICE-1..6   priceRenew matches the immutable table, is FLAT per year, is
 *                domain-guarded (R10-3), and IS what the contract charges —
 *                measured against traction()'s totalRevenue and the payer's balance
 *   REN-1..6     +1y advances by exactly 31536000, the item follows, syncNonce
 *                and recordCount unchanged, totalRenewals +1
 *   CUM-1..2     a SECOND +1y lands at ORIGINAL + 2 years, not at now + 1 year
 *                (ENS: a renewal extends from the CURRENT expiry)
 *   TRI-1..6     +3y in one call is exactly 3 years and exactly 3x the rate
 *   PERMLESS-1..6 a STRANGER renews someone else's name: the term extends,
 *                ownership does NOT move, and only the stranger pays. This is what
 *                stops a name sitting in a marketplace escrow from lapsing.
 *   TERM-1..5    a renewal up to EXACTLY MAX_TOTAL_TERM is accepted
 *   OVER-1..3    one year past it -> ERR_TERM_TOO_LONG (448), refunded, inert
 *   YEARS-1..6   numYears 0 and numYears > MAX_YEARS -> 404, refunded, inert
 *   FUND-1..3    a renewal funded at the quote but not the ops budget -> 406
 *   MISS-1..3    renewing an unregistered name -> 407, and it is not created
 *   MP-1..18     MakePermanent: under-funded -> 406; happy path -> 0xFFFFFFFF on
 *                both sides with records intact, nonce unchanged, isWithinGrace
 *                true and staying true, and the name still resolving; twice -> 442;
 *                RenewName afterwards -> 442. All refunds measured.
 *   OOS-1..6     the clock-dependent checks above, skipped with their reason
 *
 * Exit code is non-zero if any check FAILs. WARN and SKIP never fail the run.
 *
 * ============================================================================
 * MONEY
 * ============================================================================
 * MakePermanent is the largest single payment in the contract — 1,000 GRAM at
 * the shipping config (`permanentPrice()`), and this script sends it up to three
 * times (once under-funded and refunded, once for real, once refused as already
 * permanent and refunded). Wallet 1 therefore needs roughly
 *
 *     2 x permanentPrice  +  ~25 GRAM of fixtures, renewals and gas
 *
 * The exact number is computed from the chain and printed before anything is
 * spent; if the wallet is short the script tops it up from the MyLocalTon faucet
 * and, failing that, dies with the precise scripts/fund-localnet.ts command.
 *
 * ============================================================================
 * ENV
 * ============================================================================
 *   MNEMONIC        24 words. REQUIRED. Wallet 1 = holder, and (for the
 *                   MakePermanent section) must also be the registrar's admin.
 *   TON_ENDPOINT    default: the endpoint recorded in deploy-localnet.json
 *   TON_API_KEY     optional
 *   OUT             deploy summary to read. Default deploy-localnet.json
 *   SIGNER_SEED     hex seed of the attestation signer. Default: the one recorded
 *                   in the deploy summary.
 *   WALLET_VERSION  v4 (default) or v5 — wallet 1 only.
 *   W2_WALLET_ID    subwallet id for the STRANGER wallet. Default 698983193.
 *                   Derived from the SAME mnemonic, so it needs no new secret and
 *                   lands at a deterministic address. Deliberately NOT the
 *                   698983192 that r16-localnet-checks.ts uses for its wallet 2,
 *                   so the two suites cannot collide on seqno or on funds.
 *   NAME_MAIN       fixture for PRICE/REN/PERMLESS/YEARS/FUND. Default 🍕🎸🐙🧪🪁🛶
 *   NAME_TRIPLE     fixture for the 3-years-in-one-call checks. Default 🦩🪗🧿🛸🎳🪘
 *   NAME_TERM       fixture for the MAX_TOTAL_TERM bound. Default 🥁🪺🦕🧶🪃🛷
 *   NAME_SINGLE     1-emoji fixture for MakePermanent. Default 🦭
 *                   MakePermanent is SINGLES-ONLY (ERR_PERMANENT_SINGLES_ONLY
 *                   443) and singles are never publicly registrable
 *                   (ERR_SINGLE_LOCKED 427), so this one is AdminMinted — which
 *                   is why wallet 1 has to be the admin for that section.
 *   NAME_MISSING    a name that must NOT be registered, for the 407 probe.
 *                   Default 🪝
 *   BOUNCEABLE_REFUSALS=1   send refusal probes bounceable (see above).
 *   SKIP_PERMANENT=1        skip the whole MakePermanent section (saves ~2,000
 *                           GRAM of wallet float).
 *   FUND_AMOUNT     minimum faucet top-up. Default 25.
 *
 * TWO OF THESE MUST NEVER RUN AT ONCE against one mnemonic — both wallets are
 * derived from it and a concurrent run collides on seqno. Every send below polls
 * the seqno of the wallet that actually sent it.
 */
import { readFileSync, existsSync } from 'node:fs';
import {
    Address, Cell, beginCell, internal, toNano, fromNano, SendMode,
    type MessageRelaxed, type TupleItem, type TupleReader,
} from '@ton/core';
import { TonClient, WalletContractV3R2, WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed } from '@ton/crypto';
import {
    regNameHash, renewV2Body, makePermanentBody, commitBody, commitmentHash, revealBody,
    adminMintBody, signAttestationV2, uriSuffixCell, ATT_PURPOSE,
    RENEWAL_PRICES, TIER_NAMES, DEFAULT_PERMANENT_PRICE,
    // R25-4 moved the AdoptItem floor 0.1 -> 0.52. Imported rather than typed as a
    // literal so the remedy text below cannot drift from the wrapper again.
    ADOPT_ITEM_MIN_VALUE,
} from '../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { itemAddress, itemSetRecordBody } from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';

// ================================================================= constants
// MIRRORED FROM contracts/emoji_registrar_v4.tolk. Read, not guessed — every
// line reference below was checked against the source in this repo. Anything the
// chain exposes as a getter is read from the chain instead and these are only the
// cross-check; anything it does not expose (the ops budget) is recomputed here
// from the same inputs the contract uses.
const YEAR = 31536000;                     // :67   const YEAR
const GRACE = 7776000;                     // :68   const GRACE (90 days)
const MAX_YEARS = 5;                       // :69   const MAX_YEARS
const MAX_TOTAL_TERM = 315360000;          // :73   const MAX_TOTAL_TERM (10 years)
const PERMANENT_EXPIRY = 0xffffffff;       // :155  const PERMANENT_EXPIRY
const BPS_DENOM = 10000n;                  // :208  const BPS_DENOM

const ERR_NOT_ADMIN = 401;                 // :364
const ERR_BAD_YEARS = 404;                 // :366
const ERR_INSUFFICIENT_PAYMENT = 406;      // :368
const ERR_NAME_NOT_FOUND = 407;            // :369
const ERR_NAME_EXPIRED = 408;              // :370
const ERR_NOT_NAME_OWNER = 409;            // :390
const ERR_ALREADY_PERMANENT = 442;         // :391
const ERR_PERMANENT_SINGLES_ONLY = 443;    // :392
const ERR_SINGLE_LOCKED = 427;             // :396
const ERR_TERM_TOO_LONG = 448;             // :408

/** RejectedRefund's opcode — the body a refundAndStop carries back. :1982 */
const OP_REJECTED_REFUND = 0x7e3a11c5;
/** refundExcess only pays out above this, so a tiny excess is legitimately kept. :491 */
const REFUND_DUST = 10000000n;             // 0.01 GRAM

// The RenewName / MakePermanent ops budget. IDENTICAL EXPRESSION IN BOTH:
//     var opsR = 20000000 + MAX_PARTNERS * 2000000 + countResolvers(...) * SYNC_VALUE
//     if (cfg.nftCollection != null) { opsR += EXPIRY_VALUE }
// (:4140-4142 for RenewName, :5162-5164 for MakePermanent). Not exposed by any
// getter — registerOpsBudget() is the REGISTRATION budget and includes
// MINT_VALUE_FUNDED plus a per-byte compute term, so it is the wrong number here.
//
// R25-4 DELETED `MINT_VALUE` (0.08) OUTRIGHT: `sendMint` sends
// `MINT_VALUE_FUNDED` (0.5, :785) on every path, so an AdoptItem-repaired item is
// funded like a front-door one. That raises `registerOpsBudget()` by 0.42 and
// leaves everything below UNCHANGED — renewal and MakePermanent push a term, they
// do not mint — which is exactly why this block reads the renewal expression
// rather than the getter. The values themselves are re-verified against the
// contract at the lines noted.
const OPS_FLAT = 20000000n;                // :4140
const MAX_PARTNERS = 4n;                   // :488
const PARTNER_FWD = 2000000n;              // :4140 (MAX_PARTNERS * 2000000)
const SYNC_VALUE = 12000000n;              // :809
const EXPIRY_VALUE = 50000000n;            // :810

/**
 * What docs/FRONTEND_TOUCHPOINTS.md:57 tells integrators the renewal ops budget is:
 *     priceRenew(count, years) + 0.25 GRAM + 0.04 x (resolverCount() - 1)
 * Kept here only so FUND-1 can report the documented figure next to the real one.
 */
const DOC_RENEW_OPS_BASE = toNano('0.25');
const DOC_RENEW_OPS_PER_RESOLVER = toNano('0.04');

/** What a refusal may cost the sender and still count as "the money came back". */
const REFUND_TOLERANCE = toNano('0.2');
/** Slack over cost+ops before a happy-path renewal counts as over-charging. */
const CHARGE_TOLERANCE = toNano('0.25');

// ---------------------------------------------------------------- plumbing
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const uq = (a: Address) => a.toString({ bounceable: false, urlSafe: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const die = (m: string): never => { console.error('\n  ✗ ' + m + '\n'); process.exit(1); };
const short = (a: Address | null) => (a ? eq(a).slice(0, 10) + '…' : '(none)');
const ton = (v: bigint) => `${fromNano(v)} TON`;
const ts = (t: number) =>
    t === 0 ? '0 (unset)'
  : t === PERMANENT_EXPIRY ? `${t} (0xFFFFFFFF — PERMANENT_EXPIRY)`
  : `${t}  ${new Date(t * 1000).toISOString()}`;
const yrs = (s: number) => `${(s / YEAR).toFixed(4)}y`;

/** Pull a TVM exit code out of whatever the HTTP client wrapped it in. */
function exitOf(e: any): number | null {
    const m = /exit_code[":\s]*(-?\d+)/.exec(e?.message ?? String(e));
    return m ? Number(m[1]) : null;
}
function why(e: any): string {
    const c = exitOf(e);
    return c === null ? (e?.message ?? String(e)) : `exit ${c}`;
}

/** Distinct per-probe so a refund can be matched to the message that caused it. */
let QID = BigInt(Math.floor(Date.now() / 1000)) * 1000n;
const qid = (): bigint => { QID += 1n; return QID; };

// ---------------------------------------------------------------- the ledger
type Status = 'PASS' | 'FAIL' | 'WARN' | 'SKIP';
interface Result { id: string; label: string; status: Status; detail: string }
const RESULTS: Result[] = [];

function say(id: string, label: string, status: Status, detail = '') {
    RESULTS.push({ id, label, status, detail });
    const mark = status === 'PASS' ? '✓' : status === 'FAIL' ? '✗' : status === 'WARN' ? '⚠' : '·';
    console.log(`  ${mark} ${status.padEnd(4)} ${id.padEnd(12)} ${label}`);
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

const FUND_AMOUNT = process.env.FUND_AMOUNT ?? '25';
try { toNano(FUND_AMOUNT); } catch { die(`FUND_AMOUNT is not a TON amount: "${FUND_AMOUNT}"`); }
const W2_WALLET_ID = Number(process.env.W2_WALLET_ID ?? 698983193);
if (!Number.isInteger(W2_WALLET_ID) || W2_WALLET_ID < 0 || W2_WALLET_ID > 0xffffffff)
    die(`W2_WALLET_ID must be a uint32; got "${process.env.W2_WALLET_ID}"`);
const REFUSAL_BOUNCE = process.env.BOUNCEABLE_REFUSALS === '1';
const SKIP_PERMANENT = process.env.SKIP_PERMANENT === '1';

const words = (process.env.MNEMONIC ?? '').trim().split(/\s+/).filter(Boolean);
if (words.length !== 24) die(`MNEMONIC (24 words) is required; got ${words.length}`);

if (!existsSync('build/emoji_nft_item.boc.b64'))
    die('build/emoji_nft_item.boc.b64 missing — run: npm run build\n' +
        '    The item ADDRESS is derived from its code, so this file is not optional.');

const SIGNER_SEED_HEX = process.env.SIGNER_SEED ?? D.signerSeed;
if (!SIGNER_SEED_HEX)
    die(`no signer seed. ${DEP} carries no signerSeed and SIGNER_SEED is unset.\n` +
        `    Every issuance path needs a signed attestation, so the fixture names\n` +
        `    cannot be registered without it. Re-run scripts/deploy-localnet.ts, or\n` +
        `    pass SIGNER_SEED=<64 hex chars>.`);

// ---------------------------------------------------------------- the names
interface NameCtx {
    key: string;          // human label used in output
    input: string;        // what the operator asked for
    name: string;         // canonical form
    units: number;        // emoji count -> pricing tier
    hash: bigint;
    item: Address;
    content: Cell;        // the URI suffix cell the attestation commits to
    bytes: number;
}

function ctxOf(key: string, input: string, expectUnits?: number): NameCtx {
    const n = normalizeEmojiName(input);
    if (!n.ok)
        die(`${key}: "${input}" is not a registrable name — reason: ${n.reason}` +
            (n.suggestion ? `\n    try instead: ${n.suggestion}` : '') +
            `\n    Override it: ${key}="<other emoji name>"`);
    if (expectUnits !== undefined && n.emojiCount !== expectUnits)
        die(`${key}: "${n.canonical}" segments to ${n.emojiCount} emoji, but this fixture must be ` +
            `${expectUnits}.\n    Pick another and pass ${key}="…".`);
    return {
        key, input, name: n.canonical, units: n.emojiCount, hash: regNameHash(n.canonical),
        item: null as any, content: uriSuffixCell(n.canonical),
        bytes: Buffer.from(n.canonical, 'utf8').length,
    };
}

const MAIN   = ctxOf('NAME_MAIN',    process.env.NAME_MAIN    ?? '🍕🎸🐙🧪🪁🛶');
const TRIPLE = ctxOf('NAME_TRIPLE',  process.env.NAME_TRIPLE  ?? '🦩🪗🧿🛸🎳🪘');
const TERM   = ctxOf('NAME_TERM',    process.env.NAME_TERM    ?? '🥁🪺🦕🧶🪃🛷');
const SINGLE = ctxOf('NAME_SINGLE',  process.env.NAME_SINGLE  ?? '🦭', 1);
const MISSING= ctxOf('NAME_MISSING', process.env.NAME_MISSING ?? '🪝');

for (const c of [MAIN, TRIPLE, TERM]) {
    if (c.units < 2)
        die(`${c.key} is a SINGLE (${c.units} emoji). Singles are auction/AdminMint only —\n` +
            `    Reveal refuses them with ERR_SINGLE_LOCKED (${ERR_SINGLE_LOCKED}). Pick a 2..7 emoji name.`);
}
const ALL_NAMES = [MAIN, TRIPLE, TERM, SINGLE, MISSING];
const dupe = ALL_NAMES.find((a, i) => ALL_NAMES.findIndex(b => b.hash === a.hash) !== i);
if (dupe) die(`the same name "${dupe.name}" is used for two fixtures. Each must be distinct.`);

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
// mnemonic, basechain V4 by construction.
const w2contract = WalletContractV4.create({
    workchain: 0, publicKey: kp.publicKey, walletId: W2_WALLET_ID,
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
        `    W2_WALLET_ID=${W2_WALLET_ID} collides with wallet 1's. Pick another.`);

let REGISTRAR: Address, COLLECTION: Address;
try {
    REGISTRAR = Address.parse(D.registrar);
    COLLECTION = Address.parse(D.collection);
} catch (e: any) { die(`${DEP} holds an unparseable address — ${e?.message ?? e}`); }

const ITEM_CODE = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8'));
for (const c of ALL_NAMES) c.item = itemAddress(ITEM_CODE, c.hash, COLLECTION);

console.log(`\n  ══ R16 RENEWAL / TERM / PERMANENCE CHECKS ══`);
console.log(`  endpoint    ${BASE}`);
console.log(`  registrar   ${eq(REGISTRAR)}`);
console.log(`  collection  ${eq(COLLECTION)}`);
console.log(`  wallet 1    ${eq(W1.address)}   (${process.env.WALLET_VERSION ?? 'v4'}) — holder + admin`);
console.log(`  stranger    ${eq(W2.address)}   (v4, walletId ${W2_WALLET_ID})`);
console.log(`  fixtures`);
for (const c of [MAIN, TRIPLE, TERM, SINGLE]) {
    console.log(`    ${c.key.padEnd(12)} ${c.name}   ${c.units} emoji — ` +
                `${TIER_NAMES[c.units] ?? '?'}, ${c.bytes} bytes`);
    console.log(`    ${''.padEnd(12)} item ${eq(c.item)}`);
}
console.log(`    NAME_MISSING ${MISSING.name}   (must NOT be registered — the 407 probe)`);
console.log(`  refusals    sent ${REFUSAL_BOUNCE ? 'BOUNCEABLE (BOUNCEABLE_REFUSALS=1)'
                               : 'NON-BOUNCEABLE — so a refund proves the CONTRACT sent it'}`);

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
                        tries = 40, gapMs = 3000): Promise<{ hit: boolean; last: T }> {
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

interface RegView {
    ok: boolean; exists: boolean; owner: Address | null; expiresAt: number;
    syncNonce: number; emojiCount: number; permanent: boolean; err: string;
}
async function readReg(c: NameCtx): Promise<RegView> {
    const out: RegView = {
        ok: false, exists: false, owner: null, expiresAt: 0, syncNonce: 0,
        emojiCount: 0, permanent: false, err: '',
    };
    const isReg = await gm(REGISTRAR, 'isRegistered', [intArg(c.hash)]);
    if (!isReg.ok) { out.err = `isRegistered: ${isReg.err}`; return out; }
    try { out.exists = isReg.stack!.readBoolean(); }
    catch (e: any) { out.err = `isRegistered stack — ${e?.message ?? e}`; return out; }
    if (!out.exists) { out.ok = true; return out; }

    const o = await gm(REGISTRAR, 'ownerOf', [intArg(c.hash)]);
    if (!o.ok) { out.err = `ownerOf: ${o.err}`; return out; }
    try { out.owner = o.stack!.readAddress(); }
    catch (e: any) { out.err = `ownerOf returned an unreadable stack — ${e?.message ?? e}`; return out; }

    for (const [m, set] of [
        ['expiryOf', (n: number) => { out.expiresAt = n; }],
        ['syncNonceOf', (n: number) => { out.syncNonce = n; }],
        ['emojiCountOf', (n: number) => { out.emojiCount = n; }],
    ] as [string, (n: number) => void][]) {
        const r = await gm(REGISTRAR, m, [intArg(c.hash)]);
        if (!r.ok) { out.err = `${m}: ${r.err}`; return out; }
        try { set(r.stack!.readNumber()); }
        catch (e: any) { out.err = `${m} stack — ${e?.message ?? e}`; return out; }
    }
    const p = await gm(REGISTRAR, 'isPermanent', [intArg(c.hash)]);
    if (p.ok) { try { out.permanent = p.stack!.readBoolean(); } catch { /* leave false */ } }
    out.ok = true;
    return out;
}

interface ItemView {
    ok: boolean; deployed: boolean; owner: Address | null; expiresAt: number;
    isReserved: boolean; withinGrace: boolean; emojiCount: number; syncNonce: number;
    recordCount: number; hasRecords: boolean; index: bigint; err: string;
}
async function readItem(c: NameCtx): Promise<ItemView> {
    const out: ItemView = {
        ok: false, deployed: false, owner: null, expiresAt: 0, isReserved: false,
        withinGrace: false, emojiCount: 0, syncNonce: 0, recordCount: 0,
        hasRecords: false, index: 0n, err: '',
    };
    // get_name_data(): (index:uint256, owner:address?, expiresAt, emojiCount, isReserved)
    const d = await gm(c.item, 'get_name_data');
    if (!d.ok) { out.err = `get_name_data: ${d.err}`; return out; }
    try {
        out.index = d.stack!.readBigNumber();     // uint256 — NOT readNumber
        out.owner = d.stack!.readAddressOpt();
        out.expiresAt = d.stack!.readNumber();
        out.emojiCount = d.stack!.readNumber();
        out.isReserved = d.stack!.readBoolean();
    } catch (e: any) {
        out.err = `get_name_data stack shape changed — ${e?.message ?? e}`;
        return out;
    }
    out.deployed = out.owner !== null;
    // get_name_record(): (expiresAt:uint32, isReserved:bool, isWithinGrace:bool)
    const n = await gm(c.item, 'get_name_record');
    if (!n.ok) { out.err = `get_name_record: ${n.err}`; return out; }
    try { n.stack!.readNumber(); n.stack!.readBoolean(); out.withinGrace = n.stack!.readBoolean(); }
    catch (e: any) { out.err = `get_name_record stack shape changed — ${e?.message ?? e}`; return out; }
    // get_tier(): (emojiCount, syncNonce)
    const t = await gm(c.item, 'get_tier');
    if (!t.ok) { out.err = `get_tier: ${t.err}`; return out; }
    try { t.stack!.readNumber(); out.syncNonce = t.stack!.readNumber(); }
    catch (e: any) { out.err = `get_tier stack shape changed — ${e?.message ?? e}`; return out; }
    // get_records(): (recordCount, records:cell?)
    const r = await gm(c.item, 'get_records');
    if (!r.ok) { out.err = `get_records: ${r.err}`; return out; }
    try { out.recordCount = r.stack!.readNumber(); out.hasRecords = r.stack!.readCellOpt() !== null; }
    catch (e: any) { out.err = `get_records stack shape changed — ${e?.message ?? e}`; return out; }
    out.ok = true;
    return out;
}

/** Does the item itself hold a `wallet` record right now? */
async function itemHasWalletRecord(c: NameCtx): Promise<boolean> {
    const self = beginCell().storeBuffer(Buffer.from([0])).endCell();   // the self byte
    const r = await gm(c.item, 'dnsresolve', [sliceArg(self), intArg(CATEGORY_WALLET)]);
    if (!r.ok) return false;
    try { r.stack!.readNumber(); return r.stack!.readCellOpt() !== null; }
    catch { return false; }
}

/** traction(): (totalRevenue, totalNames, totalRegistrations, totalRenewals) */
interface Traction { ok: boolean; revenue: bigint; names: number; regs: number; renewals: number; err: string }
async function readTraction(): Promise<Traction> {
    const out: Traction = { ok: false, revenue: 0n, names: 0, regs: 0, renewals: 0, err: '' };
    const r = await gm(REGISTRAR, 'traction');
    if (!r.ok) { out.err = r.err; return out; }
    try {
        out.revenue = r.stack!.readBigNumber();
        out.names = r.stack!.readNumber();
        out.regs = r.stack!.readNumber();
        out.renewals = r.stack!.readNumber();
        out.ok = true;
    } catch (e: any) { out.err = `traction stack shape changed — ${e?.message ?? e}`; }
    return out;
}

/**
 * The CHAIN's clock, not this machine's. Every term bound the contract enforces
 * is `newExpiry > blockchain.now() + MAX_TOTAL_TERM`, so a headroom calculation
 * made against a skewed local clock decides the wrong thing. The registrar has
 * transactions by construction (it was deployed), and every transaction carries
 * the block time it ran in.
 */
async function chainNow(): Promise<number> {
    try {
        const txs = await client.getTransactions(REGISTRAR, { limit: 1 });
        if (txs.length && txs[0].now) return txs[0].now;
    } catch { /* fall through */ }
    return Math.floor(Date.now() / 1000);
}

/** Poll until the balance stops moving — a refund lands AFTER the seqno bump. */
async function settledBalance(a: Address, gapMs = 4000, tries = 15): Promise<bigint> {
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

// ------------------------------------------------- what came back, and why
type InboundKind = 'refund' | 'bounce' | 'none' | 'unreadable';
interface Inbound { kind: InboundKind; reason: number | null; note: string }

/**
 * Find the registrar's answer to one probe on the sender's account.
 *
 * `refundAndStop` sends `RejectedRefund { queryId, reason }` (opcode 0x7e3a11c5,
 * :1982) with CARRY_ALL_REMAINING_MESSAGE_VALUE. A handler that THREW instead
 * produces a BOUNCED message — which returns the money too, but only because
 * this script set the bounce flag, and that is the whole point of R8-12. The two
 * are reported separately.
 */
async function inboundFor(actor: Actor, sinceLt: bigint, wantQid: bigint): Promise<Inbound> {
    let txs: any[];
    try { txs = await client.getTransactions(actor.address, { limit: 30 }); }
    catch (e: any) {
        return { kind: 'unreadable', reason: null,
                 note: `getTransactions(${eq(actor.address)}) failed — ${e?.message ?? e}` };
    }
    let sawBounce = false;
    for (const tx of txs) {
        try {
            if (tx.lt <= sinceLt) continue;
            const m = tx.inMessage;
            if (!m || m.info?.type !== 'internal') continue;
            if (!m.info.src || !m.info.src.equals(REGISTRAR)) continue;
            const s = m.body.beginParse();
            if (m.info.bounced) {
                // 0xFFFFFFFF then as much of the original body as fits.
                if (s.remainingBits < 32) continue;
                if (s.loadUint(32) !== 0xffffffff) continue;
                let op = -1, q = -1n;
                if (s.remainingBits >= 32) op = s.loadUint(32);
                if (s.remainingBits >= 64) q = s.loadUintBig(64);
                if (q === wantQid || q === -1n) {
                    sawBounce = true;
                    return { kind: 'bounce', reason: null,
                             note: `BOUNCED (op 0x${op < 0 ? '?' : op.toString(16)}). The handler THREW ` +
                                   `rather than refunding: the money came back only because this probe ` +
                                   `set the bounce flag. A wallet that strips it — OpenMask was verified ` +
                                   `doing exactly that, R8-12 — loses the payment.` };
                }
                continue;
            }
            if (s.remainingBits < 32 + 64 + 32) continue;
            if (s.loadUint(32) !== OP_REJECTED_REFUND) continue;
            const q = s.loadUintBig(64);
            const reason = s.loadUint(32);
            if (q !== wantQid) continue;
            return { kind: 'refund', reason, note: '' };
        } catch { continue; }
    }
    return { kind: sawBounce ? 'bounce' : 'none', reason: null,
             note: `no RejectedRefund with queryId ${wantQid} from ${eq(REGISTRAR)} in the last ` +
                   `30 transactions of ${eq(actor.address)}` };
}

/** The wallet's newest transaction lt, so the scan above can ignore history. */
async function latestLt(a: Address): Promise<bigint> {
    try {
        const txs = await client.getTransactions(a, { limit: 1 });
        return txs.length ? txs[0].lt : 0n;
    } catch { return 0n; }
}

// ---------------------------------------------------------------- the walk
const NEXT = 0xba93, SMC = 0x9fd3;
const Z = Buffer.from([0]);
const showQ = (b: Buffer) => JSON.stringify(b.toString('latin1')).replace(/\\u0000/g, '\\0');

type WalkStatus = 'RESOLVED' | 'EMPTY' | 'NOTFOUND' | 'THREW' | 'PARTIAL' | 'OVERCLAIM' | 'HOPLIMIT';
interface WalkOutcome { status: WalkStatus; addr: Address | null; detail: string }

async function ask(at: Address, bytes: Buffer) {
    try {
        const r = await client.runMethod(at, 'dnsresolve', [
            sliceArg(beginCell().storeBuffer(bytes).endCell()), intArg(CATEGORY_WALLET)]);
        const bits = r.stack.readNumber();
        const c = r.stack.readCellOpt();
        let tag = 0; let addr: Address | null = null;
        if (c) {
            const p = c.beginParse();
            if (p.remainingBits >= 16) tag = p.loadUint(16);
            if (p.remainingBits >= 267) addr = p.loadAddress();
        }
        return { bits, tag, addr, err: '' };
    } catch (e: any) {
        return { bits: -1, tag: 0, addr: null as Address | null, err: why(e) };
    }
}

/** MODEL C — the shape a `.ton` domain-item parent (emojiverse.ton) produces:
 *  the separator is consumed upstream and the label arrives BARE. This is the
 *  production shape, so it is the one worth walking here. */
async function walkC(c: NameCtx, title: string): Promise<WalkOutcome> {
    const query = Buffer.concat([Buffer.from(c.name, 'utf8'), Z]);
    console.log(`\n  ${title}`);
    console.log(`     query  ${showQ(query)}   from ${eq(COLLECTION)}`);
    let at = COLLECTION, rest = query;
    for (let hop = 1; hop <= 6; hop++) {
        const r = await ask(at, rest);
        const name = r.tag === NEXT ? 'next_resolver'
                   : r.tag === SMC ? 'smc_address'
                   : r.tag ? '0x' + r.tag.toString(16) : '(none)';
        console.log(`     hop ${hop}  @${eq(at).slice(0, 8)}…  bits=${r.bits}  ${name}  ` +
                    `${r.addr ? eq(r.addr) : r.err}`);
        if (r.bits < 0) return { status: 'THREW', addr: null, detail: `hop ${hop} @${eq(at)}: ${r.err}` };
        if (r.bits === 0) return { status: 'NOTFOUND', addr: null, detail: `hop ${hop} @${eq(at)} returned 0 resolved bits` };
        if (r.bits > rest.length * 8)
            return { status: 'OVERCLAIM', addr: null,
                     detail: `hop ${hop} claimed ${r.bits} bits of a ${rest.length * 8}-bit query` };
        if (r.bits === rest.length * 8) {
            if (r.tag === SMC && r.addr) return { status: 'RESOLVED', addr: r.addr, detail: '' };
            return { status: 'EMPTY', addr: null,
                     detail: `hop ${hop} @${eq(at)} is terminal but carries no smc_address ` +
                             `(tag ${name}) — the name exists and points nowhere` };
        }
        if (r.tag !== NEXT || !r.addr)
            return { status: 'PARTIAL', addr: null,
                     detail: `hop ${hop} consumed ${r.bits}/${rest.length * 8} bits with no next_resolver` };
        if (r.bits % 8 !== 0)
            return { status: 'PARTIAL', addr: null,
                     detail: `hop ${hop} @${eq(at)} consumed ${r.bits} bits, which is not a whole ` +
                             `number of bytes — TEP-81 subdomains are byte-aligned and the next ` +
                             `hop cannot be addressed` };
        rest = rest.subarray(r.bits / 8);
        at = r.addr;
    }
    return { status: 'HOPLIMIT', addr: null, detail: 'more than 6 hops' };
}

// ---------------------------------------------------------------- the faucet
// mylocalton-docker's predefined MASTERCHAIN faucet — V3R2, walletId 42. These
// keys are published in that project's README, so they are public by
// construction. LOCALNET ONLY; never point this at testnet or mainnet.
// (Measured there: only the masterchain pair is funded at genesis, both
// basechain wallets sit at exactly 0. See scripts/fund-localnet.ts.)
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
            messages: [internal({ to, value: amount, bounce: false, body: 'r16 renewal checks funding' })],
        });
        for (let i = 0; i < 40; i++) { await sleep(1500); if (await opened.getSeqno() > seqno) break; }
    } catch (e: any) {
        console.log(`     ⚠ the faucet transfer failed — ${e?.message ?? e}`);
        return false;
    }
    const got = await until(`${label} to be funded`, () => client.getBalance(to),
                            b => b > before, 60, 1500);
    if (!got.hit) {
        console.log(`     ⚠ the funding transfer did not land within 90s. Are blocks advancing?`);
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
    console.log(`     ${actor.label} balance ${ton(bal)} (floor ${ton(floor)})`);
    if (bal >= floor) return true;
    // Ask for whatever actually clears the floor, not a fixed handout — the
    // MakePermanent floor alone is ~2,000 GRAM and FUND_AMOUNT's default would
    // leave it short, with the failure surfacing much later and less legibly.
    const want = floor - bal + toNano('2');
    const amount = want > toNano(FUND_AMOUNT) ? want : toNano(FUND_AMOUNT);
    console.log(`     below the floor — topping up from the localnet faucet`);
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

try {
    const mc = await client.getMasterchainInfo();
    console.log(`  ✓ node reachable, masterchain seqno ${mc.latestSeqno}`);
} catch (e: any) {
    die(`cannot reach ${BASE} — ${e?.message ?? e}\n` +
        `    Is the node up and are blocks advancing?\n` +
        `        curl ${BASE}/getMasterchainInfo\n` +
        `        docker ps`);
}

// --- the registrar's own configuration, read rather than assumed -------------
const chainVersion = await num(REGISTRAR, 'version');
if (chainVersion === null)
    die(`the registrar at ${eq(REGISTRAR)} does not answer version().\n` +
        `    Either ${DEP} names the wrong address or nothing is deployed there.`);
console.log(`  ✓ registrar answers, version ${chainVersion}`);

const chainMaxTerm = await num(REGISTRAR, 'maxTotalTerm');
if (chainMaxTerm !== null && chainMaxTerm !== MAX_TOTAL_TERM) {
    console.log(`  ⚠ maxTotalTerm() is ${chainMaxTerm}, but this script mirrors ${MAX_TOTAL_TERM}`);
    console.log(`    from contracts/emoji_registrar_v4.tolk:73. The TERM-* checks below compute`);
    console.log(`    their headroom from the CHAIN's value, so they stay correct, but the two`);
    console.log(`    sources have drifted and one of them is stale.`);
}
const MAX_TERM = chainMaxTerm ?? MAX_TOTAL_TERM;

let RESOLVER_COUNT = await num(REGISTRAR, 'resolverCount');
if (RESOLVER_COUNT === null) {
    console.log('  ⚠ resolverCount() unreadable — assuming 0 (the R12 shipping config).');
    console.log('    If resolvers ARE configured the ops budget below is under-stated and the');
    console.log('    under-funded probes may refuse for the right reason by accident.');
    RESOLVER_COUNT = 0;
}
const ncr = await gm(REGISTRAR, 'nftCollection');
let WIRED_COLLECTION: Address | null = null;
let COLLECTION_KNOWN = false;
if (ncr.ok) {
    COLLECTION_KNOWN = true;
    try { WIRED_COLLECTION = ncr.stack!.readAddressOpt(); } catch { COLLECTION_KNOWN = false; }
}
if (!COLLECTION_KNOWN) {
    console.log(`  ⚠ could not read nftCollection() (${ncr.err}) — assuming it IS wired.`);
} else if (WIRED_COLLECTION === null) {
    console.log('  ⚠ the registrar has NO nftCollection set. Renewals will not push the new');
    console.log('    term to the item at all, so every "the item followed" check will FAIL for');
    console.log('    a wiring reason rather than a relay reason. R24-4: send setNftCollectionBody');
    console.log('    (stages) then announceMinterBody() to the collection (promotes).');
} else if (!WIRED_COLLECTION.equals(COLLECTION)) {
    console.log(`  ⚠ the registrar's nftCollection is ${eq(WIRED_COLLECTION)}`);
    console.log(`    but ${DEP} names ${eq(COLLECTION)} — every item address above is derived`);
    console.log(`    from the WRONG collection and every item-side check will mis-report.`);
} else {
    console.log(`  ✓ registrar -> collection wiring matches ${DEP}`);
}
const HAS_COLLECTION = COLLECTION_KNOWN ? WIRED_COLLECTION !== null : true;

/** RenewName's / MakePermanent's ops budget. See the constant block above. */
const OPS = OPS_FLAT + MAX_PARTNERS * PARTNER_FWD
          + BigInt(RESOLVER_COUNT) * SYNC_VALUE + (HAS_COLLECTION ? EXPIRY_VALUE : 0n);
/** The same budget as docs/FRONTEND_TOUCHPOINTS.md:57 computes it, for comparison. */
const DOC_RENEW_OPS = DOC_RENEW_OPS_BASE + DOC_RENEW_OPS_PER_RESOLVER * BigInt(RESOLVER_COUNT - 1);
console.log(`  ✓ ops budget per renewal / MakePermanent  ${ton(OPS)}  ` +
            `(${RESOLVER_COUNT} resolver(s), collection ${HAS_COLLECTION ? 'wired' : 'unset'})`);
console.log(`    docs/FRONTEND_TOUCHPOINTS.md:57 quotes ${ton(DOC_RENEW_OPS)} for the same budget — it` +
            ` over-states,\n    which is safe (the excess is refunded). No getter exposes the real figure.`);

// registerOpsBudget(0) is opsBudgetRegister() with the per-byte term zeroed —
// the number AdminMint checks against (:3634-3635), before ADMIN_COMPUTE_BUDGET.
const regOps0 = await big(REGISTRAR, 'registerOpsBudget', [intArg(0n)]);
const ADMIN_COMPUTE_BUDGET = toNano('0.3');     // :141
const ADMIN_MINT_VALUE = (regOps0 ?? toNano('0.12')) + ADMIN_COMPUTE_BUDGET + toNano('0.05');

let PARTNER_BPS = 0, PARTNER_COUNT = 0;
const ps = await gm(REGISTRAR, 'partnerShare');
if (ps.ok) {
    try { PARTNER_BPS = ps.stack!.readNumber(); PARTNER_COUNT = ps.stack!.readNumber(); }
    catch { /* leave zeroes */ }
}
if (PARTNER_COUNT > 0) {
    console.log(`  ⚠ ${PARTNER_COUNT} partner(s) hold ${PARTNER_BPS} bps of every fee. The revenue`);
    console.log(`    delta checks become RANGE checks: partnerCutOf floors each partner's cut`);
    console.log(`    separately (:1492), so the exact total is not derivable from this getter.`);
}

const permPriceChain = await big(REGISTRAR, 'permanentPrice');
const PERMANENT_PRICE = permPriceChain ?? DEFAULT_PERMANENT_PRICE;
if (permPriceChain === null)
    console.log(`  ⚠ permanentPrice() unreadable — falling back to the wrapper default ` +
                `${ton(DEFAULT_PERMANENT_PRICE)}`);
else
    console.log(`  ✓ permanentPrice ${ton(PERMANENT_PRICE)}`);

let COMMIT_MIN_DELAY = 60, COMMIT_MAX_AGE = 86400;
const ct = await gm(REGISTRAR, 'commitTiming');
if (ct.ok) {
    try { COMMIT_MIN_DELAY = ct.stack!.readNumber(); COMMIT_MAX_AGE = ct.stack!.readNumber(); }
    catch { /* keep the defaults */ }
}
console.log(`  ✓ commit timing  minDelay ${COMMIT_MIN_DELAY}s  maxAge ${COMMIT_MAX_AGE}s`);

// The attestation is bound to the published normalization policy (V7-29). Read
// it rather than assuming 0 — a deployment that published one refuses every
// signature produced against the wrong value with ERR_BAD_SIGNATURE (402).
let POLICY_HASH = 0n;
const np = await gm(REGISTRAR, 'normalizationPolicy');
if (np.ok) { try { POLICY_HASH = np.stack!.readBigNumber(); } catch { /* keep 0 */ } }

// The signer this script holds must be the one the chain trusts, or every
// registration below dies at 402 with no useful message.
const chainSigner = await big(REGISTRAR, 'signerKey');
const ourSigner = BigInt('0x' + signer.publicKey.toString('hex'));
if (chainSigner !== null && chainSigner !== ourSigner) {
    die(`the registrar trusts signer key 0x${chainSigner.toString(16).padStart(64, '0')}\n` +
        `    but SIGNER_SEED derives   0x${ourSigner.toString(16).padStart(64, '0')}\n\n` +
        `    Every issuance path verifies an attestation, so no fixture can be registered.\n` +
        `    Pass the right seed:  SIGNER_SEED=<64 hex chars> MNEMONIC="…" npx tsx ${process.argv[1]}\n` +
        `    (${DEP} records the seed the deployment was made with, under "signerSeed".)`);
}
console.log(`  ✓ SIGNER_SEED matches the registrar's signerKey`);

// --- admin, for the MakePermanent section -----------------------------------
let ADMIN: Address | null = null;
const ad = await gm(REGISTRAR, 'adminAddress');
if (ad.ok) { try { ADMIN = ad.stack!.readAddress(); } catch { /* leave null */ } }
const IS_ADMIN = ADMIN !== null && ADMIN.equals(W1.address);
let PERMANENT_SKIP = '';
if (SKIP_PERMANENT) {
    PERMANENT_SKIP = 'SKIP_PERMANENT=1 was set.';
} else if (!IS_ADMIN) {
    PERMANENT_SKIP =
        `MakePermanent is SINGLES-ONLY (ERR_PERMANENT_SINGLES_ONLY ${ERR_PERMANENT_SINGLES_ONLY}, ` +
        `registrar :3184) and a\nsingle is never publicly registrable (ERR_SINGLE_LOCKED ` +
        `${ERR_SINGLE_LOCKED}, :2335). The only\ndoors are an auction — MIN_AUCTION_START_BID is ` +
        `150 GRAM and it needs a real\nbidding window — or AdminMint, which requires ` +
        `in.senderAddress == st.admin.\n` +
        `This mnemonic's wallet 1 is ${eq(W1.address)},\n` +
        `the registrar's admin is ${ADMIN ? eq(ADMIN) : '(unreadable)'}.\n` +
        `Re-run with the admin's mnemonic to cover this section.`;
} else {
    console.log(`  ✓ wallet 1 IS the registrar's admin — the single can be AdminMinted`);
}

// --- the money --------------------------------------------------------------
async function quoteRenew(units: number, years: number): Promise<bigint | null> {
    return big(REGISTRAR, 'priceRenew', [intArg(BigInt(units)), intArg(BigInt(years))]);
}
async function quoteRegister(units: number, years: number): Promise<bigint | null> {
    return big(REGISTRAR, 'priceRegister', [intArg(BigInt(units)), intArg(BigInt(years))]);
}
async function quoteRegOps(bytes: number): Promise<bigint> {
    const v = await big(REGISTRAR, 'registerOpsBudget', [intArg(BigInt(bytes))]);
    return v ?? toNano('0.4');
}

const priceMain1 = (await quoteRenew(MAIN.units, 1)) ?? (RENEWAL_PRICES[MAIN.units] ?? 0n);
const priceTri3 = (await quoteRenew(TRIPLE.units, 3)) ?? (RENEWAL_PRICES[TRIPLE.units] ?? 0n) * 3n;
const priceTerm5 = (await quoteRenew(TERM.units, MAX_YEARS)) ?? (RENEWAL_PRICES[TERM.units] ?? 0n) * 5n;
const regMain = ((await quoteRegister(MAIN.units, 1)) ?? 0n) + await quoteRegOps(MAIN.bytes);
const regTri = ((await quoteRegister(TRIPLE.units, 1)) ?? 0n) + await quoteRegOps(TRIPLE.bytes);
const regTerm = ((await quoteRegister(TERM.units, MAX_YEARS)) ?? 0n) + await quoteRegOps(TERM.bytes);

// Worst case, assuming nothing is already registered and nothing is refunded.
// The MakePermanent leg dominates: one payment leaves for good and one more must
// be in flight at the same time (the already-permanent probe).
const PERM_LEG = PERMANENT_SKIP ? 0n : (PERMANENT_PRICE + OPS) * 2n + toNano('2');
const BUDGET_W1 = regMain + regTri + regTerm
                + priceMain1 * 3n            // REN-1, REN-2, and the two 404 probes' float
                + priceTri3 + priceTerm5 * 5n   // up to 3 approach renewals + the ceiling one
                + OPS * 16n
                + PERM_LEG
                + (PERMANENT_SKIP ? 0n : ADMIN_MINT_VALUE)
                + toNano('12');              // commits, records, gas, the 407/406 probes
const BUDGET_W2 = priceMain1 + OPS + toNano('2');

console.log('\n  ── BUDGET (worst case; refunds are not counted as income) ──');
console.log(`    fixtures (3 registrations)   ${ton(regMain + regTri + regTerm)}`);
console.log(`    renewals + refusal float     ${ton(priceMain1 * 3n + priceTri3 + priceTerm5 * 5n + OPS * 16n)}`);
if (!PERMANENT_SKIP)
    console.log(`    MakePermanent (2 x ${ton(PERMANENT_PRICE)})  ${ton(PERM_LEG + ADMIN_MINT_VALUE)}`);
console.log(`    gas + headroom               ${ton(toNano('12'))}`);
console.log(`    ------------------------------------------`);
console.log(`    wallet 1 needs               ${ton(BUDGET_W1)}`);
console.log(`    stranger needs               ${ton(BUDGET_W2)}`);

if (!await ensureFunded(W1, BUDGET_W1)) {
    const ask = Math.ceil(Number(BUDGET_W1) / 1e9) + 50;
    const without = Math.ceil(Number(BUDGET_W1 - PERM_LEG - ADMIN_MINT_VALUE) / 1e9) + 10;
    die(`wallet 1 cannot cover this run and the localnet faucet could not top it up.\n\n` +
        `    Fund it by hand, then re-run:\n\n` +
        `        npx tsx scripts/fund-localnet.ts ${uq(W1.address)} ${ask}\n\n` +
        `    (the UQ form is deliberate — a faucet send to the EQ form of an account that\n` +
        `     does not exist yet BOUNCES BACK on a real node. fund-localnet.ts defaults to\n` +
        `     the MASTERCHAIN faucet, which is the only pair MyLocalTon funds at genesis.)\n` +
        (PERMANENT_SKIP ? '' :
        `\n    ${ton(PERMANENT_PRICE)} of that is MakePermanent, which this suite sends twice — once\n` +
        `    for real and once expecting an ERR_ALREADY_PERMANENT (${ERR_ALREADY_PERMANENT}) refund, so both\n` +
        `    must fit at the same time. SKIP_PERMANENT=1 drops that whole section and\n` +
        `    brings the requirement down to about ${without} TON.\n`));
}
if (!await ensureFunded(W2, BUDGET_W2)) {
    die(`the stranger wallet cannot pay for the permissionless-renewal check.\n\n` +
        `        npx tsx scripts/fund-localnet.ts ${uq(W2.address)} ${Math.ceil(Number(BUDGET_W2) / 1e9) + 5}\n`);
}

// ============================================================ 1. THE FIXTURES
console.log('\n  ── 1. FIXTURES ──');
console.log('  Anything already registered to wallet 1 is reused, so this is re-runnable.');

/** commit -> wait commitMinDelay -> reveal, the localnet-name.ts flow, factored. */
async function registerName(c: NameCtx, years: number): Promise<void> {
    // R9-2: ask the CHAIN whether the name is registrable before spending anything.
    const cn = await gm(REGISTRAR, 'checkName', [cellArg(
        beginCell().storeBuffer(Buffer.from(c.name, 'utf8')).endCell()), intArg(BigInt(c.units))]);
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

    const salt = BigInt('0x' + Buffer.from(c.name + ':r16-renewal').toString('hex')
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

    const price = (await quoteRegister(c.units, years)) ?? 0n;
    const ops = await quoteRegOps(c.bytes);
    const value = price + ops + toNano('1');   // excess is refunded by refundExcess
    const sigValidUntil = (await chainNow()) + 1800;   // MAX_SIG_WINDOW is 3600 (:706)
    console.log(`  ${c.name}: reveal ${years}y — price ${ton(price)} + ops ${ton(ops)}, sending ${ton(value)}`);
    await send(W1, REGISTRAR, value, revealBody({
        queryId: qid(), nameHash: c.hash, salt, emojiCount: c.units, numYears: years,
        newOwner: W1.address, name: c.name, content: c.content, sigValidUntil,
        signature: signAttestationV2(c.hash, c.units, c.content, signer.secretKey,
                                     sigValidUntil, REGISTRAR, W1.address, POLICY_HASH   /* R24-1: the payer */, ATT_PURPOSE.reveal),
    }), `Reveal ${c.name} +${years}y`);

    const got = await until(`${c.name} to appear in the registry`,
        () => readReg(c), v => v.ok && v.exists, 40, 3000);
    if (!got.hit)
        die(`the reveal of "${c.name}" did not register it.\n` +
            `    Reveal REFUNDS rather than throws, so a rejection is silent. The reasons are:\n` +
            `      ${ERR_SINGLE_LOCKED} single · 435 above the 7-emoji cap · ${ERR_BAD_YEARS} numYears outside 1..${MAX_YEARS} ·\n` +
            `      413 no commitment · 414 revealed before commitMinDelay · 415 commitment expired ·\n` +
            `      402 bad signature · 425 attestation window · 405 name taken · 428 auction live ·\n` +
            `      ${ERR_INSUFFICIENT_PAYMENT} under-funded.\n` +
            `    Look for the RejectedRefund back to ${eq(W1.address)} and read its reason field,\n` +
            `    or read the exit code off the node log for the tx to ${eq(REGISTRAR)}.`);
    console.log(`  ✓ ${c.name} registered`);
}

/** AdminMint — the only door to a single that does not need an auction. */
async function adminMintName(c: NameCtx, years: number): Promise<boolean> {
    const sigValidUntil = (await chainNow()) + 1800;
    console.log(`  ${c.name}: AdminMint ${years}y to wallet 1 (${ton(ADMIN_MINT_VALUE)})`);
    await send(W1, REGISTRAR, ADMIN_MINT_VALUE, adminMintBody({
        queryId: qid(), nameHash: c.hash, emojiCount: c.units, numYears: years,
        sigValidUntil, owner: W1.address, name: c.name, content: c.content,
        signature: signAttestationV2(c.hash, c.units, c.content, signer.secretKey,
                                     sigValidUntil, REGISTRAR, W1.address, POLICY_HASH   /* R24-1: the payer */, ATT_PURPOSE.adminMint),
    }), `AdminMint ${c.name}`);
    const got = await until(`${c.name} to appear in the registry`,
        () => readReg(c), v => v.ok && v.exists, 40, 3000);
    if (!got.hit) {
        console.log(`  ⚠ AdminMint of "${c.name}" did not land.`);
        console.log(`    AdminMint THROWS rather than refunding (it is an admin path): ${ERR_NOT_ADMIN} not admin ·`);
        console.log(`    412 emojiCount < 1 · 435 above the cap · ${ERR_BAD_YEARS} numYears > ${MAX_YEARS} ·`);
        console.log(`    ${ERR_INSUFFICIENT_PAYMENT} value below opsBudgetRegister + ADMIN_COMPUTE_BUDGET · 402 bad signature ·`);
        console.log(`    425 attestation window · 405 name taken · 428 auction live.`);
        console.log(`    Read the exit code off the node log for the tx to ${eq(REGISTRAR)}.`);
        return false;
    }
    console.log(`  ✓ ${c.name} minted`);
    return true;
}

/** Put a wallet record on the name's item, so the record-survival checks have data. */
async function ensureRecord(c: NameCtx): Promise<boolean> {
    if (await itemHasWalletRecord(c)) { console.log(`  ✓ ${c.name} already carries a wallet record`); return true; }
    // The registry knowing the name and the ITEM existing are different
    // transactions — sendMint is a separate downstream message — so writing off
    // the registry read races the mint and lands as ERR_NOT_INIT (405).
    const up = await until(`${c.name}'s item to be minted`,
        () => readItem(c), v => v.ok && v.deployed, 30, 3000);
    if (!up.hit) {
        console.log(`  ⚠ ${c.name}'s item at ${eq(c.item)} is still uninitialised.`);
        console.log(`    sendMint is NoBounce and unacknowledged, so the registrar never learns a`);
        // R25-4 MOVED THIS FLOOR 0.1 -> 0.52 AND THIS LINE STILL SAID 0.1, while
        // the same remedy at the bottom of this file (SYNC-1's detail) was
        // corrected. `MINT_VALUE` (0.08) was DELETED — `sendMint` now sends
        // `MINT_VALUE_FUNDED` (0.5) on every path, so an AdoptItem-repaired item
        // lands at 0.4978 and a 30.8 y freeze horizon instead of 0.0778 and 9.17 y,
        // inside a term the registrar sells for 10. The floor at registrar :4365 is
        // therefore `MINT_VALUE_FUNDED + PUSH_TERM_GAS` = 0.52.
        //
        // The old number is the dangerous kind of stale: the guard is a
        // refundAndStop, not a throw, so an under-funded repair comes back as
        // COMPUTE EXIT 0 with a 406 in the RejectedRefund body — a healer script
        // that checks the exit code reports success on a repair that never happened.
        console.log(`    mint was dropped. The permissionless repair is AdoptItem (adoptItemBody,`);
        console.log(`    >= ${ton(ADOPT_ITEM_MIN_VALUE)} since R25-4 — it was 0.1), which re-mints from the`);
        console.log(`    record the registrar already holds. Under-funded it answers COMPUTE EXIT 0`);
        console.log(`    with a 406 in the RejectedRefund body, so read the body, not the exit code.`);
        return false;
    }
    await send(W1, c.item, toNano('0.1'),
        itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(W1.address) }),
        `SetRecord wallet -> wallet 1 on ${c.name}`);
    const ok = await until(`${c.name}'s wallet record to land`, () => itemHasWalletRecord(c), v => v, 25, 3000);
    if (!ok.hit) {
        console.log(`  ⚠ SetRecord did not land on ${eq(c.item)}.`);
        console.log(`    The item THROWS on a bad SetRecord (it is not a paid path): 418 body not`);
        console.log(`    exactly 353 bits · 401 not the owner · 406 past expiry+grace · 417 category 0 ·`);
        console.log(`    422 the dns_next_resolver category · 407 more than 8 categories.`);
        return false;
    }
    console.log(`  ✓ ${c.name} wallet record set`);
    return true;
}

// The 407 probe's name must genuinely not exist.
{
    const m = await readReg(MISSING);
    if (!m.ok) die(`cannot read the registry for the NAME_MISSING probe — ${m.err}`);
    if (m.exists)
        die(`NAME_MISSING "${MISSING.name}" IS registered (owner ${short(m.owner)}), so the\n` +
            `    ERR_NAME_NOT_FOUND (${ERR_NAME_NOT_FOUND}) probe would test nothing.\n` +
            `    Pass an unregistered one:  NAME_MISSING="<other emoji name>"`);
    console.log(`  ✓ ${MISSING.name} is unregistered — usable as the ${ERR_NAME_NOT_FOUND} probe`);
}

// Register / adopt the three public fixtures.
for (const [c, years] of [[MAIN, 1], [TRIPLE, 1], [TERM, MAX_YEARS]] as [NameCtx, number][]) {
    const r = await readReg(c);
    if (!r.ok) die(`cannot read the registry for ${c.key} "${c.name}" — ${r.err}`);
    if (r.exists && r.owner !== null && !r.owner.equals(W1.address))
        die(`${c.key} "${c.name}" is registered to ${eq(r.owner)}, not to this mnemonic's\n` +
            `    wallet 1 (${eq(W1.address)}). This suite renews and measures it, so it must\n` +
            `    hold it. Pass a different fixture:  ${c.key}="<other emoji name>"`);
    if (r.exists) {
        console.log(`  ✓ ${c.name} already registered, expiry ${ts(r.expiresAt)} — reusing`);
        continue;
    }
    await registerName(c, years);
}
if (!await ensureRecord(MAIN))
    die(`could not put a wallet record on ${MAIN.name}. REN-4 / PERMLESS-4 measure whether a\n` +
        `    renewal destroys records, and with none set there is nothing to measure.`);

// The single, for the MakePermanent section.
let SINGLE_READY = false;
if (!PERMANENT_SKIP) {
    const s = await readReg(SINGLE);
    if (!s.ok) {
        PERMANENT_SKIP = `cannot read the registry for NAME_SINGLE "${SINGLE.name}" — ${s.err}`;
    } else if (s.exists && s.owner !== null && !s.owner.equals(W1.address)) {
        PERMANENT_SKIP =
            `NAME_SINGLE "${SINGLE.name}" is held by ${eq(s.owner)}, not wallet 1.\n` +
            `MakePermanent is owner-only (ERR_NOT_NAME_OWNER ${ERR_NOT_NAME_OWNER}).\n` +
            `Pass another:  NAME_SINGLE="<other single emoji>"`;
    } else if (s.exists) {
        console.log(`  ✓ ${SINGLE.name} already issued to wallet 1` +
                    (s.permanent ? ' — and is ALREADY PERMANENT (a previous run)' : ''));
        SINGLE_READY = true;
    } else {
        SINGLE_READY = await adminMintName(SINGLE, 1);
        if (!SINGLE_READY) PERMANENT_SKIP = `AdminMint of "${SINGLE.name}" did not land — see the log above.`;
    }
    if (SINGLE_READY && !await ensureRecord(SINGLE)) {
        console.log(`  ⚠ ${SINGLE.name} carries no wallet record — MP-10 (records survive the`);
        console.log(`    upgrade) will report SKIP rather than a result.`);
    }
}

// -------------------------------------------------------------- the baseline
console.log('\n  ── BASELINE ──');
const FIXTURES = PERMANENT_SKIP || !SINGLE_READY ? [MAIN, TRIPLE, TERM] : [MAIN, TRIPLE, TERM, SINGLE];
let baseOk = true, baseDetail = '';
for (const c of FIXTURES) {
    const r = await readReg(c), it = await readItem(c);
    console.log(`  ${c.name}`);
    console.log(`    registry   owner ${short(r.owner)}  expiry ${ts(r.expiresAt)}`);
    console.log(`               nonce ${r.syncNonce}  tier ${r.emojiCount}  permanent ${r.permanent}`);
    if (it.ok) {
        console.log(`    item       owner ${short(it.owner)}  expiry ${ts(it.expiresAt)}`);
        console.log(`               nonce ${it.syncNonce}  records ${it.recordCount}  withinGrace ${it.withinGrace}`);
    } else {
        console.log(`    item       UNREADABLE — ${it.err}`);
    }
    if (!r.ok || !r.exists || r.owner === null || !r.owner.equals(W1.address)) {
        baseOk = false; baseDetail += `${c.name}: registry says ${short(r.owner)} (${r.err})\n`;
    }
    if (!it.ok || !it.deployed) {
        baseOk = false; baseDetail += `${c.name}: item at ${eq(c.item)} is not usable — ${it.err || 'owner is null'}\n`;
    } else {
        if (it.index !== c.hash)
            { baseOk = false; baseDetail += `${c.name}: item index 0x${it.index.toString(16)} != nameHash 0x${c.hash.toString(16)}\n`; }
        if (it.owner !== null && r.owner !== null && !it.owner.equals(r.owner))
            { baseOk = false; baseDetail += `${c.name}: registry owner ${short(r.owner)} != item owner ${short(it.owner)}\n`; }
    }
}
assert('BASE-1', 'every fixture is registered to wallet 1, with a usable item that agrees',
    baseOk,
    baseDetail +
    `Nothing below is interpretable until the registry and the item describe the same\n` +
    `holder for the same index. If an item is missing entirely the mint never landed\n` +
    `(sendMint is NoBounce and unacknowledged) — the registrar's permissionless\n` +
    `AdoptItem (adoptItemBody, >= 0.52 GRAM since R25-4 — MINT_VALUE_FUNDED +\n` +
    `PUSH_TERM_GAS) re-mints it from the record it already holds. Under-funding it is\n` +
    `a 406 refund at compute exit 0, so a script that checks only the exit code will\n` +
    `report success on a repair that did not happen.`);

let nonceOk = true, nonceDetail = '';
for (const c of FIXTURES) {
    const r = await readReg(c), it = await readItem(c);
    if (r.ok && it.ok && r.syncNonce !== it.syncNonce) {
        nonceOk = false;
        nonceDetail += `${c.name}: registry ${r.syncNonce}, item ${it.syncNonce}\n`;
    }
}
assert('BASE-2', 'registry syncNonce == item syncNonce on every fixture (the R16-2 gate input)',
    nonceOk,
    nonceDetail +
    `R16-2 gates the item's record-wipe exemption on 'sameIssuance = msg.syncNonce ==\n` +
    `storage.syncNonce' (emoji_nft_item.tolk:599). Out of step, every renewal below\n` +
    `exercises the MISMATCHED branch and proves nothing about the ordinary path.`);

const mainItem0 = await readItem(MAIN);
assert('BASE-3', `${MAIN.name} carries a wallet record to measure against`,
    mainItem0.ok && mainItem0.recordCount >= 1 && mainItem0.hasRecords,
    `recordCount ${mainItem0.recordCount}, hasRecords ${mainItem0.hasRecords} (${mainItem0.err})`);
const MAIN_RECORDS = mainItem0.ok ? mainItem0.recordCount : 0;

// ================================================================ 2. PRICING
console.log('\n  ── 2. PRICING ──');
console.log('  PRICING.md tells integrators "never hardcode, call priceRenew()". These check');
console.log('  that the getter is safe to believe, then §3 checks that it is what is charged.');

const u = MAIN.units;
const q1 = await quoteRenew(u, 1);
const q3 = await quoteRenew(u, 3);
const q5 = await quoteRenew(u, MAX_YEARS);
assert('PRICE-1', `priceRenew(${u}, 1) matches the immutable wrapper table`,
    q1 !== null && q1 === RENEWAL_PRICES[u],
    `chain ${q1 === null ? '(unreadable)' : ton(q1)}, wrappers/EmojiRegistrarV4 RENEWAL_PRICES[${u}] ` +
    `${ton(RENEWAL_PRICES[u] ?? 0n)}.\n` +
    `RENEWAL_PRICES is documented as "immutable — no setter exists" and is what the\n` +
    `front end renders offline. A divergence means one of the two is stale.`);

assert('PRICE-2', 'the renewal rate is FLAT per year — priceRenew(u,n) == n x priceRenew(u,1)',
    q1 !== null && q1 > 0n && q3 !== null && q5 !== null &&
    q3 === q1 * 3n && q5 === q1 * BigInt(MAX_YEARS),
    `1y ${q1 === null ? '?' : ton(q1)} · 3y ${q3 === null ? '?' : ton(q3)} · ` +
    `${MAX_YEARS}y ${q5 === null ? '?' : ton(q5)}\n` +
    `renewCost() is 'numYears * renewYearPrice(emojiCount)' (registrar :611). Anything\n` +
    `else means a multi-year renewal is not the sum of its years.`);

const r1 = await quoteRegister(u, 1);
const r3 = await quoteRegister(u, 3);
assert('PRICE-3', 'registration year 1 is the tier price; years 2+ are charged at the RENEWAL rate',
    r1 !== null && r3 !== null && q1 !== null && r3 - r1 === q1 * 2n,
    `priceRegister(${u},1) ${r1 === null ? '?' : ton(r1)} · priceRegister(${u},3) ` +
    `${r3 === null ? '?' : ton(r3)} · priceRenew(${u},1) ${q1 === null ? '?' : ton(q1)}\n` +
    `years 2..3 of a registration cost ${r1 !== null && r3 !== null ? ton(r3 - r1) : '?'}, which should be ` +
    `2 x the renewal rate.\n` +
    `registerCost() is 'firstYearPrice + (numYears-1) * renewYearPrice' (:607). The first\n` +
    `year is the only one priced at the tier rate; this is what "renewals are flat,\n` +
    `unlike the first year" means, and it is the sentence a mispriced front end breaks.`);

const guards: [string, bigint | null][] = [
    [`priceRenew(${u}, 0)`, await quoteRenew(u, 0)],
    [`priceRenew(${u}, ${MAX_YEARS + 1})`, await quoteRenew(u, MAX_YEARS + 1)],
    ['priceRenew(0, 1)', await quoteRenew(0, 1)],
    ['priceRenew(8, 1)', await quoteRenew(8, 1)],
    [`priceRenew(${u}, -1)`, await quoteRenew(u, -1)],
];
assert('PRICE-4', 'priceRenew answers 0 outside its domain (R10-3), never a fall-through price',
    guards.every(([, v]) => v === 0n),
    guards.map(([k, v]) => `  ${k} = ${v === null ? '(unreadable)' : ton(v)}`).join('\n') + '\n' +
    `R10-3: renewYearPrice() falls through to the Common tier, so an unguarded getter\n` +
    `quoted 0.75 GRAM for tiers 0, 8 and -1 — names that do not exist — and a NEGATIVE\n` +
    `price for negative numYears. Tier 1 IS in domain (auction winners renew singles).`);

const q1single = await quoteRenew(1, 1);
console.log(`  priceRenew(1, 1) = ${q1single === null ? '(unreadable)' : ton(q1single)}  ` +
            `(RENEW_1, the flat singles rate — in domain even though a single cannot be bought)`);

// ================================================== the renewal instrument
interface RenewMeasure {
    landed: boolean;
    regBefore: RegView; regAfter: RegView;
    itemBefore: ItemView; itemAfter: ItemView;
    tracBefore: Traction; tracAfter: Traction;
    sent: bigint; cost: bigint; net: bigint;
    payer: Actor;
}

/**
 * Renew and measure everything at once. ONE snapshot each side, so the expiry,
 * the nonce, the records and the money are all read from the same state rather
 * than drifting apart across four separate polls.
 */
async function doRenew(payer: Actor, c: NameCtx, years: number,
                       opts: { value?: bigint; note?: string } = {}): Promise<RenewMeasure> {
    const cost = (await quoteRenew(c.units, years)) ?? (RENEWAL_PRICES[c.units] ?? 0n) * BigInt(years);
    const sent = opts.value ?? cost + OPS + toNano('1');   // excess is refunded
    const regBefore = await readReg(c);
    const itemBefore = await readItem(c);
    const tracBefore = await readTraction();
    const balBefore = await settledBalance(payer.address);
    console.log(`  ${c.name}: RenewName +${years}y from ${payer.label} — quote ${ton(cost)}, ` +
                `ops ${ton(OPS)}, sending ${ton(sent)}`);
    await send(payer, REGISTRAR, sent, renewV2Body({ queryId: qid(), nameHash: c.hash, numYears: years }),
               opts.note ?? `RenewName ${c.name} +${years}y`);
    const want = regBefore.expiresAt + years * YEAR;
    const adv = await until(`${c.name}'s registry expiry to reach ${want}`,
        () => readReg(c), v => v.ok && v.exists && v.expiresAt >= want, 40, 3000);
    const regAfter = adv.last?.ok ? adv.last : await readReg(c);
    // The item's write is a separate transaction two hops downstream.
    const syn = await until(`${c.name}'s item expiry to follow`,
        () => readItem(c), v => v.ok && v.expiresAt === regAfter.expiresAt, 30, 3000);
    // A late or duplicate relay would show itself here; the wipe, if any, lands in
    // the SAME transaction as the expiry write, so this is also the record read.
    await sleep(8000);
    const itemAfter = await readItem(c);
    if (!syn.hit && itemAfter.ok)
        console.log(`     ⚠ the item did not converge on the registry expiry within 90s`);
    const tracAfter = await readTraction();
    const balAfter = await settledBalance(payer.address);
    return {
        landed: adv.hit, regBefore, regAfter, itemBefore, itemAfter,
        tracBefore, tracAfter, sent, cost, net: balBefore - balAfter, payer,
    };
}

/** Expected registrar revenue movement for a fee, allowing for partner cuts. */
function revenueBand(fee: bigint): { lo: bigint; hi: bigint; exact: boolean } {
    if (PARTNER_COUNT === 0) return { lo: fee, hi: fee, exact: true };
    const cut = fee * BigInt(PARTNER_BPS) / BPS_DENOM;
    // Each partner's cut floors independently (:1492), so the true total is within
    // PARTNER_COUNT nanoton above the combined-bps figure.
    return { lo: fee - cut, hi: fee - cut + BigInt(PARTNER_COUNT), exact: false };
}

/** Can this name take `years` more without tripping F-2's total-term bound? */
async function headroom(c: NameCtx): Promise<{ expiry: number; now: number; years: number }> {
    const r = await readReg(c);
    const now = await chainNow();
    const y = Math.floor(((now + MAX_TERM) - r.expiresAt) / YEAR);
    return { expiry: r.expiresAt, now, years: y };
}
const CEILING_NOTE = (h: { expiry: number; now: number; years: number }, c: NameCtx, want: number) =>
    `"${c.name}" already expires ${ts(h.expiry)},\n` +
    `which is ${yrs(h.expiry - h.now)} out against the ${yrs(MAX_TERM)} MAX_TOTAL_TERM ceiling — room for\n` +
    `${h.years} more year(s), not ${want}. Previous runs of this script pushed it there. A renewal past\n` +
    `the ceiling is refused with ERR_TERM_TOO_LONG (${ERR_TERM_TOO_LONG}), which is OVER-1's subject, not this\n` +
    `check's. Re-run against a fresh name:  ${c.key}="<other emoji name>"`;

/** Shared reporting for a happy-path renewal. */
function reportRenew(prefix: string, m: RenewMeasure, years: number, c: NameCtx,
                     opts: { expectOwner: Address; recordsBefore: number }) {
    const gained = m.regAfter.expiresAt - m.regBefore.expiresAt;
    console.log(`         registry expiry ${m.regBefore.expiresAt} -> ${m.regAfter.expiresAt}  ` +
                `(+${gained}s = ${yrs(gained)})`);
    console.log(`         item     expiry ${m.itemBefore.expiresAt} -> ${m.itemAfter.expiresAt}`);
    console.log(`         revenue  ${m.tracBefore.revenue} -> ${m.tracAfter.revenue}  ` +
                `(+${ton(m.tracAfter.revenue - m.tracBefore.revenue)})`);
    console.log(`         ${m.payer.label} net cost ${ton(m.net)}  ` +
                `(quote ${ton(m.cost)} + ops ${ton(OPS)}, sent ${ton(m.sent)})`);

    assert(`${prefix}-1`, `registry expiry advanced by EXACTLY ${years} x ${YEAR}s`,
        m.landed && gained === years * YEAR,
        `expiry ${m.regBefore.expiresAt} -> ${m.regAfter.expiresAt} (+${gained}s, wanted ` +
        `${years * YEAR}s).\n` +
        (gained === 0
            ? `NOTHING MOVED. RenewName REFUNDS rather than throws (R10-1), so a rejected\n` +
              `renewal is silent: ${ERR_BAD_YEARS} numYears outside 1..${MAX_YEARS} · ${ERR_NAME_NOT_FOUND} name not found ·\n` +
              `${ERR_ALREADY_PERMANENT} already permanent · ${ERR_NAME_EXPIRED} past expiry+grace · ${ERR_INSUFFICIENT_PAYMENT} value below\n` +
              `cost+opsBudget · ${ERR_TERM_TOO_LONG} total term beyond ${yrs(MAX_TERM)}. Look for the RejectedRefund\n` +
              `back to ${eq(m.payer.address)} and read its reason field.`
            : `IT MOVED BY THE WRONG AMOUNT. newExpiry is 'rec.expiresAt + numYears * YEAR'\n` +
              `(registrar :2621). A delta that is not a whole multiple of ${YEAR} means YEAR\n` +
              `itself moved; a delta of ${yrs(gained)} against ${years} requested means numYears was\n` +
              `mis-parsed off the 16-bit field in renewV2Body.`));

    assert(`${prefix}-2`, 'the item expiry followed the registry',
        m.itemAfter.ok && m.itemAfter.expiresAt === m.regAfter.expiresAt,
        `registry ${m.regAfter.expiresAt}, item ${m.itemAfter.expiresAt} ` +
        `(was ${m.itemBefore.expiresAt}).\n` +
        (m.itemAfter.expiresAt !== m.itemBefore.expiresAt
            ? `THE ITEM MOVED BUT TO THE WRONG VALUE — the signature of an R16-2 wire-format\n` +
              `drift. The three serialisation points are the registrar's UpdateExpiryReqFwd\n` +
              `{ …, newExpiresAt:32, syncNonce:32 }, the collection's verbatim relay, and the\n` +
              `item's UpdateExpiryFwd { …, newExpiresAt:32, authoritative:1, syncNonce:32 }.`
            : `The item never moved. Either the collection never relayed (registrar\n` +
              `nftCollection() must be ${eq(COLLECTION)}), or the item threw 414\n` +
              `ERR_EXPIRY_NOT_EXTEND / 402 ERR_NOT_COLLECTION / 405 ERR_NOT_INIT.\n` +
              `The registrar's permissionless PushTerm (pushTermBody, >= 0.07 GRAM) re-pushes it.`));

    assert(`${prefix}-3`, 'syncNonce UNCHANGED on both sides — a renewal is not a re-issue',
        m.regAfter.syncNonce === m.regBefore.syncNonce &&
        m.itemAfter.ok && m.itemAfter.syncNonce === m.itemBefore.syncNonce,
        `registry ${m.regBefore.syncNonce} -> ${m.regAfter.syncNonce}, ` +
        `item ${m.itemBefore.syncNonce} -> ${m.itemAfter.syncNonce}.\n` +
        `RenewName writes 'syncNonce: rec.syncNonce' back verbatim (:2635) and the item's\n` +
        `UpdateExpiry never touches its own. A bump means something RE-ISSUED the name,\n` +
        `which would strand every in-flight SyncOwner relay on the F-12 guard.`);

    assert(`${prefix}-4`, 'recordCount UNCHANGED across the renewal (the R12-1-FIX property)',
        m.itemAfter.ok && m.itemAfter.recordCount === opts.recordsBefore,
        `recordCount ${opts.recordsBefore} -> ${m.itemAfter.recordCount}, ` +
        `isWithinGrace ${m.itemAfter.withinGrace}.\n` +
        `The item wipes only when BOTH halves hold:\n` +
        `    (!msg.authoritative || !sameIssuance) && !storage.isWithinGrace()\n` +
        `This name is comfortably inside its term, so the second half is FALSE and no\n` +
        `wipe is reachable whatever the nonce says. A drop here is therefore not the\n` +
        `R16-2 gate working — it is a mis-parse of the R16-2 wire format, a regression\n` +
        `in isWithinGrace(), or a rewrite of the wipe condition. Paste this block into\n` +
        `the audit.`);

    assert(`${prefix}-5`, 'ownership did NOT change',
        m.regAfter.owner !== null && m.regAfter.owner.equals(opts.expectOwner) &&
        m.itemAfter.ok && m.itemAfter.owner !== null && m.itemAfter.owner.equals(opts.expectOwner),
        `expected ${eq(opts.expectOwner)}\n` +
        `registry ${short(m.regAfter.owner)}, item ${short(m.itemAfter.owner)}.\n` +
        `A renewal touches the term and nothing else — 'owner: rec.owner' (:2631).`);
}

// ============================================== 3. THE ORDINARY RENEWAL
console.log('\n  ── 3. RENEWAL: ONE YEAR ──');
let h = await headroom(MAIN);
let m1: RenewMeasure | null = null;
let E0 = 0;
if (h.years < 1) {
    for (const id of ['REN-1', 'REN-2', 'REN-3', 'REN-4', 'REN-5', 'REN-6', 'PRICE-5', 'PRICE-6'])
        say(id, 'one-year renewal of ' + MAIN.name, 'SKIP', CEILING_NOTE(h, MAIN, 1));
} else {
    E0 = h.expiry;
    m1 = await doRenew(W1, MAIN, 1);
    reportRenew('REN', m1, 1, MAIN, { expectOwner: W1.address, recordsBefore: MAIN_RECORDS });

    const band = revenueBand(m1.cost);
    const moved = m1.tracAfter.revenue - m1.tracBefore.revenue;
    assert('PRICE-5', 'the registrar booked EXACTLY what priceRenew quoted',
        m1.tracAfter.ok && m1.tracBefore.ok && moved >= band.lo && moved <= band.hi,
        `totalRevenue moved ${ton(moved)}; priceRenew quoted ${ton(m1.cost)} and the\n` +
        `expected band is ${ton(band.lo)} .. ${ton(band.hi)}` +
        (band.exact ? '' : ` (${PARTNER_COUNT} partner(s) at ${PARTNER_BPS} bps take a cut first)`) + `.\n` +
        `RenewName books 'st.totalRevenue += cost - partnerCutR' (:2638), so this is the\n` +
        `fee the contract actually charged. A gap between the quote and the charge is\n` +
        `taken silently from whoever pressed Renew.`);

    assert('PRICE-6', "the payer's net cost is quote + ops, with the excess refunded",
        m1.net >= m1.cost && m1.net <= m1.cost + OPS + CHARGE_TOLERANCE,
        `sent ${ton(m1.sent)}, net cost ${ton(m1.net)}, quote ${ton(m1.cost)}, ops ${ton(OPS)}.\n` +
        (m1.net > m1.cost + OPS + CHARGE_TOLERANCE
            ? `THE EXCESS DID NOT COME BACK. refundExcess pays out 'paid - opsR - cost' when it\n` +
              `is at least REFUND_DUST (${ton(REFUND_DUST)}, :210). ${ton(m1.sent - m1.cost - OPS)} was\n` +
              `over the line, so it should have been returned.`
            : `The wallet lost LESS than the quote, which should be impossible — the fee is\n` +
              `booked before any refund. Check whether something else credited this wallet\n` +
              `during the window.`));

    assert('REN-6', 'totalRenewals incremented by exactly 1',
        m1.tracAfter.ok && m1.tracBefore.ok && m1.tracAfter.renewals === m1.tracBefore.renewals + 1,
        `totalRenewals ${m1.tracBefore.renewals} -> ${m1.tracAfter.renewals}. RenewName does\n` +
        `'st.totalRenewals += 1' once per accepted call (:2639); this is the number the\n` +
        `traction dashboard reports.`);
}

// ============================== 4. THE SECOND RENEWAL IS CUMULATIVE (ENS)
console.log('\n  ── 4. A RENEWAL EXTENDS FROM THE CURRENT EXPIRY, NOT FROM NOW ──');
console.log('  ENS semantics. Under the wrong rule a holder with 11 months left pays a full');
console.log('  year and gains one month — and the loss is invisible unless you renew TWICE.');
h = await headroom(MAIN);
if (!m1 || !m1.landed) {
    say('CUM-1', 'the second renewal is cumulative', 'SKIP', 'the first renewal did not land — see REN-1');
    say('CUM-2', 'the second renewal left nonce and records alone', 'SKIP', 'the first renewal did not land');
} else if (h.years < 1) {
    say('CUM-1', 'the second renewal is cumulative', 'SKIP', CEILING_NOTE(h, MAIN, 1));
    say('CUM-2', 'the second renewal left nonce and records alone', 'SKIP', CEILING_NOTE(h, MAIN, 1));
} else {
    const before = m1.regAfter.expiresAt;
    const m2 = await doRenew(W1, MAIN, 1, { note: `RenewName ${MAIN.name} +1y (second)` });
    const nowAtRenew = await chainNow();
    console.log(`         cumulative: ${E0} -> ${before} -> ${m2.regAfter.expiresAt}`);
    console.log(`         'now + 1 year' would have been about ${nowAtRenew + YEAR}`);
    assert('CUM-1', 'a second +1y lands at ORIGINAL + 2 years, not at now + 1 year',
        m2.regAfter.expiresAt === E0 + 2 * YEAR,
        `expiry ${E0} -> ${before} -> ${m2.regAfter.expiresAt}; expected ${E0 + 2 * YEAR}.\n` +
        (Math.abs(m2.regAfter.expiresAt - (nowAtRenew + YEAR)) < 86400
            ? `IT RESET TO now + 1 YEAR. The renewal is not extending, it is REPLACING the\n` +
              `term — every early renewal silently burns the remaining time. The contract\n` +
              `reads 'val newExpiry = rec.expiresAt + msg.numYears * YEAR' (:2621); that is\n` +
              `the line that has changed.`
            : `The term moved, but not by two whole years from where it started.`));
    assert('CUM-2', 'the second renewal also left syncNonce and recordCount alone',
        m2.regAfter.syncNonce === m2.regBefore.syncNonce &&
        m2.itemAfter.ok && m2.itemAfter.recordCount === MAIN_RECORDS,
        `nonce ${m2.regBefore.syncNonce} -> ${m2.regAfter.syncNonce}, ` +
        `records ${MAIN_RECORDS} -> ${m2.itemAfter.recordCount}`);
    m1 = m2;
}

// =========================================== 5. THREE YEARS IN ONE CALL
console.log('\n  ── 5. THREE YEARS IN ONE CALL ──');
h = await headroom(TRIPLE);
if (h.years < 3) {
    for (const id of ['TRI-1', 'TRI-2', 'TRI-3', 'TRI-4', 'TRI-5', 'TRI-6'])
        say(id, 'three-year renewal of ' + TRIPLE.name, 'SKIP', CEILING_NOTE(h, TRIPLE, 3));
} else {
    const triItem = await readItem(TRIPLE);
    const m = await doRenew(W1, TRIPLE, 3);
    reportRenew('TRI', m, 3, TRIPLE,
        { expectOwner: W1.address, recordsBefore: triItem.ok ? triItem.recordCount : 0 });
    const oneYear = (await quoteRenew(TRIPLE.units, 1)) ?? 0n;
    const band = revenueBand(m.cost);
    const moved = m.tracAfter.revenue - m.tracBefore.revenue;
    assert('TRI-6', 'three years cost exactly 3 x the one-year rate, and that is what was charged',
        m.cost === oneYear * 3n && moved >= band.lo && moved <= band.hi,
        `priceRenew(${TRIPLE.units},3) = ${ton(m.cost)}, 3 x priceRenew(${TRIPLE.units},1) = ` +
        `${ton(oneYear * 3n)}, revenue moved ${ton(moved)} (band ${ton(band.lo)}..${ton(band.hi)}).\n` +
        `Renewals are FLAT per year — unlike registration, where only year 1 carries the\n` +
        `tier price. If these disagree a multi-year renewal is not the sum of its years.`);
}

// ==================================== 6. RENEWAL IS PERMISSIONLESS
console.log('\n  ── 6. A STRANGER MAY RENEW SOMEONE ELSE\'S NAME ──');
console.log('  This is what stops a name sitting in a marketplace escrow, a multisig or a');
console.log('  cold wallet from lapsing: RenewName has NO owner check, by design — see');
console.log('  docs/FRONTEND_TOUCHPOINTS.md:266, "Renewal is permissionless. Anyone may renew');
console.log('  anyone\'s name." What it must NOT do is let the payer acquire anything.');
h = await headroom(MAIN);
if (h.years < 1) {
    for (const id of ['PERMLESS-1', 'PERMLESS-2', 'PERMLESS-3', 'PERMLESS-4', 'PERMLESS-5', 'PERMLESS-6'])
        say(id, 'stranger renewal of ' + MAIN.name, 'SKIP', CEILING_NOTE(h, MAIN, 1));
} else {
    const holderBefore = await settledBalance(W1.address);
    const itemBefore = await readItem(MAIN);
    const m = await doRenew(W2, MAIN, 1, { note: `RenewName ${MAIN.name} +1y FROM THE STRANGER` });
    reportRenew('PERMLESS', m, 1, MAIN,
        { expectOwner: W1.address, recordsBefore: itemBefore.ok ? itemBefore.recordCount : MAIN_RECORDS });
    const holderAfter = await settledBalance(W1.address);
    const holderDelta = holderBefore - holderAfter;
    console.log(`         stranger paid ${ton(m.net)}; the holder's balance moved ${ton(holderDelta)}`);
    assert('PERMLESS-6', 'the STRANGER paid and the holder paid nothing',
        m.net > 0n && holderDelta < toNano('0.05') && holderDelta > -toNano('0.05'),
        `stranger net ${ton(m.net)}, holder delta ${ton(holderDelta)}.\n` +
        `refundExcess targets 'in.senderAddress' (:1665), so the excess must return to\n` +
        `whoever paid — not to the owner, and not to the contract.`);
}

// ================================== 7. THE TOTAL-TERM CEILING (F-2)
console.log('\n  ── 7. THE 10-YEAR TOTAL TERM CEILING ──');
console.log(`  F-2 bounds the HORIZON, not the call: 'newExpiry > now + MAX_TOTAL_TERM'`);
console.log(`  (registrar :2626, MAX_TOTAL_TERM ${MAX_TERM} = ${yrs(MAX_TERM)}).`);

h = await headroom(TERM);
console.log(`  ${TERM.name} expires ${ts(h.expiry)} — ${yrs(h.expiry - h.now)} out, ` +
            `room for ${h.years} more year(s)`);

// OVER-1 needs the name sitting AT the ceiling, and one call can only add
// MAX_YEARS. A fixture registered short (the operator passed an existing name, or
// an earlier run stopped half way) therefore needs approach renewals first. These
// are ordinary renewals and are deliberately NOT the measurement — TERM-* reports
// the LAST one, the one that lands on the ceiling.
for (let approach = 0; h.years > MAX_YEARS && approach < 3; approach++) {
    console.log(`  ${TERM.name} has room for ${h.years} years — one ${MAX_YEARS}-year approach ` +
                `renewal first, so the ceiling is actually reachable`);
    await doRenew(W1, TERM, MAX_YEARS, { note: `RenewName ${TERM.name} +${MAX_YEARS}y (approach)` });
    h = await headroom(TERM);
}
if (h.years > MAX_YEARS) {
    console.log(`  ⚠ ${TERM.name} is still ${h.years} years from the ceiling after 3 approach`);
    console.log(`    renewals. OVER-1 will report SKIP. Pass a fresh NAME_TERM — this script`);
    console.log(`    registers its own for ${MAX_YEARS} years, which reaches the ceiling in one step.`);
}

if (h.years >= 1) {
    const step = Math.min(h.years, MAX_YEARS);
    const termItem = await readItem(TERM);
    const m = await doRenew(W1, TERM, step, { note: `RenewName ${TERM.name} +${step}y (up to the ceiling)` });
    reportRenew('TERM', m, step, TERM,
        { expectOwner: W1.address, recordsBefore: termItem.ok ? termItem.recordCount : 0 });
    h = await headroom(TERM);
    console.log(`         now ${yrs(h.expiry - h.now)} out — ${h.years} more year(s) of room`);
} else {
    for (const id of ['TERM-1', 'TERM-2', 'TERM-3', 'TERM-4', 'TERM-5'])
        say(id, `renewal up to exactly MAX_TOTAL_TERM on ${TERM.name}`, 'SKIP',
            `"${TERM.name}" is already ${yrs(h.expiry - h.now)} out, at the ceiling, from a previous run.\n` +
            `There is no room left to renew INTO, which is what this check measures — but it\n` +
            `is exactly the state OVER-1 below needs, so that one still runs.\n` +
            `For a fresh measurement:  NAME_TERM="<other emoji name>"`);
}

// ------------------------------------------------- the refusal instrument
interface Refusal { net: bigint; inbound: Inbound; sent: bigint }

/**
 * Send a probe that MUST be refused, and measure what came back.
 *
 * Sent NON-bounceable unless BOUNCEABLE_REFUSALS=1, because with the bounce flag
 * set a handler that THROWS also returns the money and the measurement proves
 * nothing (R8-12: real wallets strip the flag, so a throwing guard confiscates).
 */
async function probeRefusal(payer: Actor, to: Address, value: bigint, body: Cell,
                            note: string, wantQid: bigint): Promise<Refusal> {
    const balBefore = await settledBalance(payer.address);
    const lt0 = await latestLt(payer.address);
    await send(payer, to, value, body, note, REFUSAL_BOUNCE);
    // The refund is a separate transaction; wait for the account to go quiet.
    const balAfter = await settledBalance(payer.address);
    let inbound = await inboundFor(payer, lt0, wantQid);
    if (inbound.kind === 'none') {
        // One more look — a slow block can put the refund after the balance settled.
        await sleep(6000);
        inbound = await inboundFor(payer, lt0, wantQid);
    }
    return { net: balBefore - balAfter, inbound, sent: value };
}

/** Report a refusal as two checks: the exact code, and the money. */
function reportRefusal(idCode: string, idMoney: string, label: string, r: Refusal,
                       want: number, wantName: string, extra = '') {
    const k = r.inbound;
    console.log(`         sent ${ton(r.sent)} · net cost ${ton(r.net)} · ` +
                `answer ${k.kind}${k.reason === null ? '' : ` reason ${k.reason}`}`);
    if (k.kind === 'unreadable') {
        say(idCode, `${label} -> ${wantName} (${want})`, 'WARN',
            `could not read the sender's transactions, so the exit code could not be\n` +
            `confirmed: ${k.note}\n` +
            `The money check (${idMoney}) is unaffected — it is a balance measurement.`);
    } else if (k.kind === 'bounce') {
        say(idCode, `${label} -> ${wantName} (${want})`, 'FAIL',
            `${k.note}\n` + extra + '\n' +
            `Expected a RejectedRefund (opcode 0x${OP_REJECTED_REFUND.toString(16)}) carrying reason ` +
            `${want}. Every guard on this\npath is documented as preceding all state writes, which is ` +
            `the precondition\nrefundAndStop needs — so it should refund, not throw.`);
    } else if (k.kind === 'none') {
        say(idCode, `${label} -> ${wantName} (${want})`, 'FAIL',
            `${k.note}\n` + extra + '\n' +
            `A refundAndStop always emits RejectedRefund { queryId, reason } (registrar\n` +
            `:1656), so nothing coming back means one of two things — and ${idMoney} beside\n` +
            `this one tells you which:\n` +
            `  ${idMoney} PASSED -> the call was probably ACCEPTED. Read the state assertions\n` +
            `    in this block; something that should have been refused went through.\n` +
            `  ${idMoney} FAILED -> the guard THREW. This probe was sent ` +
            `${REFUSAL_BOUNCE ? 'bounceable, so a\n    throw should still have bounced' :
              `NON-bounceable, so a\n    throw produces no message at all and the value stays with the contract`}. ` +
            `That is\n    the R8-12 / R10-1 / R14B1-1 confiscation, on this exact guard.`);
    } else {
        assert(idCode, `${label} -> ${wantName} (${want})`,
            k.reason === want,
            `the registrar refused, but with reason ${k.reason}, not ${want} (${wantName}).\n` + extra);
    }
    assert(idMoney, `${label}: the payment came back`,
        r.net <= REFUND_TOLERANCE,
        `sent ${ton(r.sent)} and the wallet is ${ton(r.net)} poorer — over the ${ton(REFUND_TOLERANCE)}\n` +
        `gas allowance, so the payment was NOT returned.\n` +
        `This probe was sent ${REFUSAL_BOUNCE ? 'BOUNCEABLE' : 'NON-BOUNCEABLE'}, which is what a real wallet does ` +
        `(R8-12 verified\nOpenMask sending non-bounceable to an EQ address). A refusal that keeps the\n` +
        `payment is the difference between an error message and a confiscation.`);
}

// ------- OVER-1: past the ceiling
h = await headroom(TERM);
if (h.years >= 1) {
    say('OVER-1', `a renewal past MAX_TOTAL_TERM -> ERR_TERM_TOO_LONG (${ERR_TERM_TOO_LONG})`, 'SKIP',
        `"${TERM.name}" still has room for ${h.years} more year(s), so a +1y renewal would be\n` +
        `ACCEPTED and this probe would measure nothing. That means the walk-to-the-ceiling\n` +
        `above did not reach it — see TERM-1.`);
    say('OVER-2', 'the over-long renewal was refunded', 'SKIP', 'see OVER-1');
    say('OVER-3', 'the expiry did not move on the refusal', 'SKIP', 'see OVER-1');
} else {
    const before = await readReg(TERM);
    const cost = (await quoteRenew(TERM.units, 1)) ?? 0n;
    const q = qid();
    console.log(`  ${TERM.name}: RenewName +1y with only ${h.years} year(s) of room — must be refused`);
    const r = await probeRefusal(W1, REGISTRAR, cost + OPS + toNano('0.5'),
        renewV2Body({ queryId: q, nameHash: TERM.hash, numYears: 1 }),
        `RenewName ${TERM.name} +1y PAST THE CEILING`, q);
    reportRefusal('OVER-1', 'OVER-2',
        `renewal past MAX_TOTAL_TERM (${yrs(MAX_TERM)})`, r, ERR_TERM_TOO_LONG, 'ERR_TERM_TOO_LONG',
        `The bound is 'newExpiry > nowTime + MAX_TOTAL_TERM' (:2626) — the whole HORIZON,\n` +
        `not this call's length, which is why a 1-year renewal can be refused. It is\n` +
        `checked BEFORE st.names.set, so nothing should have been written either.`);
    const after = await readReg(TERM);
    assert('OVER-3', 'the refused renewal left the expiry untouched',
        after.ok && after.expiresAt === before.expiresAt,
        `expiry ${before.expiresAt} -> ${after.expiresAt}. The F-2 bound sits before every\n` +
        `state write (:2626 vs the st.names.set at :2630), so a refusal must be inert.`);
}

// ================================ 8. numYears BOUNDS AND UNDER-FUNDING
console.log('\n  ── 8. numYears BOUNDS, UNDER-FUNDING, AND A NAME THAT DOES NOT EXIST ──');

{
    const before = await readReg(MAIN);
    const cost = (await quoteRenew(MAIN.units, 1)) ?? 0n;
    const q = qid();
    const r = await probeRefusal(W1, REGISTRAR, cost + OPS + toNano('0.5'),
        renewV2Body({ queryId: q, nameHash: MAIN.hash, numYears: 0 }),
        `RenewName ${MAIN.name} numYears=0`, q);
    reportRefusal('YEARS-1', 'YEARS-2', 'numYears = 0', r, ERR_BAD_YEARS, 'ERR_BAD_YEARS',
        `'if (msg.numYears < 1 || msg.numYears > MAX_YEARS)' is the FIRST thing RenewName\n` +
        `does (:2588), before the name is even looked up.`);
    const after = await readReg(MAIN);
    assert('YEARS-3', 'numYears = 0 left the expiry untouched',
        after.ok && after.expiresAt === before.expiresAt,
        `expiry ${before.expiresAt} -> ${after.expiresAt}`);
}
{
    const before = await readReg(MAIN);
    const over = MAX_YEARS + 1;
    const cost = (await quoteRenew(MAIN.units, 1)) ?? 0n;
    const q = qid();
    const r = await probeRefusal(W1, REGISTRAR, cost * BigInt(over) + OPS + toNano('0.5'),
        renewV2Body({ queryId: q, nameHash: MAIN.hash, numYears: over }),
        `RenewName ${MAIN.name} numYears=${over} (MAX_YEARS is ${MAX_YEARS})`, q);
    reportRefusal('YEARS-4', 'YEARS-5', `numYears = ${over}, above MAX_YEARS`, r,
        ERR_BAD_YEARS, 'ERR_BAD_YEARS',
        `MAX_YEARS is ${MAX_YEARS} (:69). Note this is a SEPARATE bound from MAX_TOTAL_TERM: one\n` +
        `caps a single call, the other caps the horizon, and OVER-1 above covers the latter.`);
    const after = await readReg(MAIN);
    assert('YEARS-6', `numYears = ${over} left the expiry untouched`,
        after.ok && after.expiresAt === before.expiresAt,
        `expiry ${before.expiresAt} -> ${after.expiresAt}`);
}
{
    // Exactly the quote and not a nanoton more: the realistic user error is
    // sending priceRenew() and forgetting that the ops budget rides on top.
    const before = await readReg(MAIN);
    const cost = (await quoteRenew(MAIN.units, 1)) ?? 0n;
    const q = qid();
    console.log(`  ${MAIN.name}: RenewName +1y funded at EXACTLY the quote (${ton(cost)}), ` +
                `${ton(OPS)} short of cost+ops`);
    const r = await probeRefusal(W1, REGISTRAR, cost,
        renewV2Body({ queryId: q, nameHash: MAIN.hash, numYears: 1 }),
        `RenewName ${MAIN.name} under-funded`, q);
    reportRefusal('FUND-1', 'FUND-2', 'a renewal funded at the quote but not the ops budget', r,
        ERR_INSUFFICIENT_PAYMENT, 'ERR_INSUFFICIENT_PAYMENT',
        `'if (paid < cost + opsR)' (:2616). opsR here is ${ton(OPS)} — the flat 0.02, four\n` +
        `partner forwarding fees, ${RESOLVER_COUNT} resolver sync(s), and ` +
        `${HAS_COLLECTION ? 'the 0.05 EXPIRY_VALUE for the item' : 'no item push'}.\n` +
        `\n` +
        `NO GETTER EXPOSES IT. registerOpsBudget() is the REGISTRATION budget — it carries\n` +
        `MINT_VALUE_FUNDED (0.5 since R25-4 deleted the 0.08 MINT_VALUE) and a per-byte\n` +
        `compute term — so it is the wrong figure here, and wrong by 0.42 more than it was.\n` +
        `docs/FRONTEND_TOUCHPOINTS.md:57 documents a formula instead:\n` +
        `    renew = priceRenew(count, years) + 0.25 GRAM + 0.04 x (resolverCount() - 1)\n` +
        `which at resolverCount ${RESOLVER_COUNT} quotes ${ton(DOC_RENEW_OPS)} against the ${ton(OPS)} the contract\n` +
        `actually demands. It OVER-quotes (0.04/resolver documented against SYNC_VALUE's\n` +
        `0.012), and the excess is refunded, so a front end following the doc is safe.\n` +
        `One that renders priceRenew() alone is not — which is exactly this probe.`);
    const after = await readReg(MAIN);
    assert('FUND-3', 'the under-funded renewal left the expiry untouched',
        after.ok && after.expiresAt === before.expiresAt,
        `expiry ${before.expiresAt} -> ${after.expiresAt}`);
}
{
    const cost = (await quoteRenew(MISSING.units, 1)) ?? 0n;
    const q = qid();
    console.log(`  ${MISSING.name}: RenewName on a name that was never registered`);
    const r = await probeRefusal(W1, REGISTRAR, cost + OPS + toNano('0.5'),
        renewV2Body({ queryId: q, nameHash: MISSING.hash, numYears: 1 }),
        `RenewName ${MISSING.name} (unregistered)`, q);
    reportRefusal('MISS-1', 'MISS-2', 'renewing a name that does not exist', r,
        ERR_NAME_NOT_FOUND, 'ERR_NAME_NOT_FOUND',
        `A typo'd nameHash is a realistic automation failure — renewal bots run unattended\n` +
        `and a name that lapsed and was re-registered by someone else keeps the same hash.\n` +
        `Guard at :2593, before any write.`);
    const after = await readReg(MISSING);
    assert('MISS-3', 'the refused renewal did not CREATE the name',
        after.ok && !after.exists,
        `isRegistered(0x${MISSING.hash.toString(16)}) is now ${after.exists}. A renewal must\n` +
        `never be an issuance path.`);
}

// ================================================== 9. MakePermanent
console.log('\n  ── 9. MakePermanent ──');
const MP_IDS = Array.from({ length: 18 }, (_, i) => `MP-${i + 1}`);
if (PERMANENT_SKIP || !SINGLE_READY) {
    for (const id of MP_IDS) say(id, 'MakePermanent', 'SKIP', PERMANENT_SKIP || 'the single is not usable');
} else {
    console.log(`  ${SINGLE.name} — a single, AdminMinted to wallet 1. MakePermanent is`);
    console.log(`  singles-only (ERR_PERMANENT_SINGLES_ONLY ${ERR_PERMANENT_SINGLES_ONLY}) because the 2-5 emoji tiers`);
    console.log(`  carry the recurring-revenue annuity and are not for sale in perpetuity.`);

    const before = await readReg(SINGLE);
    const itemBefore = await readItem(SINGLE);
    const recordsBefore = itemBefore.ok ? itemBefore.recordCount : 0;
    const nonceBefore = before.syncNonce;
    const wasPermanent = before.permanent;
    console.log(`  starting state: expiry ${ts(before.expiresAt)}, permanent ${before.permanent},`);
    console.log(`                  records ${recordsBefore}, nonce ${nonceBefore}`);

    // --- MP-1/2: under-funded. Must run BEFORE the upgrade: the isPermanent guard
    // sits ABOVE the payment guard (:3188 vs :3208), so on an already-permanent
    // name this same probe answers 442 and measures nothing about funding.
    if (wasPermanent) {
        say('MP-1', 'under-funded MakePermanent -> ERR_INSUFFICIENT_PAYMENT (406)', 'SKIP',
            `"${SINGLE.name}" is ALREADY permanent, from a previous run of this script.\n` +
            `MakePermanent checks isPermanent (:3188) BEFORE it checks the payment (:3208),\n` +
            `so this probe would answer ${ERR_ALREADY_PERMANENT} and prove nothing about under-funding.\n` +
            `Re-run against a fresh single:  NAME_SINGLE="<other single emoji>"`);
        say('MP-2', 'the under-funded MakePermanent was refunded', 'SKIP', 'see MP-1');
    } else {
        const q = qid();
        console.log(`  under-funded probe: sending EXACTLY permanentPrice (${ton(PERMANENT_PRICE)}), ` +
                    `${ton(OPS)} short of price+ops`);
        const r = await probeRefusal(W1, REGISTRAR, PERMANENT_PRICE,
            makePermanentBody(SINGLE.hash, q), `MakePermanent ${SINGLE.name} under-funded`, q);
        reportRefusal('MP-1', 'MP-2', 'MakePermanent funded at exactly permanentPrice', r,
            ERR_INSUFFICIENT_PAYMENT, 'ERR_INSUFFICIENT_PAYMENT',
            `THIS IS THE LARGEST SINGLE PAYMENT IN THE CONTRACT. R10-1 measured all six of\n` +
            `this handler's guards keeping 1000.1136 GRAM and returning 0, because they threw\n` +
            `instead of refunding and the sender's bounce flag was stripped. 'if (paid < price\n` +
            `+ opsP)' is at :3208 and every guard above it precedes the first state write.`);
        const mid = await readReg(SINGLE);
        assert('MP-3', 'the under-funded MakePermanent did not make the name permanent',
            mid.ok && !mid.permanent && mid.expiresAt === before.expiresAt,
            `permanent ${mid.permanent}, expiry ${before.expiresAt} -> ${mid.expiresAt}.\n` +
            `A refused upgrade must be completely inert.`);
    }

    // --- the happy path
    let happy = wasPermanent;
    let tracBefore: Traction | null = null, tracAfter: Traction | null = null, netPaid = 0n;
    if (wasPermanent) {
        for (const id of ['MP-3', 'MP-4', 'MP-5'])
            say(id, 'MakePermanent happy path', 'SKIP',
                `"${SINGLE.name}" was ALREADY permanent when this run started — a previous run did\n` +
                `the upgrade, and it is ONE-WAY (no op anywhere sets isPermanent false).\n` +
                `The post-conditions are still checked below against the state as it stands;\n` +
                `only the BEFORE/AFTER transition is unmeasurable.\n` +
                `For a full measurement:  NAME_SINGLE="<other single emoji>"`);
    } else {
        tracBefore = await readTraction();
        const value = PERMANENT_PRICE + OPS + toNano('1');
        // Defensive: if MP-1 above was CONFISCATED rather than refunded, the wallet
        // is 1,000 GRAM lighter than the budget assumed. Top up rather than dying
        // mid-suite and losing the summary that records why.
        if (!await ensureFunded(W1, value + toNano('3')))
            die(`wallet 1 cannot fund MakePermanent (${ton(value)}).\n` +
                `    npx tsx scripts/fund-localnet.ts ${uq(W1.address)} ` +
                `${Math.ceil(Number(value) / 1e9) + 20}`);
        const balBefore = await settledBalance(W1.address);
        console.log(`  ${SINGLE.name}: MakePermanent — price ${ton(PERMANENT_PRICE)} + ops ${ton(OPS)}, ` +
                    `sending ${ton(value)}`);
        await send(W1, REGISTRAR, value, makePermanentBody(SINGLE.hash, qid()),
                   `MakePermanent ${SINGLE.name}`);
        const gone = await until(`${SINGLE.name} to become permanent`,
            () => readReg(SINGLE), v => v.ok && v.permanent, 40, 3000);
        happy = gone.hit;
        tracAfter = await readTraction();
        netPaid = balBefore - await settledBalance(W1.address);
        const reg = gone.last?.ok ? gone.last : await readReg(SINGLE);
        console.log(`         expiry ${before.expiresAt} -> ${reg.expiresAt}`);
        console.log(`         net cost ${ton(netPaid)} (sent ${ton(value)})`);

        assert('MP-4', `MakePermanent set the registry expiry to PERMANENT_EXPIRY (0x${PERMANENT_EXPIRY.toString(16).toUpperCase()})`,
            reg.ok && reg.expiresAt === PERMANENT_EXPIRY,
            `expiry ${ts(before.expiresAt)} -> ${ts(reg.expiresAt)}; expected ${PERMANENT_EXPIRY}.\n` +
            `'rec.expiresAt = PERMANENT_EXPIRY as uint32' (:3218). MakePermanent REFUNDS rather\n` +
            `than throws on all six guards (R10-1): ${ERR_NAME_NOT_FOUND} name not found · ${ERR_NOT_NAME_OWNER} not the owner ·\n` +
            `${ERR_PERMANENT_SINGLES_ONLY} not a single · ${ERR_ALREADY_PERMANENT} already permanent · ${ERR_NAME_EXPIRED} past expiry+grace ·\n` +
            `${ERR_INSUFFICIENT_PAYMENT} under-funded. Look for the RejectedRefund back to ${eq(W1.address)}.`);

        const band = revenueBand(PERMANENT_PRICE);
        const moved = tracAfter.ok && tracBefore.ok ? tracAfter.revenue - tracBefore.revenue : -1n;
        assert('MP-5', 'the registrar booked exactly permanentPrice, and the excess came back',
            moved >= band.lo && moved <= band.hi &&
            netPaid >= PERMANENT_PRICE && netPaid <= PERMANENT_PRICE + OPS + CHARGE_TOLERANCE,
            `revenue moved ${moved < 0n ? '(unreadable)' : ton(moved)} against a band of ` +
            `${ton(band.lo)}..${ton(band.hi)};\n` +
            `the wallet is ${ton(netPaid)} poorer against price ${ton(PERMANENT_PRICE)} + ops ${ton(OPS)}.\n` +
            `'st.totalRevenue += price - partnerCutP' (:3220) then\n` +
            `'refundExcess(sender, paid - opsP - partnerCutP, price - partnerCutP)' (:3253).`);
    }

    if (!happy) {
        for (const id of ['MP-6', 'MP-7', 'MP-8', 'MP-9', 'MP-10', 'MP-11', 'MP-12',
                          'MP-13', 'MP-14', 'MP-15', 'MP-16', 'MP-17', 'MP-18'])
            say(id, 'MakePermanent post-conditions', 'SKIP', 'the name never became permanent — see MP-4');
    } else {
        const reg = await readReg(SINGLE);
        // The item write is two hops downstream (registrar -> collection -> item).
        const synced = await until(`${SINGLE.name}'s item expiry to reach PERMANENT_EXPIRY`,
            () => readItem(SINGLE), v => v.ok && v.expiresAt === PERMANENT_EXPIRY, 30, 3000);
        if (!synced.hit)
            console.log(`     ⚠ the item did not reach PERMANENT_EXPIRY within 90s — MP-7 explains`);
        await sleep(8000);
        const item = await readItem(SINGLE);

        assert('MP-6', 'isPermanent() is true',
            reg.ok && reg.permanent,
            `isPermanent(0x${SINGLE.hash.toString(16)}) = ${reg.permanent}. The flag and the\n` +
            `expiry are written together (:3217-3218); one without the other means the\n` +
            `record was partially updated.`);

        assert('MP-7', "the item's expiry followed to 0xFFFFFFFF",
            item.ok && item.expiresAt === PERMANENT_EXPIRY,
            `item expiry ${ts(item.expiresAt)}, registry ${ts(reg.expiresAt)} (${item.err}).\n` +
            `MakePermanent pushes UpdateExpiryReqFwd { newExpiresAt: PERMANENT_EXPIRY, syncNonce }\n` +
            `to the collection (:3226-3236), which relays it verbatim. The collection gates the\n` +
            `sentinel on MINTER origin (ERR_EXPIRY_OUT_OF_RANGE, R9-5) — only the registrar may\n` +
            `declare a name perpetual — so a failure here is either that gate or a relay drop.\n` +
            `The registrar's permissionless PushTerm can re-push it.`);

        assert('MP-8', 'the item reports isWithinGrace = true',
            item.ok && item.withinGrace,
            `get_name_record().isWithinGrace = ${item.withinGrace} with expiresAt ${item.expiresAt}.\n` +
            `isWithinGrace() is 'now < expiresAt + GRACE_PERIOD' (emoji_nft_item :291-295), and\n` +
            `${PERMANENT_EXPIRY} + ${GRACE} is far beyond any reachable clock. False here would\n` +
            `mask the holder's records in dnsresolve and block SetRecord (406) and transfers (410).`);

        await sleep(5000);
        const item2 = await readItem(SINGLE);
        assert('MP-9', 'isWithinGrace STAYS true on a later read',
            item2.ok && item2.withinGrace && item2.expiresAt === PERMANENT_EXPIRY,
            `second read: withinGrace ${item2.withinGrace}, expiry ${item2.expiresAt}.\n` +
            `The point of the sentinel is that it never lapses; a value that decays would\n` +
            `mean the item is deriving grace from something other than its own expiresAt.`);

        if (recordsBefore === 0) {
            say('MP-10', 'the holder\'s records SURVIVED the upgrade', 'SKIP',
                `${SINGLE.name} carried no records before the upgrade, so there is nothing to\n` +
                `measure. Set one first — the item's SetRecord, from the owner.`);
        } else {
            assert('MP-10', "the holder's records SURVIVED the upgrade",
                item.ok && item.recordCount === recordsBefore,
                `recordCount ${recordsBefore} -> ${item.recordCount}.\n` +
                `MakePermanent emits the SAME authoritative UpdateExpiryFwd a renewal does, so\n` +
                `it lands in the same R12-1 / R12-1-FIX / R16-2 wipe condition:\n` +
                `    (!msg.authoritative || !sameIssuance) && !storage.isWithinGrace()\n` +
                `A permanent name is inside grace by construction, so no wipe is reachable.\n` +
                `Losing records on a 1,000 GRAM upgrade is the highest-value version of the\n` +
                `R12-1-FIX defect.`);
        }

        assert('MP-11', 'syncNonce UNCHANGED — an upgrade is not a re-issue',
            reg.syncNonce === nonceBefore && item.ok && item.syncNonce === nonceBefore,
            `registry ${nonceBefore} -> ${reg.syncNonce}, item ${item.syncNonce}.\n` +
            `MakePermanent mutates the record in place and carries 'syncNonce: rec.syncNonce'\n` +
            `on the push (:3234). A bump would strand every future SyncOwner on the F-12 guard.`);

        const w = await walkC(SINGLE, 'MODEL C — a permanent name, after the upgrade');
        assert('MP-12', 'the permanent name still resolves to its owner',
            recordsBefore === 0
                ? w.status === 'EMPTY'
                : w.status === 'RESOLVED' && w.addr !== null && w.addr.equals(W1.address),
            recordsBefore === 0
                ? `walk ended ${w.status} (expected EMPTY — issued and live, no records set): ${w.detail}`
                : `walk ended ${w.status} -> ${w.addr ? eq(w.addr) : '(none)'}, expected ${eq(W1.address)}.\n` +
                  `${w.detail}\n` +
                  `The 0xFFFFFFFF sentinel has to read as LIVE at every hop. If the collection or\n` +
                  `the item treats it as an expiry in the past the name silently stops resolving\n` +
                  `the moment it is paid for.`);

        // --- MP-13/14: twice
        {
            const q = qid();
            // The isPermanent guard (:3188) precedes the payment guard (:3208), so a
            // full payment is not required to reach it — but sending one is the only
            // way to prove a second upgrade cannot CHARGE for nothing.
            const value = PERMANENT_PRICE + OPS + toNano('1');
            if (!await ensureFunded(W1, value + toNano('3')))
                die(`wallet 1 cannot fund the second MakePermanent probe (${ton(value)}).\n` +
                    `    npx tsx scripts/fund-localnet.ts ${uq(W1.address)} ` +
                    `${Math.ceil(Number(value) / 1e9) + 20}`);
            console.log(`  ${SINGLE.name}: MakePermanent AGAIN, fully funded (${ton(value)}) — must be refused`);
            const r = await probeRefusal(W1, REGISTRAR, value, makePermanentBody(SINGLE.hash, q),
                `MakePermanent ${SINGLE.name} (second time)`, q);
            reportRefusal('MP-13', 'MP-14', 'a second MakePermanent on a permanent name', r,
                ERR_ALREADY_PERMANENT, 'ERR_ALREADY_PERMANENT',
                `'if (rec.isPermanent) { refundAndStop(…, ERR_ALREADY_PERMANENT); return; }' (:3188).\n` +
                `The upgrade is ONE-WAY and there is nothing left to buy, so keeping a second\n` +
                `${ton(PERMANENT_PRICE)} would be a pure confiscation. This is the single largest\n` +
                `refund path in the contract.`);
            const t = await readTraction();
            const rr = await readReg(SINGLE);
            console.log(`         revenue after the refusal ${t.revenue}  (expiry ${ts(rr.expiresAt)})`);
        }

        // --- MP-15: renewing a permanent name
        {
            const q = qid();
            const cost = (await quoteRenew(SINGLE.units, 1)) ?? 0n;
            console.log(`  ${SINGLE.name}: RenewName +1y on a PERMANENT name — must be refused`);
            const r = await probeRefusal(W1, REGISTRAR, cost + OPS + toNano('0.5'),
                renewV2Body({ queryId: q, nameHash: SINGLE.hash, numYears: 1 }),
                `RenewName ${SINGLE.name} (permanent)`, q);
            reportRefusal('MP-15', 'MP-16', 'RenewName on a permanent name', r,
                ERR_ALREADY_PERMANENT, 'ERR_ALREADY_PERMANENT',
                `'if (rec.isPermanent) { refundAndStop(…, ERR_ALREADY_PERMANENT); return; }' (:2598).\n` +
                `There is no term to extend. Note the quote was ${ton(cost)} — see the note below.`);
            const after = await readReg(SINGLE);
            assert('MP-17', 'the refused renewal left the permanent expiry at 0xFFFFFFFF',
                after.ok && after.expiresAt === PERMANENT_EXPIRY && after.permanent,
                `expiry ${ts(after.expiresAt)}, permanent ${after.permanent}. A refused renewal\n` +
                `must not be able to give a permanent name a finite term.`);
        }

        // --- the getter that does not know
        const stillQuoted = await quoteRenew(SINGLE.units, 1);
        if (stillQuoted !== null && stillQuoted > 0n) {
            say('MP-18', 'priceRenew still quotes a price for a name that can never be renewed', 'WARN',
                `priceRenew(${SINGLE.units}, 1) = ${ton(stillQuoted)} for "${SINGLE.name}", which is PERMANENT and\n` +
                `whose RenewName is refused with ${ERR_ALREADY_PERMANENT} (MP-15 above).\n` +
                `\n` +
                `Not a defect in the contract OR in the docs — recorded because it is the shape\n` +
                `of the integration mistake, and because this suite is the thing that would\n` +
                `catch it. priceRenew(emojiCount, numYears) takes no nameHash, so it CANNOT know\n` +
                `(:4205), and there is no name-aware renewal quote anywhere in the getter\n` +
                `surface. The gate is a SEPARATE call: docs/FRONTEND_TOUCHPOINTS.md:256 lists\n` +
                `PERMANENT as "never expires, never renewable" with isPermanent(nameHash) right\n` +
                `beneath it. An integrator who renders the price and skips that gate ships a\n` +
                `live-looking "Renew for ${ton(stillQuoted)}" button on a name that can never be renewed.\n` +
                `WARN, not FAIL: the money comes back (MP-16), so the cost is the click.`);
        } else {
            say('MP-18', 'priceRenew for the permanent name', 'SKIP',
                `priceRenew(${SINGLE.units}, 1) returned ${stillQuoted === null ? '(unreadable)' : '0'}`);
        }
    }
}

// ============================================== 10. EXPLICITLY OUT OF SCOPE
console.log('\n  ── 10. NOT TESTABLE ON THIS STACK ──');
const CLOCK =
    'MyLocalTon exposes NO clock control — no warp, no fast-forward; the node clock is\n' +
    'the wall clock. The shortest term the registrar will issue is ONE YEAR (numYears >= 1,\n' +
    `registrar :2588) and GRACE is a further ${GRACE}s (90 days). AdminImport is the only op\n` +
    'that can set an arbitrary expiresAt and it refuses a term in the past (V7-17b,\n' +
    'ERR_IMPORT_TERM_PAST 455). So reaching this state needs a >1-year real wait or a\n' +
    'hand-doctored deployment. Run it in @ton/sandbox, where blockchain.now is writable.';

say('OOS-1', 'a renewal INSIDE grace is accepted and un-lapses the name', 'SKIP', CLOCK);
say('OOS-2', `a renewal past expiry+GRACE -> ERR_NAME_EXPIRED (${ERR_NAME_EXPIRED}), refunded`, 'SKIP', CLOCK);
say('OOS-3', `MakePermanent past expiry+GRACE -> ERR_NAME_EXPIRED (${ERR_NAME_EXPIRED}), refunded`, 'SKIP', CLOCK);
say('OOS-4', 'R12-1-FIX: a renewal landing in the LAST SECONDS of grace keeps the records', 'SKIP',
    CLOCK + '\n' +
    'This is the highest-value case in the whole file: the registrar rules on grace at\n' +
    'ACCEPTANCE and the item re-rules at DELIVERY, two hops and several seconds later,\n' +
    'against its own still-old expiresAt. Measured before the fix: records wiped in 11\n' +
    'of 24 timing configurations, with MakePermanent (~1000 GRAM) in the same window.');
say('OOS-5', 'R16-2: the MISMATCHED-nonce branch of the item wipe condition', 'SKIP',
    CLOCK + '\n' +
    'The gate is (!authoritative || !sameIssuance) && !isWithinGrace(). Every renewal\n' +
    'this script performs is same-nonce AND inside grace, so only the exempt branch is\n' +
    'exercised. Reaching the other one needs an item that is BOTH past its grace and on\n' +
    'a different issuance from the registry — the R13X-1 / R14-3 divergence state.');
say('OOS-6', "the item's isWithinGrace boundary at exactly expiresAt + GRACE", 'SKIP',
    CLOCK + '\n' +
    'F-10 pins the item to strict `<` so it matches the registrar\'s inclusive `>=` at\n' +
    'the single second where the two could disagree. One character, one second per name\n' +
    'lifecycle — and unreachable without setting the clock to that second.');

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

console.log('\n  ── FINAL STATE ──');
for (const c of FIXTURES) {
    const r = await readReg(c);
    const it = await readItem(c);
    console.log(`  ${c.name}  registry ${ts(r.expiresAt)}${r.permanent ? '  PERMANENT' : ''}`);
    console.log(`  ${' '.repeat([...c.name].length)}  item     ${it.ok ? ts(it.expiresAt) : `unreadable (${it.err})`}` +
                `${it.ok ? `  records ${it.recordCount}  nonce ${it.syncNonce}` : ''}`);
}
try {
    const b1 = await client.getBalance(W1.address);
    const b2 = await client.getBalance(W2.address);
    const br = await client.getBalance(REGISTRAR);
    const t = await readTraction();
    console.log(`  wallet 1 ${ton(b1)} · stranger ${ton(b2)} · registrar ${ton(br)}`);
    if (t.ok) console.log(`  registrar totalRevenue ${ton(t.revenue)} · ` +
                          `${t.names} names · ${t.regs} registrations · ${t.renewals} renewals`);
} catch (e: any) {
    console.log(`  (balances unreadable — ${e?.message ?? e})`);
}
console.log(`\n  Re-running is safe: registered fixtures are reused, and every renewal is`);
console.log(`  headroom-checked against MAX_TOTAL_TERM first. After roughly three runs the`);
console.log(`  fixtures reach the 10-year ceiling and the renewal checks start reporting SKIP`);
console.log(`  with the reason — pass NAME_MAIN / NAME_TRIPLE / NAME_TERM / NAME_SINGLE to`);
console.log(`  start over on fresh names.`);

if (failed.length) {
    console.log(`\n  ✗ ${failed.length} check(s) FAILED:`);
    for (const f of failed) console.log(`      ${f.id}  ${f.label}`);
    console.log('');
    process.exit(1);
}
console.log('\n  ✓ every check passed.\n');
