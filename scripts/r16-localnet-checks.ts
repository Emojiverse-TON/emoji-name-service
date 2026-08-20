/**
 * r16-localnet-checks.ts — THE R16-2 OVER-FIX CONTROL AND THE RECORD LIFECYCLE,
 * MEASURED ON A REAL NODE.
 *
 *   MNEMONIC="…24 words…" npx tsx scripts/r16-localnet-checks.ts 🚀🌙
 *
 * Runs against a REAL MyLocalTon node, not @ton/sandbox. Everything here is
 * asynchronous: every read is polled, never taken immediately after a send.
 *
 * PRECONDITION — the name must already be registered, to THIS mnemonic's wallet,
 * with a wallet record set:
 *
 *   MNEMONIC="…" npx tsx scripts/localnet-name.ts 🚀🌙
 *
 * ============================================================================
 * WHAT THIS IS FOR
 * ============================================================================
 *
 * R12-1 stopped an expiry extension from resurrecting a dead holder's records.
 * R12-1-FIX carved out an exemption so a PAYING holder renewing in the last
 * seconds of grace does not lose theirs. R16-2 then narrowed that exemption with
 * a nonce gate — `sameIssuance = msg.syncNonce == storage.syncNonce` — because
 * "the registrar never originates an extension on a lapsed name" is true of the
 * NAME and not of THIS ITEM (contracts/emoji_nft_item.tolk, UpdateExpiry).
 *
 * A nonce gate is a narrowing, and every narrowing can be over-applied. The
 * failure mode this script exists to catch is the ordinary renewal — same
 * issuance, name comfortably live — losing its records because the nonce did not
 * survive the trip. That trip has three serialisation points added by R16-2:
 *
 *   registrar  UpdateExpiryReqFwd { … newExpiresAt:32, syncNonce:32 }
 *   collection relays it verbatim into
 *   item       UpdateExpiryFwd    { … newExpiresAt:32, authoritative:1, syncNonce:32 }
 *
 * If any of the three drifted, the item reads garbage for `newExpiresAt` and
 * `authoritative`. CHECK 2 is the end-to-end control for exactly that.
 *
 * READ THIS BEFORE INTERPRETING CHECK 2'S RESULT
 * ----------------------------------------------
 * The item's wipe is guarded by TWO conditions:
 *
 *     if ((!msg.authoritative || !sameIssuance) && !storage.isWithinGrace())
 *
 * so for a name that is comfortably inside its term, `!isWithinGrace()` is false
 * and NOTHING should wipe, whatever the nonce says. That is the point. A
 * recordCount drop here therefore cannot be "the nonce gate firing correctly" —
 * it can only be a mis-parse of the R16-2 wire format, or a regression in
 * isWithinGrace(). Either is a genuine defect, which is why the FAIL is loud.
 *
 * This script does NOT reproduce the lapsed-name half of R16-2 (that needs a
 * name past expiry+grace, i.e. a >1-year wait or a doctored deployment). It
 * proves the half that a real holder hits every renewal.
 *
 * ============================================================================
 * THE CHECKS
 * ============================================================================
 *   0  PRECONDITIONS  name registered, item in step, wallet record present.
 *                     A previous run of THIS script is detected and reset.
 *   1  BASELINE       registry vs item, side by side, plus a model-C walk.
 *   2  R16-2 CONTROL  RenewName +1y: expiry advances on BOTH sides, recordCount
 *                     UNCHANGED, syncNonce unchanged, walk still resolves.
 *   3  WIPE ON XFER   TEP-62 transfer to wallet 2: owner moves, recordCount 0 in
 *                     the same transaction, walk resolves to nothing, and the
 *                     registrar catches up via the SyncOwner relay.
 *   4  RE-RESOLUTION  wallet 2 sets its own record; the walk follows it.
 *
 * Exit code is non-zero if any check FAILs. A WARN never fails the run.
 *
 * ============================================================================
 * ENV
 * ============================================================================
 *   MNEMONIC        24 words. REQUIRED. Wallet 1 = the current name holder.
 *   TON_ENDPOINT    default: the endpoint recorded in deploy-localnet.json
 *   TON_API_KEY     optional
 *   OUT             deploy summary to read. Default deploy-localnet.json
 *   WALLET_VERSION  v4 (default) or v5 — wallet 1 only. See W2_WALLET_ID.
 *   W2_WALLET_ID    subwallet id for wallet 2. Default 698983192 (= the V4
 *                   default 698983191 + 1). Wallet 2 is ALWAYS a basechain V4
 *                   derived from the SAME mnemonic, so it needs no new secret
 *                   and lands at a deterministic address. Basechain is not
 *                   optional: the item refuses a non-basechain transfer (333).
 *   YEARS           renewal length for check 2. Default 1.
 *   FUND_AMOUNT     TON to give wallet 2 if it is short. Default 5.
 *   NO_RESET=1      do not undo a previous run's transfer; report and exit 0.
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
import { mnemonicToPrivateKey } from '@ton/crypto';
import { regNameHash, renewV2Body, RENEWAL_PRICES, TIER_NAMES } from '../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { itemAddress, itemSetRecordBody, transferBody } from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';

// ---------------------------------------------------------------- plumbing
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const uq = (a: Address) => a.toString({ bounceable: false, urlSafe: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const die = (m: string): never => { console.error('\n  ✗ ' + m + '\n'); process.exit(1); };
const short = (a: Address | null) => (a ? eq(a).slice(0, 10) + '…' : '(none)');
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
// Validate every env knob here rather than letting a bad one surface 200 lines
// later as a builder throwing on NaN.
const YEARS = Number(process.env.YEARS ?? 1);
if (!Number.isInteger(YEARS) || YEARS < 1 || YEARS > 5)
    die(`YEARS must be a whole number 1..5 (the registrar's MAX_YEARS); got "${process.env.YEARS}"`);
const FUND_AMOUNT = process.env.FUND_AMOUNT ?? '5';
try { toNano(FUND_AMOUNT); }
catch { die(`FUND_AMOUNT is not a TON amount: "${FUND_AMOUNT}"`); }
const W2_WALLET_ID = Number(process.env.W2_WALLET_ID ?? 698983192);
if (!Number.isInteger(W2_WALLET_ID) || W2_WALLET_ID < 0 || W2_WALLET_ID > 0xffffffff)
    die(`W2_WALLET_ID must be a uint32; got "${process.env.W2_WALLET_ID}"`);

const INPUT = process.argv[2];
if (!INPUT) die('usage: MNEMONIC="…" npx tsx scripts/r16-localnet-checks.ts <emoji-name>');

const norm = normalizeEmojiName(INPUT);
if (!norm.ok) die(`"${INPUT}" is not a registrable name — reason: ${norm.reason}` +
                  (norm.suggestion ? `\n    try instead: ${norm.suggestion}` : ''));
const NAME = norm.canonical;
const UNITS = norm.emojiCount;

const words = (process.env.MNEMONIC ?? '').trim().split(/\s+/).filter(Boolean);
if (words.length !== 24) die(`MNEMONIC (24 words) is required; got ${words.length}`);

if (!existsSync('build/emoji_nft_item.boc.b64'))
    die('build/emoji_nft_item.boc.b64 missing — run: npm run build\n' +
        '    The item ADDRESS is derived from its code, so this file is not optional.');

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
const w1contract = (process.env.WALLET_VERSION ?? 'v4') === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });
// Wallet 2: SAME key, different subwallet id. Deterministic, needs no new
// mnemonic, and V4 on workchain 0 by construction — the item throws 333 on a
// transfer to any other workchain (R9-5 / force_chain).
const w2contract = WalletContractV4.create({
    workchain: 0, publicKey: kp.publicKey, walletId: W2_WALLET_ID,
});
const W1: Actor = {
    label: 'wallet 1', address: w1contract.address, secretKey: kp.secretKey,
    opened: client.open(w1contract) as unknown as WalletLike,
};
const W2: Actor = {
    label: 'wallet 2', address: w2contract.address, secretKey: kp.secretKey,
    opened: client.open(w2contract) as unknown as WalletLike,
};
if (W1.address.equals(W2.address))
    die(`wallet 1 and wallet 2 derived to the SAME address (${eq(W1.address)}).\n` +
        `    W2_WALLET_ID=${W2_WALLET_ID} collides with wallet 1's. Pick another.`);

let REGISTRAR: Address, COLLECTION: Address, ITEM: Address;
try {
    REGISTRAR = Address.parse(D.registrar);
    COLLECTION = Address.parse(D.collection);
} catch (e: any) { die(`${DEP} holds an unparseable address — ${e?.message ?? e}`); }
const NAME_HASH = regNameHash(NAME);
const ITEM_CODE = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8'));
ITEM = itemAddress(ITEM_CODE, NAME_HASH, COLLECTION);

console.log(`\n  ══ R16 LOCALNET CHECKS ══`);
console.log(`  endpoint    ${BASE}`);
console.log(`  name        ${NAME}   (${UNITS} emoji — ${TIER_NAMES[UNITS] ?? '?'})`);
console.log(`  nameHash    0x${NAME_HASH.toString(16).padStart(64, '0')}`);
console.log(`  registrar   ${eq(REGISTRAR)}`);
console.log(`  collection  ${eq(COLLECTION)}`);
console.log(`  item        ${eq(ITEM)}`);
console.log(`  wallet 1    ${eq(W1.address)}   (${process.env.WALLET_VERSION ?? 'v4'})`);
console.log(`  wallet 2    ${eq(W2.address)}   (v4, walletId ${W2_WALLET_ID})`);

// ---------------------------------------------------------------- sending
async function send(actor: Actor, to: Address, value: bigint, body: Cell, note: string,
                    bounce = true) {
    let seqno: number;
    try { seqno = await actor.opened.getSeqno(); }
    catch (e: any) { return die(`cannot read ${actor.label}'s seqno — ${e?.message ?? e}\n` +
                                `    Is ${BASE} reachable? curl ${BASE}/getMasterchainInfo`); }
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
            return die(`${actor.label} could not send "${note}" — ${e?.message ?? e}\n` +
                       `    A 'not enough balance' here means the wallet is short; fund it and re-run.`);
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

interface RegistryView {
    ok: boolean; owner: Address | null; expiresAt: number; syncNonce: number;
    emojiCount: number; permanent: boolean; err: string;
}
async function readRegistry(): Promise<RegistryView> {
    const out: RegistryView = {
        ok: false, owner: null, expiresAt: 0, syncNonce: 0, emojiCount: 0,
        permanent: false, err: '',
    };
    const o = await gm(REGISTRAR, 'ownerOf', [intArg(NAME_HASH)]);
    if (!o.ok) {
        // R23-6 RETIRED THE mustGet. `ownerOf` USED to throw ERR_NAME_NOT_FOUND
        // (407) on an unknown name; since R23-6 (`emoji_registrar_v4.tolk:6573` —
        // `get fun ownerOf(nameHash: uint256): address?`) a miss is a SUCCESSFUL
        // call returning `addr_none`, handled below. This arm is now a genuine
        // read failure only, and `why()` still keeps a bare exit code
        // distinguishable from a transport error.
        out.err = `ownerOf: ${o.err}`;
        return out;
    }
    // R23-6: `readAddressOpt()`, NOT `readAddress()`. The latter is
    // `readCell().beginParse().loadAddress()` and throws `Not a cell: null` on the
    // addr_none a miss now answers with — the crash the R25 live run took in
    // scripts/r16-records-checks.ts, which had the identical reader. `owner ===
    // null` here means NOT REGISTERED, and it is unambiguous: nothing can be owned
    // by addr_none, since every issuance path writes a real address.
    try { out.owner = o.stack!.readAddressOpt(); }
    catch (e: any) { out.err = `ownerOf returned an unreadable stack — ${e?.message ?? e}`; return out; }
    // The miss keeps the shape the rest of this script was written against: this
    // suite REQUIRES a registered name (it dies with the localnet-name.ts remedy
    // otherwise), so an addr_none is reported as `!ok` with a stated reason rather
    // than as an ok view holding a null owner — which would sail past the die()
    // below and resurface twenty lines later as an item that is "not usable".
    if (out.owner === null) {
        out.err = 'ownerOf answered addr_none — the name is NOT REGISTERED (R23-6: a miss ' +
                  'is an answer, not a 407)';
        return out;
    }

    for (const [m, set] of [
        ['expiryOf', (n: number) => { out.expiresAt = n; }],
        ['syncNonceOf', (n: number) => { out.syncNonce = n; }],
        ['emojiCountOf', (n: number) => { out.emojiCount = n; }],
    ] as [string, (n: number) => void][]) {
        const r = await gm(REGISTRAR, m, [intArg(NAME_HASH)]);
        if (!r.ok) { out.err = `${m}: ${r.err}`; return out; }
        try { set(r.stack!.readNumber()); }
        catch (e: any) { out.err = `${m} stack — ${e?.message ?? e}`; return out; }
    }
    const p = await gm(REGISTRAR, 'isPermanent', [intArg(NAME_HASH)]);
    if (p.ok) { try { out.permanent = p.stack!.readBoolean(); } catch { /* leave false */ } }
    out.ok = true;
    return out;
}

