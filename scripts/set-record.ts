/**
 * set-record.ts — WRITE A NAME'S WALLET RECORD, FROM WHICHEVER WALLET OWNS IT.
 *
 *   NAME=🕊️🕊️🕊️🕊️🕊️ WALLET=EQ…target  MNEMONIC="…24 words…" \
 *     npx tsx scripts/set-record.ts
 *
 * ===========================================================================
 * WHY THIS EXISTS ALONGSIDE `admin-op.ts set-wallet-record`
 * ===========================================================================
 *
 * `SetRecord` is OWNER-only on chain, not admin-only. `admin-op.ts` nonetheless
 * refuses to run unless the mnemonic derives `D.admin`, and its own comment says
 * why that was thought to be enough:
 *
 *     Owner-only, not admin-only. It works here because the admin owns the
 *     names it minted; for a name the admin does not own, this refuses with 403.
 *
 * The premise held right up until a name was transferred. Measured 2026-08-20:
 * 🕊️🕊️🕊️🕊️🕊️ sits on EQCeJcNr…, which is neither the admin's v4 nor its v5
 * address — so the one tool that can write a record refused to send, on a name
 * whose records had just been wiped by that very transfer. The two facts
 * compound: transferring a name is exactly what empties its records, and it is
 * also exactly what moves it out of reach of the tool that refills them.
 *
 * So this derives BOTH wallet versions from the mnemonic and matches them
 * against the item's own `get_name_data()` owner, the same way
 * `zone-cutover.ts` matches the domain owner. No config file is consulted: the
 * owner of a name is a fact about the chain, not about our deploy record, and
 * after the first transfer the deploy record knows nothing about it.
 *
 * It is also the reference for what the front end's "Manage" action does — the
 * single most-needed post-purchase flow, since every marketplace buyer receives
 * a name with no records and no on-chain error explaining why.
 */
import { Address, TonClient, WalletContractV4, WalletContractV5R1, internal } from '@ton/ton';
import { SendMode, Cell, beginCell } from '@ton/core';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { readFileSync, existsSync } from 'node:fs';
import { itemAddress, itemSetRecordBody } from '../wrappers/EmojiNft';
import { regNameHash } from '../wrappers/EmojiRegistrarV4';
import { CATEGORY_WALLET, walletRecordCell } from '../wrappers/EmojiResolverV2';
import { normalizeEmojiName } from '../wrappers/normalization';

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  x ${DEP} not found\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));
const BASE = (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '');
const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const collection = Address.parse(D.collection);
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const die = (m: string) => { console.error(`\n  x ${m}\n`); process.exit(1); };

const NAME_IN = process.env.NAME ?? process.argv[2];
if (!NAME_IN) die('set NAME to the name whose record you are writing');
const n = normalizeEmojiName(NAME_IN!);
if (!n.ok) die(`"${NAME_IN}" is not a registrable name — ${(n as any).reason}`);
const NAME = (n as any).canonical as string;

const W = process.env.WALLET;
if (!W) die('set WALLET to the address the name should resolve to');
let target: Address;
try { target = Address.parse(W!); } catch (e: any) { die(`WALLET is not an address — ${e.message}`); }

const itemCode = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf8').trim());
const item = itemAddress(itemCode, regNameHash(NAME), collection);

console.log(`\n  name        ${NAME}`);
console.log(`  item        ${eq(item)}`);

const st = await client.getContractState(item);
if (st.state !== 'active') {
    die(`${NAME} is not minted — the item is ${st.state}.\n`
      + '    A record cannot be written to an account that does not exist.');
}

// ------------------------------------------------- the owner, per the chain
let owner: Address | null = null, expiresAt = 0;
try {
    const r = await client.runMethod(item, 'get_name_data');
    r.stack.readBigNumber();            // index
    owner = r.stack.readAddressOpt();
    expiresAt = Number(r.stack.readBigNumber());
} catch (e: any) { die(`cannot read get_name_data() — ${e.message}`); }
if (!owner) die('the item reports no owner.');

