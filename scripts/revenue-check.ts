/**
 * revenue-check.ts — IS THE MONEY WORKING?
 *
 *   npx tsx scripts/revenue-check.ts                 # treasury + royalty config
 *   npx tsx scripts/revenue-check.ts 🎰🎰🎰🎰🎰🎰      # ...plus audit that name's sales
 *
 * Two independent questions that get conflated, and they have different answers
 * in different places:
 *
 *   1. PRIMARY revenue — registrations, renewals, permanent upgrades, auction
 *      settlements. This is OUR contract's behaviour. The registrar IS the
 *      treasury: partners and referrers are paid in the same transaction as the
 *      sale, and whatever remains sits in the registrar's balance until
 *      `WithdrawFees` moves it to `feeDestination`.
 *
 *   2. SECONDARY royalty — a marketplace resale. This is the MARKETPLACE's
 *      behaviour, not ours. We publish TEP-66 `royalty_params()`; GetGems reads
 *      it when a listing is created and its sale contract pays out accordingly.
 *      Nothing in our contracts can enforce it, observe it, or even know it
 *      happened. The only way to check is to look at where the money went.
 *
 * WHY THE ROYALTY CHECK LOOKS AT THE WHOLE EVENT
 *
 * tonapi summarises a GetGems sale as ONE `NftPurchase` action carrying price,
 * buyer and seller — and nothing about the splits. The royalty, the marketplace
 * fee and the seller's proceeds are separate messages inside the same trace. So
 * this dumps every value-moving action in the event and lets you see the split
 * directly, rather than trusting a summary that does not model it.
 *
 * A ROYALTY OF ZERO IS NOT NECESSARILY A BUG. A listing created BEFORE the
 * collection published its royalty params, or one created by a marketplace that
 * does not honour TEP-66, pays nothing — and there is no remedy after the fact.
 * What this tells you is what actually happened, which is the thing worth knowing
 * before you assume royalties are a revenue line.
 */
import { readFileSync, existsSync } from 'node:fs';
import { Address, Cell } from '@ton/core';
import { TonClient } from '@ton/ton';
import { itemAddress } from '../wrappers/EmojiNft';
import { regNameHash } from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../wrappers/normalization';

const DEP = process.env.OUT ?? 'deploy-localnet.json';
if (!existsSync(DEP)) { console.error(`\n  x ${DEP} not found\n`); process.exit(1); }
const D = JSON.parse(readFileSync(DEP, 'utf8'));
const BASE = (process.env.TON_ENDPOINT ?? D.endpoint).replace(/\/$/, '');
const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const TONAPI = process.env.TONAPI ?? 'https://tonapi.io';
const registrar = Address.parse(D.registrar);
const collection = Address.parse(D.collection);
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const gram = (n: bigint | number) => (Number(n) / 1e9).toFixed(4).padStart(12);

const api = async (p: string) => {
    const r = await fetch(`${TONAPI}${p}`, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`HTTP ${r.status} on ${p}`);
    return r.json() as any;
};

// ===================================================== 1. the royalty CONFIG
console.log(`\n  ── royalty configuration (TEP-66) ──`);
let royNum = 0, royDen = 1, royDest: Address | null = null;
try {
    const r = await client.runMethod(collection, 'royalty_params');
    royNum = Number(r.stack.readBigNumber());
    royDen = Number(r.stack.readBigNumber());
    royDest = r.stack.readAddress();
    const pct = royDen ? (100 * royNum / royDen).toFixed(2) : '?';
    console.log(`  rate        ${royNum}/${royDen}   = ${pct}%`);
    console.log(`  destination ${eq(royDest)}`);
    const planned = D.config?.royalty;
    if (planned) {
        const same = Number(planned.numerator) === royNum && Number(planned.denominator) === royDen
                  && Address.parse(planned.destination).equals(royDest);
        console.log(`  vs plan     ${same ? 'matches' : 'DIFFERS — ' + JSON.stringify(planned)}`);
    }
} catch (e: any) { console.log(`  x royalty_params() failed — ${e.message}`); }
console.log(`\n  Note: publishing this does not collect anything. A marketplace reads it`);
console.log(`  when a listing is CREATED and its own sale contract does the paying.`);

