/**
 * R27/NFT-15 — WHERE EXACTLY DOES A TRANSFER START LYING?
 *
 * NFT-13 found compute exit 0 / action 37 / aborted / ownership unchanged once
 * the item's own balance falls far enough. This bisects the boundary at each
 * real client value and converts it into YEARS at the two published param-18
 * storage rows, because the only thing that moves an item's balance downward on
 * its own is rent.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { build19, C19 } from '../../round19/conformance/_c19';
import { TONKEEPER, MYTONWALLET, GETGEMS, tkTransfer } from '../../round20/wallets/_w20';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);
const gm = (n: bigint) => (Number(n) / 1e9).toFixed(9);
const txTo = (r: any, to: Address) => r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(to));

/** true when the transfer really moved ownership. */
async function tryTransfer(bal: bigint, value: bigint, fwd: bigint) {
    const k = await build19();
    applyFeeSchedule(k.bc, MAINNET_LIVE);
    const st = k.states.minted;
    (await k.bc.getContract(st.addr)).balance = bal;
    const r = await k.alice.send({ to: st.addr, value,
        body: tkTransfer(k.bob.address, k.alice.address, fwd, null) });
    const tx = txTo(r, st.addr);
    const nd = await k.bc.runGetMethod(st.addr, 'get_nft_data');
    const s = ((nd.stack[3] as any).cell as Cell).beginParse();
    const owner = s.remainingBits === 2 ? 'none' : s.loadAddress().toString();
    return {
        exit: tx?.description?.computePhase?.exitCode,
        action: tx?.description?.actionPhase?.resultCode,
        aborted: !!tx?.description?.aborted,
        moved: owner === k.bob.address.toString(),
    };
}

describe('R27/NFT-15 · the silent-abort boundary', () => {
    it('bisect, per client value', async () => {
        log();
        log('client                value      | highest balance that ABORTS | lowest that WORKS');
        log('----------------------|-----------|-----------------------------|------------------');
        const out: Record<string, bigint> = {};
        for (const [label, v, fwd] of [
            ['Tonkeeper', TONKEEPER.transfer, TONKEEPER.fwd],
            ['MyTonWallet', MYTONWALLET.transfer, MYTONWALLET.fwd],
            ['GetGems v3r3 buy', GETGEMS.saleLeg, 0n],          // R29: 0.098933, was 1.0
            ['GetGems v3 deprecated', GETGEMS.legacyV3SaleLeg, 0n],
            ['bare item floor', toNano('0.04'), 0n],
        ] as [string, bigint, bigint][]) {
            let lo = 0n, hi = toNano('0.06');          // lo aborts, hi works (asserted below)
            const okHi = await tryTransfer(hi, v, fwd);
            const okLo = await tryTransfer(lo, v, fwd);
            if (okLo.moved) { out[label] = 0n; log(`${label.padEnd(21)} ${gm(v)} | works even at 0 balance`); continue; }
            if (!okHi.moved) { log(`${label.padEnd(21)} ${gm(v)} | STILL ABORTS at 0.06 — widen the search`); continue; }
            while (hi - lo > 100_000n) {                // 0.0001 GRAM precision
                const mid = (lo + hi) / 2n;
                const r = await tryTransfer(mid, v, fwd);
                if (r.moved) hi = mid; else lo = mid;
            }
            out[label] = hi;
            log(`${label.padEnd(21)} ${gm(v)} | ${gm(lo).padEnd(27)} | ${gm(hi)}`);
        }
        log();
        log('Rent rates from the contract\'s own R22-1/R25 derivation (pessimistic param-18 row,');
        log('bit_price_ps 1 / cell_price_ps 500), item funded at ITEM_FULL_RENT = 0.48:');
        const rates: [string, number][] = [
            ['worst-case item, 8 maximal records', 0.049625795],
            ['bare issued item, 0 records', 0.020002],
        ];
        for (const [what, rate] of rates) {
            for (const [label, b] of Object.entries(out)) {
                const years = (0.48 - Number(b) / 1e9) / rate;
                log(`  ${what.padEnd(36)} ${label.padEnd(18)} crosses ${gm(b)} after ${years.toFixed(2)} y`);
            }
        }
        log('  (MAX_TOTAL_TERM is 10 y. The LIVE param-18 row is ~5.85x cheaper, so multiply by ~5.85.)');
    }, 1_800_000);

    it('an unrelated stranger can cure it with a plain-GRAM top-up (no op, no owner)', async () => {
        log();
        const k = await build19();
        applyFeeSchedule(k.bc, MAINNET_LIVE);
        const st = k.states.minted;
        (await k.bc.getContract(st.addr)).balance = toNano('0.01');
        const bad = await k.alice.send({ to: st.addr, value: TONKEEPER.transfer,
            body: tkTransfer(k.bob.address, k.alice.address, TONKEEPER.fwd, null) });
        const t1 = txTo(bad, st.addr);
        log(`before top-up: exit ${t1?.description?.computePhase?.exitCode}, `
          + `action ${t1?.description?.actionPhase?.resultCode}, aborted ${!!t1?.description?.aborted}`);
        await k.stranger.send({ to: st.addr, value: toNano('0.1'), body: beginCell().endCell() });
        log(`stranger top-up 0.1 -> item balance ${gm((await k.bc.getContract(st.addr)).balance)}`);
        const good = await k.alice.send({ to: st.addr, value: TONKEEPER.transfer,
            body: tkTransfer(k.bob.address, k.alice.address, TONKEEPER.fwd, null) });
        const t2 = txTo(good, st.addr);
        const nd = await k.bc.runGetMethod(st.addr, 'get_nft_data');
        const moved = ((nd.stack[3] as any).cell as Cell).beginParse().loadAddress().equals(k.bob.address);
        log(`after top-up:  exit ${t2?.description?.computePhase?.exitCode}, moved ${moved}`);
        expect(moved).toBe(true);
    }, 900_000);
});

