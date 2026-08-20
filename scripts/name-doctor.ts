/**
 * name-doctor.ts — WHY IS THIS NAME NOT WORKING?
 *
 *   npx tsx scripts/name-doctor.ts 🕊️🕊️🕊️🕊️🕊️
 *
 * Reads every piece of state a name has, in one pass, and says which one is the
 * problem. Written after a name stopped resolving following a transfer out and
 * back — which turned out to be the contract doing exactly what it was built to
 * do, and took a source dive to establish. That dive should not be the diagnostic
 * procedure.
 *
 * ===========================================================================
 * THE CASE THAT MOTIVATED IT — RECORDS ARE WIPED ON A CHANGE OF OWNER
 * ===========================================================================
 *
 * `emoji_nft_item.tolk:59` states the security property in one line:
 *
 *     a SOLD name never resolves to the seller  (records wiped on transfer)
 *
 * Without it, selling a name would leave it pointing at the SELLER's wallet.
 * The buyer's shiny new name quietly pays the previous owner until somebody
 * notices — which is a theft primitive, not an inconvenience.
 *
 * R12-2 narrowed the wipe to a REAL change of owner (`msg.newOwner != owner`),
 * so a self-transfer — the shape of every no-op or book-keeping move a wallet
 * makes — keeps its records. But a round trip A -> B -> A is TWO genuine owner
 * changes, and the contract says so explicitly:
 *
 *     (An escrow round-trip through a marketplace is two GENUINE owner
 *      changes and still wipes, which is the correct, conservative answer.)
 *
 * So: transfer a name anywhere and back, and it stops resolving until the owner
 * writes the record again. Working as designed. Indistinguishable from broken.
 *
 * ===========================================================================
 * WHY THE FAILURE IS INVISIBLE
 * ===========================================================================
 *
 * A minted name with no records answers `resolved_bits = 8` — fully consumed,
 * "I am authoritative for this name" — and returns NO record cell. It does not
 * answer 0. Measured against real mainnet `.ton` bytecode in
 * tests/MainnetDnsChain.spec.ts §5. Every hop succeeds, every hop count is
 * right, the walk terminates cleanly, and nobody can pay the holder.
 *
 * Anything that health-checks on hop counts or resolved bits calls this green.
 * So this script checks the RECORD, and reports the bits only as context.
 */
import { readFileSync, existsSync } from 'node:fs';
import { Address, Cell, beginCell } from '@ton/core';
import { TonClient } from '@ton/ton';
import { itemAddress } from '../wrappers/EmojiNft';
import { regNameHash } from '../wrappers/EmojiRegistrarV4';
import { CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { normalizeEmojiName } from '../wrappers/normalization';

const INPUT = process.argv[2];
if (!INPUT) {
    console.error('\n  usage: npx tsx scripts/name-doctor.ts <emoji-name>\n');
    process.exit(1);
}
const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  x ${DEP} not found\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));
const BASE = (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '');
const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const registrar = Address.parse(D.registrar);
const collection = Address.parse(D.collection);
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });

const n = normalizeEmojiName(INPUT);
if (!n.ok) { console.error(`\n  x "${INPUT}" is not a registrable name — ${(n as any).reason}\n`); process.exit(1); }
const NAME = (n as any).canonical as string;
const nameHash = regNameHash(NAME);
const itemCode = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf8').trim());
const item = itemAddress(itemCode, nameHash, collection);

console.log(`\n  name       ${NAME}`);
console.log(`  nameHash   0x${nameHash.toString(16)}`);
console.log(`  item       ${eq(item)}`);

const problems: string[] = [];
const note = (s: string) => problems.push(s);

// ---------------------------------------------------------------- the item
const st = await client.getContractState(item);
console.log(`  account    ${st.state}`);
if (st.state !== 'active') {
    console.log(`\n  x The item account does not exist. This name is NOT MINTED.`);
    console.log(`    A client walking it gets a thrown get-method at hop 5, which`);
    console.log(`    wrappers/tonDnsClient.ts correctly reads as "not found".\n`);
    process.exit(1);
}

let itemOwner: Address | null = null, expiresAt = 0, emojiCount = 0, isReserved = false;
try {
    const r = await client.runMethod(item, 'get_name_data');
    r.stack.readBigNumber();                 // index
    itemOwner = r.stack.readAddressOpt();
    expiresAt = Number(r.stack.readBigNumber());
    emojiCount = Number(r.stack.readBigNumber());
    isReserved = r.stack.readBoolean();
} catch (e: any) { note(`get_name_data() failed — ${e.message}`); }

let recordCount = -1;
try {
    const r = await client.runMethod(item, 'get_records');
    recordCount = Number(r.stack.readBigNumber());
} catch (e: any) { note(`get_records() failed — ${e.message}`); }

