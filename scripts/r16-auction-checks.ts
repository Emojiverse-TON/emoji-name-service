/**
 * r16-auction-checks.ts — THE SINGLES AUCTION, MEASURED ON A REAL NODE.
 *
 *   phase 1   MNEMONIC="…24 words…" npx tsx scripts/r16-auction-checks.ts
 *   phase 2   MNEMONIC="…24 words…" npx tsx scripts/r16-auction-checks.ts --settle
 *
 * Runs against a REAL MyLocalTon node, not @ton/sandbox. Everything here is
 * asynchronous: every read is polled, never taken immediately after a send, and
 * every wallet's seqno is polled on the wallet that actually sent.
 *
 * ============================================================================
 * WHY THERE ARE TWO PHASES
 * ============================================================================
 *
 * The auction module has a hard floor written into the contract:
 *
 *     AUCTION_MIN_DURATION = 21600   (6 hours)      emoji_registrar_v4.tolk:113
 *     BID_EXTENSION        =  3600   (1 hour)                              :112
 *     SettleAuction refunds ERR_AUCTION_LIVE while nowTime < auc.endsAt    :3486
 *
 * and F-4 means the clock does not even START until the first bid (:3457). A
 * sandbox advances `bc.now` and settles in the same test; MyLocalTon has no
 * clock control at all, so a settlement cannot be reached inside one run.
 *
 * So the suite is split at exactly that seam:
 *
 *   PHASE 1 (default)   Everything provable with no time travel — every guard,
 *                       every refusal code, the whole bid ladder, the escrow
 *                       accounting and the R24-6b workchain guard. Runs in
 *                       minutes. Ends by listing three lots, bidding on each,
 *                       and writing r16-auction-state.json.
 *
 *   PHASE 2 (--settle)  Resumes against those lots once their windows have
 *                       elapsed. Run it 6+ hours later. It reads each lot's
 *                       `endsAt` OFF THE CHAIN (auctionOf) and refuses politely,
 *                       with the remaining seconds, if it is too early.
 *
 * ============================================================================
 * THE CHECKS
 * ============================================================================
 * PHASE 1
 *   SA-*    StartAuction guards: non-admin, both duration bounds, start bid
 *           floor, an already-registered name, a name that already has a lot,
 *           and SA-7, R25-7's funding assert (R16-7, CLOSED — see below).
 *   CA-*    CancelAuction: a non-admin INSIDE the 30-day reclaim window refunded
 *           483 with the lot intact (R24-6/R24-6b), a BID lot refused (the F-1b /
 *           V7-16 invariant that a bid is never stranded), an unbid lot removed
 *           by the admin unconditionally.
 *   SL-*    SettleAuction before the window elapsed, and on a lot that does not
 *           exist — both must REFUND, not throw (R8-12 / R10-1).
 *   BID-*   The full ladder: below the start bid, exactly the start bid, a
 *           repeat, minNextBid()-1, minNextBid(), and a self-outbid — with
 *           totalEscrowedBids() pinned to the high bid after every step and the
 *           outbid leader's refund measured to the nanoton (F-3).
 *   ESC-*   WithdrawFees cannot touch bidder escrow (449), and freeBalance()
 *           does not move when escrow does.
 *   V1-*    R24-6b's basechain bid guard: a MASTERCHAIN bid is refused 461,
 *           refunded whole, and never becomes highBidder (R16V-1, CLOSED).
 *   LOT-*   Three lots left live and bid on, and the state file written.
 *
 * PHASE 2 (--settle)
 *   P2-*    Settlement at the documented 0.05 GRAM floor, the winner's name and
 *           NFT, a second settle refunding 429, and the R16-1 clamp: move the
 *           normalization policy under a bid lot and prove the winner is
 *           refunded IN FULL with skippedActions == 0.
 *
 * Exit code is non-zero if any check FAILs. A WARN never fails the run.
 *
 * ============================================================================
 * THREE ROWS WERE INVERTED IN R25 — THEY PIN FIXES, THEY DO NOT DEMONSTRATE BUGS
 * ============================================================================
 * This suite used to carry two OPEN findings and one admin-key expectation, and
 * said so in its own output rather than dressing any of them up as a pass. All
 * three are closed against the shipping contract, so all three now assert the
 * CURRENT behaviour. A PASS on any of them means the fix HOLDS; a FAIL means the
 * finding is back.
 *
 *   SA-7 · R16-7 CLOSED BY R25-7. "StartAuction is the only attestation path
 *           with no funding assert" was true: AdminMint (:5961) and AdminImport
 *           check `in.valueCoins >= ops + ADMIN_COMPUTE_BUDGET` before the
 *           per-byte name walk (R10-2) and StartAuction checked nothing, so an
 *           under-funded call exhausted gas inside `assertCanonicalName` and
 *           aborted at exit -14 — a phase failure with no error code, nothing to
 *           bounce, and the value burned. R25-7 added
 *           `assert(in.valueCoins >= ADMIN_COMPUTE_BUDGET)` at :5404, ahead of
 *           the walk. SA-7 now asserts the legible 406 WITH the value returned,
 *           and treats an exit -14 as the FAIL.
 *
 *   V1-1 · R16V-1 CLOSED BY R24-6b. "PlaceBid's outbid refund and
 *           SettleAuction's abort refund both send with PAY_FEES_SEPARATELY to
 *           `auc.highBidder`, which is whoever bid, with NO basechain guard" was
 *           true. The fix is stricter than the one that finding proposed for the
 *           two sends: `:5520` guards the BID, as the FIRST thing PlaceBid does,
 *           so a non-basechain bidder is refunded ERR_BAD_PARTNER_WC 461 and
 *           never becomes `highBidder` at all — which keeps F-3 (being outbid
 *           costs the bidder nothing) intact. V1-1/V1-2 now assert the refusal
 *           and the whole refund. The masterchain-premium MEASUREMENT that used
 *           to live here is no longer reachable, by construction.
 *
 *   CA-1 · ADMIN-ONLY CANCEL RETIRED BY R24-6. This asserted 401 ERR_NOT_ADMIN
 *           from a non-admin. `CancelAuction` is permissionless after
 *           `UNBID_RECLAIM_WINDOW` (30 days, :246/:5926) because an unbid lot
 *           otherwise blocked its name against every issuance path with an
 *           admin key as the only exit. CA-1 now asserts the NEAR side of that
 *           window — a non-admin cancel seconds after listing is refunded 483
 *           ERR_AUCTION_NOT_STALE and the lot survives — and CA-3 still proves
 *           the admin door is unconditional.
 *
 * ============================================================================
 * ENV
 * ============================================================================
 *   MNEMONIC        24 words. REQUIRED. Wallet 1 = admin = the deployer.
 *   TON_ENDPOINT    default: the endpoint recorded in deploy-localnet.json
 *   TON_API_KEY     optional
 *   OUT             deploy summary to read. Default deploy-localnet.json
 *   STATE           phase-1 -> phase-2 handoff file. Default r16-auction-state.json
 *   WALLET_VERSION  v4 (default) or v5 — the ADMIN wallet only. The four bidder
 *                   wallets are always V4 with distinct walletIds, derived from
 *                   the SAME mnemonic, so they need no new secret.
 *   SIGNER_SEED     hex seed of the attestation signer. Default: the one
 *                   recorded in deploy-localnet.json.
 *   REG_NAME        an ALREADY-REGISTERED name, for SA-5. Default 🚀🌙.
 *                   Register it with scripts/localnet-name.ts first.
 *   DURATION        lot length in seconds. Default 21600 (AUCTION_MIN_DURATION),
 *                   which is also the earliest phase 2 can run.
 *   B1..B3_WALLET_ID / BM_WALLET_ID   subwallet ids. Defaults 698983201..204.
 *   R167_VALUE      the under-funded StartAuction probe value. Default 0.01.
 *
 * Positional args (optional) name the five single-emoji lots, in this order:
 *   <guards> <cancel> <ladder> <settleLot> <clampLot>
 * Default: 🦄 🐉 🦖 🐙 🦞
 *
 * TWO OF THESE MUST NEVER RUN AT ONCE against one mnemonic — every wallet is
 * derived from it and a concurrent run collides on seqno.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import {
    Address, Cell, beginCell, internal, toNano, fromNano, SendMode,
    type MessageRelaxed, type TupleItem, type TupleReader, type Transaction,
} from '@ton/core';
import { TonClient, WalletContractV3R2, WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed } from '@ton/crypto';
import {
    regNameHash, uriSuffixCell, startAuctionBody, placeBidBody, settleAuctionBody,
    cancelAuctionBody, withdrawFeesBody, setNormalizationPolicyBody,
    signAttestationV2, ATT_PURPOSE, MIN_AUCTION_START_BID, RegV4Op, TIER_NAMES,
} from '../wrappers/EmojiRegistrarV4';
import { itemAddress } from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';

// ============================================================ plumbing
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const uq = (a: Address) => a.toString({ bounceable: false, urlSafe: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const die = (m: string): never => { console.error('\n  ✗ ' + m + '\n'); process.exit(1); };
const short = (a: Address | null) => (a ? eq(a).slice(0, 10) + '…' : '(none)');
/** Every money figure is printed BOTH ways. The nanoton column is the evidence. */
const gram = (n: bigint) => `${fromNano(n)} GRAM  (${n.toString()} nanoton)`;
const ts = (t: number) => `${t}  ${new Date(t * 1000).toISOString()}`;
const hex = (n: bigint) => '0x' + n.toString(16).padStart(64, '0');
const abs = (n: bigint) => (n < 0n ? -n : n);
function hms(sec: number): string {
    if (sec <= 0) return '0s';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return `${h ? h + 'h ' : ''}${m || h ? m + 'm ' : ''}${s}s`;
}

/** Pull a TVM exit code out of whatever the HTTP client wrapped it in. */
function exitOf(e: any): number | null {
    const m = /exit_code[":\s]*(-?\d+)/.exec(e?.message ?? String(e));
    return m ? Number(m[1]) : null;
}
function why(e: any): string {
    const c = exitOf(e);
    return c === null ? (e?.message ?? String(e)) : `exit ${c}`;
}

// ============================================================ the ledger
type Status = 'PASS' | 'FAIL' | 'WARN' | 'SKIP';
interface Result { id: string; label: string; status: Status; detail: string }
const RESULTS: Result[] = [];

function say(id: string, label: string, status: Status, detail = '') {
    RESULTS.push({ id, label, status, detail });
    const mark = status === 'PASS' ? '✓' : status === 'FAIL' ? '✗' : status === 'WARN' ? '⚠' : '·';
    console.log(`  ${mark} ${status.padEnd(4)} ${id.padEnd(8)} ${label}`);
    if (detail) for (const line of detail.split('\n')) console.log(`         ${line}`);
}
const assert = (id: string, label: string, ok: boolean, detail = '') =>
    say(id, label, ok ? 'PASS' : 'FAIL', ok ? '' : detail);

// ================================ constants MIRRORED from the contract
// Every one of these is read back out of contracts/emoji_registrar_v4.tolk at the
// line noted. Nothing below is guessed; if a constant moves, this block is the
// single place the suite goes stale, and the getters cross-check most of it.
const AUCTION_MIN_DURATION = 21600;              // :113   6 hours
const AUCTION_MAX_DURATION = 2592000;            // :114   30 days
const AUCTION_SETTLE_VALUE = 50000000n;          // :115   0.05 GRAM, the published floor
const MIN_RAISE_BPS = 500n;                      // :106   +5% per bid
const BPS_DENOM = 10000n;                        // :208
const BID_EXTENSION = 3600;                      // :112   1h soft close
const MIN_STORAGE = 50000000n;                   // :211   0.05 GRAM rent buffer
const AUCTION_OPS_RESERVE = 500000000n;          // :1540  0.5 GRAM per LIVE lot
const RENT_RESERVE_PER_NAME = 1600000n;          // :1598  0.0016 GRAM per name
const SYNC_VALUE = 12000000n;                    // :330
const SYNC_RESERVE_TRANSFERS = 16n;              // :220
const MAX_SIG_WINDOW = 3600;                     // :706
const YEAR = 31536000;                           // :67
// R25-7 put this on StartAuction (:5404) — the funding floor SA-7 exercises. It
// is the same constant AdminMint (:5961) and AdminImport already added `ops` to.
const ADMIN_COMPUTE_BUDGET = 300000000n;         // :144   0.3 GRAM
// R24-6: how long an unbid lot is the admin's alone before CancelAuction becomes
// permissionless. CA-1 measures the NEAR side of this window; the far side needs
// clock control this node does not have.
const UNBID_RECLAIM_WINDOW = 2592000;            // :246   30 days
// MIN_AUCTION_START_BID (:146, 150 GRAM) is imported from the wrapper so the two
// can never drift silently.

/** Error codes, contracts/emoji_registrar_v4.tolk :363-426. */
const ERR = {
    NOT_ADMIN: 401,               // :364
    BAD_SIGNATURE: 402,           // :365
    BAD_YEARS: 404,               // :366
    INSUFFICIENT_PAYMENT: 406,    // :368
    NAME_NOT_FOUND: 407,          // :369
    BAD_EMOJI_COUNT: 412,         // :373
    AUCTION_EXISTS: 428,          // :397
    NO_AUCTION: 429,              // :398
    AUCTION_ENDED: 430,           // :399
    AUCTION_LIVE: 431,            // :400
    BID_TOO_LOW: 432,             // :401
    BAD_AUCTION_DURATION: 433,    // :402
    NAME_UNAVAILABLE: 434,        // :403
    POLICY_LOCKED: 438,           // :405
    WITHDRAW_EXCEEDS_FREE: 449,   // :409
    // R24-6b: PlaceBid's FIRST guard refuses a non-basechain bidder and refunds.
    // Same code the partner/referrer payout guards use (F-11 / R7-17) because it
    // is the same rule: no payout this contract covers the forward fee for may
    // leave basechain. emoji_registrar_v4.tolk:922, guard at :5520.
    BAD_PARTNER_WC: 461,          // :922
    // R24-6: a non-admin CancelAuction inside UNBID_RECLAIM_WINDOW.
    // emoji_registrar_v4.tolk:913, guard at :5926.
    AUCTION_NOT_STALE: 483,       // :913
} as const;
/** Opcodes on messages the registrar SENDS. :1952 / :1982. */
const OP_OUTBID = 0x557cea20;
const OP_REJECTED_REFUND = 0x7e3a11c5;

// ============================================================ inputs
const SETTLE_MODE = process.argv.includes('--settle');
const POSITIONAL = process.argv.slice(2).filter(a => !a.startsWith('--'));

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) die(`${DEP} not found — run scripts/deploy-localnet.ts first`);
let D: any;
try { D = JSON.parse(readFileSync(DEP, 'utf8')); }
catch (e: any) { die(`${DEP} is not valid JSON — ${e?.message ?? e}`); }
if (!D.registrar) die(`${DEP} has no registrar — re-run scripts/deploy-localnet.ts`);

const STATE_FILE = process.env.STATE ?? 'r16-auction-state.json';
// Checked here as well as in phase2(), so `--settle` without a handoff file fails
// in a second rather than after the whole preflight.
if (SETTLE_MODE && !existsSync(STATE_FILE))
    die(`${STATE_FILE} not found, and --settle only resumes lots that phase 1 created.\n` +
        `    Run phase 1 first (it takes minutes), then come back 6+ hours later:\n\n` +
        `        MNEMONIC="…" npx tsx scripts/r16-auction-checks.ts\n\n` +
        `    Or point STATE at the file a previous phase 1 wrote.`);
const RAW = process.env.TON_ENDPOINT ?? D.endpoint ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');

const DURATION = Number(process.env.DURATION ?? AUCTION_MIN_DURATION);
if (!Number.isInteger(DURATION) || DURATION < AUCTION_MIN_DURATION || DURATION > AUCTION_MAX_DURATION)
    die(`DURATION must be a whole number in [${AUCTION_MIN_DURATION}, ${AUCTION_MAX_DURATION}] ` +
        `(the contract's AUCTION_MIN/MAX_DURATION); got "${process.env.DURATION}"`);

const R167_VALUE = process.env.R167_VALUE ?? '0.01';
try { toNano(R167_VALUE); } catch { die(`R167_VALUE is not a TON amount: "${R167_VALUE}"`); }

function walletIdEnv(name: string, dflt: number): number {
    const v = Number(process.env[name] ?? dflt);
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff)
        die(`${name} must be a uint32; got "${process.env[name]}"`);
    return v;
}
const WID = {
    b1: walletIdEnv('B1_WALLET_ID', 698983201),
    b2: walletIdEnv('B2_WALLET_ID', 698983202),
    b3: walletIdEnv('B3_WALLET_ID', 698983203),
    bm: walletIdEnv('BM_WALLET_ID', 698983204),
};

const words = (process.env.MNEMONIC ?? '').trim().split(/\s+/).filter(Boolean);
if (words.length !== 24) die(`MNEMONIC (24 words) is required; got ${words.length}`);

// ---- the five single-emoji lots -------------------------------------------
const DEFAULT_NAMES = ['🦄', '🐉', '🦖', '🐙', '🦞'];
const ROLE = ['guards', 'cancel', 'ladder', 'settle', 'clamp'] as const;
type Role = typeof ROLE[number];
const rawNames = POSITIONAL.length ? POSITIONAL : DEFAULT_NAMES;
if (!SETTLE_MODE && rawNames.length !== 5)
    die(`expected 5 single-emoji names (${ROLE.join(', ')}), got ${rawNames.length}.\n` +
        `    usage: MNEMONIC="…" npx tsx scripts/r16-auction-checks.ts [${DEFAULT_NAMES.join(' ')}]`);

const NAMES: Record<Role, string> = {} as any;
if (!SETTLE_MODE) {
    const seen = new Set<string>();
    rawNames.forEach((input, i) => {
        const n = normalizeEmojiName(input);
        if (!n.ok)
            die(`"${input}" (the ${ROLE[i]} lot) is not a registrable name — reason: ${n.reason}` +
                (n.suggestion ? `\n    try instead: ${n.suggestion}` : ''));
        if (n.emojiCount !== 1)
            die(`"${input}" segments to ${n.emojiCount} emoji. Every lot here must be a SINGLE:\n` +
                `    singles are the only names the auction exists for (they are unregistrable\n` +
                `    by the public — ERR_SINGLE_LOCKED 427 — so a lot is their only public door).`);
        if (seen.has(n.canonical))
            die(`"${n.canonical}" is used twice. The five lots must be DISTINCT names or they\n` +
                `    collide in the auctions map and the checks measure each other.`);
        seen.add(n.canonical);
        NAMES[ROLE[i]] = n.canonical;
    });
}

const REG_INPUT = process.env.REG_NAME ?? '🚀🌙';
const regNorm = normalizeEmojiName(REG_INPUT);
if (!SETTLE_MODE && !regNorm.ok)
    die(`REG_NAME "${REG_INPUT}" does not normalise — reason: ${regNorm.reason}`);
const REG_NAME = regNorm.ok ? regNorm.canonical : REG_INPUT;
const REG_UNITS = regNorm.ok ? regNorm.emojiCount : 0;

// ============================================================ connect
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
const adminContract = (process.env.WALLET_VERSION ?? 'v4') === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });

function bidder(label: string, walletId: number, workchain: 0 | -1): Actor {
    const c = WalletContractV4.create({ workchain, publicKey: kp.publicKey, walletId });
    return {
        label, address: c.address, secretKey: kp.secretKey, walletId, workchain,
        opened: client.open(c) as unknown as WalletLike,
    };
}
const ADMIN: Actor = {
    label: 'admin', address: adminContract.address, secretKey: kp.secretKey,
    walletId: null, workchain: 0,
    opened: client.open(adminContract) as unknown as WalletLike,
};
const B1 = bidder('bidder 1', WID.b1, 0);
const B2 = bidder('bidder 2', WID.b2, 0);
const B3 = bidder('bidder 3', WID.b3, 0);
const BM = bidder('bidder M', WID.bm, -1);   // MASTERCHAIN — the R24-6b guard's probe
const ALL_BIDDERS = [B1, B2, B3, BM];
const BY_WALLET_ID = new Map<number, Actor>(ALL_BIDDERS.map(a => [a.walletId!, a]));

