/**
 * r16-revenue-checks.ts — THE REVENUE SPLIT, PARTNERS AND REFERRALS, MEASURED ON
 * A REAL NODE.
 *
 *   MNEMONIC="…24 words…" npx tsx scripts/r16-revenue-checks.ts
 *
 * Sibling of scripts/r16-localnet-checks.ts, scripts/r16-renewal-checks.ts and
 * scripts/r16-auction-checks.ts, built to the same rules: a REAL MyLocalTon node
 * rather than @ton/sandbox, every read polled and never taken straight off a
 * send, one mnemonic deriving every wallet it needs, per-wallet seqno, refusal
 * probes sent NON-bounceable, and a check-id ledger that prints a summary table
 * and sets the exit code.
 *
 * ============================================================================
 * ⚠ THIS SUITE MUTATES GLOBAL, DEPLOYMENT-WIDE STATE. IT RESTORES IT. READ ON.
 * ============================================================================
 *
 * Partner shares, the public referral rate, KOL overrides and `feeDestination`
 * are NOT per-name — they are single fields (and two maps) in the registrar's
 * Config, and they change the arithmetic of EVERY sale on the deployment. A
 * partner left configured at 30% silently skews every later run of
 * r16-renewal-checks.ts (its own PRICE-* revenue deltas become range checks —
 * it says so, at :909) and of r16-auction-checks.ts (settlement books
 * `hammer - partnerCut`).
 *
 * So this script SNAPSHOTS all four before it touches anything and RESTORES them
 * at the end, in a `finally`, whether it passed, failed or threw:
 *
 *     referralBps()          -> SetReferralBps            (Config.referralBps)
 *     referrerRate(KOL)      -> Set/RemoveReferrerRate    (Config.referrerRates)
 *     partnerShare()         -> RemovePartner x N         (PriceConfig.partners)
 *     feeDestination()       -> SetFeeDestination         (Config.feeDestination)
 *
 * The restore is itself asserted (the REST-* checks) and the summary states, in
 * plain words, whether the deployment was left as it was found. If the process
 * is killed between the snapshot and the restore, an `exit` hook prints the
 * exact wrapper calls needed to put it back by hand.
 *
 * ONE LIMIT, STATED UP FRONT. No getter enumerates partner ADDRESSES —
 * `partnerShare()` returns (combined bps, count) and `partnerBpsOf(addr)` needs
 * an address you already have. This script's own partners are derived from
 * MNEMONIC at fixed walletIds, so a previous run's leftovers ARE enumerable and
 * are cleaned up at startup. A partner configured by ANYTHING ELSE cannot be
 * read back, cannot be restored, and moves every fee under measurement — so the
 * suite refuses to run rather than corrupt the deployment or the numbers.
 *
 * ============================================================================
 * WHAT THIS IS FOR
 * ============================================================================
 *
 * Three parties can be promised a piece of one license fee, and the contract
 * pays all three from ONE incoming message:
 *
 *   partners      up to MAX_PARTNERS=4, COMBINED <= PARTNER_BPS_CEIL=3000 bps
 *   the referrer  the public rate (<= REFERRAL_BPS_CEIL=2000) or that
 *                 referrer's KOL override (<= REFERRAL_KOL_BPS_CEIL=3300)
 *   the registrar whatever is left, which is what `traction()` books
 *
 * Every one of those is a floor division computed independently, and the sends
 * go out with PAY_FEES_SEPARATELY — the contract covers the forward fee so the
 * recipient is made whole. Three things can go wrong and all three cost real
 * money:
 *
 *   1. SOMEONE IS PAID THE WRONG NUMBER. Measured here off the MESSAGE the
 *      registrar actually emitted, not off a balance: `info.value.coins` on a
 *      PAY_FEES_SEPARATELY send is the exact figure the contract chose.
 *   2. THE SHARES OVERRUN THE PRICE. `sum(shares) <= price` must hold at both
 *      caps at once (3000 + 3300 = 6300 bps), and the truncation remainder must
 *      stay with the registrar rather than leaking to a recipient.
 *   3. THE REGISTRAR ENDS THE TRANSACTION POORER. That is R13-1, which is why
 *      `REGISTER_COMPUTE_PER_BYTE` exists. R131-* re-measures it on chain with
 *      both shares at their ceilings.
 *
 * ============================================================================
 * ADMIN OPS THROW. PAID OPS REFUND. THE PROBES TREAT THEM DIFFERENTLY.
 * ============================================================================
 * `SetPartner`, `SetReferralBps`, `SetReferrerRate`, `RemovePartner`,
 * `SetFeeDestination` and `WithdrawFees` are `assert … throw` handlers. R8-12 /
 * R10-1 / R13-2 converted the PAID user paths to `refundAndStop`; the admin
 * paths were deliberately left throwing, because the admin's own key produced
 * the bad message. So a refused admin probe KEEPS its attachment, and that is
 * correct behaviour, not a confiscation finding.
 *
 * Every refusal probe below is therefore sent NON-BOUNCEABLE (R8-12's real-wallet
 * shape) and reported as TWO things: the exit code read off the transaction, and
 * whether the state moved. The "and the money came back" assertion — the one
 * r16-renewal-checks.ts makes on every guard — is applied where it belongs: to
 * FUND-1/2, an under-funded `Reveal` on a name with BOTH shares configured,
 * which must still be refused 406 and refunded IN FULL. That is the check that
 * proves a buyer is not charged less because half the fee is promised away.
 *
 * Admin probes are funded with ADMIN_VALUE (default 0.05 TON) and nothing more,
 * so the retained amount is a rounding error on the project's own contract.
 *
 * ============================================================================
 * THE CHECKS
 * ============================================================================
 *   PRE-*     node, registrar, signer, admin, wiring, and a CLEAN partner slate
 * An id ending in `s` is the STATE twin of the refusal above it: the exit code
 * and "nothing moved" are two different claims and are reported separately.
 *
 *   BASE-1..4    a sale with NO partner and NO referrer: traction() moves by
 *                exactly the fee, and no third-party message is emitted at all
 *   AUTH-1..3    SetPartner / SetReferralBps / WithdrawFees from a NON-ADMIN ->
 *                ERR_NOT_ADMIN (401)  (+ AUTH-1s..3s, state inert)
 *   MCP-1..2     a MASTERCHAIN partner -> ERR_BAD_PARTNER_WC (461), R7-17
 *   CAP-1..9     the combined 3000 bps ceiling on ADD (CAP-1, CAP-3) and on
 *                REPLACE (CAP-5, CAP-6), the ceiling itself accepted (CAP-4),
 *                MAX_PARTNERS=4 (CAP-7), and the zero-bps entry for a NON-member
 *                refused 445 rather than 441 because the bps assert runs FIRST
 *                (CAP-8)  (+ CAP-1s, 3s, 5s, 7s, 8s)
 *   REM-1..4     SetPartner(bps=0) deletes · RemovePartner deletes · RemovePartner
 *                on a non-member -> ERR_PARTNER_NOT_FOUND (446)  (+ REM-3s)
 *   TRAC-1       traction() did NOT move across the whole admin-config section
 *   CAPPAY-1..7  four partners at the 3000 bps cap: every cut exact, sum(shares)
 *                <= price, and the truncation remainder booked as revenue
 *   PART-1..5    ONE partner: the emitted message value is EXACTLY
 *                floor(fee x bps / 10000), traction() moved by fee - that cut,
 *                and the partner's WALLET netted it less its own gas
 *   RB-1..4      SetReferralBps bounds: 2001 -> ERR_BAD_REFERRAL_BPS (423); 2000
 *                (the ceiling exactly) accepted
 *   KOLB-1..3    SetReferrerRate bounds: 3301 -> ERR_BAD_KOL_BPS (424); 3300
 *                accepted — a DIFFERENT code and a HIGHER ceiling
 *   REF-1..5     a sale with a referrer at the PUBLIC rate: exact cut on the
 *                message, the referrer's WALLET delta inside a tolerance derived
 *                from this node's config param 21 (PAY_FEES_SEPARATELY makes them
 *                whole; the recipient still pays its own recv_internal gas), and
 *                the buyer's price unchanged by the referral
 *   KOL-1..4     the per-referrer override takes precedence over the public rate
 *   SELF-1..3    referrer == the buyer AND the payer: R7-13 — no cut, full revenue
 *   MCR-1..3     a MASTERCHAIN referrer: F-11 — no cut, full revenue, nothing sent
 *   RP-1..4      referrer == an existing partner: BOTH paid, in two messages,
 *                and sum(shares) <= price still holds
 *   FUND-1..3    an under-funded Reveal with both shares live -> 406, REFUNDED in
 *                full, inert, and the commitment survives for the real reveal
 *   R131-1..6    both ceilings at once (3000 + 3300 = 6300 bps): shares exact, and
 *                the registrar ends the transaction NET POSITIVE (R13-1)
 *   ACC-1..6     freeBalance() sane, SetFeeDestination moves the target,
 *                WithdrawFees follows it, an over-withdraw ->
 *                ERR_WITHDRAW_EXCEEDS_FREE (449) and sends nothing
 *   R162-1..3    R17-37: WithdrawFees ENFORCES its `to` field. R16-2 recorded that
 *                the field was decoded off the wire and DISCARDED, and these rows
 *                demonstrated that by naming a different address and watching the
 *                money go to feeDestination anyway. `assert(msg.to ==
 *                cfgW.feeDestination) throw ERR_WRONG_FEE_DESTINATION` (476,
 *                registrar :4419) closed it, so they are INVERTED: a foreign `to`
 *                is refused 476 and pays NOBODY, and the matching one (ACC-3)
 *                still pays feeDestination. A PASS means the fix holds.
 *   REST-0..5    the deployment was left exactly as it was found
 *
 * Exit code is non-zero if any check FAILs. WARN and SKIP never fail the run.
 *
 * ============================================================================
 * MONEY
 * ============================================================================
 * Nine registrations at the tier the pool names segment to (6 emoji = Common,
 * 1.5 GRAM at the shipping schedule), each sent with a refunded headroom, plus
 * ~30 admin messages at ADMIN_VALUE, plus a float for five derived wallets. The
 * exact figure is computed from the CHAIN and printed before anything is spent;
 * if wallet 1 is short the script tops it up from the MyLocalTon faucet and,
 * failing that, dies with the precise scripts/fund-localnet.ts command.
 *
 * ============================================================================
 * ENV
 * ============================================================================
 *   MNEMONIC        24 words. REQUIRED. Wallet 1 = the registrar's ADMIN and the
 *                   buyer/payer on every registration.
 *   TON_ENDPOINT    default: the endpoint recorded in deploy-localnet.json
 *   TON_API_KEY     optional
 *   OUT             deploy summary to read. Default deploy-localnet.json
 *   SIGNER_SEED     hex seed of the attestation signer. Default: the one
 *                   recorded in the deploy summary.
 *   WALLET_VERSION  v4 (default) or v5 — wallet 1 only.
 *   NAME_POOL       whitespace/comma separated candidate names. The script takes
 *                   the first NINE that normalise, are NOT already registered,
 *                   and that the chain's checkName() accepts. Defaults to a
 *                   twenty-name pool, which is two clean runs.
 *   NAME_<SLOT>     pin one slot: NAME_BASE NAME_PART NAME_CAPPAY NAME_REF
 *                   NAME_KOL NAME_SELF NAME_MCR NAME_RP NAME_R131
 *   PARTNER_BPS     the single-partner rate for PART-*. Default 700 (7%).
 *   PUBLIC_BPS      the public referral rate for REF-*. Default 1200 (12%).
 *   KOL_BPS         the KOL override for KOL-*. Default 2500 (25%).
 *   ADMIN_VALUE     TON attached to each admin message. Default 0.05.
 *   HEADROOM        TON of refundable excess on each Reveal. Default 1.
 *   WITHDRAW_TON    the ACC-* withdrawal. Default 0.5, clamped to freeBalance/4.
 *   P1..P4/PM/REF/KOL/RM/STRANGER/FEEDEST _WALLET_ID
 *                   subwallet ids, defaults 698983231..698983240. Every one is
 *                   derived from the SAME mnemonic, so none needs a new secret,
 *                   and the range is deliberately clear of r16-localnet-checks
 *                   (698983192), r16-renewal-checks (698983193) and
 *                   r16-auction-checks (698983201..204).
 *   BOUNCEABLE_REFUSALS=1   send refusal probes bounceable, for an A/B.
 *   SKIP_WITHDRAW=1         skip the whole ACC and R162 section.
 *   NO_RESTORE=1            DO NOT restore global config at the end. For
 *                           debugging a failure in place. Says so, loudly.
 *
 * TWO OF THESE MUST NEVER RUN AT ONCE against one deployment — not merely
 * because the wallets collide on seqno, but because the config they both edit is
 * global and the revenue deltas they both measure are shared.
 */
import { readFileSync, existsSync } from 'node:fs';
import {
    Address, Cell, beginCell, internal, toNano, fromNano, SendMode,
    type MessageRelaxed, type TupleItem, type TupleReader, type Transaction,
} from '@ton/core';
import { TonClient, WalletContractV3R2, WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed } from '@ton/crypto';
import {
    regNameHash, commitBody, commitmentHash, revealBody, uriSuffixCell,
    setPartnerBody, removePartnerBody, setReferralBpsBody, setReferrerRateBody,
    removeReferrerRateBody, setFeeDestinationBody, withdrawFeesBody,
    signAttestationV2, ATT_PURPOSE, RegV4Op, TIER_NAMES,
} from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../wrappers/normalization';

// ================================================================= constants
// MIRRORED from contracts/emoji_registrar_v4.tolk at the line noted. Read, not
// guessed. Anything the chain exposes as a getter is read from the chain and
// these are only the cross-check; anything it does not expose is recomputed here
// from the same inputs the contract uses.
const BPS_DENOM = 10000n;                  // :208
const PARTNER_BPS_CEIL = 3000;             // :206  30% COMBINED across all partners
const MAX_PARTNERS = 4;                    // :207
const REFERRAL_BPS_CEIL = 2000;            // :197  public referral max 20%
const REFERRAL_KOL_BPS_CEIL = 3300;        // :198  per-referrer override max 33%
const REFUND_DUST = 10000000n;             // :210  refundExcess pays out only above this
const BASECHAIN = 0;                       // tolk-stdlib common.tolk:401

const ERR_NOT_ADMIN = 401;                 // :364
const ERR_INSUFFICIENT_PAYMENT = 406;      // :368
const ERR_BAD_REFERRAL_BPS = 423;          // :384  public share above REFERRAL_BPS_CEIL
const ERR_BAD_KOL_BPS = 424;               // :385  override above REFERRAL_KOL_BPS_CEIL
const ERR_BAD_PARTNER_BPS = 441;           // :386  combined partner share above 30%
const ERR_TOO_MANY_PARTNERS = 445;         // :387
const ERR_PARTNER_NOT_FOUND = 446;         // :388
const ERR_WITHDRAW_EXCEEDS_FREE = 449;     // :409
const ERR_BAD_PARTNER_WC = 461;            // :421  R7-17, partner payouts basechain-only
// R17-37: WithdrawFees.to must equal cfg.feeDestination. Declared at :944, thrown
// at :4419 — the line that closed R16-2. Section 17 is built around it.
const ERR_WRONG_FEE_DESTINATION = 476;     // :944

/** RejectedRefund's opcode — the body refundAndStop carries back. :1982 */
const OP_REJECTED_REFUND = 0x7e3a11c5;

// ---------------------------------------------------------------- plumbing
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const uq = (a: Address) => a.toString({ bounceable: false, urlSafe: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const short = (a: Address | null) => (a ? eq(a).slice(0, 10) + '…' : '(none)');
const ton = (v: bigint) => `${fromNano(v)} TON`;
/** Every money figure that matters is printed BOTH ways. The nanoton is evidence. */
const gram = (n: bigint) => `${fromNano(n)} TON  (${n.toString()} nanoton)`;
const abs = (n: bigint) => (n < 0n ? -n : n);
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;

/**
 * Pre-snapshot this exits. AFTER the snapshot it THROWS, so the `finally` that
 * restores the deployment's global config always gets to run. A `process.exit`
 * in the middle of a partner ladder is exactly how a 30% partner gets left
 * behind on a shared deployment.
 */
class Bail extends Error {}
let SNAPSHOT_TAKEN = false;
const die = (m: string): never => {
    if (SNAPSHOT_TAKEN) throw new Bail(m);
    console.error('\n  ✗ ' + m + '\n');
    process.exit(1);
};

/** Pull a TVM exit code out of whatever the HTTP client wrapped it in. */
function exitOf(e: any): number | null {
    const m = /exit_code[":\s]*(-?\d+)/.exec(e?.message ?? String(e));
    return m ? Number(m[1]) : null;
}
function why(e: any): string {
    const c = exitOf(e);
    return c === null ? (e?.message ?? String(e)) : `exit ${c}`;
}

/** Distinct per message so every send can find its own transaction. */
let QID = BigInt(Math.floor(Date.now() / 1000)) * 1000n;
const qid = (): bigint => { QID += 1n; return QID; };

// ---------------------------------------------------------------- the ledger
type Status = 'PASS' | 'FAIL' | 'WARN' | 'SKIP';
interface Result { id: string; label: string; status: Status; detail: string }
const RESULTS: Result[] = [];

function say(id: string, label: string, status: Status, detail = '') {
    RESULTS.push({ id, label, status, detail });
    const mark = status === 'PASS' ? '✓' : status === 'FAIL' ? '✗' : status === 'WARN' ? '⚠' : '·';
    console.log(`  ${mark} ${status.padEnd(4)} ${id.padEnd(10)} ${label}`);
    if (detail) for (const line of detail.split('\n')) console.log(`         ${line}`);
}
const assert = (id: string, label: string, ok: boolean, detail = '') =>
    say(id, label, ok ? 'PASS' : 'FAIL', ok ? '' : detail);

/** Mark a whole block SKIPped with one reason, so every id appears every run. */
function skipAll(ids: [string, string][], reason: string) {
    for (const [id, label] of ids) say(id, label, 'SKIP', reason);
}

// ---------------------------------------------------------------- inputs
const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) die(`${DEP} not found — run scripts/deploy-localnet.ts first`);
let D: any;
try { D = JSON.parse(readFileSync(DEP, 'utf8')); }
catch (e: any) { die(`${DEP} is not valid JSON — ${e?.message ?? e}`); }
if (!D.registrar) die(`${DEP} has no registrar — re-run scripts/deploy-localnet.ts`);

const RAW = process.env.TON_ENDPOINT ?? D.endpoint ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');

/** A bps knob from the environment, bounded by the ceiling the contract enforces. */
function bpsEnv(name: string, dflt: number, ceil: number, floor = 1): number {
    const v = Number(process.env[name] ?? dflt);
    if (!Number.isInteger(v) || v < floor || v > ceil)
        die(`${name} must be a whole number in [${floor}, ${ceil}] — the contract's own ` +
            `ceiling;\n    got "${process.env[name]}"`);
    return v;
}
/** The single-partner rate. Kept clear of the 3000 cap so CAP-* owns that edge. */
const PARTNER_BPS = bpsEnv('PARTNER_BPS', 700, PARTNER_BPS_CEIL);
const PUBLIC_BPS = bpsEnv('PUBLIC_BPS', 1200, REFERRAL_BPS_CEIL);
const KOL_BPS = bpsEnv('KOL_BPS', 2500, REFERRAL_KOL_BPS_CEIL);
if (KOL_BPS === PUBLIC_BPS)
    die(`KOL_BPS and PUBLIC_BPS are both ${KOL_BPS}. KOL-* proves the override takes\n` +
        `    PRECEDENCE over the public rate, which is unobservable when the two agree.`);

function tonEnv(name: string, dflt: string): bigint {
    const raw = process.env[name] ?? dflt;
    try { return toNano(raw); } catch { return die(`${name} is not a TON amount: "${raw}"`); }
}
const ADMIN_VALUE = tonEnv('ADMIN_VALUE', '0.05');
const HEADROOM = tonEnv('HEADROOM', '1');
const WITHDRAW_TON = tonEnv('WITHDRAW_TON', '0.5');
const FUND_AMOUNT = process.env.FUND_AMOUNT ?? '30';
try { toNano(FUND_AMOUNT); } catch { die(`FUND_AMOUNT is not a TON amount: "${FUND_AMOUNT}"`); }
if (HEADROOM <= REFUND_DUST)
    die(`HEADROOM (${ton(HEADROOM)}) must exceed REFUND_DUST (${ton(REFUND_DUST)}, registrar :210)\n` +
        `    or refundExcess keeps the excess and every "the change came back" line lies.`);

const REFUSAL_BOUNCE = process.env.BOUNCEABLE_REFUSALS === '1';
const SKIP_WITHDRAW = process.env.SKIP_WITHDRAW === '1';
const NO_RESTORE = process.env.NO_RESTORE === '1';

const words = (process.env.MNEMONIC ?? '').trim().split(/\s+/).filter(Boolean);
if (words.length !== 24) die(`MNEMONIC (24 words) is required; got ${words.length}`);

const SIGNER_SEED_HEX = process.env.SIGNER_SEED ?? D.signerSeed;
if (!SIGNER_SEED_HEX)
    die(`no signer seed. ${DEP} carries no signerSeed and SIGNER_SEED is unset.\n` +
        `    Every issuance path needs a signed attestation, so no fixture can be\n` +
        `    registered. Re-run scripts/deploy-localnet.ts, or pass SIGNER_SEED=<64 hex>.`);

// ---------------------------------------------------------------- the names
// NINE registrations, because a name can be sold once and each measurement is of
// a SALE. The pool is consumed in order; anything already registered is skipped,
// so the default twenty names are two clean runs. After that, pass NAME_POOL.
const POOL_DEFAULT = [
    '🍄🌵🌻🍋🥝🫐', '🐳🦈🐠🦑🦐🪸', '🎺🎻🪕🥁🪈🎷', '🧊🔥🌊🌪️🌈☄️',
    '🚂🚁🛰️🚤🛵🛹', '🧁🍩🍪🥐🥨🍿', '⛺🏰🗼🎡🎢🎠', '🪴🌲🌴🍁🌾🌷',
    '🥇🏆🎯🎲🎳🪀', '🧭🔭🔬🧬🩺💉', '🪙💎🔑🗝️🧲🪜', '🦔🦡🦫🦦🦥🐿️',
    '🫖🍵🧉🥤🧋🍶', '🪟🪞🛋️🪑🚪🧹', '🛼🪂🏹🥊🥋🛷', '🐌🐛🦋🐝🐞🦗',
    '🧀🥓🥚🧇🥞🍞', '🎨🖌️🖍️📐📏🧮', '🍇🍈🍉🍊🍌🍍', '🌍🌎🌏🌑🌒🌓',
];
const POOL = (process.env.NAME_POOL
    ? process.env.NAME_POOL.split(/[\s,]+/).filter(Boolean)
    : POOL_DEFAULT);

/** The nine measurement slots, in the order they are spent. */
const SLOTS = [
    ['BASE',   'NAME_BASE',   'no partner, no referrer — the clean baseline'],
    ['PART',   'NAME_PART',   'one partner at PARTNER_BPS'],
    ['CAPPAY', 'NAME_CAPPAY', 'four partners at the combined 3000 bps cap'],
    ['REF',    'NAME_REF',    'a referrer at the PUBLIC rate'],
    ['KOL',    'NAME_KOL',    'a referrer with a KOL override'],
    ['SELF',   'NAME_SELF',   'referrer == the buyer and the payer (R7-13)'],
    ['MCR',    'NAME_MCR',    'a MASTERCHAIN referrer (F-11)'],
    ['RP',     'NAME_RP',     'referrer == an existing partner'],
    ['R131',   'NAME_R131',   'both ceilings at once — 3000 + 3300 bps (R13-1)'],
] as const;
type SlotKey = typeof SLOTS[number][0];

interface NameCtx {
    slot: SlotKey; name: string; units: number; hash: bigint;
    content: Cell; bytes: number; pinned: boolean;
}
/** Local normalisation only. The CHAIN's checkName() is asked before spending. */
function ctxOf(slot: SlotKey, input: string, pinned: boolean): NameCtx | string {
    const n = normalizeEmojiName(input);
    if (!n.ok) return `"${input}" does not normalise — reason: ${n.reason}` +
                     (n.suggestion ? ` (try ${n.suggestion})` : '');
    if (n.emojiCount < 2)
        return `"${n.canonical}" is a SINGLE. Singles are auction/AdminMint only — Reveal ` +
               `refuses them with ERR_SINGLE_LOCKED (427).`;
    return {
        slot, name: n.canonical, units: n.emojiCount, hash: regNameHash(n.canonical),
        content: uriSuffixCell(n.canonical),
        bytes: Buffer.from(n.canonical, 'utf8').length, pinned,
    };
}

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
interface Actor {
    label: string; address: Address; secretKey: Buffer; opened: WalletLike;
    walletId: number | null; workchain: number;
}

const kp = await mnemonicToPrivateKey(words);
let signer: { publicKey: Buffer; secretKey: Buffer };
try { signer = keyPairFromSeed(Buffer.from(SIGNER_SEED_HEX, 'hex')); }
catch (e: any) { die(`SIGNER_SEED is not a usable 32-byte hex seed — ${e?.message ?? e}`); }

function walletIdEnv(name: string, dflt: number): number {
    const v = Number(process.env[name] ?? dflt);
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff)
        die(`${name} must be a uint32; got "${process.env[name]}"`);
    return v;
}
/** Same key, different subwallet id: deterministic, needs no second mnemonic. */
function derived(label: string, envName: string, dflt: number, workchain: 0 | -1): Actor {
    const walletId = walletIdEnv(envName, dflt);
    const c = WalletContractV4.create({ workchain, publicKey: kp.publicKey, walletId });
    return {
        label, address: c.address, secretKey: kp.secretKey, walletId, workchain,
        opened: client.open(c) as unknown as WalletLike,
    };
}

const w1contract = (process.env.WALLET_VERSION ?? 'v4') === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });
const W1: Actor = {
    label: 'wallet 1 (admin/buyer)', address: w1contract.address, secretKey: kp.secretKey,
    walletId: null, workchain: 0,
    opened: client.open(w1contract) as unknown as WalletLike,
};
// 698983231.. — deliberately clear of r16-localnet-checks (…192), r16-renewal-checks
// (…193) and r16-auction-checks (…201-204), so the four suites never collide on a
// seqno or on a float.
const P1 = derived('partner 1', 'P1_WALLET_ID', 698983231, 0);
const P2 = derived('partner 2', 'P2_WALLET_ID', 698983232, 0);
const P3 = derived('partner 3', 'P3_WALLET_ID', 698983233, 0);
const P4 = derived('partner 4', 'P4_WALLET_ID', 698983234, 0);
const PM = derived('partner MC', 'PM_WALLET_ID', 698983235, -1);   // R7-17 lever
const REF = derived('referrer', 'REF_WALLET_ID', 698983236, 0);
const KOL = derived('referrer KOL', 'KOL_WALLET_ID', 698983237, 0);
const RM = derived('referrer MC', 'RM_WALLET_ID', 698983238, -1);  // F-11 lever
const STRANGER = derived('stranger', 'STRANGER_WALLET_ID', 698983239, 0);
const FEEDEST = derived('fee dest 2', 'FEEDEST_WALLET_ID', 698983240, 0);
const PARTNERS = [P1, P2, P3, P4];
const ALL_DERIVED = [P1, P2, P3, P4, PM, REF, KOL, RM, STRANGER, FEEDEST];