interface ItemView {
    ok: boolean; deployed: boolean; owner: Address | null; expiresAt: number;
    isReserved: boolean; withinGrace: boolean; emojiCount: number; syncNonce: number;
    recordCount: number; hasRecords: boolean; index: bigint; err: string;
}
async function readItem(): Promise<ItemView> {
    const out: ItemView = {
        ok: false, deployed: false, owner: null, expiresAt: 0, isReserved: false,
        withinGrace: false, emojiCount: 0, syncNonce: 0, recordCount: 0,
        hasRecords: false, index: 0n, err: '',
    };
    // get_name_data(): (index:uint256, owner:address?, expiresAt, emojiCount, isReserved)
    const d = await gm(ITEM, 'get_name_data');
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
    const n = await gm(ITEM, 'get_name_record');
    if (!n.ok) { out.err = `get_name_record: ${n.err}`; return out; }
    try { n.stack!.readNumber(); n.stack!.readBoolean(); out.withinGrace = n.stack!.readBoolean(); }
    catch (e: any) { out.err = `get_name_record stack shape changed — ${e?.message ?? e}`; return out; }
    // get_tier(): (emojiCount, syncNonce)
    const t = await gm(ITEM, 'get_tier');
    if (!t.ok) { out.err = `get_tier: ${t.err}`; return out; }
    try { t.stack!.readNumber(); out.syncNonce = t.stack!.readNumber(); }
    catch (e: any) { out.err = `get_tier stack shape changed — ${e?.message ?? e}`; return out; }
    // get_records(): (recordCount, records:cell?)
    const r = await gm(ITEM, 'get_records');
    if (!r.ok) { out.err = `get_records: ${r.err}`; return out; }
    try { out.recordCount = r.stack!.readNumber(); out.hasRecords = r.stack!.readCellOpt() !== null; }
    catch (e: any) { out.err = `get_records stack shape changed — ${e?.message ?? e}`; return out; }
    out.ok = true;
    return out;
}

