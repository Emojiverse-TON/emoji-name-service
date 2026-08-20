/**
 * admin-op.ts — THE LOCKDOWN OPS, WITH THEIR ORDERING ENFORCED.
 *
 *   npx tsx scripts/admin-op.ts status
 *   npx tsx scripts/admin-op.ts set-policy
 *   npx tsx scripts/admin-op.ts lock-handover     CONFIRM=yes
 *   npx tsx scripts/admin-op.ts lock-policy       CONFIRM=yes
 *
 *   ATTESTATION='<json from sign-admin.ts --json>' NAME=🧪🧪 YEARS=5 \
 *     npx tsx scripts/admin-op.ts admin-mint      CONFIRM=yes
 *
 * WHY THIS EXISTS
 *
 * After the deploy, three ops remain and two of them are ONE-WAY. Before this
 * script there was tooling for exactly one:
 *
 *   SetNormalizationPolicy   scripts/set-policy.ts — but v4-only, so it refused
 *                            to run against a v5 admin (this deployment's).
 *   LockHandover             nothing. Referenced by preflight, sent by nothing.
 *   LockNormalizationPolicy  nothing.
 *
 * Sending a one-way op by hand from a wallet UI, against an immutable contract,
 * with the ordering held in someone's head, is how the expensive mistakes happen.
 * So the ordering is a precondition here, not a paragraph in a runbook:
 *
 *   - `lock-policy` REFUSES unless the chain's normalizationPolicy() already
 *     equals this build's policyHash(). That is preflight H-9, inline, at the
 *     only moment it can still save you. Locking a hash this build does not
 *     implement has no remedy but redeploying the registrar and migrating the
 *     registry — nothing on chain can tell a real digest from a wrong one, and
 *     `0x99` is as acceptable to the contract as the truth.
 *   - `lock-handover` REFUSES while the collection still serves placeholder
 *     metadata or points its resolver somewhere other than itself. After the
 *     lock, SetContent costs 48h + a permissionless ApplyContent; before it, it
 *     is instant. That window is the entire margin for error on the base URI.
 *
 * The wallet version comes from the deployment record, not from an env var, for
 * the same reason the deploy config does (R31-W2/W3).
 *
 * ENV
 *   MNEMONIC     the ADMIN wallet's 24 words. Required for anything that sends.
 *   TON_ENDPOINT default: whatever the deployment record used.
 *   TON_API_KEY  optional
 *   OUT          deployment record. Default deploy-localnet.json
 *   CONFIRM=yes  required for the two one-way ops.
 */
import { Address, TonClient, WalletContractV4, WalletContractV5R1, internal } from '@ton/ton';
import { SendMode, Cell, beginCell } from '@ton/core';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { readFileSync, existsSync } from 'node:fs';
import { setNormalizationPolicyBody, lockNormalizationPolicyBody, adminMintBody,
         regNameHash, uriSuffixCell } from '../wrappers/EmojiRegistrarV4';
import { lockHandoverBody, itemAddress, itemSetRecordBody } from '../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell } from '../wrappers/EmojiResolverV2';
import { policyHash, normalizeEmojiName } from '../wrappers/normalization';

const OP = (process.argv[2] ?? '').trim();
const OPS = ['status', 'set-policy', 'lock-handover', 'lock-policy', 'admin-mint', 'set-wallet-record'];
if (!OPS.includes(OP)) {
    console.error(`\n  usage: npx tsx scripts/admin-op.ts <${OPS.join('|')}>\n`);
    process.exit(1);
}

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  x ${DEP} not found — deploy first\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));

const BASE = (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '');
const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const registrar = Address.parse(D.registrar);
const collection = Address.parse(D.collection);
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const die = (m: string) => { console.error(`\n  x ${m}\n`); process.exit(1); };

console.log(`\n  endpoint    ${BASE}`);
console.log(`  registrar   ${eq(registrar)}`);
console.log(`  collection  ${eq(collection)}`);

// ------------------------------------------------------------------ read state
const hex32 = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');
const WANT = policyHash();