{
    const seen = new Map<string, string>([[eq(W1.address), W1.label]]);
    for (const a of ALL_DERIVED) {
        const k = eq(a.address);
        if (seen.has(k))
            die(`${a.label} derived to the SAME address as ${seen.get(k)} (${k}).\n` +
                `    Its walletId ${a.walletId} collides — pick another. Every identity in this\n` +
                `    suite must be distinct: the referral guard is a HASH comparison\n` +
                `    (referrerHash != buyerHash && != payerHash, registrar :2516-2517), so two\n` +
                `    roles sharing an address silently disables the payout under test.`);
        seen.set(k, a.label);
    }
}

let REGISTRAR: Address, COLLECTION: Address | null = null;
try { REGISTRAR = Address.parse(D.registrar); }
catch (e: any) { die(`${DEP} holds an unparseable registrar address — ${e?.message ?? e}`); }
try { if (D.collection) COLLECTION = Address.parse(D.collection); } catch { COLLECTION = null; }

console.log(`\n  ══ R16 REVENUE / PARTNER / REFERRAL CHECKS ══`);
console.log(`  endpoint    ${BASE}`);
console.log(`  registrar   ${eq(REGISTRAR)}`);
console.log(`  collection  ${COLLECTION ? eq(COLLECTION) : '(none in ' + DEP + ')'}`);
console.log(`  wallet 1    ${eq(W1.address)}   (${process.env.WALLET_VERSION ?? 'v4'})`);
const LBLW = Math.max(...ALL_DERIVED.map(a => a.label.length));
for (const a of ALL_DERIVED)
    console.log(`  ${a.label.padEnd(LBLW)} ${eq(a.address)}   (v4, walletId ${a.walletId}` +
                `${a.workchain === -1 ? ', MASTERCHAIN' : ''})`);
console.log(`  rates       partner ${PARTNER_BPS} bps (${pct(PARTNER_BPS)}) · public referral ` +
            `${PUBLIC_BPS} bps (${pct(PUBLIC_BPS)}) · KOL ${KOL_BPS} bps (${pct(KOL_BPS)})`);
console.log(`  refusals    sent ${REFUSAL_BOUNCE ? 'BOUNCEABLE (BOUNCEABLE_REFUSALS=1)'
                               : 'NON-BOUNCEABLE — the shape a real wallet uses (R8-12)'}`);

// ---------------------------------------------------------------- sending
async function send(actor: Actor, to: Address, value: bigint, body: Cell, note: string,
                    bounce = true): Promise<boolean> {
    let seqno: number;
    try { seqno = await actor.opened.getSeqno(); }
    catch (e: any) {
        console.log(`     ⚠ cannot read ${actor.label}'s seqno — ${e?.message ?? e}`);
        console.log(`       Is ${BASE} reachable?  curl ${BASE}/getMasterchainInfo`);
        return false;
    }
    console.log(`     -> ${actor.label} seqno ${seqno}: ${note} (${ton(value)}` +
                `${bounce ? '' : ', NON-bounceable'})`);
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
            console.log(`     ⚠ ${actor.label} could not send "${note}" — ${e?.message ?? e}`);
            console.log(`       A 'not enough balance' here means the wallet is short:`);
            console.log(`         npx tsx scripts/fund-localnet.ts ${uq(actor.address)} ${FUND_AMOUNT}`);
            return false;
        }
        // Real node: the seqno bump only proves the EXTERNAL landed. The internal
        // message it carried is still in flight, so callers must poll afterwards.
        for (let i = 0; i < 40; i++) {
            await sleep(1500);
            let now: number;
            try { now = await actor.opened.getSeqno(); } catch { continue; }
            if (now > seqno) { await sleep(3000); return true; }
        }
        if (attempt < SEND_ATTEMPTS)
            console.log(`     ⚠ ${actor.label}'s seqno did not move in 60s — the external most likely ` +
                        `expired (validUntil is 60s). Resending at the SAME seqno ${seqno} ` +
                        `(attempt ${attempt + 1}/${SEND_ATTEMPTS}).`);
    }
    console.log(`     ⚠ ${actor.label}'s seqno never advanced after "${note}" — ${SEND_ATTEMPTS} attempt(s).`);
    console.log(`       Either the node stopped producing blocks, the wallet is unfunded, or a`);
    console.log(`       second copy of this script is racing the same mnemonic:`);
    console.log(`         curl ${BASE}/getMasterchainInfo`);
    console.log(`         balance of ${eq(actor.address)}`);
    return false;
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
const cellArg = (c: Cell): TupleItem => ({ type: 'cell', cell: c });
/** An `address` parameter is a slice on the TVM stack. */
const addrArg = (a: Address): TupleItem =>
    ({ type: 'slice', cell: beginCell().storeAddress(a).endCell() });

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
async function addr(at: Address, method: string, args: TupleItem[] = []): Promise<Address | null> {
    const r = await gm(at, method, args);
    if (!r.ok) return null;
    try { return r.stack!.readAddressOpt(); } catch { return null; }
}
async function balanceOf(a: Address): Promise<bigint> {
    try { return await client.getBalance(a); } catch { return -1n; }
}
/** Poll until the balance stops moving — a payout lands AFTER the seqno bump. */
async function settledBalance(a: Address, gapMs = 4000, tries = 15): Promise<bigint> {
    let last = await balanceOf(a);
    let stable = 0;
    for (let i = 0; i < tries; i++) {
        await sleep(gapMs);
        const now = await balanceOf(a);
        if (now < 0n) continue;
        if (now === last) { if (++stable >= 2) return now; }
        else { stable = 0; last = now; }
    }
    return last;
}

// --- the four global fields, each read defensively ---------------------------
const readReferralBps = () => num(REGISTRAR, 'referralBps');
const readReferrerRate = (a: Address) => num(REGISTRAR, 'referrerRate', [addrArg(a)]);
const readPartnerBps = (a: Address) => num(REGISTRAR, 'partnerBpsOf', [addrArg(a)]);
const readFeeDestination = () => addr(REGISTRAR, 'feeDestination');
const readFreeBalance = () => big(REGISTRAR, 'freeBalance');

/** partnerShare(): (combined bps, count). :4297 */
async function readPartnerShare(): Promise<{ ok: boolean; bps: number; count: number }> {
    const r = await gm(REGISTRAR, 'partnerShare');
    if (!r.ok) return { ok: false, bps: -1, count: -1 };
    try { return { ok: true, bps: r.stack!.readNumber(), count: r.stack!.readNumber() }; }
    catch { return { ok: false, bps: -1, count: -1 }; }
}

/** traction(): (totalRevenue, totalNames, totalRegistrations, totalRenewals). :4290 */
interface Traction { ok: boolean; revenue: bigint; names: number; regs: number; renewals: number }
async function readTraction(): Promise<Traction> {
    const out: Traction = { ok: false, revenue: 0n, names: 0, regs: 0, renewals: 0 };
    const r = await gm(REGISTRAR, 'traction');
    if (!r.ok) return out;
    try {
        out.revenue = r.stack!.readBigNumber();
        out.names = r.stack!.readNumber();
        out.regs = r.stack!.readNumber();
        out.renewals = r.stack!.readNumber();
        out.ok = true;
    } catch { /* leave ok false */ }
    return out;
}

/**
 * The CHAIN's clock, not this machine's. Attestations are bounded BOTH ways —
 * `nowTime <= sigValidUntil <= nowTime + MAX_SIG_WINDOW` (3600s) — so a host
 * clock an hour out cannot sign a valid reveal at all.
 */
async function chainNow(): Promise<number> {
    try {
        const txs = await client.getTransactions(REGISTRAR, { limit: 1 });
        if (txs.length && txs[0].now) return txs[0].now;
    } catch { /* fall through */ }
    return Math.floor(Date.now() / 1000);
}

// ============================================================ reading transactions
// THE WHOLE POINT OF THIS SUITE LIVES HERE. A balance delta cannot distinguish
// "the registrar paid the partner 0.105 GRAM" from "the registrar paid 0.104 and
// the wallet's own gas made up the difference". The MESSAGE can: on a
// PAY_FEES_SEPARATELY send the contract covers the forward fee out of its own
// float, so `info.value.coins` is EXACTLY the number the contract computed.
//
// The HTTP API hands back the transaction BOC and @ton/ton parses it, so the
// compute and ACTION phases are readable over plain jsonRPC. If that ever stops
// working the suite degrades to balance assertions rather than silently passing:
// TX_READS goes false and every affected check says so on its own line.
let TX_READS = true;
let TX_READS_NOTE = '';

interface OutMsg {
    dest: Address | null; value: bigint; fwdFee: bigint;
    op: number | null; reason: number | null; bodyBits: number;
}
interface TxView {
    found: boolean; err: string;
    lt: bigint; now: number; inValue: bigint;
    exit: number | null; skipReason: string | null; aborted: boolean | null;
    actionSuccess: boolean | null; actionCode: number | null;
    totalActions: number | null; skippedActions: number | null;
    totalFwdFees: bigint | null; totalActionFees: bigint | null;
    totalFees: bigint; out: OutMsg[];
}
const NO_TX = (err: string): TxView => ({
    found: false, err, lt: 0n, now: 0, inValue: 0n, exit: null, skipReason: null,
    aborted: null, actionSuccess: null, actionCode: null, totalActions: null,
    skippedActions: null, totalFwdFees: null, totalActionFees: null,
    totalFees: 0n, out: [],
});

function headOf(body: Cell): { op: number; qid: bigint } | null {
    try {
        const s = body.beginParse();
        if (s.remainingBits < 96) return null;
        return { op: s.loadUint(32), qid: s.loadUintBig(64) };
    } catch { return null; }
}

function parseTx(t: Transaction): TxView {
    const v = NO_TX('');
    v.found = true;
    v.lt = t.lt;
    v.now = t.now;
    try { v.totalFees = t.totalFees.coins; } catch { /* leave 0 */ }
    const im: any = t.inMessage;
    if (im && im.info?.type === 'internal') v.inValue = im.info.value.coins as bigint;
    const d: any = t.description;
    const cp = d?.computePhase;
    if (cp?.type === 'vm') v.exit = cp.exitCode ?? null;
    else if (cp?.type === 'skipped') v.skipReason = String(cp.reason ?? 'unknown');
    v.aborted = d?.aborted ?? null;
    const ap = d?.actionPhase;
    if (ap) {
        v.actionSuccess = ap.success ?? null;
        v.actionCode = ap.resultCode ?? null;
        v.totalActions = ap.totalActions ?? null;
        v.skippedActions = ap.skippedActions ?? null;
        v.totalFwdFees = ap.totalFwdFees ?? 0n;
        v.totalActionFees = ap.totalActionFees ?? 0n;
    }
    try {
        for (const m of t.outMessages.values()) {
            const info: any = m.info;
            if (info?.type !== 'internal') continue;
            const h = headOf(m.body);
            let reason: number | null = null;
            if (h && h.op === OP_REJECTED_REFUND) {
                try {
                    const s = m.body.beginParse();
                    s.loadUint(32); s.loadUintBig(64);
                    reason = s.loadUint(32);
                } catch { reason = null; }
            }
            let bodyBits = 0;
            try { bodyBits = m.body.beginParse().remainingBits; } catch { /* leave 0 */ }
            v.out.push({
                dest: info.dest ?? null, value: info.value.coins as bigint,
                fwdFee: (info.forwardFee ?? 0n) as bigint,
                op: h ? h.op : null, reason, bodyBits,
            });
        }
    } catch { /* an unreadable out-message list is not fatal */ }
    return v;
}

/** The tx on `at` whose INBOUND message carries exactly (op, queryId). */
async function txFor(at: Address, op: number, queryId: bigint,
                     tries = 25, gapMs = 2500): Promise<TxView> {
    let lastErr = '';
    for (let i = 0; i < tries; i++) {
        await sleep(gapMs);
        let txs: Transaction[];
        try { txs = await client.getTransactions(at, { limit: 24 }); }
        catch (e: any) { lastErr = e?.message ?? String(e); continue; }
        for (const t of txs) {
            const im: any = t.inMessage;
            if (!im || im.info?.type !== 'internal') continue;
            const h = headOf(im.body);
            if (!h || h.op !== op || h.qid !== queryId) continue;
            return parseTx(t);
        }
    }
    if (lastErr && TX_READS) { TX_READS = false; TX_READS_NOTE = lastErr; }
    return NO_TX(lastErr || `no tx on ${eq(at)} carried op 0x${op.toString(16)} queryId ${queryId}`);
}

function describe(tx: TxView): string {
    if (!tx.found) return `(no transaction read: ${tx.err})`;
    const bits = [
        `exit ${tx.exit === null ? 'skipped:' + tx.skipReason : tx.exit}`,
        `aborted ${tx.aborted}`,
        `action success=${tx.actionSuccess} code=${tx.actionCode} ` +
        `total=${tx.totalActions} skipped=${tx.skippedActions}`,
        `inValue ${tx.inValue}`,
        `totalFees ${tx.totalFees}`,
    ];
    const outs = tx.out.map(o =>
        `        out -> ${o.dest ? eq(o.dest) : '(none)'}  ${o.value} nanoton  ` +
        `fwd ${o.fwdFee}` +
        (o.op !== null ? `  op 0x${o.op.toString(16)}` : o.bodyBits === 0 ? '  (empty body)' : '') +
        (o.reason !== null ? `  reason ${o.reason}` : ''));
    return bits.join('  ') + (outs.length ? '\n' + outs.join('\n') : '\n        (no out messages)');
}

/** Every out message of `tx` that went to `dest`. */
const outsTo = (tx: TxView, dest: Address): OutMsg[] =>
    tx.out.filter(o => o.dest !== null && o.dest.equals(dest));
/** What `tx` sent to `dest`, summed. 0n when nothing was sent. */
const sumTo = (tx: TxView, dest: Address): bigint =>
    outsTo(tx, dest).reduce((a, o) => a + o.value, 0n);
/** The RejectedRefund reason on a refund-and-stop, or null. */
function refusalReason(tx: TxView): number | null {
    for (const o of tx.out) if (o.op === OP_REJECTED_REFUND && o.reason !== null) return o.reason;
    return null;
}
/**
 * What the registrar KEPT on this transaction, to the nanoton.
 *
 * balanceAfter - balanceBefore = inValue - totalFees - Σ(out.value + out.fwdFee)
 *
 * `totalFees` already contains the storage, gas and ACTION-fee portions; each
 * out message carries the REMAINDER of its forward fee separately. This is the
 * figure R13-1 is about: at the two ceilings, on a long name, at the bottom of
 * the price surface, it used to be able to go NEGATIVE.
 */
function registrarNet(tx: TxView): bigint {
    let out = 0n;
    for (const o of tx.out) out += o.value + o.fwdFee;
    return tx.inValue - tx.totalFees - out;
}

// ================================================ the node's own fee schedule
// Ported from scripts/r16-auction-checks.ts (:630-735) for the same reason it
// exists there: the recipient's WALLET delta is the payout MINUS that wallet's
// own recv_internal gas, and that is a property of the NODE, not the contract.
// MyLocalTon charges 1000 nanoton/gas against @ton/sandbox's 66.67 and mainnet's
// 400, so a hardcoded tolerance produces a false FAIL on one of the three.
// @ton/ton has no getConfigParam, so this goes straight at ton-http-api.
const MAINNET_GAS_PRICE = 400n;         // config 21 gas_price 26214400 / 65536
const MAINNET_BC_LUMP = 400000n;        // config 25 lump_price (0.0004 GRAM)
const MAINNET_MC_LUMP = 10000000n;      // config 24 lump_price (0.01   GRAM)

interface NodeFees {
    ok: boolean; gasPrice: bigint; bcLump: bigint; mcLump: bigint; err: string;
}
const FEES: NodeFees = { ok: false, gasPrice: 0n, bcLump: 0n, mcLump: 0n, err: '' };

async function configParamCell(id: number): Promise<Cell | null> {
    try {
        const headers: Record<string, string> = {};
        if (process.env.TON_API_KEY) headers['X-API-Key'] = process.env.TON_API_KEY;
        const r = await fetch(`${BASE}/getConfigParam?config_id=${id}`, { headers });
        if (!r.ok) return null;
        const j: any = await r.json();
        const b64 = j?.result?.config?.bytes ?? j?.result?.bytes;
        return b64 ? Cell.fromBase64(b64) : null;
    } catch { return null; }
}
/** GasLimitsPrices. gas_flat_pfx#d1 may wrap gas_prices#dd / gas_prices_ext#de. */
function parseGasPrice(c: Cell | null): bigint | null {
    if (!c) return null;
    try {
        const s = c.beginParse();
        let tag = s.loadUint(8);
        if (tag === 0xd1) { s.loadUintBig(64); s.loadUintBig(64); tag = s.loadUint(8); }
        if (tag !== 0xdd && tag !== 0xde) return null;
        return s.loadUintBig(64) / 65536n;   // 2^-16 nanograms per gas unit -> nanoton
    } catch { return null; }
}
/** msg_forward_prices#ea lump_price:uint64 … — lump_price is nanotons outright. */
function parseLumpPrice(c: Cell | null): bigint | null {
    if (!c) return null;
    try {
        const s = c.beginParse();
        if (s.loadUint(8) !== 0xea) return null;
        return s.loadUintBig(64);
    } catch { return null; }
}
async function readNodeFees(): Promise<void> {
    const gas = parseGasPrice(await configParamCell(21));
    const bc = parseLumpPrice(await configParamCell(25));
    const mc = parseLumpPrice(await configParamCell(24));
    if (gas === null || bc === null || mc === null) {
        FEES.err = `param 21 ${gas === null ? 'unreadable' : gas} · ` +
                   `param 25 ${bc === null ? 'unreadable' : bc} · ` +
                   `param 24 ${mc === null ? 'unreadable' : mc}`;
        console.log(`  ⚠ could not read this node's fee schedule (${FEES.err}).`);
        console.log(`    REF-4 / KOL-4 fall back to a fixed ${FALLBACK_NOISE} nanoton tolerance;`);
        console.log(`    the EXACT assertions (REF-2, KOL-2) read the emitted message and are`);
        console.log(`    unaffected — they are the ones that prove the contract's arithmetic.`);
        return;
    }
    FEES.ok = true; FEES.gasPrice = gas; FEES.bcLump = bc; FEES.mcLump = mc;
    console.log(`  ✓ fee schedule: gas ${gas} nanoton/gas · forward lump basechain ${bc} · ` +
                `masterchain ${mc}`);
    console.log(`    mainnet for comparison: gas ${MAINNET_GAS_PRICE} · lump ` +
                `${MAINNET_BC_LUMP} / ${MAINNET_MC_LUMP}`);
}
/** Fixed fallback: ~2000 gas at 950 nanoton/gas. Only if the params are unreadable. */
const FALLBACK_NOISE = 2_000_000n;
/**
 * What the RECIPIENT's own wallet spends accepting one payout, plus slack.
 *
 * The payout carries PAY_FEES_SEPARATELY, so the REGISTRAR covers the forwarding —
 * but the receiving wallet still runs its own recv_internal, and THAT gas comes
 * out of the amount credited. A V4's recv_internal for a plain transfer is a few
 * hundred gas; 2000 is a comfortable ceiling, and 100,000 nanoton on top absorbs
 * the wallet's storage rent between the two balance reads.
 */