/** Does the item itself hold a `wallet` record right now? */
async function itemHasWalletRecord(): Promise<boolean> {
    const self = beginCell().storeBuffer(Buffer.from([0])).endCell();   // the self byte
    const r = await gm(ITEM, 'dnsresolve', [sliceArg(self), intArg(CATEGORY_WALLET)]);
    if (!r.ok) return false;
    try { r.stack!.readNumber(); return r.stack!.readCellOpt() !== null; }
    catch { return false; }
}

// ---------------------------------------------------------------- the walk
const NEXT = 0xba93, SMC = 0x9fd3;
const Z = Buffer.from([0]);
const LBL = Buffer.from(NAME, 'utf8');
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
async function walkC(title: string): Promise<WalkOutcome> {
    const query = Buffer.concat([LBL, Z]);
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
            messages: [internal({ to, value: amount, bounce: false, body: 'r16 checks funding' })],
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
    let bal = 0n;
    try { bal = await client.getBalance(actor.address); }
    catch (e: any) { console.log(`     ⚠ cannot read ${actor.label}'s balance — ${e?.message ?? e}`); }
    console.log(`     ${actor.label} balance ${fromNano(bal)} TON`);
    if (bal >= floor) return true;
    // Ask for whatever actually clears the floor, not a fixed handout — a 2-emoji
    // renewal alone is 10 TON, so FUND_AMOUNT's default would leave it short and
    // the send would fail later with a much less useful message.
    const want = floor - bal + toNano('1');
    const amount = want > toNano(FUND_AMOUNT) ? want : toNano(FUND_AMOUNT);
    console.log(`     below the ${fromNano(floor)} TON floor — topping up from the localnet faucet`);
    if (!await fundFromFaucet(actor.label, actor.address, amount)) return false;
    try { bal = await client.getBalance(actor.address); } catch { return false; }
    if (bal < floor) {
        console.log(`     ⚠ ${actor.label} is still at ${fromNano(bal)} TON, under the ` +
                    `${fromNano(floor)} TON floor.`);
        return false;
    }
    return true;
}

// ================================================================== 0. SETUP
console.log('\n  ── 0. PRECONDITIONS ──');

// Separate "the node is down" from "the chain says no", so the diagnostics below
// are never blamed on a socket.
try {
    const mc = await client.getMasterchainInfo();
    console.log(`  ✓ node reachable, masterchain seqno ${mc.latestSeqno}`);
} catch (e: any) {
    die(`cannot reach ${BASE} — ${e?.message ?? e}\n` +
        `    Is the node up and are blocks advancing?\n` +
        `        curl ${BASE}/getMasterchainInfo\n` +
        `        docker ps`);
}