// The real ABI, read once. Both of these return TUPLES, which is worth stating
// because an earlier cut of this script read them as scalars and invented a
// separate `policyLocked()` getter that does not exist:
//
//   registrar  normalizationPolicy(): (int hash, bool locked)
//   collection handover(): (address admin, address? pendingAdmin, int adminAt,
//                           address minter, address? pendingMinter, int minterAt,
//                           bool handoverLocked)
//   collection collection_resolver(): (address resolver, address? pending, int at)
let chainPolicy = 0n, policyLocked = false, handoverLocked = false;
try {
    const r = await client.runMethod(registrar, 'normalizationPolicy');
    chainPolicy = r.stack.readBigNumber();
    policyLocked = r.stack.readBoolean();
} catch (e: any) { die(`cannot read normalizationPolicy() — ${e.message}`); }
try {
    const r = await client.runMethod(collection, 'handover');
    r.stack.readAddress();      // admin
    r.stack.readAddressOpt();   // pendingAdmin
    r.stack.readBigNumber();    // pendingAdminAt
    r.stack.readAddress();      // minter
    r.stack.readAddressOpt();   // pendingMinter
    r.stack.readBigNumber();    // pendingMinterAt
    handoverLocked = r.stack.readBoolean();
} catch (e: any) { die(`cannot read handover() — ${e.message}`); }

console.log('');
console.log(`  normalizationPolicy()  ${hex32(chainPolicy)}`);
console.log(`  this build wants       ${hex32(WANT)}`);
console.log(`  policy published       ${chainPolicy === WANT ? 'YES' : chainPolicy === 0n ? 'no (0 sentinel)' : 'MISMATCH'}`);
console.log(`  policy locked          ${policyLocked}`);
console.log(`  handover locked        ${handoverLocked}`);

if (OP === 'status') {
    console.log('\n  Order: set-policy -> (preflight H-9 green) -> lock-handover -> lock-policy');
    console.log('  lock-handover only once the metadata base URI is final.\n');
    process.exit(0);
}

// ------------------------------------------------------------ the order guards
if (OP === 'lock-policy') {
    if (chainPolicy === 0n) {
        die('the policy is still the 0 sentinel. Run `set-policy` first.\n'
          + '    The contract refuses to lock 0 anyway (466), but stopping here is clearer.');
    }
    if (chainPolicy !== WANT) {
        die(`the chain's policy is NOT this build's hash. Locking it is UNRECOVERABLE.\n\n`
          + `        chain  ${hex32(chainPolicy)}\n`
          + `        build  ${hex32(WANT)}\n\n`
          + '    Nothing on chain can tell a real digest from a wrong one, so the contract\n'
          + '    would accept this lock happily and every future attestation would commit to\n'
          + '    a ruleset this build does not implement. The only remedy after locking is\n'
          + '    redeploying the registrar and migrating the registry.\n\n'
          + '    Publish the right hash with `set-policy`, confirm preflight H-9 is green,\n'
          + '    then come back.');
    }
    if (policyLocked) die('already locked. Nothing to do.');
}

if (OP === 'lock-handover') {
    if (handoverLocked) die('already locked. Nothing to do.');
    // The two things that become 48h-expensive the moment this lands.
    let resolver: Address | null = null;
    try {
        const r = await client.runMethod(collection, 'collection_resolver');
        resolver = r.stack.readAddress();   // (resolver, pending, at) — first only
    } catch { /* reported below */ }
    if (!resolver || !resolver.equals(collection)) {
        die(`collection_resolver() is ${resolver ? eq(resolver) : 'unreadable'}, not the collection.\n`
          + '    SetResolver is instant now and 48h + ApplyResolver after this lock. Fix it first.');
    }
    let content = '';
    try {
        const r = await client.runMethod(collection, 'get_collection_data');
        r.stack.readBigNumber();
        const c: Cell = r.stack.readCell();
        const s = c.beginParse(); s.loadUint(8);
        content = s.loadBuffer(s.remainingBits / 8).toString('utf8');
    } catch { /* reported below */ }
    if (/example|PLACEHOLDER|localhost/i.test(content)) {
        die(`the collection still serves placeholder metadata: ${content}\n`
          + '    SetContent is instant now and 48h + ApplyContent after this lock.');
    }
    console.log(`\n  collection_resolver()  ${eq(resolver)}   (itself — correct)`);
    console.log(`  collectionContent      ${content}`);
    console.log('\n  Confirm BEFORE locking: is the metadata base URI final, and has');
    console.log('  `npx tsx scripts/verify-metadata.ts 🚀🌙` passed against this deployment?');
    console.log('  After this lands, changing it costs 48 hours.');
}