const recipientNoise = (): bigint =>
    FEES.ok ? FEES.gasPrice * 2000n + 100_000n : FALLBACK_NOISE;
const recipientNoiseWhy = (): string =>
    FEES.ok ? `${recipientNoise()} nanoton = gasPrice ${FEES.gasPrice} x 2000 gas + 100000 rent slack`
            : `${FALLBACK_NOISE} nanoton (fixed fallback — the node's gas price was unreadable)`;

/**
 * R25-L6. What a REFUSED Reveal may cost the sender and still count as
 * "the money came back".
 *
 * This was a flat `toNano('0.2')` at the FUND-* block, and it is the last
 * hardcoded tolerance in this file — exactly what the header of this section
 * says must not exist ("a hardcoded tolerance produces a false FAIL on one of
 * the three"). It is the same class of staleness as the 0.21 -> 0.04 transfer
 * floor R16 already corrected: 0.2 GRAM is a MAINNET-sized figure, and this
 * node charges 1000 nanoton/gas against mainnet's 400.
 *
 * Measured on MyLocalTon: a 30-byte name's refused Reveal cost the buyer
 * 209,335,000 nanoton net against totalFees 208,668,828, with the refund
 * plainly emitted (op 0x7e3a11c5, reason 406). A true refund, failing a
 * tolerance that had nothing to do with this node. A 24-byte name on the same
 * chain cost 181,569,023 and squeaked under 0.2 — so the old constant was not
 * passing because it was right, it was passing because the name was short.
 *
 * The bound used instead is the registrar's OWN quote for a registration's
 * compute — `30000000` flat + `MAX_PARTNERS * 2000000` forwarding + `nameBytes
 * * REGISTER_COMPUTE_PER_BYTE` (registrar :1478 and :1597) — scaled by this
 * node's gas price. The refusal path is a strict SUBSET of that work: it runs
 * assertCanonicalName and stops at the `paid < cost + ops` guard (:2526). So
 * this is a ceiling derived from the contract and the chain, not a fit to the
 * measurement.
 *
 * `MINT_VALUE_FUNDED` is deliberately NOT included even though
 * `registerOpsBudget` carries it: a refused Reveal never forwards it. That
 * keeps the allowance roughly 6x below the price being probed, so "the
 * registrar refused but kept the payment" still fails this assertion — which
 * is the entire point of FUND-2.
 */
const REGISTRAR_FLAT_COMPUTE    = 30_000_000n;   // registrar :1483
const REGISTRAR_PARTNER_FWD     = BigInt(MAX_PARTNERS) * 2_000_000n;
const REGISTER_COMPUTE_PER_BYTE = 3_000_000n;    // registrar :1597 (R23)
const LEGACY_REFUND_TOLERANCE   = toNano('0.2'); // the flat figure this replaces
const refusalAllowance = (bytes: number): bigint => {
    if (!FEES.ok) return LEGACY_REFUND_TOLERANCE;
    const mainnetPriced = REGISTRAR_FLAT_COMPUTE + REGISTRAR_PARTNER_FWD
                        + BigInt(bytes) * REGISTER_COMPUTE_PER_BYTE;
    return mainnetPriced * FEES.gasPrice / MAINNET_GAS_PRICE + recipientNoise();
};
const refusalAllowanceWhy = (bytes: number): string =>
    FEES.ok
        ? `${refusalAllowance(bytes)} nanoton = (${REGISTRAR_FLAT_COMPUTE} flat + `
          + `${REGISTRAR_PARTNER_FWD} partner fwd + ${bytes} bytes x ${REGISTER_COMPUTE_PER_BYTE}) `
          + `x gasPrice ${FEES.gasPrice}/${MAINNET_GAS_PRICE} + ${recipientNoise()} wallet noise`
        : `${LEGACY_REFUND_TOLERANCE} nanoton (flat fallback — the node's gas price was unreadable)`;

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
    const before = await balanceOf(to);
    console.log(`     faucet ${ton(bal)} -> ${uq(to)} (${ton(before)}), sending ${ton(amount)}`);
    try {
        const seqno = await opened.getSeqno();
        await opened.sendTransfer({
            seqno, secretKey: fkp.secretKey,
            sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
            // NON-bounceable: the target may never have been deployed, and a send to
            // the EQ form of a non-existent account bounces straight back. That is the
            // single most common way a localnet rehearsal appears to "lose" its funding.
            messages: [internal({ to, value: amount, bounce: false, body: 'r16 revenue checks funding' })],
        });
        for (let i = 0; i < 40; i++) { await sleep(1500); if (await opened.getSeqno() > seqno) break; }
    } catch (e: any) {
        console.log(`     ⚠ the faucet transfer failed — ${e?.message ?? e}`);
        return false;
    }
    const got = await until(`${label} to be funded`, () => balanceOf(to),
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
    let bal = await balanceOf(actor.address);
    if (bal < 0n) { console.log(`     ⚠ cannot read ${actor.label}'s balance`); bal = 0n; }
    console.log(`     ${actor.label} balance ${ton(bal)} (floor ${ton(floor)})`);
    if (bal >= floor) return true;
    // Ask for whatever actually clears the floor, not a fixed handout — a short
    // wallet fails much later and much less legibly.
    const want = floor - bal + toNano('2');
    const amount = want > toNano(FUND_AMOUNT) ? want : toNano(FUND_AMOUNT);
    console.log(`     below the floor — topping up from the localnet faucet`);
    if (!await fundFromFaucet(actor.label, actor.address, amount)) return false;
    bal = await balanceOf(actor.address);
    if (bal < floor) {
        console.log(`     ⚠ ${actor.label} is still at ${ton(bal)}, under the ${ton(floor)} floor.`);
        return false;
    }
    return true;
}

/**
 * Put wallet code on a derived account, so its recv_internal gas is REAL.
 *
 * REF-4 / KOL-4 measure what LANDS in the recipient's wallet against what the
 * registrar sent. On an uninitialised account there is no code and no compute
 * phase, so the delta would be the full amount and the check would prove nothing
 * about PAY_FEES_SEPARATELY. A V4 deploys itself on its first outgoing message
 * (@ton/ton's provider attaches the state-init when seqno is 0), so one tiny
 * transfer back to wallet 1 is the whole deployment.
 */
async function ensureDeployed(actor: Actor): Promise<boolean> {
    try {
        if (await client.isContractDeployed(actor.address)) return true;
    } catch { /* fall through and try */ }
    if (!await ensureFunded(actor, toNano('0.3'))) return false;
    const ok = await send(actor, W1.address, toNano('0.02'),
                          beginCell().endCell(), `deploy ${actor.label} (self-send)`);
    if (!ok) return false;
    const up = await until(`${actor.label} to report deployed`,
        () => client.isContractDeployed(actor.address).catch(() => false), v => v, 20, 3000);
    return up.hit;
}

// ======================================================= the admin instrument
/** An admin message that is EXPECTED to be accepted. Returns its transaction. */
async function adminOp(body: Cell, op: number, q: bigint, note: string,
                       value = ADMIN_VALUE): Promise<TxView> {
    if (!await send(W1, REGISTRAR, value, body, note)) return NO_TX('the send never landed');
    return await txFor(REGISTRAR, op, q);
}

/**
 * An admin message that MUST be refused, sent NON-bounceable.
 *
 * ADMIN OPS THROW, THEY DO NOT REFUND. `SetPartner`, `SetReferralBps`,
 * `SetReferrerRate`, `RemovePartner` and `WithdrawFees` are all `assert … throw`
 * (registrar :3278-3348, :2807). R8-12 / R10-1 / R13-2 converted the PAID user
 * paths to `refundAndStop` and deliberately left these alone, because the bad
 * message came from the admin's own key.
 *
 * So the attachment is KEPT on a refusal, and that is not a finding. It is why
 * these probes carry ADMIN_VALUE (default 0.05 TON) and nothing more. What IS
 * asserted is the exit code and that the state did not move.
 */
async function refuseOp(actor: Actor, body: Cell, op: number, q: bigint, note: string,
                        value = ADMIN_VALUE): Promise<TxView> {
    if (!await send(actor, REGISTRAR, value, body, note, REFUSAL_BOUNCE))
        return NO_TX('the send never landed');
    return await txFor(REGISTRAR, op, q);
}

/** Report a refused ADMIN op: the exit code, with the state check left to the caller. */
function reportAdminRefusal(id: string, label: string, tx: TxView, want: number,
                            wantName: string, extra = '') {
    console.log(`         ${describe(tx)}`);
    if (!tx.found) {
        say(id, `${label} -> ${wantName} (${want})`, 'WARN',
            `the transaction could not be read (${tx.err}), so the exit code is unconfirmed.\n` +
            `The state assertion beside this one still holds — it is a getter read.\n` +
            `ton-http-api serves the tx BOC on /getTransactions; a proxy that strips the\n` +
            `"data" field is the usual cause.`);
        return;
    }
    if (tx.exit === want) {
        say(id, `${label} -> ${wantName} (${want})`, 'PASS');
        return;
    }
    const refund = refusalReason(tx);
    assert(id, `${label} -> ${wantName} (${want})`, false,
        `exit ${tx.exit === null ? 'skipped:' + tx.skipReason : tx.exit}` +
        (refund === null ? '' : `, and a RejectedRefund carrying reason ${refund}`) + `.\n` +
        (tx.exit === 0
            ? `EXIT 0 MEANS THE CALL WAS ACCEPTED. Something that must be refused went through —\n` +
              `read the state assertion beside this one.\n`
            : '') + extra);
}

// ===================================================== snapshot and restore
/**
 * Everything this suite writes that is NOT scoped to one name. Read before the
 * first mutation, put back in a `finally` after the last one.
 */
interface Snapshot {
    referralBps: number | null;
    feeDestination: Address | null;
    partnerBps: Map<string, number>;   // this script's own partners, at start
    partnerShareBps: number;
    partnerCount: number;
    /** null = decided later by the two-sample probe; see probeOverride(). */
    kolOverride: number | null;
    kolOverrideKnown: boolean;
}
const SNAP: Snapshot = {
    referralBps: null, feeDestination: null, partnerBps: new Map(),
    partnerShareBps: 0, partnerCount: 0, kolOverride: null, kolOverrideKnown: false,
};
let RESTORE_DONE = false;
let MUTATED = false;
/**
 * Set true the moment this suite writes Config.referrerRates for the KOL wallet.
 * The restore only touches that map entry if this is true — otherwise a run that
 * died before section 10 would send RemoveReferrerRate and DELETE a pre-existing
 * deal it never disturbed, which is the opposite of restoring. Declared here,
 * beside the other restore state, so the `exit` hook can read it without landing
 * in a temporal dead zone when the module dies early.
 */
let KOL_OVERRIDE_WRITTEN = false;

/**
 * IS THERE A KOL OVERRIDE ON THIS ADDRESS, AND WHAT IS IT?
 *
 * `referrerRate()` is `effectiveReferralBps` (:848): the override if one is set,
 * otherwise the PUBLIC rate. One reading cannot tell the two apart. Two can —
 * sample the same address under two DIFFERENT public rates:
 *
 *   the readings track the public rate   -> no override exists
 *   the readings are equal and constant  -> an override exists, at that value
 *
 * The suite changes `referralBps` anyway (RB-2 sets the 2000 ceiling, RB-4 sets
 * PUBLIC_BPS), so both samples are free. Without this, restoring by
 * `RemoveReferrerRate` would silently delete an override whose value happened to
 * equal the public rate at the moment it was read.
 */
const OVERRIDE_SAMPLES = new Map<string, { pub: number; eff: number }[]>();
async function sampleOverride(a: Actor, pub: number): Promise<void> {
    const eff = await readReferrerRate(a.address);
    if (eff === null) return;
    const k = eq(a.address);
    const arr = OVERRIDE_SAMPLES.get(k) ?? [];
    if (!arr.some(s => s.pub === pub)) arr.push({ pub, eff });
    OVERRIDE_SAMPLES.set(k, arr);
}
function decideOverride(a: Actor): { known: boolean; value: number | null; note: string } {
    const arr = OVERRIDE_SAMPLES.get(eq(a.address)) ?? [];
    if (arr.length < 2)
        return { known: false, value: null,
                 note: `only ${arr.length} sample(s) — referrerRate() cannot be told apart from ` +
                       `the public rate` };
    const tracksPublic = arr.every(s => s.eff === s.pub);
    if (tracksPublic)
        return { known: true, value: null,
                 note: `referrerRate() tracked the public rate across ` +
                       `${arr.map(s => s.pub).join(' and ')} bps — NO override was set` };
    const constant = arr.every(s => s.eff === arr[0].eff);
    if (constant)
        return { known: true, value: arr[0].eff,
                 note: `referrerRate() stayed at ${arr[0].eff} bps while the public rate moved ` +
                       `${arr.map(s => s.pub).join(' -> ')} — an override of ${arr[0].eff} bps EXISTS` };
    return { known: false, value: null,
             note: `referrerRate() moved but did not track the public rate: ` +
                   `${arr.map(s => `${s.pub}->${s.eff}`).join(', ')}. Something else is writing ` +
                   `this deployment's config concurrently.` };
}

/** The exact wrapper calls that put the deployment back, for the exit hook. */
function manualRepairLines(): string[] {
    const out: string[] = [];
    if (SNAP.referralBps !== null) out.push(`setReferralBpsBody(${SNAP.referralBps})`);
    for (const p of PARTNERS) {
        const was = SNAP.partnerBps.get(eq(p.address)) ?? 0;
        out.push(was === 0
            ? `removePartnerBody(Address.parse('${eq(p.address)}'))   // ${p.label}`
            : `setPartnerBody(Address.parse('${eq(p.address)}'), ${was})   // ${p.label}`);
    }
    if (KOL_OVERRIDE_WRITTEN) {
        out.push(SNAP.kolOverrideKnown
            ? (SNAP.kolOverride === null
                ? `removeReferrerRateBody(Address.parse('${eq(KOL.address)}'))`
                : `setReferrerRateBody(Address.parse('${eq(KOL.address)}'), ${SNAP.kolOverride})`)
            : `removeReferrerRateBody(Address.parse('${eq(KOL.address)}'))   // ⚠ UNVERIFIED: ` +
              `the pre-existing override could not be told apart from the public rate`);
    }
    if (SNAP.feeDestination) out.push(`setFeeDestinationBody(Address.parse('${eq(SNAP.feeDestination)}'))`);
    return out;
}

// If the process dies between the snapshot and the restore — an uncaught throw,
// a Ctrl-C, a killed container — nothing async can run any more. Say so, and say
// exactly what to send by hand. A partner left at 30% is invisible until the
// NEXT suite's revenue delta comes out wrong.
process.on('exit', () => {
    if (!MUTATED || RESTORE_DONE) return;
    console.log('');
    console.log('  ##########################################################################');
    console.log('  ##  GLOBAL CONFIG WAS MUTATED AND THE RESTORE DID NOT RUN.              ##');
    console.log('  ##  THIS DEPLOYMENT IS NOT AS YOU FOUND IT.                             ##');
    console.log('  ##########################################################################');
    console.log('  Send these from the admin wallet to put it back:');
    for (const l of manualRepairLines()) console.log(`      ${l}`);
    console.log('');
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => { console.log(`\n  (${sig})`); process.exit(130); });
}

// ================================================================== PREFLIGHT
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

const chainVersion = await num(REGISTRAR, 'version');
if (chainVersion === null)
    die(`the registrar at ${eq(REGISTRAR)} does not answer version().\n` +
        `    Either ${DEP} names the wrong address or nothing is deployed there.`);
console.log(`  ✓ registrar answers, version ${chainVersion}`);

await readNodeFees();

// --- the ceilings, cross-checked against the source ------------------------
// Nothing exposes PARTNER_BPS_CEIL / REFERRAL_BPS_CEIL / REFERRAL_KOL_BPS_CEIL /
// MAX_PARTNERS as a getter, so the constants above are the only copy — and the
// CAP-*/RB-*/KOLB-* probes are what proves the copy is still right. If one of
// them refuses at a value this script thinks is legal, the constant moved.
console.log(`  ✓ ceilings under test: partners ${PARTNER_BPS_CEIL} bps combined / ` +
            `${MAX_PARTNERS} max · public referral ${REFERRAL_BPS_CEIL} · KOL ` +
            `${REFERRAL_KOL_BPS_CEIL}`);

let RESOLVER_COUNT = await num(REGISTRAR, 'resolverCount');
if (RESOLVER_COUNT === null) {
    console.log('  ⚠ resolverCount() unreadable — assuming 0 (the R12 shipping config).');
    RESOLVER_COUNT = 0;
}
const wired = await addr(REGISTRAR, 'nftCollection');
if (wired === null) {
    console.log('  ⚠ the registrar has NO nftCollection set. Registrations still book revenue —');
    console.log('    the split is computed before the mint — but no NFT item is created, so the');
    console.log('    ops budget below is smaller and the out-message list is shorter.');
} else if (COLLECTION && !wired.equals(COLLECTION)) {
    console.log(`  ⚠ the registrar's nftCollection is ${eq(wired)} but ${DEP} names ` +
                `${eq(COLLECTION)}.`);
    console.log('    Harmless here — this suite never reads an item — but one of the two is stale.');
} else {
    console.log(`  ✓ registrar -> collection wiring ${wired ? 'present' : 'absent'}`);
}

// The attestation binds the published normalization policy (V7-29). Read it
// rather than assuming 0, or every reveal dies at 402 with no useful message.
let POLICY_HASH = 0n;
const np = await gm(REGISTRAR, 'normalizationPolicy');
if (np.ok) { try { POLICY_HASH = np.stack!.readBigNumber(); } catch { /* keep 0 */ } }

const chainSigner = await big(REGISTRAR, 'signerKey');
const ourSigner = BigInt('0x' + signer.publicKey.toString('hex'));
if (chainSigner !== null && chainSigner !== ourSigner)
    die(`the registrar trusts signer key 0x${chainSigner.toString(16).padStart(64, '0')}\n` +
        `    but SIGNER_SEED derives   0x${ourSigner.toString(16).padStart(64, '0')}\n\n` +
        `    Every issuance path verifies an attestation, so no fixture can be registered.\n` +
        `    (${DEP} records the seed the deployment was made with, under "signerSeed".)`);
console.log(`  ✓ SIGNER_SEED matches the registrar's signerKey`);

const ADMIN_ADDR = await addr(REGISTRAR, 'adminAddress');
if (ADMIN_ADDR === null)
    die(`adminAddress() is unreadable on ${eq(REGISTRAR)}. Every op in this suite except\n` +
        `    the AUTH-* probes is admin-gated, so nothing below is measurable.`);
if (!ADMIN_ADDR.equals(W1.address))
    die(`this suite CONFIGURES the deployment: SetPartner, SetReferralBps,\n` +
        `    SetReferrerRate, SetFeeDestination and WithdrawFees are all admin-only\n` +
        `    (ERR_NOT_ADMIN ${ERR_NOT_ADMIN}). Without the admin key there is nothing to measure\n` +
        `    and — more to the point — nothing to restore.\n\n` +
        `      this mnemonic's wallet 1  ${eq(W1.address)}\n` +
        `      the registrar's admin     ${eq(ADMIN_ADDR)}\n\n` +
        `    Re-run with the admin's mnemonic.`);
console.log(`  ✓ wallet 1 IS the registrar's admin`);

let COMMIT_MIN_DELAY = 60, COMMIT_MAX_AGE = 86400;
const ct = await gm(REGISTRAR, 'commitTiming');
if (ct.ok) {
    try { COMMIT_MIN_DELAY = ct.stack!.readNumber(); COMMIT_MAX_AGE = ct.stack!.readNumber(); }
    catch { /* keep the defaults */ }
}
console.log(`  ✓ commit timing  minDelay ${COMMIT_MIN_DELAY}s  maxAge ${COMMIT_MAX_AGE}s`);

const quoteRegister = (units: number, years: number) =>
    big(REGISTRAR, 'priceRegister', [intArg(BigInt(units)), intArg(BigInt(years))]);
async function quoteRegOps(bytes: number): Promise<bigint> {
    const v = await big(REGISTRAR, 'registerOpsBudget', [intArg(BigInt(bytes))]);
    if (v === null || v === 0n)
        die(`registerOpsBudget(${bytes}) returned ${v === null ? 'nothing' : '0'}.\n` +
            `    It returns 0 for nameBytes outside [0, MAX_NAME_BYTES=110] (:4185; R24-3\n` +
            `    moved it 111 -> 110 for the TEP-81 self byte). Either the\n` +
            `    name is too long for TEP-81 or the getter is missing on this build.`);
    return v!;
}

// ========================================== 0b. A CLEAN SLATE, OR NO RUN
console.log('\n  ── 0b. THE PARTNER SLATE ──');

const share0 = await readPartnerShare();
if (!share0.ok)
    die(`partnerShare() is unreadable on ${eq(REGISTRAR)}. It is how this suite knows what\n` +
        `    it must put back, so it will not start without it.`);
console.log(`  partnerShare()  ${share0.bps} bps combined across ${share0.count} partner(s)`);

/** Our own partners are enumerable — they are derived from MNEMONIC. */
const oursNow = new Map<string, number>();
let oursBps = 0, oursCount = 0;
for (const p of PARTNERS) {
    const b = await readPartnerBps(p.address);
    if (b === null)
        die(`partnerBpsOf(${eq(p.address)}) is unreadable. Same reason as above.`);
    oursNow.set(eq(p.address), b!);
    if (b! > 0) { oursBps += b!; oursCount += 1; }
    if (b! > 0) console.log(`    ${p.label.padEnd(11)} ${b} bps  ${eq(p.address)}`);
}
const foreignBps = share0.bps - oursBps;
const foreignCount = share0.count - oursCount;
if (foreignBps !== 0 || foreignCount !== 0) {
    die(`this deployment has ${foreignCount} partner(s) holding ${foreignBps} bps that this ` +
        `script did NOT\n` +
        `    configure, and it cannot read their addresses back.\n\n` +
        `    NO GETTER ENUMERATES PARTNER ADDRESSES. \`partnerShare()\` returns only\n` +
        `    (combined bps, count) and \`partnerBpsOf(addr)\` needs an address you already\n` +
        `    hold. So a foreign partner is:\n\n` +
        `      · UNRESTORABLE — this suite could not put it back if it disturbed it, and\n` +
        `        the whole design here is that the deployment is left as it was found;\n` +
        `      · UNMEASURABLE — payPartner (:1636) pays every entry in the map, so every\n` +
        `        "the partner received EXACTLY floor(fee x bps / 10000)" assertion below\n` +
        `        would be measuring an unknown extra cut out of the same fee;\n` +
        `      · IN THE WAY — it eats headroom under the combined ${PARTNER_BPS_CEIL} bps ceiling and one\n` +
        `        of the ${MAX_PARTNERS} slots, so the CAP-* ladder would refuse for the wrong reason.\n\n` +
        `    Clear it from the admin wallet first (you must know the address — the deploy\n` +
        `    plan or the SetPartner transaction that created it):\n\n` +
        `        removePartnerBody(Address.parse('EQ…'))     // or setPartnerBody(addr, 0)\n\n` +
        `    then re-run. partnerShare() must read (0, 0), or (${oursBps}, ${oursCount}) if a previous\n` +
        `    run of THIS script left its own behind — those are cleaned automatically.`);
}
console.log(`  ✓ no foreign partner holds a share of this deployment's fees`);