// ================================================== 2. the registrar treasury
console.log(`\n  ── registrar treasury ──`);
const readNum = async (m: string) => {
    try { const r = await client.runMethod(registrar, m); return r.stack.readBigNumber(); }
    catch { return null; }
};
const st = await client.getContractState(registrar);
const free = await readNum('freeBalance');
const names = await readNum('totalNames');
const escrow = await readNum('totalEscrowedBids').catch(() => null);
console.log(`  balance       ${gram(st.balance)} GRAM`);
if (free !== null)   console.log(`  freeBalance   ${gram(free)} GRAM   <- the most WithdrawFees can move`);
if (names !== null)  console.log(`  totalNames    ${names}`);
if (escrow !== null) console.log(`  escrowed bids ${gram(escrow)} GRAM   (never withdrawable — bidders' money)`);
if (free !== null && st.balance) {
    const locked = BigInt(st.balance) - free;
    console.log(`  reserved      ${gram(locked)} GRAM   = 0.15 rent + 0.010/name + 0.5/live lot + sync`);
}
let feeDest: Address | null = null;
try {
    const r = await client.runMethod(registrar, 'feeDestination');
    feeDest = r.stack.readAddress();
    console.log(`  feeDestination ${eq(feeDest)}`);
    if (royDest && !royDest.equals(feeDest)) {
        console.log(`  note: royalty and fee destinations DIFFER — that is legitimate, just be`);
        console.log(`        aware they are two separate income streams landing in two places.`);
    }
} catch { /* non-fatal */ }

// ============================================ 3. the collection, a value sink
try {
    const cs = await client.getContractState(collection);
    console.log(`\n  ── collection ──`);
    console.log(`  balance       ${gram(cs.balance)} GRAM`);
    console.log(`  This contract has NO withdraw op, no RAWRESERVE and no setcode. Whatever`);
    console.log(`  accumulates here funds future item mints and can never be taken out.`);
} catch { /* non-fatal */ }

// ===================================================== 4. a name's sale history
const INPUT = process.argv[2];
if (!INPUT) {
    console.log(`\n  Pass a name to audit its sales, e.g.`);
    console.log(`    npx tsx scripts/revenue-check.ts 🎰🎰🎰🎰🎰🎰\n`);
    process.exit(0);
}
const n = normalizeEmojiName(INPUT);
if (!n.ok) { console.error(`\n  x "${INPUT}" is not a registrable name\n`); process.exit(1); }
const NAME = (n as any).canonical as string;
const itemCode = Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf8').trim());
const item = itemAddress(itemCode, regNameHash(NAME), collection);

console.log(`\n  ── sale history: ${NAME} ──`);
console.log(`  item ${eq(item)}`);

let events: any;
try { events = await api(`/v2/accounts/${eq(item)}/events?limit=50`); }
catch (e: any) { console.log(`\n  x could not read events — ${e.message}\n`); process.exit(1); }

const evs: any[] = events.events ?? [];
let sales = 0;
for (const ev of evs) {
    const purchase = (ev.actions ?? []).find((a: any) => a.type === 'NftPurchase');
    if (!purchase) continue;
    sales++;
    const p = purchase.NftPurchase ?? {};
    const amount = BigInt(p.amount?.value ?? p.amount ?? 0);
    const when = new Date((ev.timestamp ?? 0) * 1000).toISOString().replace('T', ' ').slice(0, 19);
    console.log(`\n  SALE  ${when}   market=${p.auction_type ?? '?'}`);
    console.log(`    price      ${gram(amount)} GRAM`);
    console.log(`    seller     ${p.seller?.address ?? '?'}`);
    console.log(`    buyer      ${p.buyer?.address ?? '?'}`);
    const expected = royDen ? (amount * BigInt(royNum)) / BigInt(royDen) : 0n;
    console.log(`    royalty due${gram(expected)} GRAM   at ${royNum}/${royDen}`);

    // Every value-moving action in the SAME event. The purchase summary does not
    // model the splits, so this is where the royalty either appears or does not.
    console.log(`    ── all value movements in this event ──`);
    let paidRoyalty = 0n;
    for (const a of ev.actions ?? []) {
        const t = a.TonTransfer ?? a.tonTransfer;
        if (!t) continue;
        const to = t.recipient?.address ?? '?';
        const v = BigInt(t.amount ?? 0);
        const isRoy = royDest && to === royDest.toRawString();
        console.log(`      ${gram(v)} GRAM -> ${to}${isRoy ? '   <-- ROYALTY DESTINATION' : ''}`);
        if (isRoy) paidRoyalty += v;
    }
    if (paidRoyalty === 0n) {
        console.log(`    ! no payment to the royalty destination in this event.`);
        console.log(`      Either the marketplace did not honour TEP-66, or the listing was`);
        console.log(`      created before royalty_params() was readable, or tonapi folded the`);
        console.log(`      transfer into the purchase summary — check the trace by hand:`);
        console.log(`      ${TONAPI}/v2/events/${ev.event_id}`);
    } else {
        const pctOf = amount > 0n ? Number(paidRoyalty * 10000n / amount) / 100 : 0;
        console.log(`    PAID       ${gram(paidRoyalty)} GRAM to the royalty destination (${pctOf}%)`);
    }
}
if (!sales) {
    console.log(`\n  No NftPurchase events in the last ${evs.length} events for this item.`);
    console.log(`  A transfer between wallets is not a sale and pays no royalty — only a`);
    console.log(`  marketplace sale contract does.\n`);
}
console.log('');
