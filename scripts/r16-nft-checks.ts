/**
 * r16-nft-checks.ts — THE TEP-62 / TEP-64 / TEP-66 NFT LAYER, MEASURED ON A REAL NODE.
 *
 *   MNEMONIC="…24 words…" npx tsx scripts/r16-nft-checks.ts
 *
 * Sibling of scripts/r16-localnet-checks.ts (the model), scripts/r16-renewal-checks.ts
 * and scripts/r16-auction-checks.ts, and built to the same rules: a REAL MyLocalTon
 * node rather than @ton/sandbox, every read polled and never taken straight off a
 * send, one mnemonic deriving every wallet it needs, per-wallet seqno, and a
 * check-id ledger that prints a summary table and sets the exit code.
 *
 * Like r16-renewal-checks.ts it has NO precondition on a prior run of
 * scripts/localnet-name.ts — it registers its own fixtures through the same
 * commit / reveal flow. Anything already registered to this mnemonic is reused,
 * and a fixture left on wallet 2 by an interrupted run is transferred back, so
 * the script is re-runnable.
 *
 * ============================================================================
 * WHAT THIS IS FOR
 * ============================================================================
 *
 * The NFT layer is the part of this system a MARKETPLACE talks to. Every other
 * suite measures what the registrar does with money; this one measures what
 * `contracts/emoji_nft_item.tolk` and `contracts/emoji_nft_collection.tolk` do
 * with the standards they claim to implement, because an integrator's client is
 * written against TEP-62/64/66 and not against this repo.
 *
 * Three things are worth stating before the check list, because they are the
 * reason several rows below are deliberately NOT phrased as pass/fail on the
 * contract:
 *
 *   1. THE ITEM THROWS, IT DOES NOT REFUND. `AskTransfer` is not a paid handler,
 *      so every guard is `assert … throw`, and on TVM a throw returns the value
 *      ONLY when the SENDER set the bounce flag. R8-12 verified OpenMask
 *      stripping it live. So every refusal probe here is sent NON-BOUNCEABLE on
 *      purpose: money that comes back came back because the CONTRACT sent it,
 *      and money that does not come back is measured and printed rather than
 *      assumed away. `BOUNCEABLE_REFUSALS=1` flips this for an A/B comparison.
 *
 *   2. R16-4 IS AN OPEN FINDING AND THIS SCRIPT REPRODUCES IT, it does not
 *      assert it fixed. `ownership_assigned` is sent PAY_FEES_SEPARATELY, so the
 *      item pays a forward fee sized by an UNBOUNDED `forward_payload` — and it
 *      pays it BEFORE `reserveGramsOnBalance(ITEM_MIN_STORAGE, AT_MOST)`, whose
 *      AT_MOST clamps rather than guarantees. A PASS on R164-2 means the finding
 *      REPRODUCED on this node. A WARN means it did not, at THIS node's fee
 *      schedule — which is a measurement, not an all-clear.
 *
 *      AND THE DETERMINING VARIABLE IS THE ITEM'S BALANCE, NOT THE PAYLOAD SIZE.
 *      The finding needs the post-fee remainder to land strictly between 0 and
 *      ITEM_MIN_STORAGE — a 0.05 GRAM window. Below it the ACTION PHASE ABORTS,
 *      which is the SAFE outcome and reverts atomically; above it the reserve is
 *      satisfied and nothing is wrong. Section 9 therefore SOLVES for that
 *      window (calibrate the outflow with one over-funded transfer, then tune
 *      the item's balance into it) instead of walking payload sizes, which the
 *      first live run showed is not the axis: 200 cells aborted and 250
 *      succeeded, because at 250 the item simply happened to be richer.
 *
 *      AN ACTION-PHASE ABORT IS NEVER A FAILING RESULT HERE.
 *
 *   3. TWO INFORMATIONALS FROM AUDIT_R16_BROAD_SUITE.md ARE MEASURED HERE, and
 *      both are about what an integrator sees rather than about money moving:
 *      R16-5/informational (the 0.04 GRAM transfer floor is in no integrator doc
 *      and the refusal is a throw — R20-1 cut the floor from 0.21 to 0.04, which
 *      is why mainstream wallet defaults now clear it, but it is still written
 *      down nowhere and the refusal is still a throw) and R16-13 (`get_nft_data`
 *      answers TVM `null` for `owner_address` instead of TEP-62's `addr_none`).
 *
 * ============================================================================
 * THE CHECKS
 * ============================================================================
 *   BASE-1..5   fixtures exist, are held by wallet 1, item index == nameHash,
 *               registry and item agree on owner and syncNonce, records present
 *   GET-1..11   TEP-62/64/66 getters and their message twins:
 *                 get_nft_data (init flag, index, collection, owner, content)
 *                 get_static_data  -> report_static_data, opcode + queryId echo
 *                 royalty_params / AskRoyaltyParams -> ReportRoyaltyParams
 *                 get_collection_data, get_nft_address_by_index (== the address
 *                 the wrappers derive), get_nft_content (base URI + suffix)
 *                 GET-11 is R16-13 on an UNMINTED item — INFORMATIONAL
 *   REF-1..7    refusals, every one NON-bounceable and every one measured:
 *                 a NON-owner transfer            -> 401 ERR_NOT_OWNER
 *                 forward_amount > message value  -> 412, and NO state write
 *                 a MASTERCHAIN destination       -> 333 ERR_BAD_WORKCHAIN (R9-5)
 *   FLOOR-1..4  the 0.04 GRAM value floor (R20-1 cut it from 0.21), BISECTED to
 *               the nanoton on self-transfers, printed, and cross-checked against
 *               NOTIFY_VALUE + MIN_TRANSFER_GAS. FLOOR-3 is R16-5/informational.
 *               The bracket's lower end is found by DESCENT and stops above the
 *               node's gas floor: gas is bought with the message value, so under
 *               it the VM never starts and the node answers `compute SKIPPED:
 *               no-gas` — which is not a refusal and must not anchor a bracket.
 *   SELF-1..3   a transfer to SELF: accepted, owner unchanged, records KEPT
 *               (R12-2 pins this; it is verified rather than assumed)
 *   SYNC-1..7   the sync protocol: a STRANGER's permissionless ResyncOwner never
 *               wipes records (V7-14), the relay reaches the collection and the
 *               registrar, an under-funded ResyncOwner is refused, and AdoptItem
 *               on an IN-STEP item is refused by the ITEM (421) without touching
 *               owner or records
 *   XF-1..7     the TEP-62 happy path: ownership moves, `ownership_assigned`
 *               reaches the NEW owner with the right opcode, the echoed
 *               query_id, the seller as prev_owner and the payload verbatim,
 *               carrying EXACTLY forward_amount; `excesses` reaches
 *               response_destination; records wiped in the same transaction
 *   RD-1..3     response_destination = A THIRD ADDRESS: the excesses go THERE,
 *               not to the sender
 *   R164-1..5   R16-4, OPEN. The window arithmetic is printed, the item's
 *               balance is CALIBRATED (one over-funded transfer measures the
 *               total outflow exactly) and then TUNED into the window:
 *                 R164-1  the window was computed and the search reached it —
 *                         informational, and never a FAIL
 *                 R164-2  REPRODUCED: a SUCCESSFUL transfer (ownership moved)
 *                         left the item BELOW ITEM_MIN_STORAGE
 *                 R164-3  ...with `excesses` silently dropped
 *                 R164-4  the SAFE bound: an over-sized payload aborts the
 *                         ACTION phase
 *                 R164-5  ...and that abort reverts ATOMICALLY — ownership did
 *                         NOT move, records survived. Measured against REAL
 *                         ASYNC DELIVERY, which AUDIT_R15_ADVERSARIAL.md names
 *                         as a blind spot of the sandbox suite: @ton/sandbox
 *                         completes a whole message tree inside one send() and
 *                         never puts a block boundary between the compute
 *                         phase, the action phase and the bounce. First time
 *                         this property has been measured on a live node.
 *
 * Exit code is non-zero if any check FAILs. WARN and SKIP never fail the run.
 *
 * ============================================================================
 * NOT TESTABLE HERE — EXPLICITLY OUT OF SCOPE, WITH THE REASON
 * ============================================================================
 * MyLocalTon exposes NO clock control: the node's clock is the wall clock, the
 * shortest term this registrar issues is ONE YEAR and GRACE is a further 90
 * days. So anything needing a name at or past expiry cannot be reached without
 * waiting a real year. Reported as OOS-* rather than quietly omitted:
 *
 *   OOS-1  AskTransfer past expiry+GRACE -> 410 ERR_EXPIRED
 *   OOS-2  SetRecord past expiry+GRACE   -> 406 ERR_NAME_EXPIRED_REC
 *   OOS-3  dnsresolve masking a lapsed name's records (F-6 / R8-2 parity)
 *
 * Two more are structural rather than clock-bound and are also reported as OOS:
 *
 *   OOS-4  AskTransfer on a RESERVED item -> 403 ERR_RESERVED. A reserved single
 *          only exists by an admin collection Mint or an AdminImport carrying
 *          the flag; minting one here would leave a permanently non-transferable
 *          item on this deployment (R7-5/R8-11 make the flag write-once ON), so
 *          it is left to @ton/sandbox.
 *   OOS-5  R16-4's fix, if any. This suite MEASURES the finding; it cannot
 *          assert a reserve that the deployed code does not perform.
 *
 * ============================================================================
 * ENV
 * ============================================================================
 *   MNEMONIC        24 words. REQUIRED. Wallet 1 = the fixture holder.
 *   TON_ENDPOINT    default: the endpoint recorded in deploy-localnet.json
 *   TON_API_KEY     optional
 *   OUT             deploy summary to read. Default deploy-localnet.json
 *   SIGNER_SEED     hex seed of the attestation signer. Default: the one
 *                   recorded in the deploy summary. Only needed if a fixture
 *                   still has to be registered.
 *   WALLET_VERSION  v4 (default) or v5 — wallet 1 only.
 *   W2_WALLET_ID    the BUYER.               Default 698983211
 *   W3_WALLET_ID    the RESPONSE DESTINATION Default 698983212
 *   W4_WALLET_ID    the STRANGER.            Default 698983213
 *   WM_WALLET_ID    the MASTERCHAIN address. Default 698983214
 *                   All four are derived from the SAME mnemonic, so they need no
 *                   new secret and land at deterministic addresses. The range is
 *                   DELIBERATELY disjoint from r16-localnet-checks.ts (…192),
 *                   r16-renewal-checks.ts (…193) and r16-auction-checks.ts
 *                   (…201-204), so the four suites cannot collide on seqno.
 *   NAME_XFER       the TEP-62 fixture.   Default 🎁🎯🧭🧊🪞🧵
 *   NAME_PAYLOAD    the R16-4 fixture.    Default 🔭🔬🧲🪤🧯🪣
 *   NAME_UNMINTED   must NOT be registered — the R16-13 probe. Default 🫧🫙🪸
 *   BOUNCEABLE_REFUSALS=1   send the refusal probes bounceable (A/B control)
 *   BISECT=0        skip the value-floor bisection (it costs ~28 messages)
 *   BISECT_PROBES   cap on bisection sends. Default 32.
 *   PAYLOAD_CELLS   the R16-4 payload size, in FULL (1023-bit) cells. Default
 *                   200. It sets where the window SITS; the item's balance is
 *                   then tuned INTO that window, so this is a coarse knob and
 *                   R164_ATTEMPTS is the fine one.
 *   PAYLOAD_MAX     cap for the SAFE-BOUND probe and for raising the window when
 *                   the item is already too rich. Default 440. Hard-capped at
 *                   460: an external message is limited to 65,535 bytes and
 *                   depth 512, and a 1023-bit cell is ~128 bytes serialised
 *                   (measured: 440 cells = 58,098 bytes, 460 = 60,738).
 *   R164_ATTEMPTS   how many transfers the window search may spend, including
 *                   the calibration one. Default 4, max 8.
 *   SKIP_R164=1     skip the whole R16-4 section.
 *   FUND_AMOUNT     minimum faucet handout. Default 25.
 *
 * TWO OF THESE MUST NEVER RUN AT ONCE against one mnemonic — every wallet is
 * derived from it and a concurrent run collides on seqno. Every send below polls
 * the seqno of the wallet that actually sent it.
 */
import { readFileSync, existsSync } from 'node:fs';
import {
    Address, Cell, beginCell, internal, toNano, fromNano, SendMode,
    type MessageRelaxed, type StateInit, type TupleItem, type TupleReader,
    type Transaction,
} from '@ton/core';
import { TonClient, WalletContractV3R2, WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed } from '@ton/crypto';
import {
    regNameHash, uriSuffixCell, encodeUriSuffix, commitBody, commitmentHash, revealBody,
    signAttestationV2, ATT_PURPOSE, adoptItemBody, ADOPT_ITEM_MIN_VALUE, TIER_NAMES,
} from '../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import {
    Op, itemAddress, itemInitStateCell, itemSetRecordBody, transferBody,
    getStaticDataBody, getRoyaltyParamsBody, resyncOwnerBody,
} from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';

// ================================================================= constants
// MIRRORED from contracts/emoji_nft_item.tolk and emoji_nft_collection.tolk at
// the line noted. Read, not guessed. Anything the chain exposes as a getter is
// read from the chain instead and these are only the cross-check; anything that
// depends on the NODE (gas, forward fees) is read out of config params 21/24/25
// at runtime, exactly as scripts/r16-auction-checks.ts does.
// R20-1 / R20-2 / R23 MOVED FOUR OF THESE, AND THIS BLOCK WAS A ROUND BEHIND.
// It mirrored the R16-era figures (NOTIFY_VALUE 0.16, MIN_TRANSFER_GAS 0.05,
// NOTIFY_MAX 0.4, MIN_RELAY_VALUE 0.03), so the transfer floor it computed was
// 0.21 GRAM against a contract that charges 0.04 — REF-7 probed 0.209999999,
// which is FIVE TIMES the real floor, got the exit 0 it should get, and reported
// a FAIL; FLOOR-2 compared a correctly measured 40000000 against 210000000; and
// SYNC-5 did the same to ResyncOwner. Re-read off the shipping contract:
//
//   R20-1  cut NOTIFY_VALUE 0.16 -> 0.02 and MIN_TRANSFER_GAS 0.05 -> 0.02
//          DELIBERATELY, so that the transfer floor (their sum) lands under
//          Tonkeeper's 0.05 and MyTonWallet's 0.1 default transfer attachments.
//          A floor no mainstream wallet clears by default is the finding.
//   R20-2  cut NOTIFY_MAX 0.4 -> 0.39, and R23 cut it again to 0.05: 0.4 IS
//          basechain `max_tx_gas_price` exactly, so a capped relay ate the whole
//          TEP-62 §1.3 allowance.
//   R23    cut the collection's MIN_RELAY_VALUE 0.03 -> 0.015, under the item's
//          new 0.02 NOTIFY_VALUE so the relay still clears the next hop.
const NOTIFY_VALUE = 20000000n;         // item :172   0.02 GRAM relay floor   (R20-1)
const NOTIFY_MAX = 50000000n;           // item :254   0.05 GRAM relay ceiling (R20-2, R23)
const MIN_TRANSFER_GAS = 20000000n;     // item :255   0.02 GRAM               (R20-1)
const ITEM_MIN_STORAGE = 50000000n;     // item :315   0.05 GRAM — the rent floor (unchanged;
                                        //             R25-3 proposed 0.116 and was REFUSED)
/** The transfer floor: `valueCoins >= forwardTonAmount + 0.04 GRAM`. item :1631 (R20-1) */
const TRANSFER_FLOOR_OVERHEAD = NOTIFY_VALUE + MIN_TRANSFER_GAS;   // 40000000n
const MIN_RELAY_VALUE = 15000000n;      // collection :50  0.015 GRAM          (R23)

/** contracts/emoji_nft_item.tolk :105-136. */
const ERR = {
    NOT_OWNER: 401,             // :107
    NOT_COLLECTION: 402,        // :108
    RESERVED: 403,              // :109
    NOT_INIT: 405,              // :106
    NAME_EXPIRED_REC: 406,      // :129
    EXPIRED: 410,               // :110
    STILL_VALID: 411,           // :111
    INSUFFICIENT_VALUE: 412,    // :112
    ALREADY_IN_SYNC: 421,       // :135
    BAD_WORKCHAIN: 333,         // :116  R9-5, the reference nft-item.fc force_chain code
    NO_FORWARD_PAYLOAD: 708,    // :119  R14B1-13, the reference nft-item.fc code
} as const;

/** RejectedRefund's opcode — the body a registrar refundAndStop carries back. registrar :1982 */
const OP_REJECTED_REFUND = 0x7e3a11c5;
/**
 * `ResyncOwner`, emoji_nft_item.tolk :242. wrappers/EmojiNft.ts builds it in
 * `resyncOwnerBody` with the literal rather than through `Op`, so the constant is
 * mirrored here — and it has to be, because every probe below finds its own
 * transaction by matching this opcode against the item's inbound message.
 */
const OP_RESYNC_OWNER = 0x7e5a9c01;

/** Mainnet's published fee schedule, for the projection next to what THIS node charges. */
const MAINNET_GAS_PRICE = 400n;         // config 21 gas_price 26214400 / 65536
const MAINNET_BC_LUMP = 400000n;        // config 25 lump_price
const MAINNET_BC_BIT = 400n;            // config 25 bit_price  / 65536
const MAINNET_BC_CELL = 40000n;         // config 25 cell_price / 65536

/**
 * External-message limits, which bound how big an R16-4 payload this script can
 * physically send. `max_ext_msg_size` is 65,535 bytes and `max_ext_msg_depth` is
 * 512 on a stock node; a FULL cell is 1023 bits ≈ 128 bytes serialised, so ~460
 * cells is the ceiling regardless of what the fee schedule would allow.
 */
// Measured with this file's own bigPayload(): 440 full cells serialise to 58,098
// bytes at depth 147, and 460 to 60,738 — so 62,000 leaves ~3.5 KB for the
// wallet's own wrapper under the 65,535-byte cap, and 460 is the last size that
// fits. The depth guard is slack by design: the payload is built as up to four
// chains precisely so depth never approaches 512.
const EXT_MSG_MAX_BYTES = 62000;        // deliberately under 65535 — the wallet wraps it
const EXT_MSG_MAX_DEPTH = 480;          // deliberately under 512
const PAYLOAD_HARD_CAP = 460;
/** Depth of any single chain in the payload, so a wide payload stays shallow. */
const CHAIN_SEGMENT = 200;

// ---------------------------------------------------------------- plumbing
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const uq = (a: Address) => a.toString({ bounceable: false, urlSafe: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const die = (m: string): never => { console.error('\n  ✗ ' + m + '\n'); process.exit(1); };
const short = (a: Address | null) => (a ? eq(a).slice(0, 10) + '…' : '(none)');
const ton = (v: bigint) => `${fromNano(v)} TON`;
/** Every money figure that matters is printed BOTH ways. The nanoton column is the evidence. */
const gram = (n: bigint) => `${fromNano(n)} GRAM  (${n.toString()} nanoton)`;
const hex = (n: bigint) => '0x' + n.toString(16).padStart(64, '0');
const abs = (n: bigint) => (n < 0n ? -n : n);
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

/** Distinct per probe, so every send can find its OWN transaction and its own reply. */
let QID = BigInt(Date.now()) & 0xffffffffffffn;
const nextQid = (): bigint => (QID = (QID + 1n) & 0xffffffffffffn);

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
if (!D.registrar || !D.collection)
    die(`${DEP} has no registrar/collection — re-run scripts/deploy-localnet.ts.\n` +
        `    This suite is ABOUT the NFT layer, so a deployment with no collection has\n` +
        `    nothing for it to measure.`);

const RAW = process.env.TON_ENDPOINT ?? D.endpoint ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');

const FUND_AMOUNT = process.env.FUND_AMOUNT ?? '25';
try { toNano(FUND_AMOUNT); } catch { die(`FUND_AMOUNT is not a TON amount: "${FUND_AMOUNT}"`); }

const REFUSAL_BOUNCE = process.env.BOUNCEABLE_REFUSALS === '1';
const DO_BISECT = process.env.BISECT !== '0';
const SKIP_R164 = process.env.SKIP_R164 === '1';

function intEnv(name: string, dflt: number, lo: number, hi: number): number {
    const v = Number(process.env[name] ?? dflt);
    if (!Number.isInteger(v) || v < lo || v > hi)
        die(`${name} must be a whole number in [${lo}, ${hi}]; got "${process.env[name]}"`);
    return v;
}
const BISECT_PROBES = intEnv('BISECT_PROBES', 32, 4, 64);
const PAYLOAD_CELLS = intEnv('PAYLOAD_CELLS', 200, 1, PAYLOAD_HARD_CAP);
const PAYLOAD_MAX = intEnv('PAYLOAD_MAX', 440, PAYLOAD_CELLS, PAYLOAD_HARD_CAP);
/** Transfers the R16-4 window search may spend, INCLUDING the calibration one. */
const R164_ATTEMPTS = intEnv('R164_ATTEMPTS', 4, 1, 8);

function walletIdEnv(name: string, dflt: number): number {
    const v = Number(process.env[name] ?? dflt);
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff)
        die(`${name} must be a uint32; got "${process.env[name]}"`);
    return v;
}
// A FRESH range. …192 is r16-localnet-checks.ts's wallet 2, …193 is
// r16-renewal-checks.ts's stranger, …201-204 are r16-auction-checks.ts's
// bidders. Nothing here can collide with any of them.
const WID = {
    w2: walletIdEnv('W2_WALLET_ID', 698983211),
    w3: walletIdEnv('W3_WALLET_ID', 698983212),
    w4: walletIdEnv('W4_WALLET_ID', 698983213),
    wm: walletIdEnv('WM_WALLET_ID', 698983214),
};

const words = (process.env.MNEMONIC ?? '').trim().split(/\s+/).filter(Boolean);
if (words.length !== 24) die(`MNEMONIC (24 words) is required; got ${words.length}`);

if (!existsSync('build/emoji_nft_item.boc.b64'))
    die('build/emoji_nft_item.boc.b64 missing — run: npm run build\n' +
        '    The item ADDRESS is derived from its code, so this file is not optional, and\n' +
        '    GET-9 compares the collection\'s own get_nft_address_by_index against it.');

// ---------------------------------------------------------------- the names
interface NameCtx {
    key: string; name: string; units: number; bytes: number;
    hash: bigint; item: Address; content: Cell;
}
function ctxOf(key: string, input: string): NameCtx {
    const n = normalizeEmojiName(input);
    if (!n.ok)
        die(`${key} "${input}" is not a registrable name — reason: ${n.reason}` +
            (n.suggestion ? `\n    try instead: ${n.suggestion}` : '') +
            `\n    Pass another:  ${key}="<other emoji name>"`);
    const name = n.canonical;
    return {
        key, name, units: n.emojiCount, bytes: Buffer.from(name, 'utf8').length,
        hash: regNameHash(name), item: null as any, content: uriSuffixCell(name),
    };
}
const XFER = ctxOf('NAME_XFER', process.env.NAME_XFER ?? '🎁🎯🧭🧊🪞🧵');
const PAYL = ctxOf('NAME_PAYLOAD', process.env.NAME_PAYLOAD ?? '🔭🔬🧲🪤🧯🪣');
const UNMINTED = ctxOf('NAME_UNMINTED', process.env.NAME_UNMINTED ?? '🫧🫙🪸');
const ALL_NAMES = [XFER, PAYL, UNMINTED];
{
    const dupe = ALL_NAMES.find((a, i) => ALL_NAMES.findIndex(b => b.hash === a.hash) !== i);
    if (dupe) die(`the same name "${dupe.name}" is used for two fixtures — they would collide.`);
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
const w1contract = (process.env.WALLET_VERSION ?? 'v4') === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });

function derived(label: string, walletId: number, workchain: 0 | -1): Actor {
    const c = WalletContractV4.create({ workchain, publicKey: kp.publicKey, walletId });
    return {
        label, address: c.address, secretKey: kp.secretKey, walletId, workchain,
        opened: client.open(c) as unknown as WalletLike,
    };
}
const W1: Actor = {
    label: 'wallet 1', address: w1contract.address, secretKey: kp.secretKey,
    walletId: null, workchain: 0,
    opened: client.open(w1contract) as unknown as WalletLike,
};
const W2 = derived('buyer', WID.w2, 0);
const W3 = derived('resp-dest', WID.w3, 0);
const W4 = derived('stranger', WID.w4, 0);
// MASTERCHAIN, and never funded: it exists only as a DESTINATION for the R9-5
// force_chain probe, which the item must refuse before anything is written.
const WM = derived('masterchain', WID.wm, -1);
const ALL_ACTORS = [W1, W2, W3, W4, WM];
{
    const seen = new Map<string, string>();
    for (const a of ALL_ACTORS) {
        const k = eq(a.address);
        if (seen.has(k))
            die(`${a.label} derived to the SAME address as ${seen.get(k)} (${k}).\n` +
                `    Its walletId ${a.walletId} collides. Pick another with the matching\n` +
                `    W2_/W3_/W4_/WM_WALLET_ID env var.`);
        seen.set(k, a.label);
    }
}