// A previous run of THIS script that did not finish its restore is the one kind
// of leftover that IS enumerable, so it is cleaned rather than snapshotted. The
// snapshot must be the state the deployment is MEANT to be in — carrying last
// run's wreckage into it would make "restored" mean "put the wreckage back", and
// every section below that needs a clean fee would SKIP.
if (oursCount > 0) {
    console.log(`  ⚠ ${oursCount} partner(s) from a PREVIOUS RUN of this script are still set,`);
    console.log('    holding ' + oursBps + ' bps. Its restore did not complete. Clearing them');
    console.log('    BEFORE the snapshot, so the baseline is a genuinely empty slate.');
    // The full budget is not computed yet (it needs the fixture names), so top up
    // to a floor that covers the cleanup alone rather than failing on an empty
    // wallet with a message about partner maps.
    if (!await ensureFunded(W1, ADMIN_VALUE * BigInt(PARTNERS.length) + toNano('1')))
        die(`wallet 1 cannot pay for the cleanup of a previous run's partners.\n` +
            `        npx tsx scripts/fund-localnet.ts ${uq(W1.address)} ${FUND_AMOUNT}`);
    for (const p of PARTNERS) {
        if ((oursNow.get(eq(p.address)) ?? 0) === 0) continue;
        await send(W1, REGISTRAR, ADMIN_VALUE, removePartnerBody(p.address, qid()),
                   `cleanup: RemovePartner ${p.label} (left over from a previous run)`);
        const gone = await until(`partnerBpsOf(${p.label}) to read 0`,
            () => readPartnerBps(p.address), v => v === 0, 20, 3000);
        if (!gone.hit)
            die(`could not clear ${p.label} (${eq(p.address)}) from the partner map.\n` +
                `    It still holds ${await readPartnerBps(p.address)} bps of every fee on this\n` +
                `    deployment. Clear it by hand from the admin wallet and re-run:\n\n` +
                `        removePartnerBody(Address.parse('${eq(p.address)}'))`);
        oursNow.set(eq(p.address), 0);
    }
    const after = await readPartnerShare();
    if (!after.ok || after.bps !== 0 || after.count !== 0)
        die(`after the cleanup partnerShare() still reads (${after.bps} bps, ${after.count}).\n` +
            `    Expected (0, 0). Something is writing this deployment's partner map while\n` +
            `    this script is running — a second copy of a suite, most likely.`);
    console.log('  ✓ the leftovers are gone; partnerShare() reads (0 bps, 0 partners)');
}

// ================================================================ THE SNAPSHOT
const shareForSnap = oursCount > 0 ? await readPartnerShare() : share0;
SNAP.referralBps = await readReferralBps();
SNAP.feeDestination = await readFeeDestination();
SNAP.partnerShareBps = shareForSnap.bps;
SNAP.partnerCount = shareForSnap.count;
for (const [k, v] of oursNow) SNAP.partnerBps.set(k, v);
if (SNAP.referralBps === null)
    die('referralBps() is unreadable — it is one of the four fields this suite must put back.');
if (SNAP.feeDestination === null)
    die('feeDestination() is unreadable — it is one of the four fields this suite must put back.');
// The first of the two override samples. The second is taken in RB-*, once the
// public rate has moved; see probeOverride() / decideOverride().
await sampleOverride(KOL, SNAP.referralBps!);
await sampleOverride(REF, SNAP.referralBps!);
SNAPSHOT_TAKEN = true;

console.log('\n  ── SNAPSHOT — the global config this suite will edit and put back ──');
console.log(`    referralBps()        ${SNAP.referralBps} bps  (${pct(SNAP.referralBps!)})`);
console.log(`    feeDestination()     ${eq(SNAP.feeDestination!)}`);
console.log(`    partnerShare()       ${SNAP.partnerShareBps} bps / ${SNAP.partnerCount} partner(s)`);
console.log(`    referrerRate(KOL)    ${OVERRIDE_SAMPLES.get(eq(KOL.address))?.[0]?.eff ?? '?'} bps ` +
            `(effective; override vs public decided in RB-*)`);
if (NO_RESTORE) {
    console.log('');
    console.log('  ⚠ NO_RESTORE=1 — THE GLOBAL CONFIG WILL BE LEFT AS THIS SUITE LEAVES IT.');
    console.log('    Use this only to inspect a failure in place. Every other suite on this');
    console.log('    deployment will measure the wrong revenue until you put it back by hand:');
    for (const l of manualRepairLines()) console.log(`        ${l}`);
}

// ================================================================== THE RESTORE
/**
 * Put the four global fields back, then PROVE it with getter reads. Runs in a
 * `finally`, so a thrown Bail or a failed check still leaves the deployment as
 * it was found.
 */
async function restoreGlobals(): Promise<void> {
    if (!MUTATED) {
        say('REST-1', 'nothing was mutated, so nothing needed restoring', 'PASS');
        RESTORE_DONE = true;
        return;
    }
    console.log('\n  ══ RESTORE — PUTTING THE DEPLOYMENT BACK AS IT WAS FOUND ══');
    console.log('  Partner shares, the referral rate, KOL overrides and feeDestination are');
    console.log('  GLOBAL. Leaving any of them set silently skews every later run of the other');
    console.log('  suites — r16-renewal-checks.ts turns its exact revenue deltas into range');
    console.log('  checks the moment partnerShare() is non-zero (that script, :909).');
    if (NO_RESTORE) {
        console.log('\n  ⚠ NO_RESTORE=1 — SKIPPING. The deployment is LEFT MUTATED. Repair by hand:');
        for (const l of manualRepairLines()) console.log(`      ${l}`);
        skipAll([
            ['REST-1', 'every partner this suite added was removed'],
            ['REST-2', 'referralBps() is back to its snapshot'],
            ['REST-3', 'the KOL override is back to its snapshot'],
            ['REST-4', 'feeDestination() is back to its snapshot'],
            ['REST-5', 'partnerShare() matches the snapshot exactly'],
        ], 'NO_RESTORE=1 was set. THE DEPLOYMENT IS LEFT MUTATED — see the lines above.');
        return;
    }

    // 1. partners --------------------------------------------------------------
    for (const p of PARTNERS) {
        const wantBps = SNAP.partnerBps.get(eq(p.address)) ?? 0;
        const nowBps = await readPartnerBps(p.address);
        if (nowBps === null) { console.log(`  ⚠ partnerBpsOf(${p.label}) unreadable`); continue; }
        if (nowBps === wantBps) continue;
        const q = qid();
        if (wantBps === 0) {
            await send(W1, REGISTRAR, ADMIN_VALUE, removePartnerBody(p.address, q),
                       `restore: RemovePartner ${p.label} (${nowBps} -> 0 bps)`);
            await txFor(REGISTRAR, RegV4Op.removePartner, q, 8, 2500);
        } else {
            await send(W1, REGISTRAR, ADMIN_VALUE, setPartnerBody(p.address, wantBps, q),
                       `restore: SetPartner ${p.label} ${nowBps} -> ${wantBps} bps`);
            await txFor(REGISTRAR, RegV4Op.setPartner, q, 8, 2500);
        }
    }
    let partnersOk = true;
    const partnerDetail: string[] = [];
    for (const p of PARTNERS) {
        const wantBps = SNAP.partnerBps.get(eq(p.address)) ?? 0;
        const nowBps = await readPartnerBps(p.address);
        if (nowBps !== wantBps) {
            partnersOk = false;
            partnerDetail.push(`${p.label} ${eq(p.address)}  is ${nowBps}, want ${wantBps}`);
        }
    }
    assert('REST-1', 'every partner this suite added was removed', partnersOk,
        partnerDetail.join('\n') + '\n' +
        `A partner left behind takes floor(fee x bps / 10000) out of EVERY registration,\n` +
        `renewal, MakePermanent and auction settlement on this deployment, silently.\n` +
        `Repair from the admin wallet:  removePartnerBody(Address.parse('EQ…'))`);

    // 2. referralBps -----------------------------------------------------------
    {
        const nowBps = await readReferralBps();
        if (nowBps !== SNAP.referralBps) {
            const q = qid();
            await send(W1, REGISTRAR, ADMIN_VALUE, setReferralBpsBody(SNAP.referralBps!, q),
                       `restore: SetReferralBps ${nowBps} -> ${SNAP.referralBps}`);
            await txFor(REGISTRAR, RegV4Op.setReferralBps, q, 8, 2500);
        }
        const after = await readReferralBps();
        assert('REST-2', 'referralBps() is back to its snapshot', after === SNAP.referralBps,
            `referralBps() is ${after}, snapshot was ${SNAP.referralBps}.\n` +
            `Repair:  setReferralBpsBody(${SNAP.referralBps})`);
    }

    // 3. the KOL override ------------------------------------------------------
    if (!KOL_OVERRIDE_WRITTEN) {
        say('REST-3', 'the KOL override is back to its snapshot', 'PASS',
            'this run never wrote Config.referrerRates, so the map was not disturbed and\n' +
            'nothing was sent. Removing an override this suite did not set would DELETE a\n' +
            'deal it never touched, so the restore deliberately does nothing here.');
    } else {
        const verdict = decideOverride(KOL);
        SNAP.kolOverrideKnown = verdict.known;
        SNAP.kolOverride = verdict.value;
        console.log(`  KOL override at snapshot: ${verdict.note}`);
        const q = qid();
        if (verdict.known && verdict.value !== null) {
            await send(W1, REGISTRAR, ADMIN_VALUE, setReferrerRateBody(KOL.address, verdict.value, q),
                       `restore: SetReferrerRate KOL -> ${verdict.value} bps`);
            await txFor(REGISTRAR, RegV4Op.setReferrerRate, q, 8, 2500);
        } else {
            await send(W1, REGISTRAR, ADMIN_VALUE, removeReferrerRateBody(KOL.address, q),
                       'restore: RemoveReferrerRate KOL');
            await txFor(REGISTRAR, RegV4Op.removeReferrerRate, q, 8, 2500);
        }
        const eff = await readReferrerRate(KOL.address);
        const pub = await readReferralBps();
        const wantEff = verdict.known && verdict.value !== null ? verdict.value : pub;
        if (!verdict.known) {
            say('REST-3', 'the KOL override is back to its snapshot', 'WARN',
                `${verdict.note}\n` +
                `The override was REMOVED, which is the safe default — referrerRate() now falls\n` +
                `back to the public rate (${pub} bps, effective ${eff}). If this deployment DID\n` +
                `carry a KOL deal on ${eq(KOL.address)},\n` +
                `re-set it by hand:  setReferrerRateBody(<that address>, <bps>)`);
        } else {
            assert('REST-3', 'the KOL override is back to its snapshot', eff === wantEff,
                `referrerRate(KOL) is ${eff}, expected ${wantEff}. ${verdict.note}`);
        }
    }

    // 4. feeDestination --------------------------------------------------------
    {
        const now = await readFeeDestination();
        if (now === null || !now.equals(SNAP.feeDestination!)) {
            const q = qid();
            await send(W1, REGISTRAR, ADMIN_VALUE, setFeeDestinationBody(SNAP.feeDestination!, q),
                       `restore: SetFeeDestination -> ${short(SNAP.feeDestination)}`);
            await txFor(REGISTRAR, RegV4Op.setFeeDestination, q, 8, 2500);
        }
        const after = await readFeeDestination();
        assert('REST-4', 'feeDestination() is back to its snapshot',
            after !== null && after.equals(SNAP.feeDestination!),
            `feeDestination() is ${short(after)}, snapshot was ${eq(SNAP.feeDestination!)}.\n` +
            `Every WithdrawFees goes THERE and nowhere else — since R17-37 the \`to\` field on\n` +
            `the wire must EQUAL this value or the op is 476 (see R162-*), so a stale one does\n` +
            `not misdirect a withdrawal any more, it BLOCKS every withdrawal. That makes this\n` +
            `restore more load-bearing, not less: left pointing at a script's scratch wallet,\n` +
            `the project's own runbook command fails.\n` +
            `Repair:  setFeeDestinationBody(Address.parse('${eq(SNAP.feeDestination!)}'))`);
    }

    // 5. the whole-of-deployment check ----------------------------------------
    {
        const s = await readPartnerShare();
        assert('REST-5', 'partnerShare() matches the snapshot exactly',
            s.ok && s.bps === SNAP.partnerShareBps && s.count === SNAP.partnerCount,
            `partnerShare() is (${s.bps} bps, ${s.count}), snapshot was ` +
            `(${SNAP.partnerShareBps} bps, ${SNAP.partnerCount}).\n` +
            `REST-1 checks THIS SUITE's four addresses; this one checks the deployment as a\n` +
            `whole, so a mismatch here with REST-1 passing means something ELSE wrote a\n` +
            `partner while this suite was running.`);
    }

    // Sweep the scratch fee destination back, so the run is money-neutral.
    {
        const bal = await balanceOf(FEEDEST.address);
        if (bal > toNano('0.05')) {
            console.log(`  sweeping ${ton(bal)} out of the scratch fee destination back to wallet 1`);
            // CARRY_ALL_REMAINING_BALANCE, so the run is money-neutral and nothing is
            // stranded in a wallet nobody will look at again. The account is left in
            // place rather than destroyed — a later run reuses the same walletId.
            try {
                const seqno = await FEEDEST.opened.getSeqno();
                await FEEDEST.opened.sendTransfer({
                    seqno, secretKey: FEEDEST.secretKey,
                    sendMode: SendMode.CARRY_ALL_REMAINING_BALANCE + SendMode.IGNORE_ERRORS,
                    messages: [internal({ to: W1.address, value: 0n, bounce: false, body: beginCell().endCell() })],
                });
                await until('the sweep to land', () => balanceOf(FEEDEST.address),
                            b => b >= 0n && b < toNano('0.05'), 15, 3000);
            } catch (e: any) {
                console.log(`  ⚠ the sweep failed — ${e?.message ?? e}. ${ton(bal)} is sitting at`);
                console.log(`    ${eq(FEEDEST.address)} (walletId ${FEEDEST.walletId}, same mnemonic).`);
            }
        }
    }

    RESTORE_DONE = true;
    console.log('\n  ✓ the deployment has been put back as it was found.');
}

// =========================================================== THE NINE NAMES
console.log('\n  ── 0c. FIXTURE NAMES ──');
console.log('  Each measurement below is of a SALE, and a name sells once. The pool is');
console.log('  consumed in order; anything already registered is stepped over, so the');
console.log('  default twenty names are two clean runs.');

const ALLOC = new Map<SlotKey, NameCtx>();
const SLOT_SKIP = new Map<SlotKey, string>();
{
    let cursor = 0;
    const rejected: string[] = [];
    for (const [slot, envName, purpose] of SLOTS) {
        const pin = process.env[envName];
        let pinTried = false;
        let picked: NameCtx | null = null;
        while (picked === null) {
            let candidate: string;
            let pinned = false;
            // A pinned name is tried exactly ONCE and every rejection of it dies —
            // silently falling through to the pool would hide the operator's typo.
            if (pin && !pinTried) { candidate = pin; pinned = true; pinTried = true; }
            else if (cursor < POOL.length) candidate = POOL[cursor++];
            else break;
            const c = ctxOf(slot as SlotKey, candidate, pinned);
            if (typeof c === 'string') {
                if (pinned) die(`${envName}: ${c}`);
                rejected.push(`${candidate} — ${c}`);
                continue;
            }
            // Already sold? Then this slot's measurement is unavailable on it.
            const reg = await gm(REGISTRAR, 'isRegistered', [intArg(c.hash)]);
            let taken = false;
            if (reg.ok) { try { taken = reg.stack!.readBoolean(); } catch { taken = false; } }
            if (taken) {
                if (pinned)
                    die(`${envName}="${c.name}" is ALREADY REGISTERED. Every check on this slot\n` +
                        `    measures a fresh sale — a second Reveal on the same name is refunded\n` +
                        `    ERR_NAME_TAKEN (405) and books nothing. Pick another name.`);
                rejected.push(`${c.name} — already registered`);
                continue;
            }
            // R9-2: ask the CHAIN whether it is registrable before spending anything.
            const cn = await gm(REGISTRAR, 'checkName', [
                cellArg(beginCell().storeBuffer(Buffer.from(c.name, 'utf8')).endCell()),
                intArg(BigInt(c.units))]);
            if (!cn.ok) {
                const code = Number((/exit (-?\d+)/.exec(cn.err) ?? [])[1] ?? NaN);
                if (code === 11) {
                    console.log('  ⚠ this registrar has no checkName() — pre-R9-2 build. Continuing');
                    console.log('    on the local normaliser alone.');
                } else {
                    const codes: Record<number, string> = {
                        440: 'skin-tone modifier', 450: 'blocked look-alike',
                        451: 'over the 110-byte budget (MAX_NAME_BYTES, R24-3 — was 111)',
                        456: 'emoji count mismatch',
                        457: 'not well-formed UTF-8', 462: 'codepoint outside the namespace',
                        463: 'keycap base without its U+20E3 mark',
                    };
                    if (pinned)
                        die(`${envName}="${c.name}": the CHAIN refuses it — ${cn.err} ` +
                            `(${codes[code] ?? 'unknown'})`);
                    rejected.push(`${c.name} — chain checkName ${cn.err} (${codes[code] ?? '?'})`);
                    continue;
                }
            }
            picked = c;
        }
        if (picked === null) {
            SLOT_SKIP.set(slot as SlotKey,
                `the name pool ran out before the ${slot} slot (${purpose}).\n` +
                `Every earlier default is already registered on this deployment. Pass more:\n` +
                `    NAME_POOL="🙂🙃… 🐢🐍… …"   or   ${envName}="<one unregistered name>"`);
            continue;
        }
        ALLOC.set(slot as SlotKey, picked);
        console.log(`    ${slot.padEnd(7)} ${picked.name}  ${picked.units} emoji — ` +
                    `${TIER_NAMES[picked.units] ?? '?'}, ${picked.bytes} bytes` +
                    `${picked.pinned ? '  (pinned)' : ''}`);
        console.log(`    ${''.padEnd(7)} ${purpose}`);
    }
    if (rejected.length) {
        console.log(`  stepped over ${rejected.length} pool entr${rejected.length === 1 ? 'y' : 'ies'}:`);
        for (const r of rejected) console.log(`      ${r}`);
    }
}
const slotOf = (k: SlotKey): NameCtx | null => ALLOC.get(k) ?? null;
const slotReason = (k: SlotKey): string => SLOT_SKIP.get(k) ?? 'the slot is unavailable';

// ================================================================== THE MONEY
console.log('\n  ── BUDGET (worst case; refunds are not counted as income) ──');
let regTotal = 0n;
for (const [slot] of SLOTS) {
    const c = slotOf(slot as SlotKey);
    if (!c) continue;
    const price = (await quoteRegister(c.units, 1)) ?? 0n;
    const ops = await quoteRegOps(c.bytes);
    regTotal += price + ops + HEADROOM;
}
const COMMIT_VALUE = toNano('0.1');
const commitsTotal = COMMIT_VALUE * BigInt(ALLOC.size);
// FUND-1 sends one deliberately-short Reveal, refunded in full bar gas.
const ADMIN_OPS_EST = 34n;
const adminTotal = ADMIN_VALUE * ADMIN_OPS_EST;
const derivedFloat = toNano('1') * 5n;    // P1, REF, KOL, STRANGER, FEEDEST
const SLACK = toNano('8');
const BUDGET_W1 = regTotal + commitsTotal + adminTotal + derivedFloat + SLACK;
console.log(`    ${ALLOC.size} registration(s) incl. refundable headroom   ${ton(regTotal)}`);
console.log(`    commits (${ALLOC.size} x ${ton(COMMIT_VALUE)})                    ${ton(commitsTotal)}`);
console.log(`    ~${ADMIN_OPS_EST} admin messages at ${ton(ADMIN_VALUE)}             ${ton(adminTotal)}`);
console.log(`    float for 5 derived wallets                  ${ton(derivedFloat)}`);
console.log(`    gas + headroom                               ${ton(SLACK)}`);
console.log(`    -------------------------------------------------------`);
console.log(`    wallet 1 needs                               ${ton(BUDGET_W1)}`);
console.log(`  Admin messages are NOT refunded — an admin op has no refund path, so the`);
console.log(`  ${ton(ADMIN_VALUE)} attachment stays with the registrar and turns up in freeBalance().`);

if (!await ensureFunded(W1, BUDGET_W1))
    die(`wallet 1 cannot cover this run and the localnet faucet could not top it up.\n\n` +
        `        npx tsx scripts/fund-localnet.ts ${uq(W1.address)} ` +
        `${Math.ceil(Number(BUDGET_W1) / 1e9) + 40}\n\n` +
        `    (the UQ form is deliberate — a faucet send to the EQ form of an account that\n` +
        `     does not exist yet BOUNCES BACK on a real node.)`);

// The three wallets whose recv_internal gas is actually measured must carry code.
console.log('\n  ── deploying the recipient wallets ──');
console.log('  REF-4 / KOL-4 / RP-3 measure what LANDS in a recipient against what the');
console.log('  registrar SENT. On an uninitialised account there is no compute phase at all,');
console.log('  so the delta would be the whole amount and the check would prove nothing.');
const REF_LIVE = await ensureDeployed(REF);
const KOL_LIVE = await ensureDeployed(KOL);
const P1_LIVE = await ensureDeployed(P1);
if (!REF_LIVE || !KOL_LIVE || !P1_LIVE)
    console.log('  ⚠ one or more recipient wallets could not be deployed — the wallet-delta ' +
                'checks will say so.');
await ensureFunded(STRANGER, toNano('1'));

// ====================================================== the config instrument
/** Set one partner and WAIT for the getter to agree. Returns success. */
async function setPartner(p: Actor, bps: number, note: string): Promise<boolean> {
    MUTATED = true;
    const q = qid();
    const tx = await adminOp(setPartnerBody(p.address, bps, q), RegV4Op.setPartner, q,
                             `SetPartner ${p.label} = ${bps} bps — ${note}`);
    if (tx.found && tx.exit !== 0) {
        console.log(`         ${describe(tx)}`);
        return false;
    }
    const got = await until(`partnerBpsOf(${p.label}) to read ${bps}`,
        () => readPartnerBps(p.address), v => v === bps, 20, 3000);
    return got.hit;
}
/** Remove one partner via RemovePartner and wait for the getter. */
async function removePartner(p: Actor, note: string): Promise<boolean> {
    MUTATED = true;
    const q = qid();
    const tx = await adminOp(removePartnerBody(p.address, q), RegV4Op.removePartner, q,
                             `RemovePartner ${p.label} — ${note}`);
    if (tx.found && tx.exit !== 0) { console.log(`         ${describe(tx)}`); return false; }
    const got = await until(`partnerBpsOf(${p.label}) to read 0`,
        () => readPartnerBps(p.address), v => v === 0, 20, 3000);
    return got.hit;
}
/** Drop every partner this suite controls, so the next block starts clean. */
async function clearPartners(note: string): Promise<void> {
    for (const p of PARTNERS) {
        const b = await readPartnerBps(p.address);
        if (b !== null && b > 0) await removePartner(p, note);
    }
}
async function setReferralBps(bps: number, note: string): Promise<boolean> {
    MUTATED = true;
    const q = qid();
    const tx = await adminOp(setReferralBpsBody(bps, q), RegV4Op.setReferralBps, q,
                             `SetReferralBps ${bps} — ${note}`);
    if (tx.found && tx.exit !== 0) { console.log(`         ${describe(tx)}`); return false; }
    const got = await until(`referralBps() to read ${bps}`, readReferralBps, v => v === bps, 20, 3000);
    if (got.hit) { await sampleOverride(KOL, bps); await sampleOverride(REF, bps); }
    return got.hit;
}
async function setReferrerRate(a: Actor, bps: number, note: string): Promise<boolean> {
    MUTATED = true;
    if (a === KOL) KOL_OVERRIDE_WRITTEN = true;
    const q = qid();
    const tx = await adminOp(setReferrerRateBody(a.address, bps, q), RegV4Op.setReferrerRate, q,
                             `SetReferrerRate ${a.label} = ${bps} bps — ${note}`);
    if (tx.found && tx.exit !== 0) { console.log(`         ${describe(tx)}`); return false; }
    const got = await until(`referrerRate(${a.label}) to read ${bps}`,
        () => readReferrerRate(a.address), v => v === bps, 20, 3000);
    return got.hit;
}
async function removeReferrerRate(a: Actor, note: string): Promise<boolean> {
    MUTATED = true;
    if (a === KOL) KOL_OVERRIDE_WRITTEN = true;
    const q = qid();
    const tx = await adminOp(removeReferrerRateBody(a.address, q), RegV4Op.removeReferrerRate, q,
                             `RemoveReferrerRate ${a.label} — ${note}`);
    if (tx.found && tx.exit !== 0) { console.log(`         ${describe(tx)}`); return false; }
    const pub = await readReferralBps();
    const got = await until(`referrerRate(${a.label}) to fall back to the public ${pub} bps`,
        () => readReferrerRate(a.address), v => v === pub, 20, 3000);
    return got.hit;
}