let reg = await readRegistry();
if (!reg.ok) {
    die(`the registrar does not know "${NAME}" (${reg.err}).\n` +
        `    Register it first, with a wallet record, from THIS mnemonic:\n\n` +
        `        MNEMONIC="…" npx tsx scripts/localnet-name.ts ${NAME}\n\n` +
        `    (registrar ${eq(REGISTRAR)}, nameHash 0x${NAME_HASH.toString(16)})`);
}
let item = await readItem();
if (!item.ok || !item.deployed) {
    die(`the name is in the registry but its NFT item is not usable.\n` +
        `    item   ${eq(ITEM)}\n` +
        `    reason ${item.err || 'get_name_data returned owner = null (never minted)'}\n\n` +
        `    Run scripts/localnet-name.ts first. If that succeeded, the item CODE in\n` +
        `    build/ differs from the deployed collection's — the address above is then\n` +
        `    derived from the wrong code and points at nothing. Rebuild and redeploy.`);
}
console.log(`  ✓ registry knows the name, owner ${short(reg.owner)}`);
console.log(`  ✓ item is initialised, owner ${short(item.owner)}`);

// The renewal in check 2 only reaches the item if the registrar is pointed at
// this collection — `if (cfgRenew.nftCollection != null)` guards the whole
// UpdateExpiryReqFwd. Read it now so a mis-wired deployment is not diagnosed
// later as an R16-2 wire-format drift.
const nc = await gm(REGISTRAR, 'nftCollection');
if (nc.ok) {
    let wired: Address | null = null;
    try { wired = nc.stack!.readAddressOpt(); } catch { /* leave null */ }
    if (wired === null) {
        console.log('  ⚠ the registrar has NO nftCollection set — RenewName will not push the');
        console.log('    new term to the item at all, so check 2 will report R16-2 as a failure');
        console.log('    to relay. R24-4: wire it with setNftCollectionBody (stages) THEN');
        console.log('    announceMinterBody() to the collection (promotes). Both, in that order.');
    } else if (!wired.equals(COLLECTION)) {
        console.log(`  ⚠ the registrar's nftCollection is ${eq(wired)}`);
        console.log(`    but ${DEP} names ${eq(COLLECTION)} — the item address above is derived`);
        console.log(`    from the WRONG collection. Check 2 and 3 will both mis-report.`);
    } else {
        console.log(`  ✓ registrar -> collection wiring matches ${DEP}`);
    }
} else {
    console.log(`  ⚠ could not read the registrar's nftCollection() (${nc.err}) — if check 2`);
    console.log(`    reports the item never received the new term, start there.`);
}

const ownedBy1 = item.owner!.equals(W1.address);
const ownedBy2 = item.owner!.equals(W2.address);
if (!ownedBy1 && !ownedBy2) {
    die(`the item is owned by ${eq(item.owner!)}, which is neither of this script's wallets.\n` +
        `      wallet 1  ${eq(W1.address)}\n` +
        `      wallet 2  ${eq(W2.address)}\n\n` +
        `    This suite transfers the name, so it must hold it. Either point MNEMONIC at\n` +
        `    the holder, or register a fresh name with scripts/localnet-name.ts.`);
}

if (ownedBy2) {
    console.log('\n  ⚠ ─────────────────────────────────────────────────────────────');
    console.log('  ⚠ RE-RUN DETECTED. The name is already held by wallet 2, which is');
    console.log('  ⚠ where a previous run of THIS script left it (check 3).');
    console.log('  ⚠ ─────────────────────────────────────────────────────────────');
    if (process.env.NO_RESET === '1') {
        console.log('\n  NO_RESET=1 — not touching anything. To run the suite again either:');
        console.log(`      unset NO_RESET (wallet 2 transfers the name back to wallet 1), or`);
        console.log(`      register a fresh name:  npx tsx scripts/localnet-name.ts <other-name>\n`);
        process.exit(0);
    }
    console.log('\n  Resetting: wallet 2 -> wallet 1, then re-setting the wallet record.');
    console.log('  (The transfer wipes records by design, so the record must be re-set.)');
    if (!await ensureFunded(W2, toNano('1'))) {
        die(`wallet 2 (${eq(W2.address)}) cannot pay for the reset transfer.\n` +
            `    Fund it manually and re-run:\n` +
            `        npx tsx scripts/fund-localnet.ts ${uq(W2.address)} ${FUND_AMOUNT}`);
    }
    await send(W2, ITEM, toNano('0.53'), transferBody({
        newOwner: W1.address, responseDestination: W2.address, forwardTonAmount: toNano('0.02'),
    }), 'reset transfer: item -> wallet 1');
    const back = await until('the item to return to wallet 1',
        readItem, v => v.ok && v.owner !== null && v.owner.equals(W1.address));
    if (!back.hit) {
        die(`the reset transfer did not land. Item still owned by ${short(back.last?.owner ?? null)}.\n` +
            `    Item AskTransfer throws: 401 not owner · 403 reserved · 410 past grace ·\n` +
            `    412 value below forwardTonAmount+0.04 GRAM (R20-1; was 0.21) · 333\n` +
            `    non-basechain owner ·\n` +
            `    708 body ends before forward_payload. Read the exit code off the node log\n` +
            `    for the tx to ${eq(ITEM)}.`);
    }
    console.log('  ✓ name is back on wallet 1');
    await send(W1, ITEM, toNano('0.1'),
        itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(W1.address) }),
        're-set the wallet record -> wallet 1');
    const rec = await until('the wallet record to reappear', itemHasWalletRecord, v => v);
    if (!rec.hit) {
        die(`could not re-set the wallet record after the reset.\n` +
            `    The item THROWS on a bad SetRecord: 418 body not exactly 353 bits ·\n` +
            `    401 not the owner · 406 past expiry+grace · 417 category 0.\n` +
            `    Read the exit code off the node log for the tx to ${eq(ITEM)}.`);
    }
    console.log('  ✓ wallet record re-set');
    // The reset transfer also relays SyncOwner up to the registrar. That is
    // asynchronous, and BASE-2 below compares the two — so wait for it here rather
    // than failing the baseline on a race this script itself created.
    const conv = await until('the registrar to follow the reset transfer',
        readRegistry, v => v.ok && v.owner !== null && v.owner.equals(W1.address), 40, 3000);
    if (!conv.hit) {
        console.log('  ⚠ the registrar has not caught up with the reset yet. BASE-2 may FAIL on');
        console.log('    a race this reset created rather than on a real defect — re-run in a minute.');
    }
    if (conv.last?.ok) reg = conv.last; else { const r = await readRegistry(); if (r.ok) reg = r; }
    const it = await readItem();
    if (it.ok) item = it;
    if (!reg.ok || !item.ok) die(`state became unreadable after the reset: ${reg.err} ${item.err}`);
    console.log('  ✓ clean baseline restored\n');
} else if (item.recordCount === 0 || !await itemHasWalletRecord()) {
    die(`"${NAME}" is registered but carries NO wallet record (recordCount=${item.recordCount}).\n` +
        `    Every check here is about what happens to that record, so there is nothing\n` +
        `    to measure. Set it first:\n\n` +
        `        MNEMONIC="…" npx tsx scripts/localnet-name.ts ${NAME}\n`);
}