// --------------------------------------------------------------- admin-mint
//
// The attestation is produced by the SIGNER repo's CLI, which is the only thing
// that holds the seed:
//
//   SIGNER_SEED=<hex> REGISTRAR=EQ… TON_ENDPOINT=… \
//     npx tsx tools/sign-admin.ts --purpose adminMint --name 🧪🧪 --sender EQ<admin> --json
//
// Paste its JSON into ATTESTATION here. Keeping the seed in one repo and the
// sending wallet in the other is deliberate: neither tool can do the whole thing
// alone, which is the two-key separation R30-F3 exists to restore.
let mintPlan: { nameHash: bigint; canonical: string; emojiCount: number;
                years: number; item: Address; att: any } | null = null;
if (OP === 'admin-mint') {
    const RAW = process.env.ATTESTATION;
    if (!RAW) die('set ATTESTATION to the JSON from `sign-admin.ts --purpose adminMint --json`');
    let att: any;
    try { att = JSON.parse(RAW!); } catch (e: any) { die(`ATTESTATION is not JSON — ${e.message}`); }

    const NAME = process.env.NAME;
    if (!NAME) die('set NAME to the name you are minting, exactly as you passed it to sign-admin.ts');
    const n = normalizeEmojiName(NAME!);
    if (!n.ok) die(`"${NAME}" is not a registrable name — ${(n as any).reason}`);
    const canonical = (n as any).canonical as string;
    const emojiCount = (n as any).emojiCount as number;

    // The same three cross-checks the reference client makes before spending.
    // A signature bound to a different payer, name or ruleset answers 402 with
    // compute exit 0 and a refund — a "successful" transaction that mints nothing.
    if (att.canonical !== canonical) die(`the attestation is for ${JSON.stringify(att.canonical)}, you asked for ${JSON.stringify(canonical)}`);
    if (BigInt(att.nameHash) !== regNameHash(canonical)) die('the attestation nameHash is not this name');
    if (att.boundSender !== D.admin) die(`the attestation is bound to ${att.boundSender}, not the admin ${D.admin}`);
    if (!att.signature) die('the attestation has no signature field');

    const years = Number(process.env.YEARS ?? '1');
    if (!Number.isInteger(years) || years < 0 || years > 10) {
        die(`YEARS must be an integer 0..10 (MAX_TOTAL_TERM is 10 years). Got ${process.env.YEARS}`);
    }

    const itemCode = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf8').trim());
    const nameHash = regNameHash(canonical);
    const item = itemAddress(itemCode, nameHash, collection);

    const st = await client.getContractState(item);
    if (st.state === 'active') die(`${canonical} is already minted — its item is active at ${eq(item)}`);

    console.log('');
    console.log(`  name        ${canonical}   (${emojiCount} emoji)`);
    console.log(`  nameHash    0x${nameHash.toString(16)}`);
    console.log(`  item        ${eq(item)}   (${st.state})`);
    console.log(`  owner       ${D.admin}`);
    console.log(`  term        ${years === 0 ? 'PERMANENT' : years + ' year(s)'}`);
    console.log(`  ttl left    ${att.sigValidUntil - Math.floor(Date.now() / 1000)}s`);

    if (years === 0) {
        console.log('');
        console.log('  *** numYears 0 MINTS A PERMANENT NAME. ***');
        console.log('  It never expires, never returns to circulation, and can NEVER be');
        console.log('  re-issued — not by you, not by a future admin. That is the right');
        console.log('  choice for a name you intend to sell as permanent, and the wrong one');
        console.log('  for a test or a canary. If you meant "a long time", pass YEARS=5.');
    }
    mintPlan = { nameHash, canonical, emojiCount, years, item, att };
}