{
    const seen = new Map<string, string>([[eq(ADMIN.address), ADMIN.label]]);
    for (const a of ALL_BIDDERS) {
        const k = eq(a.address);
        if (seen.has(k))
            die(`${a.label} derived to the SAME address as ${seen.get(k)} (${k}).\n` +
                `    Its walletId ${a.walletId} collides. Pick another with ` +
                `${a.label.replace(/\D/g, '') ? 'B' + a.label.slice(-1).toUpperCase() : 'BM'}_WALLET_ID.`);
        seen.set(k, a.label);
    }
}

let REGISTRAR: Address, COLLECTION: Address | null = null;
try { REGISTRAR = Address.parse(D.registrar); }
catch (e: any) { die(`${DEP} holds an unparseable registrar address — ${e?.message ?? e}`); }
try { if (D.collection) COLLECTION = Address.parse(D.collection); }
catch { COLLECTION = null; }

const signerSeedHex = process.env.SIGNER_SEED ?? D.signerSeed;
if (!signerSeedHex)
    die(`no SIGNER_SEED, and ${DEP} records none. Every StartAuction here carries an\n` +
        `    attestation (ATT_PURPOSE.startAuction = 2), so the suite cannot list a lot\n` +
        `    without the key the registrar's signerKey() names.`);
let SIGNER: { publicKey: Buffer; secretKey: Buffer };
try { SIGNER = keyPairFromSeed(Buffer.from(signerSeedHex, 'hex')); }
catch (e: any) { die(`SIGNER_SEED is not a 32-byte hex seed — ${e?.message ?? e}`); }

console.log(`\n  ══ R16 AUCTION CHECKS ${SETTLE_MODE ? '— PHASE 2 (--settle)' : '— PHASE 1'} ══`);
console.log(`  endpoint    ${BASE}`);
console.log(`  registrar   ${eq(REGISTRAR)}`);
console.log(`  collection  ${COLLECTION ? eq(COLLECTION) : '(none in ' + DEP + ')'}`);
console.log(`  admin       ${eq(ADMIN.address)}   (${process.env.WALLET_VERSION ?? 'v4'})`);
for (const a of ALL_BIDDERS)
    console.log(`  ${a.label.padEnd(11)} ${eq(a.address)}   (v4, walletId ${a.walletId}, ` +
                `workchain ${a.workchain}${a.workchain === -1 ? ' — MASTERCHAIN' : ''})`);

// ============================================================ sending
let QID = BigInt(Date.now()) & 0xffffffffffffn;
/** A fresh queryId per message. It is how every send below finds its own tx. */
const nextQid = () => (QID = (QID + 1n) & 0xffffffffffffn);

async function send(actor: Actor, to: Address, value: bigint, body: Cell, note: string,
                    bounce = true): Promise<boolean> {
    let seqno: number;
    try { seqno = await actor.opened.getSeqno(); }
    catch (e: any) {
        console.log(`     ⚠ cannot read ${actor.label}'s seqno — ${e?.message ?? e}`);
        console.log(`       Is ${BASE} reachable?  curl ${BASE}/getMasterchainInfo`);
        return false;
    }
    console.log(`     -> ${actor.label} seqno ${seqno}: ${note} (${fromNano(value)} TON)`);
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
            console.log(`       A 'not enough balance' here means the wallet is short.`);
            return false;
        }
        // Real node: the seqno bump only proves the EXTERNAL landed. The internal
        // message it carried is still in flight, so callers must poll afterwards.
        for (let i = 0; i < 40; i++) {
            await sleep(1500);
            let now: number;
            try { now = await actor.opened.getSeqno(); } catch { continue; }
            if (now > seqno) { await sleep(2500); return true; }
        }
        if (attempt < SEND_ATTEMPTS)
            console.log(`     ⚠ ${actor.label}'s seqno did not move in 60s — the external most likely ` +
                        `expired (validUntil is 60s). Resending at the SAME seqno ${seqno} ` +
                        `(attempt ${attempt + 1}/${SEND_ATTEMPTS}).`);
    }
    console.log(`     ⚠ ${actor.label}'s seqno never advanced after "${note}" — ${SEND_ATTEMPTS} attempt(s).`);
    console.log(`       Either the node stopped producing blocks, the wallet is unfunded, or`);
    console.log(`       a second copy of this script is racing the same mnemonic:`);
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

// ============================================================ reading state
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

async function getInt(method: string, args: TupleItem[] = []): Promise<bigint | null> {
    const r = await gm(REGISTRAR, method, args);
    if (!r.ok) return null;
    try { return r.stack!.readBigNumber(); } catch { return null; }
}
async function getBool(method: string, args: TupleItem[] = []): Promise<boolean | null> {
    const r = await gm(REGISTRAR, method, args);
    if (!r.ok) return null;
    try { return r.stack!.readBoolean(); } catch { return null; }
}
async function balanceOf(a: Address): Promise<bigint> {
    try { return await client.getBalance(a); } catch { return -1n; }
}

/** auctionOf(): (highBidder, highBid, startBid, endsAt, numYears) — :4388 */
interface LotView {
    ok: boolean; exists: boolean; highBidder: Address | null;
    highBid: bigint; startBid: bigint; endsAt: number; numYears: number; err: string;
}
async function readLot(nameHash: bigint): Promise<LotView> {
    const out: LotView = {
        ok: false, exists: false, highBidder: null, highBid: 0n, startBid: 0n,
        endsAt: 0, numYears: 0, err: '',
    };
    const r = await gm(REGISTRAR, 'auctionOf', [intArg(nameHash)]);
    if (!r.ok) { out.err = `auctionOf: ${r.err}`; return out; }
    try {
        out.highBidder = r.stack!.readAddressOpt();
        out.highBid = r.stack!.readBigNumber();
        out.startBid = r.stack!.readBigNumber();
        out.endsAt = r.stack!.readNumber();
        out.numYears = r.stack!.readNumber();
    } catch (e: any) {
        out.err = `auctionOf stack shape changed — ${e?.message ?? e}`;
        return out;
    }
    const h = await getBool('hasAuction', [intArg(nameHash)]);
    if (h === null) { out.err = 'hasAuction unreadable'; return out; }
    out.exists = h;
    out.ok = true;
    return out;
}
const escrow = async () => (await getInt('totalEscrowedBids')) ?? -1n;
const freeBalance = async () => await getInt('freeBalance');
const minNextBid = async (h: bigint) => await getInt('minNextBid', [intArg(h)]);
const isRegistered = async (h: bigint) => await getBool('isRegistered', [intArg(h)]);
async function ownerOf(h: bigint): Promise<Address | null> {
    const r = await gm(REGISTRAR, 'ownerOf', [intArg(h)]);
    if (!r.ok) return null;
    try { return r.stack!.readAddress(); } catch { return null; }
}

// ============================================================ reading transactions
// The HTTP API hands back the transaction BOC and @ton/ton parses it, so the
// compute and ACTION phases are readable over plain jsonRPC — which is what R16-1
// needs (skippedActions) and what every exit-code assertion below rests on. If
// this ever stops working the suite degrades to state/balance assertions rather
// than silently passing: TX_READS goes false and every affected check says so.
let TX_READS = true;
let TX_READS_NOTE = '';