// ================================================================== 1. BASELINE
console.log('\n  ── 1. BASELINE ──');
console.log('  registry (emoji_registrar_v4)');
console.log(`    ownerOf          ${reg.owner ? eq(reg.owner) : '(none)'}`);
console.log(`    expiryOf         ${ts(reg.expiresAt)}`);
console.log(`    syncNonceOf      ${reg.syncNonce}`);
console.log(`    emojiCountOf     ${reg.emojiCount}`);
console.log(`    isPermanent      ${reg.permanent}`);
console.log('  item (emoji_nft_item)');
console.log(`    get_name_data    owner ${item.owner ? eq(item.owner) : '(none)'}`);
console.log(`                     index 0x${item.index.toString(16).padStart(64, '0')}`);
console.log(`                     emojiCount ${item.emojiCount}  isReserved ${item.isReserved}`);
console.log(`    get_name_record  expiresAt ${ts(item.expiresAt)}`);
console.log(`                     isWithinGrace ${item.withinGrace}`);
console.log(`    get_tier         emojiCount ${item.emojiCount}  syncNonce ${item.syncNonce}`);
console.log(`    get_records      recordCount ${item.recordCount}  hasRecords ${item.hasRecords}`);

assert('BASE-1', 'item index matches the nameHash the registry is keyed by',
    item.index === NAME_HASH,
    `item index 0x${item.index.toString(16)}\nnameHash   0x${NAME_HASH.toString(16)}\n` +
    `A mismatch means ITEM was derived from the wrong code or the wrong collection.`);

assert('BASE-2', 'registry owner == item owner',
    reg.owner !== null && item.owner !== null && reg.owner.equals(item.owner),
    `registry ${reg.owner ? eq(reg.owner) : '(none)'}\n` +
    `item     ${item.owner ? eq(item.owner) : '(none)'}\n` +
    `The two contracts describe different holders (R13X-1 desync). Nothing below is\n` +
    `interpretable until they agree — try the registrar's AdoptItem / PushTerm repair.`);

assert('BASE-3', 'registry syncNonce == item syncNonce (the R16-2 gate input)',
    reg.syncNonce === item.syncNonce,
    `registry ${reg.syncNonce}  item ${item.syncNonce}\n` +
    `R16-2's exemption is 'sameIssuance = msg.syncNonce == storage.syncNonce'. With the\n` +
    `two out of step, check 2 exercises the MISMATCHED branch and proves nothing about\n` +
    `the over-fix. Bring them back in step before trusting this run.`);

const BASE_RECORDS = item.recordCount;
if (BASE_RECORDS === 1) {
    say('BASE-4', 'baseline recordCount is 1 (the wallet record)', 'PASS');
} else {
    say('BASE-4', `baseline recordCount is ${BASE_RECORDS}, not the usual 1`, 'WARN',
        `localnet-name.ts sets exactly one (wallet). Not a defect — check 2 asserts\n` +
        `UNCHANGED against ${BASE_RECORDS}, not against a hardcoded 1 — but it means\n` +
        `something else has written records on this name.`);
}

const w0 = await walkC('MODEL C — a .ton domain-item parent, label handed BARE');
assert('BASE-5', 'the name currently resolves to its owner',
    w0.status === 'RESOLVED' && w0.addr !== null && item.owner !== null && w0.addr.equals(item.owner),
    w0.status === 'RESOLVED'
        ? `walk resolved to ${eq(w0.addr!)} but the item owner is ${short(item.owner)}`
        : `walk ended ${w0.status}: ${w0.detail}\n` +
          `A pre-R12b collection cannot serve model C at all — that is the launch shape,\n` +
          `so re-check scripts/localnet-name.ts's own MODEL C line before reading on.`);

// ================================================ 2. R16-2 OVER-FIX CONTROL
console.log('\n  ── 2. R16-2 OVER-FIX CONTROL (RenewName) ──');
console.log('  A live, in-term name is renewed for ' + YEARS + ' year(s). The R12-1-FIX property');
console.log('  under test: an extension must NOT cost the holder their records.');