// -------------------------------------------------------- set-wallet-record
//
// A minted name resolves to NOTHING until its item carries a wallet record.
// That is the difference between "the DNS chain completes" and "someone can
// send you funds", and it is easy to miss because every preflight row can be
// green while the name is still a dead end.
//
// It matters most for the zone cutover. `🧪🧪.emojiverse.ton` resolves TODAY
// through the pre-R12 resolver, which has a wallet record written into it by
// hand. Re-point the parent at the collection without setting the record here
// and the name keeps "resolving" in the sense that the hops complete — while
// answering with nothing, which to a holder is indistinguishable from broken.
//
// Owner-only, not admin-only. It works here because the admin owns the names it
// minted; for a name the admin does not own, this refuses with 403.
let recordPlan: { item: Address; canonical: string; wallet: Address } | null = null;
if (OP === 'set-wallet-record') {
    const NAME = process.env.NAME;
    if (!NAME) die('set NAME to the name whose record you are writing');
    const W = process.env.WALLET;
    if (!W) die('set WALLET to the address the name should resolve to');
    const n = normalizeEmojiName(NAME!);
    if (!n.ok) die(`"${NAME}" is not a registrable name — ${(n as any).reason}`);
    const canonical = (n as any).canonical as string;
    let wallet: Address;
    try { wallet = Address.parse(W!); } catch (e: any) { die(`WALLET is not an address — ${e.message}`); }

    const itemCode = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf8').trim());
    const item = itemAddress(itemCode, regNameHash(canonical), collection);
    const st = await client.getContractState(item);
    if (st.state !== 'active') {
        die(`${canonical} is not minted — its item is ${st.state} at ${eq(item)}.\n`
          + '    Mint it first; a record cannot be written to an account that does not exist.');
    }
    console.log('');
    console.log(`  name        ${canonical}`);
    console.log(`  item        ${eq(item)}   (${st.state})`);
    console.log(`  category    wallet  0x${CATEGORY_WALLET.toString(16)}`);
    console.log(`  resolves to ${eq(wallet!)}`);
    recordPlan = { item, canonical, wallet: wallet! };
}

const ONE_WAY = OP === 'lock-policy' || OP === 'lock-handover' || OP === 'admin-mint';
if (ONE_WAY && process.env.CONFIRM !== 'yes') {
    die(`${OP} is ONE-WAY and has no undo. Re-run with CONFIRM=yes when you mean it.`);
}

// ------------------------------------------------------------------- send it
const MNEMONIC = process.env.MNEMONIC?.trim();
if (!MNEMONIC) die(`set MNEMONIC — the ADMIN wallet (${D.admin})`);
const words = MNEMONIC!.split(/\s+/);
if (words.length !== 24) die(`MNEMONIC has ${words.length} words, expected 24`);
const kp = await mnemonicToPrivateKey(words);

// R31-W3: from the record, not an env var. A v4/v5 mix-up derives a different
// address, which here means "not the admin" and a refusal from the contract.
const version = (D.walletVersion ?? process.env.WALLET_VERSION ?? 'v4').trim();
const wallet = version === 'v5'
    ? WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey });
if (!wallet.address.equals(Address.parse(D.admin))) {
    die(`this mnemonic is not the admin.\n`
      + `        record admin  ${D.admin}\n`
      + `        mnemonic (${version})  ${eq(wallet.address)}\n\n`
      + '    If the addresses differ only in their last few characters they may still be\n'
      + '    the same account in EQ vs UQ form — but this compares the raw hash, so a\n'
      + '    mismatch here is a genuinely different wallet. Check WALLET_VERSION.');
}

const target = OP === 'lock-handover' ? collection
             : OP === 'set-wallet-record' ? recordPlan!.item
             : registrar;
const body = OP === 'set-policy' ? setNormalizationPolicyBody(WANT)
           : OP === 'lock-policy' ? lockNormalizationPolicyBody()
           : OP === 'admin-mint' ? adminMintBody({
                 nameHash: mintPlan!.nameHash,
                 emojiCount: mintPlan!.emojiCount,
                 numYears: mintPlan!.years,
                 sigValidUntil: mintPlan!.att.sigValidUntil,
                 owner: Address.parse(D.admin),
                 name: mintPlan!.canonical,
                 content: uriSuffixCell(mintPlan!.canonical),
                 signature: Buffer.from(mintPlan!.att.signature, 'hex'),
             })
           : OP === 'set-wallet-record' ? itemSetRecordBody({
                 category: CATEGORY_WALLET,
                 record: walletRecordCell(recordPlan!.wallet),
             })
           : lockHandoverBody();
// AdminMint deploys an NFT item, which has to arrive funded — the item's own rent
// reserve is ITEM_FULL_RENT 0.48 and the mint carries it. The lock/policy ops send
// nothing onward, so 0.05 covers their gas with change. Overpayment is refunded on
// both paths.
const value = OP === 'admin-mint' ? 1_500_000_000n
            : OP === 'set-wallet-record' ? 100_000_000n   // 0.1: the item charges rent for the record
            : 50_000_000n;