// ====================================================== the sale instrument
/** floor(fee x bps / 10000). BigInt division truncates, and both operands are >= 0. */
const cutOf = (fee: bigint, bps: number): bigint => fee * BigInt(bps) / BPS_DENOM;

interface Sale {
    ok: boolean; err: string;
    c: NameCtx;
    cost: bigint; ops: bigint; paid: bigint;
    tx: TxView;
    before: Traction; after: Traction;
    revenueDelta: bigint;
    regBalBefore: bigint; regBalAfter: bigint;
}

/**
 * commit -> wait out commitMinDelay -> return the salt.
 *
 * A commitment from an abandoned run is still live for commitMaxAge and `Commit`
 * refuses a duplicate (ERR_COMMIT_EXISTS 417), so an existing one is reused
 * rather than re-sent.
 */
async function commitFor(c: NameCtx): Promise<bigint> {
    const salt = BigInt('0x' + Buffer.from(c.name + ':r16-revenue').toString('hex')
                        .slice(0, 32).padEnd(32, '0'));
    const cmt = commitmentHash(c.hash, salt, W1.address);
    const at = await num(REGISTRAR, 'commitmentAt', [intArg(cmt)]);
    const now0 = await chainNow();
    if (at !== null && at > 0 && now0 - at < COMMIT_MAX_AGE) {
        console.log(`  ${c.name}: a live commitment already exists (age ${now0 - at}s) — reusing it`);
        const waitFor = COMMIT_MIN_DELAY - (now0 - at);
        if (waitFor > 0) {
            console.log(`     waiting out the remaining ${waitFor}s of commitMinDelay …`);
            await sleep((waitFor + 5) * 1000);
        }
        return salt;
    }
    await send(W1, REGISTRAR, COMMIT_VALUE, commitBody(cmt, qid()), `Commit ${c.name}`);
    console.log(`     waiting out commitMinDelay (${COMMIT_MIN_DELAY}s) …`);
    await sleep((COMMIT_MIN_DELAY + 8) * 1000);
    return salt;
}

/**
 * Reveal, then measure. `referrer` null = the no-referrer path.
 *
 * `value` defaults to cost + ops + HEADROOM; pass a short one to probe the 406
 * guard. The commitment SURVIVES a refused reveal — `refundAndStop` returns
 * before `auxR.commitments.delete(cmt)` (registrar :2526 vs :2533) — so the same
 * salt can be revealed again afterwards, which is what FUND-* relies on.
 */
async function revealSale(c: NameCtx, salt: bigint,
                          opts: { referrer?: Actor | null; value?: bigint; note?: string;
                                  expectRefusal?: boolean } = {})
        : Promise<Sale> {
    const cost = (await quoteRegister(c.units, 1)) ?? 0n;
    const ops = await quoteRegOps(c.bytes);
    const paid = opts.value ?? (cost + ops + HEADROOM);
    const s: Sale = {
        ok: false, err: '', c, cost, ops, paid, tx: NO_TX('not sent'),
        before: await readTraction(), after: { ok: false, revenue: 0n, names: 0, regs: 0, renewals: 0 },
        revenueDelta: 0n, regBalBefore: await balanceOf(REGISTRAR), regBalAfter: -1n,
    };
    const q = qid();
    const sigValidUntil = (await chainNow()) + 1800;   // MAX_SIG_WINDOW is 3600 (:706)
    const ref = opts.referrer ?? null;
    console.log(`  ${c.name}: Reveal 1y — price ${ton(cost)} + ops ${ton(ops)}, sending ${ton(paid)}` +
                `${ref ? `, referrer ${ref.label}` : ', no referrer'}` +
                `${opts.note ? ` — ${opts.note}` : ''}`);
    const sent = await send(W1, REGISTRAR, paid, revealBody({
        queryId: q, nameHash: c.hash, salt, emojiCount: c.units, numYears: 1,
        newOwner: W1.address, referrer: ref ? ref.address : null,
        name: c.name, content: c.content, sigValidUntil,
        signature: signAttestationV2(c.hash, c.units, c.content, signer.secretKey,
                                     sigValidUntil, REGISTRAR, W1.address, POLICY_HASH   /* R24-1: the payer */, ATT_PURPOSE.reveal),
    }), `Reveal ${c.name}`);
    if (!sent) { s.err = 'the reveal never left wallet 1'; return s; }

    s.tx = await txFor(REGISTRAR, RegV4Op.reveal, q);
    // A probe that MUST be refused would otherwise spend the full 90s poll proving
    // a negative. Three reads is enough to catch an unexpected success.
    const landed = await until(
        opts.expectRefusal ? `${c.name} to STAY unregistered (it must be refused)`
                           : `${c.name} to appear in the registry`,
        () => gm(REGISTRAR, 'isRegistered', [intArg(c.hash)])
                .then(r => { try { return r.ok && r.stack!.readBoolean(); } catch { return false; } }),
        v => v, opts.expectRefusal ? 3 : 30, 3000);
    // Let a late payout settle before the balance and traction reads.
    await sleep(6000);
    s.after = await readTraction();
    s.regBalAfter = await balanceOf(REGISTRAR);
    s.ok = landed.hit;
    if (s.before.ok && s.after.ok) s.revenueDelta = s.after.revenue - s.before.revenue;
    if (!landed.hit) s.err = 'the name never appeared in the registry';
    return s;
}

/** One table per sale: what went in, what came out, and to whom. */
function reportSale(s: Sale, expect: { who: string; addr: Address; bps: number }[]) {
    console.log('');
    console.log(`       THE SPLIT ON "${s.c.name}"  (fee ${gram(s.cost)})`);
    let shares = 0n;
    for (const e of expect) {
        const got = sumTo(s.tx, e.addr);
        const want = cutOf(s.cost, e.bps);
        shares += got;
        console.log(`         ${e.who.padEnd(16)} ${e.bps} bps -> want ${want} nanoton · ` +
                    `emitted ${got} nanoton${got === want ? '  ✓' : '  ✗ MISMATCH'}`);
    }
    console.log(`         ${'shares total'.padEnd(16)} ${shares} nanoton of ${s.cost}` +
                `   (${shares <= s.cost ? 'within' : 'OVER'} the price)`);
    console.log(`         ${'traction() moved'.padEnd(16)} ${s.revenueDelta} nanoton` +
                `   (regs ${s.before.regs} -> ${s.after.regs})`);
    console.log(`         ${'registrar net'.padEnd(16)} ${registrarNet(s.tx)} nanoton on the tx` +
                `   (balance ${s.regBalAfter - s.regBalBefore})`);
    console.log(`         ${'refund to payer'.padEnd(16)} ${sumTo(s.tx, W1.address)} nanoton` +
                `   (excess was ${s.paid - s.ops - s.cost}, less its forward fee)`);
    console.log(`       ${describe(s.tx)}`);
    console.log('');
}

const saleFailDetail = (s: Sale) =>
    `${s.err || 'the sale did not complete'}.\n` +
    `Reveal REFUNDS rather than throws, so a rejection is silent. Reasons: 427 single ·\n` +
    `435 above the 7-emoji cap · 404 numYears · 413 no commitment · 414 revealed before\n` +
    `commitMinDelay · 415 commitment expired · 402 bad signature · 425 attestation\n` +
    `window · 405 name taken · 428 auction live · 406 under-funded.\n` +
    `Look for the RejectedRefund back to ${eq(W1.address)} and read its reason field.\n` +
    `${describe(s.tx)}`;

/** The registrar paid EXACTLY floor(fee x bps / 10000), read off the message. */
function assertCut(id: string, label: string, s: Sale, who: Actor, bps: number, kind: string) {
    const want = cutOf(s.cost, bps);
    const got = sumTo(s.tx, who.address);
    const n = outsTo(s.tx, who.address).length;
    assert(id, label, s.tx.found && got === want && n === 1,
        !s.tx.found
            ? `the transaction could not be read (${s.tx.err}), so the EMITTED value is unknown.\n` +
              `This assertion is deliberately made on the message and not on a balance — a\n` +
              `balance cannot tell a short payout from the recipient's own gas.`
            : `${kind} ${who.label} received ${got} nanoton in ${n} message(s); ` +
              `floor(${s.cost} x ${bps} / ${BPS_DENOM}) is ${want}.\n` +
              (n === 0
                ? `NOTHING WAS SENT AT ALL. ${kind === 'partner'
                    ? `payPartner (:1636) skips an entry only when its cut floors to 0.`
                    : `The referral guard is refWc == BASECHAIN && referrerHash != 0 && != buyerHash ` +
                      `&& != payerHash (:2516).`}\n`
                : n > 1
                ? `MORE THAN ONE message went to that address, so the figure is a sum and this\n` +
                  `check cannot attribute it. Is the ${kind} also the payer (refundExcess) or a\n` +
                  `second partner entry?\n`
                : got < want
                ? `SHORT BY ${want - got}. The send carries PAY_FEES_SEPARATELY precisely so the\n` +
                  `recipient gets the exact figure — the contract pays the forward fee out of its\n` +
                  `own float. A short value means the ARITHMETIC is wrong, not the fee.\n`
                : `OVER BY ${got - want}. Each cut floors (:1642, :2520), so the contract can never\n` +
                  `over-pay; a larger figure means the rate in force is not the one this script set.\n`) +
              `${describe(s.tx)}`);
}

/** Nobody was paid — used for self-referral, masterchain referrer and no referrer. */
function assertNoPayout(id: string, label: string, s: Sale, who: Actor, reason: string) {
    const got = sumTo(s.tx, who.address);
    assert(id, label, s.tx.found && got === 0n,
        !s.tx.found
            ? `the transaction could not be read (${s.tx.err}).`
            : `${who.label} received ${got} nanoton, and should have received nothing.\n` +
              `${reason}\n${describe(s.tx)}`);
}

/**
 * traction() moved by EXACTLY fee - Σ(shares).
 *
 * `shares` here is the EXPECTED total, derived from the rates this suite set —
 * never the observed sum of the emitted messages. The ledger and the payout are
 * two independent statements of the same number and must be checked against the
 * same third thing, or a contract that consistently used the wrong rate would
 * agree with itself and pass both.
 */
function assertTraction(id: string, label: string, s: Sale, shares: bigint, extra = '') {
    const want = s.cost - shares;
    assert(id, label, s.before.ok && s.after.ok && s.revenueDelta === want,
        !s.before.ok || !s.after.ok
            ? `traction() was unreadable on one side of the sale.`
            : `totalRevenue moved by ${s.revenueDelta}, expected ${want} ` +
              `(fee ${s.cost} - shares ${shares}).\n` +
              `The contract books \`cost - referralCut - partnerCut\` (:2552) — GROSS OF GAS on\n` +
              `every path, so the counter is the promise made, not the cash retained.\n` + extra);
}

/** Σ(shares) <= price, and the truncation remainder stayed with the registrar. */
function assertBound(id: string, label: string, s: Sale, shares: bigint, totalBps: number) {
    const idealShares = cutOf(s.cost, totalBps);
    const remainder = s.cost - shares;
    const ok = shares <= s.cost && shares <= idealShares && s.revenueDelta === remainder;
    assert(id, label, s.tx.found && ok,
        !s.tx.found ? `the transaction could not be read (${s.tx.err}).`
        : `shares ${shares}, price ${s.cost}, floor(price x ${totalBps} / 10000) = ${idealShares}, ` +
          `remainder ${remainder}, traction moved ${s.revenueDelta}.\n` +
          (shares > s.cost
            ? `THE SHARES OVERRAN THE PRICE. Both ceilings together are ${PARTNER_BPS_CEIL} + ` +
              `${REFERRAL_KOL_BPS_CEIL} = ${PARTNER_BPS_CEIL + REFERRAL_KOL_BPS_CEIL} bps = ` +
              `${pct(PARTNER_BPS_CEIL + REFERRAL_KOL_BPS_CEIL)}, so this is\n` +
              `unreachable by configuration and means a cut was computed on the wrong base.\n`
            : shares > idealShares
            ? `The shares exceed the un-truncated share of the fee. Every cut FLOORS ` +
              `independently\n(:1642 per partner, :2520 for the referral), so the sum of the ` +
              `floors can only be\nLESS than or equal to the floor of the sum. More means a ` +
              `rounding that favours a\nrecipient — the remainder must stay with the registrar.\n`
            : `The remainder did not reach the revenue counter.\n`));
}

/**
 * R13-1: the registrar ended the transaction RICHER. Measured off the tx, not a
 * balance, so nothing downstream can contaminate it.
 */
function assertNetPositive(id: string, label: string, s: Sale, extra = '') {
    const net = registrarNet(s.tx);
    assert(id, label, s.tx.found && net > 0n,
        !s.tx.found ? `the transaction could not be read (${s.tx.err}).`
        : `the registrar's net on this transaction is ${net} nanoton.\n` +
          `  in ${s.tx.inValue} · fees ${s.tx.totalFees} · out ` +
          `${s.tx.out.reduce((a, o) => a + o.value + o.fwdFee, 0n)} across ${s.tx.out.length} message(s)\n` +
          (net <= 0n
            ? `THE REGISTRAR PAID TO MAKE THIS SALE. That is R13-1: the compute allowance was\n` +
              `flat and the compute is not, so with both revenue shares near their ceilings the\n` +
              `mechanical cost of a long name outran the fee left over. The fix is\n` +
              `REGISTER_COMPUTE_PER_BYTE (:810), charged to the buyer inside\n` +
              `registerOpsBudget(nameBytes). If this is negative, that term is missing, too\n` +
              `small for this node's gas schedule, or the ceilings moved.\n`
            : '') + extra + `\n${describe(s.tx)}`);
}

