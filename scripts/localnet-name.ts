/**
 * localnet-name.ts — REGISTER A NAME ON YOUR LOCALNET AND PROVE IT RESOLVES.
 *
 *   MNEMONIC="…24 words…" npx tsx scripts/localnet-name.ts 🚀🌙
 *
 * Does the whole user journey against a real node: normalise, commit, wait out
 * commitMinDelay, reveal with a signed attestation, set the wallet record, then
 * walk the name back BOTH ways a real client would and print every hop.
 *
 * Reads addresses from deploy-localnet.json, so run scripts/deploy-localnet.ts
 * first. Safe to re-run: an already-registered name skips straight to the walk.
 *
 * WHAT THE OUTPUT IS FOR
 * ----------------------
 * The three walks at the end are the answer to "does `.emoji` work in a wallet",
 * measured against the real chain rather than @ton/sandbox:
 *
 *   MODEL A  what MyTonWallet / tonapi / Tonkeeper send   "\0<label>\0"
 *   MODEL B  what tonweb / OpenMask send                  "\0emoji\0<label>\0"
 *   MODEL C  what a `.ton` DOMAIN ITEM parent hands on      "<label>\0"
 *
 * All three must end at your wallet address.
 *   B fails, A passes  -> pre-R9-1 collection (docs/ROUND9_FINDINGS.md)
 *   C fails, A passes  -> pre-R12b collection. This is the one that matters:
 *                         model C is the shape the PRODUCTION chain produces, so
 *                         `emojiverse.ton -> collection` would be dead while both
 *                         of the checks this script used to run stayed green.
 *
 * ENV — same as deploy-localnet.ts. YEARS=1, TIER auto-detected.
 */
import { readFileSync, existsSync } from 'node:fs';
import { Address, Cell, beginCell, internal, toNano, SendMode } from '@ton/core';
import { TonClient, WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import { mnemonicToPrivateKey, keyPairFromSeed } from '@ton/crypto';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, TIER_NAMES, DEFAULT_PRICES, encodeUriSuffix,
    RENEWAL_PRICES, SIG_WINDOW_DEFAULT,
} from '../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { itemSetRecordBody, itemAddress } from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  ✗ ${DEP} not found — run scripts/deploy-localnet.ts first\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));

const RAW = process.env.TON_ENDPOINT ?? D.endpoint ?? 'http://localhost:8123/api/v2';
const BASE = RAW.replace(/\/(jsonRPC|jsonrpc)\/?$/, '').replace(/\/$/, '');
const YEARS = Number(process.env.YEARS ?? 1);
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const die = (m: string): never => { console.error('\n  ✗ ' + m + '\n'); process.exit(1); };

const INPUT = process.argv[2];
if (!INPUT) die('usage: npx tsx scripts/localnet-name.ts <emoji-name>');

// ------------------------------------------------------------- normalise
const norm = normalizeEmojiName(INPUT);
if (!norm.ok) die(`"${INPUT}" is not a registrable name — reason: ${norm.reason}` +
                  (norm.suggestion ? `\n    try instead: ${norm.suggestion}` : ''));
const NAME = norm.canonical;
const UNITS = norm.emojiCount;
if (UNITS === 1) die(`"${NAME}" is a SINGLE (1 emoji). Singles are auction-only — ERR_SINGLE_LOCKED (427).\n    Pick a 2+ emoji name for this test.`);

const PRICE_TABLE: Record<number, bigint> = {
    2: DEFAULT_PRICES.p2, 3: DEFAULT_PRICES.p3, 4: DEFAULT_PRICES.p4,
    5: DEFAULT_PRICES.p5, 6: DEFAULT_PRICES.p67, 7: DEFAULT_PRICES.p67,
};
const price = PRICE_TABLE[UNITS] ?? DEFAULT_PRICES.p67;

