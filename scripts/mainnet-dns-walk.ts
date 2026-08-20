/**
 * mainnet-dns-walk.ts — WALK THE REAL TON DNS CHAIN, OFFLINE.
 *
 *     npx tsx scripts/mainnet-dns-walk.ts
 *
 * WHAT THIS IS
 * ------------
 * Blockchain config parameter #4 names the TON DNS root. Its code and storage,
 * and the code and storage of every account it points at, are public. This script
 * loads them verbatim into @ton/sandbox and walks names through them with
 * `wrappers/tonDnsClient.ts` — the same generic TEP-81 client we intend to hand to
 * a wallet team.
 *
 * So every line of output below is production bytecode answering a production
 * query. No stand-ins, no node, no network. See tests/fixtures/mainnetDns.ts for
 * provenance and tests/MainnetDnsChain.spec.ts for the assertions.
 *
 * WHY IT MATTERS TO US
 * --------------------
 * Two questions decided the project's root strategy and had, until now, only
 * argued answers:
 *
 *   1. Does a parent leave the `\0` separator for the next hop, or eat it?
 *      `contracts/dns_parent.tolk` implements four possible behaviours because we
 *      could not tell from the spec. The real root settles it.
 *
 *   2. How does `.t.me` reach a resolver? If wallets hardcode Fragment's
 *      collection address, that is a second integration route for `.emoji` that
 *      needs nobody's permission. If `t.me` is a root entry, it is not.
 */
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, createShardAccount } from '@ton/sandbox';
import { resolve, toInternalName, CATEGORY_WALLET_HEX } from '../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_USERNAMES_COLLECTION, MAINNET_FOUNDATION_ITEM, cells,
} from '../tests/fixtures/mainnetDns';

const CAT = BigInt('0x' + CATEGORY_WALLET_HEX);
const line = (s = '') => console.log(s);

const KNOWN = new Map<string, string>(MAINNET_DNS_ACCOUNTS.map(a => [a.address.toRawString(), a.what]));
const name = (a: string) => {
    try { return KNOWN.get(Address.parse(a).toRawString()) ?? a; } catch { return a; }
};

const bc = await Blockchain.create();
for (const acct of MAINNET_DNS_ACCOUNTS) {
    const { code, data } = cells(acct);
    await bc.setShardAccount(acct.address, createShardAccount({
        address: acct.address, code, data,
        balance: acct.balance < toNano('1') ? toNano('1') : acct.balance,
        workchain: acct.address.workChain,
    }));
}

/** A GetMethod backed by the sandbox, for wrappers/tonDnsClient.ts. */
const call = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
    const sub = beginCell().storeBuffer(args.subdomain).endCell();
    const r = await bc.runGetMethod(Address.parse(address), 'dnsresolve',
        [{ type: 'slice', cell: sub }, { type: 'int', value: args.category }]);
    if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    return { bits, data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
};

async function ask(who: Address, bytes: Buffer) {
    try {
        const r = await call(who.toString(), 'dnsresolve', { subdomain: bytes, category: CAT });
        return r;
    } catch (e: any) { return { bits: -1, data: null, err: e.message }; }
}

const show = (b: Buffer) => JSON.stringify(b.toString('latin1')).replace(/\\u0000/g, '\\0');

line('='.repeat(78));
line(' THE REAL TON DNS CHAIN, RUN LOCALLY');
line('='.repeat(78));
line(` root (config #4) : ${MAINNET_ROOT.address.toString()}`);
line(` .ton zone        : ${MAINNET_TON_COLLECTION.address.toString()}`);
line(` t.me zone        : ${MAINNET_USERNAMES_COLLECTION.address.toString()}`);
line(` www.ton target   : ${MAINNET_FOUNDATION_ITEM.address.toString()}`);
line();

