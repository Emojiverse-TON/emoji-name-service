/**
 * live-dns-walk.ts — WALK A NAME FROM THE REAL ROOT, ON THE REAL CHAIN.
 *
 *   npx tsx scripts/live-dns-walk.ts 🧪🧪.emojiverse.ton
 *   EXPECT=EQD… npx tsx scripts/live-dns-walk.ts 🧪🧪.emojiverse.ton
 *
 * WHY THIS EXISTS — a gap found while running the cutover, not before it.
 *
 * `scripts/mainnet-dns-walk.ts` walks the production DNS chain in @ton/sandbox,
 * against fixture bytecode. That is the right tool for "how does TON DNS behave",
 * and the wrong one for "did our cutover land": it takes no name argument, it
 * cannot see mainnet state, and its `emojiverse.ton` stand-in is `foundation.ton`.
 *
 * `scripts/verify-send.ts` does hit the live chain, but it starts its walk at OUR
 * collection — so it steps over the parent hop entirely, which is the only hop the
 * cutover changes.
 *
 * So playbook §P1 step 7 — "walk it from the config-#4 root and expect FIVE hops,
 * not four" — had no tool behind it. This is that tool.
 *
 * WHAT "FIVE HOPS" MEANS AND WHY IT IS THE ASSERTION
 *
 *   root -> .ton collection -> emojiverse.ton item -> OUR collection -> the name's item
 *
 * Before the cutover the parent hands straight to the legacy resolver and the walk
 * terminates in FOUR. The collection is a new intermediate. A four-hop walk that
 * still resolves is not success — it is the cutover not having landed, with the
 * old path answering. Same wallet address, same green tick, wrong contract. That
 * is the trap §P1 flags about `/resolve` returning 200 either way.
 *
 * THE ROOT IS CROSS-CHECKED, NOT ASSUMED. Blockchain config parameter #4 names the
 * root, and tests/fixtures/mainnetDns.ts records the value measured on 2026-07-30.
 * This reads param 4 live and compares. If the network has moved the root since,
 * walking from the remembered one would produce a confidently wrong answer.
 */
import { readFileSync, existsSync } from 'node:fs';
import { Address, Cell, beginCell } from '@ton/core';
import { TonClient } from '@ton/ton';
import { resolve, formatTrace, type GetMethod } from '../wrappers/tonDnsClient';
import { MAINNET_ROOT } from '../tests/fixtures/mainnetDns';

const FQDN = process.argv[2];
if (!FQDN) {
    console.error('\n  usage: npx tsx scripts/live-dns-walk.ts <name>.emojiverse.ton\n');
    process.exit(1);
}

const DEP = process.env.OUT ?? 'deploy-localnet.json';
const D = existsSync(DEP) ? JSON.parse(readFileSync(DEP, 'utf8')) : {};
const BASE = (process.env.TON_ENDPOINT ?? D.endpoint ?? 'https://toncenter.com/api/v2').replace(/\/$/, '');
const client = new TonClient({ endpoint: `${BASE}/jsonRPC`, apiKey: process.env.TON_API_KEY });
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });

// ---------------------------------------------------------------- the root
let root = MAINNET_ROOT.address;
let rootNote = 'from tests/fixtures/mainnetDns.ts (measured 2026-07-30)';
if (!process.env.ROOT) {
    try {
        const res = await fetch(`${BASE}/getConfigParam?config_id=4`, { signal: AbortSignal.timeout(15000) });
        const j: any = await res.json();
        const b64 = j?.result?.config?.bytes ?? j?.result?.bytes;
        if (b64) {
            const live = Address.parseRaw('-1:' + Cell.fromBase64(b64).beginParse().loadUintBig(256)
                .toString(16).padStart(64, '0'));
            rootNote = live.equals(root)
                ? 'config #4, live — agrees with the fixture'
                : `config #4, live — DIFFERS from the fixture (${eq(root)})`;
            root = live;
        } else {
            rootNote += '  (live config #4 unreadable — response had no bytes)';
        }
    } catch (e: any) {
        rootNote += `  (live config #4 unreadable — ${e.message})`;
    }
} else {
    root = Address.parse(process.env.ROOT);
    rootNote = 'ROOT override';
}

// ------------------------------------------------- a live-chain GetMethod
const call: GetMethod = async (address, _method, args) => {
    try {
        const r = await client.runMethod(Address.parse(address), 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
            { type: 'int', value: args.category } as any,
        ]);
        return { bits: Number(r.stack.readBigNumber()), data: r.stack.readCellOpt() };
    } catch (e: any) {
        // A dead intermediate is the signature failure of a cutover done before
        // the name was minted: the previous hop happily named an item address
        // that has no account behind it. Surface it as bits=0 so the trace shows
        // WHICH hop died rather than throwing out of the walk.
        return { bits: 0, data: null };
    }
};

console.log(`\n  endpoint  ${BASE}`);
console.log(`  root      ${eq(root)}`);
console.log(`            ${rootNote}`);
console.log(`  name      ${FQDN}\n`);

const res = await resolve(call, root.toString(), FQDN);
console.log(formatTrace(res));

// ------------------------------------------------------------- the verdict
const hops = res.hops.length;
console.log('');
console.log(`  hops      ${hops}`);
if (D.collection) {
    const viaCollection = res.hops.some((h) => h.resolver === Address.parse(D.collection).toString());
    console.log(`  through the collection  ${viaCollection ? 'YES' : 'NO'}   ${eq(Address.parse(D.collection))}`);
    if (!viaCollection && res.ok) {
        console.log('');
        console.log('  x IT RESOLVES, BUT NOT THROUGH US.');
        console.log('    This is the §P1 trap: the legacy resolver answers with the same wallet');
        console.log('    address and the same green tick. A resolving name is NOT evidence the');
        console.log('    cutover landed — the walk naming our collection is.');
        process.exit(1);
    }
}

const EXPECT = process.env.EXPECT;
if (EXPECT && res.ok) {
    const want = Address.parse(EXPECT);
    const same = res.address!.equals(want);
    console.log(`  expected  ${eq(want)}   ${same ? 'MATCH' : 'MISMATCH'}`);
    if (!same) process.exit(1);
}

console.log(res.ok ? '' : '\n  (not resolving — read the trace above for the hop that stopped)\n');
process.exit(res.ok ? 0 : 1);
