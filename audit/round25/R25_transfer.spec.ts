// R25 — THE TRANSFER PATH. TEP-62 §1.3 ARITHMETIC AT EVERY FORWARD AMOUNT FROM
// ZERO TO THE MAXIMUM, ON BOTH PUBLISHED FEE ROWS, PLUS WHERE THE SENDER'S
// EXCESS ACTUALLY ENDS UP.
//
// §1.3: the item MUST send at least `in_msg_value - forward_amount -
// max_tx_gas_price` to `response_destination`. max_tx_gas_price is DERIVED from
// ConfigParam 21 (gasCost(sched, gas_limit)), never typed — see tests/_chainfees.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer, balanceOf, g,
} from '../round18/item/_r18';
import { transferBody } from '../../wrappers/EmojiNft';
import { maxTxGasPrice, MAINNET_LIVE, MAINNET_LEGACY_6X, legacyFees, liveFees } from '../../tests/_chainfees';

const NAME_A = '\u{1F680}\u{1F319}';
const NOTIFY_VALUE = 20_000_000n, NOTIFY_MAX = 50_000_000n, MIN_TRANSFER_GAS = 20_000_000n;
const ITEM_FULL_RENT = 480_000_000n;

/** Every internal message emitted anywhere in the tx tree, by destination. */
function outValues(res: any, from: Address) {
    const out: { to: string; value: bigint; op: number }[] = [];
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if ((m.info as any).type !== 'internal') continue;
            if ((m.info as any).src?.toString() !== from.toString()) continue;
            const body = m.body.beginParse();
            out.push({ to: (m.info as any).dest.toString(), value: (m.info as any).value.coins,
                       op: body.remainingBits >= 32 ? body.preloadUint(32) : -1 });
        }
    }
    return out;
}
/** total value received by `who` across the whole tree */
function received(res: any, who: Address): bigint {
    let v = 0n;
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if ((m.info as any).type !== 'internal') continue;
            if ((m.info as any).dest?.toString() === who.toString()) v += (m.info as any).value.coins;
        }
    }
    return v;
}

describe('R25-H — TEP-62 §1.3 across the whole forward_amount range, on both fee rows', () => {
    for (const [rowName, sched, apply] of [
        ['LIVE  (param21 2026-08-13)', MAINNET_LIVE, liveFees],
        ['LEGACY 6x (pre-2026-04-29)', MAINNET_LEGACY_6X, legacyFees],
    ] as const) {
        it(`${rowName}: excesses >= in - fwd - max_tx_gas_price at every point`, async () => {
            const floorConst = maxTxGasPrice(sched as any);
            console.log(`\n  ${rowName}   max_tx_gas_price = ${g(floorConst)}`);
            console.log(`  in        fwd       relay->col  notify     excesses    §1.3 floor   slack        item bal`);
            const rows: any[] = [];
            for (const inV of ['0.04', '0.05', '0.06', '0.07', '0.08', '0.09', '0.1',
                               '0.15', '0.2', '0.5', '1', '5']) {
                const inN = GRAM(inV);
                // fwd sweep: 0, a tenth, and the maximum the assert allows
                const maxFwd = inN - NOTIFY_VALUE - MIN_TRANSFER_GAS;
                const fwds = [0n, inN / 10n, maxFwd].filter((f, i, a) => f >= 0n && a.indexOf(f) === i);
                for (const fwd of fwds) {
                    const s = await stack();
                    (apply as any)(s.bc);
                    const alice = await s.bc.treasury('r25h_a');
                    const bob = await s.bc.treasury('r25h_b');
                    const resp = await s.bc.treasury('r25h_r');
                    const { item } = await register(s, NAME_A, 2, alice);
                    const before = await balanceOf(s.bc, item);
                    const r = await alice.send({ to: item, value: inN,
                        body: transferBody({ newOwner: bob.address, responseDestination: resp.address,
                                             forwardTonAmount: fwd,
                                             forwardPayload: beginCell().storeUint(0, 8).endCell() }) });
                    const exit = exitOrRefusal(r, item);
                    if (exit !== 0) {
                        console.log(`  ${inV.padEnd(9)} ${g(fwd).padEnd(9)} exit ${exit}`);
                        continue;
                    }
                    const outs = outValues(r, item);
                    const relay = outs.find(o => o.to === s.collection.toString())?.value ?? 0n;
                    const notify = outs.find(o => o.to === bob.address.toString())?.value ?? 0n;
                    const exc = outs.find(o => o.to === resp.address.toString())?.value ?? 0n;
                    const floor = inN - fwd - floorConst;
                    const slack = exc - floor;
                    const bal = await balanceOf(s.bc, item);
                    console.log(`  ${inV.padEnd(9)} ${g(fwd).padEnd(9)} ${g(relay)}  ${g(notify)}  `
                              + `${g(exc)}  ${g(floor).padStart(12)}  ${(slack >= 0n ? '+' : '') + g(slack)}  ${g(bal)}`);
                    rows.push({ inV, fwd, relay, notify, exc, floor, slack, bal, before });
                    expect(relay, `relay above NOTIFY_MAX`).toBeLessThanOrEqual(NOTIFY_MAX);
                    expect(relay, `relay below NOTIFY_VALUE`).toBeGreaterThanOrEqual(NOTIFY_VALUE);
                    expect(notify, `notify != forward_amount`).toBe(fwd);
                    expect(bal, `item fell below ITEM_FULL_RENT after a sale`).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
                }
            }
            const bad = rows.filter(r => r.slack < 0n);
            console.log(`\n  §1.3 violations at ${rowName}: ${bad.length} of ${rows.length}`);
            for (const b of bad) console.log(`    in=${b.inV} fwd=${g(b.fwd)} short by ${g(-b.slack)}`);
            expect(bad.length, `TEP-62 §1.3 violated`).toBe(0);
        }, 1_800_000);
    }
});