// R25-L1. THE FUNDING IGNORED `YEARS`, AND `YEARS` IS AN ADVERTISED ENV VAR.
//
// On chain, `registerCost = firstYearPrice + (numYears-1) * renewYearPrice`, and
// `numYears: YEARS` is passed to revealBody below. The flat `price + 3` was a
// FIRST-YEAR figure with an ops cushion, so YEARS=2 under-funded every tier from
// Rare up — measured, tier 2 needs 30.562 and this sent 23: refused 406,
// refunded, name unregistered. The failure then lands on the die() below, whose
// text blames the signer key, so the rehearsal debugs the wrong thing entirely.
//
// The 3 TON cushion stays and is deliberately generous: the real ops budget is
// `0.538 + 0.003 * nameBytes` once the collection is wired, i.e. ~0.87 even at
// the 110-byte ceiling. Over-funding is safe — the registrar refunds the excess
// above REFUND_DUST (0.01) to the payer.
const renewal = RENEWAL_PRICES[UNITS] ?? RENEWAL_PRICES[7];
const SEND = price + BigInt(Math.max(0, YEARS - 1)) * renewal + toNano('3');

console.log(`\n  name      ${NAME}`);
console.log(`  bytes     ${Buffer.from(NAME, 'utf8').length}  (${[...NAME].length} codepoints, ${UNITS} emoji)`);
console.log(`  tier      ${UNITS} — ${TIER_NAMES[UNITS]}, ${(Number(price) / 1e9)} TON first year`);
console.log(`  sending   ${(Number(SEND) / 1e9).toFixed(2)} TON`);

// ------------------------------------------------------------- connect
const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const words = (process.env.MNEMONIC ?? '').trim().split(/\s+/);
if (words.length !== 24) die('MNEMONIC (24 words) is required');
const kp = await mnemonicToPrivateKey(words);
// R25-L2. THE ONE CONSUMER THAT DID NOT GUARD THE MISSING SEED.
//
// Since R25-B2, deploy-localnet.ts writes `signerSeed` into the summary ONLY when
// it is the public default; a real seed is deliberately never put on disk. The
// five r16-*-checks.ts scripts all handle its absence with a clear message. This
// one did `Buffer.from(undefined, 'hex')` and died with an unhandled
// `TypeError: The first argument must be of type string` — a stack trace, during
// a rehearsal, for a configuration that is CORRECT.
const SEED = process.env.SIGNER_SEED ?? D.signerSeed;
if (!SEED)
    die(`no signer seed. ${DEP} records none — which is expected when the deploy used a\n`
      + '    real SIGNER_SEED, since it is never written to disk. Pass the same one here:\n\n'
      + `        SIGNER_SEED=<64 hex chars> MNEMONIC="…" npx tsx ${process.argv[1]} ${INPUT}\n`);
if (!/^[0-9a-fA-F]{64}$/.test(SEED))
    die(`SIGNER_SEED must be 64 hex characters (32 bytes); got ${SEED.length}.`);
const signer = keyPairFromSeed(Buffer.from(SEED, 'hex'));
const wallet = (process.env.WALLET_VERSION ?? 'v4') === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });
const w = client.open(wallet);

const REGISTRAR = Address.parse(D.registrar);
const COLLECTION = Address.parse(D.collection);
// R13-3: `D.resolver` is NULL in an R12 deployment — the legacy resolver is not
// deployed at all. This used to be `Address.parse(D.resolver)` at module scope,
// which THREW ON THE FIRST LINE against a correct deployment. Nothing in the
// script needs it any more; records live in the item.
const LEGACY_RESOLVER = D.resolver ? Address.parse(D.resolver) : null;
const ME = wallet.address;

console.log(`  owner     ${eq(ME)}`);

async function send(to: Address, value: bigint, body: Cell) {
    const seqno = await w.getSeqno();
    await w.sendTransfer({
        seqno, secretKey: kp.secretKey,
        messages: [internal({ to, value, body, bounce: true })],
        sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    });
    for (let i = 0; i < 40; i++) { await sleep(1500); if (await w.getSeqno() > seqno) return; }
    die('wallet seqno never advanced');
}