describe('R27/NFT-16 · transfer body variants a real client emits', () => {
    let k: C19;
    beforeAll(async () => { k = await build19(); applyFeeSchedule(k.bc, MAINNET_LIVE); }, 600_000);

    it('forward payload inline-empty / as a ref / with a comment; custom payload present', async () => {
        log();
        const variants: [string, (to: Address, from: Address) => Cell][] = [
            ['Tonkeeper: bit 0 (inline empty)', (to, from) => tkTransfer(to, from, 1n, null)],
            ['forward payload as a REF', (to, from) => tkTransfer(to, from, 1n,
                beginCell().storeUint(0, 32).storeStringTail('gm').endCell())],
            ['custom_payload present too', (to, from) => beginCell()
                .storeUint(0x5fcc3d14, 32).storeUint(0n, 64).storeAddress(to).storeAddress(from)
                .storeBit(true).storeRef(beginCell().storeUint(1, 8).endCell())
                .storeCoins(1n).storeBit(false).endCell()],
            ['response_destination = addr_none', (to, _f) => beginCell()
                .storeUint(0x5fcc3d14, 32).storeUint(0n, 64).storeAddress(to).storeAddress(null)
                .storeBit(false).storeCoins(1n).storeBit(false).endCell()],
            ['NO forward-payload bit at all (708)', (to, from) => beginCell()
                .storeUint(0x5fcc3d14, 32).storeUint(0n, 64).storeAddress(to).storeAddress(from)
                .storeBit(false).storeCoins(1n).endCell()],
        ];
        for (const [label, mk] of variants) {
            const kk = await build19();
            applyFeeSchedule(kk.bc, MAINNET_LIVE);
            const st = kk.states.minted;
            const r = await kk.alice.send({ to: st.addr, value: TONKEEPER.transfer,
                body: mk(kk.bob.address, kk.alice.address) });
            const tx = txTo(r, st.addr);
            const nd = await kk.bc.runGetMethod(st.addr, 'get_nft_data');
            const sl = ((nd.stack[3] as any).cell as Cell).beginParse();
            const moved = sl.remainingBits !== 2 && sl.loadAddress().equals(kk.bob.address);
            log(`${label.padEnd(36)} exit ${String(tx?.description?.computePhase?.exitCode).padEnd(4)} moved ${moved}`);
        }
    }, 1_200_000);
});
