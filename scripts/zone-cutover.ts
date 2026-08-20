/**
 * zone-cutover.ts — RE-POINT `emojiverse.ton` AT THE COLLECTION. PLAYBOOK §P1.
 *
 *   npx tsx scripts/zone-cutover.ts status
 *   npx tsx scripts/zone-cutover.ts preflight
 *   MNEMONIC="…" npx tsx scripts/zone-cutover.ts cutover   CONFIRM=yes
 *   MNEMONIC="…" npx tsx scripts/zone-cutover.ts rollback  CONFIRM=yes
 *
 * ===========================================================================
 * WHY THIS IS NOT `admin-op.ts set-something`
 * ===========================================================================
 *
 * Every other op in this repo touches a contract we wrote, deployed and can
 * reason about from source. This one sends a message to somebody else's NFT —
 * a `.ton` domain item minted by the TON DNS collection — and it is the single
 * hop the entire zone hangs from:
 *
 *     .ton root -> .ton collection -> emojiverse.ton ITEM -> OUR COLLECTION
 *                                                            ^^^^^^^^^^^^^^
 * Preflight J-1 puts it plainly: this "is the one wiring whose failure takes the
 * ENTIRE zone dark — every name at once, with no on-chain symptom on our side."
 * Nothing in our contracts can detect a wrong value here, because the record is
 * not in our state.
 *
 * It is also a MIGRATION, not a greenfield step. `🧪🧪.emojiverse.ton` resolves
 * TODAY, in Telegram Wallet and Tonkeeper web and phone, through the legacy
 * `emoji_resolver_v2` and its hand-written records dict. The moment this message
 * lands, that path is gone. If the name has not first been minted under the new
 * collection, the collection still delegates to its derived item address —
 * whether or not that item exists — and the walk dies one hop later at a
 * non-active account. To a wallet that is indistinguishable from "the name was
 * deleted". Rehearsed in tests/MainnetDnsChain.spec.ts §5 against real mainnet
 * `.ton` bytecode, along with the five-hop success, the rollback, and the
 * nastier sibling failure below.
 *
 * THE SIBLING FAILURE, WHICH IS WHY STEP 5 CHECKS THE RECORD AND NOT THE BITS.
 * A name that IS minted but carries no wallet record answers `resolvedBits = 8`
 * — fully consumed, "I am authoritative for this name" — and returns no record
 * cell. It does not answer 0. Measured, not assumed. So every hop count is
 * right, the walk terminates cleanly, and the holder cannot be paid. Anything
 * that health-checks on hop counts or resolved bits calls that green.
 *
 * ===========================================================================
 * THE FIVE GUARDS
 * ===========================================================================
 *
 *   1. the parent item is ACTIVE and its CODE HASH is the mainnet `.ton` domain
 *      item's. The body encoding below is verified against exactly that
 *      bytecode; against anything else it is a guess.
 *   2. the current record is read and echoed as the ROLLBACK TOKEN before
 *      anything is sent. Playbook step 5 is not optional and this makes it
 *      impossible to skip.
 *   3. the sending wallet is the item's OWNER per `get_nft_data`. Both v4 and
 *      v5R1 are derived from the mnemonic and matched against the chain, rather
 *      than guessed from a config file — the owner of the domain need not be the
 *      contract admin, and a non-owner send is refused with exit 411 after you
 *      have already paid for it.
 *   4. hops A and B for the probe name are driven AT THE COLLECTION'S OWN
 *      ADDRESS first, with the parent still pointing at the legacy resolver and
 *      every live name still working. This is the whole point of the pre-flight:
 *      it is a read-only rehearsal of the post-cutover chain.
 *   5. after sending, the parent is re-read until it names the collection.
 *
 * ENV
 *   MNEMONIC            the DOMAIN OWNER's 24 words (not necessarily the admin)
 *   PARENT_DOMAIN_ITEM  the emojiverse.ton NFT ITEM address (not the owner
 *                       wallet, not the .ton collection)
 *   PROBE               the probe name. Default 🧪🧪 — must already be minted
 *                       under the collection AND carry a wallet record.
 *   ROLLBACK_TO         rollback only: the address to point back at.
 *   OUT, TON_ENDPOINT, TON_API_KEY, CONFIRM=yes
 */
import { Address, TonClient, WalletContractV4, WalletContractV5R1, internal } from '@ton/ton';
import { SendMode, Cell, beginCell } from '@ton/core';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { itemAddress } from '../wrappers/EmojiNft';
import { regNameHash } from '../wrappers/EmojiRegistrarV4';
import { CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { normalizeEmojiName } from '../wrappers/normalization';

const OPS = ['status', 'preflight', 'cutover', 'rollback'];
const OP = (process.argv[2] ?? '').trim();
if (!OPS.includes(OP)) {
    console.error(`\n  usage: npx tsx scripts/zone-cutover.ts <${OPS.join('|')}>\n`);
    process.exit(1);
}

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  x ${DEP} not found\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));