const w = client.open(wallet as any);
const before = await w.getSeqno();
console.log(`\n  sending ${OP} -> ${eq(target)}  (${version}, seqno ${before})`);
await w.sendTransfer({
    seqno: before, secretKey: kp.secretKey,
    messages: [internal({ to: target, value, body, bounce: true })],
    sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
});
for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 1500));
    if (await w.getSeqno() > before) { console.log('  seqno advanced.'); break; }
    if (i === 39) die('seqno never advanced after 60s. Nothing was charged; check the endpoint\n'
                    + '    (several public RPCs accept a BOC, answer ok, and never broadcast it)');
}

// ------------------------------------------------------------------- confirm
await new Promise(r => setTimeout(r, 4000));
// R31-A1. FOR A MINT, THE PROOF IS THE ITEM — NOT THE EXIT CODE.
//
// AdminMint is a paid path, and every refusal on a paid path is a REFUND: a
// perfectly successful transaction, compute exit 0, with a RejectedRefund body.
// A wrong signature binding answers 402 exactly that way. So "the seqno moved"
// and "exit 0" both mean nothing here. The only thing that means the name exists
// is an active account at the derived item address, agreed by the registry.
if (OP === 'set-wallet-record') {
    // Read it back off the item's own dnsresolve, which is what a wallet calls —
    // not off a storage getter. The point is that a CLIENT can see it.
    const { item, canonical, wallet } = recordPlan!;
    await new Promise(r => setTimeout(r, 5000));
    try {
        const r = await client.runMethod(item, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any,
        ]);
        r.stack.readBigNumber();               // resolved_bits
        const rec = r.stack.readCellOpt();
        if (rec) {
            const sl = rec.beginParse();
            const tag = sl.loadUint(16);
            const got = sl.loadAddress();
            console.log('');
            console.log(`  dnsresolve tag  0x${tag.toString(16)}   (0x9fd3 is a wallet record)`);
            console.log(`  resolves to     ${eq(got)}`);
            const okNow = got.equals(wallet);
            console.log(okNow
                ? `\n  ${canonical} now resolves to your wallet.\n`
                : `\n  x it resolves somewhere else — expected ${eq(wallet)}\n`);
            process.exit(okNow ? 0 : 1);
        }
        console.log('\n  x the item returned no record. The write may have been refused —');
        console.log('    a malformed body is refunded with reason 418 and compute exit 0.\n');
        process.exit(1);
    } catch (e: any) {
        console.log(`\n  x could not read the record back: ${e.message}\n`);
        process.exit(1);
    }
}

if (OP === 'admin-mint') {
    const { item, canonical, nameHash } = mintPlan!;
    let st = 'uninit';
    for (let i = 0; i < 25; i++) {
        await new Promise(r => setTimeout(r, 2000));
        st = (await client.getContractState(item)).state;
        if (st === 'active') break;
    }
    let owner: string | null = null;
    try {
        const r = await client.runMethod(registrar, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
        owner = r.stack.readAddressOpt()?.toString({ bounceable: true, urlSafe: true }) ?? null;
    } catch { /* reported below */ }
    console.log('');
    console.log(`  item account    ${st}   ${eq(item)}`);
    console.log(`  registry owner  ${owner ?? 'null'}`);
    if (st === 'active' && owner === D.admin) {
        console.log(`\n  ${canonical} is minted, and the registry agrees on the owner.`);
        console.log(`  Check it: https://tonviewer.com/${eq(item)}\n`);
        process.exit(0);
    }
    console.log('\n  x NOT minted. The transaction may well have succeeded and refunded —');
    console.log('    a wrong signature binding answers 402 with compute exit 0. Re-read the');
    console.log('    attestation cross-checks above, and mint again with a fresh one.\n');
    process.exit(1);
}

const after = await (async () => {
    try {
        if (OP === 'lock-handover') {
            const r = await client.runMethod(collection, 'handover');
            r.stack.readAddress(); r.stack.readAddressOpt(); r.stack.readBigNumber();
            r.stack.readAddress(); r.stack.readAddressOpt(); r.stack.readBigNumber();
            return `handoverLocked = ${r.stack.readBoolean()}`;
        }
        const r = await client.runMethod(registrar, 'normalizationPolicy');
        const h = r.stack.readBigNumber();
        return `normalizationPolicy() = ${hex32(h)}   locked = ${r.stack.readBoolean()}`;
    } catch (e: any) { return `(could not re-read: ${e.message})`; }
})();
console.log(`\n  ${after}`);
console.log('\n  Re-run `npx tsx scripts/preflight-check.ts` to confirm the row moved.\n');
