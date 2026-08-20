/**
 * pick-endpoint.ts — FIND AN RPC THAT WILL ACTUALLY BROADCAST A 20 KB EXTERNAL.
 *
 *   npx tsx scripts/pick-endpoint.ts
 *
 * WHY THIS EXISTS
 *
 * The registrar's deploy is a 20,090-byte external message (311 cells, depth 25).
 * Every one of those is far inside the network's own limits — this build's
 * ConfigParam 43 allows 65,535 bytes, 8,192 cells and depth 512 — and the message
 * serialises cleanly. It is the RPC layer in front of the network that has been
 * dropping it:
 *
 *   toncenter (with a key)  accepted the BOC, answered `ok: true`, and no
 *                           transaction was ever created. Nothing on chain, no
 *                           fee, seqno unmoved. A 0.01 TON transfer with NO state
 *                           init down the identical code path landed in 1.5s.
 *   mainnet.tonhubapi.com   404 — the v2 route is gone.
 *   ton.api.onfinality.io   429 on the first call — the public tier is throttled
 *                           below what a deploy needs.
 *
 * So the endpoint is a variable to be measured, not guessed. This ranks the
 * candidates on the three things that actually matter, cheapest check first, and
 * never sends anything.
 *
 *   1. Does it answer at all, and how fast?
 *   2. Does it agree with the others about the masterchain head? (a node many
 *      blocks behind will report a stale seqno and make a landed deploy look
 *      like a timeout)
 *   3. Does it accept a get-method call? That is the shape preflight makes 42 of.
 *
 * Orbs TON Access is tried first: it is free, needs no key, and routes to a pool
 * of real nodes rather than one provider's proxy — which is the specific failure
 * mode above.
 */
import { TonClient } from '@ton/ton';
import { Address } from '@ton/core';

const KEY = process.env.TON_API_KEY;

type Cand = { name: string; base: string; key?: string };
const candidates: Cand[] = [];

// Orbs first — no key, pooled real nodes.
try {
    const { getHttpEndpoints } = await import('@orbs-network/ton-access');
    const eps: string[] = await getHttpEndpoints();
    eps.slice(0, 3).forEach((e, i) =>
        // getHttpEndpoint returns the full .../jsonRPC URL; the deploy scripts
        // append /jsonRPC themselves, so record the BASE.
        candidates.push({ name: `orbs #${i + 1}`, base: e.replace(/\/jsonRPC\/?$/, '') }));
} catch (e: any) {
    console.log(`  (orbs unavailable: ${e.message} — run: npm i @orbs-network/ton-access)`);
}
candidates.push({ name: 'toncenter', base: 'https://toncenter.com/api/v2', key: KEY });
candidates.push({ name: 'tatum', base: 'https://ton-mainnet.gateway.tatum.io' });

// A well-known always-active mainnet account to run a get-method against: the
// .ton DNS collection. Chosen because it is not ours and cannot be mid-deploy.
const PROBE = Address.parse('EQC3dNlesgVD8YbAazcauIrXBPfiVhMMr5YYk2in0Mtsz0Bz');

console.log(`\n  Probing ${candidates.length} endpoints. Nothing is sent.\n`);
const rows: { name: string; base: string; ms: number; seqno: number; get: string }[] = [];

for (const c of candidates) {
    const client = new TonClient({ endpoint: `${c.base}/jsonRPC`, apiKey: c.key });
    const t0 = Date.now();
    let seqno = -1, get = '—', ms = -1;
    try {
        const mc = await Promise.race([
            client.getMasterchainInfo(),
            new Promise<never>((_, r) => setTimeout(() => r(new Error('timeout 10s')), 10_000)),
        ]);
        seqno = (mc as any).latestSeqno;
        ms = Date.now() - t0;
    } catch (e: any) {
        const s = e?.response?.status;
        console.log(`  ${c.name.padEnd(12)} ${s ? `HTTP ${s}` : e.message}`);
        continue;
    }
    try {
        await Promise.race([
            client.runMethod(PROBE, 'get_collection_data'),
            new Promise<never>((_, r) => setTimeout(() => r(new Error('timeout 10s')), 10_000)),
        ]);
        get = 'ok';
    } catch (e: any) { get = e?.response?.status ? `HTTP ${e.response.status}` : 'failed'; }
    rows.push({ name: c.name, base: c.base, ms, seqno, get });
    console.log(`  ${c.name.padEnd(12)} ${String(ms).padStart(5)}ms   head ${seqno}   get-method ${get}`);
}

if (!rows.length) {
    console.log('\n  x Nothing answered. Check your connection.\n');
    process.exit(1);
}

// A node lagging the others makes a landed deploy look like a timeout, because
// the send() loop polls getSeqno against whatever the endpoint's node knows.
const best = Math.max(...rows.map(r => r.seqno));
console.log('');
for (const r of rows) {
    const lag = best - r.seqno;
    if (lag > 3) console.log(`  ! ${r.name} is ${lag} blocks behind the freshest head — polling it for seqno will mislead you.`);
}

const usable = rows.filter(r => r.get === 'ok' && best - r.seqno <= 3).sort((a, b) => a.ms - b.ms);
if (!usable.length) {
    console.log('  x None are both current and able to run a get-method.\n');
    process.exit(1);
}

console.log(`\n  Use this one:\n\n      export TON_ENDPOINT=${usable[0].base}\n`);
if (usable[0].name.startsWith('orbs')) {
    console.log('  (Orbs needs no API key. TON_API_KEY being set is harmless — it is ignored.)\n');
}
console.log('  Runners-up, if it rate-limits during the 42-check preflight:');
for (const r of usable.slice(1)) console.log(`      export TON_ENDPOINT=${r.base}`);
console.log('');