let REGISTRAR: Address, COLLECTION: Address;
try {
    REGISTRAR = Address.parse(D.registrar);
    COLLECTION = Address.parse(D.collection);
} catch (e: any) { die(`${DEP} holds an unparseable address — ${e?.message ?? e}`); }

const ITEM_CODE = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8'));
for (const c of ALL_NAMES) c.item = itemAddress(ITEM_CODE, c.hash, COLLECTION);

let SIGNER: { publicKey: Buffer; secretKey: Buffer } | null = null;
let SIGNER_ERR = '';
const signerSeedHex = process.env.SIGNER_SEED ?? D.signerSeed;
if (!signerSeedHex) {
    SIGNER_ERR = `no SIGNER_SEED, and ${DEP} records none`;
} else {
    try { SIGNER = keyPairFromSeed(Buffer.from(signerSeedHex, 'hex')); }
    catch (e: any) { SIGNER_ERR = `SIGNER_SEED is not a 32-byte hex seed — ${e?.message ?? e}`; }
}

console.log(`\n  ══ R16 NFT CHECKS — TEP-62 / TEP-64 / TEP-66 ══`);
console.log(`  endpoint    ${BASE}`);
console.log(`  registrar   ${eq(REGISTRAR)}`);
console.log(`  collection  ${eq(COLLECTION)}`);
console.log(`  ${W1.label.padEnd(11)} ${eq(W1.address)}   (${process.env.WALLET_VERSION ?? 'v4'})`);
for (const a of [W2, W3, W4, WM])
    console.log(`  ${a.label.padEnd(11)} ${eq(a.address)}   (v4, walletId ${a.walletId}` +
                `${a.workchain === -1 ? ', MASTERCHAIN — destination only, never funded' : ''})`);
console.log(`  fixtures`);
for (const c of [XFER, PAYL]) {
    console.log(`    ${c.key.padEnd(13)} ${c.name}   ${c.units} emoji — ` +
                `${TIER_NAMES[c.units] ?? '?'}, ${c.bytes} bytes`);
    console.log(`    ${''.padEnd(13)} item ${eq(c.item)}`);
}
console.log(`    ${UNMINTED.key.padEnd(13)} ${UNMINTED.name}   (must NOT be registered — the R16-13 probe)`);
console.log(`    ${''.padEnd(13)} item ${eq(UNMINTED.item)}`);
console.log(`  refusals    sent ${REFUSAL_BOUNCE ? 'BOUNCEABLE (BOUNCEABLE_REFUSALS=1)'
                               : 'NON-BOUNCEABLE — so a refund proves the CONTRACT sent it'}`);

// ---------------------------------------------------------------- sending
async function send(actor: Actor, to: Address, value: bigint, body: Cell, note: string,
                    bounce = true, init?: StateInit): Promise<boolean> {
    let seqno: number;
    try { seqno = await actor.opened.getSeqno(); }
    catch (e: any) {
        console.log(`     ⚠ cannot read ${actor.label}'s seqno — ${e?.message ?? e}`);
        console.log(`       Is ${BASE} reachable?  curl ${BASE}/getMasterchainInfo`);
        return false;
    }
    console.log(`     -> ${actor.label} seqno ${seqno}: ${note} ` +
                `(${fromNano(value)} TON${bounce ? '' : ', NON-bounceable'}${init ? ', +stateInit' : ''})`);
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
                messages: [internal({ to, value, body, bounce, init })],
                sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
            });
        } catch (e: any) {
            console.log(`     ⚠ ${actor.label} could not send "${note}" — ${e?.message ?? e}`);
            console.log(`       A 'not enough balance' here means the wallet is short; fund it:`);
            console.log(`         npx tsx scripts/fund-localnet.ts ${uq(actor.address)} ${FUND_AMOUNT}`);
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
const sliceArg = (c: Cell): TupleItem => ({ type: 'slice', cell: c });
const cellArg = (c: Cell): TupleItem => ({ type: 'cell', cell: c });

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
async function balanceOf(a: Address): Promise<bigint> {
    try { return await client.getBalance(a); } catch { return -1n; }
}

/** Poll until a balance stops moving — a relay or a refund lands AFTER the seqno bump. */
async function settledBalance(a: Address, gapMs = 3000, tries = 12): Promise<bigint> {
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

/** The CHAIN's clock, not this machine's — attestation windows are bounded both ways. */
async function chainNow(): Promise<number> {
    try {
        const txs = await client.getTransactions(REGISTRAR, { limit: 1 });
        if (txs.length && txs[0].now) return txs[0].now;
    } catch { /* fall through */ }
    return Math.floor(Date.now() / 1000);
}

// ====================================================== reading transactions
// The HTTP API hands back the transaction BOC and @ton/ton parses it, so the
// COMPUTE and ACTION phases are readable over plain jsonRPC. That is what every
// exit-code assertion below rests on, and what R16-4 needs (`skippedActions` is
// how "the excesses message was silently dropped" is observed, and
// `actionSuccess` is how the upward probe's abort is observed). If this ever
// stops working the suite degrades to state/balance assertions rather than
// silently passing: TX_READS goes false and every affected check says so.
let TX_READS = true;
let TX_READS_NOTE = '';

interface OutMsg { dest: Address | null; value: bigint; op: number | null; reason: number | null; body: Cell }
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
                op: h ? h.op : null, reason, body: m.body,
            });
        }
    } catch { /* an unreadable out-message list is not fatal */ }
    return v;
}

function describeTx(tx: TxView): string {
    if (!tx.found) return `(no transaction read: ${tx.err})`;
    const bits = [
        `exit ${tx.exit === null ? 'skipped:' + tx.skipReason : tx.exit}`,
        `aborted ${tx.aborted}`,
        `action success=${tx.actionSuccess} code=${tx.actionCode} ` +
        `total=${tx.totalActions} skipped=${tx.skippedActions}`,
        `gasUsed ${tx.gasUsed ?? '?'}`,
        `fwdFees ${tx.totalFwdFees ?? '?'}`,
        `inValue ${tx.inValue}`,
    ];
    const outs = tx.out.map(o =>
        `    out -> ${o.dest ? eq(o.dest) : '(none)'}  ${o.value} nanoton` +
        (o.op !== null ? `  op 0x${o.op.toString(16)}` : '') +
        (o.reason !== null ? `  reason ${o.reason}` : ''));
    return [bits.join(' · '), ...outs].join('\n');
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

/**
 * The INBOUND message itself, not just the transaction it caused.
 *
 * `ownership_assigned`, `excesses`, `report_static_data` and
 * `report_royalty_params` are all replies whose CONTENT is the thing under test
 * — the echoed query_id, the prev_owner, the payload, the delivered value — so
 * the body and the coin value have to survive the read, which `txFor` discards.
 */
interface InMsg { found: boolean; src: Address | null; value: bigint; body: Cell; bounced: boolean; err: string }
const NO_IN = (err: string): InMsg =>
    ({ found: false, src: null, value: 0n, body: Cell.EMPTY, bounced: false, err });

async function inboundOn(at: Address, op: number, queryId: bigint,
                         tries = 25, gapMs = 2500): Promise<InMsg> {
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
            return {
                found: true, src: im.info.src ?? null, value: im.info.value.coins as bigint,
                body: im.body, bounced: !!im.info.bounced, err: '',
            };
        }
    }
    if (lastErr && TX_READS) { TX_READS = false; TX_READS_NOTE = lastErr; }
    return NO_IN(lastErr ||
        `no inbound op 0x${op.toString(16)} queryId ${queryId} in the last 24 transactions of ${eq(at)}`);
}

/** Newest transaction lt on an account, so a later scan can ignore history. */
async function latestLt(a: Address): Promise<bigint> {
    try {
        const txs = await client.getTransactions(a, { limit: 1 });
        return txs.length ? txs[0].lt : 0n;
    } catch { return 0n; }
}

/**
 * Did ANYTHING come back to `actor` from `from` after `sinceLt`?
 *
 * The item THROWS on every refusal — it has no refundAndStop — so the honest
 * answer for a NON-bounceable probe is "nothing did", and that is precisely
 * what R16-5/informational is about. This is how that is measured rather than
 * asserted. A `bounce` result means the money came back only because this
 * script set the bounce flag.
 */
type BackKind = 'none' | 'bounce' | 'refund' | 'unreadable';
interface CameBack { kind: BackKind; value: bigint; note: string }
async function cameBack(actor: Actor, from: Address, sinceLt: bigint,
                        wantQid: bigint): Promise<CameBack> {
    let txs: Transaction[];
    try { txs = await client.getTransactions(actor.address, { limit: 30 }); }
    catch (e: any) {
        return { kind: 'unreadable', value: 0n,
                 note: `getTransactions(${eq(actor.address)}) failed — ${e?.message ?? e}` };
    }
    for (const t of txs) {
        try {
            if (t.lt <= sinceLt) continue;
            const m: any = t.inMessage;
            if (!m || m.info?.type !== 'internal') continue;
            if (!m.info.src || !m.info.src.equals(from)) continue;
            const value = m.info.value.coins as bigint;
            const s = m.body.beginParse();
            if (m.info.bounced) {
                // 0xFFFFFFFF then as much of the original body as fits.
                if (s.remainingBits < 32) continue;
                if (s.loadUint(32) !== 0xffffffff) continue;
                let op = -1, q = -1n;
                if (s.remainingBits >= 32) op = s.loadUint(32);
                if (s.remainingBits >= 64) q = s.loadUintBig(64);
                if (q !== wantQid && q !== -1n) continue;
                return { kind: 'bounce', value,
                         note: `BOUNCED (op 0x${op < 0 ? '?' : op.toString(16)}) carrying ${gram(value)}` };
            }
            const h = headOf(m.body);
            if (h && h.op === OP_REJECTED_REFUND && h.qid === wantQid)
                return { kind: 'refund', value, note: `RejectedRefund carrying ${gram(value)}` };
        } catch { continue; }
    }
    return { kind: 'none', value: 0n, note: 'nothing came back' };
}

// ================================================ the node's own fee schedule
// R16-4 IS A FEE MEASUREMENT, so hardcoding a fee schedule would decide its
// result rather than measure it: the forward fee the item pays for
// `ownership_assigned` is `lump + ceil((bits*bit_price + cells*cell_price)/2^16)`
// and every one of those three numbers is a per-NODE config value. MyLocalTon
// charges 1000 nanoton/gas where mainnet charges 400, which is exactly the class
// of drift that produced a false FAIL on r16-auction-checks.ts's first live run.
//
// So params 20/21 (GasLimitsPrices) and 24/25 (MsgForwardPrices) are read off
// the node over the same HTTP API. @ton/ton has no getConfigParam, so this goes
// straight at ton-http-api's endpoint. Same shape as readNodeFees() there,
// extended with bit_price and cell_price because R16-4 needs the projection.
interface NodeFees {
    ok: boolean;
    gasPrice: bigint;   // basechain, NANOTON per gas unit (param 21 / 65536)
    bcLump: bigint;     // basechain forward lump price, nanoton (param 25)
    bcBit: bigint;      // basechain per-BIT forward price, nanoton (param 25 / 65536)
    bcCell: bigint;     // basechain per-CELL forward price, nanoton (param 25 / 65536)
    mcLump: bigint;     // masterchain forward lump price, nanoton (param 24)
    err: string;
}
const FEES: NodeFees = {
    ok: false, gasPrice: 0n, bcLump: 0n, bcBit: 0n, bcCell: 0n, mcLump: 0n, err: '',
};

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
/** msg_forward_prices#ea lump_price:uint64 bit_price:uint64 cell_price:uint64 … */
interface FwdPrices { lump: bigint; bit: bigint; cell: bigint }
function parseFwdPrices(c: Cell | null): FwdPrices | null {
    if (!c) return null;
    try {
        const s = c.beginParse();
        if (s.loadUint(8) !== 0xea) return null;
        const lump = s.loadUintBig(64);
        const bit = s.loadUintBig(64);
        const cell = s.loadUintBig(64);
        return { lump, bit, cell };
    } catch { return null; }
}

async function readNodeFees(): Promise<void> {
    const gas = parseGasPrice(await configParamCell(21));
    const bc = parseFwdPrices(await configParamCell(25));
    const mc = parseFwdPrices(await configParamCell(24));
    if (gas === null || bc === null || mc === null) {
        FEES.err = `param 21 ${gas === null ? 'unreadable' : gas} · ` +
                   `param 25 ${bc === null ? 'unreadable' : bc.lump} · ` +
                   `param 24 ${mc === null ? 'unreadable' : mc.lump}`;
        console.log(`  ⚠ could not read this node's fee schedule (${FEES.err}).`);
        console.log(`    Balance tolerances fall back to a fixed ${FALLBACK_NOISE} nanoton, and the`);
        console.log(`    R16-4 section reports MEASURED balances only, with no projected fee.`);
        return;
    }
    FEES.ok = true;
    FEES.gasPrice = gas;
    FEES.bcLump = bc.lump; FEES.bcBit = bc.bit / 65536n; FEES.bcCell = bc.cell / 65536n;
    FEES.mcLump = mc.lump;
    console.log(`  ✓ fee schedule: gas ${gas} nanoton/gas · basechain forward lump ${FEES.bcLump}, ` +
                `bit ${FEES.bcBit}, cell ${FEES.bcCell} · masterchain lump ${FEES.mcLump}`);
    console.log(`    mainnet for comparison: gas ${MAINNET_GAS_PRICE} · lump ${MAINNET_BC_LUMP}, ` +
                `bit ${MAINNET_BC_BIT}, cell ${MAINNET_BC_CELL}`);
}

/** Fixed fallback: ~2000 gas at 950 nanoton/gas. Only used if the params are unreadable. */
const FALLBACK_NOISE = 2_000_000n;
/**
 * What the RECIPIENT's own wallet spends accepting one payment, plus slack.
 *
 * A reply arrives with PAY_FEES_SEPARATELY or CARRY_ALL_BALANCE, but the
 * receiving wallet still runs its own recv_internal and THAT gas comes out of
 * the amount credited. A V4's recv_internal for a plain transfer is a few
 * hundred gas; 2000 is a comfortable ceiling, and 100,000 nanoton on top absorbs
 * storage rent between the two balance reads.
 */
function recipientNoise(): bigint {
    return FEES.ok ? FEES.gasPrice * 2000n + 100_000n : FALLBACK_NOISE;
}
/** What the forward fee for a body of (bits, cells) costs on THIS node. An estimate. */
function projectedFwdFee(bits: number, cells: number): bigint | null {
    if (!FEES.ok) return null;
    const scaled = BigInt(bits) * FEES.bcBit + BigInt(cells) * FEES.bcCell;
    return FEES.bcLump + scaled;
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
        console.log(`     ⚠ faucet holds ${fromNano(bal)} TON, cannot send ${fromNano(amount)}.`);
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
            messages: [internal({ to, value: amount, bounce: false, body: 'r16 nft checks funding' })],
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
    let bal = await balanceOf(actor.address);
    console.log(`     ${actor.label} balance ${bal < 0n ? '(unreadable)' : fromNano(bal)} TON`);
    if (bal >= floor) return true;
    // Ask for whatever actually clears the floor, not a fixed handout — a bad
    // number here surfaces 200 lines later as a send that simply fails.
    const want = floor - (bal < 0n ? 0n : bal) + toNano('2');
    const amount = want > toNano(FUND_AMOUNT) ? want : toNano(FUND_AMOUNT);
    console.log(`     below the ${fromNano(floor)} TON floor — topping up from the localnet faucet`);
    if (!await fundFromFaucet(actor.label, actor.address, amount)) return false;
    bal = await balanceOf(actor.address);
    if (bal < floor) {
        console.log(`     ⚠ ${actor.label} is still at ${fromNano(bal)} TON, under the ` +
                    `${fromNano(floor)} TON floor.`);
        return false;
    }
    return true;
}

/**
 * Put plain GRAM on an ITEM. `onInternalMessage` returns immediately for a body
 * with fewer than 32 bits (V7-26), so this is the item's documented top-up path
 * and it is how a drained item is repaired — the same 0.05 GRAM top-up
 * AUDIT_R16_BROAD_SUITE.md names as R16-4's remedy.
 */
async function topUpItem(from: Actor, c: NameCtx, amount: bigint, note: string): Promise<boolean> {
    return send(from, c.item, amount, beginCell().endCell(), note, false);
}

// ================================================================== 0. SETUP
console.log('\n  ── 0. PRECONDITIONS ──');

// Separate "the node is down" from "the chain says no", so nothing below is
// ever blamed on a socket.
try {
    const mc = await client.getMasterchainInfo();
    console.log(`  ✓ node reachable, masterchain seqno ${mc.latestSeqno}`);
} catch (e: any) {
    die(`cannot reach ${BASE} — ${e?.message ?? e}\n` +
        `    Is the node up and are blocks advancing?\n` +
        `        curl ${BASE}/getMasterchainInfo\n` +
        `        docker ps`);
}

const regVersion = await num(REGISTRAR, 'version');
if (regVersion === null)
    die(`the registrar at ${eq(REGISTRAR)} does not answer version().\n` +
        `    Either ${DEP} names the wrong address or nothing is deployed there.`);
console.log(`  ✓ registrar answers, version() = ${regVersion}`);

const colVersion = await num(COLLECTION, 'version');
if (colVersion === null)
    die(`the collection at ${eq(COLLECTION)} does not answer version().\n` +
        `    Every TEP-62/64/66 check here reads that contract, so there is nothing to\n` +
        `    measure. Re-run scripts/deploy-localnet.ts, or point OUT at the right summary.`);
console.log(`  ✓ collection answers, version() = ${colVersion}` +
            (colVersion === 2 ? '' : '   ⚠ this suite was written against version 2'));

// The registrar must be pointed at THIS collection or the item addresses derived
// here are from the wrong parent and every row below measures the wrong account.
{
    const nc = await gm(REGISTRAR, 'nftCollection');
    let wired: Address | null = null;
    if (nc.ok) { try { wired = nc.stack!.readAddressOpt(); } catch { /* leave null */ } }
    if (!nc.ok) {
        console.log(`  ⚠ could not read the registrar's nftCollection() (${nc.err}). If the`);
        console.log(`    fixtures below never get an item, start there.`);
    } else if (wired === null) {
        die(`the registrar has NO nftCollection set, so issueName skips sendMint entirely\n` +
            `    (registrar :1481) and no fixture registered here will ever GET an item.\n` +
            `    R24-4: wiring is a TWO-STEP HANDSHAKE now. setNftCollectionBody(${eq(COLLECTION)})\n` +
            `    only STAGES the pointer; send announceMinterBody() to the collection to make\n` +
            `    it live. nftCollection() reads null until the second step lands.`);
    } else if (!wired.equals(COLLECTION)) {
        die(`the registrar's nftCollection is ${eq(wired)}\n` +
            `    but ${DEP} names ${eq(COLLECTION)}.\n` +
            `    Every item address in this suite is derived from the collection, so the two\n` +
            `    must agree. Point OUT at the summary that matches the live wiring.`);
    } else {
        console.log(`  ✓ registrar -> collection wiring matches ${DEP}`);
    }
}

// The collection must trust the registrar as its minter, or a fixture's mint is
// refused at the collection with 402 and the item never appears.
{
    const m = await gm(COLLECTION, 'minter');
    let minter: Address | null = null;
    if (m.ok) { try { minter = m.stack!.readAddress(); } catch { /* leave null */ } }
    if (minter === null) {
        console.log(`  ⚠ could not read the collection's minter() — a fixture whose item never`);
        console.log(`    appears is most likely 402 ERR_NOT_MINTER at ${eq(COLLECTION)}.`);
    } else if (!minter.equals(REGISTRAR)) {
        console.log(`  ⚠ the collection's minter is ${eq(minter)}, not the registrar.`);
        console.log(`    A mint originated by the registrar will be REFUSED (402), so a fixture`);
        console.log(`    that is not already minted cannot get an item on this deployment.`);
    } else {
        console.log(`  ✓ collection minter == the registrar`);
    }
}

// The attestation is bound to the published normalization policy (V7-29). Read
// it rather than assuming 0 — a deployment that published one refuses every
// signature produced against the wrong value with 402.
let POLICY_HASH = 0n;
{
    const np = await gm(REGISTRAR, 'normalizationPolicy');
    if (np.ok) { try { POLICY_HASH = np.stack!.readBigNumber(); } catch { /* keep 0 */ } }
    console.log(`  ✓ normalizationPolicy() = ${hex(POLICY_HASH)}`);
}

// The signer only matters if a fixture still has to be registered, so this is a
// warning here and a `die` inside registerName().
{
    const chainSigner = await big(REGISTRAR, 'signerKey');
    if (SIGNER === null) {
        console.log(`  ⚠ ${SIGNER_ERR}. Fixtures that already exist are reused; a MISSING one`);
        console.log(`    cannot be registered without it.`);
    } else if (chainSigner !== null &&
               chainSigner !== BigInt('0x' + SIGNER.publicKey.toString('hex'))) {
        console.log(`  ⚠ the registrar trusts signer key`);
        console.log(`      ${hex(chainSigner)}`);
        console.log(`    but SIGNER_SEED derives`);
        console.log(`      ${hex(BigInt('0x' + SIGNER.publicKey.toString('hex')))}`);
        console.log(`    Every issuance path verifies an attestation, so a MISSING fixture cannot`);
        console.log(`    be registered. Already-registered ones are still reused.`);
        SIGNER = null;
        SIGNER_ERR = 'SIGNER_SEED does not match the registrar\'s signerKey()';
    } else {
        console.log(`  ✓ SIGNER_SEED matches the registrar's signerKey()`);
    }
}

let COMMIT_MIN_DELAY = 60, COMMIT_MAX_AGE = 86400;
{
    const ct = await gm(REGISTRAR, 'commitTiming');
    if (ct.ok) {
        try { COMMIT_MIN_DELAY = ct.stack!.readNumber(); COMMIT_MAX_AGE = ct.stack!.readNumber(); }
        catch { /* keep the defaults */ }
    }
    console.log(`  ✓ commit timing  minDelay ${COMMIT_MIN_DELAY}s  maxAge ${COMMIT_MAX_AGE}s`);
}

await readNodeFees();

// --------------------------------------------------------------- the money
async function quoteRegister(units: number, years: number): Promise<bigint | null> {
    return big(REGISTRAR, 'priceRegister', [intArg(BigInt(units)), intArg(BigInt(years))]);
}
async function quoteRegOps(bytes: number): Promise<bigint> {
    const v = await big(REGISTRAR, 'registerOpsBudget', [intArg(BigInt(bytes))]);
    return v ?? toNano('0.4');
}

/** Every transfer this suite sends is floor + headroom; there is exactly one number. */
const FORWARD_TON = toNano('0.02');
const XFER_VALUE = FORWARD_TON + TRANSFER_FLOOR_OVERHEAD + toNano('0.3');

const regXfer = ((await quoteRegister(XFER.units, 1)) ?? 0n) + await quoteRegOps(XFER.bytes);
const regPayl = ((await quoteRegister(PAYL.units, 1)) ?? 0n) + await quoteRegOps(PAYL.bytes);

// Worst case, assuming nothing is registered and nothing comes back. A refused
// probe's value is NOT counted as income: the item throws, so on a NON-bounceable
// probe that money stays at the item — which is the point of FLOOR-3.
const BISECT_FLOAT = DO_BISECT ? toNano('0.3') * BigInt(BISECT_PROBES) : 0n;
// R16-4 spends one transfer per search attempt plus the SAFE-BOUND probe, and it
// TOPS THE ITEM UP between attempts — once to an over-funded calibration balance
// (~0.8 GRAM) and then into the window (~0.2 each), plus a SetRecord per attempt.
const R164_FLOAT = SKIP_R164 ? 0n
    : XFER_VALUE * BigInt(R164_ATTEMPTS + 2) + toNano('1') + toNano('0.3') * BigInt(R164_ATTEMPTS + 2);
const BUDGET_W1 = regXfer + regPayl
                + BISECT_FLOAT
                + XFER_VALUE * 8n           // happy path, self-transfer, refusals, resets
                + R164_FLOAT
                + toNano('2')               // commits, records, item top-ups
                + toNano('8');              // gas + headroom
const BUDGET_W2 = XFER_VALUE * 6n + toNano('3');
const BUDGET_W3 = toNano('0.5');            // it only RECEIVES; funded so the delta is defined
const BUDGET_W4 = XFER_VALUE * 3n + ADOPT_ITEM_MIN_VALUE + toNano('3');