// ------------------------------------------------------------- 1. the zone list
line('-'.repeat(78));
line(' 1. WHAT ZONES DOES THE ROOT SERVE?');
line('-'.repeat(78));
line(' Probing the real root with one child label under each candidate zone.');
line();
for (const fqdn of ['x.ton', 'x.t.me', 'x.www.ton', 'x.emoji', 'x.me', 'x.tg', 'x.vcard', 'x.eth']) {
    const q = toInternalName(fqdn);
    const r = await ask(MAINNET_ROOT.address, q);
    const n = q.length * 8;
    let tail = 'null';
    if (r.data) {
        const s = r.data.beginParse();
        const tag = s.loadUint(16);
        tail = `0x${tag.toString(16)} -> ${name(s.loadAddress().toString())}`;
    }
    const verdict = r.bits === 0 ? 'NOT SERVED' : r.bits === n ? 'terminal' : `consumed ${r.bits / 8}/${q.length} bytes`;
    line(`  ${fqdn.padEnd(11)} ${verdict.padEnd(22)} ${tail}`);
}

// ------------------------------------------- 2. separator: eaten, or left behind?
line();
line('-'.repeat(78));
line(' 2. DOES THE ROOT LEAVE THE `\\0` SEPARATOR FOR THE NEXT HOP?');
line('-'.repeat(78));
line(' This is the question contracts/dns_parent.tolk has four modes for.');
line();
for (const fqdn of ['x.ton', 'x.t.me', 'x.www.ton']) {
    const q = toInternalName(fqdn);
    const r = await ask(MAINNET_ROOT.address, q);
    if (r.bits <= 0) continue;
    const consumed = q.subarray(0, r.bits / 8);
    const remainder = q.subarray(r.bits / 8);
    line(`  ${fqdn}`);
    line(`     asked the root : ${show(q)}`);
    line(`     it consumed    : ${show(consumed)}   (${r.bits} bits)`);
    line(`     remainder      : ${show(remainder)}  <-- what the next hop is asked`);
    line(`     leading \\0?    : ${remainder[0] === 0 ? 'YES — separator left behind' : 'NO — separator was eaten'}`);
    line();
}

// ------------------------------------------------- 3. full walks, production code
line('-'.repeat(78));
line(' 3. FULL WALKS THROUGH PRODUCTION BYTECODE');
line('-'.repeat(78));
for (const fqdn of ['foundation.ton', 'www.ton', 'durov.t.me', 'sub.foundation.ton', 'x.emoji']) {
    line();
    line(`  === ${fqdn} ===`);
    const res = await resolve(call, MAINNET_ROOT.address.toString(), fqdn, CAT);
    for (const [i, h] of res.hops.entries()) {
        const q = Buffer.from(h.query, 'hex');
        line(`   hop ${i}: ${name(h.resolver)}`);
        line(`          asked ${show(q)}`);
        line(`          -> resolved_bits=${h.resolvedBits} (${h.resolvedBits / 8} bytes), record=${h.record}`);
    }
    line(res.ok ? `   => RESOLVED to ${res.address!.toString()}` : `   => stopped: ${res.reason}`);
}

// -------------------------------------- 4. does the .ton collection agree with us?
line();
line('-'.repeat(78));
line(' 4. CROSS-CHECK: does the `.ton` collection derive the item address we hold?');
line('-'.repeat(78));
{
    const q = toInternalName('foundation.ton');
    const r0 = await ask(MAINNET_ROOT.address, q);
    const rest = q.subarray(r0.bits / 8);
    const r1 = await ask(MAINNET_TON_COLLECTION.address, rest);
    let got = 'nothing';
    if (r1.data) { const s = r1.data.beginParse(); s.loadUint(16); got = s.loadAddress().toString(); }
    const expect = MAINNET_FOUNDATION_ITEM.address.toString();
    line(`  collection says foundation.ton lives at : ${got}`);
    line(`  the account we fetched from mainnet is  : ${expect}`);
    line(`  ${got === expect ? 'MATCH — the fixture set is self-consistent.' : 'MISMATCH — investigate.'}`);
}
line();