if (reg.permanent) {
    const noTerm = 'The registrar refunds 442 ERR_ALREADY_PERMANENT for a permanent name, so\n' +
                   'there is no extension to observe. Re-run against a term-limited name.';
    say('R16-1', 'registry expiry advanced', 'SKIP', noTerm);
    say('R16-2', 'item expiry advanced to match the registry', 'SKIP', noTerm);
    say('R16-3', 'recordCount UNCHANGED across the renewal', 'SKIP', noTerm);
    say('R16-4', 'syncNonce unchanged', 'SKIP', noTerm);
    say('R16-5', 'the name still resolves after renewal', 'SKIP', noTerm);
} else {
    let cost = 0n;
    const pr = await gm(REGISTRAR, 'priceRenew', [intArg(BigInt(reg.emojiCount)), intArg(BigInt(YEARS))]);
    if (pr.ok) { try { cost = pr.stack!.readBigNumber(); } catch { cost = 0n; } }
    if (cost === 0n) {
        cost = (RENEWAL_PRICES[reg.emojiCount] ?? RENEWAL_PRICES[7]) * BigInt(YEARS);
        console.log(`  ⚠ priceRenew unavailable (${pr.err || 'returned 0'}) — using the wrapper table`);
    }
    // opsR inside RenewName is at most 0.02 + 4*0.002 + 3*0.012 + 0.05 = 0.186 GRAM.
    // The registrar refunds the excess, so headroom is free.
    const value = cost + toNano('1');
    console.log(`  renewal cost ${fromNano(cost)} TON, sending ${fromNano(value)} TON ` +
                `(ops budget + refunded excess)`);

    const expiryBefore = reg.expiresAt;
    const itemExpiryBefore = item.expiresAt;
    const nonceBefore = item.syncNonce;

    if (!await ensureFunded(W1, value + toNano('1'))) {
        die(`wallet 1 (${eq(W1.address)}) cannot pay for the renewal.\n` +
            `    npx tsx scripts/fund-localnet.ts ${uq(W1.address)} 50`);
    }
    await send(W1, REGISTRAR, value, renewV2Body({ nameHash: NAME_HASH, numYears: YEARS }),
               `RenewName +${YEARS}y`);

    const advanced = await until('the registry expiry to advance',
        readRegistry, v => v.ok && v.expiresAt > expiryBefore, 40, 3000);
    if (advanced.last?.ok) reg = advanced.last;
    assert('R16-1', 'registry expiry advanced',
        advanced.hit,
        `expiryOf is still ${ts(expiryBefore)}.\n` +
        `RenewName REFUNDS rather than throws (R10-1), so a rejected renewal is silent.\n` +
        `The registrar refunds for: numYears outside 1..5 (404) · name not found (407) ·\n` +
        `past expiry+grace (408) · already permanent (442) · value below cost+opsBudget\n` +
        `(406) · total term beyond 10 years (448). Look for the refund message back to\n` +
        `${eq(W1.address)} and read its exit code off the node log.`);

    if (advanced.hit) {
        const gained = reg.expiresAt - expiryBefore;
        console.log(`         registry expiry ${expiryBefore} -> ${reg.expiresAt}  (+${gained}s ≈ ` +
                    `${(gained / 31536000).toFixed(2)}y)`);

        const synced = await until('the item expiry to follow the registry',
            readItem, v => v.ok && v.expiresAt === reg.expiresAt, 40, 3000);
        if (synced.last?.ok) item = synced.last;
        assert('R16-2', 'item expiry advanced to match the registry',
            synced.hit,
            `registry ${reg.expiresAt}, item ${item.expiresAt} (was ${itemExpiryBefore}).\n` +
            (item.expiresAt !== itemExpiryBefore
                ? `THE ITEM MOVED BUT TO THE WRONG VALUE. That is the signature of an R16-2\n` +
                  `WIRE-FORMAT DRIFT: the item read something other than newExpiresAt out of\n` +
                  `UpdateExpiryFwd { newExpiresAt:32, authoritative:1, syncNonce:32 }.\n` +
                  `Diff that layout against the registrar's UpdateExpiryReqFwd and the\n` +
                  `collection's relay, and against wrappers/EmojiNft.ts itemUpdateExpiryBody.`
                : `The item never moved. Either the collection never relayed (check the\n` +
                  `registrar's nftCollection() is ${eq(COLLECTION)}), or the item threw 414\n` +
                  `ERR_EXPIRY_NOT_EXTEND / 402 ERR_NOT_COLLECTION / 405 ERR_NOT_INIT.\n` +
                  `The registrar's PushTerm can re-push the term once the cause is fixed.`));

        // The wipe, if it happens at all, happens in the SAME transaction as the
        // expiry write — but give a late/duplicate relay a chance to show itself.
        await sleep(10000);
        const after = await readItem();
        if (after.ok) item = after;

        const kept = item.recordCount === BASE_RECORDS;
        if (!kept && item.recordCount === 0 && BASE_RECORDS > 0) {
            console.log('');
            console.log('  ############################################################');
            console.log('  ##  R16-2 REGRESSION — A RENEWAL DESTROYED THE HOLDER\'S   ##');
            console.log('  ##  RECORDS. THIS IS THE R12-1-FIX PROPERTY, BROKEN.      ##');
            console.log('  ############################################################');
            console.log('');
        }
        assert('R16-3', 'recordCount UNCHANGED across the renewal (R12-1-FIX property)',
            kept,
            `recordCount ${BASE_RECORDS} -> ${item.recordCount}\n` +
            `\n` +
            `THE NONCE GATE ADDED IN R16-2 HAS BEEN OVER-APPLIED.\n` +
            `\n` +
            `The item wipes only when BOTH halves hold:\n` +
            `    (!msg.authoritative || !sameIssuance) && !storage.isWithinGrace()\n` +
            `This name is inside its term — get_name_record reported isWithinGrace=` +
            `${item.withinGrace} —\n` +
            `so the second half is FALSE and no wipe is reachable, whatever the nonce\n` +
            `says. A drop here is therefore not the gate working; it is one of:\n` +
            `  · the R16-2 syncNonce field is mis-serialised on one of the three hops\n` +
            `    (registrar UpdateExpiryReqFwd -> collection relay -> item UpdateExpiryFwd),\n` +
            `    so the item is also mis-reading authoritative and newExpiresAt;\n` +
            `  · isWithinGrace() regressed;\n` +
            `  · the wipe condition itself was rewritten.\n` +
            `\n` +
            `Paste this whole block into the audit. Registry expiry ${expiryBefore} -> ` +
            `${reg.expiresAt},\n` +
            `item expiry ${itemExpiryBefore} -> ${item.expiresAt}, nonce registry ` +
            `${reg.syncNonce} / item ${item.syncNonce}.`);

        assert('R16-4', 'syncNonce unchanged (a renewal is not a re-issue)',
            item.syncNonce === nonceBefore && reg.syncNonce === nonceBefore,
            `item ${nonceBefore} -> ${item.syncNonce}, registry -> ${reg.syncNonce}.\n` +
            `RenewName writes back rec.syncNonce verbatim and the item's UpdateExpiry\n` +
            `never touches its own. A change here means something re-ISSUED the name.`);

        const w1walk = await walkC('MODEL C — after the renewal');
        assert('R16-5', 'the name still resolves to the same owner after renewal',
            w1walk.status === 'RESOLVED' && w1walk.addr !== null && item.owner !== null
                && w1walk.addr.equals(item.owner),
            w1walk.status === 'RESOLVED'
                ? `walk resolved to ${eq(w1walk.addr!)}, owner is ${short(item.owner)}`
                : `walk ended ${w1walk.status}: ${w1walk.detail}\n` +
                  `A renewal that stops the name resolving is the user-visible face of the\n` +
                  `same defect R16-3 tests for.`);
    } else {
        say('R16-2', 'item expiry advanced to match the registry', 'SKIP', 'the registry never moved');
        say('R16-3', 'recordCount UNCHANGED across the renewal', 'SKIP', 'the registry never moved');
        say('R16-4', 'syncNonce unchanged', 'SKIP', 'the registry never moved');
        say('R16-5', 'the name still resolves after renewal', 'SKIP', 'the registry never moved');
    }
}