console.log('\n  ── BUDGET (worst case; a refused probe is never counted as income) ──');
console.log(`    fixtures (2 registrations)    ${ton(regXfer + regPayl)}`);
console.log(`    value-floor bisection         ${ton(BISECT_FLOAT)}` +
            (DO_BISECT ? `  (up to ${BISECT_PROBES} probes)` : '  (BISECT=0)'));
console.log(`    transfers + refusal float     ${ton(XFER_VALUE * 8n)}`);
console.log(`    R16-4 window search           ${ton(R164_FLOAT)}` +
            (SKIP_R164 ? '  (SKIP_R164=1)' : `  (up to ${R164_ATTEMPTS} attempts + the safe bound)`));
console.log(`    gas + headroom                ${ton(toNano('10'))}`);
console.log(`    ------------------------------------------`);
console.log(`    ${W1.label} needs                ${ton(BUDGET_W1)}`);
console.log(`    ${W2.label} needs                    ${ton(BUDGET_W2)}`);
console.log(`    ${W3.label} needs                ${ton(BUDGET_W3)}`);
console.log(`    ${W4.label} needs                 ${ton(BUDGET_W4)}`);
console.log(`    ${WM.label} needs              0 TON — it is a DESTINATION only, and the`);
console.log(`                                  item must refuse the transfer to it (333).`);

for (const [a, floor] of [[W1, BUDGET_W1], [W2, BUDGET_W2], [W3, BUDGET_W3],
                          [W4, BUDGET_W4]] as [Actor, bigint][]) {
    if (!await ensureFunded(a, floor)) {
        const ask = Math.ceil(Number(floor) / 1e9) + 20;
        die(`${a.label} (${eq(a.address)}) cannot cover this run and the localnet faucet\n` +
            `    could not top it up. Fund it by hand, then re-run:\n\n` +
            `        npx tsx scripts/fund-localnet.ts ${uq(a.address)} ${ask}\n\n` +
            `    (the UQ form is deliberate — a faucet send to the EQ form of an account that\n` +
            `     does not exist yet BOUNCES BACK on a real node. fund-localnet.ts defaults to\n` +
            `     the MASTERCHAIN faucet, which is the only pair MyLocalTon funds at genesis.)`);
    }
}

// ============================================================ 1. THE FIXTURES
console.log('\n  ── 1. FIXTURES ──');
console.log('  Anything already registered to wallet 1 is reused, and a name an interrupted');
console.log('  run left on the buyer is transferred back, so this is re-runnable.');

/** commit -> wait commitMinDelay -> reveal. The localnet-name.ts flow, factored. */
async function registerName(c: NameCtx, years: number): Promise<boolean> {
    if (SIGNER === null)
        die(`${c.key} "${c.name}" is not registered and cannot be: ${SIGNER_ERR}.\n` +
            `    Pass the deployment's seed:\n` +
            `        SIGNER_SEED=<64 hex chars> MNEMONIC="…" npx tsx ${process.argv[1]}\n` +
            `    (${DEP} records it under "signerSeed".)\n` +
            `    Or point the fixture at a name this mnemonic already holds:\n` +
            `        ${c.key}="<other emoji name>"`);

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
                 `    Pass another:  ${c.key}="<other emoji name>"`);
    }

    const salt = BigInt('0x' + Buffer.from(c.name + ':r16-nft').toString('hex')
                        .slice(0, 32).padEnd(32, '0'));
    const cmt = commitmentHash(c.hash, salt, W1.address);
    // A commitment from a previous, abandoned run is still live for commitMaxAge
    // and Commit refuses a duplicate (417), so reuse it instead of colliding.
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
        if (!await send(W1, REGISTRAR, toNano('0.1'), commitBody(cmt, nextQid()), `Commit ${c.name}`))
            return false;
        console.log(`     waiting out commitMinDelay (${COMMIT_MIN_DELAY}s) …`);
        await sleep((COMMIT_MIN_DELAY + 8) * 1000);
    }

    const price = (await quoteRegister(c.units, years)) ?? 0n;
    const ops = await quoteRegOps(c.bytes);
    const value = price + ops + toNano('1');   // the excess is refunded by refundExcess
    // R16-12: signAttestationV2 writes a MODULE-GLOBAL `_lastAttested`, so
    // sigValidUntil is computed once here and passed to BOTH the signer and the
    // body. Never let either default.
    const sigValidUntil = (await chainNow()) + 1800;   // MAX_SIG_WINDOW is 3600
    console.log(`  ${c.name}: reveal ${years}y — price ${ton(price)} + ops ${ton(ops)}, sending ${ton(value)}`);
    if (!await send(W1, REGISTRAR, value, revealBody({
        queryId: nextQid(), nameHash: c.hash, salt, emojiCount: c.units, numYears: years,
        newOwner: W1.address, name: c.name, content: c.content, sigValidUntil,
        signature: signAttestationV2(c.hash, c.units, c.content, SIGNER.secretKey,
                                     sigValidUntil, REGISTRAR, W1.address, POLICY_HASH   /* R24-1: the payer */, ATT_PURPOSE.reveal),
    }), `Reveal ${c.name} +${years}y`)) return false;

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
    return true;
}