describe('R25-I — where the sender\'s excess goes', () => {
    it('how much of the sender value the REGISTRAR banks, at resolverCount 0', async () => {
        console.log(`\n  in        relay      registrar net    responseDest got   sender net cost`);
        for (const inV of ['0.04', '0.07', '0.1', '0.2', '1', '5']) {
            const s = await stack();
            liveFees(s.bc);
            const alice = await s.bc.treasury('r25i_a');
            const bob = await s.bc.treasury('r25i_b');
            const { item } = await register(s, NAME_A, 2, alice);
            const regBefore = await balanceOf(s.bc, s.registrar);
            const colBefore = await balanceOf(s.bc, s.collection);
            const aliceBefore = (await s.bc.getContract(alice.address)).balance;
            const r = await alice.send({ to: item, value: GRAM(inV),
                body: conformantTransfer(bob.address, alice.address) });
            expect(exitOrRefusal(r, item)).toBe(0);
            const outs = outValues(r, item);
            const relay = outs.find(o => o.to === s.collection.toString())?.value ?? 0n;
            const exc = outs.find(o => o.to === alice.address.toString())?.value ?? 0n;
            const regAfter = await balanceOf(s.bc, s.registrar);
            const colAfter = await balanceOf(s.bc, s.collection);
            const aliceAfter = (await s.bc.getContract(alice.address)).balance;
            console.log(`  ${inV.padEnd(9)} ${g(relay)}  ${g(regAfter - regBefore).padStart(14)}  `
                      + `${g(exc).padStart(16)}   ${g(aliceBefore - aliceAfter)}`
                      + `   (collection ${g(colAfter - colBefore)})`);
        }
    }, 900_000);

    it('responseDestination = null parks the whole surplus IN the item, and the NEXT owner drains it', async () => {
        const s = await stack();
        liveFees(s.bc);
        const alice = await s.bc.treasury('r25i2a');
        const bob = await s.bc.treasury('r25i2b');
        const carol = await s.bc.treasury('r25i2c');
        const { item } = await register(s, NAME_A, 2, alice);
        const r1 = await alice.send({ to: item, value: GRAM('5'),
            body: transferBody({ newOwner: bob.address, responseDestination: null,
                                 forwardPayload: beginCell().storeUint(0, 8).endCell() }) });
        expect(exitOrRefusal(r1, item)).toBe(0);
        const parked = await balanceOf(s.bc, item);
        console.log(`\n  alice transfers with responseDestination = null and 5 GRAM`);
        console.log(`  item balance afterwards: ${g(parked)}   (ITEM_FULL_RENT is ${g(ITEM_FULL_RENT)})`);
        const bobBefore = (await s.bc.getContract(bob.address)).balance;
        const r2 = await bob.send({ to: item, value: GRAM('0.05'),
            body: conformantTransfer(carol.address, bob.address) });
        expect(exitOrRefusal(r2, item)).toBe(0);
        const bobGot = received(r2, bob.address);
        console.log(`  bob then sells to carol and receives ${g(bobGot)} in excesses`);
        console.log(`  item left holding ${g(await balanceOf(s.bc, item))}`);
        expect(parked).toBeGreaterThan(ITEM_FULL_RENT);
    }, 300_000);
});