interface OutMsg { dest: Address | null; value: bigint; op: number | null; reason: number | null }
interface TxView {
    found: boolean; err: string;
    lt: bigint; now: number; inValue: bigint;
    exit: number | null; skipReason: string | null; aborted: boolean | null;
    actionSuccess: boolean | null; actionCode: number | null;
    totalActions: number | null; skippedActions: number | null;
    gasUsed: bigint | null; gasFees: bigint | null;
    totalFwdFees: bigint | null; totalActionFees: bigint | null;
    totalFees: bigint; out: OutMsg[];
}
const NO_TX = (err: string): TxView => ({
    found: false, err, lt: 0n, now: 0, inValue: 0n, exit: null, skipReason: null,
    aborted: null, actionSuccess: null, actionCode: null, totalActions: null,
    skippedActions: null, gasUsed: null, gasFees: null, totalFwdFees: null,
    totalActionFees: null, totalFees: 0n, out: [],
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
    if (cp?.type === 'vm') {
        v.exit = cp.exitCode ?? null;
        v.gasUsed = cp.gasUsed ?? null;
        v.gasFees = cp.gasFees ?? null;
    } else if (cp?.type === 'skipped') {
        v.skipReason = String(cp.reason ?? 'unknown');
    }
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
            v.out.push({
                dest: info.dest ?? null, value: info.value.coins as bigint,
                op: h ? h.op : null, reason,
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
    if (lastErr && TX_READS) {
        TX_READS = false;
        TX_READS_NOTE = lastErr;
    }
    return NO_TX(lastErr || `no tx on ${eq(at)} carried op 0x${op.toString(16)} queryId ${queryId}`);
}

function describe(tx: TxView): string {
    if (!tx.found) return `(no transaction read: ${tx.err})`;
    const bits = [
        `exit ${tx.exit === null ? 'skipped:' + tx.skipReason : tx.exit}`,
        `aborted ${tx.aborted}`,
        `action success=${tx.actionSuccess} code=${tx.actionCode} ` +
        `total=${tx.totalActions} skipped=${tx.skippedActions}`,
        `gasUsed ${tx.gasUsed ?? '?'}`,
        `inValue ${tx.inValue}`,
    ];
    const outs = tx.out.map(o =>
        `        out -> ${o.dest ? eq(o.dest) : '(none)'}  ${o.value} nanoton` +
        (o.op !== null ? `  op 0x${o.op.toString(16)}` : '') +
        (o.reason !== null ? `  reason ${o.reason}` : ''));
    return bits.join('  ') + (outs.length ? '\n' + outs.join('\n') : '\n        (no out messages)');
}

/** The RejectedRefund reason on a refund-and-stop, or null. */
function refusalReason(tx: TxView): number | null {
    for (const o of tx.out) if (o.op === OP_REJECTED_REFUND && o.reason !== null) return o.reason;
    return null;
}
/** The value of the OutbidNotification the registrar sent, and to whom. */
function outbidRefund(tx: TxView): { to: Address | null; value: bigint } {
    for (const o of tx.out) if (o.op === OP_OUTBID) return { to: o.dest, value: o.value };
    return { to: null, value: 0n };
}

// ================================================ the node's own fee schedule
// TWO THINGS HERE DEPEND ON WHAT GAS AND FORWARDING ACTUALLY COST ON *THIS* NODE,
// and hardcoding either produced a false FAIL on the first live run:
//
//   BID-5b  the outbid leader's WALLET balance rises by the refund MINUS that
//           wallet's own recv_internal gas. MyLocalTon charges 1000 nanoton/gas,
//           15x @ton/sandbox's 66.67, so the measured shortfall was 1,000,008
//           nanoton against a hardcoded 1,000,000 tolerance. The registrar had
//           sent the exact amount (BID-5a passed on the message itself); the
//           tolerance was simply calibrated on the wrong schedule.
//   V1-1    the masterchain outbid premium IS a forward-price difference, so the
//           ratio it produces is only interpretable next to the lump prices that
//           produced it.
//
// Both now derive from config params 20/21 (GasLimitsPrices) and 24/25
// (MsgForwardPrices), read off the node over the same HTTP API. @ton/ton has no
// getConfigParam, so this goes straight at ton-http-api's endpoint.
//
// Reference values, for the projection in V1-1 (TON mainnet, published config):
const MAINNET_GAS_PRICE = 400n;         // config 21 gas_price 26214400 / 65536
const MAINNET_BC_LUMP   = 400000n;      // config 25 lump_price  (0.0004 GRAM)
const MAINNET_MC_LUMP   = 10000000n;    // config 24 lump_price  (0.01   GRAM)

interface NodeFees {
    ok: boolean;
    gasPrice: bigint;   // basechain, NANOTON per gas unit (param 21 / 65536)
    bcLump: bigint;     // basechain forward lump price, nanoton (param 25)
    mcLump: bigint;     // masterchain forward lump price, nanoton (param 24)
    err: string;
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
        console.log(`    BID-5b falls back to a fixed ${FALLBACK_NOISE} nanoton tolerance and V1-1`);
        console.log(`    reports the measured ratio only, with no mainnet projection.`);
        return;
    }
    FEES.ok = true; FEES.gasPrice = gas; FEES.bcLump = bc; FEES.mcLump = mc;
    console.log(`  ✓ fee schedule: gas ${gas} nanoton/gas · forward lump ` +
                `basechain ${bc} · masterchain ${mc}`);
    console.log(`    mainnet for comparison: gas ${MAINNET_GAS_PRICE} · lump ` +
                `${MAINNET_BC_LUMP} / ${MAINNET_MC_LUMP}`);
}

/** Fixed fallback: ~2000 gas at 950 nanoton/gas. Only used if the params are unreadable. */
const FALLBACK_NOISE = 2_000_000n;
/**
 * What the RECIPIENT's own wallet spends accepting one payment, plus slack.
 *
 * A refund arrives with PAY_FEES_SEPARATELY, so the payer covers the forwarding —
 * but the receiving wallet still runs its own recv_internal, and THAT gas comes
 * out of the amount credited. A V4's recv_internal for a plain transfer is a few
 * hundred gas; 2000 is a comfortable ceiling, and 100,000 nanoton on top absorbs
 * the wallet's storage rent between the two balance reads.
 */
function recipientNoise(): bigint {
    return FEES.ok ? FEES.gasPrice * 2000n + 100_000n : FALLBACK_NOISE;
}
function recipientNoiseWhy(): string {
    return FEES.ok
        ? `${recipientNoise()} nanoton = gasPrice ${FEES.gasPrice} x 2000 gas + 100000 rent slack`
        : `${FALLBACK_NOISE} nanoton (fixed fallback — the node's gas price was unreadable)`;
}

// ============================================================ the clock
// Every StartAuction attestation is bounded BOTH ways: `nowTime <= sigValidUntil
// <= nowTime + MAX_SIG_WINDOW` (:3376-3379, and MAX_SIG_WINDOW is 3600). So a
// host clock more than an hour off the chain's cannot sign a valid lot at all,
// and phase 2's "is the window over yet" answer has to come from the CHAIN.
let CLOCK_SKEW = 0;          // chainNow - wallNow
let CLOCK_SOURCE = 'wall clock (unverified)';
const wallNow = () => Math.floor(Date.now() / 1000);
const chainNow = () => wallNow() + CLOCK_SKEW;

async function latestTxTime(at: Address): Promise<number> {
    try {
        const txs = await client.getTransactions(at, { limit: 1 });
        return txs.length ? txs[0].now : 0;
    } catch { return 0; }
}

async function probeChainClock(): Promise<void> {
    let best = Math.max(await latestTxTime(REGISTRAR), await latestTxTime(ADMIN.address));
    if (best === 0) {
        console.log('  ⚠ could not read ANY transaction over the HTTP API — falling back to the');
        console.log('    host clock for attestation windows. If StartAuction returns 425');
        console.log('    ERR_SIG_EXPIRED, the node\'s clock differs from this machine\'s.');
        TX_READS = false;
        return;
    }
    if (wallNow() - best > 90) {
        // The newest transaction we can see is STALE, so it is a lower bound on
        // chain time, not a reading of it. Make one cheap transaction and read that.
        console.log(`  · newest visible tx is ${wallNow() - best}s old — probing the chain clock`);
        await ensureFunded(ADMIN, toNano('1'));
        const ok = await send(ADMIN, ADMIN.address, toNano('0.01'), beginCell().endCell(),
                              'clock probe (admin -> admin, harmless)', false);
        if (ok) best = Math.max(best, await latestTxTime(ADMIN.address));
    }
    const age = wallNow() - best;
    if (age > 120) {
        // Still stale. A lower bound is NOT a clock: using it would sign every
        // attestation into the past (425). The host clock is the better guess, and
        // saying so is better than pretending to a measurement.
        CLOCK_SKEW = 0;
        CLOCK_SOURCE = `this host's clock (the freshest chain timestamp was ${age}s old)`;
        console.log(`  ⚠ could not obtain a FRESH chain timestamp — using ${CLOCK_SOURCE}.`);
        console.log(`    If StartAuction answers 425 ERR_SIG_EXPIRED, the node's clock differs`);
        console.log(`    from this machine's by more than ${MAX_SIG_WINDOW}s and nothing here can sign.`);
        return;
    }
    CLOCK_SKEW = best - wallNow();
    CLOCK_SOURCE = `newest chain transaction (${best})`;
    if (Math.abs(CLOCK_SKEW) > 60) {
        console.log(`  ⚠ the chain's clock is ${CLOCK_SKEW}s off this host's. Every attestation`);
        console.log(`    below is signed against the CHAIN's time, so this is handled — but a`);
        console.log(`    skew beyond ${MAX_SIG_WINDOW}s would make StartAuction unsignable (425).`);
    } else {
        console.log(`  ✓ chain clock within ${CLOCK_SKEW}s of this host (${CLOCK_SOURCE})`);
    }
}

// ============================================================ the faucet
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
        console.log(`     ⚠ faucet holds ${fromNano(bal)} TON, cannot send ${fromNano(amount)}.`);
        console.log(`       A single lot needs >= 150 GRAM of bids, so this suite is expensive.`);
        console.log(`       This is not a MyLocalTon stack, or the genesis wallets moved.`);
        return false;
    }
    let before: bigint;
    try { before = await client.getBalance(to); } catch { before = 0n; }
    console.log(`     faucet ${fromNano(bal)} TON -> ${uq(to)} (${fromNano(before)} TON), ` +
                `sending ${fromNano(amount)}`);
    try {
        const seqno = await opened.getSeqno();
        await opened.sendTransfer({
            seqno, secretKey: fkp.secretKey,
            sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
            // NON-bounceable: the target may never have been deployed, and a send to
            // the EQ form of a non-existent account bounces straight back. That is the
            // single most common way a localnet rehearsal appears to "lose" its funding.
            messages: [internal({ to, value: amount, bounce: false, body: 'r16 auction funding' })],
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
    console.log(`     ${label} balance ${fromNano(got.last)} TON`);
    return true;
}

/** Top the wallet up to at least `floor`. Returns whether it is now above it. */
async function ensureFunded(actor: Actor, floor: bigint): Promise<boolean> {
    let bal = -1n;
    try { bal = await client.getBalance(actor.address); }
    catch (e: any) { console.log(`     ⚠ cannot read ${actor.label}'s balance — ${e?.message ?? e}`); }
    if (bal >= floor) return true;
    console.log(`     ${actor.label} holds ${bal < 0n ? '(unreadable)' : fromNano(bal)} TON, ` +
                `below the ${fromNano(floor)} TON floor — topping up from the localnet faucet`);
    // Ask for what actually clears the floor plus working room. MIN_AUCTION_START_BID
    // alone is 150 GRAM, so a fixed handout is never the right number here.
    const want = floor - (bal < 0n ? 0n : bal) + toNano('20');
    if (!await fundFromFaucet(actor.label, actor.address, want)) return false;
    try { bal = await client.getBalance(actor.address); } catch { return false; }
    if (bal < floor) {
        console.log(`     ⚠ ${actor.label} is still at ${fromNano(bal)} TON, under the ` +
                    `${fromNano(floor)} TON floor.`);
        return false;
    }
    return true;
}

// ============================================================ auction helpers
let POLICY_HASH = 0n;
let POLICY_LOCKED = false;

/** A signed StartAuction body for `name` under the CURRENT on-chain policy. */
function auctionBody(p: {
    name: string; nameHash: bigint; emojiCount: number; numYears: number;
    startBid: bigint; duration: number; queryId: bigint; sigValidUntil?: number;
    policyHash?: bigint;
}): Cell {
    const content = uriSuffixCell(p.name);
    // Half of MAX_SIG_WINDOW, measured against the CHAIN's clock. The body and the
    // signature must carry the SAME number or the re-derived hash differs and the
    // contract answers 402 — so it is computed once here and used twice.
    const sigValidUntil = p.sigValidUntil ?? (chainNow() + Math.floor(MAX_SIG_WINDOW / 2));
    // R24-1: the attestation binds the PAYER. StartAuction is admin-only, and
    // every caller below sends it from ADMIN, so that is the binding.
    const sig = signAttestationV2(
        p.nameHash, p.emojiCount, content, SIGNER.secretKey, sigValidUntil, REGISTRAR,
        ADMIN.address, p.policyHash ?? POLICY_HASH, ATT_PURPOSE.startAuction);
    return startAuctionBody({
        queryId: p.queryId, nameHash: p.nameHash, emojiCount: p.emojiCount,
        numYears: p.numYears, startBid: p.startBid, duration: p.duration,
        sigValidUntil, name: p.name, content, signature: sig,
    });
}

/** How much StartAuction gets sent. The registrar KEEPS it — there is no refund
 *  of excess on this path — so it is deliberately modest, but far above the gas
 *  the name walk costs (that is what SA-7 probes from the other side). */
const START_VALUE = toNano('1');

interface Sent { ok: boolean; qid: bigint; tx: TxView }
async function sendAndRead(actor: Actor, value: bigint, body: Cell, op: number,
                           qid: bigint, note: string, bounce = true): Promise<Sent> {
    const ok = await send(actor, REGISTRAR, value, body, note, bounce);
    if (!ok) return { ok: false, qid, tx: NO_TX('the external message never landed') };
    const tx = await txFor(REGISTRAR, op, qid);
    return { ok: true, qid, tx };
}

/** The +5% raise the contract computes, mirrored so BID-8 can pin the getter. */
const raiseOf = (high: bigint) => high + (high * MIN_RAISE_BPS) / BPS_DENOM;

// ============================================================ shared preflight
async function preflight(): Promise<void> {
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

    const ver = await getInt('version');
    if (ver === null)
        die(`the registrar at ${eq(REGISTRAR)} does not answer version().\n` +
            `    Either ${DEP} names the wrong address or nothing is deployed there.`);
    console.log(`  ✓ registrar answers, version() = ${ver}` +
                (ver === 4n ? '' : '   ⚠ this suite was written against version 4'));

    const admin = await gm(REGISTRAR, 'adminAddress');
    let onChainAdmin: Address | null = null;
    if (admin.ok) { try { onChainAdmin = admin.stack!.readAddress(); } catch { /* null */ } }
    if (onChainAdmin === null) {
        console.log('  ⚠ could not read adminAddress() — every admin check below will report');
        console.log('    401 and be indistinguishable from a genuine guard failure.');
    } else if (!onChainAdmin.equals(ADMIN.address)) {
        die(`the registrar's admin is ${eq(onChainAdmin)}, not this mnemonic's wallet\n` +
            `    ${eq(ADMIN.address)}.\n\n` +
            `    StartAuction, CancelAuction, WithdrawFees and SetNormalizationPolicy are all\n` +
            `    admin-only (ERR_NOT_ADMIN 401), so nothing here is measurable from the wrong\n` +
            `    key. Point MNEMONIC at the deployer named in ${DEP} (${D.admin ?? '?'}),\n` +
            `    or set WALLET_VERSION to whatever that deployment used.`);
    } else {
        console.log(`  ✓ this mnemonic IS the registrar admin`);
    }

    const key = await getInt('signerKey');
    const mine = BigInt('0x' + SIGNER.publicKey.toString('hex'));
    if (key === null) {
        console.log('  ⚠ could not read signerKey() — a StartAuction that answers 402 means the');
        console.log('    seed in SIGNER_SEED is not the key the registrar was deployed with.');
    } else if (key !== mine) {
        die(`the registrar's signer key is\n` +
            `        ${hex(key)}\n` +
            `    but SIGNER_SEED derives\n` +
            `        ${hex(mine)}\n\n` +
            `    Every StartAuction here carries an attestation, so all five lots would be\n` +
            `    refused with 402 ERR_BAD_SIGNATURE. Set SIGNER_SEED to the deployment's seed\n` +
            `    (${DEP} records it as "signerSeed").`);
    } else {
        console.log(`  ✓ SIGNER_SEED matches the registrar's signerKey()`);
    }

    const pol = await gm(REGISTRAR, 'normalizationPolicy');
    if (pol.ok) {
        try { POLICY_HASH = pol.stack!.readBigNumber(); POLICY_LOCKED = pol.stack!.readBoolean(); }
        catch { /* leave defaults */ }
    }
    console.log(`  ✓ normalizationPolicy() = ${hex(POLICY_HASH)}  locked=${POLICY_LOCKED}`);
    if (POLICY_HASH === 0n) {
        console.log('    (0 is the documented "not yet published" sentinel — R16-10. Every lot');
        console.log('     below is listed under it, which is what the deployment is actually in.)');
    }

    const nc = await gm(REGISTRAR, 'nftCollection');
    let wired: Address | null = null;
    if (nc.ok) { try { wired = nc.stack!.readAddressOpt(); } catch { /* null */ } }
    if (wired === null) {
        console.log('  ⚠ the registrar has NO nftCollection set. A settled lot will still write');
        console.log('    the registry record, but issueName skips sendMint (:1481), so phase 2\'s');
        console.log('    NFT check has nothing to look at.');
    } else if (COLLECTION && !wired.equals(COLLECTION)) {
        console.log(`  ⚠ the registrar's nftCollection is ${eq(wired)} but ${DEP} names`);
        console.log(`    ${eq(COLLECTION)} — the item address phase 2 derives is from the WRONG`);
        console.log(`    collection. Trust the registrar's answer; using it instead.`);
        COLLECTION = wired;
    } else {
        console.log(`  ✓ registrar -> collection wiring: ${eq(wired)}`);
        COLLECTION = wired;
    }

    await probeChainClock();
    await readNodeFees();

    const bal = await balanceOf(REGISTRAR);
    const free = await freeBalance();
    const esc = await escrow();
    const names = await getInt('totalNames');
    const resolvers = await getInt('resolverCount');
    console.log(`  registrar balance          ${gram(bal)}`);
    console.log(`  freeBalance()              ${free === null ? '(unreadable)' : gram(free)}`);
    console.log(`  totalEscrowedBids()        ${gram(esc)}`);
    console.log(`  totalNames() ${names}   resolverCount() ${resolvers}`);
    if (free !== null && free < 0n) {
        console.log('  ⚠ freeBalance() is NEGATIVE — the registrar holds less than its own');
        console.log('    reserve (MIN_STORAGE + resolver fan-out + 0.5 GRAM per live lot +');
        console.log('    0.0016 GRAM per name, :1608). WithdrawFees is therefore already');
        console.log('    refusing everything with 449, and R16-1\'s clamp is closer to biting.');
    }
}

// ============================================================ PHASE 1
interface LotPlan { role: Role; name: string; hash: bigint }

async function phase1(): Promise<void> {
    const LOTS: Record<Role, LotPlan> = {} as any;
    for (const r of ROLE) LOTS[r] = { role: r, name: NAMES[r], hash: regNameHash(NAMES[r]) };
    const REG_HASH = regNameHash(REG_NAME);

    console.log('\n  lots');
    for (const r of ROLE)
        console.log(`    ${r.padEnd(7)} ${LOTS[r].name}   ${hex(LOTS[r].hash)}`);
    console.log(`    already-registered control (SA-5): ${REG_NAME} ` +
                `(${REG_UNITS} emoji — ${TIER_NAMES[REG_UNITS] ?? '?'})`);
    console.log(`  start bid   ${gram(MIN_AUCTION_START_BID)}  (MIN_AUCTION_START_BID, immutable)`);
    console.log(`  duration    ${DURATION}s  (${hms(DURATION)})`);

    // ---------------------------------------------------------- 0b. the name scan
    console.log('\n  ── 0b. NAME SCAN (re-run detection) ──');
    const blocked: string[] = [];
    for (const r of ROLE) {
        const L = LOTS[r];
        const lot = await readLot(L.hash);
        const reg = await isRegistered(L.hash);
        if (!lot.ok) die(`cannot read auctionOf(${hex(L.hash)}) — ${lot.err}\n` +
                         `    Nothing below is interpretable while the registrar is unreadable.`);
        const state = reg ? 'REGISTERED'
                    : lot.exists ? (lot.highBidder ? 'LOT + BID' : 'LOT, unbid')
                    : 'free';
        console.log(`    ${L.name}  ${r.padEnd(7)} ${state}` +
                    (lot.exists && lot.highBidder ? `  high ${gram(lot.highBid)} ends ${ts(lot.endsAt)}` : ''));
        if (reg) blocked.push(`${L.name} (${r}) is already REGISTERED — a lot can never be listed ` +
                              `on it (ERR_NAME_UNAVAILABLE 434)`);
        else if (lot.exists && lot.highBidder)
            blocked.push(`${L.name} (${r}) already carries a lot WITH A BID, ending ${ts(lot.endsAt)}. ` +
                         `That lot cannot be cancelled by anyone (CancelAuction refuses a bid lot, ` +
                         `by design) — it can only be settled once its window elapses.`);
        else if (lot.exists) {
            // An unbid lot left by a previous run. Admin can and should clear it.
            console.log(`       ↳ leftover unbid lot — cancelling it so this run starts clean`);
            const qid = nextQid();
            await sendAndRead(ADMIN, toNano('0.1'), cancelAuctionBody(L.hash, qid),
                              RegV4Op.cancelAuction, qid, `reset: CancelAuction ${L.name}`);
            const gone = await until(`the ${L.name} lot to disappear`,
                                     () => readLot(L.hash), v => v.ok && !v.exists, 20, 2500);
            if (!gone.hit) blocked.push(`${L.name} (${r}) still carries a lot after a reset cancel`);
        }
    }
    if (blocked.length) {
        die(`this run cannot start cleanly:\n\n` +
            blocked.map(b => '      · ' + b).join('\n') + '\n\n' +
            `    Either wait and finish the previous run:\n\n` +
            `        MNEMONIC="…" npx tsx scripts/r16-auction-checks.ts --settle\n\n` +
            `    or pass five FRESH single-emoji names:\n\n` +
            `        MNEMONIC="…" npx tsx scripts/r16-auction-checks.ts 🐳 🐬 🦩 🦚 🦜\n`);
    }

    // ---------------------------------------------------------- 0c. funding
    console.log('\n  ── 0c. FUNDING ──');
    // The ladder climbs +5% a step from 150 GRAM and a bidder must hold its NEXT
    // bid while its PREVIOUS one is still escrowed, so these floors are not
    // decorative. Worked out from the ladder below, with room for gas.
    const FLOORS: [Actor, bigint][] = [
        [ADMIN, toNano('20')],
        [B1, toNano('340')],   // 149.9 probe + 150 ladder + 150 settle lot
        [B2, toNano('520')],   // 150 + 157.499999999 + 157.5 + 165.375 + 150 clamp lot
        [B3, toNano('220')],   // 182.3259375
        // R24-6b: BM's bid is now REFUSED at PlaceBid's FIRST guard (:5520) and
        // refunded, so this float is never escrowed — but the bid must still be
        // SENT at minNextBid() for the refusal to be the one under test, so the
        // floor stands unchanged.
        [BM, toNano('220')],   // 173.64375, on the masterchain
    ];
    for (const [a, floor] of FLOORS) {
        if (!await ensureFunded(a, floor))
            die(`${a.label} (${eq(a.address)}) could not be funded to ${fromNano(floor)} TON.\n` +
                `    A singles lot opens at 150 GRAM, so this suite genuinely needs it:\n` +
                `        npx tsx scripts/fund-localnet.ts ${uq(a.address)} ${fromNano(floor + toNano('50'))}`);
        console.log(`     ${a.label.padEnd(9)} ${gram(await balanceOf(a.address))}`);
    }

    // ================================================== 1. StartAuction guards
    console.log('\n  ── 1. StartAuction GUARDS ──');
    console.log('  Every one of these is an ASSERT, not a refund: StartAuction is admin-only');
    console.log('  and admin paths throw (:5342-5404). With bounce:true the value comes back');
    console.log('  minus gas — SA-7 INCLUDED, since R25-7: the funding guard at :5404 is a');
    console.log('  throw like the rest, and it is reached before the walk that used to burn.');

    const G = LOTS.guards;
    const goodArgs = {
        name: G.name, nameHash: G.hash, emojiCount: 1, numYears: 1,
        startBid: MIN_AUCTION_START_BID, duration: DURATION,
    };

    async function guard(id: string, label: string, actor: Actor, value: bigint, body: Cell,
                         qid: bigint, expect: number, note: string,
                         hashThatMustStayFree: bigint | null): Promise<TxView> {
        const s = await sendAndRead(actor, value, body, RegV4Op.startAuction, qid, note);
        const tx = s.tx;
        console.log(`       ${describe(tx)}`);
        let stateOk = true, stateDetail = '';
        if (hashThatMustStayFree !== null) {
            const lot = await readLot(hashThatMustStayFree);
            stateOk = lot.ok && !lot.exists;
            if (!stateOk) stateDetail = `\nA LOT WAS CREATED ANYWAY on ${hex(hashThatMustStayFree)} ` +
                                        `— the guard did not hold.`;
        }
        if (!tx.found) {
            say(id, label, 'WARN',
                `could not read the registrar's transaction (${tx.err}).\n` +
                `Falling back to state: ${stateOk
                    ? 'no lot was created, which is consistent with exit ' + expect
                    : 'A LOT WAS CREATED — the guard did NOT hold'}.\n` +
                `Re-run with an HTTP API that serves getTransactions to pin the exact code.`);
            return tx;
        }
        assert(id, label, tx.exit === expect && stateOk,
            `expected exit ${expect}, got ${tx.exit === null ? 'compute skipped: ' + tx.skipReason : tx.exit}.` +
            stateDetail);
        return tx;
    }

    // SA-1 — a non-admin cannot list a lot at all.
    {
        const qid = nextQid();
        await guard('SA-1', 'StartAuction from a NON-admin wallet -> 401 ERR_NOT_ADMIN',
            B1, START_VALUE, auctionBody({ ...goodArgs, queryId: qid }), qid, ERR.NOT_ADMIN,
            `SA-1 StartAuction ${G.name} from ${B1.label} (must be refused)`, G.hash);
    }
    // SA-2 / SA-3 — the duration window, both ends.
    {
        const qid = nextQid();
        await guard('SA-2', `duration ${AUCTION_MIN_DURATION - 1} (< AUCTION_MIN_DURATION) -> 433`,
            ADMIN, START_VALUE,
            auctionBody({ ...goodArgs, duration: AUCTION_MIN_DURATION - 1, queryId: qid }),
            qid, ERR.BAD_AUCTION_DURATION, `SA-2 StartAuction ${G.name} duration too short`, G.hash);
    }
    {
        const qid = nextQid();
        await guard('SA-3', `duration ${AUCTION_MAX_DURATION + 1} (> AUCTION_MAX_DURATION) -> 433`,
            ADMIN, START_VALUE,
            auctionBody({ ...goodArgs, duration: AUCTION_MAX_DURATION + 1, queryId: qid }),
            qid, ERR.BAD_AUCTION_DURATION, `SA-3 StartAuction ${G.name} duration too long`, G.hash);
    }
    // SA-4 — the 150 GRAM reserve is immutable; admin may go higher, never lower.
    {
        const qid = nextQid();
        await guard('SA-4', 'startBid below MIN_AUCTION_START_BID (150 GRAM) -> 432 ERR_BID_TOO_LOW',
            ADMIN, START_VALUE,
            auctionBody({ ...goodArgs, startBid: MIN_AUCTION_START_BID - 1n, queryId: qid }),
            qid, ERR.BID_TOO_LOW,
            `SA-4 StartAuction ${G.name} startBid ${MIN_AUCTION_START_BID - 1n}`, G.hash);
    }
    // SA-5 — a name someone already holds is not for sale.
    {
        const already = await isRegistered(REG_HASH);
        if (already !== true) {
            say('SA-5', 'StartAuction on an already-registered name -> 434 ERR_NAME_UNAVAILABLE',
                'SKIP',
                `"${REG_NAME}" is not registered on this deployment, so there is no taken name\n` +
                `to point a lot at. Register one first and re-run:\n\n` +
                `    MNEMONIC="…" npx tsx scripts/localnet-name.ts ${REG_NAME}\n\n` +
                `or point REG_NAME at a name that is already held.`);
        } else {
            const qid = nextQid();
            await guard('SA-5', 'StartAuction on an already-registered name -> 434 ERR_NAME_UNAVAILABLE',
                ADMIN, START_VALUE,
                auctionBody({ name: REG_NAME, nameHash: REG_HASH, emojiCount: REG_UNITS,
                              numYears: 1, startBid: MIN_AUCTION_START_BID, duration: DURATION,
                              queryId: qid }),
                qid, ERR.NAME_UNAVAILABLE,
                `SA-5 StartAuction ${REG_NAME} (already registered)`, REG_HASH);
        }
    }

    // ---- a REAL lot, so SA-6 and the CancelAuction checks have something to hit
    console.log('\n  ── 1b. A REAL LOT (the control) ──');
    const C = LOTS.cancel;
    {
        const qid = nextQid();
        const s = await sendAndRead(ADMIN, START_VALUE,
            auctionBody({ name: C.name, nameHash: C.hash, emojiCount: 1, numYears: 1,
                          startBid: MIN_AUCTION_START_BID, duration: DURATION, queryId: qid }),
            RegV4Op.startAuction, qid, `StartAuction ${C.name} (valid)`);
        console.log(`       ${describe(s.tx)}`);
        const live = await until(`the ${C.name} lot to appear`,
                                 () => readLot(C.hash), v => v.ok && v.exists, 20, 2500);
        assert('SA-8', 'a well-formed admin StartAuction creates the lot (the control)',
            live.hit && live.last.startBid === MIN_AUCTION_START_BID && live.last.endsAt === 0,
            `hasAuction=${live.last?.exists} startBid=${live.last?.startBid} endsAt=${live.last?.endsAt}\n` +
            `exit ${s.tx.exit}. If this fails, EVERY guard above is meaningless — they would\n` +
            `all be refusing for the same unrelated reason. Common causes: 402 (SIGNER_SEED is\n` +
            `not the deployed key), 425 (the chain's clock is more than ${MAX_SIG_WINDOW}s from\n` +
            `this host's), 456/462/463 (the name is not what checkName accepts).\n` +
            `endsAt MUST be 0 here: F-4 (:3396) says the clock does not start until the first bid.`);
        if (!live.hit)
            die(`no lot was created for ${C.name}, so nothing below can be measured.\n` +
                `    Registrar tx: ${describe(s.tx)}`);
    }
    // SA-6 — re-listing a name that already has a live lot.
    {
        const qid = nextQid();
        const s = await sendAndRead(ADMIN, START_VALUE,
            auctionBody({ name: C.name, nameHash: C.hash, emojiCount: 1, numYears: 1,
                          startBid: MIN_AUCTION_START_BID, duration: DURATION, queryId: qid }),
            RegV4Op.startAuction, qid, `SA-6 StartAuction ${C.name} AGAIN (must be refused)`);
        console.log(`       ${describe(s.tx)}`);
        const still = await readLot(C.hash);
        const intact = still.ok && still.exists && still.highBidder === null;
        if (!s.tx.found) {
            say('SA-6', 're-listing a name that already has a live lot -> 428 ERR_AUCTION_EXISTS',
                'WARN', `no transaction read (${s.tx.err}); the lot is ${intact ? 'intact' : 'DAMAGED'}.`);
        } else {
            assert('SA-6', 're-listing a name that already has a live lot -> 428 ERR_AUCTION_EXISTS',
                s.tx.exit === ERR.AUCTION_EXISTS && intact,
                `exit ${s.tx.exit}, lot ${intact ? 'intact' : 'CHANGED — a re-list overwrote it'}.\n` +
                `assertAvailableForIssue (:1424) tests the auctions map FIRST, so a second\n` +
                `listing can never silently reset a live lot's start bid or its clock.`);
        }
    }

    // SA-7 — R25-7. THE FUNDING ASSERT THAT R16-7 SAID WAS MISSING. Runs last on
    // the guards name so a lot it accidentally creates can be cleaned up without
    // disturbing anything.
    //
    // THIS ROW IS INVERTED. It used to DEMONSTRATE open finding R16-7 — a PASS
    // meant "reproduced", and it asserted an exit -14 with the value burned.
    // R25-7 closed the finding (emoji_registrar_v4.tolk:5404):
    //
    //     assert(in.valueCoins >= ADMIN_COMPUTE_BUDGET) throw ERR_INSUFFICIENT_PAYMENT;
    //
    // placed immediately after the admin check and BEFORE the name walk, which is
    // the whole fix — exactly R10-2's argument for AdminMint and AdminImport, the
    // two doors R16-7 correctly observed already had it. `ADMIN_COMPUTE_BUDGET`
    // alone rather than `ops + ADMIN_COMPUTE_BUDGET` (:144, 0.3 GRAM): unlike the
    // mint doors this handler emits no mint, no resolver sync and no partner
    // payout — issuance happens later in `SettleAuction`, out of the winner's
    // escrow — so the floor covers the one thing it actually spends, its own
    // compute. The contract's own note records 661,291 gas at the byte-heaviest
    // legal label (109 B in 4 units, R25-7b) against 750,000 buyable at the legacy
    // row: a 1.13x margin.
    //
    // So a PASS here now means the fix HOLDS, not that a defect reproduced, and
    // the assertion is the harder one of the two: a legible 406 with the value
    // RETURNED, rather than merely "not exit -14". The number that IS the fix is
    // the gas: ~4,987 rather than 661,291, because a floor placed behind the walk
    // buys nothing. That is pinned in @ton/sandbox by
    // audit/round25/R25_7_startauction_floor.spec.ts; here it is printed and used
    // as corroboration rather than asserted, since gas is a property of the node.
    console.log('\n  ── 1c. R25-7 — StartAuction\'s FUNDING ASSERT (R16-7, CLOSED) ──');
    console.log('  All three admin issuance doors now assert their funding BEFORE the per-byte');
    console.log('  name walk: AdminMint and AdminImport `>= ops + ADMIN_COMPUTE_BUDGET` (R10-2),');
    console.log('  StartAuction `>= ADMIN_COMPUTE_BUDGET` (:5404, R25-7). Under-funded, the call');
    console.log('  must be a cheap 406 with the money back — not the exit -14 that burned it,');
    console.log('  which is what R16-7 measured and what this row used to reproduce.');
    console.log('');
    console.log('  THE FLOOR IS A CONTRACT CONSTANT, SO THE THRESHOLD IS NOT NODE-DEPENDENT any');
    console.log('  more — that was the point of moving the guard ahead of the walk. The ladder');
    console.log('  below still walks DOWNWARD, so a run that somehow completes at the top probe');
    console.log('  reports it rather than asserting a figure measured somewhere else.');
    {
        const ladder = [toNano(R167_VALUE), toNano(R167_VALUE) / 5n, toNano(R167_VALUE) / 25n];
        let settled = false;
        for (let i = 0; i < ladder.length && !settled; i++) {
            const value = ladder[i];
            if (value <= 0n) break;
            const before = await balanceOf(ADMIN.address);
            const qid = nextQid();
            const s = await sendAndRead(ADMIN, value,
                auctionBody({ ...goodArgs, queryId: qid }), RegV4Op.startAuction, qid,
                `SA-7 StartAuction ${G.name} UNDER-FUNDED (probe ${i + 1}/${ladder.length}, ` +
                `${fromNano(value)} TON, floor is ${fromNano(ADMIN_COMPUTE_BUDGET)})`);
            console.log(`       ${describe(s.tx)}`);
            await sleep(4000);
            const after = await balanceOf(ADMIN.address);
            const lost = before - after;
            const lot = await readLot(G.hash);
            console.log(`       admin balance  ${before}  ->  ${after}`);
            console.log(`       lost ${gram(lost)} of a ${gram(value)} send`);

            const outOfGas = s.tx.found &&
                (s.tx.exit === -14 || (s.tx.exit === null && s.tx.skipReason !== null));
            const noLot = lot.ok && !lot.exists;
            const last = i === ladder.length - 1;
            // THE VALUE-RETURN HALF IS ITS OWN ROW, AND IT IS NOT ALWAYS DECISIVE.
            //
            // StartAuction is admin-only, so R25-7's guard THROWS rather than
            // refunds — the house rule SetPartner and AddResolver follow — and a
            // throw returns the value only because the admin wallet sets the
            // bounce flag. So "the money came back" is measurable, and it is the
            // half that distinguishes a legible refusal from R16-7's burn.
            //
            // But it is only measurable when the probe is worth MORE than the
            // refusal costs, and this ladder deliberately probes small. The bound
            // is derived from the node's own params, exactly as BID-5b's tolerance
            // is, rather than being a percentage guess: ~5,000 gas for a
            // first-guard refusal, taken to 25,000 for headroom, plus a few
            // forward lumps for the bounce. Below that the row SKIPs and says so —
            // an undecidable measurement must not be reported as a pass.
            const refusalCostBound = FEES.ok
                ? FEES.gasPrice * 25000n + FEES.bcLump * 4n
                : toNano('0.03');
            const valueBackDecidable = value > refusalCostBound * 2n;
            const valueBack = lost <= refusalCostBound;

            if (!s.tx.found) {
                say('SA-7', 'R25-7: an under-funded StartAuction is a legible 406, not an ' +
                            'out-of-gas burn', 'WARN',
                    `no transaction read (${s.tx.err}).\n` +
                    `Falling back to the balance: the admin is out ${gram(lost)} of ${gram(value)},\n` +
                    `and a lot was ${noLot ? 'NOT' : ''} created. Under R25-7 nearly all of it should\n` +
                    `have come back; under the pre-fix code it would all be gone.`);
                settled = true;
            } else if (outOfGas) {
                // THE FINDING RE-OPENED. Stated as a FAIL, in the same words the
                // old row used to state as a PASS.
                say('SA-7', 'R25-7: an under-funded StartAuction is a legible 406, not an ' +
                            'out-of-gas burn', 'FAIL',
                    `R16-7 IS BACK: at ${gram(value)} the handler aborted out of gas — exit ` +
                    `${s.tx.exit === null ? 'compute skipped (' + s.tx.skipReason + ')' : s.tx.exit}` +
                    `, aborted=${s.tx.aborted}, gasUsed ${s.tx.gasUsed}, lot created ${lot.exists},\n` +
                    `admin out ${gram(lost)} of ${gram(value)}.\n` +
                    `An out-of-gas abort is a PHASE failure: no error code, no refund message,\n` +
                    `nothing an operator can act on, and the value burned. R25-7's whole point is\n` +
                    `that the guard sits at :5404, AHEAD of assertCanonicalName's ~5,830 gas/byte\n` +
                    `walk — reaching -14 means it is gone, or has drifted back below the walk.`);
                settled = true;
            } else if (s.tx.exit === ERR.INSUFFICIENT_PAYMENT) {
                say('SA-7', 'R25-7: an under-funded StartAuction is a legible 406, not an ' +
                            'out-of-gas burn',
                    noLot ? 'PASS' : 'FAIL',
                    noLot ? '' :
                    `exit ${ERR.INSUFFICIENT_PAYMENT} at ${gram(value)} — the refusal code is right —\n` +
                    `but a lot EXISTS on ${G.name}. A refusal that still wrote the lot means the\n` +
                    `guard is running after st.auctions.set, which R25-7's placement forbids.`);
                console.log(`       gas used ${s.tx.gasUsed ?? '?'} — R25-7's pin is ~4,987. The whole`);
                console.log(`       point of the guard's PLACEMENT is that the refusal does NOT pay the`);
                console.log(`       walk's price (661,291 gas at the byte-heaviest legal label, R25-7b).`);
                console.log(`       Gas is a node property, so this is printed rather than asserted.`);
                if (!valueBackDecidable) {
                    say('SA-7b', 'the refused StartAuction returned the operator\'s value', 'SKIP',
                        `the probe was ${gram(value)} and a first-guard refusal on this node costs up\n` +
                        `to ${gram(refusalCostBound)} (gasPrice ` +
                        `${FEES.ok ? FEES.gasPrice : '?'} x 25,000 + 4 forward lumps), so "did the\n` +
                        `money come back" cannot be told apart from "the refusal ate it". Re-run with a\n` +
                        `larger R167_VALUE — anything still under ${fromNano(ADMIN_COMPUTE_BUDGET)} ` +
                        `works, e.g. R167_VALUE=0.2.`);
                } else {
                    assert('SA-7b', 'the refused StartAuction returned the operator\'s value',
                        valueBack,
                        `the admin is out ${gram(lost)} of a ${gram(value)} send, against a refusal\n` +
                        `cost bound of ${gram(refusalCostBound)} derived from this node's params.\n` +
                        `The guard throws (admin house rule) and the admin wallet is bounceable, so\n` +
                        `the value should come back minus gas and one forward fee. If it did not, the\n` +
                        `money is sitting at the registrar rather than in the operator's wallet —\n` +
                        `which is R16-7's damage even though its exit code is gone.`);
                }
                settled = true;
            } else if (s.tx.exit === 0 && lot.exists) {
                // The handler completed at this value. Undo it and probe lower.
                console.log(`       ${fromNano(value)} TON cleared the floor — cancelling the lot ` +
                            `and probing lower`);
                const q2 = nextQid();
                await sendAndRead(ADMIN, toNano('0.1'), cancelAuctionBody(G.hash, q2),
                                  RegV4Op.cancelAuction, q2, `cleanup: CancelAuction ${G.name}`);
                const cleared = await until(`the ${G.name} cleanup to land`,
                                            () => readLot(G.hash), v => v.ok && !v.exists, 20, 2500);
                if (!cleared.hit) {
                    say('SA-7', 'R25-7: an under-funded StartAuction is a legible 406, not an ' +
                                'out-of-gas burn', 'WARN',
                        `the probe at ${gram(value)} CREATED a lot on ${G.name} and the cleanup\n` +
                        `cancel did not land. Clear it by hand before re-running:\n` +
                        `    cancelAuctionBody(${hex(G.hash)}) from the admin wallet.`);
                    settled = true;
                } else if (last) {
                    // Every probe cleared the floor, so the guard was never
                    // exercised. That is a mis-configured ladder, not a result:
                    // R167_VALUE must be under ADMIN_COMPUTE_BUDGET for this row
                    // to measure anything at all.
                    say('SA-7', 'R25-7: an under-funded StartAuction is a legible 406, not an ' +
                                'out-of-gas burn', 'WARN',
                        `every probe down to ${gram(value)} was ACCEPTED, so the ` +
                        `${fromNano(ADMIN_COMPUTE_BUDGET)} GRAM\nfloor at :5404 was never crossed and ` +
                        `this row proved nothing either way.\n` +
                        `R167_VALUE (${R167_VALUE}) must be BELOW ADMIN_COMPUTE_BUDGET ` +
                        `(${fromNano(ADMIN_COMPUTE_BUDGET)}) for the\nguard to fire. Re-run with, say, ` +
                        `R167_VALUE=0.01.`);
                    settled = true;
                }
            } else {
                say('SA-7', 'R25-7: an under-funded StartAuction is a legible 406, not an ' +
                            'out-of-gas burn', 'WARN',
                    `unexpected shape at ${gram(value)}: exit ${s.tx.exit}, aborted ${s.tx.aborted},\n` +
                    `lot exists ${lot.exists}, admin out ${gram(lost)}.\n` +
                    `A clean error code that is neither 406 nor 0 (401/425/432/433/434) means the\n` +
                    `message was refused for a DIFFERENT reason before the funding guard, and this\n` +
                    `probe proved nothing about R25-7.`);
                settled = true;
            }
        }
        // Every id must appear exactly once per run, or the summary table silently
        // loses a row and a reader cannot tell "not measured" from "not printed".
        // SA-7b only fires on the 406 arm by construction, and the ladder can also
        // fall through without settling if R167_VALUE resolves to 0.
        if (!RESULTS.some(r => r.id === 'SA-7'))
            say('SA-7', 'R25-7: an under-funded StartAuction is a legible 406, not an ' +
                        'out-of-gas burn', 'SKIP',
                `the ladder never sent a probe — R167_VALUE is "${R167_VALUE}", which resolves to 0.`);
        if (!RESULTS.some(r => r.id === 'SA-7b'))
            say('SA-7b', 'the refused StartAuction returned the operator\'s value', 'SKIP',
                'the funding guard was never reached — see SA-7 for why.');
    }

    // ================================================== 2. CancelAuction
    console.log('\n  ── 2. CancelAuction ──');
    // CA-1 — R24-6 / R24-6b. CancelAuction IS PERMISSIONLESS NOW; THE WINDOW IS
    // THE GUARD, NOT THE ADMIN KEY.
    //
    // This row used to assert `exit 401 ERR_NOT_ADMIN` from a non-admin sender,
    // and against the shipping contract that is simply the wrong expectation:
    //
    //   R24-6  (emoji_registrar_v4.tolk:5926) made the op permissionless AFTER
    //          `UNBID_RECLAIM_WINDOW` (:246, 2,592,000 s = 30 days). The reason is
    //          in the contract at length: `StartAuction` writes `endsAt = 0` and
    //          F-4 does not start the clock until the first bid, permissionless
    //          `SettleAuction` refuses `endsAt == 0`, and `assertAvailableForIssue`
    //          refuses any name holding a lot — so before R24-6 an unbid lot
    //          blocked its name against EVERY issuance path with exactly one exit,
    //          an admin key. A lost key or an unreachable quorum made that name
    //          unregisterable by anyone, forever, with no timeout.
    //   R24-6b (:5852-5893) then applied the permissionless-handler rule to the
    //          arms R24-6 created: they `refundAndStop` instead of throwing,
    //          because a real wallet strips the bounce flag and a throw keeps the
    //          sender's whole value. The ADMIN arms keep `throw` — an admin op
    //          comes from a known operator on a bounceable wallet, the same house
    //          rule as SetPartner / AddResolver.
    //
    // So what a non-admin cancel proves NOW is the window, and this lot was listed
    // seconds ago: exit 0 with a `RejectedRefund` carrying 483 ERR_AUCTION_NOT_STALE
    // (:913), the value returned, and the lot untouched. Anything else is the
    // finding — an exit 0 with NO refusal reason and the lot GONE would mean a
    // stranger can pull a lot out from under a drop the moment it is listed, which
    // is exactly what CA-1 has always existed to prevent. That property is intact;
    // only its mechanism changed from "who are you" to "how long has it sat there".
    //
    // The admin's own unconditional door is CA-3 below, which cancels this same
    // lot immediately — so the pair states both halves of R24-6: a stranger cannot
    // reclaim a fresh lot, and the admin can always retract a bad listing.
    //
    // NOT TESTABLE HERE: the 30-day arm. MyLocalTon has no clock control (the same
    // reason this suite is split into two phases at all), so a stale lot cannot be
    // reached without waiting a real month. Reported as OOS-CA below rather than
    // quietly omitted; audit/round24 drives it in @ton/sandbox.
    {
        const qid = nextQid();
        const before = await balanceOf(B1.address);
        const s = await sendAndRead(B1, toNano('0.1'), cancelAuctionBody(C.hash, qid),
            RegV4Op.cancelAuction, qid, `CA-1 CancelAuction ${C.name} from ${B1.label} ` +
            `(non-admin, lot listed seconds ago — must refuse 483 and REFUND)`);
        console.log(`       ${describe(s.tx)}`);
        await sleep(3000);
        const after = await balanceOf(B1.address);
        const still = await readLot(C.hash);
        const reason = refusalReason(s.tx);
        if (!s.tx.found) {
            say('CA-1', 'a non-admin CancelAuction INSIDE the reclaim window is refused (483) ' +
                        'and refunded', 'WARN',
                `no transaction read (${s.tx.err}); the lot is ${still.exists ? 'still there' : 'GONE'}, ` +
                `and ${B1.label} is out ${gram(before - after)} of the 0.1 GRAM sent.\n` +
                `The lot's survival is the property that matters and it is readable above.`);
        } else {
            assert('CA-1', 'a non-admin CancelAuction INSIDE the reclaim window is refused (483) ' +
                           'and refunded',
                reason === ERR.AUCTION_NOT_STALE && s.tx.exit === 0 && still.ok && still.exists,
                `exit ${s.tx.exit}, RejectedRefund reason ${reason} (expected ` +
                `${ERR.AUCTION_NOT_STALE} ERR_AUCTION_NOT_STALE), lot exists ${still.exists}.\n` +
                `${B1.label} is out ${gram(before - after)} of the 0.1 GRAM sent — a refund arm\n` +
                `returns nearly all of it; a throw or a confiscation keeps it.\n` +
                `A 401 here would mean R24-6 was reverted and the namespace has an admin-key-shaped\n` +
                `hole again. An exit 0 with NO reason and the lot GONE would mean the window guard\n` +
                `(:5926) is not binding and any stranger can cancel a fresh listing.`);
        }
        say('OOS-CA', 'the permissionless arm AFTER UNBID_RECLAIM_WINDOW (30 days) actually ' +
                      'removing a stale lot', 'SKIP',
            `MyLocalTon exposes no clock control — the node's clock is the wall clock — and\n` +
            `UNBID_RECLAIM_WINDOW is ${UNBID_RECLAIM_WINDOW} seconds (:246). The window's NEAR side is\n` +
            `measured above; its far side needs @ton/sandbox and is driven in audit/round24.`);
    }

    // ================================================== 3. the bid ladder
    // Built on its own lot, because every accepted bid is escrow the contract owes
    // back and there is no way to release it before the window elapses.
    console.log('\n  ── 3. THE BID LADDER ──');
    const L = LOTS.ladder;
    {
        const qid = nextQid();
        const s = await sendAndRead(ADMIN, START_VALUE,
            auctionBody({ name: L.name, nameHash: L.hash, emojiCount: 1, numYears: 1,
                          startBid: MIN_AUCTION_START_BID, duration: DURATION, queryId: qid }),
            RegV4Op.startAuction, qid, `StartAuction ${L.name} (the ladder lot)`);
        console.log(`       ${describe(s.tx)}`);
        const live = await until(`the ${L.name} lot to appear`,
                                 () => readLot(L.hash), v => v.ok && v.exists, 20, 2500);
        if (!live.hit) die(`the ladder lot never appeared. Registrar tx: ${describe(s.tx)}`);
    }

    // A bid is `in.valueCoins`, and SendMode.PAY_GAS_SEPARATELY means the forward
    // fee comes out of the SENDER'S balance, not the message — so what is sent is
    // what arrives. That equality is load-bearing for "exactly the start bid", so
    // it is MEASURED off the first (refused) bid rather than assumed.
    let VALUE_ADJ = 0n;   // arrived - sent

    interface BidStep {
        ok: boolean; tx: TxView; arrived: bigint; reason: number | null;
        regBefore: bigint; regAfter: bigint; ownCost: bigint;
        refundTo: Address | null; refundValue: bigint;
        escrowAfter: bigint; highAfter: bigint;
    }
    async function bid(actor: Actor, targetArrival: bigint, note: string): Promise<BidStep> {
        const regBefore = await balanceOf(REGISTRAR);
        const qid = nextQid();
        const sendValue = targetArrival - VALUE_ADJ;
        const s = await sendAndRead(actor, sendValue, placeBidBody(L.hash, qid),
                                    RegV4Op.placeBid, qid, note);
        const tx = s.tx;
        await sleep(3000);
        const regAfter = await balanceOf(REGISTRAR);
        const lot = await readLot(L.hash);
        const esc = await escrow();
        const rb = outbidRefund(tx);
        const arrived = tx.found ? tx.inValue : sendValue;
        const accepted = tx.found ? (tx.exit === 0 && refusalReason(tx) === null) : false;
        console.log(`       ${describe(tx)}`);
        console.log(`       arrived ${arrived}  sent ${sendValue}  ` +
                    `registrar ${regBefore} -> ${regAfter}`);
        return {
            ok: accepted, tx, arrived, reason: refusalReason(tx),
            regBefore, regAfter,
            ownCost: regBefore + arrived - regAfter - rb.value,
            refundTo: rb.to, refundValue: rb.value,
            escrowAfter: esc, highAfter: lot.ok ? lot.highBid : -1n,
        };
    }

    const escrowBefore = await escrow();
    const freeBefore = await freeBalance();

    // BID-1 — below the start bid.
    {
        const target = MIN_AUCTION_START_BID - toNano('0.1');
        const walletBefore = await balanceOf(B1.address);
        const st = await bid(B1, target, `BID-1 ${fromNano(target)} TON (BELOW the 150 GRAM start bid)`);
        // VALUE_ADJ is still 0 here, so the send was exactly `target` and this
        // difference is the node's own accounting, measured rather than assumed.
        VALUE_ADJ = st.tx.found ? st.arrived - target : 0n;
        if (st.tx.found) {
            console.log(`       value adjustment sent->arrived: ${VALUE_ADJ} nanoton ` +
                        `(0 means PAY_GAS_SEPARATELY delivered the exact amount)`);
        }
        await sleep(3000);
        const walletAfter = await balanceOf(B1.address);
        const lot = await readLot(L.hash);
        if (!st.tx.found) {
            say('BID-1', 'a bid BELOW the start bid is refused and refunded', 'WARN',
                `no transaction read (${st.tx.err}); the lot has ` +
                `${lot.highBidder ? 'A HIGH BIDDER — it was ACCEPTED' : 'no high bidder'}, and ` +
                `${B1.label} is out ${gram(walletBefore - walletAfter)} of ${gram(target)}.`);
        } else {
            assert('BID-1', 'a bid BELOW the start bid is refused (432) and refunded',
                st.reason === ERR.BID_TOO_LOW && lot.ok && lot.highBidder === null,
                `RejectedRefund reason ${st.reason} (expected ${ERR.BID_TOO_LOW}), ` +
                `highBidder ${short(lot.highBidder)}.\n` +
                `PlaceBid REFUNDS rather than throws (R8-12, :3430): a bid is the largest single\n` +
                `payment in the system and losing one to a bounce-stripping wallet is the worst\n` +
                `outcome in the contract.`);
            const lostToGas = walletBefore - walletAfter;
            console.log(`       ${B1.label} is out ${gram(lostToGas)} — the refund carries ` +
                        `CARRY_ALL_REMAINING_MESSAGE_VALUE (:1662), so the loss is gas + fwd only`);
        }
    }
    if (VALUE_ADJ !== 0n) {
        say('BID-0', 'the value sent is the value that arrives (PAY_GAS_SEPARATELY)', 'WARN',
            `arrived - sent = ${VALUE_ADJ} nanoton. Every target below is corrected by that\n` +
            `offset so the ladder still lands on exact amounts, but a non-zero value here means\n` +
            `this node deducts a forwarding fee from the message value and a bidder who sends\n` +
            `EXACTLY minNextBid() would be refused.`);
    } else {
        say('BID-0', 'the value sent is the value that arrives (PAY_GAS_SEPARATELY)', 'PASS');
    }

    // BID-2 — exactly the start bid.
    let expectedHigh = MIN_AUCTION_START_BID;
    {
        const st = await bid(B1, MIN_AUCTION_START_BID, 'BID-2 EXACTLY the 150 GRAM start bid');
        const lot = await readLot(L.hash);
        assert('BID-2', 'a bid at EXACTLY the start bid is accepted',
            st.ok && lot.ok && lot.highBidder !== null && lot.highBidder.equals(B1.address)
                && lot.highBid === MIN_AUCTION_START_BID,
            `exit ${st.tx.exit}, reason ${st.reason}, highBidder ${short(lot.highBidder)}, ` +
            `highBid ${lot.highBid}.\n` +
            `The first bid's bar is prevHigh ITSELF (:3427-3429): highBidder is still null,\n` +
            `so required = prevHigh, and >= is enough.`);
        assert('BID-7a', 'totalEscrowedBids() == the high bid after the first bid',
            st.escrowAfter === escrowBefore + MIN_AUCTION_START_BID,
            `escrow ${escrowBefore} -> ${st.escrowAfter}, expected +${MIN_AUCTION_START_BID}.\n` +
            `totalEscrowed (:1504) sums highBid over every lot WITH a bidder.`);
        // F-4: the clock starts here, not at listing.
        // 300s of slack: endsAt is stamped with the BLOCK time of the bid, and this
        // read happens after the seqno poll and a settle wait, minutes later on a
        // slow node. That is a 1.4% band on the 6h minimum window.
        assert('BID-2b', 'the FIRST bid starts the clock (F-4), endsAt = now + duration',
            lot.ok && lot.endsAt > 0 && Math.abs(lot.endsAt - (chainNow() + DURATION)) <= 300,
            `endsAt ${ts(lot.endsAt)}, expected about ${ts(chainNow() + DURATION)}.\n` +
            `A lot with no interest must never silently expire — the window begins at the\n` +
            `first bid (:3457). The soft close then guarantees at least BID_EXTENSION\n` +
            `(${BID_EXTENSION}s) after ANY later bid, so with a ${DURATION}s window the floor\n` +
            `does not bind here — endsAt should be exactly now + duration.`);
    }

    // BID-3 — the same amount again.
    {
        const st = await bid(B2, MIN_AUCTION_START_BID, 'BID-3 the SAME 150 GRAM again');
        const lot = await readLot(L.hash);
        assert('BID-3', 'repeating the current high bid is refused (432) and refunded',
            st.reason === ERR.BID_TOO_LOW && lot.ok && lot.highBidder !== null
                && lot.highBidder.equals(B1.address),
            `reason ${st.reason}, highBidder ${short(lot.highBidder)} (expected ${B1.label}).\n` +
            `Once there IS a leader, the bar is prevHigh + 5% (MIN_RAISE_BPS, :3429).`);
        assert('BID-7b', 'a refused bid does not move totalEscrowedBids()',
            st.escrowAfter === escrowBefore + expectedHigh,
            `escrow ${st.escrowAfter}, expected ${escrowBefore + expectedHigh}.`);
    }

    // BID-4 — one nanoton short of the required raise.
    let need = await minNextBid(L.hash);
    {
        assert('BID-8', 'minNextBid() == high + MIN_RAISE_BPS/BPS_DENOM (the +5% raise)',
            need !== null && need === raiseOf(expectedHigh),
            `minNextBid() ${need}, expected ${raiseOf(expectedHigh)} for a high of ${expectedHigh}.`);
        if (need === null) die('minNextBid() is unreadable — the ladder cannot continue.');
        const st = await bid(B2, need - 1n, `BID-4 minNextBid() - 1 = ${need - 1n}`);
        const lot = await readLot(L.hash);
        assert('BID-4', 'minNextBid() - 1 is refused (432) and refunded',
            st.reason === ERR.BID_TOO_LOW && lot.ok && lot.highBidder !== null
                && lot.highBidder.equals(B1.address),
            `reason ${st.reason}, highBidder ${short(lot.highBidder)}.\n` +
            `One nanoton short is short. The bar is a >= test on the exact figure minNextBid()\n` +
            `publishes, so a client that rounds down loses the lot and gets its money back.`);
    }

    // BID-5 — exactly minNextBid(). THE OUTBID LEADER MUST BE MADE WHOLE (F-3).
    {
        const leaderBefore = await balanceOf(B1.address);
        const st = await bid(B2, need!, `BID-5 minNextBid() EXACTLY = ${need}`);
        await sleep(4000);
        const leaderAfter = await balanceOf(B1.address);
        const lot = await readLot(L.hash);
        const delta = leaderAfter - leaderBefore;
        console.log('');
        console.log(`       F-3 — THE OUTBID LEADER'S REFUND, TO THE NANOTON`);
        console.log(`         their bid            ${gram(MIN_AUCTION_START_BID)}`);
        console.log(`         registrar sent       ${gram(st.refundValue)}  -> ${short(st.refundTo)}`);
        console.log(`         their wallet delta   ${gram(delta)}`);
        console.log(`         difference           ${(delta - MIN_AUCTION_START_BID).toString()} nanoton` +
                    `   (the RECIPIENT's own recv_internal gas)`);
        console.log(`         tolerance            ${recipientNoiseWhy()}`);
        console.log('');
        assert('BID-5', 'minNextBid() exactly is accepted and takes the lead',
            st.ok && lot.ok && lot.highBidder !== null && lot.highBidder.equals(B2.address)
                && lot.highBid === need,
            `exit ${st.tx.exit}, reason ${st.reason}, highBidder ${short(lot.highBidder)}, ` +
            `highBid ${lot.highBid} (expected ${need}).`);
        assert('BID-5a', 'the outbid leader is refunded IN FULL, on chain (F-3)',
            st.refundValue === MIN_AUCTION_START_BID
                && st.refundTo !== null && st.refundTo.equals(B1.address),
            `the registrar sent ${st.refundValue} nanoton to ${short(st.refundTo)}; ` +
            `their bid was ${MIN_AUCTION_START_BID}.\n` +
            `The refund carries PAY_FEES_SEPARATELY (:3451) precisely so being outbid costs the\n` +
            `loser NOTHING — the registrar pays the forward fee out of its own float. A short\n` +
            `figure here is F-1's 'spare' clamp biting, which means the registrar's balance has\n` +
            `fallen to within MIN_STORAGE of its escrow.`);
        // BID-5a ABOVE IS THE CONTRACT ASSERTION. It reads the value off the message
        // the registrar actually emitted, so it is exact and it is the one that
        // proves F-3. THIS check is a different measurement: what LANDS in the
        // loser's wallet, which is the refund minus that wallet's own
        // recv_internal gas. That figure is a property of the NODE's schedule, not
        // of the registrar — measured on MyLocalTon (1000 nanoton/gas) the wallet
        // spent 1,000,008 nanoton accepting a 150 GRAM refund; on @ton/sandbox
        // (66.67 nanoton/gas) the same step cost ~20,000. So the tolerance is
        // derived from config param 21 rather than hardcoded. A FAILURE HERE MEANS
        // "recalibrate", not "the contract short-paid someone" — for that, read
        // BID-5a, which is exact.
        const NOISE = recipientNoise();
        assert('BID-5b', "the outbid leader's wallet NETTED their whole bid, less its own gas",
            abs(delta - MIN_AUCTION_START_BID) <= NOISE,
            `delta ${delta} nanoton, bid ${MIN_AUCTION_START_BID}, difference ` +
            `${delta - MIN_AUCTION_START_BID} — outside a tolerance of\n` +
            `${recipientNoiseWhy()}.\n` +
            `${B1.label} sent nothing between the two reads, so the only movements are that\n` +
            `wallet's recv_internal gas and its storage rent. If BID-5a PASSED, the registrar\n` +
            `sent the exact figure and this is a CALIBRATION problem: raise the gas allowance in\n` +
            `recipientNoise(), or check whether the node's param 21 read succeeded (it reported\n` +
            `${FEES.ok ? FEES.gasPrice + ' nanoton/gas' : 'UNREADABLE — ' + FEES.err}).`);
        assert('BID-7c', 'totalEscrowedBids() == the NEW high bid, not the sum of both',
            st.escrowAfter === escrowBefore + need!,
            `escrow ${st.escrowAfter}, expected ${escrowBefore + need!}. The old bid left the\n` +
            `contract in the same transaction the new one arrived.`);
        expectedHigh = need!;
    }

    // BID-6 — the same wallet raises its own bid.
    {
        need = await minNextBid(L.hash);
        if (need === null) die('minNextBid() is unreadable — the ladder cannot continue.');
        const selfBefore = await balanceOf(B2.address);
        const st = await bid(B2, need, `BID-6 SELF-OUTBID: ${B2.label} raises its own bid to ${need}`);
        await sleep(4000);
        const selfAfter = await balanceOf(B2.address);
        const lot = await readLot(L.hash);
        const netOut = selfBefore - selfAfter;
        console.log(`       ${B2.label} paid ${gram(need)} and was refunded ${gram(st.refundValue)}`);
        console.log(`       net out of pocket ${gram(netOut)}  (expected about ` +
                    `${gram(need - expectedHigh)} + gas)`);
        assert('BID-6', 'a self-outbid is accepted and refunds the wallet its OWN previous bid',
            st.ok && st.refundValue === expectedHigh
                && st.refundTo !== null && st.refundTo.equals(B2.address)
                && lot.ok && lot.highBid === need,
            `exit ${st.tx.exit}, refund ${st.refundValue} -> ${short(st.refundTo)} ` +
            `(expected ${expectedHigh} -> ${B2.label}), highBid ${lot.highBid}.\n` +
            `Nothing in PlaceBid special-cases 'in.senderAddress == auc.highBidder', and it\n` +
            `must not: the leader raising their own bid is an ordinary outbid of themselves.`);
        assert('BID-7d', 'totalEscrowedBids() tracks the high bid across a self-outbid',
            st.escrowAfter === escrowBefore + need,
            `escrow ${st.escrowAfter}, expected ${escrowBefore + need}.`);
        expectedHigh = need;
    }

    // ================================================== 4. escrow protection
    console.log('\n  ── 4. ESCROW PROTECTION (F-5 / 449) ──');
    const escNow = await escrow();
    const freeNow = await freeBalance();
    const balNow = await balanceOf(REGISTRAR);
    const feeDest = await (async () => {
        const r = await gm(REGISTRAR, 'feeDestination');
        if (!r.ok) return null;
        try { return r.stack!.readAddress(); } catch { return null; }
    })();
    console.log(`  registrar balance     ${gram(balNow)}`);
    console.log(`  totalEscrowedBids()   ${gram(escNow)}`);
    console.log(`  freeBalance()         ${freeNow === null ? '(unreadable)' : gram(freeNow)}`);
    console.log(`  feeDestination()      ${feeDest ? eq(feeDest) : '(unreadable)'}`);

    // EVERY AMOUNT BELOW IS BUILT FROM A FRESH freeBalance() READ, NOT FROM THE
    // BLOCK PRINTED ABOVE.
    //
    // This is what the first live run got wrong. `freeBalance()` is not a constant
    // between two messages: ESC-0's own 0.1 TON attachment stays with the registrar
    // (see the observation on ESC-0), so free balance grew ~0.09 TON between the
    // printed reading and ESC-1's send, and `staleFree + 1` was then comfortably
    // INSIDE the new free balance. Exit 0 was the contract behaving correctly and
    // the script asserting against a number that had moved.
    //
    // Re-reading is not belt-and-braces here — it is the only way `+1` means "+1".
    if (freeNow === null) {
        for (const id of ['ESC-0', 'ESC-1', 'ESC-2'])
            say(id, 'WithdrawFees escrow guard', 'SKIP', 'freeBalance() is unreadable');
    } else {
        // ESC-0 — the guard has to be discriminating, or 449 proves nothing.
        if (freeNow < 1n) {
            say('ESC-0', 'WithdrawFees(1 nanoton) succeeds (the 449 guard discriminates)', 'SKIP',
                `freeBalance() is ${freeNow}, so even 1 nanoton is above it and this control\n` +
                `cannot be distinguished from the guard under test. That is itself worth noting:\n` +
                `with ${gram(escNow)} escrowed the registrar has no withdrawable float at all.`);
        } else {
            const qid = nextQid();
            const s = await sendAndRead(ADMIN, toNano('0.1'),
                withdrawFeesBody(1n, ADMIN.address, qid), RegV4Op.withdrawFees, qid,
                'ESC-0 WithdrawFees(1 nanoton) — the positive control');
            console.log(`       ${describe(s.tx)}`);
            const skippedPayout = s.tx.found && s.tx.skippedActions !== null
                && s.tx.skippedActions > 0;
            assert('ESC-0', 'WithdrawFees(1 nanoton) succeeds (the 449 guard discriminates)',
                s.tx.found && s.tx.exit === 0,
                `exit ${s.tx.exit}. If this is also 449 then ESC-1/ESC-2 below prove nothing —\n` +
                `the handler would be refusing everything, not protecting escrow.\n` +
                `(WithdrawFees ignores its 'to' argument and always pays cfg.feeDestination, :2823.)`);
            if (skippedPayout) {
                say('ESC-0b', 'OBSERVATION: a 1-nanoton WithdrawFees is a SKIPPED action and the ' +
                              'attached value stays with the registrar', 'WARN',
                    `totalActions ${s.tx.totalActions}, skippedActions ${s.tx.skippedActions}, ` +
                    `out messages ${s.tx.out.length}.\n` +
                    `A 1-nanoton payout is below the forward fee, so the action cannot be performed;\n` +
                    `WithdrawFees sends with SEND_MODE_IGNORE_ERRORS (:2824), so it is dropped\n` +
                    `silently and the transaction still reports exit 0 with actionPhase.success true.\n` +
                    `The 0.1 TON this message carried is therefore KEPT, less gas.\n` +
                    `\n` +
                    `HARMLESS IN ITSELF — it is the admin's own money going to the admin's own\n` +
                    `contract, and no user path can trigger it. RECORDED because it is the SAME\n` +
                    `IGNORE_ERRORS-skip CLASS AS R16-1: an unaffordable value on an IGNORE_ERRORS\n` +
                    `send is not a failure, it is a silent non-event, and the only difference in\n` +
                    `R16-1's case is that the money belonged to a bidder. Any future escrow release\n` +
                    `added to this contract needs the :3571 clamp, not just IGNORE_ERRORS.\n` +
                    `This WARN is an observation, not a defect — it does not fail the run.`);
            }
        }

        // ESC-1 — one nanoton past what the getter sanctions, measured NOW.
        const freeForEsc1 = await freeBalance();
        console.log(`  freeBalance() re-read before ESC-1  ` +
                    `${freeForEsc1 === null ? '(unreadable)' : gram(freeForEsc1)}`);
        if (freeForEsc1 !== null && freeForEsc1 !== freeNow) {
            console.log(`     moved ${(freeForEsc1 - freeNow).toString()} nanoton since the block ` +
                        `above — ESC-0's attachment, less gas`);
        }
        if (freeForEsc1 === null) {
            say('ESC-1', 'WithdrawFees(freeBalance() + 1) -> 449', 'SKIP',
                'freeBalance() became unreadable before the amount could be built');
        } else {
            const qid = nextQid();
            const s = await sendAndRead(ADMIN, toNano('0.1'),
                withdrawFeesBody(freeForEsc1 + 1n, ADMIN.address, qid), RegV4Op.withdrawFees, qid,
                `ESC-1 WithdrawFees(freeBalance() + 1 = ${freeForEsc1 + 1n})`);
            console.log(`       ${describe(s.tx)}`);
            if (!s.tx.found) {
                say('ESC-1', 'WithdrawFees(freeBalance() + 1) -> 449', 'WARN',
                    `no transaction read (${s.tx.err}).`);
            } else {
                assert('ESC-1', 'WithdrawFees(freeBalance() + 1) -> 449 ERR_WITHDRAW_EXCEEDS_FREE',
                    s.tx.exit === ERR.WITHDRAW_EXCEEDS_FREE,
                    `exit ${s.tx.exit}, expected ${ERR.WITHDRAW_EXCEEDS_FREE}, amount ` +
                    `${freeForEsc1 + 1n}.\n` +
                    `V7-1's rule is that the getter and the handler compute the IDENTICAL number\n` +
                    `to the nanoton (freeBalanceOf, :1629) — the getter passes inboundValue 0 and\n` +
                    `the handler nets out its own message value, so they agree exactly. A pass at\n` +
                    `+1 is what proves the two have not drifted.\n` +
                    `\n` +
                    `AN EXIT 0 HERE IS ALMOST ALWAYS A STALE READ, NOT A CONTRACT BUG: any message\n` +
                    `the registrar KEEPS value from between the read and this send raises free\n` +
                    `balance under the assertion. The read above is taken immediately before the\n` +
                    `send for exactly that reason; if something else is talking to this registrar\n` +
                    `concurrently, that is the first thing to rule out.`);
            }
        }

        // ESC-2 — the escrow itself, re-measured NOW.
        //
        // The obvious probe, `WithdrawFees(<the escrowed amount>)`, is NOT a test of
        // the guard on a well-floated registrar: with 1067 GRAM free and 165 GRAM
        // escrowed, 165 GRAM is legitimately withdrawable revenue and exit 0 is
        // correct. The first live run skipped it for that reason and proved nothing.
        //
        // The amount that IS the escrow question is `freeBalance() + escrow` — the
        // whole balance less the reserve, i.e. exactly what an admin could take if
        // bidder escrow counted as revenue. It must be refused, and it is refused
        // BECAUSE of the escrow term and nothing else.
        //
        // The alternative the coordinator offered — drain free balance first, then
        // probe with the bare escrow figure — is deliberately NOT taken: it would
        // strip the registrar's float, and a thin float is the precondition for
        // R16-1's clamp. Phase 2 measures that clamp. Do not disarm the test the
        // suite exists to run.
        const freeForEsc2 = await freeBalance();
        const escForEsc2 = await escrow();
        console.log(`  freeBalance() re-read before ESC-2  ` +
                    `${freeForEsc2 === null ? '(unreadable)' : gram(freeForEsc2)}`);
        console.log(`  totalEscrowedBids() re-read         ${gram(escForEsc2)}`);
        if (freeForEsc2 === null || escForEsc2 <= 0n) {
            say('ESC-2', 'WithdrawFees(freeBalance() + escrow) -> 449', 'SKIP',
                `freeBalance() ${freeForEsc2} / escrow ${escForEsc2} — with no escrow there is\n` +
                `nothing for the guard to protect, so the probe would measure nothing.`);
        } else {
            const amount = freeForEsc2 + escForEsc2;
            const qid = nextQid();
            const s = await sendAndRead(ADMIN, toNano('0.1'),
                withdrawFeesBody(amount, ADMIN.address, qid), RegV4Op.withdrawFees, qid,
                `ESC-2 WithdrawFees(freeBalance() + escrow = ${amount})`);
            console.log(`       ${describe(s.tx)}`);
            if (!s.tx.found) {
                say('ESC-2', 'WithdrawFees(freeBalance() + escrow) -> 449', 'WARN',
                    `no transaction read (${s.tx.err}).`);
            } else {
                assert('ESC-2',
                    'WithdrawFees(freeBalance() + escrow) -> 449 — the escrow is what blocks it',
                    s.tx.exit === ERR.WITHDRAW_EXCEEDS_FREE,
                    `exit ${s.tx.exit}, expected ${ERR.WITHDRAW_EXCEEDS_FREE}, amount ${amount}\n` +
                    `(free ${freeForEsc2} + escrow ${escForEsc2}).\n` +
                    `That amount is the whole balance minus opsReserveWithCount — everything the\n` +
                    `admin could take if the bidders' money were revenue. It exceeds freeBalance()\n` +
                    `by EXACTLY the escrow, so a 449 here is attributable to the escrow term and to\n` +
                    `nothing else. The bidders' money sits in this contract's balance and is\n` +
                    `otherwise indistinguishable from fees.`);
            }
        }
    }

    // ESC-3 / ESC-4 — deliberately measured on the escNow / freeNow / balNow triple
    // sampled at the TOP of this section, before any WithdrawFees traffic. That is
    // one coherent snapshot of the same instant; re-reading them here would mix in
    // the value ESC-0/1/2 left behind and make the differential meaningless. The
    // opposite of the ESC-1 fix, and for the same reason: match the read to what
    // the assertion is about.
    if (freeBefore !== null && freeNow !== null) {
        const dEsc = escNow - escrowBefore;
        const dFree = freeNow - freeBefore;
        console.log(`  escrow moved   ${gram(dEsc)}`);
        console.log(`  freeBalance moved ${gram(dFree)}`);
        assert('ESC-3', 'freeBalance() did NOT rise with the escrowed bid',
            abs(dFree) < toNano('0.5'),
            `escrow +${dEsc}, freeBalance ${dFree >= 0n ? '+' : ''}${dFree}.\n` +
            `The lot already existed before the first bid, so the per-lot AUCTION_OPS_RESERVE\n` +
            `term did not change either — free balance should have moved only by the gas and\n` +
            `forward fees the outbid refunds cost the registrar. A rise anywhere near ${dEsc}\n` +
            `would mean escrow had become withdrawable float, which is R16-1's end state.`);
    } else {
        say('ESC-3', 'freeBalance() did NOT rise with the escrowed bid', 'SKIP',
            'freeBalance() was unreadable at one of the two sample points');
    }

    // ESC-4 — the reserve is at least the sum of its named parts.
    {
        const names = (await getInt('totalNames')) ?? 0n;
        const resolvers = (await getInt('resolverCount')) ?? 0n;
        let liveLots = 0n;
        for (const r of ROLE) if ((await readLot(LOTS[r].hash)).exists) liveLots += 1n;
        const floor = MIN_STORAGE
                    + resolvers * SYNC_VALUE * SYNC_RESERVE_TRANSFERS
                    + liveLots * AUCTION_OPS_RESERVE
                    + names * RENT_RESERVE_PER_NAME;
        const reserve = freeNow === null ? null : balNow - escNow - freeNow;
        console.log(`  reserve (balance - escrow - free)  ${reserve === null ? '?' : gram(reserve)}`);
        console.log(`  named parts (>= this)              ${gram(floor)}` +
                    `   [MIN_STORAGE + ${resolvers}*resolver + ${liveLots}*lot + ${names}*name]`);
        if (reserve === null) {
            say('ESC-4', 'freeBalance() excludes escrow AND the named reserves', 'SKIP',
                'freeBalance() unreadable');
        } else {
            assert('ESC-4', 'freeBalance() excludes escrow AND the named reserves',
                reserve >= floor,
                `reserve ${reserve} < the named parts ${floor}. opsReserveWithCount (:1608) is\n` +
                `MIN_STORAGE + resolvers*SYNC_VALUE*16 + lots*AUCTION_OPS_RESERVE +\n` +
                `names*RENT_RESERVE_PER_NAME. ">=" rather than "==" because this suite can only\n` +
                `count ITS OWN lots — another live lot on this deployment adds 0.5 GRAM.`);
        }
    }

    // ============================================ 5. R24-6b — THE BASECHAIN BID GUARD
    //
    // THIS SECTION IS INVERTED. It used to be "R16V-1 residual measurement": two
    // adjacent outbid cycles, one with a BASECHAIN leader and one with a
    // MASTERCHAIN leader, measuring what the missing guard cost the registrar.
    // R16V-1 is CLOSED and the measurement is no longer reachable — cycle A
    // required a masterchain wallet to BECOME `auc.highBidder`, and it cannot any
    // more.
    //
    // `emoji_registrar_v4.tolk:5520`, the FIRST guard in `PlaceBid`, ahead of even
    // the `auctions` dict read:
    //
    //     val (bidWc, _bidHash) = in.senderAddress.getWorkchainAndHash();
    //     if (bidWc != BASECHAIN) {
    //         refundAndStop(in.senderAddress, msg.queryId, ERR_BAD_PARTNER_WC);
    //         return;
    //     }
    //
    // The contract's own note gives the reasoning R16V-1 asked for and one thing
    // it did not: guarding the BID rather than the two sends is both cheaper and
    // STRICTER, because it keeps the invariant "an accepted bid is always
    // refundable at basechain cost" — so R16-1's balance clamp never has to absorb
    // a masterchain forward fee. Guarding only the sends would have broken F-3,
    // which exists precisely so that being outbid costs the bidder nothing.
    //
    // `refundAndStop`, not `throw`: PlaceBid is a permissionless PAID path and a
    // bid is the largest single payment in the system (>= 150 GRAM), so R8-12 /
    // R10-1 apply — the money goes back even from a bounce-stripping wallet. This
    // suite therefore asserts BOTH halves: refused, AND made whole.
    //
    // What is no longer measurable here, stated plainly rather than dropped: the
    // masterchain forward premium itself (~9-9.6M nanoton on every schedule this
    // suite has read). It was only ever observable by letting a masterchain wallet
    // hold the lot, which the guard now prevents by construction. That is the
    // correct outcome for the finding and the loss of the measurement is the proof.
    console.log('\n  ── 5. R24-6b — PlaceBid REFUSES A NON-BASECHAIN BIDDER (R16V-1, CLOSED) ──');
    console.log('  F-11 (referrer) and R7-17 (partner) already refused a non-basechain payout');
    console.log('  destination with ERR_BAD_PARTNER_WC 461. PlaceBid now does the same to the');
    console.log('  BID itself (:5520), which is stricter than guarding the two escrow releases:');
    console.log('  a bid that is never accepted can never need a masterchain-priced refund.');
    {
        need = await minNextBid(L.hash);
        if (need === null) {
            say('V1-1', 'R24-6b: a MASTERCHAIN bid is refused (461) and never becomes highBidder',
                'SKIP', 'minNextBid() unreadable');
            say('V1-2', 'the refused masterchain bidder was made WHOLE (refundAndStop, not throw)',
                'SKIP', 'minNextBid() unreadable');
        } else {
            const lotBefore = await readLot(L.hash);
            const mcBefore = await balanceOf(BM.address);
            const st = await bid(BM, need, `V1-1: ${BM.label} (MASTERCHAIN) bids ${need} — ` +
                                           `must be REFUSED 461 and refunded`);
            await sleep(3000);
            const mcAfter = await balanceOf(BM.address);
            const lotAfter = await readLot(L.hash);
            // The refund is a RejectedRefund, not an OutbidNotification, so
            // `outbidRefund()` is the wrong reader here — find the message by its
            // own opcode. `refundAndStop` (:2866) sends value 0 with
            // CARRY_ALL_REMAINING_MESSAGE_VALUE, so what comes back is the whole
            // arrival minus this transaction's gas and one forward fee.
            let refundVal = 0n, refundTo: Address | null = null;
            for (const o of st.tx.out) {
                if (o.op === OP_REJECTED_REFUND) { refundVal = o.value; refundTo = o.dest; }
            }
            const leaderUnchanged =
                lotAfter.ok && lotBefore.ok &&
                lotAfter.highBid === lotBefore.highBid &&
                ((lotAfter.highBidder === null && lotBefore.highBidder === null) ||
                 (lotAfter.highBidder !== null && lotBefore.highBidder !== null &&
                  lotAfter.highBidder.equals(lotBefore.highBidder)));

            console.log(`       highBidder ${short(lotBefore.highBidder)} -> ` +
                        `${short(lotAfter.highBidder)}   highBid ${lotBefore.highBid} -> ` +
                        `${lotAfter.highBid}`);
            console.log(`       RejectedRefund ${gram(refundVal)} -> ${short(refundTo)}   ` +
                        `(arrived ${st.arrived})`);
            console.log(`       ${BM.label}'s wallet delta ${gram(mcAfter - mcBefore)}`);

            if (!st.tx.found) {
                say('V1-1', 'R24-6b: a MASTERCHAIN bid is refused (461) and never becomes highBidder',
                    'WARN',
                    `no transaction read (${st.tx.err}). The lot's high bidder is\n` +
                    `${short(lotAfter.highBidder)} and was ${short(lotBefore.highBidder)} — that state\n` +
                    `assertion is the property that matters and it is readable above.`);
                say('V1-2', 'the refused masterchain bidder was made WHOLE (refundAndStop, not throw)',
                    'SKIP', 'no transaction read');
            } else {
                assert('V1-1',
                    'R24-6b: a MASTERCHAIN bid is refused (461) and never becomes highBidder',
                    st.reason === ERR.BAD_PARTNER_WC && !st.ok && leaderUnchanged,
                    `exit ${st.tx.exit}, RejectedRefund reason ${st.reason} (expected ` +
                    `${ERR.BAD_PARTNER_WC} ERR_BAD_PARTNER_WC),\n` +
                    `highBidder ${short(lotBefore.highBidder)} -> ${short(lotAfter.highBidder)}, ` +
                    `highBid ${lotBefore.highBid} -> ${lotAfter.highBid}.\n` +
                    `An ACCEPTED masterchain bid is R16V-1 re-opened, and worse than the original\n` +
                    `finding described: the guard is what keeps "an accepted bid is always\n` +
                    `refundable at basechain cost" true, so re-opening it puts a masterchain\n` +
                    `forward fee (~9-9.6M nanoton over basechain, on every schedule measured here)\n` +
                    `inside AUCTION_OPS_RESERVE, which was sized at ~100 basechain cycles per lot.`);
                // The other half. R8-12/R10-1's rule is that a refused PAID path
                // returns the money — and a bid is the largest single payment in
                // the system, so a masterchain bidder losing 150 GRAM to a guard
                // would be a far worse defect than the fee premium the guard exists
                // to prevent.
                const kept = st.arrived - refundVal;
                assert('V1-2', 'the refused masterchain bidder was made WHOLE (refundAndStop, ' +
                               'not throw)',
                    refundTo !== null && refundTo.equals(BM.address) && kept <= toNano('0.05'),
                    `the registrar kept ${gram(kept)} of a ${gram(st.arrived)} bid and sent ` +
                    `${gram(refundVal)}\nto ${short(refundTo)} (expected ${short(BM.address)}).\n` +
                    `refundAndStop (:2866) carries ALL remaining message value, so the only thing\n` +
                    `the registrar may keep is this transaction's gas plus one forward fee. If the\n` +
                    `whole bid stayed, the guard is a throw and this wallet does not set the bounce\n` +
                    `flag — which is the R8-12 failure mode, on the largest payment in the system.`);
            }
        }
    }

    // ================================================== 6. SettleAuction guards
    console.log('\n  ── 6. SettleAuction GUARDS ──');
    console.log('  Settle is PERMISSIONLESS (R10-1), so racing settlers are expected and every');
    console.log('  refusal REFUNDS rather than throws. Both of these are sent by a bidder, not');
    console.log('  by admin, which is the point.');
    {
        const before = await balanceOf(B3.address);
        const qid = nextQid();
        const s = await sendAndRead(B3, AUCTION_SETTLE_VALUE, settleAuctionBody(L.hash, qid),
            RegV4Op.settleAuction, qid, `SL-1 SettleAuction ${L.name} (window has NOT elapsed)`);
        console.log(`       ${describe(s.tx)}`);
        await sleep(3000);
        const after = await balanceOf(B3.address);
        const lot = await readLot(L.hash);
        console.log(`       ${B3.label} out ${gram(before - after)} of ${gram(AUCTION_SETTLE_VALUE)}`);
        if (!s.tx.found) {
            say('SL-1', 'SettleAuction before the window elapses -> 431 ERR_AUCTION_LIVE, refunded',
                'WARN', `no transaction read (${s.tx.err}); the lot is ` +
                `${lot.exists ? 'still live' : 'GONE — it settled early'}.`);
        } else {
            assert('SL-1', 'SettleAuction before the window elapses -> 431 ERR_AUCTION_LIVE, refunded',
                refusalReason(s.tx) === ERR.AUCTION_LIVE && lot.ok && lot.exists,
                `reason ${refusalReason(s.tx)} (expected ${ERR.AUCTION_LIVE}), lot exists ` +
                `${lot.exists}, exit ${s.tx.exit}.\n` +
                `The guard is 'auc.endsAt == 0 || auc.highBidder == null || nowTime < auc.endsAt'\n` +
                `(:3486). This lot has a bidder and a clock, so it is the third arm that fires:\n` +
                `endsAt ${ts(lot.endsAt)}, chain now ${ts(chainNow())}, ` +
                `${hms(lot.endsAt - chainNow())} to go.`);
        }
    }
    {
        // A name that has never been listed: the guards lot, now provably empty.
        const emptyHash = LOTS.guards.hash;
        const pre = await readLot(emptyHash);
        if (pre.exists) {
            say('SL-2', 'SettleAuction on a nonexistent lot -> 429 ERR_NO_AUCTION, refunded', 'SKIP',
                `${LOTS.guards.name} unexpectedly carries a lot, so it is not the "no such lot" case.`);
        } else {
            const before = await balanceOf(B3.address);
            const qid = nextQid();
            const s = await sendAndRead(B3, AUCTION_SETTLE_VALUE, settleAuctionBody(emptyHash, qid),
                RegV4Op.settleAuction, qid,
                `SL-2 SettleAuction ${LOTS.guards.name} (no such lot)`);
            console.log(`       ${describe(s.tx)}`);
            await sleep(3000);
            const after = await balanceOf(B3.address);
            console.log(`       ${B3.label} out ${gram(before - after)} of ${gram(AUCTION_SETTLE_VALUE)}`);
            if (!s.tx.found) {
                say('SL-2', 'SettleAuction on a nonexistent lot -> 429 ERR_NO_AUCTION, refunded',
                    'WARN', `no transaction read (${s.tx.err}).`);
            } else {
                assert('SL-2', 'SettleAuction on a nonexistent lot -> 429 ERR_NO_AUCTION, refunded',
                    refusalReason(s.tx) === ERR.NO_AUCTION,
                    `reason ${refusalReason(s.tx)} (expected ${ERR.NO_AUCTION}), exit ${s.tx.exit}.\n` +
                    `This is the shape a LOSING settler in a race sees, which is why it refunds.`);
            }
        }
    }

    // ================================================== 7. CancelAuction, continued
    console.log('\n  ── 7. CancelAuction — THE BID IS NEVER STRANDED ──');
    // CA-2 — the invariant. The ladder lot holds a real bid.
    {
        const escBefore = await escrow();
        const qid = nextQid();
        const s = await sendAndRead(ADMIN, toNano('0.1'), cancelAuctionBody(L.hash, qid),
            RegV4Op.cancelAuction, qid, `CA-2 CancelAuction ${L.name} — it HOLDS A BID`);
        console.log(`       ${describe(s.tx)}`);
        const lot = await readLot(L.hash);
        const escAfter = await escrow();
        if (!s.tx.found) {
            say('CA-2', 'CancelAuction on a lot that HOLDS A BID is refused (F-1b / V7-16)', 'WARN',
                `no transaction read (${s.tx.err}); the lot is ` +
                `${lot.exists ? 'still there' : 'GONE — THE BID WAS STRANDED'}, escrow ` +
                `${escBefore} -> ${escAfter}.`);
        } else {
            assert('CA-2', 'CancelAuction on a lot that HOLDS A BID -> 431, the lot survives',
                s.tx.exit === ERR.AUCTION_LIVE && lot.ok && lot.exists
                    && lot.highBidder !== null && escAfter === escBefore,
                `exit ${s.tx.exit} (expected ${ERR.AUCTION_LIVE}), lot exists ${lot.exists}, ` +
                `highBidder ${short(lot.highBidder)}, escrow ${escBefore} -> ${escAfter}.\n` +
                `THIS IS THE INVARIANT THE WHOLE SETTLE DESIGN RESTS ON. "assert(auc.highBidder\n` +
                `== null) throw ERR_AUCTION_LIVE // never strand a bidder" (:3612). It is also\n` +
                `why SettleAuction cannot be made to require a fresh attestation (:3513-3517):\n` +
                `if settle could be blocked and cancel refuses a bid lot, NO op could release\n` +
                `the escrow, and >=150 GRAM would sit here forever.`);
        }
    }
    // CA-3 — an unbid lot can be pulled.
    {
        const lotBefore = await readLot(C.hash);
        if (!lotBefore.ok || !lotBefore.exists || lotBefore.highBidder !== null) {
            say('CA-3', 'CancelAuction on an UNBID lot succeeds and the lot is gone', 'SKIP',
                `${C.name} is not an unbid lot right now (exists=${lotBefore.exists}, ` +
                `highBidder=${short(lotBefore.highBidder)}).`);
        } else {
            const qid = nextQid();
            const s = await sendAndRead(ADMIN, toNano('0.1'), cancelAuctionBody(C.hash, qid),
                RegV4Op.cancelAuction, qid, `CA-3 CancelAuction ${C.name} — unbid`);
            console.log(`       ${describe(s.tx)}`);
            const gone = await until(`the ${C.name} lot to disappear`,
                                     () => readLot(C.hash), v => v.ok && !v.exists, 20, 2500);
            const avail = await getBool('isAvailable', [intArg(C.hash)]);
            assert('CA-3', 'CancelAuction on an UNBID lot succeeds and the lot is gone',
                gone.hit && (s.tx.found ? s.tx.exit === 0 : true) && avail === true,
                `exit ${s.tx.exit}, hasAuction ${gone.last?.exists}, isAvailable ${avail}.\n` +
                `isAvailable must flip back to true: R14-AVAIL (:4115) made that getter read the\n` +
                `auctions map, so a delisted single becomes publicly visible as free again.`);
        }
    }

    // ================================================== 8. the phase-2 lots
    console.log('\n  ── 8. LOTS FOR PHASE 2 ──');
    console.log('  Two more lots, each with one bid, left live for --settle. The ladder lot');
    console.log('  goes with them: settling it is what lets phase 2 assert totalEscrowedBids()');
    console.log('  returns to exactly 0.');

    interface Persisted {
        role: string; name: string; nameHash: string; emojiCount: number; numYears: number;
        bidderWalletId: number; bidderWorkchain: number; bidderAddress: string;
        hammer: string; endsAt: number; startBid: string;
    }
    const persisted: Persisted[] = [];

    async function listAndBid(role: Role, who: Actor): Promise<void> {
        const P = LOTS[role];
        const qid = nextQid();
        const s = await sendAndRead(ADMIN, START_VALUE,
            auctionBody({ name: P.name, nameHash: P.hash, emojiCount: 1, numYears: 1,
                          startBid: MIN_AUCTION_START_BID, duration: DURATION, queryId: qid }),
            RegV4Op.startAuction, qid, `StartAuction ${P.name} (phase-2 ${role} lot)`);
        console.log(`       ${describe(s.tx)}`);
        const live = await until(`the ${P.name} lot to appear`,
                                 () => readLot(P.hash), v => v.ok && v.exists, 20, 2500);
        if (!live.hit) {
            say(role === 'settle' ? 'LOT-1' : 'LOT-2',
                `the phase-2 ${role} lot is listed and bid`, 'FAIL',
                `StartAuction did not create the lot. ${describe(s.tx)}`);
            return;
        }
        if (!await ensureFunded(who, MIN_AUCTION_START_BID + toNano('5'))) {
            say(role === 'settle' ? 'LOT-1' : 'LOT-2',
                `the phase-2 ${role} lot is listed and bid`, 'FAIL',
                `${who.label} could not be funded to place the 150 GRAM opening bid.`);
            return;
        }
        const bq = nextQid();
        const b = await sendAndRead(who, MIN_AUCTION_START_BID - VALUE_ADJ,
            placeBidBody(P.hash, bq), RegV4Op.placeBid, bq,
            `${who.label} opens ${P.name} at ${fromNano(MIN_AUCTION_START_BID)} TON`);
        console.log(`       ${describe(b.tx)}`);
        const landed = await until(`${who.label}'s bid on ${P.name} to register`,
            () => readLot(P.hash),
            v => v.ok && v.highBidder !== null && v.highBidder.equals(who.address), 20, 2500);
        assert(role === 'settle' ? 'LOT-1' : 'LOT-2',
            `the phase-2 ${role} lot is listed, bid, and its clock started`,
            landed.hit && landed.last.highBid === MIN_AUCTION_START_BID && landed.last.endsAt > 0,
            `highBidder ${short(landed.last?.highBidder ?? null)}, highBid ${landed.last?.highBid}, ` +
            `endsAt ${landed.last?.endsAt}. ${describe(b.tx)}`);
        if (landed.hit) {
            persisted.push({
                role, name: P.name, nameHash: hex(P.hash), emojiCount: 1, numYears: 1,
                bidderWalletId: who.walletId!, bidderWorkchain: who.workchain,
                bidderAddress: eq(who.address),
                hammer: landed.last.highBid.toString(), endsAt: landed.last.endsAt,
                startBid: landed.last.startBid.toString(),
            });
        }
    }

    await listAndBid('settle', B1);
    await listAndBid('clamp', B2);

    // The ladder lot as it now stands, so phase 2 can drain it too.
    {
        const lot = await readLot(L.hash);
        if (lot.ok && lot.exists && lot.highBidder !== null) {
            const leader = ALL_BIDDERS.find(a => a.address.equals(lot.highBidder!));
            if (!leader) {
                console.log(`  ⚠ the ladder lot's leader ${eq(lot.highBidder)} is none of this`);
                console.log('    script\'s wallets — it will still be settled in phase 2, but the');
                console.log('    winner\'s wallet delta cannot be measured.');
            }
            persisted.unshift({
                role: 'ladder', name: L.name, nameHash: hex(L.hash), emojiCount: 1, numYears: 1,
                bidderWalletId: leader?.walletId ?? -1, bidderWorkchain: leader?.workchain ?? 0,
                bidderAddress: eq(lot.highBidder), hammer: lot.highBid.toString(),
                endsAt: lot.endsAt, startBid: lot.startBid.toString(),
            });
        }
    }

    // ================================================== 9. persist
    const state = {
        schema: 'emoji-ns/r16-auction-state/1',
        writtenAt: new Date().toISOString(),
        endpoint: BASE,
        registrar: eq(REGISTRAR),
        collection: COLLECTION ? eq(COLLECTION) : null,
        walletVersion: process.env.WALLET_VERSION ?? 'v4',
        adminAddress: eq(ADMIN.address),
        /** The policy every lot below was LISTED under. Phase 2's R16-1 check moves
         *  it away from this value on purpose, then restores it. */
        policyHash: hex(POLICY_HASH),
        policyLocked: POLICY_LOCKED,
        clockSkewAtWrite: CLOCK_SKEW,
        duration: DURATION,
        lots: persisted,
        /** Earliest chain time at which every lot above can be settled. */
        runnableAt: persisted.reduce((m, l) => Math.max(m, l.endsAt), 0),
    };
    try {
        writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
        say('LOT-3', `phase-2 state written to ${STATE_FILE}`, persisted.length ? 'PASS' : 'FAIL',
            persisted.length ? '' : 'no lot survived to be persisted — phase 2 has nothing to do');
    } catch (e: any) {
        say('LOT-3', `phase-2 state written to ${STATE_FILE}`, 'FAIL',
            `could not write it — ${e?.message ?? e}`);
    }

    console.log('\n  ══ PHASE 2 ══');
    if (!persisted.length) {
        console.log('  Nothing was left live, so there is nothing to settle.');
    } else {
        console.log(`  ${persisted.length} lot(s) left live:`);
        for (const l of persisted)
            console.log(`    ${l.name}  ${l.role.padEnd(7)} hammer ${fromNano(BigInt(l.hammer))} TON ` +
                        `-> ${l.bidderAddress}`);
        const runnable = state.runnableAt;
        const waitS = runnable - chainNow();
        // Convert the CHAIN's endsAt back to this host's wall clock before printing.
        const wallRunnable = runnable - CLOCK_SKEW;
        console.log('');
        console.log(`  earliest settle (chain time)  ${ts(runnable)}`);
        console.log(`  earliest settle (this host)   ${new Date(wallRunnable * 1000).toISOString()}`);
        console.log(`                                ${new Date(wallRunnable * 1000).toString()}`);
        console.log(`  that is ${hms(Math.max(0, waitS))} from now.`);
        console.log('');
        console.log('  Then run, from this same directory and with the SAME mnemonic:');
        console.log('');
        console.log('      MNEMONIC="…24 words…" npx tsx scripts/r16-auction-checks.ts --settle');
        console.log('');
        console.log('  It re-reads every lot\'s endsAt off the chain and refuses politely, with');
        console.log('  the seconds remaining, if it is early. Nothing between now and then can');
        console.log('  release the escrow: CancelAuction refuses a bid lot by design (CA-2).');
    }
}

// ============================================================ PHASE 2
async function phase2(): Promise<void> {
    console.log('\n  ── P2-0. THE HANDOFF ──');
    if (!existsSync(STATE_FILE))
        die(`${STATE_FILE} not found. Phase 2 resumes lots that phase 1 created, so run\n` +
            `    phase 1 first:\n\n` +
            `        MNEMONIC="…" npx tsx scripts/r16-auction-checks.ts\n\n` +
            `    (or point STATE at the file a previous phase 1 wrote.)`);
    let S: any;
    try { S = JSON.parse(readFileSync(STATE_FILE, 'utf8')); }
    catch (e: any) { die(`${STATE_FILE} is not valid JSON — ${e?.message ?? e}`); }
    if (S.schema !== 'emoji-ns/r16-auction-state/1')
        console.log(`  ⚠ ${STATE_FILE} has schema "${S.schema}", not ` +
                    `"emoji-ns/r16-auction-state/1" — reading it anyway.`);
    if (S.registrar !== eq(REGISTRAR))
        die(`${STATE_FILE} was written against registrar\n        ${S.registrar}\n` +
            `    but ${DEP} names\n        ${eq(REGISTRAR)}\n\n` +
            `    Those are different deployments; the lots in the state file do not exist here.`);
    if (S.endpoint && S.endpoint !== BASE)
        console.log(`  ⚠ the state file was written against ${S.endpoint}, this run uses ${BASE}`);
    if (S.adminAddress && S.adminAddress !== eq(ADMIN.address))
        die(`${STATE_FILE} was written by admin ${S.adminAddress}, but this MNEMONIC derives\n` +
            `    ${eq(ADMIN.address)}. SetNormalizationPolicy is admin-only, so the R16-1 check\n` +
            `    cannot run from the wrong key.`);

    console.log(`  written    ${S.writtenAt}`);
    console.log(`  lots       ${(S.lots ?? []).length}`);
    console.log(`  policy at listing  ${S.policyHash}`);

    interface Lot {
        role: string; name: string; hash: bigint; hammer: bigint; endsAt: number;
        winner: Address | null; winnerActor: Actor | null; numYears: number;
    }
    const lots: Lot[] = [];
    for (const l of (S.lots ?? [])) {
        let hash: bigint, winner: Address | null = null;
        try { hash = BigInt(l.nameHash); }
        catch { console.log(`  ⚠ skipping a lot with an unparseable nameHash: ${l.nameHash}`); continue; }
        try { winner = Address.parse(l.bidderAddress); } catch { winner = null; }
        const actor = BY_WALLET_ID.get(l.bidderWalletId) ?? null;
        if (actor && winner && !actor.address.equals(winner))
            die(`the state file says lot ${l.name}'s bidder is ${l.bidderAddress}, but walletId\n` +
                `    ${l.bidderWalletId} re-derives to ${eq(actor.address)} from THIS mnemonic.\n` +
                `    Phase 2 must run with the same MNEMONIC and the same *_WALLET_ID values.`);
        lots.push({
            role: l.role, name: l.name, hash, hammer: BigInt(l.hammer), endsAt: l.endsAt,
            winner, winnerActor: actor, numYears: l.numYears ?? 1,
        });
    }
    if (!lots.length) die(`${STATE_FILE} lists no lots.`);

    // ---- the state file is a hint; the CHAIN is the authority ----------------
    console.log('\n  lot state, read from the chain');
    const live: Lot[] = [];
    const alreadyGone: Lot[] = [];
    let earliest = 0;
    for (const l of lots) {
        const v = await readLot(l.hash);
        if (!v.ok) die(`cannot read auctionOf(${hex(l.hash)}) — ${v.err}`);
        if (!v.exists) {
            const reg = await isRegistered(l.hash);
            const owner = reg ? await ownerOf(l.hash) : null;
            console.log(`    ${l.name}  ${l.role.padEnd(7)} NO LOT` +
                        (reg ? `  (registered to ${short(owner)})` : '  (and not registered)'));
            alreadyGone.push(l);
            continue;
        }
        // Trust the chain's endsAt and highBid, not the file's.
        l.endsAt = v.endsAt;
        l.hammer = v.highBid;
        if (v.highBidder) l.winner = v.highBidder;
        earliest = Math.max(earliest, v.endsAt);
        console.log(`    ${l.name}  ${l.role.padEnd(7)} LIVE  high ${fromNano(v.highBid)} TON ` +
                    `-> ${short(v.highBidder)}  ends ${ts(v.endsAt)}`);
        live.push(l);
    }

    if (!live.length) {
        console.log('\n  Every persisted lot is already gone — a previous --settle run finished.');
        say('P2-0', 'the persisted lots are settled', 'SKIP',
            `Nothing left to do. Run phase 1 again for a fresh set:\n` +
            `    MNEMONIC="…" npx tsx scripts/r16-auction-checks.ts 🐳 🐬 🦩 🦚 🦜`);
        return;
    }

    const now = chainNow();
    const early = live.filter(l => now < l.endsAt);
    if (early.length) {
        console.log('\n  ── TOO EARLY ──');
        console.log('  SettleAuction refunds 431 ERR_AUCTION_LIVE while nowTime < auc.endsAt');
        console.log('  (:3486), and MyLocalTon has no clock control. Nothing to do but wait.');
        console.log('');
        for (const l of early) {
            const left = l.endsAt - now;
            console.log(`    ${l.name}  ${l.role.padEnd(7)} ${left} seconds to go  (${hms(left)})`);
            console.log(`             ends ${ts(l.endsAt)}   (this host: ` +
                        `${new Date((l.endsAt - CLOCK_SKEW) * 1000).toISOString()})`);
        }
        const worst = Math.max(...early.map(l => l.endsAt)) - now;
        console.log('');
        console.log(`  Come back in ${hms(worst)} and run the same command again:`);
        console.log('');
        console.log('      MNEMONIC="…24 words…" npx tsx scripts/r16-auction-checks.ts --settle');
        console.log('');
        console.log(`  (chain time ${now}, ${CLOCK_SOURCE}; skew vs this host ${CLOCK_SKEW}s.)`);
        say('P2-0', 'every persisted lot\'s window has elapsed', 'SKIP',
            `${early.length} lot(s) are still live; the longest has ${hms(worst)} to run.`);
        return;
    }
    say('P2-0', 'every persisted lot\'s window has elapsed', 'PASS');

    if (!await ensureFunded(ADMIN, toNano('10')))
        die('the admin wallet could not be funded; SetNormalizationPolicy and the settles need it.');
    if (!await ensureFunded(B3, toNano('5')))
        console.log('  ⚠ bidder 3 could not be topped up; the permissionless settles fall back to admin.');
    const settler = (await balanceOf(B3.address)) > toNano('2') ? B3 : ADMIN;
    console.log(`  settler     ${settler.label}  ${eq(settler.address)}` +
                (settler === B3 ? '   (NOT the winner and NOT the admin — settle is permissionless)' : ''));

    const byRole = (r: string) => live.find(l => l.role === r) ?? null;
    const ladder = byRole('ladder');
    const lotA = byRole('settle') ?? live.find(l => l !== ladder) ?? null;
    const lotB = byRole('clamp') ?? live.find(l => l !== ladder && l !== lotA) ?? null;

    // ---- a shared settle routine --------------------------------------------
    interface SettleOut { tx: TxView; winnerDelta: bigint; escrowAfter: bigint; gone: boolean }
    async function settle(l: Lot, value: bigint, note: string): Promise<SettleOut> {
        const wBefore = l.winner ? await balanceOf(l.winner) : 0n;
        const qid = nextQid();
        const s = await sendAndRead(settler, value, settleAuctionBody(l.hash, qid),
                                    RegV4Op.settleAuction, qid, note);
        console.log(`       ${describe(s.tx)}`);
        const gone = await until(`the ${l.name} lot to clear`,
                                 () => readLot(l.hash), v => v.ok && !v.exists, 20, 2500);
        await sleep(4000);
        const wAfter = l.winner ? await balanceOf(l.winner) : 0n;
        return {
            tx: s.tx, winnerDelta: wAfter - wBefore, escrowAfter: await escrow(),
            gone: gone.hit,
        };
    }

    // ================================================== P2-1. drain the ladder lot
    if (ladder) {
        console.log('\n  ── P2-1. THE LADDER LOT ──');
        console.log('  Settled first and with headroom, so that the 0.05 GRAM FLOOR check below');
        console.log('  is measured on its own and totalEscrowedBids() can be pinned to 0 at the end.');
        const r = await settle(ladder, toNano('0.3'), `P2-1 SettleAuction ${ladder.name}`);
        const owner = await ownerOf(ladder.hash);
        assert('P2-1', 'the ladder lot settles and its escrow leaves the contract',
            r.gone && (r.tx.found ? r.tx.exit === 0 : true)
                && owner !== null && ladder.winner !== null && owner.equals(ladder.winner),
            `lot gone ${r.gone}, exit ${r.tx.exit}, ownerOf ${short(owner)} ` +
            `(expected the leader ${short(ladder.winner)}).`);
    }

    // ================================================== P2-2. the 0.05 GRAM floor
    if (!lotA) {
        for (const id of ['P2-2', 'P2-3', 'P2-4', 'P2-5'])
            say(id, 'settlement at the documented floor', 'SKIP', 'no settle lot in the state file');
    } else {
        console.log('\n  ── P2-2. SETTLEMENT AT THE DOCUMENTED 0.05 GRAM FLOOR ──');
        console.log('  V7-16 keeps this floor deliberately: "anyone can settle for 0.05 GRAM" is a');
        console.log('  published interface that can never be raised after launch (:3491). What');
        console.log('  made settle unreachable was the UNBOUNDED resolver set, not the floor —');
        console.log(`  MAX_RESOLVERS is 3 now, and resolverCount() reads ${await getInt('resolverCount')}.`);
        const escBefore = await escrow();
        let r = await settle(lotA, AUCTION_SETTLE_VALUE,
                             `P2-2 SettleAuction ${lotA.name} at EXACTLY ${AUCTION_SETTLE_VALUE} nanoton`);
        let floorOk = r.gone && (r.tx.found ? r.tx.exit === 0 : true);
        assert('P2-2', 'a lot settles at exactly AUCTION_SETTLE_VALUE (0.05 GRAM), skippedActions 0',
            floorOk && (r.tx.skippedActions === null || r.tx.skippedActions === 0),
            `lot gone ${r.gone}, exit ${r.tx.exit}, aborted ${r.tx.aborted}, ` +
            `actionSuccess ${r.tx.actionSuccess}, skippedActions ${r.tx.skippedActions}.\n` +
            (r.tx.exit === -14
                ? `EXIT -14 IS OUT OF GAS: this node's gas price makes 0.05 GRAM buy fewer than the\n` +
                  `~42,150 gas a settle costs. That is a real result — the floor is a PUBLISHED\n` +
                  `interface and cannot be raised — but it is a property of the node's fee config\n` +
                  `as much as of the contract. Compare param 20/21 against mainnet's.`
                : `refusalReason ${refusalReason(r.tx)} (429 no lot, 431 not ended, 406 under the\n` +
                  `floor). 406 with EXACTLY the floor value would mean the message value was\n` +
                  `docked in flight — see BID-0.`));
        if (!floorOk) {
            console.log('       recovering: re-settling with headroom so the escrow is released');
            r = await settle(lotA, toNano('0.3'), `P2-2r SettleAuction ${lotA.name} (recovery)`);
            floorOk = r.gone;
        }

        const owner = await ownerOf(lotA.hash);
        const expiry = await getInt('expiryOf', [intArg(lotA.hash)]);
        assert('P2-3', 'the winner owns the name, with a term the lot paid for',
            owner !== null && lotA.winner !== null && owner.equals(lotA.winner)
                && expiry !== null && Math.abs(Number(expiry) - (chainNow() + lotA.numYears * YEAR)) < 3600,
            `ownerOf ${short(owner)} (expected ${short(lotA.winner)}), expiryOf ` +
            `${expiry === null ? '?' : ts(Number(expiry))}, expected about ` +
            `${ts(chainNow() + lotA.numYears * YEAR)}.\n` +
            `SettleAuction writes expiry = nowTime + auc.numYears * YEAR (:3587) — the term is\n` +
            `measured from the HAMMER, not from the listing.`);
        console.log(`       winner's wallet delta across the settle: ${gram(r.winnerDelta)}` +
                    `  (a hammer is not refunded — the money becomes revenue)`);
        assert('P2-3b', 'the winner is NOT refunded on an honest settle',
            r.winnerDelta < toNano('1'),
            `the winner's balance moved by ${gram(r.winnerDelta)}. On an honest settle the escrow\n` +
            `becomes revenue (minus any partner cut) and nothing goes back to the buyer. A delta\n` +
            `near the hammer means settle took the F-1b / policy ABORT branch instead (:3547).`);
        assert('P2-2c', 'the escrow this lot held has left totalEscrowedBids()',
            r.escrowAfter === escBefore - lotA.hammer,
            `escrow ${escBefore} -> ${r.escrowAfter}, expected -${lotA.hammer}.`);

        // The NFT.
        if (!COLLECTION) {
            say('P2-4', 'the NFT item minted to the winner', 'SKIP',
                'the registrar has no nftCollection, so issueName never called sendMint (:1481)');
        } else if (!existsSync('build/emoji_nft_item.boc.b64')) {
            say('P2-4', 'the NFT item minted to the winner', 'SKIP',
                'build/emoji_nft_item.boc.b64 is missing, so the item ADDRESS cannot be derived.\n' +
                'Run: npm run build   (the address is a function of the item CODE)');
        } else {
            let ITEM: Address | null = null;
            try {
                const code = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8'));
                ITEM = itemAddress(code, lotA.hash, COLLECTION);
            } catch (e: any) {
                console.log(`       ⚠ could not derive the item address — ${e?.message ?? e}`);
            }
            if (!ITEM) {
                say('P2-4', 'the NFT item minted to the winner', 'SKIP',
                    'the item address could not be derived from build/emoji_nft_item.boc.b64');
            } else {
                console.log(`       item ${eq(ITEM)}`);
                const got = await until('the item to be minted to the winner', async () => {
                    const d = await gm(ITEM!, 'get_name_data');
                    if (!d.ok) return null;
                    try { d.stack!.readBigNumber(); return d.stack!.readAddressOpt(); }
                    catch { return null; }
                }, v => v !== null && lotA.winner !== null && v.equals(lotA.winner), 30, 3000);
                assert('P2-4', 'the NFT item minted to the winner',
                    got.hit,
                    `item owner ${short(got.last ?? null)}, expected ${short(lotA.winner)}.\n` +
                    `settle -> issueName -> sendMint (MINT_VALUE 0.08 GRAM, PAY_FEES_SEPARATELY,\n` +
                    `:1712) -> collection -> item. That hop is NoBounce and unacknowledged, so if\n` +
                    `it failed the registry still shows the winner. AdoptItem is the repair.`);
            }
        }

        // P2-5 — settling a lot that is gone.
        {
            const qid = nextQid();
            const s = await sendAndRead(settler, AUCTION_SETTLE_VALUE,
                settleAuctionBody(lotA.hash, qid), RegV4Op.settleAuction, qid,
                `P2-5 SettleAuction ${lotA.name} AGAIN (the lot is gone)`);
            console.log(`       ${describe(s.tx)}`);
            if (!s.tx.found) {
                say('P2-5', 'settling the same lot again -> 429 ERR_NO_AUCTION, refunded', 'WARN',
                    `no transaction read (${s.tx.err}).`);
            } else {
                assert('P2-5', 'settling the same lot again -> 429 ERR_NO_AUCTION, refunded',
                    refusalReason(s.tx) === ERR.NO_AUCTION,
                    `reason ${refusalReason(s.tx)} (expected ${ERR.NO_AUCTION}), exit ${s.tx.exit}.\n` +
                    `This is the losing settler in a race, and it must get its money back.`);
            }
        }
    }

    // ================================================== P2-6. THE R16-1 CLAMP
    console.log('\n  ── P2-6. THE POLICY-ABORT BRANCH IS GONE (R24-2 / R24-7) ──');
    console.log('  THIS SECTION WAS INVERTED. It used to assert R14-5 behaviour: a lot bound to');
    console.log('  the policy it was LISTED under, and a settle under a MOVED policy refusing to');
    console.log('  mint and refunding the winner in full (R16-1 was that this refund had no');
    console.log('  `spare` clamp — measured 1,720.109967782 GRAM owed, 0 received).');
    console.log('');
    console.log('  R24-2 DELETED that comparison. Its reason is the one that matters: the branch');
    console.log('  was only ever reachable WITH A BIDDER\'S MONEY ALREADY CUSTODIED, which made it');
    console.log('  an admin primitive for voiding a won auction — move the policy, and any lot the');
    console.log('  admin disliked stopped minting. R24-7 then deleted the now-orphaned `policyHash`');
    console.log('  field from the Auction struct, because 256 unread inline bits in a DICT VALUE');
    console.log('  are what overflowed the 1023-bit leaf on a large-startBid lot (registrar :975).');
    console.log('');
    console.log('  So there is no abort branch left to measure, and the property under test is now');
    console.log('  the opposite one: MOVING THE POLICY DOES NOT VOID A WON AUCTION. The hammer');
    console.log('  still falls, the winner still gets the name, and nobody\'s custodied bid becomes');
    console.log('  an admin decision. A PASS below means the R24-2 removal holds.');

    if (!lotB) {
        for (const id of ['P2-6', 'P2-7'])
            say(id, 'R16-1 clamp under a moved normalization policy', 'SKIP',
                'no clamp lot in the state file');
    } else if (POLICY_LOCKED) {
        for (const id of ['P2-6', 'P2-7'])
            say(id, 'R16-1 clamp under a moved normalization policy', 'SKIP',
                'normalizationPolicy() reports LOCKED — SetNormalizationPolicy would throw 438\n' +
                'ERR_POLICY_LOCKED (:3746). The abort branch is unreachable on this deployment,\n' +
                'which is exactly what LockNormalizationPolicy is for.');
    } else {
        const original = POLICY_HASH;
        const moved = original ^ 0x99n;
        console.log(`  moving the policy  ${hex(original)}`);
        console.log(`                 ->  ${hex(moved)}`);
        const pq = nextQid();
        const ps = await sendAndRead(ADMIN, toNano('0.2'), setNormalizationPolicyBody(moved, pq),
            RegV4Op.setNormalizationPolicy, pq, 'P2-6 SetNormalizationPolicy (to a DIFFERENT hash)');
        console.log(`       ${describe(ps.tx)}`);
        const nowPol = await gm(REGISTRAR, 'normalizationPolicy');
        let landed = 0n;
        if (nowPol.ok) { try { landed = nowPol.stack!.readBigNumber(); } catch { /* 0 */ } }
        if (landed !== moved) {
            say('P2-6', 'R16-1: the winner is refunded IN FULL when settle aborts on policy', 'SKIP',
                `SetNormalizationPolicy did not land (policy is ${hex(landed)}, wanted ` +
                `${hex(moved)}, exit ${ps.tx.exit}).\n` +
                `Without the policy move, settling this lot would MINT and the R16-1 branch would\n` +
                `never be reached — so this is a skip, not a pass.`);
            say('P2-7', 'the aborted lot is gone and its name is NOT registered', 'SKIP',
                'the policy never moved');
        } else {
            // R24-7: `auctionPolicyHash(lot)` was read and printed here. R24-2
            // orphaned the field (the settle-time policy compare is gone) and
            // R24-7 deleted it — 256 unread inline bits in a dict value are what
            // overflowed the 1023-bit leaf on a large-`startBid` lot. The live
            // policy is what an operator can still see, and it is the value this
            // section actually moved.
            console.log(`       normalizationPolicy() = ${hex(landed)}  ` +
                        `(the LIVE policy; lots no longer snapshot one — R24-7)`);
            const escBefore = await escrow();
            const r = await settle(lotB, toNano('0.3'),
                `P2-6 SettleAuction ${lotB.name} under a MOVED policy`);
            const owner = await ownerOf(lotB.hash);
            const registered = await isRegistered(lotB.hash);

            console.log('');
            console.log(`       R24-2 — THE HAMMER FALLS ANYWAY, TO THE NANOTON`);
            console.log(`         hammer               ${gram(lotB.hammer)}  (becomes revenue, not a refund)`);
            console.log(`         winner wallet delta  ${gram(r.winnerDelta)}  (expected ~0)`);
            console.log(`         tolerance            ${recipientNoiseWhy()}`);
            console.log(`         totalActions         ${r.tx.totalActions}`);
            console.log(`         skippedActions       ${r.tx.skippedActions}`);
            console.log(`         actionPhase.success  ${r.tx.actionSuccess}`);
            console.log(`         exit / aborted       ${r.tx.exit} / ${r.tx.aborted}`);
            console.log('');

            // Same node-derived tolerance as BID-5b, and for the same reason: the
            // winner's own recv_internal gas comes out of what lands, and that is a
            // property of the node's gas price, not of the refund. See the note
            // there. R16-1's failure mode is the winner receiving ZERO, so this
            // tolerance is nowhere near wide enough to hide it.
            const NOISE = recipientNoise();
            const notRefunded = abs(r.winnerDelta) <= NOISE;
            if (!r.tx.found) {
                say('P2-6', 'R24-2: a moved policy does NOT void a won auction',
                    notRefunded ? 'WARN' : 'FAIL',
                    `THE ACTION PHASE COULD NOT BE READ over this HTTP API (${r.tx.err}), so\n` +
                    `skippedActions is unknown and this falls back to the winner's wallet delta.\n` +
                    `winner delta ${gram(r.winnerDelta)} — ` +
                    `${notRefunded ? 'NOT refunded, which is correct: the hammer fell' :
                       'REFUNDED, which would mean the R14-5 abort branch is back'}.\n` +
                    `To read skippedActions directly the endpoint must serve getTransactions with\n` +
                    `the transaction BOC (ton-http-api does; some proxies strip it).`);
            } else {
                assert('P2-6', 'R24-2: a moved policy does NOT void a won auction',
                    notRefunded && r.tx.skippedActions === 0 && r.tx.exit === 0,
                    `winner delta ${r.winnerDelta} (expected ~0, tolerance ${NOISE}), skippedActions ` +
                    `${r.tx.skippedActions}, exit ${r.tx.exit}, actionSuccess ${r.tx.actionSuccess}.\n` +
                    `A REFUND HERE WOULD MEAN THE R14-5 ABORT BRANCH IS BACK, and with it the\n` +
                    `admin primitive R24-2 removed: move the policy, and any won lot the admin\n` +
                    `dislikes stops minting while the bidder's money is already custodied.\n` +
                    `skippedActions == 1 with exit 0 would be the old R16-1 shape — the send\n` +
                    `dropped, the lot deleted, escrow indistinguishable from revenue.`);
            }
            assert('P2-7', 'the lot cleared, and the winner OWNS the name despite the moved policy',
                r.gone && registered === true && owner !== null
                    && r.escrowAfter === escBefore - lotB.hammer,
                `lot gone ${r.gone}, isRegistered ${registered}, ownerOf ${short(owner)}, ` +
                `escrow ${escBefore} -> ${r.escrowAfter} (expected -${lotB.hammer}).\n` +
                `Since R24-2 the settle carries no policy comparison and R24-7 removed the field\n` +
                `it compared against (registrar :975), so the hammer mints exactly as it would\n` +
                `have under the original policy. isRegistered === false here would mean the\n` +
                `bidder paid and got nothing — the failure mode the removal exists to prevent.\n` +
                `NOTE the name is bound to the lot's OWN snapshotted \`label\` (R20-7), not to a\n` +
                `caller-supplied one, so a permissionless settle still cannot mint a different\n` +
                `name than the one that was listed.`);
        }

        // ============================================ P2-9. THE ONE-WAY RESTORE
        //
        // R25-L9. THIS RESTORE IS IMPOSSIBLE WHEN THE ORIGINAL WAS THE SENTINEL,
        // AND THE SCRIPT USED TO FAIL AS THOUGH THAT WERE A BUG.
        //
        // `SetNormalizationPolicy` refuses `policyHash == 0` with 466
        // ERR_BAD_POLICY_HASH (registrar :6122, R17-27) — deliberately. Writing
        // the sentinel back UN-PUBLISHES the ruleset: every attestation would
        // then bind `policyHash = 0`, which binds nothing, and V7-29's whole
        // guarantee ("change the policy and every signature under the old one
        // dies") silently stops applying. The lock guard cannot catch it either,
        // because locking the sentinel is itself refused by the same code.
        //
        // So the policy is WRITE-ONCE-NONZERO: a deployment that started at 0
        // can never be returned to 0, only moved to another non-zero value. This
        // section therefore CANNOT put a pristine deployment back, and saying
        // "repair by hand" was advice that could not be followed.
        //
        // What it does instead: restore when the original was non-zero (the
        // mainnet shape, where a real ruleset is published before launch), and
        // otherwise report the one-way property and the one thing that is
        // actually actionable — the scripts that must now read the policy from
        // the chain rather than assume it.
        const canRestore = original !== 0n;
        if (!canRestore) {
            console.log(`  NOT restoring: the original policy was the 0 sentinel, and`);
            console.log(`  SetNormalizationPolicy refuses 0 with 466 by design (R17-27).`);
            say('P2-9', 'the normalization policy is left in a state the scripts can work with',
                'WARN',
                `This deployment started at the 0 sentinel and is now at ${hex(landed)}.\n` +
                `THAT IS PERMANENT: 0 cannot be written back (466 ERR_BAD_POLICY_HASH, :6122),\n` +
                `by design — writing it would un-publish the ruleset and void V7-29 silently.\n` +
                `\n` +
                `Nothing is broken, but every attestation now binds ${hex(landed)}. Any signer\n` +
                `that ASSUMES 0 will produce signatures that fail 402 ERR_BAD_SIGNATURE, which\n` +
                `reads as a key problem and is not one. The five R16 suites read\n` +
                `normalizationPolicy() off the chain and are unaffected; R25-L8 fixed\n` +
                `scripts/localnet-name.ts, which did not.\n` +
                `\n` +
                `THE MAINNET LESSON, WHICH IS THE POINT OF THIS ROW: publish the real policy\n` +
                `hash BEFORE the first issuance, verify the signer service signs with the same\n` +
                `value, and treat "policyHash defaults to 0" in any signing helper as a defect.\n` +
                `A deployment cannot be walked back from a wrong non-zero policy to 0 — only\n` +
                `forward to the right one.`);
        } else {
            console.log(`  restoring the policy to ${hex(original)}`);
            const rq = nextQid();
            const rs = await sendAndRead(ADMIN, toNano('0.2'), setNormalizationPolicyBody(original, rq),
                RegV4Op.setNormalizationPolicy, rq, 'P2-9 SetNormalizationPolicy (restore)');
            console.log(`       ${describe(rs.tx)}`);
            const back = await gm(REGISTRAR, 'normalizationPolicy');
            let final = -1n;
            if (back.ok) { try { final = back.stack!.readBigNumber(); } catch { /* -1 */ } }
            assert('P2-9', 'the normalization policy is restored to what phase 1 listed under',
                final === original,
                `normalizationPolicy() is ${hex(final)}, expected ${hex(original)}.\n` +
                `LEAVE THIS DEPLOYMENT AS YOU FOUND IT: every attestation the signer produces binds\n` +
                `the policy hash (V7-29), so a stray value makes every later Reveal / StartAuction\n` +
                `fail with 402 ERR_BAD_SIGNATURE and look like a key problem.\n` +
                `Repair by hand:  setNormalizationPolicyBody(${hex(original)}) from the admin wallet.`);
        }
    }

    // ================================================== P2-8. the escrow returns to 0
    {
        const esc = await escrow();
        const free = await freeBalance();
        const bal = await balanceOf(REGISTRAR);
        console.log('');
        console.log(`  registrar balance     ${gram(bal)}`);
        console.log(`  totalEscrowedBids()   ${gram(esc)}`);
        console.log(`  freeBalance()         ${free === null ? '(unreadable)' : gram(free)}`);
        // Only meaningful if every lot this suite created is gone; another lot on
        // this deployment would keep the figure above zero legitimately.
        let stillLive = 0;
        for (const l of lots) if ((await readLot(l.hash)).exists) stillLive += 1;
        if (stillLive) {
            say('P2-8', 'totalEscrowedBids() is back to 0', 'WARN',
                `${stillLive} of this suite's lots are still live, so the figure cannot be 0 yet.`);
        } else {
            assert('P2-8', 'totalEscrowedBids() is back to 0',
                esc === 0n,
                `totalEscrowedBids() is ${esc}, not 0, with every lot of this suite settled.\n` +
                `A non-zero figure means ANOTHER live lot on this deployment holds a bid — check\n` +
                `hasAuction() for the rest of the singles inventory before reading this as a defect.`);
        }
    }

    if (alreadyGone.length) {
        console.log('');
        console.log(`  note: ${alreadyGone.length} lot(s) in ${STATE_FILE} were already gone before`);
        console.log('        this run started — a previous --settle got part of the way through.');
    }
}

// ============================================================ run
await preflight();
if (SETTLE_MODE) await phase2(); else await phase1();

// ---------------------------------------------------------------- summary
console.log('\n  ══ SUMMARY ══');
const idW = Math.max(6, ...RESULTS.map(r => r.id.length));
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
    console.log('    Every check that wanted an exact exit code, a RejectedRefund reason or');
    console.log('    skippedActions fell back to state and balance assertions and said so in');
    console.log('    its own line. Those are weaker: they prove the OUTCOME but not the REASON.');
    console.log('    ton-http-api serves the transaction BOC on /getTransactions; a proxy that');
    console.log('    strips the "data" field is the usual cause.');
}

console.log('');
// R25: this footer used to list R16-7 and R16V-1 as OPEN findings this suite
// REPRODUCED. Both are closed in the shipping contract and both rows were
// INVERTED rather than deleted, so the list is now of fixes PINNED here — a PASS
// means the fix holds, and the FAIL text on each row names the finding that
// would be back.
console.log('  PRIOR FINDINGS PINNED CLOSED HERE (a PASS means the FIX holds):');
console.log('    R16-7   StartAuction had no funding assert   — closed by R25-7  (:5404), see SA-7');
console.log('    R16V-1  no basechain guard on the BID        — closed by R24-6b (:5520), see V1-1');
console.log('    (CA-1 likewise pins R24-6/R24-6b: CancelAuction is permissionless after the');
console.log('     30-day UNBID_RECLAIM_WINDOW, and refuses+refunds 483 inside it.)');
if (SETTLE_MODE) {
    console.log('    R16-1   the settle-abort refund clamp       — RETIRED, not fixed: R24-2');
    console.log('            deleted the abort branch the clamp guarded, and R24-7 deleted the');
    console.log('            Auction.policyHash field it compared against. P2-6/P2-7 now pin the');
    console.log('            REMOVAL: a moved policy must NOT void a won auction. See the R25-L9');
    console.log('            note above P2-9 for why the policy cannot be restored to 0.');
}

if (failed.length) {
    console.log(`\n  ✗ ${failed.length} check(s) FAILED:`);
    for (const f of failed) console.log(`      ${f.id}  ${f.label}`);
    console.log('');
    process.exit(1);
}
console.log('\n  ✓ every check passed.\n');