const now = Math.floor(Date.now() / 1000);
if (expiresAt && expiresAt < now) {
    die(`${NAME} EXPIRED on ${new Date(expiresAt * 1000).toISOString().slice(0, 10)}.\n`
      + '    Past expiry the item refuses to resolve whatever records it holds, so\n'
      + '    writing one changes nothing. Renew it first.');
}

const MNEMONIC = process.env.MNEMONIC?.trim();
if (!MNEMONIC) die(`set MNEMONIC — the 24 words of the wallet that OWNS this name (${eq(owner!)})`);
const words = MNEMONIC!.split(/\s+/);
if (words.length !== 24) die(`MNEMONIC has ${words.length} words, expected 24`);
const kp = await mnemonicToPrivateKey(words);

const candidates = [
    { v: 'v4', w: WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey }) },
    { v: 'v5', w: WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey }) },
];
const me = candidates.find((c) => c.w.address.equals(owner!));

console.log(`  owner       ${eq(owner!)}`);
for (const c of candidates) {
    console.log(`  mnemonic ${c.v} ${eq(c.w.address)}${c.w.address.equals(owner!) ? '   <- this one' : ''}`);
}
console.log(`  resolves to ${eq(target!)}${target!.equals(owner!) ? '   (the owner)' : '   (NOT the owner — deliberate?)'}`);

if (!me) {
    die('this mnemonic does not own the name under either v4 or v5R1.\n\n'
      + `        the name is owned by  ${eq(owner!)}\n\n`
      + '    SetRecord is owner-only: the item answers a non-owner with 403, and\n'
      + '    because that is a paid path the refusal arrives as a REFUND with\n'
      + '    compute exit 0 — a transaction that looks entirely successful and\n'
      + '    changes nothing. Use the mnemonic of the wallet above.');
}

if (process.env.CONFIRM !== 'yes') {
    die('re-run with CONFIRM=yes to send.');
}

const w = client.open(me!.w as any);
const before = await w.getSeqno();
console.log(`\n  sending SetRecord -> ${eq(item)}  (${me!.v}, seqno ${before})`);
await w.sendTransfer({
    seqno: before, secretKey: kp.secretKey,
    // 0.1: the item charges rent for the record it is about to store.
    messages: [internal({ to: item, value: 100_000_000n, bounce: true,
        body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(target!) }) })],
    sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
});
for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    if (await w.getSeqno() > before) { console.log('  seqno advanced.'); break; }
    if (i === 39) die('seqno never advanced after 60s. Nothing was charged.');
}

// ------------------------------------------------------------- read it back
//
// Off the item's own dnsresolve — what a WALLET calls — not off a storage
// getter. The point is that a client can see it. And the read-back is the only
// proof: a malformed body is refunded with reason 418 and compute exit 0, so
// the transaction succeeding says nothing about the record existing.
await new Promise((r) => setTimeout(r, 6000));
for (let i = 0; i < 10; i++) {
    try {
        const r = await client.runMethod(item, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any,
        ]);
        r.stack.readBigNumber();
        const rec = r.stack.readCellOpt();
        if (rec) {
            const sl = rec.beginParse();
            const tag = sl.loadUint(16);
            const got = sl.loadAddress();
            console.log(`\n  dnsresolve tag  0x${tag.toString(16)}   (0x9fd3 is a wallet record)`);
            console.log(`  resolves to     ${eq(got)}`);
            const ok = got.equals(target!);
            console.log(ok ? `\n  ${NAME} resolves again.\n`
                           : `\n  x it resolves somewhere else — expected ${eq(target!)}\n`);
            if (ok) {
                console.log(`  Confirm the whole chain agrees:`);
                console.log(`    npx tsx scripts/live-dns-walk.ts ${NAME}.emojiverse.ton\n`);
            }
            process.exit(ok ? 0 : 1);
        }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 3000));
}
console.log('\n  x the item still returns no record. The write may have been refused —');
console.log('    a malformed body is refunded with reason 418 and compute exit 0.\n');
process.exit(1);