// ================================================================== THE SUITE
async function runSuite(): Promise<void> {

// ------------------------------------------------ 1. THE CLEAN BASELINE
console.log('\n  ── 1. BASELINE — A SALE WITH NOBODY ELSE IN IT ──');
console.log('  Zero partners, no referrer. traction() must move by the WHOLE fee, and the');
console.log('  registrar must emit no third-party payment at all. Everything after this is a');
console.log('  subtraction from this number.');
{
    const c = slotOf('BASE');
    const ids: [string, string][] = [
        ['BASE-1', 'the baseline sale completed and totalRegistrations advanced'],
        ['BASE-2', 'traction() moved by the WHOLE fee — no cut was taken'],
        ['BASE-3', 'no payment was emitted to any partner or referrer address'],
        ['BASE-4', 'the registrar ended the sale net positive'],
    ];
    if (!c) skipAll(ids, slotReason('BASE'));
    else {
        const salt = await commitFor(c);
        const s = await revealSale(c, salt, { referrer: null, note: 'the clean baseline' });
        reportSale(s, []);
        assert('BASE-1', ids[0][1],
            s.ok && s.before.ok && s.after.ok && s.after.regs === s.before.regs + 1,
            saleFailDetail(s));
        if (!s.ok) skipAll(ids.slice(1), 'the baseline sale did not complete — see BASE-1');
        else {
            assertTraction('BASE-2', ids[1][1], s, 0n,
                `With no partner and no referrer, \`cost - referralCut - partnerCut\` is just\n` +
                `\`cost\`. A shortfall here means SOMETHING is taking a share that neither\n` +
                `partnerShare() nor referrerRate() reported.`);
            let stray = 0n;
            for (const a of [...PARTNERS, REF, KOL, RM, PM, FEEDEST]) stray += sumTo(s.tx, a.address);
            assert('BASE-3', ids[2][1], s.tx.found && stray === 0n,
                !s.tx.found ? `the transaction could not be read (${s.tx.err}).`
                : `${stray} nanoton went to one of this suite's addresses on a sale that\n` +
                  `configured none of them.\n${describe(s.tx)}`);
            assertNetPositive('BASE-4', ids[3][1], s);
        }
    }
}

// --------------------------------------------- 2. AUTHORITY: NOT THE ADMIN
// TRAC-1's baseline. Sections 2-4 send ~25 admin messages and not one of them is
// a sale, so `totalRevenue` must not move by a single nanoton across all of them.
const TRAC_AT_CONFIG_START = await readTraction();
// From here on the suite is ATTEMPTING global writes. Arming the flag before the
// first attempt rather than after the first SUCCESS is deliberate: if the admin
// check were broken, AUTH-1 would succeed and the restore has to know about it.
MUTATED = true;
console.log('\n  ── 2. AUTHORITY — REVENUE CONFIG IS ADMIN-ONLY ──');
console.log('  Three revenue-bearing admin ops driven from a stranger. All are');
console.log('  `assert(in.senderAddress == st.admin) throw ERR_NOT_ADMIN` (:3279, :3151,');
console.log('  :2808) — they THROW, so the attachment is kept, which is why each probe');
console.log(`  carries only ${ton(ADMIN_VALUE)}.`);
{
    const shareBefore = await readPartnerShare();
    const q = qid();
    const tx = await refuseOp(STRANGER, setPartnerBody(P1.address, 500, q),
                              RegV4Op.setPartner, q, 'AUTH-1 SetPartner from a STRANGER');
    reportAdminRefusal('AUTH-1', 'SetPartner from a non-admin', tx, ERR_NOT_ADMIN, 'ERR_NOT_ADMIN',
        `A stranger who can set a partner can point 30% of every fee at an address they\n` +
        `own, on every registration, renewal, MakePermanent and auction settlement, for as\n` +
        `long as nobody reads partnerShare().`);
    const bps = await readPartnerBps(P1.address);
    const shareAfter = await readPartnerShare();
    assert('AUTH-1s', 'the refused SetPartner left the partner map untouched',
        bps === 0 && shareAfter.ok && shareBefore.ok &&
        shareAfter.bps === shareBefore.bps && shareAfter.count === shareBefore.count,
        `partnerBpsOf(partner 1) is ${bps}; partnerShare() ${shareBefore.bps}/${shareBefore.count} ` +
        `-> ${shareAfter.bps}/${shareAfter.count}.`);
}
{
    const before = await readReferralBps();
    const q = qid();
    const tx = await refuseOp(STRANGER, setReferralBpsBody(REFERRAL_BPS_CEIL, q),
                              RegV4Op.setReferralBps, q, 'AUTH-2 SetReferralBps from a STRANGER');
    reportAdminRefusal('AUTH-2', 'SetReferralBps from a non-admin', tx, ERR_NOT_ADMIN, 'ERR_NOT_ADMIN');
    const after = await readReferralBps();
    assert('AUTH-2s', 'the refused SetReferralBps left referralBps() untouched',
        after === before, `referralBps() ${before} -> ${after}.`);
}
{
    const free = await readFreeBalance();
    const q = qid();
    const tx = await refuseOp(STRANGER, withdrawFeesBody(toNano('0.01'), STRANGER.address, q),
                              RegV4Op.withdrawFees, q, 'AUTH-3 WithdrawFees from a STRANGER');
    reportAdminRefusal('AUTH-3', 'WithdrawFees from a non-admin', tx, ERR_NOT_ADMIN, 'ERR_NOT_ADMIN',
        `Note that the amount and the \`to\` field are both attacker-chosen on the wire.\n` +
        `Only the admin check stands between a stranger and freeBalance() — and since R17-37\n` +
        `(:4419) a \`to\` that is not feeDestination is 476 anyway (R162-*), so this probe,\n` +
        `which names the STRANGER, would be refused twice over. The admin check is first\n` +
        `(:4395) and is the one under test here.`);
    assert('AUTH-3s', 'the refused WithdrawFees sent nothing',
        tx.found ? tx.out.every(o => o.dest === null || !o.dest.equals(STRANGER.address)) : true,
        `an out message went to the stranger.\n${describe(tx)}` +
        `\nfreeBalance() before the probe was ${free === null ? '(unreadable)' : free.toString()}.`);
}

// ------------------------------------ 3. R7-17: A MASTERCHAIN PARTNER
console.log('\n  ── 3. R7-17 — A MASTERCHAIN PARTNER IS REFUSED ──');
console.log('  payPartner sends with PAY_FEES_SEPARATELY, so the CONTRACT covers the forward');
console.log('  fee, and a masterchain destination costs roughly 25x a basechain one. The');
console.log('  budget reserves MAX_PARTNERS x 0.002 GRAM per sale (:760); one masterchain');
console.log('  forward alone exceeds that, so four of them overdraw on EVERY sale — silently,');
console.log('  because the send is also IGNORE_ERRORS. F-11 blocks the same thing on the');
console.log('  referrer side; R7-17 closed it here.');
console.log(`  the probe address is workchain ${PM.workchain}; the guard demands ` +
            `BASECHAIN (${BASECHAIN}).`);
if (FEES.ok)
    console.log(`  this node: basechain lump ${FEES.bcLump} vs masterchain ${FEES.mcLump} nanoton ` +
                `— ${(Number(FEES.mcLump) / Number(FEES.bcLump)).toFixed(1)}x`);
{
    MUTATED = true;   // the probe is an admin write attempt, even though it must fail
    const q = qid();
    const tx = await refuseOp(W1, setPartnerBody(PM.address, 500, q), RegV4Op.setPartner, q,
                              `MCP-1 SetPartner on a MASTERCHAIN address (${eq(PM.address)})`);
    reportAdminRefusal('MCP-1', 'a masterchain partner', tx, ERR_BAD_PARTNER_WC, 'ERR_BAD_PARTNER_WC',
        `The guard is \`assert(pWc == BASECHAIN) throw ERR_BAD_PARTNER_WC\` (:3305), and it\n` +
        `runs BEFORE the bps and count asserts, so a masterchain address is refused whatever\n` +
        `the rate. If this came back ${ERR_BAD_PARTNER_BPS} or ${ERR_TOO_MANY_PARTNERS} instead, the guards were reordered.`);
    const bps = await readPartnerBps(PM.address);
    assert('MCP-2', 'the masterchain address holds no share',
        bps === 0, `partnerBpsOf(${eq(PM.address)}) is ${bps}.\n` +
        `partnerBpsOf keys on the account HASH alone, so it reads a masterchain entry\n` +
        `perfectly well — a non-zero answer here means one was written.`);
}

// -------------------------------------- 4. THE COMBINED 3000 BPS CEILING
console.log('\n  ── 4. THE COMBINED 3000 BPS CEILING, AND MAX_PARTNERS ──');
console.log('  SetPartner counts THIS entry\'s REPLACEMENT, not its addition (:3309-3315):');
console.log('      others = Σ bps of every entry whose key != this one');
console.log('      assert(others + msg.bps <= PARTNER_BPS_CEIL) throw ERR_BAD_PARTNER_BPS');
console.log('      assert(n < MAX_PARTNERS)                     throw ERR_TOO_MANY_PARTNERS');
console.log('  The bps assert runs FIRST, so a fifth partner that would ALSO breach the');
console.log('  ceiling reports 441, not 445. Both orders are probed below.');
const CAP_STEP = Math.floor(PARTNER_BPS_CEIL / MAX_PARTNERS);      // 750 at the shipping caps
{
    // CAP-1 — over the ceiling on a virgin map.
    {
        const q = qid();
        MUTATED = true;
        const tx = await refuseOp(W1, setPartnerBody(P1.address, PARTNER_BPS_CEIL + 1, q),
                                  RegV4Op.setPartner, q,
                                  `CAP-1 SetPartner ${PARTNER_BPS_CEIL + 1} bps on an empty map`);
        reportAdminRefusal('CAP-1', `a single partner above ${PARTNER_BPS_CEIL} bps`, tx,
            ERR_BAD_PARTNER_BPS, 'ERR_BAD_PARTNER_BPS');
        const bps = await readPartnerBps(P1.address);
        assert('CAP-1s', 'the over-ceiling SetPartner wrote nothing',
            bps === 0, `partnerBpsOf(partner 1) is ${bps}, expected 0.`);
    }
    // CAP-2..4 — three partners up to 3 x CAP_STEP.
    let added = 0;
    for (const [i, p] of PARTNERS.slice(0, 3).entries()) {
        const ok = await setPartner(p, CAP_STEP, `filling to the cap (${i + 1}/${MAX_PARTNERS})`);
        if (ok) added += 1;
    }
    const s3 = await readPartnerShare();
    assert('CAP-2', `${MAX_PARTNERS - 1} partners at ${CAP_STEP} bps each are accepted`,
        added === 3 && s3.ok && s3.bps === CAP_STEP * 3 && s3.count === 3,
        `partnerShare() is (${s3.bps} bps, ${s3.count}), expected (${CAP_STEP * 3}, 3); ` +
        `${added} of 3 SetPartner calls were confirmed.`);

    // CAP-3 — the fourth, one bps over the ceiling.
    {
        const q = qid();
        const over = PARTNER_BPS_CEIL - CAP_STEP * 3 + 1;
        const tx = await refuseOp(W1, setPartnerBody(P4.address, over, q), RegV4Op.setPartner, q,
                                  `CAP-3 SetPartner ${over} bps — one over the combined ceiling`);
        reportAdminRefusal('CAP-3', 'a fourth partner taking the total over the ceiling', tx,
            ERR_BAD_PARTNER_BPS, 'ERR_BAD_PARTNER_BPS',
            `others is ${CAP_STEP * 3} and the request is ${over}, so ` +
            `${CAP_STEP * 3} + ${over} = ${CAP_STEP * 3 + over} > ${PARTNER_BPS_CEIL}.`);
        const bps = await readPartnerBps(P4.address);
        const s = await readPartnerShare();
        assert('CAP-3s', 'the refused fourth partner left the map at three',
            bps === 0 && s.ok && s.count === 3 && s.bps === CAP_STEP * 3,
            `partnerBpsOf(partner 4) is ${bps}; partnerShare() (${s.bps}, ${s.count}).`);
    }
    // CAP-4 — the fourth, landing EXACTLY on the ceiling.
    {
        const exact = PARTNER_BPS_CEIL - CAP_STEP * 3;
        const ok = await setPartner(P4, exact, 'the fourth, exactly at the combined ceiling');
        const s = await readPartnerShare();
        assert('CAP-4', `${MAX_PARTNERS} partners summing to EXACTLY ${PARTNER_BPS_CEIL} bps are accepted`,
            ok && s.ok && s.bps === PARTNER_BPS_CEIL && s.count === MAX_PARTNERS,
            `partnerShare() is (${s.bps} bps, ${s.count}), expected ` +
            `(${PARTNER_BPS_CEIL}, ${MAX_PARTNERS}). The assert is \`<=\`, so the ceiling itself is legal.`);
    }
    // CAP-5 — a REPLACEMENT that breaches the ceiling.
    {
        const q = qid();
        const bump = CAP_STEP + 1;
        const tx = await refuseOp(W1, setPartnerBody(P1.address, bump, q), RegV4Op.setPartner, q,
                                  `CAP-5 REPLACE partner 1 with ${bump} bps at the cap`);
        reportAdminRefusal('CAP-5', 'raising an EXISTING partner past the combined ceiling', tx,
            ERR_BAD_PARTNER_BPS, 'ERR_BAD_PARTNER_BPS',
            `This is the case the \`e.getKey() != pHash\` filter exists for: the entry being\n` +
            `replaced must NOT count toward \`others\`, or every re-set of an existing partner\n` +
            `would refuse. It must also not be FORGOTTEN, or a replacement could raise the\n` +
            `total past the ceiling — which is what this probe asks for.`);
        const bps = await readPartnerBps(P1.address);
        assert('CAP-5s', 'the refused replacement left the old rate in place',
            bps === CAP_STEP, `partnerBpsOf(partner 1) is ${bps}, expected ${CAP_STEP}.`);
    }
    // CAP-6 — a replacement DOWNWARD is accepted.
    {
        const lower = CAP_STEP - 50;
        const ok = await setPartner(P1, lower, 'lowering an existing partner');
        const s = await readPartnerShare();
        assert('CAP-6', 'an existing partner\'s rate can be REPLACED within the ceiling',
            ok && s.ok && s.bps === PARTNER_BPS_CEIL - 50 && s.count === MAX_PARTNERS,
            `partnerBpsOf(partner 1) did not become ${lower}, or partnerShare() is ` +
            `(${s.bps}, ${s.count}) rather than (${PARTNER_BPS_CEIL - 50}, ${MAX_PARTNERS}).`);
    }
    // CAP-7 — a FIFTH partner, with room under the bps ceiling. 445, not 441.
    {
        const q = qid();
        const tx = await refuseOp(W1, setPartnerBody(STRANGER.address, 50, q), RegV4Op.setPartner, q,
                                  'CAP-7 a FIFTH partner, inside the bps ceiling');
        reportAdminRefusal('CAP-7', `a fifth partner (MAX_PARTNERS is ${MAX_PARTNERS})`, tx,
            ERR_TOO_MANY_PARTNERS, 'ERR_TOO_MANY_PARTNERS',
            `The bps assert is satisfied on purpose here — others is ${PARTNER_BPS_CEIL - 50} and the\n` +
            `request is 50, which lands exactly on ${PARTNER_BPS_CEIL} — so the ONLY thing that can refuse\n` +
            `it is the count. A ${ERR_BAD_PARTNER_BPS} here would mean the count assert is unreachable and the map\n` +
            `is bounded only by the ceiling, which is not the same bound: it caps the MONEY,\n` +
            `not the number of sends, and the fan-out budget is per-SEND (:760).`);
        const bps = await readPartnerBps(STRANGER.address);
        const s = await readPartnerShare();
        assert('CAP-7s', 'the fifth partner was not written',
            bps === 0 && s.ok && s.count === MAX_PARTNERS,
            `partnerBpsOf(stranger) is ${bps}; partnerShare() count ${s.count}.`);
    }
    // CAP-8 — bps 0 on a NON-member, with the map full. Still 445.
    {
        const q = qid();
        const tx = await refuseOp(W1, setPartnerBody(FEEDEST.address, 0, q), RegV4Op.setPartner, q,
                                  'CAP-8 SetPartner(bps=0) on an address that is NOT a partner');
        reportAdminRefusal('CAP-8', 'a zero-bps entry for a NON-member while the map is full', tx,
            ERR_TOO_MANY_PARTNERS, 'ERR_TOO_MANY_PARTNERS',
            `bps == 0 is the DELETE path (:3318), but the two asserts run first and \`others\`\n` +
            `excludes only THIS key — which is not in the map — so n is ${MAX_PARTNERS} and the count assert\n` +
            `fires. A harmless quirk, recorded because it is the kind of thing an ops runbook\n` +
            `trips over: "clear partner X" fails with 'too many partners' when X was never one.`);
        const s = await readPartnerShare();
        assert('CAP-8s', 'the no-op delete changed nothing',
            s.ok && s.count === MAX_PARTNERS && s.bps === PARTNER_BPS_CEIL - 50,
            `partnerShare() is (${s.bps}, ${s.count}).`);
    }
    // Put partner 1 back on the step, so the map sits exactly at the cap for CAPPAY.
    await setPartner(P1, CAP_STEP, 'restoring the even split at the cap');
    const sFinal = await readPartnerShare();
    assert('CAP-9', `the map now sits at exactly ${PARTNER_BPS_CEIL} bps across ${MAX_PARTNERS} partners`,
        sFinal.ok && sFinal.bps === PARTNER_BPS_CEIL && sFinal.count === MAX_PARTNERS,
        `partnerShare() is (${sFinal.bps} bps, ${sFinal.count}). CAPPAY-* below measures the\n` +
        `payout at the cap and cannot start from anywhere else.`);
}

// ------------------------------------------- 5. CONFIG BOOKS NO REVENUE
{
    const now = await readTraction();
    assert('TRAC-1', 'traction() did not move across the whole partner-config section',
        TRAC_AT_CONFIG_START.ok && now.ok &&
        now.revenue === TRAC_AT_CONFIG_START.revenue &&
        now.regs === TRAC_AT_CONFIG_START.regs &&
        now.renewals === TRAC_AT_CONFIG_START.renewals,
        `totalRevenue ${TRAC_AT_CONFIG_START.revenue} -> ${now.revenue}, ` +
        `registrations ${TRAC_AT_CONFIG_START.regs} -> ${now.regs}, ` +
        `renewals ${TRAC_AT_CONFIG_START.renewals} -> ${now.renewals}.\n` +
        `Sections 2-4 sent ~25 admin messages and not one is a sale. Every one of them\n` +
        `attaches ${ton(ADMIN_VALUE)} that the registrar KEEPS (an admin op has no refund path), so the\n` +
        `BALANCE moves — but \`traction()\` is the revenue LEDGER and must not. If it did,\n` +
        `an admin op is writing st.totalRevenue and "provable traction" is not provable.`);
}

// -------------------------------- 6. THE PAYOUT AT THE COMBINED CEILING
console.log('\n  ── 6. CAPPAY — FOUR PARTNERS AT THE 3000 BPS CAP, PAID ──');
console.log('  Each cut is computed and sent SEPARATELY (:1640-1650), each floors, and each');
console.log('  goes out with PAY_FEES_SEPARATELY so the recipient gets the exact figure. The');
console.log('  three properties: every cut exact, sum(shares) <= price, and the truncation');
console.log('  remainder booked as the registrar\'s revenue rather than leaking to a partner.');
{
    const c = slotOf('CAPPAY');
    const ids: [string, string][] = [
        ['CAPPAY-1', 'the sale at the partner cap completed'],
        ['CAPPAY-2', 'partner 1 received EXACTLY its floored cut'],
        ['CAPPAY-3', 'partner 2 received EXACTLY its floored cut'],
        ['CAPPAY-4', 'partner 3 received EXACTLY its floored cut'],
        ['CAPPAY-5', 'partner 4 received EXACTLY its floored cut'],
        ['CAPPAY-6', 'sum(shares) <= price, and the remainder stayed with the registrar'],
        ['CAPPAY-7', 'traction() moved by fee minus the combined partner cut'],
    ];
    if (!c) skipAll(ids, slotReason('CAPPAY'));
    else {
        const rates: number[] = [];
        for (const p of PARTNERS) rates.push((await readPartnerBps(p.address)) ?? 0);
        const salt = await commitFor(c);
        const s = await revealSale(c, salt, { referrer: null, note: 'four partners at the cap' });
        reportSale(s, PARTNERS.map((p, i) => ({ who: p.label, addr: p.address, bps: rates[i] })));
        assert('CAPPAY-1', ids[0][1], s.ok, saleFailDetail(s));
        if (!s.ok) skipAll(ids.slice(1), 'the sale did not complete — see CAPPAY-1');
        else {
            for (const [i, p] of PARTNERS.entries())
                assertCut(ids[i + 1][0], ids[i + 1][1], s, p, rates[i], 'partner');
            // OBSERVED for the bound (it is about the money that actually left) and
            // EXPECTED for the ledger (see the note on assertTraction).
            const shares = PARTNERS.reduce((a, p) => a + sumTo(s.tx, p.address), 0n);
            const wantShares = rates.reduce((a, b) => a + cutOf(s.cost, b), 0n);
            const totalBps = rates.reduce((a, b) => a + b, 0);
            assertBound('CAPPAY-6', ids[5][1], s, shares, totalBps);
            assertTraction('CAPPAY-7', ids[6][1], s, wantShares);
        }
    }
}

// --------------------------------------------- 7. REMOVAL, BOTH DOORS
console.log('\n  ── 7. REMOVING A PARTNER — TWO DOORS, ONE SEMANTIC ──');
console.log('  SetPartner with bps == 0 deletes the entry (:3318); RemovePartner (:3327) does');
console.log('  the same but ASSERTS the entry exists first, so it refuses ERR_PARTNER_NOT_FOUND');
console.log('  on a non-member where SetPartner(0) would have been a silent no-op — except');
console.log('  when the map is full, which is CAP-8 above.');
{
    const ok0 = await setPartner(P4, 0, 'REM-1: bps 0 is the delete');
    const s0 = await readPartnerShare();
    const b0 = await readPartnerBps(P4.address);
    assert('REM-1', 'SetPartner(bps = 0) removes the partner',
        ok0 && b0 === 0 && s0.ok && s0.count === MAX_PARTNERS - 1,
        `partnerBpsOf(partner 4) is ${b0}; partnerShare() is (${s0.bps}, ${s0.count}), ` +
        `expected count ${MAX_PARTNERS - 1}.`);

    const ok1 = await removePartner(P3, 'REM-2: the dedicated op');
    const s1 = await readPartnerShare();
    assert('REM-2', 'RemovePartner removes the partner',
        ok1 && s1.ok && s1.count === MAX_PARTNERS - 2,
        `partnerShare() is (${s1.bps}, ${s1.count}), expected count ${MAX_PARTNERS - 2}.`);

    const q = qid();
    const tx = await refuseOp(W1, removePartnerBody(P3.address, q), RegV4Op.removePartner, q,
                              'REM-3 RemovePartner on an address that is no longer a partner');
    reportAdminRefusal('REM-3', 'RemovePartner on a non-member', tx,
        ERR_PARTNER_NOT_FOUND, 'ERR_PARTNER_NOT_FOUND',
        `\`assert(prp.partners.get(rHash).isFound) throw ERR_PARTNER_NOT_FOUND\` (:3333).\n` +
        `Unlike SetPartner it carries no workchain check (the handler binds \`_wc2\`), which\n` +
        `is harmless: nothing masterchain can be in the map for it to find (MCP-1).`);
    const s2 = await readPartnerShare();
    assert('REM-3s', 'the refused RemovePartner changed nothing',
        s2.ok && s1.ok && s2.count === s1.count && s2.bps === s1.bps,
        `partnerShare() ${s1.bps}/${s1.count} -> ${s2.bps}/${s2.count}.`);

    await removePartner(P2, 'REM-4: clearing down to one');
    const s3 = await readPartnerShare();
    assert('REM-4', 'the map is down to a single partner',
        s3.ok && s3.count === 1,
        `partnerShare() is (${s3.bps}, ${s3.count}), expected one partner.`);
}

// ------------------------------------- 8. ONE PARTNER, THE EXACT CUT
console.log('\n  ── 8. ONE PARTNER AT ' + PARTNER_BPS + ' BPS — THE EXACT CUT ──');
console.log('  The headline arithmetic: the partner receives EXACTLY floor(fee x bps / 10000),');
console.log('  read off the message the registrar emitted, and traction() moves by the fee');
console.log('  MINUS that cut and nothing else.');
{
    const c = slotOf('PART');
    const ids: [string, string][] = [
        ['PART-1', 'the single-partner sale completed'],
        ['PART-2', `the partner received EXACTLY floor(fee x ${PARTNER_BPS} / 10000)`],
        ['PART-3', 'traction() moved by fee minus the partner cut, to the nanoton'],
        ['PART-4', 'no OTHER address was paid out of the fee'],
        ['PART-5', "the partner's wallet netted the cut, less its own recv_internal gas"],
    ];
    if (!c) skipAll(ids, slotReason('PART'));
    else {
        await setPartner(P1, PARTNER_BPS, `the single-partner rate for PART-*`);
        for (const p of PARTNERS.slice(1)) {
            const b = await readPartnerBps(p.address);
            if (b !== null && b > 0) await removePartner(p, 'PART-* wants exactly one partner');
        }
        const share = await readPartnerShare();
        if (!share.ok || share.count !== 1 || share.bps !== PARTNER_BPS) {
            skipAll(ids, `could not get the map to exactly one partner at ${PARTNER_BPS} bps — ` +
                         `partnerShare() reads (${share.bps}, ${share.count}).`);
        } else {
            const pBefore = await settledBalance(P1.address);
            const salt = await commitFor(c);
            const s = await revealSale(c, salt, { referrer: null, note: 'one partner' });
            const pAfter = await settledBalance(P1.address);
            reportSale(s, [{ who: P1.label, addr: P1.address, bps: PARTNER_BPS }]);
            assert('PART-1', ids[0][1], s.ok, saleFailDetail(s));
            if (!s.ok) skipAll(ids.slice(1), 'the sale did not complete — see PART-1');
            else {
                assertCut('PART-2', ids[1][1], s, P1, PARTNER_BPS, 'partner');
                assertTraction('PART-3', ids[2][1], s, cutOf(s.cost, PARTNER_BPS));
                let stray = 0n;
                for (const a of [P2, P3, P4, REF, KOL, RM, PM]) stray += sumTo(s.tx, a.address);
                assert('PART-4', ids[3][1], s.tx.found && stray === 0n,
                    `${stray} nanoton went to an address that holds no share.\n${describe(s.tx)}`);
                const want = cutOf(s.cost, PARTNER_BPS);
                const delta = pAfter - pBefore;
                console.log(`         partner wallet ${pBefore} -> ${pAfter}  (delta ${delta}, ` +
                            `cut ${want}, tolerance ${recipientNoiseWhy()})`);
                assert('PART-5', ids[4][1], abs(delta - want) <= recipientNoise(),
                    `delta ${delta}, cut ${want}, difference ${delta - want} — outside\n` +
                    `${recipientNoiseWhy()}.\n` +
                    `If PART-2 PASSED, the registrar sent the exact figure and this is a\n` +
                    `CALIBRATION problem, not a short payout: raise the allowance in\n` +
                    `recipientNoise(), or check whether the node's param 21 read succeeded (it\n` +
                    `reported ${FEES.ok ? FEES.gasPrice + ' nanoton/gas' : 'UNREADABLE — ' + FEES.err}).` +
                    `${P1_LIVE ? '' : '\nNOTE: partner 1 could not be DEPLOYED, so it has no code and no ' +
                     'compute\nphase — the delta should have been the full amount.'}`);
            }
        }
    }
    await clearPartners('the referral section wants a clean fee');
}

// -------------------------------------- 9. THE PUBLIC REFERRAL CEILING
console.log('\n  ── 9. SetReferralBps BOUNDS ──');
console.log(`  \`assert(msg.referralBps <= REFERRAL_BPS_CEIL) throw ERR_BAD_REFERRAL_BPS\``);
console.log(`  (:3152). REFERRAL_BPS_CEIL is ${REFERRAL_BPS_CEIL} (:197) and ERR_BAD_REFERRAL_BPS is ` +
            `${ERR_BAD_REFERRAL_BPS} (:384) —`);
console.log('  the two figures the audit quotes, confirmed against the source above and');
console.log('  against the chain below. The field is a uint16, so the wire cannot carry more');
console.log('  than 65535 and the assert is the only bound that matters.');
{
    const before = await readReferralBps();
    const q = qid();
    const tx = await refuseOp(W1, setReferralBpsBody(REFERRAL_BPS_CEIL + 1, q),
                              RegV4Op.setReferralBps, q,
                              `RB-1 SetReferralBps ${REFERRAL_BPS_CEIL + 1} — one over the ceiling`);
    reportAdminRefusal('RB-1', `a public referral rate above ${REFERRAL_BPS_CEIL} bps`, tx,
        ERR_BAD_REFERRAL_BPS, 'ERR_BAD_REFERRAL_BPS');
    const after = await readReferralBps();
    assert('RB-2', 'the refused SetReferralBps left the rate untouched',
        after === before, `referralBps() ${before} -> ${after}.`);

    const okCeil = await setReferralBps(REFERRAL_BPS_CEIL, 'RB-3: the ceiling exactly');
    const atCeil = await readReferralBps();
    assert('RB-3', `the ceiling itself (${REFERRAL_BPS_CEIL} bps) is accepted — the assert is <=`,
        okCeil && atCeil === REFERRAL_BPS_CEIL,
        `referralBps() is ${atCeil}, expected ${REFERRAL_BPS_CEIL}.`);

    const okWork = await setReferralBps(PUBLIC_BPS, 'RB-4: the working rate for REF-*');
    const atWork = await readReferralBps();
    assert('RB-4', `the public rate is now ${PUBLIC_BPS} bps for the referral measurements`,
        okWork && atWork === PUBLIC_BPS, `referralBps() is ${atWork}, expected ${PUBLIC_BPS}.`);

    // Two samples under two DIFFERENT public rates are now on record for both
    // referrer addresses, so the restore can tell an override from a fallback.
    const vK = decideOverride(KOL), vR = decideOverride(REF);
    console.log(`  override probe · KOL: ${vK.note}`);
    console.log(`  override probe · REF: ${vR.note}`);
    if (vR.known && vR.value !== null)
        console.log(`  ⚠ the REF wallet already carries a KOL override of ${vR.value} bps. REF-* ` +
                    `measures the\n    PUBLIC rate, so it will report the effective rate it ` +
                    `actually reads.`);
}

// ------------------------------------------ 10. THE KOL OVERRIDE CEILING
console.log('\n  ── 10. SetReferrerRate BOUNDS — THE PER-REFERRER OVERRIDE ──');
console.log(`  \`assert(msg.bps <= REFERRAL_KOL_BPS_CEIL) throw ERR_BAD_KOL_BPS\` (:3342).`);
console.log(`  REFERRAL_KOL_BPS_CEIL is ${REFERRAL_KOL_BPS_CEIL} (:198) — HIGHER than the public ceiling, ` +
            `because a KOL`);
console.log('  deal is negotiated and a public affiliate rate is not. effectiveReferralBps');
console.log('  (:848) ALSO clamps to it on READ, so a map entry above the cap could not be');
console.log('  spent even if one existed.');
{
    const before = await readReferrerRate(KOL.address);
    const q = qid();
    const tx = await refuseOp(W1, setReferrerRateBody(KOL.address, REFERRAL_KOL_BPS_CEIL + 1, q),
                              RegV4Op.setReferrerRate, q,
                              `KOLB-1 SetReferrerRate ${REFERRAL_KOL_BPS_CEIL + 1} — one over the KOL ceiling`);
    reportAdminRefusal('KOLB-1', `a KOL override above ${REFERRAL_KOL_BPS_CEIL} bps`, tx,
        ERR_BAD_KOL_BPS, 'ERR_BAD_KOL_BPS',
        `Note this is a DIFFERENT code from the public rate's ${ERR_BAD_REFERRAL_BPS}, and a different\n` +
        `ceiling. A ${ERR_BAD_REFERRAL_BPS} here would mean the two paths share a bound and the KOL tier\n` +
        `silently cannot exceed ${REFERRAL_BPS_CEIL}%.`);
    const after = await readReferrerRate(KOL.address);
    assert('KOLB-2', 'the refused SetReferrerRate left the rate untouched',
        after === before, `referrerRate(KOL) ${before} -> ${after}.`);

    const okCeil = await setReferrerRate(KOL, REFERRAL_KOL_BPS_CEIL, 'KOLB-3: the ceiling exactly');
    const atCeil = await readReferrerRate(KOL.address);
    assert('KOLB-3', `the KOL ceiling itself (${REFERRAL_KOL_BPS_CEIL} bps) is accepted`,
        okCeil && atCeil === REFERRAL_KOL_BPS_CEIL,
        `referrerRate(KOL) is ${atCeil}, expected ${REFERRAL_KOL_BPS_CEIL}.`);
}

// ------------------------------- 11. A REFERRER AT THE PUBLIC RATE
console.log('\n  ── 11. REF — A REFERRER PAID AT THE PUBLIC RATE ──');
console.log('  The cut comes OUT of the fee, not on top of it, and the send carries');
console.log('  PAY_FEES_SEPARATELY (:2568) so the referrer is MADE WHOLE — without it the');
console.log('  forward fee came out of the payout and every referrer on every sale was');
console.log('  silently short. Two measurements: the emitted value (exact, the contract\'s');
console.log('  own arithmetic) and the wallet delta (exact minus the RECIPIENT\'s own gas,');
console.log('  which is a property of the node, not the contract).');
{
    const c = slotOf('REF');
    const ids: [string, string][] = [
        ['REF-1', 'the referred sale completed'],
        ['REF-2', 'the referrer received EXACTLY floor(fee x publicRate / 10000)'],
        ['REF-3', 'traction() moved by fee minus the referral cut'],
        ['REF-4', "the referrer's wallet netted the cut, less its own recv_internal gas"],
        ['REF-5', 'the referral did not reduce what the buyer paid'],
    ];
    if (!c) skipAll(ids, slotReason('REF'));
    else {
        const rate = await readReferrerRate(REF.address);
        const share = await readPartnerShare();
        if (rate === null) skipAll(ids, 'referrerRate(REF) is unreadable.');
        else if (share.ok && share.count !== 0)
            skipAll(ids, `partnerShare() reads (${share.bps}, ${share.count}) — REF-* measures the ` +
                         `referral cut alone and a partner would take a second cut out of the same fee.`);
        else {
            const rBefore = await settledBalance(REF.address);
            const salt = await commitFor(c);
            const s = await revealSale(c, salt, { referrer: REF, note: `referrer at ${rate} bps` });
            const rAfter = await settledBalance(REF.address);
            reportSale(s, [{ who: REF.label, addr: REF.address, bps: rate }]);
            assert('REF-1', ids[0][1], s.ok, saleFailDetail(s));
            if (!s.ok) skipAll(ids.slice(1), 'the sale did not complete — see REF-1');
            else {
                assertCut('REF-2', ids[1][1], s, REF, rate, 'referrer');
                assertTraction('REF-3', ids[2][1], s, cutOf(s.cost, rate));
                const want = cutOf(s.cost, rate);
                const delta = rAfter - rBefore;
                console.log('');
                console.log(`       PAY_FEES_SEPARATELY — THE REFERRER, TO THE NANOTON`);
                console.log(`         fee                  ${gram(s.cost)}`);
                console.log(`         rate                 ${rate} bps (${pct(rate)})`);
                console.log(`         registrar sent       ${sumTo(s.tx, REF.address)} nanoton`);
                console.log(`         floor(fee x bps)     ${want} nanoton`);
                console.log(`         their wallet delta   ${delta} nanoton`);
                console.log(`         difference           ${delta - want} nanoton   ` +
                            `(the RECIPIENT's own recv_internal gas)`);
                console.log(`         tolerance            ${recipientNoiseWhy()}`);
                console.log('');
                assert('REF-4', ids[3][1], abs(delta - want) <= recipientNoise(),
                    `delta ${delta}, cut ${want}, difference ${delta - want} — outside\n` +
                    `${recipientNoiseWhy()}.\n` +
                    `REF-2 above is the CONTRACT assertion and is exact. THIS one is a property of\n` +
                    `the NODE: what lands is the payout minus the receiving wallet's own gas. A\n` +
                    `failure here with REF-2 passing means "recalibrate", not "short payout".` +
                    `${REF_LIVE ? '' : '\nNOTE: the referrer wallet could not be DEPLOYED, so there ' +
                     'is no compute phase\nand the delta should have been the full amount.'}`);
                // The buyer's floor is `cost + ops` whether or not a referrer is named:
                // the cut is carved out of the fee (:2523 comment), so refundExcess
                // hands back exactly `paid - ops - cost` either way.
                const refund = sumTo(s.tx, W1.address);
                const wantRefund = s.paid - s.ops - s.cost;
                const slack = FEES.ok ? FEES.bcLump * 3n : toNano('0.005');
                console.log(`         refund to the buyer  ${refund} nanoton, expected ` +
                            `${wantRefund} less its forward fee (mode is IGNORE_ERRORS only, :1670)`);
                assert('REF-5', ids[4][1],
                    s.tx.found && refund <= wantRefund && wantRefund - refund <= slack,
                    `the buyer got ${refund} back; paid ${s.paid} - ops ${s.ops} - fee ${s.cost} = ` +
                    `${wantRefund}.\n` +
                    `refundExcess sends WITHOUT PAY_FEES_SEPARATELY, so the forward fee is deducted\n` +
                    `from the excess — a shortfall of up to ${slack} nanoton is that fee. A LARGER\n` +
                    `refund would mean the referral was discounted off the buyer's price instead of\n` +
                    `carved out of the seller's fee, which is a different (and much worse) product.`);
            }
        }
    }
}

// ---------------------------------- 12. THE OVERRIDE TAKES PRECEDENCE
console.log('\n  ── 12. KOL — THE PER-REFERRER OVERRIDE BEATS THE PUBLIC RATE ──');
console.log(`  Public rate ${PUBLIC_BPS} bps, this referrer's override ${KOL_BPS} bps. ` +
            `effectiveReferralBps`);
console.log('  (:848) returns the override when the map has one and the public rate when it');
console.log('  does not — so the SAME sale, from the SAME buyer, pays a different number.');
{
    const c = slotOf('KOL');
    const ids: [string, string][] = [
        ['KOL-1', 'the override is what referrerRate() reports, not the public rate'],
        ['KOL-2', 'the KOL sale completed'],
        ['KOL-3', 'the referrer was paid at the OVERRIDE rate, exactly'],
        ['KOL-4', 'traction() moved by fee minus the override cut'],
    ];
    if (!c) skipAll(ids, slotReason('KOL'));
    else {
        await setReferrerRate(KOL, KOL_BPS, 'the working override for KOL-*');
        const eff = await readReferrerRate(KOL.address);
        const pub = await readReferralBps();
        assert('KOL-1', ids[0][1], eff === KOL_BPS && pub === PUBLIC_BPS && KOL_BPS !== PUBLIC_BPS,
            `referrerRate(KOL) is ${eff}, referralBps() is ${pub}; the override was set to ` +
            `${KOL_BPS}.\nIf the two agree, the map entry is not being consulted and every sale ` +
            `pays the\npublic rate regardless of the deal.`);
        const salt = await commitFor(c);
        const s = await revealSale(c, salt, { referrer: KOL, note: `override ${KOL_BPS} bps` });
        reportSale(s, [{ who: KOL.label, addr: KOL.address, bps: eff ?? KOL_BPS }]);
        assert('KOL-2', ids[1][1], s.ok, saleFailDetail(s));
        if (!s.ok) skipAll(ids.slice(2), 'the sale did not complete — see KOL-2');
        else {
            const got = sumTo(s.tx, KOL.address);
            const wantOverride = cutOf(s.cost, KOL_BPS);
            const wantPublic = cutOf(s.cost, PUBLIC_BPS);
            assert('KOL-3', ids[2][1], s.tx.found && got === wantOverride,
                `the referrer received ${got} nanoton.\n` +
                `  at the OVERRIDE (${KOL_BPS} bps) that would be ${wantOverride}\n` +
                `  at the PUBLIC rate (${PUBLIC_BPS} bps) it would be ${wantPublic}\n` +
                (got === wantPublic
                    ? `IT WAS PAID AT THE PUBLIC RATE. The override in Config.referrerRates is not\n` +
                      `reaching effectiveReferralBps, so every negotiated KOL deal silently pays the\n` +
                      `list rate.\n`
                    : '') + `${describe(s.tx)}`);
            assertTraction('KOL-4', ids[3][1], s, wantOverride);
        }
    }
}

// -------------------------------------------------- 13. SELF-REFERRAL
console.log('\n  ── 13. SELF-REFERRAL — THE BUYER NAMES THEMSELF ──');
console.log('  R7-13. The guard is a HASH comparison against BOTH the recipient and the payer:');
console.log('      referrerHash != 0 && referrerHash != buyerHash && referrerHash != payerHash');
console.log('  (:2516-2517). Checking only `newOwner` let one person hold two wallets, pay from');
console.log('  A, deliver to B and name A as the referrer — a standing discount on the list');
console.log('  price for anyone who wanted it, forever, with traction() under-reporting by the');
console.log('  same amount. Here wallet 1 is BOTH the payer and the recipient, so the check is');
console.log('  the strictest form of it. This is a MEASUREMENT, not an assumption: the sale is');
console.log('  expected to SUCCEED and simply pay no cut.');
{
    const c = slotOf('SELF');
    const ids: [string, string][] = [
        ['SELF-1', 'the self-referred sale completed (it is not refused)'],
        ['SELF-2', 'NO referral cut was paid — the only message back is the change'],
        ['SELF-3', 'traction() booked the WHOLE fee'],
    ];
    if (!c) skipAll(ids, slotReason('SELF'));
    else {
        const share = await readPartnerShare();
        if (share.ok && share.count !== 0)
            skipAll(ids, `partnerShare() reads (${share.bps}, ${share.count}); SELF-* needs a fee ` +
                         `with no other claim on it.`);
        else {
            const salt = await commitFor(c);
            const s = await revealSale(c, salt, { referrer: W1, note: 'referrer == buyer == payer' });
            reportSale(s, []);
            assert('SELF-1', ids[0][1], s.ok, saleFailDetail(s) +
                `\nA REFUSAL would itself be a finding: the guard is written to IGNORE a\n` +
                `self-referral, not to reject the sale, so a buyer who mistypes their own address\n` +
                `into a referral field must still get their name.`);
            if (!s.ok) skipAll(ids.slice(1), 'the sale did not complete — see SELF-1');
            else {
                // Wallet 1 is the payer, so refundExcess targets it too. Exactly ONE
                // message back is the whole assertion: a second one is the cut.
                const msgs = outsTo(s.tx, W1.address);
                const total = msgs.reduce((a, m) => a + m.value, 0n);
                const wantRefund = s.paid - s.ops - s.cost;
                const slack = FEES.ok ? FEES.bcLump * 3n : toNano('0.005');
                const wouldHaveBeen = cutOf(s.cost, (await readReferralBps()) ?? 0);
                console.log(`         messages back to the payer: ${msgs.length} totalling ${total} ` +
                            `nanoton (change alone would be ~${wantRefund})`);
                assert('SELF-2', ids[1][1],
                    s.tx.found && msgs.length === 1 && total <= wantRefund &&
                    wantRefund - total <= slack,
                    `${msgs.length} message(s) totalling ${total} nanoton went back to the payer; the\n` +
                    `change alone is ${wantRefund} less its forward fee.\n` +
                    (total > wantRefund
                        ? `THE EXCESS IS A REFERRAL CUT PAID TO THE BUYER. That is R7-13, live: a ` +
                          `standing\ndiscount of ${wouldHaveBeen} nanoton on this sale, available ` +
                          `to anyone who names\ntheir own address.\n`
                        : '') + `${describe(s.tx)}`);
                assertTraction('SELF-3', ids[2][1], s, 0n,
                    `A self-referral that PAID would show here as a shortfall of exactly the cut —\n` +
                    `the counter books \`cost - referralCut - partnerCut\`, so the traction figure\n` +
                    `and the payout are two views of the same defect.`);
            }
        }
    }
}

// --------------------------------------- 14. F-11: A MASTERCHAIN REFERRER
console.log('\n  ── 14. F-11 — A MASTERCHAIN REFERRER EARNS NOTHING ──');
console.log('  The referrer is BUYER-supplied and paid with PAY_FEES_SEPARATELY, so the');
console.log('  contract covers the forward fee. A masterchain destination costs ~25x a');
console.log('  basechain one, which a buyer could set deliberately to bleed the contract on');
console.log('  every cheap registration. `refWc == BASECHAIN` (:2516) makes referrals');
console.log('  basechain-only; an off-chain referrer simply earns nothing. Again: the sale');
console.log('  SUCCEEDS, it just pays no cut.');
{
    const c = slotOf('MCR');
    const ids: [string, string][] = [
        ['MCR-1', 'the sale with a masterchain referrer completed'],
        ['MCR-2', 'nothing was sent to the masterchain referrer'],
        ['MCR-3', 'traction() booked the WHOLE fee'],
    ];
    if (!c) skipAll(ids, slotReason('MCR'));
    else {
        const share = await readPartnerShare();
        if (share.ok && share.count !== 0)
            skipAll(ids, `partnerShare() reads (${share.bps}, ${share.count}); MCR-* needs a fee ` +
                         `with no other claim on it.`);
        else {
            const rate = await readReferrerRate(RM.address);
            console.log(`  the masterchain referrer's EFFECTIVE rate reads ${rate} bps — ` +
                        `referrerRate() keys on\n  the account hash and knows nothing about the ` +
                        `workchain, so a non-zero answer\n  here is expected and is not the payout.`);
            const salt = await commitFor(c);
            const s = await revealSale(c, salt, { referrer: RM, note: 'MASTERCHAIN referrer' });
            reportSale(s, []);
            assert('MCR-1', ids[0][1], s.ok, saleFailDetail(s));
            if (!s.ok) skipAll(ids.slice(1), 'the sale did not complete — see MCR-1');
            else {
                assertNoPayout('MCR-2', ids[1][1], s, RM,
                    `F-11's guard is \`refWc == BASECHAIN\` and it sits in the same condition as the\n` +
                    `self-referral check, so a payout here means the workchain half was dropped.\n` +
                    `The cost is not the cut — it is the FORWARD FEE the contract pays on a\n` +
                    `masterchain send, on every registration an attacker cares to make.`);
                assertTraction('MCR-3', ids[2][1], s, 0n);
            }
        }
    }
}

// ------------------------------ 15. THE REFERRER IS ALSO A PARTNER
console.log('\n  ── 15. RP — THE REFERRER IS ALSO A PARTNER ──');
console.log('  Two independent claims on one fee, computed from two different maps, paid in');
console.log('  two separate messages to the SAME address. partnerCutOf runs on the GROSS fee');
console.log('  (:1492, and the comment at :1487 says so) precisely so a partner\'s cut does');
console.log('  not shrink when a referrer is involved — the two do not interact.');
{
    const c = slotOf('RP');
    const ids: [string, string][] = [
        ['RP-1', 'the sale completed with one address holding BOTH claims'],
        ['RP-2', 'the two cuts were paid as TWO messages, each exact'],
        ['RP-3', "the address' wallet netted both cuts, less its own gas"],
        ['RP-4', 'sum(shares) <= price, and traction() took the remainder'],
    ];
    if (!c) skipAll(ids, slotReason('RP'));
    else {
        await setPartner(P1, PARTNER_BPS, 'RP-*: partner 1 is also the referrer');
        const pbps = await readPartnerBps(P1.address);
        const rbps = await readReferrerRate(P1.address);
        if (pbps !== PARTNER_BPS || rbps === null) {
            skipAll(ids, `could not configure it: partnerBpsOf(P1) is ${pbps} (want ${PARTNER_BPS}) ` +
                         `and referrerRate(P1) is ${rbps}.`);
        } else {
            const before = await settledBalance(P1.address);
            const salt = await commitFor(c);
            const s = await revealSale(c, salt, { referrer: P1, note: 'partner AND referrer' });
            const after = await settledBalance(P1.address);
            const wantP = cutOf(s.cost, pbps);
            const wantR = cutOf(s.cost, rbps);
            console.log('');
            console.log(`       ONE ADDRESS, TWO CLAIMS on a fee of ${s.cost} nanoton`);
            console.log(`         partner  ${pbps} bps -> ${wantP} nanoton`);
            console.log(`         referral ${rbps} bps -> ${wantR} nanoton`);
            console.log(`         emitted  ${outsTo(s.tx, P1.address).map(m => m.value).join(' + ') || '(nothing)'}`);
            console.log(`       ${describe(s.tx)}`);
            console.log('');
            assert('RP-1', ids[0][1], s.ok, saleFailDetail(s));
            if (!s.ok) skipAll(ids.slice(1), 'the sale did not complete — see RP-1');
            else {
                const msgs = outsTo(s.tx, P1.address);
                const vals = msgs.map(m => m.value);
                const bothPresent = vals.includes(wantP) && vals.includes(wantR);
                const total = vals.reduce((a, v) => a + v, 0n);
                assert('RP-2', ids[1][1],
                    s.tx.found && msgs.length === 2 && bothPresent && total === wantP + wantR,
                    `${msgs.length} message(s) to ${eq(P1.address)}: ` +
                    `[${vals.join(', ')}] totalling ${total}.\n` +
                    `Expected exactly two — ${wantP} (partner, payPartner at :1636) and ${wantR}\n` +
                    `(referral, :2565) — because they are computed and sent independently. ONE\n` +
                    `message carrying the sum would still be the right money, but it would mean the\n` +
                    `two paths had been merged and partnerCutOf was no longer on the gross fee.\n` +
                    (msgs.length === 1 && total === wantP + wantR
                        ? `That is what happened: one message, the right total.\n` : '') +
                    `${describe(s.tx)}`);
                const delta = after - before;
                assert('RP-3', ids[2][1], abs(delta - (wantP + wantR)) <= recipientNoise() * 2n,
                    `wallet delta ${delta}, both cuts total ${wantP + wantR}, difference ` +
                    `${delta - (wantP + wantR)}.\n` +
                    `Tolerance is TWICE ${recipientNoiseWhy()} — two inbound messages, two\n` +
                    `recv_internal runs. RP-2 is the exact assertion; this one is calibration.`);
                assertBound('RP-4', ids[3][1], s, total, pbps + rbps);
            }
        }
    }
}

// ================ 16. R13-1 — BOTH CEILINGS AT ONCE, AND AN UNDER-PAYMENT
console.log('\n  ── 16. R13-1 — 3000 BPS OF PARTNERS AND A 3300 BPS KOL, ON ONE FEE ──');
console.log(`  ${PARTNER_BPS_CEIL} + ${REFERRAL_KOL_BPS_CEIL} = ${PARTNER_BPS_CEIL + REFERRAL_KOL_BPS_CEIL} bps = ` +
            `${pct(PARTNER_BPS_CEIL + REFERRAL_KOL_BPS_CEIL)} of the fee promised away before any gas is`);
console.log('  paid. R13-1 measured a registration that COMPLETED — buyer owns the name, the');
console.log('  NFT mints, partners and referrer paid in full — and left the registrar POORER');
console.log('  than it started, because opsBudgetRegister\'s compute allowance was flat and');
console.log('  assertCanonicalName\'s cost is per byte. REGISTER_COMPUTE_PER_BYTE (:810) is the');
console.log('  fix. This is the on-chain re-measurement of that property.');
{
    const c = slotOf('R131');
    const fundIds: [string, string][] = [
        ['FUND-1', 'an under-funded Reveal is REFUSED with ERR_INSUFFICIENT_PAYMENT (406)'],
        ['FUND-2', 'the under-funded Reveal was REFUNDED — the payment came back'],
        ['FUND-3', 'the refused Reveal wrote nothing: the name is still unregistered'],
    ];
    const ids: [string, string][] = [
        ['R131-1', 'the sale at BOTH ceilings completed'],
        ['R131-2', 'every partner cut is exact at the cap'],
        ['R131-3', 'the KOL referral cut is exact at its own cap'],
        ['R131-4', 'sum(shares) <= price with 63% promised away'],
        ['R131-5', 'traction() took exactly the truncation remainder'],
        ['R131-6', 'THE REGISTRAR ENDED THE SALE NET POSITIVE (R13-1)'],
    ];
    if (!c) { skipAll(fundIds, slotReason('R131')); skipAll(ids, slotReason('R131')); }
    else {
        // Both ceilings, exactly.
        const step = Math.floor(PARTNER_BPS_CEIL / MAX_PARTNERS);
        for (const [i, p] of PARTNERS.entries()) {
            const want = i === MAX_PARTNERS - 1 ? PARTNER_BPS_CEIL - step * (MAX_PARTNERS - 1) : step;
            await setPartner(p, want, `R131: filling to the cap (${i + 1}/${MAX_PARTNERS})`);
        }
        await setReferrerRate(KOL, REFERRAL_KOL_BPS_CEIL, 'R131: the KOL ceiling');
        const rates: number[] = [];
        for (const p of PARTNERS) rates.push((await readPartnerBps(p.address)) ?? 0);
        const kolRate = (await readReferrerRate(KOL.address)) ?? 0;
        const share = await readPartnerShare();
        console.log(`  configured: partnerShare() (${share.bps} bps, ${share.count}) · ` +
                    `referrerRate(KOL) ${kolRate} bps · combined ${share.bps + kolRate} bps`);

        const salt = await commitFor(c);

        // ---- FUND-*: the buyer is NOT charged less because 63% is promised away.
        // `paid < cost + ops` (:2526) is computed on the GROSS fee; the referral is
        // carved out of the seller's side. One nanoton short must still refuse.
        {
            const REFUND_TOLERANCE = refusalAllowance(c.bytes);   // R25-L6, node-derived
            const cost = (await quoteRegister(c.units, 1)) ?? 0n;
            const ops = await quoteRegOps(c.bytes);
            const balBefore = await settledBalance(W1.address);
            const short = await revealSale(c, salt, {
                referrer: KOL, value: cost + ops - 1n, expectRefusal: true,
                note: 'ONE NANOTON SHORT of cost + ops — must be refused',
            });
            const balAfter = await settledBalance(W1.address);
            const net = balBefore - balAfter;
            const reason = refusalReason(short.tx);
            console.log(`         sent ${cost + ops - 1n} · net cost ${net} nanoton · ` +
                        `RejectedRefund reason ${reason ?? '(none seen)'}`);
            console.log(`         allowance ${refusalAllowanceWhy(c.bytes)}`);
            console.log(`       ${describe(short.tx)}`);
            if (!short.tx.found) {
                say('FUND-1', fundIds[0][1], 'WARN',
                    `the transaction could not be read (${short.tx.err}), so the reason code is\n` +
                    `unconfirmed. FUND-2 and FUND-3 are balance and state reads and still hold.`);
            } else {
                assert('FUND-1', fundIds[0][1], reason === ERR_INSUFFICIENT_PAYMENT,
                    `the registrar answered with reason ${reason ?? '(no RejectedRefund at all)'}, ` +
                    `not ${ERR_INSUFFICIENT_PAYMENT}.\n` +
                    `The guard is \`if (paid < cost + ops) refundAndStop(…, ERR_INSUFFICIENT_PAYMENT)\`\n` +
                    `(:2526-2529) and \`cost\` is the GROSS fee — the referral and partner cuts come\n` +
                    `OUT of it, so no configuration can lower the buyer's floor. If this was\n` +
                    `ACCEPTED instead, ${pct(share.bps + kolRate)} of the fee was promised away on a payment that\n` +
                    `did not cover the fee.`);
            }
            assert('FUND-2', fundIds[1][1], net <= REFUND_TOLERANCE,
                `wallet 1 sent ${cost + ops - 1n} nanoton and is ${net} nanoton poorer — over the\n` +
                `allowance ${refusalAllowanceWhy(c.bytes)},\n` +
                `so the payment was NOT returned. The allowance is derived from the registrar's\n` +
                `own per-byte compute quote scaled by THIS node's gas price (R25-L6); if the\n` +
                `overshoot is small, read the emitted RejectedRefund above before believing it —\n` +
                `a refund that landed means the allowance is still short, not that money was kept.\n` +
                `This probe was sent ${REFUSAL_BOUNCE ? 'BOUNCEABLE' : 'NON-BOUNCEABLE'}, which is ` +
                `what a real wallet does (R8-12 verified\nOpenMask doing exactly that). Reveal is a ` +
                `PAID path and R10-1/R13-2 converted every\none of its guards to refundAndStop for ` +
                `this reason: on the most expensive message\nin the system, "refused" and "refused ` +
                `but kept the money" are different products.`);
            const stillFree = await gm(REGISTRAR, 'isRegistered', [intArg(c.hash)]);
            let taken = true;
            if (stillFree.ok) { try { taken = stillFree.stack!.readBoolean(); } catch { taken = true; } }
            const trac = await readTraction();
            assert('FUND-3', fundIds[2][1],
                !taken && trac.ok && short.before.ok &&
                trac.regs === short.before.regs && trac.revenue === short.before.revenue,
                `isRegistered is ${taken}; totalRegistrations ${short.before.regs} -> ${trac.regs}; ` +
                `totalRevenue ${short.before.revenue} -> ${trac.revenue}.\n` +
                `\`st.totalNames += 1\` runs BEFORE the payment guard (:2470) — but on a local\n` +
                `struct, and \`saveStorage\` is never reached, so the increment is discarded. A\n` +
                `moved counter here means a state write escaped an early return.`);
        }

        // ---- the real sale, same commitment. refundAndStop returns BEFORE
        // `auxR.commitments.delete(cmt)` (:2526 vs :2533), so the commit survived.
        const s = await revealSale(c, salt, { referrer: KOL, note: 'both ceilings' });
        reportSale(s, [
            ...PARTNERS.map((p, i) => ({ who: p.label, addr: p.address, bps: rates[i] })),
            { who: 'KOL referrer', addr: KOL.address, bps: kolRate },
        ]);
        assert('R131-1', ids[0][1], s.ok, saleFailDetail(s) +
            `\nNOTE: the commitment was made once and spent by the FUND-* probe first. If this\n` +
            `reveal failed with 413 ERR_NO_COMMITMENT, the refused path CONSUMED it, which\n` +
            `would mean refundAndStop no longer precedes the commitment delete.`);
        if (!s.ok) skipAll(ids.slice(1), 'the sale did not complete — see R131-1');
        else {
            let partnerOk = true;
            const partnerDetail: string[] = [];
            let partnerShares = 0n;
            for (const [i, p] of PARTNERS.entries()) {
                const got = sumTo(s.tx, p.address);
                const want = cutOf(s.cost, rates[i]);
                partnerShares += got;
                if (got !== want) {
                    partnerOk = false;
                    partnerDetail.push(`${p.label} ${rates[i]} bps: got ${got}, want ${want}`);
                }
            }
            assert('R131-2', ids[1][1], s.tx.found && partnerOk,
                partnerDetail.join('\n') + `\n${describe(s.tx)}`);
            assertCut('R131-3', ids[2][1], s, KOL, kolRate, 'referrer');
            const shares = partnerShares + sumTo(s.tx, KOL.address);
            const wantShares = rates.reduce((a, b) => a + cutOf(s.cost, b), 0n)
                             + cutOf(s.cost, kolRate);
            assertBound('R131-4', ids[3][1], s, shares, share.bps + kolRate);
            assertTraction('R131-5', ids[4][1], s, wantShares);
            assertNetPositive('R131-6', ids[5][1], s,
                `The name is ${s.c.bytes} bytes, the fee is ${s.cost} nanoton, ` +
                `${pct(share.bps + kolRate)} of it is promised away,\n` +
                `and registerOpsBudget(${s.c.bytes}) quoted ${s.ops} nanoton for the mechanical cost.\n` +
                `The WORST case for this property is the cheapest tier at the longest name — if\n` +
                `this passes on a ${s.c.bytes}-byte name it has not been tested at 110 bytes (R24-3).`);
        }
    }
    await clearPartners('the accounting section wants a quiet fee');
}

// ============================ 17. WHERE THE MONEY GOES WHEN IT LEAVES
console.log('\n  ── 17. feeDestination, WithdrawFees, AND THE `to` FIELD THAT IS ENFORCED ──');
const ACC_IDS: [string, string][] = [
    ['ACC-1', 'freeBalance() is readable and does not exceed the balance'],
    ['ACC-2', 'SetFeeDestination moves the payout target'],
    ['ACC-3', 'a WithdrawFees whose `to` MATCHES feeDestination succeeds and pays it'],
    ['ACC-4', "the new destination's balance rose by the withdrawal"],
    ['ACC-5', 'a withdrawal above freeBalance() -> ERR_WITHDRAW_EXCEEDS_FREE (449)'],
    ['ACC-6', 'the refused withdrawal sent nothing'],
];
// R25: these three used to demonstrate OPEN finding R16-2 ("WithdrawFees decodes
// `to` off the wire and discards it") — a PASS meant the finding reproduced.
// R17-37 closed it at emoji_registrar_v4.tolk:4419, so they are INVERTED and now
// pin the fix. R162-3 is new: the balance-side statement of the same property,
// which survives an endpoint that cannot serve transactions.
const R162_IDS: [string, string][] = [
    ['R162-1', 'R17-37: a WithdrawFees naming a FOREIGN `to` is REFUSED (476)'],
    ['R162-2', 'the refused withdrawal paid NOBODY — not the named address, not feeDestination'],
    ['R162-3', 'the decoy named in the refused `to` never received anything, across BOTH probes'],
];
if (SKIP_WITHDRAW) {
    skipAll(ACC_IDS, 'SKIP_WITHDRAW=1 was set.');
    skipAll(R162_IDS, 'SKIP_WITHDRAW=1 was set.');
} else {
    const bal = await balanceOf(REGISTRAR);
    const free = await readFreeBalance();
    console.log(`  registrar balance ${gram(bal)}`);
    console.log(`  freeBalance()     ${free === null ? '(unreadable)' : gram(free)}`);
    console.log('  freeBalance() is balance MINUS live bidder escrow, the resolver fan-out');
    console.log('  reserve, 0.5 GRAM per live auction lot and 0.0016 GRAM per registered name');
    console.log('  (freeBalanceOf, :2820). WithdrawFees applies the IDENTICAL expression at');
    console.log('  :4429 — the V7-1 rule: a getter that over-reports is worse than no getter,');
    console.log('  because ops read it and withdraw it.');
    assert('ACC-1', ACC_IDS[0][1], free !== null && free >= 0n && bal >= 0n && free <= bal,
        `freeBalance() is ${free}, balance is ${bal}.\n` +
        `A figure ABOVE the balance is unwithdrawable by definition; a NEGATIVE one means the\n` +
        `reserves already exceed the balance and the account is heading for a freeze.`);

    // How much to move. Small, and a quarter of what is free, so the reserve is
    // never the thing under test here.
    const amount = free === null || free <= 0n ? 0n
                 : (WITHDRAW_TON < free / 4n ? WITHDRAW_TON : free / 4n);
    if (amount < toNano('0.02')) {
        skipAll(ACC_IDS.slice(1), `freeBalance() is ${free === null ? 'unreadable' : ton(free)} — ` +
            `too little to move a meaningful amount.\nRegister a few names on this deployment, or ` +
            `lower WITHDRAW_TON.`);
        skipAll(R162_IDS, 'there was nothing free to withdraw — see ACC-2.');
    } else {
        // The decoy is deliberately NOT the old feeDestination: an idle wallet is a
        // clean control, and wallet 1 is paying gas throughout so its balance moves
        // for unrelated reasons.
        const DECOY = STRANGER;
        MUTATED = true;
        const okSet = await (async () => {
            const q = qid();
            const tx = await adminOp(setFeeDestinationBody(FEEDEST.address, q),
                                     RegV4Op.setFeeDestination, q,
                                     `SetFeeDestination -> ${FEEDEST.label}`);
            if (tx.found && tx.exit !== 0) { console.log(`         ${describe(tx)}`); return false; }
            const got = await until('feeDestination() to follow',
                readFeeDestination, v => v !== null && v.equals(FEEDEST.address), 20, 3000);
            return got.hit;
        })();
        const dest = await readFeeDestination();
        assert('ACC-2', ACC_IDS[1][1],
            okSet && dest !== null && dest.equals(FEEDEST.address),
            `feeDestination() is ${short(dest)}, expected ${eq(FEEDEST.address)}.`);

        const destBefore = await settledBalance(FEEDEST.address);
        const decoyBefore = await settledBalance(DECOY.address);
        console.log('');
        console.log('  ############################################################################');
        console.log('  ##  R17-37 — THE `to` FIELD IS ENFORCED NOW. R16-2 IS CLOSED.             ##');
        console.log('  ##                                                                        ##');
        console.log('  ##  struct (0x00000004) WithdrawFees { queryId; amount: coins;            ##');
        console.log('  ##                                     to: address }                      ##');
        console.log('  ##                                                                        ##');
        console.log('  ##  R16-2 recorded that `to` was DECODED OFF THE WIRE AND DISCARDED: the  ##');
        console.log('  ##  compiled Fift read `64 LDU / NIP / LDGRAMS / DROP`, so the trailing    ##');
        console.log('  ##  address was structurally optional and the handler always paid          ##');
        console.log('  ##  `cfg.feeDestination`. The wrapper published withdrawFeesBody(amount,   ##');
        console.log('  ##  to), so an integrator read a field that looked like a destination and  ##');
        console.log('  ##  was not one.                                                           ##');
        console.log('  ##                                                                        ##');
        console.log('  ##  R17-37 (:4419) KEPT the field and made it a CROSS-CHECK:               ##');
        console.log('  ##      assert(msg.to == cfgW.feeDestination)                              ##');
        console.log('  ##          throw ERR_WRONG_FEE_DESTINATION;   // 476, :944                ##');
        console.log('  ##  A stale `feeDestination` is now a loud 476 with the funds still in     ##');
        console.log('  ##  the contract, instead of a silent payment to the old treasury. It      ##');
        console.log('  ##  also makes a SHORT body fail: `to` is the last field, so reading it    ##');
        console.log('  ##  forces Tolk to require every bit of the struct (R17-7\'s mechanism,     ##');
        console.log('  ##  used here in our favour).                                              ##');
        console.log('  ##                                                                        ##');
        console.log('  ##  SO A PASS BELOW MEANS THE FIX HOLDS, NOT THAT A FINDING REPRODUCED.    ##');
        console.log('  ############################################################################');
        console.log(`  withdrawing ${gram(amount)}, twice — once named WRONG, once named RIGHT`);
        console.log(`    feeDestination()  ${eq(FEEDEST.address)}   <- the only legal destination`);
        console.log(`    the decoy         ${eq(DECOY.address)}   <- what probe 1 names in \`to\``);

        // ---- PROBE 1. A FOREIGN `to`. Refused 476, and NOBODY is paid. --------
        //
        // Sent through refuseOp because this is an ADMIN op and admin ops THROW
        // rather than refund (R8-12's conversion was for paths a stranger's wallet
        // can reach), so the attachment is kept on the refusal and that is not a
        // finding — see refuseOp's own note. What is asserted is the exit code and
        // that no money moved.
        const qWrong = qid();
        const wrongTx = await refuseOp(W1, withdrawFeesBody(amount, DECOY.address, qWrong),
                                       RegV4Op.withdrawFees, qWrong,
                                       `R162-1 WithdrawFees ${ton(amount)} naming ${DECOY.label} ` +
                                       `in \`to\` — must be REFUSED`);
        reportAdminRefusal('R162-1', R162_IDS[0][1], wrongTx,
            ERR_WRONG_FEE_DESTINATION, 'ERR_WRONG_FEE_DESTINATION',
            `\`assert(msg.to == cfgW.feeDestination) throw ERR_WRONG_FEE_DESTINATION\` (:4419).\n` +
            `The message named ${eq(DECOY.address)} while feeDestination() is\n` +
            `${eq(FEEDEST.address)}.\n` +
            `An exit 0 HERE IS R16-2 RE-OPENED: it means \`to\` is being decoded and discarded\n` +
            `again, the withdrawal went to feeDestination anyway, and the ONE op that moves\n` +
            `money accepts a destination argument it does not honour. Note the failure is\n` +
            `silent by construction — the money still arrives somewhere the admin controls —\n` +
            `which is why it survived to R17 and why it is pinned here rather than trusted.`);
        const wrongToDecoy = sumTo(wrongTx, DECOY.address);
        const wrongToDest = sumTo(wrongTx, FEEDEST.address);
        assert('R162-2', R162_IDS[1][1],
            wrongToDecoy === 0n && wrongToDest === 0n &&
            (wrongTx.found ? wrongTx.out.every(o => o.value === 0n) : true),
            `the refused withdrawal emitted ${wrongToDecoy} nanoton to the named address and\n` +
            `${wrongToDest} to feeDestination, across ${wrongTx.out.length} message(s).\n` +
            `${describe(wrongTx)}\n` +
            `476 is thrown BEFORE the freeBalance read and before the payout is built (:4419\n` +
            `sits above :4429), so a throw reverts the compute phase and there is nothing to\n` +
            `emit. Money at EITHER address here means the refusal happened after the send.`);

        // ---- PROBE 2. The MATCHING `to`. Accepted, and feeDestination is paid. -
        //
        // The positive control for probe 1, and the reason 476 is a cross-check
        // rather than a wall: the operator who types the destination they mean is
        // unaffected. This is the call every runbook makes.
        const qRight = qid();
        const wtx = await adminOp(withdrawFeesBody(amount, FEEDEST.address, qRight),
                                  RegV4Op.withdrawFees, qRight,
                                  `ACC-3 WithdrawFees ${ton(amount)} naming feeDestination ` +
                                  `${FEEDEST.label} in \`to\``);
        console.log(`       ${describe(wtx)}`);
        const toDest = sumTo(wtx, FEEDEST.address);
        const toDecoy = sumTo(wtx, DECOY.address);
        // Mode is IGNORE_ERRORS only (:4435) — NOT pay-fees-separately — so the
        // forward fee comes out of the amount. That is deliberate: it is the
        // admin's own cost, which is also why feeDestination has no basechain
        // restriction where a partner does.
        const slack = FEES.ok ? FEES.bcLump * 3n : toNano('0.005');
        assert('ACC-3', ACC_IDS[2][1],
            wtx.found && wtx.exit === 0 && toDest > 0n && amount - toDest <= slack &&
            toDecoy === 0n,
            `the registrar emitted ${toDest} nanoton to feeDestination and ${toDecoy} to the\n` +
            `decoy on a ${amount} withdrawal (exit ${wtx.exit}).\n` +
            `WithdrawFees sends with IGNORE_ERRORS only, so the forward fee is deducted from\n` +
            `the amount — a shortfall of up to ${slack} nanoton is that fee, and it is the\n` +
            `admin's own cost by design.\n` +
            `A 476 HERE would mean R17-37's equality is comparing something other than the two\n` +
            `addresses printed above — the same \`to\` this message carried and the same value\n` +
            `feeDestination() returns — which would make the op unusable, not merely strict.`);
        const decoyAfter = await settledBalance(DECOY.address);
        assert('R162-3',
            'the decoy named in the refused `to` never received anything, across BOTH probes',
            abs(decoyAfter - decoyBefore) <= recipientNoise(),
            `the decoy moved ${decoyAfter - decoyBefore} nanoton ` +
            `(${decoyBefore} -> ${decoyAfter}).\n` +
            `That wallet sent nothing during this section, so the only legitimate movement is\n` +
            `its storage rent — tolerance ${recipientNoiseWhy()}. This is the BALANCE-side\n` +
            `statement of R162-1/R162-2, and it holds even when transaction reads are\n` +
            `unavailable, which is why it is asserted separately from the out-message sums.`);
        const destAfter = await settledBalance(FEEDEST.address);
        assert('ACC-4', ACC_IDS[3][1],
            destAfter - destBefore > 0n &&
            abs((destAfter - destBefore) - toDest) <= recipientNoise(),
            `the destination moved ${destAfter - destBefore} nanoton (${destBefore} -> ` +
            `${destAfter}); the registrar emitted ${toDest}.\n` +
            `Tolerance ${recipientNoiseWhy()}. Only ONE of the two withdrawals above may land\n` +
            `here: probe 1 was refused, so a movement of ~2x${amount} means 476 did not fire.`);

        // ACC-5/6 — past the reserve.
        {
            const freeNow = await readFreeBalance();
            const over = (freeNow ?? 0n) + toNano('1');
            const q2 = qid();
            const tx2 = await refuseOp(W1, withdrawFeesBody(over, FEEDEST.address, q2),
                                       RegV4Op.withdrawFees, q2,
                                       `ACC-5 WithdrawFees ${ton(over)} — past freeBalance()`);
            reportAdminRefusal('ACC-5', 'a withdrawal above freeBalance()', tx2,
                ERR_WITHDRAW_EXCEEDS_FREE, 'ERR_WITHDRAW_EXCEEDS_FREE',
                `\`assert((msg.amount as int) <= freeBal) throw ERR_WITHDRAW_EXCEEDS_FREE\`\n` +
                `(:4430). freeBalance() read ${freeNow} and the probe asked for ${over}. This is\n` +
                `F-5 / V7-1 / R13-3 / R14B1-14 in one line: bidder escrow, the resolver fan-out,\n` +
                `the per-lot outbid float and the per-name rent floor are all money the contract\n` +
                `already owes, and the getter and the handler must agree on the figure to the\n` +
                `nanoton.`);
            assert('ACC-6', ACC_IDS[5][1],
                tx2.found ? tx2.out.every(o => o.value === 0n) : true,
                `the refused withdrawal emitted ${tx2.out.length} message(s).\n${describe(tx2)}`);
        }
    }
}

}   // end runSuite