const BASE = (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '');
const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const collection = Address.parse(D.collection);
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const die = (m: string) => { console.error(`\n  x ${m}\n`); process.exit(1); };
const sha256 = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));

const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');

/**
 * The mainnet `.ton` domain item code hash, from tests/fixtures/mainnetDns.ts
 * (`foundation.ton`, fetched 2026-07-30 from toncenter). Every `.ton` domain is
 * minted by one collection from one code cell, so a real `emojiverse.ton` item
 * must match this exactly. The body built below is verified against this
 * bytecode in tests/MainnetDnsChain.spec.ts §5 — including that a non-owner is
 * refused with 411 and that the value lands under tag 0xba93. Against different
 * code none of that has been demonstrated, so a mismatch is a refusal, not a
 * warning.
 */
const TON_DNS_ITEM_CODE_HASH =
    '8b5ffc9ebfd39064d8d5f56e4659c826bb7593923f5ca48728be4d60af6f51f9';

const PARENT = process.env.PARENT_DOMAIN_ITEM?.trim();
if (!PARENT) {
    die('set PARENT_DOMAIN_ITEM to the emojiverse.ton NFT ITEM address.\n'
      + '    It is the NFT item in the .ton collection — not the wallet that owns it,\n'
      + '    and not the .ton collection itself. An owner wallet has no dnsresolve at\n'
      + '    all and shows up as a thrown get-method.');
}
let parent: Address;
try { parent = Address.parse(PARENT!); } catch (e: any) { die(`PARENT_DOMAIN_ITEM is not an address — ${e.message}`); }

console.log(`\n  endpoint    ${BASE}`);
console.log(`  parent      ${eq(parent!)}   (the emojiverse.ton item)`);
console.log(`  collection  ${eq(collection)}   (the delegation target)`);

// ------------------------------------------------------- guard 1: the parent
const pState = await client.getContractState(parent!);
if (pState.state !== 'active') {
    die(`the parent item is ${pState.state}, not active. Nothing can be sent to it.`);
}
const codeHash = pState.code ? Cell.fromBoc(pState.code)[0].hash().toString('hex') : '(none)';
const codeOk = codeHash === TON_DNS_ITEM_CODE_HASH;
console.log(`  parent code ${codeHash}`);
console.log(`              ${codeOk ? 'matches the mainnet .ton domain item' : 'DOES NOT MATCH the mainnet .ton domain item'}`);

// --------------------------------------------- guard 2: the rollback token
async function readNextResolver(at: Address) {
    try {
        const r = await client.runMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
            { type: 'int', value: CAT_NEXT_RESOLVER } as any,
        ]);
        const bits = Number(r.stack.readBigNumber());
        const cell = r.stack.readCellOpt();
        if (!cell) return { bits, tag: 0, address: null as Address | null };
        const p = cell.beginParse();
        const tag = p.remainingBits >= 16 ? p.loadUint(16) : 0;
        const address = p.remainingBits >= 267 ? p.loadAddress() : null;
        return { bits, tag, address };
    } catch (e: any) { return { bits: -1, tag: 0, address: null as Address | null, err: e.message }; }
}

const current = await readNextResolver(parent!);
console.log('');
console.log(`  CURRENT dns_next_resolver  bits=${current.bits} tag=0x${current.tag.toString(16)}`);
console.log(`  ROLLBACK TOKEN             ${current.address ? eq(current.address) : '(no record)'}`);
if ((current as any).err) console.log(`  (read error: ${(current as any).err})`);

const alreadyThere = current.address !== null && current.address.equals(collection);
if (OP === 'cutover' && alreadyThere) {
    console.log('\n  The parent already delegates to the collection. Nothing to do.\n');
    process.exit(0);
}

// ------------------------------------------------ guards 4: hops A and B
//
// Driven at the COLLECTION'S OWN ADDRESS, read-only, while the parent still
// points wherever it points. Nothing here can change any state.
const PROBE_IN = process.env.PROBE ?? '🧪🧪';
const pn = normalizeEmojiName(PROBE_IN);
if (!pn.ok) die(`PROBE "${PROBE_IN}" is not a registrable name — ${(pn as any).reason}`);
const label = (pn as any).canonical as string;
const labelBytes = Buffer.from(label, 'utf8');

