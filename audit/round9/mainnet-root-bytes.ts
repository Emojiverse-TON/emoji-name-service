/** GROUND TRUTH: how many bits does the real mainnet root consume for its own
 *  zone label? Everything about the collection fix depends on this number, so
 *  it is measured against production bytecode rather than argued from TEP-81.  */
import { Address, Cell, beginCell } from '@ton/core';
import { Blockchain, createShardAccount } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION, cells } from '../../tests/fixtures/mainnetDns';

const sha256 = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));
const CAT_WALLET = sha256('wallet');
const bc = await Blockchain.create();
bc.now = 1800000000;
for (const a of MAINNET_DNS_ACCOUNTS) {
    const c = cells(a);
    bc.setShardAccount(a.address, createShardAccount({
        address: a.address, code: c.code, data: c.data, balance: 1000000000n, workchain: 0 }));
}

const show = (b: Buffer) => JSON.stringify(b.toString('latin1')).replace(/\\u0000/g, '\\0');
async function ask(at: Address, bytes: Buffer, cat = CAT_WALLET) {
    try {
        const r = await bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
            { type: 'int', value: cat } as any]);
        if (r.exitCode !== 0) return { bits: -1, tag: 'exit ' + r.exitCode, addr: '' };
        const bits = Number((r.stack[0] as any).value);
        const e: any = r.stack[1];
        const c: Cell | null = e?.type === 'cell' ? e.cell : null;
        let tag = '(none)', addr = '';
        if (c) { const p = c.beginParse(); const t = p.loadUint(16);
                 tag = t === 0xba93 ? 'next_resolver' : t === 0x9fd3 ? 'smc_address' : '0x' + t.toString(16);
                 if (p.remainingBits >= 267) addr = p.loadAddress().toString(); }
        return { bits, tag, addr };
    } catch (e: any) { return { bits: -1, tag: 'THREW ' + (e.exitCode ?? e.message), addr: '' }; }
}

const Z = Buffer.from([0]);
const cases: [string, Address, Buffer][] = [
    ['ROOT', MAINNET_ROOT.address, Buffer.concat([Z, Buffer.from('ton'), Z, Buffer.from('foo'), Z])],
    ['ROOT', MAINNET_ROOT.address, Buffer.concat([Z, Buffer.from('ton'), Z])],
    ['ROOT', MAINNET_ROOT.address, Buffer.concat([Z, Buffer.from('t'), Z, Buffer.from('me'), Z, Buffer.from('durov'), Z])],
    ['ROOT', MAINNET_ROOT.address, Buffer.concat([Z, Buffer.from('emoji'), Z, Buffer.from('foo'), Z])],
    ['ROOT', MAINNET_ROOT.address, Buffer.concat([Buffer.from('ton'), Z, Buffer.from('foo'), Z])],  // no leading \0
    ['.ton COLL', MAINNET_TON_COLLECTION.address, Buffer.concat([Z, Buffer.from('foundation'), Z])],
    ['.ton COLL', MAINNET_TON_COLLECTION.address, Buffer.concat([Buffer.from('foundation'), Z])],
    ['.ton COLL', MAINNET_TON_COLLECTION.address, Buffer.concat([Z, Buffer.from('foundation'), Z, Buffer.from('sub'), Z])],
];

for (const [who, at, q] of cases) {
    const r = await ask(at, q);
    const eaten = r.bits > 0 ? show(q.subarray(0, r.bits / 8)) : '-';
    const left = r.bits > 0 ? show(q.subarray(r.bits / 8)) : '-';
    console.log(`${who.padEnd(10)} ${show(q).padEnd(30)} bits=${String(r.bits).padStart(4)}  ate=${eaten.padEnd(12)} left=${left.padEnd(14)} ${r.tag} ${r.addr.slice(0, 10)}`);
}