// ==================================================================== RUN
let RUN_ERR: any = null;
try {
    await runSuite();
} catch (e: any) {
    RUN_ERR = e;
    console.log('');
    if (e instanceof Bail) {
        console.log(`  ✗ the suite stopped: ${e.message}`);
    } else {
        console.log(`  ✗ the suite threw: ${e?.stack ?? e?.message ?? e}`);
    }
    console.log('  Restoring the deployment\'s global config anyway — that is the whole point');
    console.log('  of doing it in a finally.');
}
try {
    await restoreGlobals();
} catch (e: any) {
    console.log(`\n  ✗ THE RESTORE ITSELF FAILED — ${e?.message ?? e}`);
    console.log('  Put it back by hand from the admin wallet:');
    for (const l of manualRepairLines()) console.log(`      ${l}`);
    say('REST-0', 'the restore ran to completion', 'FAIL', String(e?.message ?? e));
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

if (!TX_READS) {
    console.log('');
    console.log('  ⚠ TRANSACTION READS WERE UNAVAILABLE ON THIS ENDPOINT.');
    console.log(`    ${TX_READS_NOTE || 'getTransactions did not return parseable transactions.'}`);
    console.log('    That is the load-bearing measurement in this suite: the EMITTED message');
    console.log('    value is the only way to tell a short payout from the recipient\'s own gas.');
    console.log('    Everything that wanted one fell back to balances and said so on its line.');
    console.log('    ton-http-api serves the transaction BOC on /getTransactions; a proxy that');
    console.log('    strips the "data" field is the usual cause.');
}

console.log('');
console.log('  GLOBAL STATE');
if (!MUTATED) {
    console.log('    nothing global was written.');
} else if (RESTORE_DONE && !NO_RESTORE) {
    console.log('    ✓ partner shares, referralBps, the KOL override and feeDestination were');
    console.log('      SNAPSHOTTED before the first write and RESTORED after the last — see');
    console.log('      REST-1..5. A partner or a referral rate left behind would silently skew');
    console.log('      every later run of r16-renewal-checks.ts and r16-auction-checks.ts.');
} else {
    console.log('    ⚠ THE DEPLOYMENT WAS LEFT MUTATED. Repair from the admin wallet:');
    for (const l of manualRepairLines()) console.log(`        ${l}`);
}

console.log('');
// R25: this footer used to list R16-2 as an OPEN finding this suite REPRODUCED.
// R17-37 closed it and the three rows were INVERTED rather than deleted, so what
// the footer names now is a fix PINNED here.
console.log('  PRIOR FINDINGS PINNED CLOSED HERE (a PASS means the FIX holds):');
console.log('    R16-2/informational  WithdrawFees used to decode `to` off the wire and DISCARD');
console.log('                         it, while the wrapper published withdrawFeesBody(amount,');
console.log('                         to). CLOSED by R17-37 (:4419): a `to` that disagrees with');
console.log('                         feeDestination is 476 and pays nobody — see R162-1..3,');
console.log('                         with ACC-3 as the positive control.');
console.log('  MEASURED, NOT ASSUMED:');
console.log('    a self-referral and a masterchain referrer are IGNORED, not refused — the');
console.log('    sale succeeds and simply pays no cut (SELF-*, MCR-*).');
console.log('    SetPartner(bps=0) on a NON-member refuses ERR_TOO_MANY_PARTNERS when the map');
console.log('    is full, because both asserts precede the delete branch (CAP-8).');

if (failed.length || RUN_ERR) {
    if (failed.length) {
        console.log(`\n  ✗ ${failed.length} check(s) FAILED:`);
        for (const f of failed) console.log(`      ${f.id}  ${f.label}`);
    }
    if (RUN_ERR) console.log(`\n  ✗ the suite did not run to the end.`);
    console.log('');
    process.exit(1);
}
console.log('\n  ✓ every check passed.\n');