async function askDns(at: Address, query: Buffer, category: bigint) {
    try {
        const r = await client.runMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(query).endCell() } as any,
            { type: 'int', value: category } as any,
        ]);
        const bits = Number(r.stack.readBigNumber());
        const cell = r.stack.readCellOpt();
        if (!cell) return { bits, tag: 0, address: null as Address | null };
        const p = cell.beginParse();
        const tag = p.remainingBits >= 16 ? p.loadUint(16) : 0;
        const address = p.remainingBits >= 267 ? p.loadAddress() : null;
        return { bits, tag, address };
    } catch (e: any) { return { bits: -1, tag: 0, address: null as Address | null, err: e.message }; }
}

console.log(`\n  ── pre-flight at the collection's own address (read-only) ──`);
console.log(`  probe       ${label}   ${labelBytes.toString('hex')}  (${labelBytes.length} bytes)`);

// hop A — the parent hands the collection "<label>\0", with NO leading separator,
// because a .ton DOMAIN ITEM consumes that byte as its own self-reference.
const wantBits = 8 * labelBytes.length;
const hopA = await askDns(collection, Buffer.concat([labelBytes, Buffer.from([0])]), CATEGORY_WALLET);
const derived = (() => {
    try {
        const itemCode = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf8').trim());
        return itemAddress(itemCode, regNameHash(label), collection);
    } catch { return null; }
})();
const hopAok = hopA.bits === wantBits && hopA.tag === TAG_NEXT_RESOLVER && hopA.address !== null
             && (derived === null || hopA.address.equals(derived));
console.log(`  hop A       bits=${hopA.bits} (want ${wantBits})  tag=0x${hopA.tag.toString(16)} (want 0xba93)`);
console.log(`              -> ${hopA.address ? eq(hopA.address) : (hopA as any).err ?? 'no address'}`);
if (derived) console.log(`              derived from build/  ${eq(derived)}  ${hopA.address?.equals(derived) ? '(same)' : '(DIFFERENT)'}`);

// hop B — the item answers for itself, asked the bare separator.
let hopB = { bits: -1, tag: 0, address: null as Address | null } as any;
if (hopA.address) hopB = await askDns(hopA.address, Buffer.from([0]), CATEGORY_WALLET);
const hopBok = hopB.bits === 8 && hopB.tag === TAG_SMC_ADDRESS && hopB.address !== null;
console.log(`  hop B       bits=${hopB.bits} (want 8)  tag=0x${hopB.tag.toString(16)} (want 0x9fd3)`);
console.log(`              -> ${hopB.address ? eq(hopB.address) : hopB.err ?? 'no address'}`);

const preflightOk = codeOk && hopAok && hopBok;
console.log(`\n  pre-flight  ${preflightOk ? 'GREEN — the post-cutover chain already answers' : 'NOT GREEN'}`);

if (OP === 'status' || OP === 'preflight') {
    if (!preflightOk) {
        console.log('');
        if (!codeOk) console.log('  x the parent is not a mainnet .ton domain item (code hash).');
        if (!hopAok) console.log(`  x hop A: the collection does not route ${label} to its item.\n`
                               + '      If bits=0 the collection is not answering for this label at all;\n'
                               + '      if the address differs from the derived one, build/ and the chain\n'
                               + '      disagree and the salt or the item code has moved.');
        if (!hopBok) console.log(`  x hop B: ${label}'s item has no wallet record.\n`
                               + '      A minted name with no record answers bits=8 and NOTHING, which is\n'
                               + '      why this checks the tag and not the bit count. Write it first:\n'
                               + `      NAME=${label} WALLET=<addr> npx tsx scripts/admin-op.ts set-wallet-record`);
    }
    console.log(preflightOk && OP === 'preflight'
        ? '\n  Safe to run `cutover`. The rollback token above is your undo.\n' : '\n');
    process.exit(preflightOk ? 0 : 1);
}

// -------------------------------------------------------------- decide target
const target = OP === 'rollback'
    ? (() => {
        const t = process.env.ROLLBACK_TO?.trim();
        if (!t) die('set ROLLBACK_TO to the address to point back at — normally the\n'
                  + `    rollback token printed above: ${current.address ? eq(current.address) : '(none recorded)'}`);
        try { return Address.parse(t!); } catch (e: any) { return die(`ROLLBACK_TO is not an address — ${e.message}`) as never; }
    })()
    : collection;

if (OP === 'cutover' && !preflightOk) {
    die('pre-flight is not green. Sending now would take the zone dark.\n'
      + '    Run `npx tsx scripts/zone-cutover.ts preflight` and fix what it names.\n'
      + '    There is no override flag here on purpose: every failure above is a\n'
      + '    condition under which the cutover is known to break live resolution.');
}
if (process.env.CONFIRM !== 'yes') {
    die(`${OP} re-points a LIVE zone. Re-run with CONFIRM=yes when you mean it.`);
}