/** Put a wallet record on the name's item, so the record-survival checks have data. */
async function ensureRecord(c: NameCtx): Promise<boolean> {
    if (await itemHasWalletRecord(c)) {
        console.log(`  ✓ ${c.name} already carries a wallet record`);
        return true;
    }
    // The registry knowing the name and the ITEM existing are different
    // transactions — sendMint is a separate downstream message — so writing off
    // the registry read races the mint and lands as 405 ERR_NOT_INIT.
    const up = await until(`${c.name}'s item to be minted`,
        () => readItem(c), v => v.ok && v.deployed, 30, 3000);
    if (!up.hit) {
        console.log(`  ⚠ ${c.name}'s item at ${eq(c.item)} is still uninitialised.`);
        console.log(`    sendMint is NoBounce and unacknowledged, so the registrar never learns a`);
        console.log(`    mint was dropped. The permissionless repair is AdoptItem (adoptItemBody,`);
        console.log(`    >= ${ton(ADOPT_ITEM_MIN_VALUE)}), which re-mints from the record the registrar holds.`);
        return false;
    }
    if (!await send(W1, c.item, toNano('0.1'),
        itemSetRecordBody({ queryId: nextQid(), category: CATEGORY_WALLET, record: walletRecordCell(W1.address) }),
        `SetRecord wallet -> wallet 1 on ${c.name}`)) return false;
    const ok = await until(`${c.name}'s wallet record to land`,
        () => itemHasWalletRecord(c), v => v, 25, 3000);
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

/**
 * Bring a fixture back to wallet 1. An interrupted run leaves it on the buyer,
 * and every section below assumes wallet 1 holds it.
 */
async function resetToW1(c: NameCtx, holder: Actor): Promise<boolean> {
    console.log(`  ⚠ ${c.name} is held by ${holder.label} — a previous run left it there. Resetting.`);
    if (!await ensureFunded(holder, XFER_VALUE + toNano('1'))) return false;
    if (!await send(holder, c.item, XFER_VALUE, transferBody({
        queryId: nextQid(), newOwner: W1.address, responseDestination: holder.address,
        forwardTonAmount: FORWARD_TON,
    }), `reset transfer: ${c.name} -> wallet 1`)) return false;
    const back = await until(`${c.name} to return to wallet 1`,
        () => readItem(c), v => v.ok && v.owner !== null && v.owner.equals(W1.address));
    if (!back.hit) {
        console.log(`  ⚠ the reset transfer did not land. AskTransfer throws: 401 not owner ·`);
        console.log(`    403 reserved · 410 past grace · 412 value below forwardTonAmount + ` +
                    `${fromNano(TRANSFER_FLOOR_OVERHEAD)} GRAM ·`);
        console.log(`    333 non-basechain owner · 708 body ends before forward_payload.`);
        return false;
    }
    // The transfer also relays SyncOwner upward; wait for it so the baseline is
    // not failed on a race this reset itself created.
    await until('the registrar to follow the reset',
        () => readReg(c), v => v.ok && v.owner !== null && v.owner.equals(W1.address), 30, 3000);
    console.log(`  ✓ ${c.name} is back on wallet 1`);
    return true;
}

/** Register if missing, reset if it drifted, and report the final view. */
async function prepare(c: NameCtx, needRecord: boolean): Promise<{ reg: RegView; item: ItemView }> {
    let reg = await readReg(c);
    if (!reg.ok) die(`cannot read the registry for ${c.key} "${c.name}" — ${reg.err}`);
    if (!reg.exists) {
        await registerName(c, 1);
        reg = await readReg(c);
    }
    let item = await readItem(c);
    if (!item.ok || !item.deployed) {
        const up = await until(`${c.name}'s item to be minted`,
            () => readItem(c), v => v.ok && v.deployed, 30, 3000);
        item = up.last ?? item;
    }
    if (!item.ok || !item.deployed)
        die(`${c.key} "${c.name}" is in the registry but its NFT item is not usable.\n` +
            `    item   ${eq(c.item)}\n` +
            `    reason ${item.err || 'get_name_data returned owner = null (never minted)'}\n\n` +
            `    If the registry knows the name, the repair is the permissionless AdoptItem\n` +
            `    (adoptItemBody, >= ${ton(ADOPT_ITEM_MIN_VALUE)}). If it does NOT, the item CODE in build/ differs\n` +
            `    from the deployed collection's and ${eq(c.item)} is derived\n` +
            `    from the wrong code, so it points at nothing. Rebuild and redeploy.`);

    const holder = [W2, W3, W4].find(a => item.owner!.equals(a.address));
    if (holder) {
        if (!await resetToW1(c, holder)) {
            die(`could not bring ${c.key} "${c.name}" back to wallet 1 from ${holder.label}.\n` +
                `    Every section below transfers it, so it must start there. Fund ${holder.label}\n` +
                `    (${uq(holder.address)}) and re-run, or pass a different fixture:\n` +
                `        ${c.key}="<other emoji name>"`);
        }
        item = await readItem(c);
        reg = await readReg(c);
    } else if (!item.owner!.equals(W1.address)) {
        die(`${c.key} "${c.name}" is held by ${eq(item.owner!)}, which is none of this\n` +
            `    script's wallets. This suite transfers it, so it must hold it. Point MNEMONIC at\n` +
            `    the holder, or pass a different fixture:  ${c.key}="<other emoji name>"`);
    }
    if (needRecord && !await ensureRecord(c))
        die(`could not put a wallet record on ${c.name}. The record-survival checks\n` +
            `    (SELF-3, SYNC-2, XF-6, R164-5) measure whether an operation destroys records,\n` +
            `    and with none set there is nothing to measure.`);
    return { reg: await readReg(c), item: await readItem(c) };
}

// The R16-13 probe's name must genuinely not be registered, or the "unminted"
// item it derives is a LIVE holder's asset.
{
    const u = await readReg(UNMINTED);
    if (!u.ok) die(`cannot read the registry for ${UNMINTED.key} — ${u.err}`);
    if (u.exists)
        die(`${UNMINTED.key} "${UNMINTED.name}" IS registered (owner ${short(u.owner)}).\n` +
            `    GET-11 deploys an OWNER-LESS item at its canonical address to reproduce R16-13,\n` +
            `    which would be pointed at somebody's live asset. Pass an unregistered name:\n` +
            `        ${UNMINTED.key}="<other emoji name>"`);
    console.log(`  ✓ ${UNMINTED.name} is unregistered — usable as the R16-13 probe`);
}

const X = await prepare(XFER, true);
const P = await prepare(PAYL, false);
console.log(`  ✓ ${XFER.name}  owner ${short(X.item.owner)}  expiry ${ts(X.item.expiresAt)}  ` +
            `records ${X.item.recordCount}`);
console.log(`  ✓ ${PAYL.name}  owner ${short(P.item.owner)}  expiry ${ts(P.item.expiresAt)}  ` +
            `records ${P.item.recordCount}`);

assert('BASE-1', 'item index == the nameHash the registry is keyed by (both fixtures)',
    X.item.index === XFER.hash && P.item.index === PAYL.hash,
    `${XFER.name}: item 0x${X.item.index.toString(16)} vs nameHash 0x${XFER.hash.toString(16)}\n` +
    `${PAYL.name}: item 0x${P.item.index.toString(16)} vs nameHash 0x${PAYL.hash.toString(16)}\n` +
    `A mismatch means the item was derived from the wrong code or the wrong collection,\n` +
    `and every address in this run points at the wrong account.`);

assert('BASE-2', 'registry owner == item owner (both fixtures)',
    X.reg.owner !== null && X.item.owner !== null && X.reg.owner.equals(X.item.owner) &&
    P.reg.owner !== null && P.item.owner !== null && P.reg.owner.equals(P.item.owner),
    `${XFER.name}: registry ${short(X.reg.owner)} vs item ${short(X.item.owner)}\n` +
    `${PAYL.name}: registry ${short(P.reg.owner)} vs item ${short(P.item.owner)}\n` +
    `The two contracts describe different holders (R13X-1 desync). SYNC-* below is the\n` +
    `repair path; nothing in between is interpretable until they agree.`);

assert('BASE-3', 'registry syncNonce == item syncNonce (the F-12 / R14-3 gate input)',
    X.reg.syncNonce === X.item.syncNonce && P.reg.syncNonce === P.item.syncNonce,
    `${XFER.name}: registry ${X.reg.syncNonce} item ${X.item.syncNonce}\n` +
    `${PAYL.name}: registry ${P.reg.syncNonce} item ${P.item.syncNonce}\n` +
    `SYNC-3 needs them EQUAL for the relay to be accepted (the registrar drops a relay\n` +
    `echoing any other nonce, and drops 0 outright), and SYNC-6 needs them equal for\n` +
    `AdoptItem to be correctly refused with 421.`);

assert('BASE-4', 'the transfer fixture carries exactly one wallet record',
    X.item.recordCount === 1 && X.item.hasRecords,
    `recordCount ${X.item.recordCount}, hasRecords ${X.item.hasRecords}.\n` +
    `SELF-3, SYNC-2, XF-6 and R164-5 all assert against this baseline.`);

assert('BASE-5', 'neither fixture is RESERVED (a reserved item refuses every transfer, 403)',
    !X.item.isReserved && !P.item.isReserved,
    `${XFER.name}: isReserved ${X.item.isReserved}\n${PAYL.name}: isReserved ${P.item.isReserved}\n` +
    `R7-5/R8-11 make the flag write-once ON at first init, so a reserved fixture is\n` +
    `permanently non-transferable and every transfer row below would read 403.`);

// ============================== 2. TEP-62 / TEP-64 / TEP-66 GETTERS =========
// Deliberately FIRST, while the fixtures are pristine: every one of these is
// what a marketplace or an indexer reads, and reading them after eight
// transfers would measure this script's own leftovers rather than the shipping
// state.
console.log('\n  ── 2. TEP-62 / 64 / 66 GETTERS ──');

// ---- GET-1..4  get_nft_data --------------------------------------------------
// TEP-62: (init?:int, index:int, collection_address:slice, owner_address:slice,
//          individual_content:cell). emoji_nft_item.tolk :887.
{
    const r = await gm(XFER.item, 'get_nft_data');
    if (!r.ok) {
        const noData = `get_nft_data is unreadable on ${eq(XFER.item)} — ${r.err}`;
        for (const [id, label] of [
            ['GET-1', 'get_nft_data init flag is true and index == nameHash'],
            ['GET-2', 'get_nft_data collection_address == the deployed collection'],
            ['GET-3', 'get_nft_data owner_address == the registry owner'],
            ['GET-4', 'get_nft_data individual_content == the TEP-64 URI suffix for the name'],
        ] as [string, string][]) say(id, label, 'SKIP', noData);
    } else {
        let init: boolean | null = null, idx: bigint | null = null;
        let coll: Address | null = null, owner: Address | null = null;
        let content: Cell | null = null, shapeErr = '';
        try {
            init = r.stack!.readBoolean();
            idx = r.stack!.readBigNumber();
            coll = r.stack!.readAddress();
            owner = r.stack!.readAddressOpt();
            content = r.stack!.readCellOpt();
        } catch (e: any) { shapeErr = `stack shape — ${e?.message ?? e}`; }

        console.log(`  get_nft_data(${XFER.name})`);
        console.log(`    init                ${init}`);
        console.log(`    index               0x${(idx ?? 0n).toString(16).padStart(64, '0')}`);
        console.log(`    collection_address  ${coll ? eq(coll) : '(unreadable)'}`);
        console.log(`    owner_address       ${owner ? eq(owner) : '(null / addr_none)'}`);
        console.log(`    individual_content  ${content ? content.bits.length + ' bits, ' +
                                                content.refs.length + ' refs' : '(none)'}`);

        assert('GET-1', 'get_nft_data init flag is true and index == nameHash',
            init === true && idx === XFER.hash,
            `init ${init}, index 0x${(idx ?? 0n).toString(16)} vs nameHash 0x${XFER.hash.toString(16)}.\n` +
            `${shapeErr}\nThe index IS the nameHash by construction (emoji_nft_item.tolk :143), and\n` +
            `an indexer keys on it — a drift here breaks every marketplace listing for the name.`);

        assert('GET-2', 'get_nft_data collection_address == the deployed collection',
            coll !== null && coll.equals(COLLECTION),
            `got ${coll ? eq(coll) : '(unreadable)'}, expected ${eq(COLLECTION)}.\n` +
            `TEP-62 readers verify an item by re-deriving its address from this field; a\n` +
            `wrong value makes the item unverifiable and every marketplace treats it as fake.`);

        assert('GET-3', 'get_nft_data owner_address == the registry owner',
            owner !== null && X.reg.owner !== null && owner.equals(X.reg.owner) &&
            X.item.owner !== null && owner.equals(X.item.owner),
            `get_nft_data ${short(owner)}, get_name_data ${short(X.item.owner)}, ` +
            `registry ${short(X.reg.owner)}.\n` +
            `The two item getters read the SAME storage field, so a disagreement between them\n` +
            `is a getter defect; a disagreement with the registry is the R13X-1 desync.`);

        // The registrar mints with `msg.content` — the ATTESTED cell, which every
        // issuance path builds as uriSuffixCell(name) (V7-31). GET-10 then proves
        // the collection concatenates it onto commonContent correctly.
        const wantSuffix = XFER.content;
        assert('GET-4', 'get_nft_data individual_content == the TEP-64 URI suffix for the name',
            content !== null && content.equals(wantSuffix),
            `got ${content ? content.toBoc().toString('base64') : '(none)'}\n` +
            `expected ${wantSuffix.toBoc().toString('base64')}  (uriSuffixCell("${XFER.name}"))\n` +
            `V7-31: this cell is CONCATENATED into a URI, so it must be RAW percent-encoded\n` +
            `bytes with no TEP-64 tag. A leading 0x00 here is the tep64ValueCell mix-up that\n` +
            `produced "…/item/\\u0000🚀🌙" and a blank tile on every marketplace.`);
    }
}

// ---- GET-5  get_static_data -> report_static_data ----------------------------
// TEP-62 message pair, NOT a get-method: AskStaticData 0x2fcb26a2 in,
// ReportStaticData 0x8b771735 back to the sender. emoji_nft_item.tolk :196-204, :851.
{
    const qid = nextQid();
    const sent = await send(W1, XFER.item, toNano('0.05'), getStaticDataBody(qid),
                            `get_static_data on ${XFER.name} (queryId ${qid})`);
    if (!sent) {
        say('GET-5', 'get_static_data -> report_static_data, right opcode and query_id echo',
            'SKIP', 'the external message never landed');
    } else {
        const rep = await inboundOn(W1.address, Op.reportStaticData, qid);
        let idx: bigint | null = null, coll: Address | null = null, parseErr = '';
        if (rep.found) {
            try {
                const s = rep.body.beginParse();
                s.loadUint(32);              // op, already matched by inboundOn
                s.loadUintBig(64);           // queryId, already matched by inboundOn
                idx = s.loadUintBig(256);
                coll = s.loadAddress();
            } catch (e: any) { parseErr = `body — ${e?.message ?? e}`; }
        }
        assert('GET-5', 'get_static_data -> report_static_data, right opcode and query_id echo',
            rep.found && idx === XFER.hash && coll !== null && coll.equals(COLLECTION),
            (!rep.found
                ? `no reply carrying op 0x${Op.reportStaticData.toString(16)} with queryId ${qid} ` +
                  `arrived at ${eq(W1.address)} — ${rep.err}\n` +
                  `The item answers AskStaticData with CARRY_ALL_REMAINING_MESSAGE_VALUE |\n` +
                  `IGNORE_ERRORS, so a reply that cannot be paid for is DROPPED silently. That is\n` +
                  `the only way a well-formed request produces nothing.`
                : `index 0x${(idx ?? 0n).toString(16)} (want 0x${XFER.hash.toString(16)}), ` +
                  `collection ${coll ? eq(coll) : '(unreadable)'} (want ${eq(COLLECTION)}). ${parseErr}`));
        if (rep.found)
            console.log(`         reply carried ${gram(rep.value)} from ${short(rep.src)}`);
    }
}

// ---- GET-6 / GET-7  TEP-66 royalty -------------------------------------------
// The royalty lives on the COLLECTION, not the item: royalty_params() at
// emoji_nft_collection.tolk :1264 and the AskRoyaltyParams 0x693d3950 ->
// ReportRoyaltyParams 0xa8cb00ad pair at :364-373, :647.
let royNum = -1, royDen = -1;
let royDest: Address | null = null;
{
    const r = await gm(COLLECTION, 'royalty_params');
    // One emission per id, always: a partial parse must not produce BOTH the SKIP
    // and the assertion.
    let royShape = '';
    if (!r.ok) {
        say('GET-6', 'royalty_params() is well-formed (0 <= numerator <= denominator, denominator > 0)',
            'SKIP', `royalty_params is unreadable — ${r.err}`);
    } else {
        try { royNum = r.stack!.readNumber(); royDen = r.stack!.readNumber(); royDest = r.stack!.readAddress(); }
        catch (e: any) { royShape = `stack shape — ${e?.message ?? e}`; }
        if (royShape) {
            say('GET-6', 'royalty_params() is well-formed (0 <= numerator <= denominator, denominator > 0)',
                'SKIP', royShape);
        } else {
            const pct = royDen > 0 ? ((royNum / royDen) * 100).toFixed(2) : '?';
            console.log(`  royalty_params()  ${royNum}/${royDen} = ${pct}%  -> ${royDest ? eq(royDest) : '(none)'}`);
            assert('GET-6', 'royalty_params() is well-formed (0 <= numerator <= denominator, denominator > 0)',
                royDen > 0 && royNum >= 0 && royNum <= royDen && royDest !== null,
                `numerator ${royNum}, denominator ${royDen}, destination ${short(royDest)}.\n` +
                `assertRoyaltyValid (collection :254) rejects numerator > denominator and caps the\n` +
                `share at ROYALTY_MAX_BPS 3000 (30%). A marketplace divides by the denominator, so\n` +
                `a zero there is a division by zero at sale time.`);
        }
    }

    const qid = nextQid();
    const sent = await send(W1, COLLECTION, toNano('0.05'), getRoyaltyParamsBody(qid),
                            `AskRoyaltyParams on the collection (queryId ${qid})`);
    if (!sent) {
        say('GET-7', 'AskRoyaltyParams -> ReportRoyaltyParams echoes query_id and matches the getter',
            'SKIP', 'the external message never landed');
    } else {
        const rep = await inboundOn(W1.address, Op.reportRoyaltyParams, qid);
        let n = -1, d = -1, dest: Address | null = null, parseErr = '';
        if (rep.found) {
            try {
                const s = rep.body.beginParse();
                s.loadUint(32); s.loadUintBig(64);
                n = s.loadUint(16); d = s.loadUint(16); dest = s.loadAddress();
            } catch (e: any) { parseErr = `body — ${e?.message ?? e}`; }
        }
        // If royalty_params() itself was unreadable there is nothing to compare
        // against, so the check degrades to "the reply is well-formed" rather than
        // failing against a sentinel.
        const haveGetter = royDen >= 0 && royDest !== null;
        assert('GET-7',
            haveGetter
                ? 'AskRoyaltyParams -> ReportRoyaltyParams echoes query_id and matches the getter'
                : 'AskRoyaltyParams -> ReportRoyaltyParams echoes query_id (getter unreadable, no cross-check)',
            rep.found && dest !== null && d > 0 &&
            (!haveGetter || (n === royNum && d === royDen && dest.equals(royDest!))),
            (!rep.found
                ? `no reply carrying op 0x${Op.reportRoyaltyParams.toString(16)} with queryId ${qid} ` +
                  `arrived — ${rep.err}\n` +
                  `The collection answers with CARRY_ALL_REMAINING_MESSAGE_VALUE | IGNORE_ERRORS\n` +
                  `(:647), so a reply it cannot pay for is dropped silently.`
                : `report ${n}/${d} -> ${short(dest)} vs getter ${royNum}/${royDen} -> ` +
                  `${short(royDest)}. ${parseErr}\n` +
                  `TEP-66 gives a marketplace two ways to read the same field. They must agree, or\n` +
                  `the cut a seller is quoted is not the cut the chain will take.`));
    }
}

// ---- GET-8  get_collection_data ----------------------------------------------
// TEP-62: (next_item_index:int, collection_content:cell, owner_address:slice).
// emoji_nft_collection.tolk :1076 returns -1 for non-sequential indexes, which
// is correct here: the index IS the nameHash.
{
    const r = await gm(COLLECTION, 'get_collection_data');
    if (!r.ok) {
        say('GET-8', 'get_collection_data: -1 (non-sequential) and a TEP-64 offchain content tag',
            'SKIP', `get_collection_data is unreadable — ${r.err}`);
    } else {
        let next: number | null = null, cc: Cell | null = null, admin: Address | null = null;
        let shapeErr = '';
        try { next = r.stack!.readNumber(); cc = r.stack!.readCell(); admin = r.stack!.readAddress(); }
        catch (e: any) { shapeErr = `stack shape — ${e?.message ?? e}`; }
        let tag = -1, ccText = '';
        if (cc) {
            try {
                const s = cc.beginParse();
                if (s.remainingBits >= 8) tag = s.loadUint(8);
                ccText = s.loadBuffer(Math.floor(s.remainingBits / 8)).toString('utf8');
            } catch { /* leave defaults */ }
        }
        console.log(`  get_collection_data()`);
        console.log(`    next_item_index     ${next}`);
        console.log(`    collection_content  tag 0x${tag < 0 ? '?' : tag.toString(16).padStart(2, '0')}  ` +
                    `${JSON.stringify(ccText.slice(0, 72))}`);
        console.log(`    owner_address       ${admin ? eq(admin) : '(unreadable)'}`);
        assert('GET-8', 'get_collection_data: -1 (non-sequential) and a TEP-64 offchain content tag',
            next === -1 && tag === 0x01 && admin !== null,
            `next_item_index ${next} (want -1), content tag 0x${tag < 0 ? '?' : tag.toString(16)} ` +
            `(want 0x01), owner ${short(admin)}. ${shapeErr}\n` +
            `V7-31: collection_content is returned VERBATIM, so it must carry the 0x01 offchain\n` +
            `tag itself. A leading 0x00 is the ONCHAIN dictionary tag and a conformant parser\n` +
            `then tries to read a Hashmap out of ASCII; no tag at all is not TEP-64 either.\n` +
            `next_item_index must be -1 because this collection's indexes are nameHashes, not a\n` +
            `sequence — a non-negative value tells an indexer to enumerate 0..N and find nothing.`);
    }
}

// ---- GET-9  get_nft_address_by_index -----------------------------------------
// The one getter every marketplace uses to go from a name to an account, and the
// one number this whole suite's addressing rests on.
{
    const r = await gm(COLLECTION, 'get_nft_address_by_index', [intArg(XFER.hash)]);
    let onChain: Address | null = null;
    if (r.ok) { try { onChain = r.stack!.readAddress(); } catch { /* leave null */ } }
    assert('GET-9', 'get_nft_address_by_index(nameHash) == the address the wrappers derive',
        onChain !== null && onChain.equals(XFER.item),
        `collection says ${onChain ? eq(onChain) : `(unreadable: ${r.err})`}\n` +
        `wrappers say   ${eq(XFER.item)}\n` +
        `itemAddress() hashes wrappers/EmojiNft.ts's itemInitStateCell against\n` +
        `build/emoji_nft_item.boc.b64; the collection hashes ItemInitState against the\n` +
        `itemCode in its OWN storage. A mismatch means either the deployed item code is not\n` +
        `the one in build/, or the two storage layouts have drifted (R12 appended recordCount\n` +
        `and records to all three; tests/R10WireFormat.spec.ts guards exactly that).`);
}

// ---- GET-10  get_nft_content -------------------------------------------------
// TEP-64 offchain concat: 0x01 + commonContent + ref(individualContent).
// emoji_nft_collection.tolk :1086. The trailing slash on commonContent is the
// whole composition, and it is the failure scripts/verify-metadata.ts exists for.
{
    const r = await gm(COLLECTION, 'get_nft_content', [intArg(XFER.hash), cellArg(XFER.content)]);
    let composed: Cell | null = null;
    if (r.ok) { try { composed = r.stack!.readCell(); } catch { /* leave null */ } }
    if (composed === null) {
        say('GET-10', 'get_nft_content composes 0x01 + base URI + suffix, with the slash in place',
            'SKIP', `get_nft_content is unreadable — ${r.ok ? 'unexpected stack' : r.err}`);
    } else {
        let tag = -1, prefix = '', suffix = '', parseErr = '';
        try {
            const s = composed.beginParse();
            tag = s.loadUint(8);
            prefix = s.loadBuffer(Math.floor(s.remainingBits / 8)).toString('utf8');
            if (composed.refs.length) {
                const t = composed.refs[0].beginParse();
                suffix = t.loadBuffer(Math.floor(t.remainingBits / 8)).toString('utf8');
            }
        } catch (e: any) { parseErr = `${e?.message ?? e}`; }
        const wantSuffix = encodeUriSuffix(XFER.name).toString('utf8');
        const uri = prefix + suffix;
        console.log(`  get_nft_content(${XFER.name})`);
        console.log(`    tag        0x${tag < 0 ? '?' : tag.toString(16).padStart(2, '0')}`);
        console.log(`    base URI   ${JSON.stringify(prefix)}`);
        console.log(`    suffix     ${JSON.stringify(suffix)}`);
        console.log(`    composed   ${uri}`);
        const slashOk = prefix.endsWith('/');
        const noDoubleSlash = !suffix.startsWith('/');
        assert('GET-10', 'get_nft_content composes 0x01 + base URI + suffix, with the slash in place',
            tag === 0x01 && slashOk && noDoubleSlash && suffix === wantSuffix &&
            !/[#?]/.test(suffix) && !parseErr,
            `tag 0x${tag < 0 ? '?' : tag.toString(16)} (want 0x01), base ends in "/" ${slashOk}, ` +
            `suffix starts with "/" ${!noDoubleSlash}\n` +
            `suffix ${JSON.stringify(suffix)}\nwant   ${JSON.stringify(wantSuffix)}  ` +
            `(encodeUriSuffix, which percent-encodes # and ?)\n` + (parseErr ? parseErr + '\n' : '') +
            `The collection prepends the 0x01 tag ITSELF, so commonContent must be RAW —\n` +
            `uriPrefixCell, not offchainContentCell. A base URI without its trailing slash\n` +
            `composes "https://host/item🎁🎯…" and every metadata fetch 404s, which is invisible\n` +
            `on chain and shows up as a blank tile. scripts/verify-metadata.ts walks the rest.`);
    }
}

// ---- GET-11  R16-13, INFORMATIONAL -------------------------------------------
// AUDIT_R16_BROAD_SUITE.md, INFORMATIONAL:
//   "get_nft_data returns TVM null for owner_address instead of addr_none, on a
//    permanently-active owner-less item that AdoptItem creates at a canonical
//    get_nft_address_by_index address — a conformant TEP-62 reader throws."
//
// The audit reached that state through AdoptItem, which needs a registered name
// whose item is out of step. The SAME state is reachable directly and without
// touching the registry at all: send a value-only message CARRYING THE ITEM'S
// STATE INIT to the canonical address. `onInternalMessage` returns immediately
// for a body under 32 bits (V7-26, the documented plain-GRAM top-up path), so
// the transaction succeeds with exit 0 and the account is left ACTIVE with
// `owner == null` — byte-identical to what an AdoptItem 405 leaves behind, and
// without depending on whether a state-init survives an ABORTED transaction.
//
// Harmless: a later real mint hits `InitOrReassign`'s first-init branch, whose
// reassign guard does not run while owner == null. The name is asserted
// unregistered above so this can never be pointed at a live holder's asset.
{
    let probe = await gm(UNMINTED.item, 'get_nft_data');
    if (!probe.ok) {
        console.log(`  deploying an OWNER-LESS item at ${eq(UNMINTED.item)} for the R16-13 probe`);
        console.log(`    (value-only + stateInit; the item's own top-up path, exit 0, owner stays null)`);
        const init: StateInit = { code: ITEM_CODE, data: itemInitStateCell(UNMINTED.hash, COLLECTION) };
        const ok = await send(W1, UNMINTED.item, toNano('0.1'), beginCell().endCell(),
                              `deploy owner-less item for ${UNMINTED.name}`, false, init);
        if (ok) {
            const up = await until('the owner-less item to answer get_nft_data',
                () => gm(UNMINTED.item, 'get_nft_data'), v => v.ok, 20, 3000);
            probe = up.last ?? probe;
        }
    }
    if (!probe.ok) {
        say('GET-11', 'R16-13/informational: get_nft_data on an UNMINTED item',
            'SKIP',
            `${eq(UNMINTED.item)} does not answer get_nft_data — ${probe.err}\n` +
            `An account that was never deployed answers NOTHING, which is a different and\n` +
            `less interesting failure than the one R16-13 describes: there the item IS active\n` +
            `(AdoptItem's Mint carries a state init, the handler then throws 405) and answers\n` +
            `with a TVM null where TEP-62 specifies addr_none. Reproduce it there instead.`);
    } else {
        // Read the RAW tuple. The whole finding is about the TYPE of item 3, so
        // readAddressOpt() — which papers over null and addr_none alike — is
        // exactly the wrong tool.
        const items: TupleItem[] = [];
        try { while (probe.stack!.remaining > 0) items.push(probe.stack!.pop()); }
        catch { /* take what we got */ }
        const kinds = items.map(i => i.type).join(', ');
        const ownerItem = items[3];
        const isTvmNull = ownerItem !== undefined && ownerItem.type === 'null';
        // What a conformant reader actually does with it. TupleReader.readAddress()
        // is `readCell().beginParse().loadAddress()`, so the failure is at the
        // TYPE level and happens before any bits are looked at.
        let readerVerdict = 'no owner_address slot in the stack at all';
        if (ownerItem !== undefined) {
            if (ownerItem.type === 'slice' || ownerItem.type === 'cell' || ownerItem.type === 'builder') {
                try {
                    const a = ownerItem.cell.beginParse().loadAddress();
                    readerVerdict = `loadAddress() parsed it as ${eq(a)}`;
                } catch (e: any) {
                    readerVerdict = `the slot IS a slice but loadAddress() threw: ${e?.message ?? e} ` +
                                    `(addr_none parses as null via loadMaybeAddress)`;
                }
            } else {
                readerVerdict = `the slot is a TVM \`${ownerItem.type}\`, not a slice — ` +
                                `TupleReader.readAddress() throws "Not a cell: ${ownerItem.type}"`;
            }
        }
        console.log(`  get_nft_data(${UNMINTED.name}) on the unminted item`);
        console.log(`    stack types         [${kinds}]`);
        console.log(`    owner_address slot  ${ownerItem ? ownerItem.type : '(missing)'}`);
        console.log(`    conformant reader   ${readerVerdict}`);
        console.log(`    TEP-62 says this field is a SLICE carrying addr_none (two zero bits),`);
        console.log(`    which parses cleanly; a TVM null is a different stack type and throws.`);
        say('GET-11',
            isTvmNull
                ? 'R16-13 REPRODUCED: get_nft_data answers TVM null for owner_address, not addr_none'
                : 'R16-13 NOT reproduced: owner_address is not a TVM null on this build',
            isTvmNull ? 'WARN' : 'PASS',
            isTvmNull
                ? `item ${eq(UNMINTED.item)} is ACTIVE with owner == null and answers\n` +
                  `    [${kinds}]\n` +
                  `A TEP-62 reader doing the equivalent of readAddress() on slot 3 throws rather\n` +
                  `than seeing addr_none. INFORMATIONAL and OPEN — it is reported here as a\n` +
                  `MEASUREMENT of the shipping build, not as a defect this script introduced.\n` +
                  `Reachable in production through AdoptItem on a name whose item was never\n` +
                  `minted: the Mint carries a state init, the item's adopt branch then throws 405\n` +
                  `ERR_NOT_INIT, and the account is left permanently active and owner-less at the\n` +
                  `canonical get_nft_address_by_index address.`
                : '');
    }
}

// ================================================= the refusal probe harness
/**
 * One refused message, fully measured.
 *
 * NON-BOUNCEABLE by default and on purpose. `AskTransfer` is not a paid handler
 * — every guard is `assert … throw`, there is no refundAndStop anywhere in
 * emoji_nft_item.tolk — and on TVM a throw returns the value ONLY when the
 * SENDER set the bounce flag. R8-12 verified OpenMask stripping it live. So with
 * the flag OFF, "the money came back" can only mean the contract sent it, and
 * "the money did not come back" is the measurement R16-5/informational is about
 * rather than an accident of this harness.
 *
 * `BOUNCEABLE_REFUSALS=1` runs the A/B control.
 */
interface Refusal {
    sent: boolean;
    tx: TxView;
    back: CameBack;
    senderDelta: bigint;
    itemDelta: bigint;
    before: ItemView;
    after: ItemView;
}
async function refusalProbe(c: NameCtx, from: Actor, value: bigint, body: Cell,
                            note: string, qid: bigint, op: number = Op.transfer): Promise<Refusal> {
    const before = await readItem(c);
    const senderBefore = await settledBalance(from.address);
    const itemBefore = await balanceOf(c.item);
    const sinceLt = await latestLt(from.address);
    const sent = await send(from, c.item, value, body, note, REFUSAL_BOUNCE);
    if (!sent) {
        return {
            sent: false, tx: NO_TX('the external message never landed'),
            back: { kind: 'unreadable', value: 0n, note: 'not sent' },
            senderDelta: 0n, itemDelta: 0n, before, after: before,
        };
    }
    const tx = await txFor(c.item, op, qid);
    // Once the item's transaction for THIS queryId exists, the outcome is final:
    // a non-zero exit wrote nothing, so the state read below is not a race.
    await sleep(4000);
    const after = await readItem(c);
    const senderAfter = await settledBalance(from.address);
    const itemAfter = await balanceOf(c.item);
    const back = await cameBack(from, c.item, sinceLt, qid);
    return {
        sent: true, tx, back,
        senderDelta: senderAfter - senderBefore,
        itemDelta: itemAfter - itemBefore,
        before, after,
    };
}

/** Did the probe leave the item's state EXACTLY as it found it? */
function stateUntouched(r: Refusal): boolean {
    const a = r.after, b = r.before;
    if (!a.ok || !b.ok) return false;
    return a.owner !== null && b.owner !== null && a.owner.equals(b.owner)
        && a.recordCount === b.recordCount && a.hasRecords === b.hasRecords
        && a.expiresAt === b.expiresAt && a.syncNonce === b.syncNonce
        && a.isReserved === b.isReserved;
}
function stateDiff(r: Refusal): string {
    const a = r.after, b = r.before;
    return `owner ${short(b.owner)} -> ${short(a.owner)} · records ${b.recordCount} -> ` +
           `${a.recordCount} · expiry ${b.expiresAt} -> ${a.expiresAt} · nonce ${b.syncNonce} -> ` +
           `${a.syncNonce} · reserved ${b.isReserved} -> ${a.isReserved}`;
}
function moneyLine(r: Refusal, value: bigint): string {
    return `sender delta ${r.senderDelta} nanoton (sent ${value})  ·  item delta ` +
           `${r.itemDelta} nanoton  ·  came back: ${r.back.kind} — ${r.back.note}`;
}
/** The exit code, or a legible reason there is none. */
function exitLine(tx: TxView): string {
    if (!tx.found) return `no transaction read (${tx.err})`;
    if (tx.exit === null) return `compute SKIPPED: ${tx.skipReason}`;
    return `exit ${tx.exit}`;
}

// ================================================== 3. THE REFUSAL SURFACE ===
console.log('\n  ── 3. REFUSALS (every probe NON-bounceable unless BOUNCEABLE_REFUSALS=1) ──');
console.log('  emoji_nft_item.tolk AskTransfer asserts, IN ORDER:');
console.log('    405 owner != null · 401 sender == owner · 403 !isReserved · 410 isWithinGrace');
console.log(`    333 newOwner is basechain · 412 value >= forwardTonAmount + ` +
            `${fromNano(TRANSFER_FLOOR_OVERHEAD)} GRAM · 708 forward_payload`);
console.log('  The ORDER matters: each probe below is built so that exactly one of them fires.');

// ---- REF-1 / REF-2  a NON-owner transfer -------------------------------------
{
    const qid = nextQid();
    const r = await refusalProbe(XFER, W4, XFER_VALUE, transferBody({
        queryId: qid, newOwner: W4.address, responseDestination: W4.address,
        forwardTonAmount: FORWARD_TON,
    }), `REF-1 transfer of ${XFER.name} sent by the STRANGER (must be refused)`, qid);

    if (!r.sent) {
        const noSend = 'the external message never landed';
        say('REF-1', 'a transfer from a NON-owner is refused with 401 ERR_NOT_OWNER', 'SKIP', noSend);
        say('REF-2', 'the refused non-owner transfer wrote nothing, and its value is measured', 'SKIP', noSend);
    } else {
        console.log(`         ${describeTx(r.tx)}`);
        console.log(`         ${moneyLine(r, XFER_VALUE)}`);
        if (!r.tx.found && !TX_READS) {
            say('REF-1', 'a transfer from a NON-owner is refused with 401 ERR_NOT_OWNER', 'WARN',
                `could not read the item's transaction (${TX_READS_NOTE || r.tx.err}), so the exit\n` +
                `code is unverifiable on this endpoint. The STATE assertion in REF-2 still holds\n` +
                `and is the property that matters; re-run against an HTTP API that serves\n` +
                `getTransactions with the transaction BOC to pin the code.`);
        } else {
            assert('REF-1', 'a transfer from a NON-owner is refused with 401 ERR_NOT_OWNER',
                r.tx.exit === ERR.NOT_OWNER,
                `${exitLine(r.tx)}, expected ${ERR.NOT_OWNER}.\n` +
                `A transfer accepted from anyone but the owner is theft of the name, and this is\n` +
                `the single guard standing in front of it (emoji_nft_item.tolk :611).`);
        }
        assert('REF-2', 'the refused non-owner transfer wrote nothing, and its value is measured',
            stateUntouched(r),
            `${stateDiff(r)}\n` +
            `A throw reverts the compute phase, so NOTHING may differ. Anything that does is a\n` +
            `write that escaped the assert.`);
        // The value half is a MEASUREMENT, not a pass/fail on the contract: the
        // item is documented as throwing, and this is what that costs a sender
        // whose wallet strips the bounce flag. FLOOR-3 states the finding.
        console.log(`         value handling: ${r.back.kind === 'none'
            ? `NOTHING came back. The ${fromNano(XFER_VALUE)} TON attachment stayed at the item ` +
              `(item delta ${r.itemDelta} nanoton).`
            : r.back.kind === 'bounce'
            ? `it BOUNCED (${gram(r.back.value)}) — but only because BOUNCEABLE_REFUSALS=1 set the flag.`
            : `${r.back.kind}: ${r.back.note}`}`);
    }
}

// ---- REF-3 / REF-4  forward_amount > message value ---------------------------
// Sent by the OWNER, to a BASECHAIN destination, so the 401/403/410/333 asserts
// all pass and the ONLY thing that can fire is the value floor at :1631.
{
    const qid = nextQid();
    const value = toNano('0.3');
    const forward = toNano('1');        // deliberately larger than the whole message
    const r = await refusalProbe(XFER, W1, value, transferBody({
        queryId: qid, newOwner: W2.address, responseDestination: W1.address,
        forwardTonAmount: forward,
    }), `REF-3 transfer of ${XFER.name} with forward_amount ${fromNano(forward)} > value ` +
        `${fromNano(value)} (must be refused)`, qid);

    if (!r.sent) {
        const noSend = 'the external message never landed';
        say('REF-3', 'forward_amount larger than the message value is refused with 412', 'SKIP', noSend);
        say('REF-4', 'the refused over-forward transfer wrote NOTHING before refusing', 'SKIP', noSend);
    } else {
        console.log(`         ${describeTx(r.tx)}`);
        console.log(`         ${moneyLine(r, value)}`);
        if (!r.tx.found && !TX_READS) {
            say('REF-3', 'forward_amount larger than the message value is refused with 412', 'WARN',
                `could not read the item's transaction (${TX_READS_NOTE || r.tx.err}). REF-4's state\n` +
                `assertion still holds and is the property that matters.`);
        } else {
            assert('REF-3', 'forward_amount larger than the message value is refused with 412',
                r.tx.exit === ERR.INSUFFICIENT_VALUE,
                `${exitLine(r.tx)}, expected ${ERR.INSUFFICIENT_VALUE} ERR_INSUFFICIENT_VALUE.\n` +
                `The assert is \`valueCoins >= forwardTonAmount + NOTIFY_VALUE + MIN_TRANSFER_GAS\`\n` +
                `(:1631). Accepting this would have the item promise ${fromNano(forward)} TON out of a\n` +
                `${fromNano(value)} TON message, so the ownership_assigned send fails in the ACTION\n` +
                `phase — after the ownership write, with no compute error to catch it.`);
        }
        assert('REF-4', 'the refused over-forward transfer wrote NOTHING before refusing',
            stateUntouched(r),
            `${stateDiff(r)}\n` +
            `THE ORDER IS THE POINT. The value assert sits BEFORE \`storage.owner = msg.newOwner\`\n` +
            `and before the record wipe, so a rejected transfer must be indistinguishable from a\n` +
            `message that never arrived. A changed owner or a dropped record here means the\n` +
            `guard moved below the write.`);
    }
}

// ---- REF-5 / REF-6  a MASTERCHAIN destination (R9-5, force_chain) ------------
// Sent by the OWNER with ample value, so 401/403/410 pass and 412 cannot fire —
// the workchain assert at :627 is the only one left.
{
    const qid = nextQid();
    const r = await refusalProbe(XFER, W1, XFER_VALUE, transferBody({
        queryId: qid, newOwner: WM.address, responseDestination: W1.address,
        forwardTonAmount: FORWARD_TON,
    }), `REF-5 transfer of ${XFER.name} to a MASTERCHAIN address (must be refused)`, qid);

    if (!r.sent) {
        const noSend = 'the external message never landed';
        say('REF-5', 'a transfer to a MASTERCHAIN address is refused with 333 (R9-5 force_chain)',
            'SKIP', noSend);
        say('REF-6', 'the refused masterchain transfer left ownership where it was', 'SKIP', noSend);
    } else {
        console.log(`         destination ${eq(WM.address)}  (workchain ${WM.workchain})`);
        console.log(`         ${describeTx(r.tx)}`);
        console.log(`         ${moneyLine(r, XFER_VALUE)}`);
        if (!r.tx.found && !TX_READS) {
            say('REF-5', 'a transfer to a MASTERCHAIN address is refused with 333 (R9-5 force_chain)',
                'WARN', `could not read the item's transaction (${TX_READS_NOTE || r.tx.err}). REF-6's\n` +
                `state assertion still holds and is the property that matters.`);
        } else {
            assert('REF-5', 'a transfer to a MASTERCHAIN address is refused with 333 (R9-5 force_chain)',
                r.tx.exit === ERR.BAD_WORKCHAIN,
                `${exitLine(r.tx)}, expected ${ERR.BAD_WORKCHAIN} ERR_BAD_WORKCHAIN.\n` +
                `R9-5: a transfer is IRREVERSIBLE — the item rebinds owner and relays SyncOwner\n` +
                `upward — so a masterchain destination puts the name behind an address no\n` +
                `basechain contract in this system can be sent to, with no admin recovery. 333 is\n` +
                `the code the reference nft-item.fc uses for force_chain, so an integrator that\n` +
                `already handles TEP-62 items sees the error it expects.\n` +
                `An exit of 0 HERE IS THE FINDING RE-OPENED, and the name is now on ${eq(WM.address)}.`);
        }
        assert('REF-6', 'the refused masterchain transfer left ownership where it was',
            stateUntouched(r),
            `${stateDiff(r)}\nIf the owner moved, the name is stranded on a masterchain address.`);
    }
}

// ---- REF-7  the value floor's own refusal, at exactly one nanoton under ------
// Stated separately from the bisection because it is the SHARP edge: the floor
// the contract computes is forwardTonAmount + NOTIFY_VALUE + MIN_TRANSFER_GAS,
// and this is the largest value that must still be refused.
//
// R20-1 MOVED THAT SUM 0.21 -> 0.04, and this probe is derived from the mirrored
// constants above rather than from a literal — so the number it sends is now
// 39999999 nanoton, not 209999999. The stale block made this check probe FIVE
// TIMES the real floor, where exit 0 is the CORRECT answer, and then report the
// contract as broken for giving it. The one-nanoton derivation was always right;
// only the constants it derived from were a round behind.
{
    const qid = nextQid();
    const forward = 0n;
    const oneUnder = TRANSFER_FLOOR_OVERHEAD - 1n;
    const r = await refusalProbe(XFER, W1, oneUnder, transferBody({
        queryId: qid, newOwner: W1.address, responseDestination: null, forwardTonAmount: forward,
    }), `REF-7 self-transfer of ${XFER.name} at ${oneUnder} nanoton — ONE under the floor`, qid);
    if (!r.sent) {
        say('REF-7', 'one nanoton under the computed floor is still refused (412)', 'SKIP',
            'the external message never landed');
    } else {
        console.log(`         ${describeTx(r.tx)}`);
        if (!r.tx.found && !TX_READS) {
            say('REF-7', 'one nanoton under the computed floor is still refused (412)', 'WARN',
                `could not read the item's transaction (${TX_READS_NOTE || r.tx.err}).`);
        } else {
            assert('REF-7', 'one nanoton under the computed floor is still refused (412)',
                r.tx.exit === ERR.INSUFFICIENT_VALUE && stateUntouched(r),
                `${exitLine(r.tx)} at ${oneUnder} nanoton, expected ${ERR.INSUFFICIENT_VALUE}.\n` +
                `${stateDiff(r)}\n` +
                `The contract's own arithmetic is NOTIFY_VALUE ${NOTIFY_VALUE} + MIN_TRANSFER_GAS ` +
                `${MIN_TRANSFER_GAS}\n= ${TRANSFER_FLOOR_OVERHEAD} nanoton with forward_amount 0. ` +
                `FLOOR-1 bisects for the real edge.`);
        }
    }
}

// ================================== 4. THE VALUE FLOOR, BISECTED ============
// AUDIT_R16_BROAD_SUITE.md, INFORMATIONAL:
//   "The item's 0.21 GRAM transfer floor appears in no integrator doc, and the
//    refusal is a `throw` — a bounce-stripping wallet loses its whole attachment."
//
// R20-1 HALVED THAT FINDING AND LEFT THE OTHER HALF STANDING. The floor is now
// 0.04 GRAM (NOTIFY_VALUE 0.02 + MIN_TRANSFER_GAS 0.02, item :172/:255), chosen
// so that Tonkeeper's 0.05 and MyTonWallet's 0.1 default transfer attachments
// both clear it — so the "a marketplace sends far less" half of R16-5 is closed
// by construction. What R20-1 did NOT do is write the number down anywhere or
// convert the refusal into a refund, so FLOOR-3 stays a WARN on those two
// grounds and on those two only.
//
// So the number is found by MEASUREMENT rather than restated from the source:
// the probes below binary-search the exact nanoton at which AskTransfer flips
// from refused to accepted, and only then is that number compared with the
// constants the contract adds up.
//
// The BRACKET is established by descent rather than declared, and it has a hard
// lower limit that is not the contract's: gas for an internal message is bought
// with the MESSAGE VALUE, so under the price of the compute phase the VM never
// starts and the node answers `compute SKIPPED: no-gas`. That is not a refusal
// — no assert ran — and anchoring a bracket there measures nothing. The descent
// therefore halves down from a known-accepted value until it sees a REAL exit
// 412, and stops above GAS_FLOOR_EST, which is derived from config param 21.
//
// The probes are SELF-transfers on purpose. The value assert (:1631) sits above
// every state write, and a self-transfer that is ACCEPTED changes nothing either
// — `ownerChanged` is false (R12-2), records are kept, the owner is already the
// owner — so ~30 probes can be spent on one live fixture without disturbing it.
// forward_amount is 0 and response_destination is null, so an accepted probe
// emits exactly one message (SyncOwner to the collection) and no excesses sweep.
console.log(`\n  ── 4. THE ${fromNano(TRANSFER_FLOOR_OVERHEAD)} GRAM VALUE FLOOR ──`);
console.log(`  contract arithmetic: forward_amount + NOTIFY_VALUE (${NOTIFY_VALUE}) + ` +
            `MIN_TRANSFER_GAS (${MIN_TRANSFER_GAS})`);
console.log(`  so with forward_amount = 0 the predicted floor is ${gram(TRANSFER_FLOOR_OVERHEAD)}`);
console.log(`  above it, relayValue() forwards the sender's surplus up to NOTIFY_MAX ` +
            `${gram(NOTIFY_MAX)},`);
console.log(`  so paying MORE funds a wider resolver fan-out and the rest returns via excesses.`);

/** One bisection probe. Returns the item's transaction, or a NO_TX. */
async function floorProbe(value: bigint, i: number, total: number): Promise<TxView> {
    const qid = nextQid();
    const ok = await send(W1, XFER.item, value, transferBody({
        queryId: qid, newOwner: W1.address, responseDestination: null, forwardTonAmount: 0n,
    }), `bisect ${i}/${total}: self-transfer at ${value} nanoton`, REFUSAL_BOUNCE);
    if (!ok) return NO_TX('the external message never landed');
    return txFor(XFER.item, Op.transfer, qid, 20, 2500);
}

/**
 * THREE OUTCOMES, NOT TWO — and the third is why the first live run of this
 * script mis-bracketed.
 *
 * The original bracket used 1 nanoton as the "definitely refused" end. On the
 * node it came back as `compute SKIPPED: no-gas`: gas for an internal message is
 * bought with the MESSAGE VALUE, so below the price of the compute phase the VM
 * never starts and NO assert can fire. That is not a refusal — it measures
 * nothing, and treating it as one puts a bogus lower bound on the search.
 *
 * So `nogas` is its own outcome and the meaning is "raise the bracket", never
 * "refused".
 */
type FloorOutcome = 'accepted' | 'refused' | 'nogas' | 'other' | 'unreadable';
function classifyFloor(t: TxView): FloorOutcome {
    if (!t.found) return 'unreadable';
    if (t.exit === null) return 'nogas';                     // compute phase skipped
    if (t.exit === 0) return 'accepted';
    if (t.exit === ERR.INSUFFICIENT_VALUE) return 'refused';
    return 'other';
}
const ACCEPTED = (t: TxView) => classifyFloor(t) === 'accepted';
const REFUSED = (t: TxView) => classifyFloor(t) === 'refused';

/**
 * The smallest message value whose compute phase can be expected to RUN on this
 * node, derived from param 21 rather than guessed. AskTransfer's compute is a
 * few thousand gas (address parse, one dict clear, three message builds); 25,000
 * is a comfortable ceiling for it, and the descent below stops well above this.
 */
const GAS_FLOOR_EST = FEES.ok ? FEES.gasPrice * 25000n : toNano('0.03');

let FLOOR_FOUND: bigint | null = null;
let FLOOR_NOTE = '';
const floorBefore = await readItem(XFER);

if (!DO_BISECT) {
    const why = 'BISECT=0 was set — the bisection costs up to ' + BISECT_PROBES + ' messages.';
    say('FLOOR-1', 'the exact value at which a transfer flips from refused to accepted', 'SKIP', why);
    say('FLOOR-2', 'the measured floor == NOTIFY_VALUE + MIN_TRANSFER_GAS exactly', 'SKIP', why);
    say('FLOOR-3', 'R16-5/informational: the floor is undocumented and the refusal is a throw',
        'SKIP', why);
    say('FLOOR-4', 'the bisection left the fixture untouched', 'SKIP', why);
} else if (!TX_READS) {
    const why = `the endpoint cannot serve getTransactions (${TX_READS_NOTE}), and a SELF-transfer\n` +
                `changes no state — so refused and accepted are indistinguishable without the\n` +
                `transaction's exit code. Re-run against ton-http-api, which serves the tx BOC.`;
    say('FLOOR-1', 'the exact value at which a transfer flips from refused to accepted', 'SKIP', why);
    say('FLOOR-2', 'the measured floor == NOTIFY_VALUE + MIN_TRANSFER_GAS exactly', 'SKIP', why);
    say('FLOOR-3', 'R16-5/informational: the floor is undocumented and the refusal is a throw',
        'SKIP', why);
    say('FLOOR-4', 'the bisection left the fixture untouched', 'SKIP', why);
} else {
    // ---- ESTABLISH THE BRACKET BY DESCENT, WITHOUT ASSUMING THE ANSWER -------
    //
    // The upper end is a value that is certainly accepted. From there, HALVE
    // until a probe comes back as a genuine 412, and that becomes the lower end.
    // Every accepted probe on the way down tightens the upper end for free, so
    // nothing is wasted and nothing about 0.21 is assumed — the search still
    // spans two orders of magnitude.
    //
    // The descent stops at GAS_FLOOR_EST. Below it a probe cannot run compute
    // (see classifyFloor), so it cannot tell refusal from anything else, and a
    // bracket anchored there would be a fiction.
    let budget = BISECT_PROBES;
    let hi = toNano('0.3');
    let lo = 0n;
    let loFound = false;
    let nogasAt = 0n;

    const hiTx = await floorProbe(hi, 1, BISECT_PROBES); budget--;
    console.log(`     upper end: ${hi} -> ${exitLine(hiTx)}`);

    if (classifyFloor(hiTx) === 'unreadable' && !TX_READS) {
        const why = `transaction reads failed on the first probe (${TX_READS_NOTE || hiTx.err}).\n` +
                    `A SELF-transfer changes no state, so refused and accepted are\n` +
                    `indistinguishable without the exit code. Re-run against ton-http-api.`;
        say('FLOOR-1', 'the exact value at which a transfer flips from refused to accepted', 'SKIP', why);
        say('FLOOR-2', 'the measured floor == NOTIFY_VALUE + MIN_TRANSFER_GAS exactly', 'SKIP', why);
        say('FLOOR-3', 'R16-5/informational: the floor is undocumented and the refusal is a throw',
            'SKIP', why);
    } else if (!ACCEPTED(hiTx)) {
        FLOOR_NOTE =
            `the upper end did not hold: ${hi} nanoton gave ${exitLine(hiTx)}, want exit 0.\n` +
            (REFUSED(hiTx)
                ? `0.3 GRAM was REFUSED, so the floor is above the search range — raise it and re-run.`
                : `That is neither 0 nor ${ERR.INSUFFICIENT_VALUE}: 333 means the fixture's owner is\n` +
                  `not basechain, 401 means wallet 1 is not the owner, 410 means the name lapsed.`);
        say('FLOOR-1', 'the exact value at which a transfer flips from refused to accepted',
            'FAIL', FLOOR_NOTE);
        say('FLOOR-2', 'the measured floor == NOTIFY_VALUE + MIN_TRANSFER_GAS exactly', 'SKIP',
            'the upper end did not hold — see FLOOR-1');
        say('FLOOR-3', 'R16-5/informational: the floor is undocumented and the refusal is a throw',
            'SKIP', 'the upper end did not hold — see FLOOR-1');
    } else {
        console.log(`     descending by halving to find a value that is genuinely REFUSED (412),`);
        console.log(`     stopping above the gas floor ${gram(GAS_FLOOR_EST)} — below that a probe`);
        console.log(`     cannot run compute at all and reports no-gas rather than a refusal.`);
        let probe = hi / 2n;
        while (budget > 0 && probe > GAS_FLOOR_EST) {
            const t = await floorProbe(probe, BISECT_PROBES - budget + 1, BISECT_PROBES);
            budget--;
            const k = classifyFloor(t);
            console.log(`     descent: ${probe} -> ${exitLine(t)}  [${k}]`);
            if (k === 'accepted') { hi = probe; probe = probe / 2n; continue; }
            if (k === 'refused') { lo = probe; loFound = true; break; }
            if (k === 'nogas') { nogasAt = probe; break; }
            FLOOR_NOTE = `descent probe at ${probe} nanoton gave ${exitLine(t)}, which is none of\n` +
                         `exit 0, exit ${ERR.INSUFFICIENT_VALUE} or a skipped compute.`;
            break;
        }
        if (!loFound && !FLOOR_NOTE && probe <= GAS_FLOOR_EST && nogasAt === 0n) nogasAt = probe;

        if (!loFound) {
            const why = FLOOR_NOTE ||
                `the descent reached ${nogasAt} nanoton without ever seeing a genuine 412.\n` +
                (nogasAt > 0n && nogasAt <= GAS_FLOOR_EST
                    ? `That is at or under this node's gas floor (${GAS_FLOOR_EST} nanoton = gasPrice ` +
                      `${FEES.ok ? FEES.gasPrice : '?'} x 25000 gas),\nso every value below it reports ` +
                      `compute SKIPPED rather than a refusal and the transfer\nfloor — if any — sits ` +
                      `underneath the smallest MEASURABLE value on this chain.`
                    : `Everything down to the gas floor was ACCEPTED, so the value assert at :1631 is\n` +
                      `not the binding constraint at all. The surviving upper bound is ${hi} nanoton.`);
            say('FLOOR-1', 'the exact value at which a transfer flips from refused to accepted',
                FLOOR_NOTE ? 'FAIL' : 'WARN', why);
            say('FLOOR-2', 'the measured floor == NOTIFY_VALUE + MIN_TRANSFER_GAS exactly', 'SKIP',
                'no refused lower bound was found — see FLOOR-1');
            say('FLOOR-3', 'R16-5/informational: the floor is undocumented and the refusal is a throw',
                'SKIP', 'no refused lower bound was found — see FLOOR-1');
            FLOOR_NOTE = FLOOR_NOTE || 'no refused lower bound';
        } else {
            console.log(`     bracket settled: [${lo} REFUSED, ${hi} ACCEPTED]  ` +
                        `(width ${hi - lo}, ${budget} probes left)`);
            console.log(`     lo was chosen by halving down from ${toNano('0.3')} and is the first ` +
                        `value that`);
            console.log(`     produced a real exit ${ERR.INSUFFICIENT_VALUE}; it sits ` +
                        `${lo - GAS_FLOOR_EST} nanoton above the gas floor, so its`);
            console.log(`     refusal is the CONTRACT's and not the VM declining to start.`);
        // Invariant: probe(lo) refused, probe(hi) accepted. Narrow to one nanoton.
        let steps = 0;
        let unreadable = false;
        while (hi - lo > 1n && budget > 0) {
            const mid = lo + (hi - lo) / 2n;
            const t = await floorProbe(mid, BISECT_PROBES - budget + 1, BISECT_PROBES);
            budget--; steps++;
            if (ACCEPTED(t)) { hi = mid; }
            else if (REFUSED(t)) { lo = mid; }
            else if (!t.found) {
                // The endpoint stopped answering. Not a contract defect.
                unreadable = true;
                FLOOR_NOTE = `transaction reads failed at ${mid} nanoton (${TX_READS_NOTE || t.err}).`;
                break;
            } else {
                FLOOR_NOTE = `probe at ${mid} nanoton gave ${exitLine(t)}, which is neither 0 nor ` +
                             `${ERR.INSUFFICIENT_VALUE} — the bisection cannot continue.`;
                break;
            }
            console.log(`     bracket now [${lo}, ${hi}]  (width ${hi - lo}, ${budget} probes left)`);
        }
        if (FLOOR_NOTE) {
            const surviving = `The surviving bracket is [${lo}, ${hi}] and the predicted floor ` +
                              `${TRANSFER_FLOOR_OVERHEAD} is\n` +
                              `${(lo < TRANSFER_FLOOR_OVERHEAD && TRANSFER_FLOOR_OVERHEAD <= hi)
                                  ? 'INSIDE it' : 'OUTSIDE it'}.`;
            say('FLOOR-1', 'the exact value at which a transfer flips from refused to accepted',
                unreadable ? 'SKIP' : 'FAIL', `${FLOOR_NOTE}\n${surviving}`);
            say('FLOOR-2', 'the measured floor == NOTIFY_VALUE + MIN_TRANSFER_GAS exactly', 'SKIP',
                'the bisection stopped early — see FLOOR-1');
            say('FLOOR-3', 'R16-5/informational: the floor is undocumented and the refusal is a throw',
                'SKIP', 'the bisection stopped early — see FLOOR-1');
        } else if (hi - lo > 1n) {
            say('FLOOR-1', 'the exact value at which a transfer flips from refused to accepted',
                'WARN',
                `ran out of probes after ${steps} steps with the bracket still [${lo}, ${hi}]\n` +
                `(width ${hi - lo} nanoton). Raise BISECT_PROBES to narrow it further; the\n` +
                `predicted floor ${TRANSFER_FLOOR_OVERHEAD} is ` +
                `${(lo < TRANSFER_FLOOR_OVERHEAD && TRANSFER_FLOOR_OVERHEAD <= hi)
                    ? 'INSIDE the surviving bracket' : 'OUTSIDE the surviving bracket'}.`);
            say('FLOOR-2', 'the measured floor == NOTIFY_VALUE + MIN_TRANSFER_GAS exactly', 'SKIP',
                'the bisection did not narrow to a single nanoton');
            say('FLOOR-3', 'R16-5/informational: the floor is undocumented and the refusal is a throw',
                'SKIP', 'the bisection did not narrow to a single nanoton');
        } else {
            FLOOR_FOUND = hi;   // the smallest ACCEPTED value
            console.log('');
            console.log('     ┌────────────────────────────────────────────────────────────┐');
            console.log(`     │  MEASURED TRANSFER FLOOR (forward_amount = 0)              │`);
            console.log(`     │    largest REFUSED value   ${lo.toString().padEnd(31)}│`);
            console.log(`     │    smallest ACCEPTED value ${hi.toString().padEnd(31)}│`);
            console.log(`     │                          = ${fromNano(hi).padEnd(31)}GRAM`);
            console.log('     └────────────────────────────────────────────────────────────┘');
            console.log('');
            say('FLOOR-1', `the transfer flips from refused to accepted at exactly ${hi} nanoton ` +
                           `(${fromNano(hi)} GRAM)`, 'PASS');
            assert('FLOOR-2', 'the measured floor == NOTIFY_VALUE + MIN_TRANSFER_GAS exactly',
                hi === TRANSFER_FLOOR_OVERHEAD,
                `measured ${hi}, contract arithmetic ${NOTIFY_VALUE} + ${MIN_TRANSFER_GAS} = ` +
                `${TRANSFER_FLOOR_OVERHEAD} (difference ${hi - TRANSFER_FLOOR_OVERHEAD}).\n` +
                `The assert at :1631 is \`valueCoins >= forwardTonAmount + NOTIFY_VALUE +\n` +
                `MIN_TRANSFER_GAS\`. A measured floor ABOVE it means something else is also\n` +
                `refusing; BELOW it means the assert is not the binding constraint.\n` +
                `Both constants are 0.02 since R20-1 (item :172, :255), so the expected sum is\n` +
                `40000000 — if this row prints 210000000 the mirrored block at the top of this\n` +
                `file has fallen behind the contract again, which is what it did before R25.`);
            // The finding itself. Stated as a WARN because it is INFORMATIONAL and
            // OPEN: nothing here is broken, and nothing here is written down either.
            say('FLOOR-3',
                'R16-5/informational REPRODUCED: the floor is undocumented and the refusal is a throw',
                'WARN',
                `A TEP-62 \`transfer\` to this item must carry at least\n` +
                `    forward_amount + ${TRANSFER_FLOOR_OVERHEAD} nanoton (${fromNano(TRANSFER_FLOOR_OVERHEAD)} GRAM)\n` +
                `and the measured edge is ${hi} nanoton, one nanoton above the largest refused\n` +
                `value ${lo}. That number appears in NO integrator document in this repo —\n` +
                `not FRONTEND_TOUCHPOINTS, not PRICING, not the wrapper's transferBody docstring.\n` +
                `\n` +
                `R20-1 CLOSED THE SHARP HALF OF THIS AND THE FINDING STILL STANDS. The floor was\n` +
                `0.21 GRAM when R16-5 was written, which no mainstream wallet's default transfer\n` +
                `attachment cleared; R20-1 cut NOTIFY_VALUE and MIN_TRANSFER_GAS to 0.02 each\n` +
                `(item :172, :255) precisely so that Tonkeeper's 0.05 and MyTonWallet's 0.1 both\n` +
                `do. So the "every marketplace under-funds by default" half is gone. What remains,\n` +
                `and is what this WARN is about, is that the number is still written down NOWHERE\n` +
                `and the refusal is still a throw — an integrator who hand-rolls a transfer at, say,\n` +
                `0.03 has no document to consult and loses the attachment rather than being told.\n` +
                `\n` +
                `AND THE REFUSAL IS A \`throw\`, NOT A REFUND. emoji_nft_item.tolk has no\n` +
                `refundAndStop anywhere: every AskTransfer guard is \`assert … throw\`. On TVM a\n` +
                `throw returns the value only if the SENDER set the bounce flag, and R8-12\n` +
                `verified OpenMask stripping it live. REF-7 above measured exactly that with the\n` +
                `flag off${REFUSAL_BOUNCE ? ' — except this run has BOUNCEABLE_REFUSALS=1, so it did NOT' : ''}.\n` +
                `A bounce-stripping wallet that under-funds a transfer therefore loses its whole\n` +
                `attachment, silently, with the name still where it was.\n` +
                `\n` +
                `INFORMATIONAL and OPEN. Reported as a MEASUREMENT of the shipping build.`);
            }
        }   // end: a REFUSED lower bound was established
    }       // end: the upper end held

    // Whatever the bisection concluded, it must not have moved the fixture.
    const floorAfter = await readItem(XFER);
    assert('FLOOR-4', 'the bisection left the fixture untouched (self-transfers write nothing)',
        floorAfter.ok && floorBefore.ok &&
        floorAfter.owner !== null && floorBefore.owner !== null &&
        floorAfter.owner.equals(floorBefore.owner) &&
        floorAfter.recordCount === floorBefore.recordCount &&
        floorAfter.expiresAt === floorBefore.expiresAt &&
        floorAfter.syncNonce === floorBefore.syncNonce,
        `owner ${short(floorBefore.owner)} -> ${short(floorAfter.owner)} · records ` +
        `${floorBefore.recordCount} -> ${floorAfter.recordCount} · nonce ${floorBefore.syncNonce} -> ` +
        `${floorAfter.syncNonce}\n` +
        `Every probe was a transfer to the CURRENT owner, so \`ownerChanged\` is false and R12-2's\n` +
        `guard must keep the records. A drop here is R12-2 regressed, and it would mean an\n` +
        `ordinary book-keeping self-transfer costs a holder their wallet binding.`);
}

// ============================ 5. SELF-TRANSFER, THE R12-2 PROPERTY ==========
// R12-2 pins this: "wipe only on a REAL change of owner. Wiping unconditionally
// also cleared the records of a holder transferring to THEMSELVES — which is not
// a hypothetical: it is the shape of every no-op or book-keeping transfer a
// wallet might make." Verified rather than assumed, and with the FULL shape —
// forward_amount set and a response_destination — because that is what a wallet
// actually sends, and it is the shape that also exercises the excesses sweep.
console.log('\n  ── 5. SELF-TRANSFER (R12-2) ──');
{
    const selfBefore = await readItem(XFER);
    const qid = nextQid();
    const sent = await send(W1, XFER.item, XFER_VALUE, transferBody({
        queryId: qid, newOwner: W1.address, responseDestination: W1.address,
        forwardTonAmount: FORWARD_TON,
        forwardPayload: beginCell().storeUint(0, 32).storeStringTail('r16 self-transfer').endCell(),
    }), `SELF-transfer of ${XFER.name}: wallet 1 -> wallet 1`);

    if (!sent) {
        const noSend = 'the external message never landed';
        say('SELF-1', 'a transfer to SELF is ACCEPTED', 'SKIP', noSend);
        say('SELF-2', 'the owner is unchanged after a self-transfer', 'SKIP', noSend);
        say('SELF-3', 'the records SURVIVE a self-transfer (R12-2)', 'SKIP', noSend);
    } else {
        const tx = await txFor(XFER.item, Op.transfer, qid);
        await sleep(5000);
        const selfAfter = await readItem(XFER);
        console.log(`         ${describeTx(tx)}`);
        console.log(`         item balance now ${gram(await balanceOf(XFER.item))}`);

        if (!tx.found && !TX_READS) {
            say('SELF-1', 'a transfer to SELF is ACCEPTED', 'WARN',
                `could not read the item's transaction (${TX_READS_NOTE || tx.err}). SELF-2 and\n` +
                `SELF-3 below are state assertions and still hold.`);
        } else {
            assert('SELF-1', 'a transfer to SELF is ACCEPTED',
                tx.exit === 0 && tx.aborted !== true,
                `${exitLine(tx)}, aborted ${tx.aborted}, action success ${tx.actionSuccess} ` +
                `code ${tx.actionCode}.\n` +
                `Nothing in AskTransfer forbids newOwner == owner, and a marketplace escrow\n` +
                `round-trip is built out of exactly this message.`);
        }
        assert('SELF-2', 'the owner is unchanged after a self-transfer',
            selfAfter.ok && selfAfter.owner !== null && selfAfter.owner.equals(W1.address),
            `owner ${short(selfBefore.owner)} -> ${short(selfAfter.owner)}, expected ` +
            `${eq(W1.address)} throughout.`);
        assert('SELF-3', 'the records SURVIVE a self-transfer (R12-2)',
            selfAfter.ok && selfAfter.recordCount === selfBefore.recordCount &&
            selfAfter.hasRecords === selfBefore.hasRecords && selfAfter.recordCount > 0,
            `recordCount ${selfBefore.recordCount} -> ${selfAfter.recordCount}, hasRecords ` +
            `${selfBefore.hasRecords} -> ${selfAfter.hasRecords}.\n` +
            `The guard is \`val ownerChanged = msg.newOwner != owner\` (:667) and the wipe is\n` +
            `conditioned on it (:682). A drop here is R12-2 regressed: the security property is\n` +
            `about the name CHANGING HANDS, and a transfer to yourself moves nothing, so wiping\n` +
            `is collateral damage that costs a holder their wallet binding for a no-op.`);
    }
}

// ================================ 6. THE SYNC PROTOCOL ======================
// Two permissionless repair ops meet here and they partition the divergence
// space between them:
//
//   ResyncOwner (item -> collection -> registrar)  moves the OWNER UPWARD. It
//     reads storage.owner, so it can only ever assert the TRUE current owner and
//     cannot forge one. Anyone may pay for it — which is why V7-14 matters: a
//     free op that WIPED records would be a free DoS on any holder's resolution.
//
//   AdoptItem (registrar -> collection -> item)    moves the RECORD DOWNWARD,
//     and inverts the system's direction of truth, so it is safe only because
//     the ITEM refuses it (421) whenever the nonces already agree. That guard
//     lives on the item because no contract can read another's storage on TON,
//     and it is the whole reason a permissionless adopt is not a seizure
//     primitive: buy the NFT, have the relay dropped, hand it back to the seller
//     for the price of one message.
console.log('\n  ── 6. THE SYNC PROTOCOL ──');

// Verified against the shipping contract rather than assumed: `ResyncOwner`'s
// floor at emoji_nft_item.tolk :1874 is `assert (in.valueCoins >= NOTIFY_VALUE +
// MIN_TRANSFER_GAS)` — literally the SAME constant pair as AskTransfer's floor at
// :1631, with no forwardTonAmount term. So R20-1 moved this one too, 0.21 -> 0.04,
// and SYNC-5's `RESYNC_MIN - 1` probe follows it automatically.
const RESYNC_MIN = NOTIFY_VALUE + MIN_TRANSFER_GAS;      // item :1874 — 0.04 GRAM (R20-1)
console.log(`  ResyncOwner requires value >= NOTIFY_VALUE + MIN_TRANSFER_GAS = ${gram(RESYNC_MIN)}`);
console.log(`  the collection then requires >= MIN_RELAY_VALUE ${gram(MIN_RELAY_VALUE)} to relay on`);

{
    const syncBefore = await readItem(XFER);
    const RESYNC_VALUE = RESYNC_MIN + toNano('0.1');
    const firstQid = nextQid();
    let accepted: TxView = NO_TX('not sent');
    let sentAny = false;

    // Three in a row, from a STRANGER. One proves the op works; three prove it is
    // not a cheap eraser (V7-14's regression test drives five in the sandbox).
    for (let i = 0; i < 3; i++) {
        const qid = i === 0 ? firstQid : nextQid();
        const ok = await send(W4, XFER.item, RESYNC_VALUE, resyncOwnerBody(qid),
                              `ResyncOwner ${i + 1}/3 on ${XFER.name} from the STRANGER`);
        if (!ok) break;
        sentAny = true;
        if (i === 0) accepted = await txFor(XFER.item, OP_RESYNC_OWNER, qid);
    }
    await sleep(6000);
    const syncAfter = await readItem(XFER);

    if (!sentAny) {
        const noSend = 'the stranger could not send ResyncOwner';
        say('SYNC-1', 'a permissionless ResyncOwner from a STRANGER is accepted', 'SKIP', noSend);
        say('SYNC-2', 'V7-14: three stranger ResyncOwners never wipe the holder\'s records', 'SKIP', noSend);
        say('SYNC-3', 'the relay reached the collection (SyncOwner) and the registrar (OwnerSynced)',
            'SKIP', noSend);
        say('SYNC-4', 'the registrar\'s ownerOf agrees with the item after the resync', 'SKIP', noSend);
    } else {
        console.log(`         first resync: ${describeTx(accepted)}`);
        if (!accepted.found && !TX_READS) {
            say('SYNC-1', 'a permissionless ResyncOwner from a STRANGER is accepted', 'WARN',
                `could not read the item's transaction (${TX_READS_NOTE || accepted.err}). SYNC-2\n` +
                `and SYNC-4 are state assertions and still hold.`);
        } else {
            assert('SYNC-1', 'a permissionless ResyncOwner from a STRANGER is accepted',
                accepted.exit === 0,
                `${exitLine(accepted)}, expected 0.\n` +
                `ResyncOwner asserts only \`owner != null\` (405) and the ${fromNano(RESYNC_MIN)} GRAM ` +
                `value floor (412);\nit is permissionless BY DESIGN — it is the only recovery when a ` +
                `SyncOwner relay was\ndropped, and a heal nobody can pay for is not a heal.`);
        }

        // THE property. A free op that wipes records is a free denial of service
        // on any name's resolution, repeatable for the price of one message.
        assert('SYNC-2', 'V7-14: three stranger ResyncOwners never wipe the holder\'s records',
            syncAfter.ok && syncAfter.recordCount === syncBefore.recordCount &&
            syncAfter.hasRecords === syncBefore.hasRecords && syncAfter.recordCount > 0 &&
            syncAfter.owner !== null && syncBefore.owner !== null &&
            syncAfter.owner.equals(syncBefore.owner),
            `recordCount ${syncBefore.recordCount} -> ${syncAfter.recordCount}, owner ` +
            `${short(syncBefore.owner)} -> ${short(syncAfter.owner)}.\n` +
            `V7-14 (HIGH): "any stranger can erase any holder's records, repeatedly, for ~0.11\n` +
            `GRAM". The ResyncOwner handler must touch NOTHING — it reads storage.owner and\n` +
            `emits one relay (:1866-1878). A record drop here re-opens a free, repeatable DoS on\n` +
            `the resolution of any name in the system, from any wallet.`);

        // "Confirm the registrar follows": the queryId is carried verbatim through
        // both hops, so the relay can be traced rather than inferred from state.
        const atColl = await inboundOn(COLLECTION, Op.syncOwner, firstQid, 20, 2500);
        const atReg = await inboundOn(REGISTRAR, Op.ownerSynced, firstQid, 20, 2500);
        let relayedOwner: Address | null = null, relayedNonce = -1;
        if (atReg.found) {
            try {
                const s = atReg.body.beginParse();
                s.loadUint(32); s.loadUintBig(64); s.loadUintBig(256);
                relayedOwner = s.loadAddress();
                relayedNonce = s.loadUint(32);
            } catch { /* leave defaults */ }
        }
        if (!atColl.found && !TX_READS) {
            say('SYNC-3', 'the relay reached the collection (SyncOwner) and the registrar (OwnerSynced)',
                'SKIP', `the endpoint cannot serve getTransactions (${TX_READS_NOTE}); SYNC-4 measures\n` +
                        `the same convergence from state instead.`);
        } else {
            assert('SYNC-3', 'the relay reached the collection (SyncOwner) and the registrar (OwnerSynced)',
                atColl.found && atReg.found && relayedOwner !== null &&
                syncAfter.owner !== null && relayedOwner.equals(syncAfter.owner) &&
                relayedNonce === syncAfter.syncNonce,
                `collection got SyncOwner: ${atColl.found} (${atColl.err})\n` +
                `registrar got OwnerSynced: ${atReg.found} (${atReg.err})\n` +
                `relayed owner ${short(relayedOwner)} / nonce ${relayedNonce} vs item ` +
                `${short(syncAfter.owner)} / ${syncAfter.syncNonce}\n` +
                `The chain is item -> collection (0x${Op.syncOwner.toString(16)}) -> registrar ` +
                `(0x${Op.ownerSynced.toString(16)}), with the queryId carried verbatim.\n` +
                `The collection refuses a relay that is not from the item it would DEPLOY for that\n` +
                `index (403) or that carries under ${fromNano(MIN_RELAY_VALUE)} GRAM (407); the registrar drops one\n` +
                `whose nonce is 0 or does not equal the record's (F-12, registrar :2707-2712).`);
        }

        const conv = await until('the registrar to agree with the item',
            () => readReg(XFER),
            v => v.ok && v.owner !== null && syncAfter.owner !== null && v.owner.equals(syncAfter.owner),
            20, 3000);
        assert('SYNC-4', 'the registrar\'s ownerOf agrees with the item after the resync',
            conv.hit,
            `registrar ownerOf ${short(conv.last?.owner ?? null)} vs item ${short(syncAfter.owner)}.\n` +
            `The relay is asynchronous by design, so a slow convergence is not itself a defect —\n` +
            `but ResyncOwner exists precisely to force it, so after three of them it should have\n` +
            `landed. If it never does, the causes are the collection rejecting the relay (403 not\n` +
            `the item / 407 under-funded) or the registrar's F-12 nonce guard dropping it\n` +
            `(relay nonce ${syncAfter.syncNonce} vs registry ${conv.last?.syncNonce ?? '?'}; 0 is refused outright).`);
    }
}

// ---- SYNC-5  an under-funded ResyncOwner -------------------------------------
{
    const qid = nextQid();
    const under = RESYNC_MIN - 1n;
    const r = await refusalProbe(XFER, W4, under, resyncOwnerBody(qid),
        `SYNC-5 ResyncOwner at ${under} nanoton — ONE under its floor`, qid,
        OP_RESYNC_OWNER);
    if (!r.sent) {
        say('SYNC-5', 'an under-funded ResyncOwner is refused with 412 and relays nothing',
            'SKIP', 'the external message never landed');
    } else {
        console.log(`         ${describeTx(r.tx)}`);
        console.log(`         ${moneyLine(r, under)}`);
        if (!r.tx.found && !TX_READS) {
            say('SYNC-5', 'an under-funded ResyncOwner is refused with 412 and relays nothing',
                'WARN', `could not read the item's transaction (${TX_READS_NOTE || r.tx.err}).`);
        } else {
            assert('SYNC-5', 'an under-funded ResyncOwner is refused with 412 and relays nothing',
                r.tx.exit === ERR.INSUFFICIENT_VALUE && r.tx.out.length === 0 && stateUntouched(r),
                `${exitLine(r.tx)} with ${r.tx.out.length} out-message(s), expected ` +
                `${ERR.INSUFFICIENT_VALUE} and none.\n${stateDiff(r)}\n` +
                `The floor exists so the relay it starts is actually funded end to end. An\n` +
                `under-funded relay that IS emitted dies at the collection's 407 instead, one hop\n` +
                `further along and with the value already spent.`);
        }
    }
}

// ---- SYNC-6 / SYNC-7  AdoptItem on an IN-STEP item ---------------------------
// AdoptItem is the registrar's permissionless issuance heal. Driven here against
// an item that is ALREADY in step, which is the case that must be refused: the
// item's nonce equals the registry's, so this item IS from the current issuance
// and any owner difference would be a real transfer the registry has not heard
// about — for which the repair is the UPWARD ResyncOwner, not a downward re-mint.
{
    const adoptBefore = await readItem(XFER);
    const regBefore = await readReg(XFER);
    const qid = nextQid();
    const value = ADOPT_ITEM_MIN_VALUE + toNano('0.2');
    const sinceLt = await latestLt(W4.address);
    const sent = await send(W4, REGISTRAR, value, adoptItemBody(XFER.hash, qid),
                            `AdoptItem on ${XFER.name} from the STRANGER (the item must refuse it)`);
    if (!sent) {
        const noSend = 'the external message never landed';
        say('SYNC-6', 'AdoptItem on an IN-STEP item is refused BY THE ITEM with 421', 'SKIP', noSend);
        say('SYNC-7', 'the refused adopt left owner, records and content untouched', 'SKIP', noSend);
    } else {
        const atItem = await txFor(XFER.item, Op.initOrReassign, qid, 25, 2500);
        await sleep(5000);
        const adoptAfter = await readItem(XFER);
        const regAfter = await readReg(XFER);
        const back = await cameBack(W4, REGISTRAR, sinceLt, qid);
        console.log(`         item saw InitOrReassign: ${describeTx(atItem)}`);
        console.log(`         registrar reply to the caller: ${back.kind} — ${back.note}`);

        if (!atItem.found && !TX_READS) {
            say('SYNC-6', 'AdoptItem on an IN-STEP item is refused BY THE ITEM with 421', 'WARN',
                `could not read the item's transaction (${TX_READS_NOTE || atItem.err}). SYNC-7 is a\n` +
                `state assertion and still holds.`);
        } else if (!atItem.found && back.kind === 'refund') {
            // The registrar refused before ever reaching the collection — legible,
            // and a different (also correct) outcome worth naming rather than failing.
            say('SYNC-6', 'AdoptItem was refused at the REGISTRAR, so the item never saw it', 'WARN',
                `${back.note}\n` +
                `AdoptItem refunds rather than throws (R10-1) for: no nftCollection (ERR_NO_NFT_\n` +
                `COLLECTION), name not found (407) and value below MINT_VALUE + PUSH_TERM_GAS =\n` +
                `${fromNano(ADOPT_ITEM_MIN_VALUE)} GRAM (406). This run sent ${fromNano(value)} TON, so a 406 here means the\n` +
                `handler's floor moved. The property SYNC-6 exists for — that the ITEM is what\n` +
                `refuses an in-step adopt — was not reached.`);
        } else {
            assert('SYNC-6', 'AdoptItem on an IN-STEP item is refused BY THE ITEM with 421',
                atItem.exit === ERR.ALREADY_IN_SYNC,
                `${exitLine(atItem)}, expected ${ERR.ALREADY_IN_SYNC} ERR_ALREADY_IN_SYNC.\n` +
                `The guard is \`assert (storage.syncNonce != msg.syncNonce)\` (:384) and it is the\n` +
                `ONE thing that makes a permissionless adopt safe. Item nonce ${adoptBefore.syncNonce}, registry\n` +
                `nonce ${regBefore.syncNonce}: equal, so this item is from the current issuance and there is\n` +
                `nothing to repair. An exit of 0 here means anyone can re-mint any in-step item\n` +
                `from the registry record — which is a seizure primitive against a buyer whose\n` +
                `SyncOwner relay has not landed yet.`);
        }
        assert('SYNC-7', 'the refused adopt left owner, records and content untouched',
            adoptAfter.ok && adoptBefore.ok &&
            adoptAfter.owner !== null && adoptBefore.owner !== null &&
            adoptAfter.owner.equals(adoptBefore.owner) &&
            adoptAfter.recordCount === adoptBefore.recordCount &&
            adoptAfter.syncNonce === adoptBefore.syncNonce &&
            adoptAfter.expiresAt === adoptBefore.expiresAt &&
            regAfter.ok && regBefore.ok && regAfter.syncNonce === regBefore.syncNonce,
            `item owner ${short(adoptBefore.owner)} -> ${short(adoptAfter.owner)} · records ` +
            `${adoptBefore.recordCount} -> ${adoptAfter.recordCount} · item nonce ` +
            `${adoptBefore.syncNonce} -> ${adoptAfter.syncNonce} · registry nonce ` +
            `${regBefore.syncNonce} -> ${regAfter.syncNonce}\n` +
            `AdoptItem writes NO registrar state by construction (it re-asserts the record it\n` +
            `already holds), and the item's adopt branch is unreachable here. Anything that\n` +
            `moved was written by a path that should not have run.`);
    }
}

// ============================ 7. THE TEP-62 HAPPY PATH ======================
// One `transfer`, and everything the standard says must come out of it:
//   ownership moves · `ownership_assigned` (0x05138d91) to the NEW OWNER,
//   carrying the echoed query_id, the SELLER as prev_owner, the forward_payload
//   verbatim and EXACTLY forward_amount · `excesses` (0xd53276db) to
//   response_destination · and, this system's own addition, the record wipe in
//   the SAME transaction (R12).
console.log('\n  ── 7. THE TEP-62 HAPPY PATH ──');

const XF_PAYLOAD = beginCell()
    .storeUint(0, 32)                       // the text-comment tag a wallet would show
    .storeStringTail('r16-nft-checks forward_payload marker')
    .endCell();

{
    const before = await readItem(XFER);
    const qid = nextQid();
    const sent = await send(W1, XFER.item, XFER_VALUE, transferBody({
        queryId: qid, newOwner: W2.address, responseDestination: W1.address,
        forwardTonAmount: FORWARD_TON, forwardPayload: XF_PAYLOAD,
    }), `TEP-62 transfer: ${XFER.name} wallet 1 -> buyer (forward ${fromNano(FORWARD_TON)}, ` +
        `response_destination = wallet 1)`);

    if (!sent) {
        const noSend = 'the external message never landed';
        for (const [id, label] of [
            ['XF-1', 'ownership moved to the buyer'],
            ['XF-2', 'ownership_assigned reached the NEW OWNER with the right opcode and query_id'],
            ['XF-3', 'the ownership_assigned carried EXACTLY forward_amount'],
            ['XF-4', 'the ownership_assigned carried the seller as prev_owner and the payload verbatim'],
            ['XF-5', 'excesses reached response_destination with the echoed query_id'],
            ['XF-6', 'the records were wiped in the SAME transaction as the ownership move (R12)'],
            ['XF-7', 'the registrar followed via the SyncOwner relay'],
        ] as [string, string][]) say(id, label, 'SKIP', noSend);
    } else {
        const tx = await txFor(XFER.item, Op.transfer, qid);
        const moved = await until('the item owner to become the buyer',
            () => readItem(XFER), v => v.ok && v.owner !== null && v.owner.equals(W2.address), 40, 3000);
        // ONE snapshot answers both the owner and the record question, which is as
        // close as a get-method can get to proving they changed together.
        const after = moved.last?.ok ? moved.last : await readItem(XFER);
        console.log(`         ${describeTx(tx)}`);

        assert('XF-1', 'ownership moved to the buyer',
            moved.hit,
            `owner is still ${short(after.owner)} (was ${eq(W1.address)}).\n` +
            `${exitLine(tx)}. AskTransfer THROWS rather than refunds: 401 not the owner · 403\n` +
            `reserved · 410 past expiry+grace · 412 value below forward_amount + ` +
            `${fromNano(TRANSFER_FLOOR_OVERHEAD)} GRAM ·\n333 destination not basechain · 708 body ends ` +
            `before forward_payload.`);

        // ---- the notification, read on the RECEIVING side --------------------
        const notif = await inboundOn(W2.address, Op.ownershipAssigned, qid, 20, 2500);
        let prevOwner: Address | null = null;
        let payloadEcho: Cell | null = null;
        let echoBits = -1, parseErr = '';
        if (notif.found) {
            try {
                const s = notif.body.beginParse();
                s.loadUint(32); s.loadUintBig(64);
                prevOwner = s.loadAddress();
                // forward_payload is `(Either Cell ^Cell)`: one prefix bit, then
                // either the inline remainder or a ref. transferBody's conformant
                // shape sets the bit and puts the payload in a ref.
                echoBits = s.remainingBits;
                if (s.remainingBits >= 1) {
                    const either = s.loadBit();
                    if (either && s.remainingRefs >= 1) payloadEcho = s.loadRef();
                }
            } catch (e: any) { parseErr = `body — ${e?.message ?? e}`; }
        }
        assert('XF-2', 'ownership_assigned reached the NEW OWNER with the right opcode and query_id',
            notif.found && notif.src !== null && notif.src.equals(XFER.item),
            `looked for op 0x${Op.ownershipAssigned.toString(16)} with queryId ${qid} at ` +
            `${eq(W2.address)}: ${notif.err}\n` +
            `src ${short(notif.src)}, expected the item ${eq(XFER.item)}.\n` +
            `TEP-62 makes this the buyer's ONLY on-chain notice that they received the NFT, and\n` +
            `it is sent NON-bounceable by construction (it carries forward_amount to a possibly\n` +
            `uninitialised address), so a failure to deliver never travels back. An escrow or\n` +
            `marketplace contract that misses it is left never having learned it holds the name.`);

        // The exact-delivery property. `ownership_assigned` is PAY_FEES_SEPARATELY,
        // so the forward fee comes off the ITEM's balance and the buyer must be
        // credited the whole forward_amount, to the nanoton.
        const outNotif = tx.out.find(o => o.op === Op.ownershipAssigned);
        assert('XF-3', 'the ownership_assigned carried EXACTLY forward_amount',
            notif.found && notif.value === FORWARD_TON &&
            (outNotif === undefined || outNotif.value === FORWARD_TON),
            `delivered ${notif.value} nanoton, forward_amount was ${FORWARD_TON} ` +
            `(difference ${notif.value - FORWARD_TON}).\n` +
            (outNotif ? `the item's out-message carried ${outNotif.value} nanoton.\n` : '') +
            `The send is PAY_FEES_SEPARATELY (:706), so the forward fee is paid by the ITEM and\n` +
            `the recipient is credited the full amount. A shortfall means the fee was taken out\n` +
            `of the buyer's forward instead — which is R16-4's mechanism seen from the other end.`);

        assert('XF-4', 'the ownership_assigned carried the seller as prev_owner and the payload verbatim',
            prevOwner !== null && prevOwner.equals(W1.address) &&
            payloadEcho !== null && payloadEcho.equals(XF_PAYLOAD),
            `prev_owner ${short(prevOwner)}, expected ${eq(W1.address)}\n` +
            `payload echoed: ${payloadEcho ? payloadEcho.toBoc().toString('base64') : '(none)'}\n` +
            `payload sent:   ${XF_PAYLOAD.toBoc().toString('base64')}\n` +
            `remaining bits after prev_owner: ${echoBits}. ${parseErr}\n` +
            `R14B1-13: at least ONE bit must remain where forward_payload begins, or a conformant\n` +
            `reader doing \`load_int(1)\` UNDERFLOWS (exit 9) on a transfer that has ALREADY\n` +
            `succeeded. The item asserts that with 708; this checks the other half — that what\n` +
            `does arrive is what was sent.`);

        // ---- the excesses, read on the response_destination ------------------
        const exc = await inboundOn(W1.address, Op.excesses, qid, 20, 2500);
        assert('XF-5', 'excesses reached response_destination with the echoed query_id',
            exc.found && exc.src !== null && exc.src.equals(XFER.item),
            `looked for op 0x${Op.excesses.toString(16)} with queryId ${qid} at ${eq(W1.address)}: ` +
            `${exc.err}\n` +
            `The item reserves ITEM_MIN_STORAGE with RESERVE_MODE_AT_MOST and then sends\n` +
            `CARRY_ALL_BALANCE | IGNORE_ERRORS (:723-730). IGNORE_ERRORS means a send it cannot\n` +
            `pay for is SKIPPED SILENTLY — which is exactly what R164-3 measures under a large\n` +
            `payload. Missing it here, with a small payload, means the item was already at or\n` +
            `under its rent floor before this transfer.`);
        if (exc.found) console.log(`         excesses carried ${gram(exc.value)}`);

        assert('XF-6', 'the records were wiped in the SAME transaction as the ownership move (R12)',
            moved.hit && after.recordCount === 0 && !after.hasRecords,
            `recordCount ${before.recordCount} -> ${after.recordCount}, hasRecords ${after.hasRecords}.\n` +
            `A SOLD NAME MUST NEVER RESOLVE TO THE SELLER. R12 moved this wipe onto the item so\n` +
            `it lands with the ownership write instead of three messages later, where an\n` +
            `underfunded fan-out could drop it (V7-1). A surviving record means the buyer\n` +
            `inherits a binding that pays the SELLER.`);

        const relayed = await until('the registrar to follow via the SyncOwner relay',
            () => readReg(XFER), v => v.ok && v.owner !== null && v.owner.equals(W2.address), 40, 3000);
        if (relayed.hit) {
            say('XF-7', 'the registrar followed via the SyncOwner relay', 'PASS');
        } else {
            const now = await readItem(XFER);
            say('XF-7', 'the registrar has NOT converged on the new owner yet', 'WARN',
                `registrar ownerOf ${short(relayed.last?.owner ?? null)}, item owner ${short(now.owner)}.\n` +
                `The relay is item -> collection (SyncOwner) -> registrar (OwnerSynced) and is\n` +
                `ASYNCHRONOUS BY DESIGN, so this is not a failure on its own. If it never\n` +
                `converges: the collection rejected the relay (403 not the item / 407 under\n` +
                `${fromNano(MIN_RELAY_VALUE)} GRAM), or the registrar's F-12 guard dropped it (relay nonce\n` +
                `${now.syncNonce} vs registry ${relayed.last?.syncNonce ?? '?'}; 0 is refused outright).\n` +
                `The repair is the permissionless ResyncOwner that section 6 just exercised.`);
        }
    }
}

// ================= 8. response_destination = A THIRD ADDRESS ================
// TEP-62 lets response_destination be ANY address, not just the sender, and a
// marketplace relaying a seller's transfer uses that: the excesses go back to
// whoever funded the message, who is not the account that signed it. This is
// also the transfer that returns the fixture to wallet 1, so the suite is
// re-runnable.
console.log('\n  ── 8. response_destination = A THIRD ADDRESS ──');
{
    const cur = await readItem(XFER);
    if (!cur.ok || cur.owner === null || !cur.owner.equals(W2.address)) {
        const noOwner = `the buyer does not hold ${XFER.name} (owner ${short(cur.owner)}), so there is\n` +
                        `no transfer to make from it. See XF-1.`;
        say('RD-1', 'excesses went to the THIRD address, not to the sender', 'SKIP', noOwner);
        say('RD-2', 'the third address\'s balance rose by the excesses value', 'SKIP', noOwner);
        say('RD-3', 'neither the sender nor the new owner received the excesses', 'SKIP', noOwner);
    } else {
        const qid = nextQid();
        const w3Before = await settledBalance(W3.address);
        const sent = await send(W2, XFER.item, XFER_VALUE, transferBody({
            queryId: qid, newOwner: W1.address, responseDestination: W3.address,
            forwardTonAmount: FORWARD_TON, forwardPayload: XF_PAYLOAD,
        }), `transfer of ${XFER.name}: buyer -> wallet 1, response_destination = ` +
            `${W3.label} (a THIRD address)`);

        if (!sent) {
            const noSend = 'the external message never landed';
            say('RD-1', 'excesses went to the THIRD address, not to the sender', 'SKIP', noSend);
            say('RD-2', 'the third address\'s balance rose by the excesses value', 'SKIP', noSend);
            say('RD-3', 'neither the sender nor the new owner received the excesses', 'SKIP', noSend);
        } else {
            const tx = await txFor(XFER.item, Op.transfer, qid);
            await until('the item to return to wallet 1',
                () => readItem(XFER), v => v.ok && v.owner !== null && v.owner.equals(W1.address), 40, 3000);
            console.log(`         ${describeTx(tx)}`);

            const atW3 = await inboundOn(W3.address, Op.excesses, qid, 20, 2500);
            const w3After = await settledBalance(W3.address);
            const outExc = tx.out.find(o => o.op === Op.excesses);

            assert('RD-1', 'excesses went to the THIRD address, not to the sender',
                atW3.found && atW3.src !== null && atW3.src.equals(XFER.item) &&
                (outExc === undefined || (outExc.dest !== null && outExc.dest.equals(W3.address))),
                `looked for op 0x${Op.excesses.toString(16)} with queryId ${qid} at ` +
                `${eq(W3.address)}: ${atW3.err}\n` +
                (outExc ? `the item's excesses out-message went to ${short(outExc.dest)}\n` : '') +
                `The handler is \`dest: msg.responseDestination!\` (:727). Sending it to\n` +
                `in.senderAddress instead would pay a marketplace's relayer costs to the seller,\n` +
                `and is the classic TEP-62 implementation slip.`);

            const gained = w3After - w3Before;
            assert('RD-2', 'the third address\'s balance rose by the excesses value',
                atW3.found && gained > 0n && abs(gained - atW3.value) <= recipientNoise(),
                `balance ${w3Before} -> ${w3After} (delta ${gained}), excesses message carried ` +
                `${atW3.value}.\n` +
                `tolerance ${recipientNoise()} nanoton = ` +
                (FEES.ok ? `gasPrice ${FEES.gasPrice} x 2000 gas + 100000 rent slack`
                         : `the fixed fallback, because the node's param 21 was unreadable`) + `.\n` +
                `A message that arrives but credits nothing means the recipient's own\n` +
                `recv_internal ate it, which for a marketplace relayer is the difference between\n` +
                `a refund and a donation.`);

            const atW2 = await inboundOn(W2.address, Op.excesses, qid, 3, 2000);
            const atW1 = await inboundOn(W1.address, Op.excesses, qid, 3, 2000);
            assert('RD-3', 'neither the sender nor the new owner received the excesses',
                !atW2.found && !atW1.found,
                `sender (buyer) got one: ${atW2.found} · new owner (wallet 1) got one: ${atW1.found}.\n` +
                `Exactly ONE excesses message is emitted per transfer, and it goes where the\n` +
                `sender said. Two would mean the item is paying out twice.`);
        }
    }
}

// ================ 9. R16-4 — A LARGE forward_payload vs ITEM_MIN_STORAGE ====
// AUDIT_R16_BROAD_SUITE.md, LOW, OPEN:
//   "AskTransfer's ownership_assigned is PAY_FEES_SEPARATELY, so the item pays a
//    fee sized by an unbounded payload, *before* reserveGramsOnBalance(
//    ITEM_MIN_STORAGE, AT_MOST) — and AT_MOST clamps rather than guarantees.
//    Measured: a **successful** transfer leaving the item at 0.0037332 GRAM
//    against a 0.05 floor, with the TEP-62 excesses message silently dropped.
//    … at >=280 payload cells the action phase reverts the whole transfer, so
//    the seller cannot leave the item at zero."
//
// THE DETERMINING VARIABLE IS THE ITEM'S BALANCE, NOT THE PAYLOAD SIZE.
// ---------------------------------------------------------------------------
// The first live run of this script probed a ladder of payload sizes against
// whatever balance the item happened to hold, and got a non-monotonic answer:
//
//     200 cells · item 0.055231 before · fee 0.2256   -> ABORTED (action code 37)
//     250 cells · item 0.663624 before · fee 0.28175  -> SUCCEEDED, item left at 0.05
//     313 cells · item 0.144273 before · fee 0.352499 -> ABORTED (action code 37)
//
// 200 aborted and 250 succeeded, so payload size is not the axis. At 250 the item
// was simply rich enough to pay the fee AND still clear the 0.05 reserve, so the
// reserve HELD and R16-4 did not reproduce; at 200 and 313 it could not afford
// the fee at all, so the action phase failed — which is the SAFE outcome and
// reverts atomically.
//
// R16-4 needs the post-fee remainder to land STRICTLY INSIDE a 0.05-wide window:
//
//     remainder = itemBalance + msgValue - gas - relayValue - fwdSync
//                             - forwardAmount - fwd(ownership_assigned)
//     reproduce  <=>  0 < remainder < ITEM_MIN_STORAGE
//
//   remainder <= 0            the action phase cannot pay -> ABORT, atomic revert
//   remainder >= 0.05         the reserve is satisfied -> item left at exactly 0.05
//   0 < remainder < 0.05      AT_MOST clamps to the balance, excesses is skipped,
//                             and the item is left UNDER its own rent floor
//
// So this section SOLVES for the window instead of walking payload sizes:
//
//   STEP 1  CALIBRATE. One transfer with the item deliberately RICH. It succeeds,
//           the reserve holds, and the emitted `excesses` value plus the leftover
//           balance give the total outflow O EXACTLY — measured, not modelled,
//           and therefore correct even if this node's params were unreadable.
//               O = balanceBefore + msgValue - (balanceAfter + excessesValue)
//           Every successful transfer also RESETS the item to exactly
//           ITEM_MIN_STORAGE, which is a known, repeatable starting balance.
//
//   STEP 2+ TARGET. Top the item up to  B* = O + targetRemainder - msgValue  with
//           targetRemainder ~0.03 GRAM — inside the window, clear of both ends —
//           and transfer again. An abort means O was under-measured (aim higher);
//           a leftover of exactly 0.05 means the reserve held (aim lower). Both
//           are informative and neither is a failure.
//
//   STEP 3  THE ABORT, deliberately: the largest payload that fits an external
//           message, against a thin item, so the action phase certainly fails —
//           and then the atomicity check.
//
// AN ACTION-PHASE ABORT IS NEVER A FAILING RESULT HERE. It is the bound that
// keeps R16-4 at LOW: past it the transfer simply does not happen.
//
// The payload is built from FULL 1023-bit cells because the forward fee is
// dominated by BITS: at mainnet prices one full cell costs ~0.00045 GRAM to
// forward against ~0.00004 for an empty one.
console.log('\n  ── 9. R16-4 — A LARGE forward_payload AGAINST THE ITEM RENT FLOOR ──');
console.log(`  ITEM_MIN_STORAGE = ${gram(ITEM_MIN_STORAGE)}   (emoji_nft_item.tolk :103)`);
console.log('  OPEN FINDING. A PASS on R164-2 means it REPRODUCED on this node.');
console.log('  An ACTION-PHASE ABORT is the SAFE outcome and is never a FAIL here.');

interface Payload { cell: Cell; cells: number; bits: number; depth: number; bocBytes: number }
/**
 * `n` FULL cells, arranged as up to four chains so the DEPTH stays bounded.
 *
 * A pure chain of n cells has depth n, and an external message is limited to 512
 * deep and 65,535 bytes on a stock node — so a 440-cell chain would be rejected
 * by the node before the item ever saw it, and the measurement would look like a
 * contract refusal. Four chains of at most CHAIN_SEGMENT keep the depth near 200
 * while the BIT count, which is what the forward fee is actually made of, still
 * scales linearly with n.
 */
function bigPayload(n: number): Payload {
    const filler = (i: number) => {
        const b = beginCell();
        // 1023 bits exactly: 127 bytes + 7 bits.
        b.storeBuffer(Buffer.alloc(127, (i & 0xff)));
        b.storeUint(i & 0x7f, 7);
        return b;
    };
    const chains: Cell[] = [];
    let left = n - 1;                       // one cell is the root
    if (left < 0) left = 0;
    const nchains = Math.max(1, Math.min(4, Math.ceil(left / CHAIN_SEGMENT)));
    const per = Math.ceil(left / nchains);
    let made = 0;
    for (let c = 0; c < nchains && made < left; c++) {
        const seg = Math.min(per, left - made);
        let cur: Cell | null = null;
        for (let i = 0; i < seg; i++) {
            const b = filler(made + i);
            if (cur) b.storeRef(cur);
            cur = b.endCell();
        }
        if (cur) { chains.push(cur); made += seg; }
    }
    const root = filler(0);
    for (const ch of chains) root.storeRef(ch);
    const cell = root.endCell();
    return {
        cell, cells: made + 1, bits: (made + 1) * 1023,
        depth: cell.depth(), bocBytes: cell.toBoc().length,
    };
}
const payloadFits = (p: Payload) =>
    p.bocBytes <= EXT_MSG_MAX_BYTES && p.depth <= EXT_MSG_MAX_DEPTH;
/**
 * The largest payload this script may send: PAYLOAD_MAX, walked down until it
 * fits the external-message limits. Measured with this builder, 440 full cells
 * is 58,098 bytes and 460 is 60,738, so the cap that binds first is usually the
 * byte limit rather than PAYLOAD_MAX itself.
 */
function largestPayload(): Payload {
    let best = bigPayload(1);
    for (let n = PAYLOAD_MAX; n >= 1; n -= 5) {
        const p = bigPayload(n);
        if (payloadFits(p)) { best = p; break; }
    }
    return best;
}

/**
 * `relayValue()` from emoji_nft_item.tolk :801, mirrored so the window can be
 * solved rather than guessed. The item forwards the sender's surplus down the
 * sync chain, clamped to [NOTIFY_VALUE, NOTIFY_MAX] — and at this suite's
 * transfer value that clamp binds at the TOP, so NOTIFY_MAX leaves the item on
 * every transfer regardless of the payload.
 *
 * R20-2/R23 CUT NOTIFY_MAX 0.4 -> 0.05 (item :254), so that figure is 0.05 now,
 * not the 0.4 this comment used to state: 0.4 GRAM is basechain
 * `max_tx_gas_price` EXACTLY, so a capped relay consumed the entire TEP-62 §1.3
 * allowance. The R16-4 window arithmetic below reads it from the constant, so
 * the search follows automatically — but the outflow per transfer is 0.35 GRAM
 * smaller than it was when this section was written, which moves where the
 * window SITS and is why PAYLOAD_CELLS is a coarse knob and the balance tuning
 * is the fine one.
 */
function relayValueOf(msgValue: bigint, forwardAmount: bigint): bigint {
    const spare = msgValue - forwardAmount - MIN_TRANSFER_GAS;
    if (spare < NOTIFY_VALUE) return NOTIFY_VALUE;
    if (spare > NOTIFY_MAX) return NOTIFY_MAX;
    return spare;
}
/** SyncOwner: op32 + queryId64 + index256 + address267 + syncNonce32, one cell. */
const SYNC_BODY_BITS = 32 + 64 + 256 + 267 + 32;

/** Put a wallet record on `c` from whichever wallet currently owns it. */
async function ensureRecordFrom(c: NameCtx, owner: Actor): Promise<boolean> {
    if (await itemHasWalletRecord(c)) return true;
    if (!await send(owner, c.item, toNano('0.1'),
        itemSetRecordBody({ queryId: nextQid(), category: CATEGORY_WALLET,
                            record: walletRecordCell(owner.address) }),
        `SetRecord wallet -> ${owner.label} on ${c.name}`)) return false;
    const ok = await until(`${c.name}'s wallet record to land`,
        () => itemHasWalletRecord(c), v => v, 20, 3000);
    return ok.hit;
}

/** One R16-4 transfer, with everything the window arithmetic needs measured. */
interface XferShot {
    sent: boolean;
    tx: TxView;
    moved: boolean;
    aborted: boolean;
    before: ItemView; after: ItemView;
    balBefore: bigint; balAfter: bigint;
    excess: bigint | null;      // null = the excesses message was NOT emitted
    outflow: bigint | null;     // measured O, only meaningful when the transfer landed
}
async function r164Transfer(p: Payload, seller: Actor, buyer: Actor,
                            note: string): Promise<XferShot> {
    const before = await readItem(PAYL);
    const balBefore = await settledBalance(PAYL.item);
    const qid = nextQid();
    const ok = await send(seller, PAYL.item, XFER_VALUE, transferBody({
        queryId: qid, newOwner: buyer.address, responseDestination: seller.address,
        forwardTonAmount: FORWARD_TON, forwardPayload: p.cell,
    }), note);
    if (!ok) {
        return {
            sent: false, tx: NO_TX('the external message never landed'), moved: false,
            aborted: false, before, after: before, balBefore, balAfter: balBefore,
            excess: null, outflow: null,
        };
    }
    const tx = await txFor(PAYL.item, Op.transfer, qid);
    // If the transaction is already readable and ABORTED, the answer is settled —
    // polling 60s for an ownership move that provably did not happen is pure
    // latency, and this section runs the poll up to R164_ATTEMPTS + 1 times.
    const abortedEarly = tx.found && (tx.aborted === true || tx.actionSuccess === false);
    const movedP = abortedEarly
        ? { hit: false, last: await readItem(PAYL) }
        : await until('the item owner to move',
            () => readItem(PAYL), v => v.ok && v.owner !== null && v.owner.equals(buyer.address),
            20, 3000);
    const after = movedP.last?.ok ? movedP.last : await readItem(PAYL);
    const balAfter = await settledBalance(PAYL.item);
    const excOut = tx.out.find(o => o.op === Op.excesses);
    const excess = excOut ? excOut.value : null;
    const aborted = tx.found && (tx.aborted === true || tx.actionSuccess === false);
    // O = what left the item, measured. Only defined when the transfer landed:
    // an aborted transaction reverts, so its balances say nothing about the fees
    // it WOULD have paid.
    const outflow = movedP.hit ? (balBefore + XFER_VALUE) - (balAfter + (excess ?? 0n)) : null;
    return {
        sent: true, tx, moved: movedP.hit, aborted, before, after,
        balBefore, balAfter, excess, outflow,
    };
}

/** Aim here inside the 0..ITEM_MIN_STORAGE window: clear of both ends. */
const R164_TARGET_REMAINDER = (ITEM_MIN_STORAGE * 3n) / 5n;     // 0.03 GRAM

if (SKIP_R164) {
    const why = 'SKIP_R164=1 was set.';
    for (const [id, label] of [
        ['R164-1', 'the R16-4 window was computed and the search reached it'],
        ['R164-2', 'R16-4: a SUCCESSFUL transfer leaves the item BELOW ITEM_MIN_STORAGE'],
        ['R164-3', 'R16-4: the TEP-62 excesses message was silently dropped'],
        ['R164-4', 'an over-sized forward_payload aborts the ACTION phase (the SAFE bound)'],
        ['R164-5', 'the aborted transfer reverted ATOMICALLY (owner did not move, records survived)'],
    ] as [string, string][]) say(id, label, 'SKIP', why);
} else {
    // Whoever holds the payload fixture right now drives the search; each accepted
    // transfer flips it between wallet 1 and the buyer.
    let holder: Actor = W1;
    {
        const cur = await readItem(PAYL);
        if (cur.ok && cur.owner !== null && cur.owner.equals(W2.address)) holder = W2;
    }
    const other = (a: Actor) => (a === W1 ? W2 : W1);

    const p0 = bigPayload(PAYLOAD_CELLS);
    const relay = relayValueOf(XFER_VALUE, FORWARD_TON);
    const fwdSync = projectedFwdFee(SYNC_BODY_BITS, 1);
    const F0 = projectedFwdFee(p0.bits, p0.cells);
    const gasSeed = FEES.ok ? FEES.gasPrice * 15000n : toNano('0.02');

    // ---- THE WINDOW, PRINTED --------------------------------------------------
    console.log('');
    console.log(`  payload  ${p0.cells} full cells · ${p0.bits} bits · depth ${p0.depth} · ` +
                `${p0.bocBytes} bytes BOC`);
    console.log(`  message value ${fromNano(XFER_VALUE)} · forward_amount ${fromNano(FORWARD_TON)} · ` +
                `relayValue ${fromNano(relay)} (clamped to NOTIFY_MAX)`);
    if (FEES.ok) {
        const bLo = gasSeed + relay + (fwdSync ?? 0n) + FORWARD_TON + (F0 ?? 0n) - XFER_VALUE;
        console.log('');
        console.log('     ┌──────────────────────────────────────────────────────────────────┐');
        console.log('     │  THE R16-4 WINDOW, SOLVED FROM THIS NODE\'S OWN FEE SCHEDULE      │');
        console.log(`     │    fwd(ownership_assigned) ${(fromNano(F0!) + ' GRAM').padEnd(38)}│`);
        console.log(`     │    fwd(SyncOwner)          ${(fromNano(fwdSync!) + ' GRAM').padEnd(38)}│`);
        console.log(`     │    relayValue out          ${(fromNano(relay) + ' GRAM').padEnd(38)}│`);
        console.log(`     │    forward_amount out      ${(fromNano(FORWARD_TON) + ' GRAM').padEnd(38)}│`);
        console.log(`     │    gas (seed estimate)     ${(fromNano(gasSeed) + ' GRAM').padEnd(38)}│`);
        console.log(`     │    message value in        ${('-' + fromNano(XFER_VALUE) + ' GRAM').padEnd(38)}│`);
        console.log('     │                            ----------------------------          │');
        console.log(`     │    item balance must be >  ${(fromNano(bLo) + ' GRAM').padEnd(38)}│`);
        console.log(`     │                    and  <  ${(fromNano(bLo + ITEM_MIN_STORAGE) + ' GRAM').padEnd(38)}│`);
        console.log('     └──────────────────────────────────────────────────────────────────┘');
        console.log('');
        console.log(`     THIS NODE   forward lump ${FEES.bcLump} · bit ${FEES.bcBit} · cell ${FEES.bcCell}`);
        console.log(`     MAINNET     forward lump ${MAINNET_BC_LUMP} · bit ${MAINNET_BC_BIT} · cell ${MAINNET_BC_CELL}`);
        const steeper = FEES.bcBit > 0n && MAINNET_BC_BIT > 0n
            ? (Number(FEES.bcBit) / Number(MAINNET_BC_BIT)).toFixed(2) : '?';
        console.log(`     -> forwarding here is ${steeper}x mainnet per bit. THAT is why the audit`);
        console.log(`        reproduced R16-4 on an ordinary item and a naive ladder does not here:`);
        console.log(`        at a steeper schedule the ABORT threshold arrives BEFORE the starve`);
        console.log(`        window for a typical item balance, so the balance has to be tuned INTO`);
        console.log(`        the window deliberately. That is what the steps below do.`);
        console.log('');
    } else {
        console.log(`  ⚠ the node's forward prices were unreadable, so the window cannot be`);
        console.log(`    PROJECTED. It is still MEASURED below: step 1 derives the total outflow`);
        console.log(`    from one calibration transfer, which needs no fee schedule at all.`);
    }

    if (!payloadFits(p0)) {
        const why = `the payload is ${p0.bocBytes} bytes at depth ${p0.depth}, over this script's\n` +
                    `external-message guard (${EXT_MSG_MAX_BYTES} bytes / depth ${EXT_MSG_MAX_DEPTH}).\n` +
                    `A stock node caps an external message at 65,535 bytes and depth 512, so the\n` +
                    `send would be rejected before the item ever saw it. Lower PAYLOAD_CELLS.`;
        for (const [id, label] of [
            ['R164-1', 'the R16-4 window was computed and the search reached it'],
            ['R164-2', 'R16-4: a SUCCESSFUL transfer leaves the item BELOW ITEM_MIN_STORAGE'],
            ['R164-3', 'R16-4: the TEP-62 excesses message was silently dropped'],
            ['R164-4', 'an over-sized forward_payload aborts the ACTION phase (the SAFE bound)'],
            ['R164-5', 'the aborted transfer reverted ATOMICALLY'],
        ] as [string, string][]) say(id, label, 'SKIP', why);
    } else {
        // ---- STEP 1: CALIBRATE --------------------------------------------------
        // Deliberately over-fund the item so this transfer certainly SUCCEEDS and
        // the reserve certainly HOLDS. Then O falls straight out of the balances.
        const richTarget = (FEES.ok
            ? gasSeed + relay + (fwdSync ?? 0n) + FORWARD_TON + (F0 ?? 0n) - XFER_VALUE
            : 0n) + toNano('0.6');
        console.log(`  STEP 1 — CALIBRATE: over-funding the item to ~${fromNano(richTarget)} GRAM so the`);
        console.log(`          transfer certainly succeeds and the reserve certainly holds.`);
        {
            const b = await balanceOf(PAYL.item);
            if (b >= 0n && b < richTarget)
                await topUpItem(W1, PAYL, richTarget - b,
                                `top up ${PAYL.name}'s item to the calibration balance`);
        }
        await ensureRecordFrom(PAYL, holder);
        let shot = await r164Transfer(p0, holder, other(holder),
            `R16-4 STEP 1 calibration transfer, ${p0.cells}-cell payload, ` +
            `${holder.label} -> ${other(holder).label}`);
        if (shot.moved) holder = other(holder);
        console.log(`         ${describeTx(shot.tx)}`);
        console.log(`         balance ${shot.balBefore} -> ${shot.balAfter} · excesses ` +
                    `${shot.excess === null ? 'NOT emitted' : shot.excess} · ` +
                    `measured outflow O = ${shot.outflow ?? '(undefined — the transfer did not land)'}`);

        let O: bigint | null = shot.outflow;
        let landed = shot.moved;
        let reproduced = false;
        let repro: XferShot | null = null;
        let bestRemainder: bigint | null = shot.moved ? shot.balAfter + (shot.excess ?? 0n) : null;
        const trail: string[] = [
            `step 1 (calibrate): ${shot.moved ? 'landed' : shot.aborted ? 'ABORTED' : 'no result'}` +
            `, balance ${shot.balBefore} -> ${shot.balAfter}` +
            (shot.outflow !== null ? `, O = ${shot.outflow}` : ''),
        ];

        // ---- STEP 2+: TARGET THE WINDOW ----------------------------------------
        let attempt = 1;
        while (!reproduced && attempt < R164_ATTEMPTS) {
            attempt++;
            // With O measured, B* is arithmetic. Without it (the calibration
            // aborted), fall back to the projected window and aim at its middle.
            let bStar: bigint;
            if (O !== null) {
                bStar = O + R164_TARGET_REMAINDER - XFER_VALUE;
            } else if (FEES.ok) {
                bStar = gasSeed + relay + (fwdSync ?? 0n) + FORWARD_TON + (F0 ?? 0n)
                      - XFER_VALUE + R164_TARGET_REMAINDER;
            } else {
                trail.push(`step ${attempt}: no measured O and no fee schedule — cannot target`);
                break;
            }
            const b0 = await settledBalance(PAYL.item);
            console.log(`  STEP ${attempt} — TARGET: aiming for a remainder of ` +
                        `${fromNano(R164_TARGET_REMAINDER)} GRAM, so the item must hold`);
            console.log(`          B* = ${bStar} nanoton (${fromNano(bStar)} GRAM); it holds ` +
                        `${b0} now.`);
            if (b0 > bStar) {
                // We can only ADD to an item's balance. Being ABOVE the target means
                // the window has to be moved UP instead, by making the payload — and
                // therefore the forward fee — bigger.
                const perCell = FEES.ok ? (1023n * FEES.bcBit + FEES.bcCell) : 0n;
                if (perCell === 0n) {
                    trail.push(`step ${attempt}: item at ${b0} is above B* ${bStar} and the fee ` +
                               `schedule is unreadable, so the payload cannot be re-sized`);
                    break;
                }
                const needMore = b0 - bStar + ITEM_MIN_STORAGE / 5n;
                const extra = Number((needMore + perCell - 1n) / perCell);
                const n2 = Math.min(PAYLOAD_MAX, p0.cells + extra);
                const p2 = bigPayload(n2);
                console.log(`          the item is ABOVE the window and a balance cannot be lowered,`);
                console.log(`          so the WINDOW is raised instead: payload ${p0.cells} -> ${n2} cells` +
                            ` (+${extra}).`);
                if (!payloadFits(p2) || n2 <= p0.cells) {
                    trail.push(`step ${attempt}: would need ${p0.cells + extra} cells to lift the ` +
                               `window above a ${b0} balance, past the external-message limit`);
                    break;
                }
                await ensureRecordFrom(PAYL, holder);
                shot = await r164Transfer(p2, holder, other(holder),
                    `R16-4 STEP ${attempt}, ${p2.cells}-cell payload (window raised), ` +
                    `${holder.label} -> ${other(holder).label}`);
            } else {
                if (bStar - b0 > 0n)
                    await topUpItem(W1, PAYL, bStar - b0,
                                    `top up ${PAYL.name}'s item into the R16-4 window`);
                const bNow = await settledBalance(PAYL.item);
                console.log(`          item balance is now ${bNow} nanoton`);
                await ensureRecordFrom(PAYL, holder);
                shot = await r164Transfer(p0, holder, other(holder),
                    `R16-4 STEP ${attempt}, ${p0.cells}-cell payload, ` +
                    `${holder.label} -> ${other(holder).label}`);
            }
            if (shot.moved) { holder = other(holder); landed = true; }
            console.log(`         ${describeTx(shot.tx)}`);
            const rem = shot.moved ? shot.balAfter + (shot.excess ?? 0n) : null;
            console.log(`         balance ${shot.balBefore} -> ${shot.balAfter} · excesses ` +
                        `${shot.excess === null ? 'NOT emitted' : shot.excess} · remainder ` +
                        `${rem ?? '(reverted)'}`);
            trail.push(`step ${attempt}: ${shot.moved ? 'landed' : shot.aborted ? 'ABORTED' : 'no result'}` +
                       `, balance ${shot.balBefore} -> ${shot.balAfter}` +
                       (rem !== null ? `, remainder ${rem}` : ''));

            if (shot.moved) {
                if (shot.outflow !== null) O = shot.outflow;
                if (rem !== null) bestRemainder = rem;
                if (shot.balAfter < ITEM_MIN_STORAGE) { reproduced = true; repro = shot; break; }
                // Overshot: the reserve held and the item is back at exactly
                // ITEM_MIN_STORAGE, which is a clean base for the next attempt.
                console.log(`          the reserve HELD (remainder >= ${ITEM_MIN_STORAGE}); the item is ` +
                            `back at ${shot.balAfter},`);
                console.log(`          which is the known base the next attempt targets from.`);
            } else if (shot.aborted) {
                // Undershot: the action phase could not pay. O is larger than the
                // model said, so aim higher next time by the size of the miss.
                console.log(`          the action phase ABORTED — the SAFE outcome. O is larger than`);
                console.log(`          modelled; the next attempt aims higher.`);
                if (O !== null) O = O + ITEM_MIN_STORAGE;
            } else {
                trail.push(`step ${attempt}: no readable outcome (${shot.tx.err})`);
                break;
            }
        }

        // ---- R164-1: did the search reach the window's neighbourhood? -----------
        say('R164-1',
            landed
                ? 'the R16-4 window was computed and the search drove a SUCCESSFUL transfer into it'
                : 'the R16-4 window could not be reached — every attempt aborted (the SAFE outcome)',
            landed ? 'PASS' : 'WARN',
            `${trail.join('\n')}\n` +
            `\n` +
            `POLARITY, STATED EXPLICITLY: an action-phase abort is the SAFE outcome and is\n` +
            `never a failure here. \`ownership_assigned\` is sent WITHOUT IGNORE_ERRORS, so\n` +
            `once its PAY_FEES_SEPARATELY fee exceeds the item's balance the whole action\n` +
            `phase fails and the transaction reverts atomically (R164-5 proves it). That is\n` +
            `the bound that keeps R16-4 at LOW — past it the transfer does not happen.\n` +
            `The finding needs 0 < remainder < ITEM_MIN_STORAGE, which is a ` +
            `${fromNano(ITEM_MIN_STORAGE)} GRAM window,\nand it is searched for deliberately rather ` +
            `than stumbled into.` +
            (O !== null ? `\nMEASURED total outflow per transfer O = ${O} nanoton ` +
                          `(${fromNano(O)} GRAM).` : ''));

        // ---- R164-2 / R164-3: the finding itself -------------------------------
        if (reproduced && repro !== null) {
            const bal = repro.balAfter;
            console.log('');
            console.log('     ┌────────────────────────────────────────────────────────────┐');
            console.log(`     │  R16-4 REPRODUCED                                          │`);
            console.log(`     │    item balance after ${(bal + ' nanoton').padEnd(36)}│`);
            console.log(`     │                     = ${(fromNano(bal) + ' GRAM').padEnd(36)}│`);
            console.log(`     │    ITEM_MIN_STORAGE   ${(ITEM_MIN_STORAGE + ' nanoton (' + fromNano(ITEM_MIN_STORAGE) + ' GRAM)').padEnd(36)}│`);
            console.log(`     │    shortfall          ${((ITEM_MIN_STORAGE - bal) + ' nanoton').padEnd(36)}│`);
            console.log(`     │    audit measured     3733200 nanoton (0.0037332 GRAM)      │`);
            console.log('     └────────────────────────────────────────────────────────────┘');
            console.log('');
            say('R164-2',
                `R16-4 REPRODUCED: a SUCCESSFUL transfer left the item at ${fromNano(bal)} GRAM, ` +
                `below the ${fromNano(ITEM_MIN_STORAGE)} GRAM floor`,
                'PASS',
                `measured ${bal} nanoton against a ${ITEM_MIN_STORAGE} nanoton floor ` +
                `(shortfall ${ITEM_MIN_STORAGE - bal}).\n` +
                `Ownership DID move — this is a completed sale, not a refusal.\n` +
                `\n` +
                `THE MECHANISM: \`ownership_assigned\` is sent with PAY_FEES_SEPARATELY (:706), so\n` +
                `the item pays a forward fee sized by the payload OUT OF ITS OWN BALANCE, and it\n` +
                `does so BEFORE \`reserveGramsOnBalance(ITEM_MIN_STORAGE, RESERVE_MODE_AT_MOST)\`\n` +
                `(:723). AT_MOST CLAMPS TO THE BALANCE rather than guaranteeing the floor, so by\n` +
                `the time the reserve runs there is nothing left to reserve.\n` +
                `\n` +
                `OPEN, and LOW rather than higher on the verifier's own measurements: rent is\n` +
                `0.00214 GRAM/yr so this is ~636 days of runway, the account stays ACTIVE at zero,\n` +
                `any ordinary RenewName refills it, and a ${fromNano(ITEM_MIN_STORAGE)} GRAM top-up from anyone\n` +
                `repairs it. The harmed party is the BUYER, not the seller, and a marketplace\n` +
                `relaying the seller's transfer produces the same. THIS IS NOT A SCRIPT BUG:\n` +
                `nothing here is adversarial — it is one conformant TEP-62 transfer with a big\n` +
                `forward_payload, which is what a marketplace listing message looks like. The\n` +
                `item balance was tuned into the window on purpose, but a real item arrives at\n` +
                `any balance at all, and 0.05 GRAM of it is exactly the range at risk.\n` +
                `The fix named in the audit is to make the reserve EXACT and FIRST, so the\n` +
                `excesses message shrinks instead of the rent.`);

            const dropped = repro.excess === null && (repro.tx.skippedActions ?? 0) >= 1;
            say('R164-3',
                dropped
                    ? 'R16-4 REPRODUCED: the TEP-62 excesses message was silently dropped'
                    : 'the excesses message was still emitted in the reproducing transfer',
                dropped ? 'PASS' : 'WARN',
                dropped
                    ? `the item's transaction emitted ${repro.tx.totalActions ?? '?'} action(s) and ` +
                      `SKIPPED ${repro.tx.skippedActions ?? '?'},\nwith no out-message carrying op ` +
                      `0x${Op.excesses.toString(16)}, and exit ${repro.tx.exit}.\n` +
                      `The send carries SEND_MODE_IGNORE_ERRORS (:730), so an action it cannot pay\n` +
                      `for is dropped with exit 0 and no bounce — the response_destination is simply\n` +
                      `never told, and a marketplace waiting on \`excesses\` to close out a sale waits\n` +
                      `forever. That silence is the part of R16-4 an integrator actually hits.`
                    : `out-messages: ${repro.tx.out.map(o => '0x' + (o.op ?? 0).toString(16)).join(', ') || '(none)'}; ` +
                      `skippedActions ${repro.tx.skippedActions ?? '?'}; excesses value ` +
                      `${repro.excess ?? '(none)'}.\n` +
                      `The balance did fall under the floor (R164-2), so the reserve clamped — but\n` +
                      `the item still afforded the excesses forward fee. A narrower remainder would\n` +
                      `drop it; lower R164_TARGET_REMAINDER by raising the payload and re-run.`);
        } else {
            const bounds = FEES.ok
                ? `window for a ${p0.cells}-cell payload at this node's fees: item balance must be\n` +
                  `strictly between ${gasSeed + relay + (fwdSync ?? 0n) + FORWARD_TON + (F0 ?? 0n) - XFER_VALUE} and ` +
                  `${gasSeed + relay + (fwdSync ?? 0n) + FORWARD_TON + (F0 ?? 0n) - XFER_VALUE + ITEM_MIN_STORAGE} nanoton.`
                : `the window could not be projected — the node's params 24/25 were unreadable.`;
            say('R164-2',
                `R16-4 not reproduced in ${attempt} attempt(s) on this node`,
                'WARN',
                `${trail.join('\n')}\n${bounds}\n` +
                (bestRemainder !== null
                    ? `closest measured remainder: ${bestRemainder} nanoton (want 0 < r < ${ITEM_MIN_STORAGE}).\n`
                    : `no transfer landed, so no remainder could be measured.\n`) +
                `\n` +
                `THIS IS A MEASUREMENT, NOT AN ALL-CLEAR. This node forwards at lump ` +
                `${FEES.ok ? FEES.bcLump : '?'} /\nbit ${FEES.ok ? FEES.bcBit : '?'} / cell ` +
                `${FEES.ok ? FEES.bcCell : '?'} against mainnet's ${MAINNET_BC_LUMP} / ${MAINNET_BC_BIT} / ` +
                `${MAINNET_BC_CELL},\nso the ABORT threshold arrives sooner here relative to the ` +
                `starve window and the\nwindow is harder to sit inside. The audit measured 0.0037332 ` +
                `GRAM at MAINNET fees.\nRaise R164_ATTEMPTS, or adjust PAYLOAD_CELLS so the projected ` +
                `window straddles a\nbalance this script can actually reach by topping up.`);
            say('R164-3', 'R16-4: the TEP-62 excesses message was silently dropped', 'SKIP',
                'no transfer landed inside the window — see R164-2');
        }

        // ---- STEP 3: THE DELIBERATE ABORT, AND ATOMICITY -----------------------
        // The largest payload an external message can carry, against a thin item.
        // This is the SAFE bound and the reason R16-4 is LOW rather than higher.
        console.log('');
        console.log(`  STEP ${attempt + 1} — THE SAFE BOUND: the largest payload an external message can`);
        console.log(`          carry, against a thin item, so the action phase certainly fails.`);
        const pMax = largestPayload();
        const Fmax = projectedFwdFee(pMax.bits, pMax.cells);
        console.log(`          payload ${pMax.cells} cells · ${pMax.bits} bits · depth ${pMax.depth} · ` +
                    `${pMax.bocBytes} bytes` + (Fmax !== null ? ` · projected fee ${fromNano(Fmax)} GRAM` : ''));
        // Records must be PRESENT when the abort happens, or "records survived"
        // proves nothing.
        const gotRec = await ensureRecordFrom(PAYL, holder);
        const abortShot = await r164Transfer(pMax, holder, other(holder),
            `R16-4 SAFE-BOUND probe: ${pMax.cells}-cell payload, ${holder.label} -> ` +
            `${other(holder).label} (expected to abort)`);
        if (abortShot.moved) holder = other(holder);
        console.log(`         ${describeTx(abortShot.tx)}`);
        console.log(`         owner moved ${abortShot.moved} · records ` +
                    `${abortShot.before.recordCount} -> ${abortShot.after.recordCount} · balance ` +
                    `${abortShot.balBefore} -> ${abortShot.balAfter}`);

        if (!abortShot.sent) {
            say('R164-4', 'an over-sized forward_payload aborts the ACTION phase (the SAFE bound)',
                'SKIP', 'the external message never landed — the node may have refused the size');
            say('R164-5', 'the aborted transfer reverted ATOMICALLY', 'SKIP',
                'no aborting transfer was produced — see R164-4');
        } else if (!abortShot.tx.found) {
            say('R164-4', 'an over-sized forward_payload aborts the ACTION phase (the SAFE bound)',
                'WARN',
                `the item's transaction could not be read (${TX_READS_NOTE || abortShot.tx.err}), so the\n` +
                `ACTION phase is invisible on this endpoint. Ownership ` +
                `${abortShot.moved ? 'DID' : 'did not'} move, which is\n` +
                `${abortShot.moved ? 'inconsistent with' : 'consistent with'} an abort but does not ` +
                `prove one either way. ton-http-api serves\nthe transaction BOC; some proxies strip it.`);
            say('R164-5', 'the aborted transfer reverted ATOMICALLY', 'SKIP',
                'the action phase could not be read — see R164-4');
        } else if (abortShot.moved && !abortShot.aborted) {
            say('R164-4', 'an over-sized forward_payload aborts the ACTION phase (the SAFE bound)',
                'WARN',
                `the ${pMax.cells}-cell transfer SUCCEEDED instead of aborting: ${describeTx(abortShot.tx)}\n` +
                `The item held ${abortShot.balBefore} nanoton going in, which was enough to pay a\n` +
                (Fmax !== null ? `projected ${Fmax} nanoton forward fee.\n` : `fee this script could not project.\n`) +
                `Not a defect — it means this node's fee schedule cannot make the largest\n` +
                `sendable payload unaffordable for an item at that balance, so the SAFE bound\n` +
                `could not be demonstrated here. Reproduce it in @ton/sandbox with mainnet\n` +
                `forward prices configured, or lower the item's balance first.`);
            say('R164-5', 'the aborted transfer reverted ATOMICALLY', 'SKIP',
                'no abort was produced — see R164-4');
        } else if (!abortShot.aborted) {
            // Read, not moved, and not aborted: the item REFUSED it in the compute
            // phase. A different outcome, and one worth naming rather than dressing
            // up as the abort this probe was looking for.
            say('R164-4', 'an over-sized forward_payload aborts the ACTION phase (the SAFE bound)',
                'WARN',
                `the transfer was refused in the COMPUTE phase, not the action phase: ` +
                `${exitLine(abortShot.tx)}.\n${describeTx(abortShot.tx)}\n` +
                `412 means the message value fell under forward_amount + ` +
                `${fromNano(TRANSFER_FLOOR_OVERHEAD)} GRAM, 401 that the\nseller is not the owner, ` +
                `333 a non-basechain destination. Whichever it is, the SAFE\nbound this probe ` +
                `exists to demonstrate — an ACTION-phase abort — was not reached.`);
            say('R164-5', 'the aborted transfer reverted ATOMICALLY', 'SKIP',
                'the refusal was in the compute phase, so there was no action-phase revert to check');
        } else {
            say('R164-4',
                `an over-sized forward_payload (${pMax.cells} cells) aborts the ACTION phase — ` +
                `the SAFE bound`,
                'PASS',
                `${describeTx(abortShot.tx)}\n` +
                (Fmax !== null ? `projected forward fee at that size ${gram(Fmax)}\n` : '') +
                `action result code 37 is "not enough funds": \`ownership_assigned\` is sent WITHOUT\n` +
                `IGNORE_ERRORS (:706), so once its PAY_FEES_SEPARATELY fee exceeds the item's\n` +
                `balance the whole action phase fails and the transaction aborts.`);

            const b = abortShot.before, a = abortShot.after;
            const ownerHeld = a.ok && b.ok && a.owner !== null && b.owner !== null &&
                              a.owner.equals(b.owner);
            const recordsHeld = a.ok && b.ok && a.recordCount === b.recordCount &&
                                a.hasRecords === b.hasRecords;
            const atomic = ownerHeld && recordsHeld;
            console.log('');
            console.log('     ┌──────────────────────────────────────────────────────────────────┐');
            console.log('     │  ATOMIC REVERT UNDER REAL ASYNC DELIVERY                          │');
            console.log(`     │    owner    ${(short(b.owner) + ' -> ' + short(a.owner)).padEnd(53)}│`);
            console.log(`     │    records  ${(b.recordCount + ' -> ' + a.recordCount).padEnd(53)}│`);
            console.log(`     │    verdict  ${(atomic ? 'ATOMIC — nothing moved' : 'NOT ATOMIC — see R164-5').padEnd(53)}│`);
            console.log('     └──────────────────────────────────────────────────────────────────┘');
            console.log('     AUDIT_R15_ADVERSARIAL.md names failure-and-bounce paths as its own');
            console.log('     blind spot, because @ton/sandbox completes an entire message tree');
            console.log('     inside one send() and never separates the phases across real blocks.');
            console.log('     This is the FIRST measurement of that property against real async');
            console.log('     delivery on a node: an action-phase failure rolled back the compute');
            console.log('     phase, and neither the ownership write nor the record wipe survived.');
            console.log('');
            // say() rather than assert(), so the detail prints on a PASS too — this
            // result is the point, not the absence of a failure.
            say('R164-5',
                atomic
                    ? 'the aborted transfer reverted ATOMICALLY on a real node — owner did not move, ' +
                      'records survived'
                    : 'the aborted transfer did NOT revert atomically',
                atomic ? 'PASS' : 'FAIL',
                `owner ${short(b.owner)} -> ${short(a.owner)} · records ${b.recordCount} -> ` +
                `${a.recordCount} · hasRecords ${b.hasRecords} -> ${a.hasRecords}\n` +
                `\n` +
                `MEASURED AGAINST REAL ASYNC DELIVERY, WHICH IS NEW. AUDIT_R15_ADVERSARIAL.md\n` +
                `records failure-and-bounce paths as a blind spot of the sandbox suite, because\n` +
                `@ton/sandbox completes an entire message tree inside a single send() and never\n` +
                `puts a real block boundary between the compute phase, the action phase and the\n` +
                `bounce. This run separated them on a live node and the property held.\n` +
                `\n` +
                `THIS IS THE PROPERTY THAT BOUNDS R16-4. It is why the audit's verifier could\n` +
                `say "the seller cannot leave the item at zero": past the abort point the\n` +
                `transfer simply does not happen. An owner that MOVED here while the action\n` +
                `phase failed would be the V7-1 shape all over again — the NFT gone, the\n` +
                `notification never sent, and no error anywhere.` +
                (b.recordCount === 0
                    ? `\n\nNOTE: recordCount was already 0 before this probe` +
                      (gotRec ? '' : ' (the SetRecord did not land)') +
                      `, so the record half\nof this result is vacuous. The ownership half still holds.`
                    : ''));
        }

        // Leave the fixture usable: a drained item is the state a re-run would
        // start from, and step 1's calibration is meant to start from an ORDINARY
        // item.
        const finalBal = await balanceOf(PAYL.item);
        if (finalBal >= 0n && finalBal < ITEM_MIN_STORAGE) {
            console.log(`  ${PAYL.name}'s item is at ${gram(finalBal)}, under its rent floor — topping up.`);
            console.log(`  (this is the documented repair: a plain-GRAM top-up from ANYONE, and it is`);
            console.log(`   the same ${fromNano(ITEM_MIN_STORAGE)} GRAM the audit names as R16-4's remedy.)`);
            await topUpItem(W1, PAYL, ITEM_MIN_STORAGE + toNano('0.05'),
                            `top up ${PAYL.name}'s item back over ITEM_MIN_STORAGE`);
            const repaired = await until('the item to clear its rent floor',
                () => balanceOf(PAYL.item), v => v >= ITEM_MIN_STORAGE, 15, 3000);
            console.log(`  ${PAYL.name} item balance now ${gram(repaired.last ?? finalBal)}` +
                        (repaired.hit ? '' : '   ⚠ still under the floor'));
        }
    }
}

// ============================== OUT OF SCOPE, NAMED =========================
// Reported rather than quietly omitted, so the summary is a complete statement
// of what this suite does and does not cover.
say('OOS-1', 'AskTransfer past expiry + GRACE -> 410 ERR_EXPIRED', 'SKIP',
    'MyLocalTon has NO clock control: the node\'s clock is the wall clock, the shortest\n' +
    'term this registrar issues is ONE YEAR and GRACE is a further 90 days. Run it in\n' +
    '@ton/sandbox, where bc.now is writable.');
say('OOS-2', 'SetRecord past expiry + GRACE -> 406 ERR_NAME_EXPIRED_REC (V7-6)', 'SKIP',
    'Same reason as OOS-1 — write access must not outlive ownership, and that boundary\n' +
    'is a year away on this stack.');
say('OOS-3', 'dnsresolve MASKS a lapsed name\'s records (F-6 / R8-2 parity)', 'SKIP',
    'Same reason as OOS-1. The live half — that a name inside its term resolves, and\n' +
    'that a SOLD name stops resolving to the seller — is covered by XF-6 here and by\n' +
    'the MODEL C walk in scripts/r16-localnet-checks.ts.');
say('OOS-4', 'AskTransfer on a RESERVED item -> 403 ERR_RESERVED', 'SKIP',
    'A reserved item only exists via an admin collection Mint or an AdminImport carrying\n' +
    'the flag, and R7-5/R8-11 make isReserved WRITE-ONCE ON at first init — so minting\n' +
    'one here would leave a permanently non-transferable item on this deployment. BASE-5\n' +
    'asserts neither fixture carries the flag; the guard itself belongs in the sandbox.');
say('OOS-5', 'R16-4\'s fix, if any', 'SKIP',
    'This suite MEASURES R16-4 (R164-1..5). It cannot assert a reserve the deployed code\n' +
    'does not perform. The fix named in the audit is to make reserveGramsOnBalance EXACT\n' +
    'and FIRST, so the excesses message shrinks instead of the rent; when that ships, the\n' +
    'assertion to add here is "the item never ends a transfer below ITEM_MIN_STORAGE".');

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
    console.log(`\n  ⚠ transaction reads stopped working during this run (${TX_READS_NOTE}).`);
    console.log(`    Every exit-code assertion after that point degraded to a WARN or a SKIP and`);
    console.log(`    said so. ton-http-api serves the transaction BOC; some proxies strip it.`);
}
if (FLOOR_FOUND !== null) {
    console.log(`\n  measured transfer floor (forward_amount = 0):  ${FLOOR_FOUND} nanoton = ` +
                `${fromNano(FLOOR_FOUND)} GRAM`);
    console.log(`  this is the number no integrator document in the repo contains (R16-5/informational).`);
}

// Report where the fixtures ACTUALLY ended up, not where they were meant to.
{
    const fx = await readItem(XFER);
    const fp = await readItem(PAYL);
    const whose = (a: Address | null) =>
        a === null ? '(nobody)'
        : ALL_ACTORS.find(x => a.equals(x.address))?.label ?? eq(a);
    console.log(`\n  ${XFER.name}  held by ${whose(fx.owner)}  · records ${fx.recordCount} · ` +
                `item ${gram(await balanceOf(XFER.item))}`);
    console.log(`  ${PAYL.name}  held by ${whose(fp.owner)}  · records ${fp.recordCount} · ` +
                `item ${gram(await balanceOf(PAYL.item))}`);
    console.log(`  Re-running transfers either fixture back to wallet 1 first and re-sets the`);
    console.log(`  wallet record, so it is safe to run again.`);
}

if (failed.length) {
    console.log(`\n  ✗ ${failed.length} check(s) FAILED:`);
    for (const f of failed) console.log(`      ${f.id}  ${f.label}`);
    console.log('');
    process.exit(1);
}
console.log('\n  ✓ every check passed.' +
            (warned.length ? `  ${warned.length} WARN row(s) above are measurements of OPEN findings ` +
                             `or of\n    conditions this node could not reach — read them.` : '') + '\n');