/**
 * R25-L8. THE ATTESTATION BINDS THE PUBLISHED POLICY, AND THIS SCRIPT USED TO
 * ASSUME IT WAS ZERO.
 *
 * `signAttestationV2(..., policyHash: bigint = 0n, ...)` defaults the policy —
 * a security-critical binding value with a convenient default, so omitting it
 * is silent. This script omitted it. The five R16 suites do not: each reads
 * `normalizationPolicy()` off the chain first (r16-revenue :1278 and its
 * siblings) and passes it through.
 *
 * On a fresh deployment the policy is the documented 0 sentinel and the two are
 * indistinguishable. The moment an operator publishes a real ruleset —
 * `SetNormalizationPolicy`, which is step one of the launch runbook and the
 * whole point of V7-29 — every Reveal signed here dies at **402
 * ERR_BAD_SIGNATURE**, which reads as a signer-key problem and is not one.
 *
 * Measured on the MyLocalTon rehearsal: `r16-auction-checks --settle` moved the
 * policy to 0x…99 as part of its own P2-6 probe and could not move it back
 * (see below), leaving this script broken on a deployment that was otherwise
 * healthy. Read the policy; never assume it.
 *
 * NOTE the policy is WRITE-ONCE-NONZERO. `SetNormalizationPolicy` refuses
 * `policyHash == 0` with **466 ERR_BAD_POLICY_HASH** (registrar :6122, R17-27)
 * because writing the sentinel back un-publishes the ruleset and silently voids
 * V7-29. So a deployment can never be restored to 0 — it can only be moved to
 * another non-zero value.
 */
async function chainPolicyHash(): Promise<bigint> {
    try {
        const r = await client.runMethod(REGISTRAR, 'normalizationPolicy');
        return r.stack.readBigNumber();
    } catch (e: any) {
        die(`could not read normalizationPolicy() from ${eq(REGISTRAR)} — ${e?.message ?? e}\n` +
            `    The attestation binds it (V7-29). Guessing 0 here produces a 402 that\n` +
            `    looks like a signer-key failure, so this script will not guess.`);
    }
}
const POLICY_HASH = await chainPolicyHash();
console.log(`  policy    0x${POLICY_HASH.toString(16).padStart(64, '0')}` +
            (POLICY_HASH === 0n ? '   (the documented "not yet published" sentinel)' : ''));

const nameHash = regNameHash(NAME);
// R12: this name's own NFT item — where its records live, and the terminal hop of
// every resolution. Derived from (itemCode, index=nameHash, collection).
const ITEM_CODE = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8'));
const ITEM = itemAddress(ITEM_CODE, nameHash, COLLECTION);
const content = uriSuffixCell(NAME);

