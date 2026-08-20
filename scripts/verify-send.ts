/** Did the wallet's send actually go to the address the NAME resolves to? */
import { readFileSync } from 'node:fs';
import { Address, beginCell } from '@ton/core';
import { TonClient } from '@ton/ton';
import { CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';

const D = JSON.parse(readFileSync('deploy-localnet.json', 'utf8'));
const client = new TonClient({ endpoint: D.endpoint.replace(/\/$/, '') + '/jsonRPC' });
const CAT = CATEGORY_WALLET;
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const NAME = process.argv[2] ?? '🚀🌙';
const WALLET = Address.parse(process.argv[3] ?? D.deployer);

async function ask(at: Address, bytes: Buffer) {
    const r = await client.runMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: CAT } as any]);
    const bits = r.stack.readNumber();
    const c = r.stack.readCellOpt();
    let tag = 0, addr: Address | null = null;
    if (c) { const p = c.beginParse(); tag = p.loadUint(16); if (p.remainingBits >= 267) addr = p.loadAddress(); }
    return { bits, tag, addr };
}

const Z = Buffer.from([0]);
let rest = Buffer.concat([Z, Buffer.from('emoji'), Z, Buffer.from(NAME, 'utf8'), Z]);
let at = Address.parse(D.collection), target: Address | null = null;
for (let i = 0; i < 5; i++) {
    const r = await ask(at, rest);
    if (r.bits <= 0) break;
    if (r.bits === rest.length * 8) { target = r.addr; break; }
    if (r.tag !== 0xba93 || !r.addr) break;
    rest = rest.subarray(r.bits / 8); at = r.addr;
}
if (!target) { console.log('\n  ✗ the name does not resolve — nothing to verify\n'); process.exit(1); }
console.log(`\n  ${NAME}.emoji resolves to   ${eq(target)}`);

const txs = await client.getTransactions(WALLET, { limit: 8 });
console.log(`  last ${txs.length} transactions of ${eq(WALLET)}:\n`);
let hit = false;
for (const t of txs) {
    for (const m of t.outMessages.values()) {
        if (m.info.type !== 'internal') continue;
        const dest = m.info.dest as Address;
        const val = (Number(m.info.value.coins) / 1e9).toFixed(4);
        const match = dest.equals(target);
        if (match) hit = true;
        console.log(`   ${match ? '>>' : '  '} ${new Date(t.now * 1000).toISOString().slice(11, 19)}  ${val.padStart(10)} TON  -> ${eq(dest)}${match ? '   <-- THE RESOLVED ADDRESS' : ''}`);
    }
}
console.log(hit
    ? `\n  ✓ CONFIRMED — a send from this wallet landed on the address ${NAME}.emoji points at.\n`
    : `\n  ✗ no outgoing message to ${eq(target)} in the last ${txs.length} transactions.\n`);