// ================================================== 3. WIPE ON TRANSFER
console.log('\n  ── 3. WIPE ON TRANSFER ──');
console.log('  A sold name must never resolve to the seller, and the wipe must land in');
console.log('  the SAME transaction that moves ownership (R12, emoji_nft_item AskTransfer).');

console.log(`  wallet 2  ${eq(W2.address)}`);
const funded = await ensureFunded(W2, toNano('1'));
if (!funded) {
    console.log(`     ⚠ could not fund wallet 2 automatically. Check 4 needs ~0.2 TON there.`);
    console.log(`       npx tsx scripts/fund-localnet.ts ${uq(W2.address)} ${FUND_AMOUNT}`);
}

// The item requires value >= forwardTonAmount + NOTIFY_VALUE + MIN_TRANSFER_GAS
// (emoji_nft_item.tolk:1631).
//
// R20-1 CUT BOTH CONSTANTS 0.16/0.05 -> 0.02/0.02, SO THE FLOOR IS 0.04, NOT 0.21,
// and this block was a round behind — the same staleness that made
// scripts/r16-nft-checks.ts REF-7/FLOOR-2/SYNC-5 report false failures. The cut
// was deliberate: at 0.21 no mainstream wallet's default transfer attachment
// cleared the floor, and at 0.04 both Tonkeeper's 0.05 and MyTonWallet's 0.1 do.
//
// Nothing here BREAKS on a too-high figure — over-funding a transfer is returned
// as excesses — but this script prints the floor as a diagnostic, and a
// diagnostic that is 5x off sends the next operator looking in the wrong place.
const NOTIFY_VALUE = toNano('0.02');        // item :172  (R20-1, was 0.16)
const MIN_TRANSFER_GAS = toNano('0.02');    // item :255  (R20-1, was 0.05)
const FORWARD_TON = toNano('0.02');
const TRANSFER_FLOOR = FORWARD_TON + NOTIFY_VALUE + MIN_TRANSFER_GAS;   // 0.06 GRAM here
const TRANSFER_VALUE = TRANSFER_FLOOR + toNano('0.3');                  // + relay headroom
console.log(`  transfer value ${fromNano(TRANSFER_VALUE)} TON ` +
            `(floor ${fromNano(TRANSFER_FLOOR)} = forward ${fromNano(FORWARD_TON)} + ` +
            `${fromNano(NOTIFY_VALUE + MIN_TRANSFER_GAS)} GRAM)`);

if (!item.ok || item.owner === null)
    die(`the item became unreadable before the transfer (${item.err}). Nothing below can\n` +
        `    be measured. Re-run once ${BASE} is answering again.`);
const ownerBefore = item.owner;
const recordsBefore = item.recordCount;

if (!await ensureFunded(W1, TRANSFER_VALUE + toNano('1'))) {
    die(`wallet 1 cannot pay for the transfer.\n` +
        `    npx tsx scripts/fund-localnet.ts ${uq(W1.address)} 50`);
}
await send(W1, ITEM, TRANSFER_VALUE, transferBody({
    newOwner: W2.address,
    responseDestination: W1.address,
    forwardTonAmount: FORWARD_TON,
    // forwardPayload omitted -> the conformant builder still writes the Either
    // bit, so the body carries the >= 1 bit the item demands (708).
}), 'TEP-62 transfer: item -> wallet 2');

const moved = await until('the item owner to become wallet 2',
    readItem, v => v.ok && v.owner !== null && v.owner.equals(W2.address), 40, 3000);
// ONE snapshot answers both the owner and the record question, which is as close
// as a get-method can get to proving they changed in the same transaction.
const post = moved.last?.ok ? moved.last : item;
if (post.ok) item = post;

assert('XFER-1', 'the item owner is now wallet 2',
    moved.hit,
    `owner is still ${short(post?.owner ?? null)} (was ${eq(ownerBefore)}).\n` +
    `AskTransfer throws rather than refunds: 401 not the owner · 403 the name is\n` +
    `RESERVED and non-transferable · 410 past expiry+grace · 412 value below\n` +
    `forwardTonAmount + 0.04 GRAM (R20-1 cut it from 0.21) · 333 destination is not\n` +
    `basechain · 708 the body\n` +
    `ends before forward_payload. Read the exit code off the node log for the tx to\n` +
    `${eq(ITEM)}.`);

