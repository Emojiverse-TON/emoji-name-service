/**
 * R27/NFT-12 — THE VALUE EDGES AN ORDINARY USER CAN LAND ON.
 *
 * Not adversarial shapes: the ones a marketplace, a wallet or plain time
 * produces. The failure this file is hunting for is the one a marketplace
 * cannot see — compute exit 0 with the ownership unchanged.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { build19, C19, CAT_WALLET } from '../../round19/conformance/_c19';
import { TONKEEPER, MYTONWALLET, GETGEMS, tkTransfer, changeDnsRecord, walletRecord } from '../../round20/wallets/_w20';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);
const gm = (n: bigint) => (Number(n) / 1e9).toFixed(9);
let c: C19;

const txTo = (r: any, to: Address) => r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(to));
async function ownerOf(bc: any, item: Address): Promise<string> {
    const r = await bc.runGetMethod(item, 'get_nft_data');
    const s = ((r.stack[3] as any).cell as Cell).beginParse();
    return s.remainingBits === 2 ? 'addr_none' : s.loadAddress().toString().slice(0, 8);
}

beforeAll(async () => { c = await build19(); applyFeeSchedule(c.bc, MAINNET_LIVE); }, 600_000);

describe('R27/NFT-12 · responseDestination = addr_none (TEP-62 allows it)', () => {
    // R29: this row deliberately keeps 1 GRAM. It is about a leg far LARGER than
    // ITEM_FULL_RENT arriving with no response destination, and the real GetGems
    // legs (v3r3 buy 0.098933) are far too small to exhibit that. It is named
    // `legacyV3SaleLeg` rather than `saleLeg` so it no longer claims to be what a
    // marketplace sends — the 1.0 came from GetGems' deprecated v3.
    it('where does a 1 GRAM over-funded leg go when nobody receives the change?', async () => {
        log();
        const st = c.states.minted;
        const before = (await c.bc.getContract(st.addr)).balance;
        const body = beginCell().storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
            .storeAddress(c.bob.address).storeAddress(null)   // response_destination = addr_none
            .storeBit(false).storeCoins(0n).storeBit(false).endCell();
        const r = await c.alice.send({ to: st.addr, value: GETGEMS.legacyV3SaleLeg, body });
        const tx = txTo(r, st.addr);
        const outs = [...(tx?.outMessages.values() ?? [])] as any[];
        const after = (await c.bc.getContract(st.addr)).balance;
        log(`exit ${tx?.description?.computePhase?.exitCode}, owner now ${await ownerOf(c.bc, st.addr)}`);
        log(`out messages: ${outs.map(m => `0x${m.body.beginParse().preloadUint(32).toString(16)}@${gm(m.info.value.coins)}`).join(', ')}`);
        log(`item balance ${gm(before)} -> ${gm(after)}  (+${gm(after - before)} of the sender's 1.0 STAYS in the item)`);
        log(`ITEM_FULL_RENT is 0.480000000 — anything above it is recoverable only by the NEXT transfer's excesses`);
        // and the next transfer does return it
        const r2 = await c.bob.send({ to: st.addr, value: TONKEEPER.transfer,
            body: tkTransfer(c.alice.address, c.bob.address, 1n, null) });
        const back = [...(txTo(r2, st.addr)?.outMessages.values() ?? [])]
            .filter((m: any) => m.body.beginParse().remainingBits >= 32
                             && m.body.beginParse().preloadUint(32) === 0xd53276db)
            .map((m: any) => m.info.value.coins)[0] ?? 0n;
        log(`next transfer returns ${gm(back)} to ITS responseDestination (the second seller, not the first)`);
        log(`item balance now ${gm((await c.bc.getContract(st.addr)).balance)}`);
    }, 600_000);
});

describe('R27/NFT-13 · an item whose balance has decayed (the >10-year state, forced)', () => {
    it('transfer at Tonkeeper 0.05 with the item below its own reserve floor', async () => {
        log();
        log('balance   | exit | action | aborted | owner moved? | what a marketplace sees');
        log('----------|------|--------|---------|--------------|------------------------');
        for (const b of ['0.48', '0.10', '0.05', '0.049', '0.02', '0.001']) {
            const k = await build19();
            applyFeeSchedule(k.bc, MAINNET_LIVE);
            const st = k.states.minted;
            const sc = await k.bc.getContract(st.addr);
            sc.balance = toNano(b);
            const r = await k.alice.send({ to: st.addr, value: TONKEEPER.transfer,
                body: tkTransfer(k.bob.address, k.alice.address, TONKEEPER.fwd, null) });
            const tx = txTo(r, st.addr);
            const exit = tx?.description?.computePhase?.exitCode;
            const act = tx?.description?.actionPhase?.resultCode;
            const abr = !!tx?.description?.aborted;
            const moved = (await ownerOf(k.bc, st.addr)) === k.bob.address.toString().slice(0, 8);
            const verdict = exit === 0 && !moved ? 'SUCCESS (but nothing happened)'
                          : exit === 0 && moved ? 'success, and it did'
                          : `failure, exit ${exit}`;
            log(`${b.padEnd(9)} | ${String(exit).padEnd(4)} | ${String(act ?? '-').padEnd(6)} | ${String(abr).padEnd(7)} `
              + `| ${String(moved).padEnd(12)} | ${verdict}`);
        }
    }, 900_000);

    it('record write at the wallet values with the item below floor + reserve', async () => {
        log();
        log('balance   | client                  | exit | records after');
        for (const [b, label, v] of [
            ['0.48', 'Tonkeeper 0.02', TONKEEPER.link],
            ['0.085', 'Tonkeeper 0.02 (floor+1)', TONKEEPER.link],
            ['0.06', 'Tonkeeper 0.02', TONKEEPER.link],
            ['0.06', 'MyTonWallet 0.015', MYTONWALLET.changeDns],
            ['0.03', 'MyTonWallet 0.015', MYTONWALLET.changeDns],
        ] as [string, string, bigint][]) {
            const k = await build19();
            applyFeeSchedule(k.bc, MAINNET_LIVE);
            const st = k.states.minted;
            (await k.bc.getContract(st.addr)).balance = toNano(b);
            const r = await k.alice.send({ to: st.addr, value: v,
                body: changeDnsRecord(CAT_WALLET, walletRecord(k.alice.address)) });
            const exit = txTo(r, st.addr)?.description?.computePhase?.exitCode;
            const rc = Number(((await k.bc.runGetMethod(st.addr, 'get_records')).stack[0] as any).value);
            log(`${b.padEnd(9)} | ${label.padEnd(23)} | ${String(exit).padEnd(4)} | ${rc}`);
        }
    }, 900_000);
});

describe('R27/NFT-14 · what a marketplace sees when the transfer is legitimately refused', () => {
    it('lapsed / reserved / not-in-sync: exit code, and whether the money comes back', async () => {
        log();
        log('state        | exit | refund? | value returned of 0.05 | owner moved');
        log('-------------|------|---------|------------------------|------------');
        for (const [id, who] of [['lapsed', 'alice'], ['reserved', 'admin'], ['shell', 'alice']] as [string, string][]) {
            const st = c.states[id];
            const sender = who === 'admin' ? c.admin : c.alice;
            const ownerBefore = await ownerOf(c.bc, st.addr);
            const r = await sender.send({ to: st.addr, value: TONKEEPER.transfer,
                body: tkTransfer(c.bob.address, sender.address, TONKEEPER.fwd, null) });
            const tx = txTo(r, st.addr);
            const outs = [...(tx?.outMessages.values() ?? [])] as any[];
            const returned = outs.reduce((a: bigint, m: any) => a + m.info.value.coins, 0n);
            const after = await ownerOf(c.bc, st.addr);
            log(`${id.padEnd(12)} | ${String(tx?.description?.computePhase?.exitCode).padEnd(4)} `
              + `| ${(outs.length ? 'yes' : 'no ').padEnd(7)} | ${gm(returned).padEnd(22)} | ${ownerBefore !== after}`);
        }
        log();
        log('(a THROW returns the value only when the sender set the bounce flag; the same three');
        log(' sends with bounce stripped:)');
        for (const [id, who] of [['lapsed', 'alice'], ['reserved', 'admin']] as [string, string][]) {
            const st = c.states[id];
            const sender = who === 'admin' ? c.admin : c.alice;
            const balBefore = (await c.bc.getContract(st.addr)).balance;
            const r = await sender.send({ to: st.addr, value: TONKEEPER.transfer, bounce: false,
                body: tkTransfer(c.bob.address, sender.address, TONKEEPER.fwd, null) });
            const tx = txTo(r, st.addr);
            const kept = (await c.bc.getContract(st.addr)).balance - balBefore;
            log(`${id.padEnd(12)} | exit ${tx?.description?.computePhase?.exitCode} | `
              + `item KEPT ${gm(kept)} of the sender's ${gm(TONKEEPER.transfer)}`);
        }
    }, 600_000);
});