// ------------------------------------------------------- guard 3: the owner
const MNEMONIC = process.env.MNEMONIC?.trim();
if (!MNEMONIC) die('set MNEMONIC — the 24 words of the wallet that OWNS the domain');
const words = MNEMONIC!.split(/\s+/);
if (words.length !== 24) die(`MNEMONIC has ${words.length} words, expected 24`);
const kp = await mnemonicToPrivateKey(words);

let owner: Address | null = null;
try {
    const r = await client.runMethod(parent!, 'get_nft_data');
    r.stack.readBigNumber();     // init?
    r.stack.readBigNumber();     // index
    r.stack.readAddressOpt();    // collection
    owner = r.stack.readAddressOpt();
} catch (e: any) { die(`cannot read get_nft_data() on the parent — ${e.message}`); }
if (!owner) die('the parent item reports no owner. It may not be minted.');

// Derive both and match against the chain rather than trusting a config field:
// the domain owner is not necessarily the contract admin, so D.walletVersion is
// the wrong source here.
const candidates = [
    { v: 'v4', w: WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey }) },
    { v: 'v5', w: WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey }) },
];
const me = candidates.find((c) => c.w.address.equals(owner!));
console.log(`\n  domain owner   ${eq(owner!)}`);
for (const c of candidates) console.log(`  mnemonic ${c.v}    ${eq(c.w.address)}${c.w.address.equals(owner!) ? '   <- this one' : ''}`);
if (!me) {
    die('this mnemonic owns the domain under neither v4 nor v5R1.\n'
      + '    A non-owner send is refused by the item with exit 411 — after you have\n'
      + '    paid for it. Check you are using the wallet that holds emojiverse.ton.');
}

// ------------------------------------------------------------------- send it
//
// The exact body asserted against real mainnet `.ton` bytecode in
// tests/MainnetDnsChain.spec.ts §5. Note the BARE storeRef: the standard item
// reads the value as a plain ref if one is present, NOT as a Maybe. Our own
// item's `setRecord` uses storeMaybeRef and the two must not be confused.
const body = beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32)
    .storeUint(0n, 64)
    .storeUint(CAT_NEXT_RESOLVER, 256)
    .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(target).endCell())
    .endCell();

console.log(`\n  sending change_dns_record`);
console.log(`    to       ${eq(parent!)}`);
console.log(`    category 0x${CAT_NEXT_RESOLVER.toString(16)}   sha256("dns_next_resolver")`);
console.log(`    value    0xba93 || ${eq(target)}`);

const w = client.open(me!.w as any);
const before = await w.getSeqno();
await w.sendTransfer({
    seqno: before, secretKey: kp.secretKey,
    messages: [internal({ to: parent!, value: 50_000_000n, body, bounce: true })],
    sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
});
for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    if (await w.getSeqno() > before) { console.log('  seqno advanced.'); break; }
    if (i === 39) die('seqno never advanced after 60s. Nothing was charged.');
}

// ------------------------------------------------------------- guard 5: re-read
let landed = false;
for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    const now = await readNextResolver(parent!);
    if (now.address && now.address.equals(target)) { landed = true; break; }
}
console.log('');
if (!landed) {
    console.log(`  x the parent still does not name ${eq(target)}.`);
    console.log('    A non-owner send is refused with exit 411 and the seqno still moves,');
    console.log('    so "seqno advanced" is not evidence. Check the transaction on');
    console.log(`    https://tonviewer.com/${eq(parent!)}\n`);
    process.exit(1);
}
console.log(`  the parent now delegates to ${eq(target)}.`);
console.log('');
console.log('  NEXT, in order (playbook §P1 steps 7-9):');
console.log(`    1. walk it:  npx tsx scripts/live-dns-walk.ts ${label}.emojiverse.ton`);
console.log('       EXPECT FIVE HOPS, not four. Four means it has not re-pointed —');
console.log('       and it will still RESOLVE, through the legacy resolver, to the');
console.log('       same wallet. Resolution is not the test; the trace naming the');
console.log('       collection is. (Not mainnet-dns-walk.ts — that one is a sandbox');
console.log('       walk against fixture bytecode and cannot see mainnet state.)');
console.log('    2. re-test by hand in Telegram Wallet, Tonkeeper web, Tonkeeper phone —');
console.log('       the three surfaces this name is known to work in today.');
console.log('    3. only then lock-handover, and only then file the integrator asks.');
console.log('');
console.log('  ROLLBACK, if any of that is wrong — one message, one hop, no state to unwind:');
console.log(`    ROLLBACK_TO=${current.address ? eq(current.address) : '<the token above>'} \\`);
console.log('      MNEMONIC="…" npx tsx scripts/zone-cutover.ts rollback CONFIRM=yes');
console.log('');
