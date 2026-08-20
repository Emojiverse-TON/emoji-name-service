// R30-C. MIN_TRANSFER_GAS AND NOTIFY_MAX — the two item constants that are pure
// chain-fee assumptions, bisected to the config vote that breaks each.
//
// AskTransfer asserts
//     value >= forwardTonAmount + NOTIFY_VALUE + MIN_TRANSFER_GAS
// and then promises
//     relayValue = clamp(value - forwardTonAmount - MIN_TRANSFER_GAS,
//                        NOTIFY_VALUE, NOTIFY_MAX)
// down the sync chain with PAY_FEES_SEPARATELY, while the RESERVE at the top of
// the handler has already fenced off the item's pre-existing balance with
// RESERVE_MODE_EXACT_AMOUNT. So MIN_TRANSFER_GAS (0.02 GRAM) is the ENTIRE budget
// for {this item's compute gas} + {the SyncOwner forward fee} + {the
// ownership_assigned forward fee}, and it is a nanoton literal in an immutable
// contract.
//
// NOTIFY_MAX (0.05) is the other side: it is what the item DIVERTS away from
// response_destination, and TEP-62 §1.3 obliges the item to send at least
//     in_msg_value - forward_amount - max_tx_gas_price
// there. max_tx_gas_price SHRINKS when gas gets cheaper, so this floor RISES.
// Two constants, two opposite directions of drift.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import {
    rig, register, log, GRAM, gm, gasAt, verdict, ledger, flows, stateOf, balOf,
    itemAddress, ITEM_CODE, scale, MAINNET_LIVE, MAINNET_LEGACY_6X, maxTxGasPrice,
    gasCost, applyFeeSchedule,
} from './_e30';
import { transferBody, readNftData } from '../../../wrappers/EmojiNft';

const NAME = '\u{1F680}\u{1F319}';
const MIN_TRANSFER_GAS = 20_000_000n;
const NOTIFY_VALUE = 20_000_000n;
const NOTIFY_MAX = 50_000_000n;

/** one transfer at `value`, on a fresh stack at `sched`. Returns what happened. */
async function tryTransfer(mul: number, den: number, value: bigint, fwd = 0n) {
    const sched = scale(MAINNET_LIVE, BigInt(mul), BigInt(den), `${mul}/${den}x live`);
    const r = await rig({ sched, fund: '200' });
    const reg = await register(r, { name: NAME, units: 2 });
    if (reg.exit !== 0) return { ok: false, why: `reveal exit ${reg.exit}`, sched };
    const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
    const balBefore = await balOf(r.bc, item);
    const aliceBefore = await r.alice.getBalance();
    const res = await r.alice.send({ to: item, value,
        body: transferBody({ newOwner: r.bob.address, responseDestination: r.alice.address,
                             forwardAmount: fwd }) });
    const v = verdict(res, item);
    const owner = readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
        .then(x => x.stackReader)).owner;
    const moved = owner?.toString() === r.bob.address.toString();
    const aliceAfter = await r.alice.getBalance();
    // what came BACK to response_destination across the whole tree
    let backToAlice = 0n, bounced = false;
    for (const f of flows(res)) {
        if (f.dest === r.alice.address.toString()) { backToAlice += f.value; if (f.bounced) bounced = true; }
    }
    return {
        ok: moved, sched, exit: v.exit, action: v.action, aborted: v.aborted, moved, bounced,
        backToAlice, spent: aliceBefore - aliceAfter, itemGas: gasAt(res, item),
        itemBalAfter: await balOf(r.bc, item), balBefore,
        why: moved ? 'moved' : `exit ${v.exit} action ${v.action} aborted ${v.aborted}`,
    };
}