if (moved.hit) {
    assert('XFER-2', 'recordCount is 0 — the record was wiped with the ownership move',
        item.recordCount === 0 && !item.hasRecords,
        `recordCount ${recordsBefore} -> ${item.recordCount}, hasRecords ${item.hasRecords}.\n` +
        `emoji_nft_item's AskTransfer wipes on 'ownerChanged' in the same transaction.\n` +
        `A surviving record means the new holder inherits a binding that pays the\n` +
        `SELLER — the exact V7-1 window R12 closed by moving the wipe on-item.`);

    const w2walk = await walkC('MODEL C — after the transfer');
    assert('XFER-3', 'the name now resolves to NOTHING',
        w2walk.addr === null,
        `walk ended ${w2walk.status} -> ${w2walk.addr ? eq(w2walk.addr) : '(none)'}\n` +
        (w2walk.addr && w2walk.addr.equals(ownerBefore)
            ? `IT STILL RESOLVES TO THE SELLER. This is the headline R12 property broken.`
            : `Expected EMPTY (issued, live, no records) or NOTFOUND.`));
    if (w2walk.addr === null) {
        console.log(`         status ${w2walk.status} — ` +
            (w2walk.status === 'EMPTY'
                ? 'issued and live, pointing nowhere. Correct: the buyer sets their own record.'
                : 'nothing resolved at all.'));
    }

    // The registrar learns about it via item -> collection(SyncOwner) -> registrar
    // (OwnerSynced). That is asynchronous and documented as such, so a slow
    // convergence is a WARN, not a FAIL.
    const relayed = await until('the registrar to follow via the SyncOwner relay',
        readRegistry, v => v.ok && v.owner !== null && v.owner.equals(W2.address), 40, 3000);
    if (relayed.last?.ok) reg = relayed.last;
    if (relayed.hit) {
        say('XFER-4', 'registrar ownerOf followed via the SyncOwner relay', 'PASS');
    } else {
        say('XFER-4', 'registrar ownerOf has NOT converged yet', 'WARN',
            `registrar ownerOf = ${short(reg.owner)}, item owner = ${short(item.owner)}.\n` +
            `The relay is item -> collection (SyncOwner) -> registrar (OwnerSynced) and is\n` +
            `asynchronous by design, so this is NOT a failure on its own — the async sync\n` +
            `window is documented behaviour. Re-read ownerOf(0x${NAME_HASH.toString(16)}) in a\n` +
            `minute. If it never converges, the causes are: the collection rejected the\n` +
            `relay (403 not the item / 407 value below MIN_RELAY_VALUE, 0.015 GRAM since\n` +
            `R23 — it was 0.03, cut to sit under the item's new 0.02 NOTIFY_VALUE), or\n` +
            `the registrar's OwnerSynced dropped it on the F-12 nonce guard (relay nonce\n` +
            `${item.syncNonce} vs registry ${reg.syncNonce}; 0 is rejected outright).`);
    }
} else {
    // Keep the summary complete: every id appears exactly once, every run.
    const noXfer = 'the transfer did not land — see XFER-1';
    say('XFER-2', 'recordCount is 0 after the ownership move', 'SKIP', noXfer);
    say('XFER-3', 'the name now resolves to NOTHING', 'SKIP', noXfer);
    say('XFER-4', 'registrar ownerOf followed via the SyncOwner relay', 'SKIP', noXfer);
}

// =============================================== 4. RE-RESOLUTION FOLLOWS OWNER
console.log('\n  ── 4. RE-RESOLUTION FOLLOWS THE NEW OWNER ──');
if (!moved.hit) {
    say('RES-1', 'wallet 2 sets its own wallet record', 'SKIP', 'the transfer did not land');
    say('RES-2', 'the name resolves to wallet 2', 'SKIP', 'the transfer did not land');
} else {
    if (!await ensureFunded(W2, toNano('0.3'))) {
        say('RES-1', 'wallet 2 sets its own wallet record', 'SKIP',
            `wallet 2 (${eq(W2.address)}) has no funds and could not be topped up.\n` +
            `    npx tsx scripts/fund-localnet.ts ${uq(W2.address)} ${FUND_AMOUNT}`);
        say('RES-2', 'the name resolves to wallet 2', 'SKIP', 'wallet 2 is unfunded');
    } else {
        await send(W2, ITEM, toNano('0.1'),
            itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(W2.address) }),
            'SetRecord: wallet -> wallet 2');
        const set = await until('the new wallet record to land',
            readItem, v => v.ok && v.recordCount >= 1 && v.hasRecords, 30, 3000);
        if (set.last?.ok) item = set.last;
        assert('RES-1', 'wallet 2 set its own wallet record on the item',
            set.hit && item.recordCount === 1,
            `recordCount ${item.recordCount}, hasRecords ${item.hasRecords}.\n` +
            `The item THROWS on a bad SetRecord (it is not a paid path): 418 body not\n` +
            `exactly 353 bits · 401 not the owner · 406 past expiry+grace · 417 category 0 ·\n` +
            `422 the dns_next_resolver category · 407 more than 8 categories.\n` +
            `If it is 401, the transfer in check 3 did not actually move the owner.`);

        const w3walk = await walkC('MODEL C — after wallet 2 sets its record');
        assert('RES-2', 'the name resolves to wallet 2',
            w3walk.status === 'RESOLVED' && w3walk.addr !== null && w3walk.addr.equals(W2.address),
            w3walk.status === 'RESOLVED'
                ? `walk resolved to ${eq(w3walk.addr!)}, expected ${eq(W2.address)}` +
                  (w3walk.addr!.equals(ownerBefore) ? '\nTHAT IS THE PREVIOUS OWNER.' : '')
                : `walk ended ${w3walk.status}: ${w3walk.detail}`);
    }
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

// Report where the name ACTUALLY ended up, not where it was meant to — a failed
// transfer must not print a reassuring line.
const finalItem = await readItem();
const finalOwner = finalItem.ok ? finalItem.owner : item.owner;
const whose = finalOwner === null ? '(nobody)'
            : finalOwner.equals(W2.address) ? `${eq(W2.address)}  (wallet 2)`
            : finalOwner.equals(W1.address) ? `${eq(W1.address)}  (wallet 1)`
            : eq(finalOwner);
console.log(`\n  the name is now held by  ${whose}`);
if (finalOwner !== null && finalOwner.equals(W2.address)) {
    console.log(`  re-running this script transfers it back to wallet 1 first, so it is safe`);
    console.log(`  to run again. NO_RESET=1 makes it report and exit instead.`);
}

if (failed.length) {
    console.log(`\n  ✗ ${failed.length} check(s) FAILED:`);
    for (const f of failed) console.log(`      ${f.id}  ${f.label}`);
    console.log('');
    process.exit(1);
}
console.log('\n  ✓ every check passed.\n');