async function isRegistered(): Promise<Address | null> {
    try {
        const r = await client.runMethod(REGISTRAR, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
        return r.stack.readAddress();
    } catch { return null; }
}

// ------------------------------------------------------------- 0. pre-flight
// R9-2: ask the CHAIN whether this name is registrable before spending anything.
console.log('\n  ── pre-flight (R9-2 checkName) ──');
try {
    const r = await client.runMethod(REGISTRAR, 'checkName', [
        { type: 'cell', cell: beginCell().storeBuffer(Buffer.from(NAME, 'utf8')).endCell() } as any,
        { type: 'int', value: BigInt(UNITS) } as any]);
    console.log(`  ✓ the chain accepts this name (units=${r.stack.readNumber()})`);
} catch (e: any) {
    const codes: Record<number, string> = {
        440: 'contains a skin-tone modifier', 450: 'blocked look-alike emoji',
        451: 'over the 110-byte budget (MAX_NAME_BYTES, R24-3)', 456: 'emoji count mismatch',
        457: 'not well-formed UTF-8', 462: 'codepoint outside the emoji namespace',
        463: 'keycap base without its U+20E3 mark',
    };
    const m = /exit_code[":\s]*(-?\d+)/.exec(e.message ?? '');
    const c = m ? +m[1] : 0;
    if (c === 11) console.log('  ⚠ registrar has no checkName — pre-R9-2 build. Rebuild and redeploy.');
    else die(`the chain REFUSES this name: exit ${c} — ${codes[c] ?? 'unknown'}`);
}

// ------------------------------------------------------------- 1. register
let owner = await isRegistered();
if (owner) {
    console.log(`\n  ── already registered to ${eq(owner)}, skipping registration ──`);
} else {
    console.log('\n  ── commit ──');
    const salt = BigInt('0x' + Buffer.from(NAME + ':localnet').toString('hex').slice(0, 32).padEnd(32, '0'));
    await send(REGISTRAR, toNano('0.1'), commitBody(commitmentHash(nameHash, salt, ME)));
    console.log('  ✓ commit sent');

    // R8-12 / LOCALNET_VERIFY_R8 TEST 1 lives here: reveal too early and the
    // registrar REFUNDS rather than throwing. We wait, because we want the name.
    console.log('  waiting out commitMinDelay (65s) …');
    await sleep(65000);

    console.log('\n  ── reveal ──');
    // R25-L5. NOT +3600. The chain refuses `sigValidUntil > nowTime + MAX_SIG_WINDOW`
    // where MAX_SIG_WINDOW is exactly 3600, so +3600 sat on the ceiling with ZERO
    // margin: a node whose block clock is one second behind this host's clock
    // answers 425 ERR_SIG_EXPIRED, which nothing here can explain. SIG_WINDOW_DEFAULT
    // is 1800 and is exported by the wrapper precisely as "half the on-chain ceiling".
    const sigValidUntil = Math.floor(Date.now() / 1000) + SIG_WINDOW_DEFAULT;
    await send(REGISTRAR, SEND, revealBody({
        nameHash, salt, emojiCount: UNITS, numYears: YEARS, newOwner: ME, name: NAME, content,
        sigValidUntil,
        // R24-1: the attestation binds the PAYER. This script reveals from its own
        // wallet, so the binding is `ME` — the same address the commitment used.
        // R25-L8: the policy is READ from the chain, never assumed to be 0.
        signature: signAttestationV2(nameHash, UNITS, content, signer.secretKey, sigValidUntil,
                                     REGISTRAR, ME, POLICY_HASH),
    }));
    await sleep(6000);
    owner = await isRegistered();
    if (!owner) die('reveal did not register the name.\n' +
        '    Most likely: the signer key on chain differs from SIGNER_SEED, or\n' +
        '    the value sent was below the tier price. Check the node log for the exit code.');
    console.log(`  ✓ registered to ${eq(owner)}`);
}

// ------------------------------------------------------------- 2. wallet record
console.log('\n  ── set the wallet record ──');
console.log(`  item      ${eq(ITEM)}`);

// R25-L3. WAIT FOR THE ITEM TO EXIST BEFORE WRITING TO IT.
//
// The mint is registrar -> collection -> item: three hops, landing several blocks
// after the reveal. The flat sleep(6000) above is enough on a quiet sandbox and
// is NOT enough on a real node under load. If the write arrives first, every
// failure is silent in the wrong direction: the `hasRecord` probe below throws on
// the uninit account and its `catch` returns false (so we take the write branch,
// correctly), then SetRecord BOUNCES off a non-existent account and the record is
// simply lost — and the read-back fails into a die() listing 418/401/406/417,
// none of which is what happened.
//
// Poll instead. An item that never activates is a real failure worth reporting,
// and it is a different failure from "your SetRecord was malformed".
{
    const itemActive = async () => {
        try { return (await client.getContractState(ITEM)).state === 'active'; }
        catch { return false; }
    };
    if (!await itemActive()) {
        process.stdout.write('  waiting for the mint to reach the item ');
        let live = false;
        for (let i = 0; i < 40 && !live; i++) {
            await sleep(1500);
            live = await itemActive();
            if (!live) process.stdout.write('.');
        }
        console.log('');
        if (!live) die('the item never became active at ' + eq(ITEM) + '\n'
            + '    The name IS registered (the registrar says so), but the mint leg did not\n'
            + '    land, so there is no item to hold records and nothing will resolve.\n'
            + '    Check, in order:\n'
            + '      1. nftCollection() on the registrar is non-null — if it is null the\n'
            + '         R24-4 handshake never completed and the reveal minted nothing;\n'
            + '      2. the collection\'s minter() is this registrar;\n'
            + '      3. the node log for the registrar -> collection message.\n'
            + '    AdoptItem (permissionless, >= 0.52 TON since R25-4) repairs an item\n'
            + '    stranded this way. Under 0.52 it refunds with reason 406 at compute\n'
            + '    exit 0 and repairs nothing.');
    }
    console.log('  ✓ item is active');
}
// R13-3. THE READ-BACK ASKED THE WRONG CONTRACT.
//
// R12 moved the write to the ITEM (below) but left this existence probe pointed
// at the shared RESOLVER, which in an R12 deployment is not even deployed. It
// therefore threw, was swallowed by the `catch`, and returned false EVERY time —
// so the "already set, skipping" branch was dead and a re-run always re-sent the
// write. Harmless but load-bearing in the other direction: had the resolver been
// deployed AND carried a stale record, this would have reported "already set"
// while the item — the only contract the walk visits — held nothing.
//
// Ask the contract the resolution chain actually terminates at.
const hasRecord = await (async () => {
    try {
        const sub = beginCell().storeBuffer(Buffer.from([0])).endCell();   // the item's self byte
        const r = await client.runMethod(ITEM, 'dnsresolve', [
            { type: 'slice', cell: sub } as any, { type: 'int', value: CATEGORY_WALLET } as any]);
        r.stack.readNumber();
        return r.stack.readCellOpt() !== null;
    } catch { return false; }   // uninit item = not registered yet = no record
})();
if (hasRecord) console.log('  already set, skipping');
else {
    // R12: the record belongs on the NAME'S OWN ITEM, not the shared resolver.
    // Writing it to the resolver leaves it somewhere the walk no longer visits —
    // the script then fails its own MODEL A/B checks, or (with no AddResolver)
    // the resolver returns 404 while this still printed "record set".
    await send(ITEM, toNano('0.1'), itemSetRecordBody({
        category: CATEGORY_WALLET, record: walletRecordCell(ME) }));
    await sleep(5000);
    const ok = await (async () => {
        try {
            const r = await client.runMethod(ITEM, 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(Buffer.from([0])).endCell() } as any,
                { type: 'int', value: CATEGORY_WALLET } as any]);
            r.stack.readNumber();
            return r.stack.readCellOpt() !== null;
        } catch { return false; }
    })();
    if (!ok) die('SetRecord did not land on the item.\n'
        + '    The item THROWS on a bad SetRecord (it is not a paid path, so there is no\n'
        + '    refundAndStop): 418 = body not exactly 353 bits (wrong builder), 401 = you\n'
        + '    are not the owner, 406 = the name is past expiry+grace, 417 = category 0.\n'
        + `    Read the exit code off the node log for the tx to ${eq(ITEM)}.`);
    console.log('  ✓ record set');
}