describe('R30-C · MIN_TRANSFER_GAS drift', () => {
    it('C1 the item ASSERTS a floor it cannot execute above ~20x live gas', async () => {
        // the contract's own asserted minimum, forward_amount = 0
        const floor = NOTIFY_VALUE + MIN_TRANSFER_GAS;    // 0.04
        log(`asserted minimum transfer value (fwd=0): ${gm(floor)}`);
        const rows: string[] = [];
        for (const [mul, den] of [[1, 10], [1, 1], [2, 1], [6, 1], [12, 1], [16, 1],
                                  [20, 1], [21, 1], [22, 1], [23, 1], [24, 1],
                                  [30, 1]] as const) {
            const t = await tryTransfer(mul, den, floor);
            const label = den === 1 ? `${mul}x` : `${mul}/${den}x`;
            rows.push(`  ${label.padStart(6)}  moved=${String(t.moved).padEnd(5)} `
                + `exit=${String(t.exit).padStart(3)} action=${String(t.action).padStart(3)} `
                + `aborted=${String(t.aborted).padEnd(5)} itemGas=${String(t.itemGas).padStart(6)} `
                + `gasCost=${gm(gasCost(t.sched, t.itemGas ?? 0n))}`);
        }
        for (const s of rows) log(s);
        // the two rows the repo ships must both work — this is the regression pin
        const live = await tryTransfer(1, 1, floor);
        const legacy = await tryTransfer(6, 1, floor);
        expect(live.moved).toBe(true);
        expect(legacy.moved).toBe(true);
    }, 900_000);

    it('C2 at the break, is the sender refunded or confiscated?', async () => {
        // Tonkeeper hardcodes 0.05 for an NFT transfer; MyTonWallet 0.1.
        // R29: the getgems row used to read 1.0, from the DEPRECATED
        // nft-fixprice-sale-v3.fc. v3r3/v4r1 use min_gas_amount 0.1 and the buy
        // leg delivers 0.098933 (R29/GG-1), so 1.0 was never a leg this contract
        // would see. Both are run — the real one is the one that matters.
        for (const [label, value] of [['tonkeeper 0.05', GRAM('0.05')],
                                      ['mytonwallet 0.1', GRAM('0.1')],
                                      ['getgems v3r3 buy 0.0989', 98933n * 1000n],
                                      ['getgems v3 deprecated 1.0', GRAM('1')]] as const) {
            const t = await tryTransfer(30, 1, value);
            log(`30x live, ${label}: moved=${t.moved} exit=${t.exit} action=${t.action} `
              + `aborted=${t.aborted} bounced=${t.bounced} `
              + `sender net spend ${gm(t.spent ?? 0n)} of ${gm(value)}; `
              + `item balance ${gm(t.balBefore ?? 0n)} -> ${gm(t.itemBalAfter ?? 0n)}`);
            if (!t.moved) {
                // The +16 BOUNCE_ON_ACTION_FAIL promise: a failed action bounces
                // rather than absorbing. What is left of the value after a 30x
                // gas bill is small, but it must not end up IN THE ITEM.
                expect(t.bounced).toBe(true);
                expect(t.itemBalAfter! - t.balBefore!).toBeLessThan(GRAM('0.001'));
            }
        }
    }, 900_000);

    it('C3 a bigger send recovers it — the brick is the FLOOR, not the handler', async () => {
        for (const v of ['0.05', '0.08', '0.1', '0.15', '0.2', '0.3']) {
            const t = await tryTransfer(30, 1, GRAM(v));
            log(`30x live, value ${v}: moved=${t.moved} (${t.why})`);
        }
        const big = await tryTransfer(30, 1, GRAM('0.3'));
        expect(big.moved).toBe(true);
    }, 900_000);
});

describe('R30-C · NOTIFY_MAX vs TEP-62 §1.3, the other direction', () => {
    it('C4 §1.3 floor rises as gas gets cheaper; measure where NOTIFY_MAX breaks it', async () => {
        // §1.3: send >= in_msg_value - forward_amount - max_tx_gas_price to
        // response_destination. Test with a value large enough that relayValue
        // saturates at NOTIFY_MAX, which is the worst case for §1.3.
        const value = GRAM('0.1');
        const rows: string[] = [];
        for (const [mul, den] of [[1, 1], [19, 20], [9, 10], [17, 20], [4, 5], [3, 4],
                                  [1, 2], [1, 4], [1, 10]] as const) {
            const sched = scale(MAINNET_LIVE, BigInt(mul), BigInt(den), `${mul}/${den}x`);
            const r = await rig({ sched, fund: '200' });
            const reg = await register(r, { name: NAME, units: 2 });
            const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
            // FIRST transfer strips the item down to ITEM_FULL_RENT, so the SECOND
            // one is the honest §1.3 case: no leftover surplus padding the excesses.
            await r.alice.send({ to: item, value,
                body: transferBody({ newOwner: r.bob.address,
                                     responseDestination: r.alice.address }) });
            const res = await r.bob.send({ to: item, value,
                body: transferBody({ newOwner: r.alice.address,
                                     responseDestination: r.bob.address }) });
            let toResp = 0n;
            for (const f of flows(res))
                if (f.dest === r.bob.address.toString() && f.src === item.toString())
                    toResp += f.value;
            const mtgp = maxTxGasPrice(sched);
            const required = value - 0n - mtgp;
            const ok = toResp >= required;
            rows.push(`  ${(`${mul}/${den}x`).padStart(7)}  max_tx_gas_price=${gm(mtgp)} `
                + `§1.3 floor=${gm(required)}  item->response=${gm(toResp)}  ${ok ? 'OK' : 'VIOLATION'}`);
        }
        for (const s of rows) log(s);
        // pin the live row: it must conform TODAY
        const sched = MAINNET_LIVE;
        const r = await rig({ sched, fund: '200' });
        const reg = await register(r, { name: NAME, units: 2 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        const res = await r.alice.send({ to: item, value,
            body: transferBody({ newOwner: r.bob.address, responseDestination: r.alice.address }) });
        let toResp = 0n;
        for (const f of flows(res))
            if (f.dest === r.alice.address.toString() && f.src === item.toString()) toResp += f.value;
        expect(toResp).toBeGreaterThanOrEqual(value - maxTxGasPrice(sched));
    }, 900_000);
});