// ------------------------------------------------------------ the registry
let regOwner: Address | null = null, regExpiry = 0;
try {
    const r = await client.runMethod(registrar, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
    regOwner = r.stack.readAddressOpt();
} catch (e: any) { note(`ownerOf() failed — ${e.message}`); }
try {
    const r = await client.runMethod(registrar, 'expiryOf', [{ type: 'int', value: nameHash } as any]);
    regExpiry = Number(r.stack.readBigNumber());
} catch { /* non-fatal */ }

// --------------------------------------------------- what a client actually gets
let bits = -1, tag = 0, resolvesTo: Address | null = null;
try {
    const r = await client.runMethod(item, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
        { type: 'int', value: CATEGORY_WALLET } as any,
    ]);
    bits = Number(r.stack.readBigNumber());
    const c = r.stack.readCellOpt();
    if (c) { const p = c.beginParse(); tag = p.loadUint(16); if (p.remainingBits >= 267) resolvesTo = p.loadAddress(); }
} catch (e: any) { note(`dnsresolve() failed — ${e.message}`); }

const now = Math.floor(Date.now() / 1000);
const days = (t: number) => Math.round((t - now) / 86400);

console.log('');
console.log(`  tier       ${emojiCount} emoji${isReserved ? '   (RESERVED)' : ''}`);
console.log(`  expires    ${expiresAt ? new Date(expiresAt * 1000).toISOString().slice(0, 10) : 'never (permanent)'}`
          + `${expiresAt ? `   ${days(expiresAt)} days` : ''}`);
console.log(`  records    ${recordCount < 0 ? '(unreadable)' : recordCount}`);
console.log('');
console.log(`  item owner     ${itemOwner ? eq(itemOwner) : 'none'}`);
console.log(`  registry owner ${regOwner ? eq(regOwner) : 'none'}`);
console.log('');
console.log(`  dnsresolve "\\0"  bits=${bits}  tag=0x${tag.toString(16)}  -> ${resolvesTo ? eq(resolvesTo) : 'NO RECORD'}`);

// ------------------------------------------------------------------ verdicts
console.log('');
let fatal = false;

// 1. Owner desync. The item and the registry are separate contracts and CAN
//    disagree — the item ships a permissionless `ResyncOwner` (0x7e5a9c01)
//    precisely because a cross-contract push can be dropped. Check it before
//    anything else: every owner-only op reads one of these two, so a desync
//    presents as "the contract says I am not the owner of my own name".
if (itemOwner && regOwner && !itemOwner.equals(regOwner)) {
    fatal = true;
    console.log(`  x OWNER DESYNC — the item and the registry disagree.`);
    console.log(`      item     ${eq(itemOwner)}`);
    console.log(`      registry ${eq(regOwner)}`);
    console.log(`    Fix: send ResyncOwner (op 0x7e5a9c01, empty body after the query id)`);
    console.log(`    to the item. It is PERMISSIONLESS — anyone can send it, including you.`);
} else if (itemOwner && regOwner) {
    console.log(`  ok owner agrees across the item and the registry`);
}

// 2. Expiry.
if (expiresAt && expiresAt < now) {
    fatal = true;
    console.log(`  x EXPIRED ${-days(expiresAt)} days ago. Past expiry the item refuses to`);
    console.log(`    resolve regardless of records — "a LAPSED name stops resolving"`);
    console.log(`    (emoji_nft_item.tolk:60). Renew it.`);
}

// 3. The records, which is the case this script was written for.
if (!fatal && (recordCount === 0 || (bits === 8 && !resolvesTo))) {
    console.log(`  x NO WALLET RECORD — this is why it does not resolve.`);
    console.log('');
    console.log(`    Note the shape of the failure: bits=${bits}, not 0. The item says it is`);
    console.log(`    authoritative for the name and then returns nothing, so every hop`);
    console.log(`    succeeds and the name still cannot be paid.`);
    console.log('');
    console.log(`    THE USUAL CAUSE IS A TRANSFER. Records are wiped on any real change`);
    console.log(`    of owner, so that a sold name never resolves to the seller. A round`);
    console.log(`    trip A -> B -> A is two genuine changes and wipes both times. This is`);
    console.log(`    the security property working, not a fault.`);
    console.log('');
    // Deliberately NOT `admin-op.ts set-wallet-record`. That tool refuses unless
    // the mnemonic derives `D.admin`, and a transferred name is precisely the
    // case where the owner is somebody else — which is the same event that
    // emptied the records. `set-record.ts` matches the mnemonic against the
    // item's own on-chain owner instead of against the deploy record.
    console.log(`    Fix — from the OWNER's wallet (${itemOwner ? eq(itemOwner) : 'unknown'}):`);
    console.log(`      NAME=${NAME} WALLET=${itemOwner ? eq(itemOwner) : '<addr>'} \\`);
    console.log(`        MNEMONIC="…" CONFIRM=yes npx tsx scripts/set-record.ts`);
    fatal = true;
}

if (!fatal && resolvesTo) {
    console.log(`  ok the name resolves to ${eq(resolvesTo)}`);
    console.log('');
    console.log(`  Walk it from the real root to be sure the whole chain agrees:`);
    console.log(`    npx tsx scripts/live-dns-walk.ts ${NAME}.emojiverse.ton`);
}

for (const p of problems) console.log(`  ! ${p}`);
console.log('');
process.exit(fatal ? 1 : 0);