// ------------------------------------------------------------- 3. the walk
const NEXT = 0xba93, SMC = 0x9fd3;
const show = (b: Buffer) => JSON.stringify(b.toString('latin1')).replace(/\\u0000/g, '\\0');

async function ask(at: Address, bytes: Buffer) {
    try {
        const r = await client.runMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        const bits = r.stack.readNumber();
        const c = r.stack.readCellOpt();
        let tag = 0; let addr: Address | null = null;
        if (c) { const p = c.beginParse(); if (p.remainingBits >= 16) tag = p.loadUint(16);
                 if (p.remainingBits >= 267) addr = p.loadAddress(); }
        return { bits, tag, addr, err: '' };
    } catch (e: any) {
        const m = /exit_code[":\s]*(-?\d+)/.exec(e.message ?? '');
        return { bits: -1, tag: 0, addr: null, err: 'exit ' + (m ? m[1] : e.message) };
    }
}

async function walk(label: string, start: Address, query: Buffer) {
    console.log(`\n  ${label}`);
    console.log(`     query  ${show(query)}`);
    let at = start, rest = query, total = 0;
    for (let hop = 1; hop <= 6; hop++) {
        const r = await ask(at, rest);
        const name = r.tag === NEXT ? 'next_resolver' : r.tag === SMC ? 'smc_address' : r.tag ? '0x' + r.tag.toString(16) : '(none)';
        console.log(`     hop ${hop}  @${eq(at).slice(0, 8)}…  bits=${r.bits}  ${name}  ${r.addr ? eq(r.addr) : r.err}`);
        if (r.bits <= 0) { console.log(`     ✗ ${r.bits === 0 ? 'NOT FOUND' : 'THREW ' + r.err}`); return false; }
        if (r.bits > rest.length * 8) { console.log('     ✗ OVER-CLAIM — the zone reported more bits than it was given'); return false; }
        total += r.bits;
        if (r.bits === rest.length * 8) {
            const ok = r.tag === SMC && r.addr !== null;
            console.log(`     ${ok ? '✓ RESOLVED -> ' + eq(r.addr!) : '✗ terminal with no address'}`);
            if (ok && !r.addr!.equals(ME)) console.log(`     ⚠ that is NOT your wallet (${eq(ME)})`);
            return ok;
        }
        if (r.tag !== NEXT || !r.addr) { console.log('     ✗ partial resolve, no next resolver'); return false; }
        rest = rest.subarray(r.bits / 8); at = r.addr;
    }
    console.log('     ✗ hop limit'); return false;
}

const Z = Buffer.from([0]);
const LBL = Buffer.from(NAME, 'utf8');
console.log('\n  ══ RESOLUTION, ALL THREE PARENT SHAPES ══');
const a = await walk('MODEL A — MyTonWallet / tonapi / Tonkeeper (suffix stripped)',
                     COLLECTION, Buffer.concat([Z, LBL, Z]));
const b = await walk('MODEL B — tonweb / OpenMask (whole name from the root)',
                     COLLECTION, Buffer.concat([Z, Buffer.from('emoji'), Z, LBL, Z]));
// R12b / R13-3. THE SHAPE THE PRODUCTION CHAIN ACTUALLY PRODUCES, and the one
// this script never checked. A `.ton` DOMAIN ITEM (emojiverse.ton) consumes the
// separator and hands the remainder BARE. Pre-R12 the collection could not serve
// it at all, which is why every runbook said to delegate the parent at the
// resolver instead. If this line fails, `emojiverse.ton -> collection` — the
// launch configuration — is dead even though A and B both pass.
const c = await walk('MODEL C — a .ton domain-item parent (emojiverse.ton), label handed BARE',
                     COLLECTION, Buffer.concat([LBL, Z]));

console.log('\n  ══ RESULT ══');
console.log(`  model A (zone table)     ${a ? 'PASS' : 'FAIL'}`);
console.log(`  model B (root walk)      ${b ? 'PASS' : 'FAIL'}${!b && a ? '   << pre-R9-1 collection: rebuild and redeploy' : ''}`);
console.log(`  model C (.ton parent)    ${c ? 'PASS' : 'FAIL'}${!c && a ? '   << pre-R12b collection: emojiverse.ton CANNOT be delegated here' : ''}`);

// R9-3: what the metadata pipeline will fetch for this name. `#` and `?` are
// percent-encoded on chain because they are URI STRUCTURAL DELIMITERS — an
// unencoded `#` truncates the path at the origin and collides with a different
// real name. Printed so the operator can curl it.
const suffix = encodeUriSuffix(NAME).toString('utf8');
console.log(`\n  metadata  ${D.config?.commonUri ?? '<commonUri>'}${suffix}`);
if (suffix !== NAME) console.log(`            (percent-encoded from "${NAME}" — R9-3)`);
if (LEGACY_RESOLVER) console.log(`\n  note      a legacy resolver is deployed at ${eq(LEGACY_RESOLVER)};`
                               + `\n            nothing in the walk above visits it (R12).`);

if (a && b && c) {
    console.log(`\n  Now type this into OpenMask's send field:\n\n      ${NAME}.emoji\n`);
    console.log(`  Root DNS address must be:  ${eq(COLLECTION)}`);
    console.log(`  And .emoji must be in the suffix gate at`);
    console.log(`  src/view/screen/home/wallet/send/api.ts:62\n`);
    console.log(`  If the wallet cannot resolve what the chain just resolved, the gap is`);
    console.log(`  in the wallet — see docs/OPENMASK_LOCALNET_EMOJI.md.\n`);
} else {
    process.exit(1);
}