describe('R25-J — askTransferBodyIsWellFormed: no body shape may reach exit 9', () => {
    it('truncation sweep over every field boundary, plus tag fuzz', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25j_a');
        const bob = await s.bc.treasury('r25j_b');
        const { item } = await register(s, NAME_A, 2, alice);

        const full = transferBody({ newOwner: bob.address, responseDestination: alice.address,
                                    forwardTonAmount: 0n,
                                    forwardPayload: beginCell().storeUint(0, 8).endCell() });
        const fullS = full.beginParse();
        const totalBits = fullS.remainingBits;
        const allBits = fullS.loadBits(totalBits);

        const bodies: [string, Cell][] = [];
        // every truncation length, in 1-bit steps around the field boundaries
        const cuts = new Set<number>();
        // every field boundary +/- 2, plus a coarse 16-bit sweep. 700 one-bit
        // steps is 700 sandbox transactions; the boundaries are where a
        // hand-written struct walker can be wrong.
        for (const b of [0, 32, 96, 96 + 267, 96 + 267 + 2, 96 + 267 + 267,
                         96 + 267 + 267 + 1, 96 + 267 + 267 + 1 + 4, totalBits]) {
            for (let d = -2; d <= 2; d++) if (b + d >= 0 && b + d <= totalBits) cuts.add(b + d);
        }
        for (let i = 0; i <= totalBits; i += 16) cuts.add(i);
        for (const n of [...cuts].sort((a, b) => a - b)) {
            bodies.push([`truncated to ${n} bits`, beginCell().storeBits(allBits.substring(0, n)).endCell()]);
        }
        // tag fuzz on newOwner and responseDestination
        const bad = (mut: (b: any) => void) => { const b = beginCell(); mut(b); return b.endCell(); };
        bodies.push(['newOwner addr_none', bad((b: any) => b.storeUint(0x5fcc3d14, 32).storeUint(0, 64)
            .storeUint(0, 2).storeAddress(alice.address).storeBit(false).storeCoins(0).storeUint(0, 8))]);
        bodies.push(['newOwner addr_var tag', bad((b: any) => b.storeUint(0x5fcc3d14, 32).storeUint(0, 64)
            .storeUint(0b110, 3).storeUint(0, 264).storeAddress(alice.address).storeBit(false).storeCoins(0).storeUint(0, 8))]);
        bodies.push(['newOwner anycast set', bad((b: any) => b.storeUint(0x5fcc3d14, 32).storeUint(0, 64)
            .storeUint(0b101, 3).storeUint(0, 264).storeAddress(alice.address).storeBit(false).storeCoins(0).storeUint(0, 8))]);
        bodies.push(['respDest addr_extern tag', bad((b: any) => b.storeUint(0x5fcc3d14, 32).storeUint(0, 64)
            .storeAddress(bob.address).storeUint(0b01, 2).storeUint(0, 265).storeBit(false).storeCoins(0).storeUint(0, 8))]);
        bodies.push(['customPayload bit set, NO ref', bad((b: any) => b.storeUint(0x5fcc3d14, 32).storeUint(0, 64)
            .storeAddress(bob.address).storeAddress(alice.address).storeBit(true).storeCoins(0).storeUint(0, 8))]);
        bodies.push(['coins len 15, no bytes', bad((b: any) => b.storeUint(0x5fcc3d14, 32).storeUint(0, 64)
            .storeAddress(bob.address).storeAddress(alice.address).storeBit(false).storeUint(15, 4))]);
        bodies.push(['coins len 15, 119 bits', bad((b: any) => b.storeUint(0x5fcc3d14, 32).storeUint(0, 64)
            .storeAddress(bob.address).storeAddress(alice.address).storeBit(false).storeUint(15, 4).storeUint(0, 119))]);
        bodies.push(['empty forwardPayload (708 case)', bad((b: any) => b.storeUint(0x5fcc3d14, 32).storeUint(0, 64)
            .storeAddress(bob.address).storeAddress(alice.address).storeBit(false).storeCoins(0))]);

        const seen = new Map<number, number>();
        let nine = 0;
        const noisy = new Set(['newOwner addr_none', 'newOwner addr_var tag', 'newOwner anycast set',
            'respDest addr_extern tag', 'customPayload bit set, NO ref', 'coins len 15, no bytes',
            'coins len 15, 119 bits', 'empty forwardPayload (708 case)',
            `truncated to ${totalBits} bits`, `truncated to ${totalBits - 1} bits`,
            `truncated to ${totalBits - 2} bits`]);
        // One item, reused: a REFUSED body changes no state. The only body that
        // moves ownership is the full one, which is driven last on its own stack.
        for (const [label, body] of bodies) {
            if (label === `truncated to ${totalBits} bits`) continue;   // the valid one
            const r = await alice.send({ to: item, value: GRAM('0.1'), body });
            const e = exitOrRefusal(r, item);
            seen.set(e, (seen.get(e) ?? 0) + 1);
            if (e === 9) { nine++; console.log(`  EXIT 9 on: ${label}`); }
            if (noisy.has(label)) console.log(`  ${label.padEnd(34)} -> ${e}`);
            // nothing may have moved
            const nd = await s.bc.runGetMethod(item, 'get_nft_data', []);
            nd.stackReader.readBoolean(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
            expect(nd.stackReader.readAddress().toString(),
                `${label}: OWNERSHIP MOVED on a body the walker should have refused`)
                .toBe(alice.address.toString());
        }
        // the control: the full body DOES transfer
        const ctl = await alice.send({ to: item, value: GRAM('0.1'), body: full });
        console.log(`  ${'full conformant body (control)'.padEnd(34)} -> ${exitOrRefusal(ctl, item)}`);
        expect(exitOrRefusal(ctl, item)).toBe(0);
        console.log(`\n  exit-code histogram over ${bodies.length - 1} refused bodies: `
                  + [...seen.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join('  '));
        expect(nine, 'a body shape reached exit 9 — the walker missed it').toBe(0);
    }, 1_800_000);
});
