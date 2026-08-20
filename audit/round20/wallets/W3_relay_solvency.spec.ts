// R20 W3 — BLOCKER 1: THE TRANSFER FLOOR, AND WHAT LOWERING IT COSTS.
//
// R19/T7 measured a 0.21001 GRAM practical minimum on an NFT transfer, against
// Tonkeeper's hardcoded 0.05 and MyTonWallet's hardcoded 0.1. Neither wallet
// exposes an override, so a holder could not move their own name and a seller
// could not list it. The floor was `forwardTonAmount + NOTIFY_VALUE(0.16) +
// MIN_TRANSFER_GAS(0.05)`.
//
// R20 takes NOTIFY_VALUE to 0.02 and MIN_TRANSFER_GAS to 0.02, a 0.04 floor. The
// argument for doing so is that 0.16 was sized by V7-1b to fund MAX_RESOLVERS = 3
// end-to-end, and the shipping configuration has ZERO resolvers. This file is the
// proof obligation that comes with that argument, in three parts:
//
//   1. at resolverCount() == 0 the relay chain completes at the new floor;
//   2. at resolverCount() == 3 it is measured, not assumed, and whatever it
//      costs is stated;
//   3. the guards the floor was NOT protecting still hold (over-fix control).
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    W20, worldWithResolvers, buyName, TONKEEPER, MYTONWALLET, GETGEMS, tkTransfer,
    GRAM, gm, bal, outs, exitOf, gasOf, txTo, skippedActions, abortedOurs,
    registryOwner, resolverOwner, itemOwner, OP_EXCESSES, OP_SYNC_OWNER,
    resyncOwnerBody,
} from './_w20';
import { MAINNET_LIVE, maxTxGasPrice } from '../../../tests/_chainfees';

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const NOTE = (s: string) => console.log(`  NOTE  ${s}`);

/**
 * TEP-62 §1.3's allowance, DERIVED from ConfigParam 21 (gas_limit x gas_price).
 *
 * R23b: this line was `const MAX_TX_GAS_PRICE = 400000000n`, commented "gas_limit
 * 1,000,000 x 400 nanoton". The 400 stopped being true on 2026-04-29 and this
 * file patches no fee schedule, so it runs on the sandbox zerostate — the LIVE
 * row (R10-10d) — while asserting against the pessimistic row's allowance. §1.3
 * subtracts this quantity, so the too-large literal made the test 0.333 GRAM
 * more permissive than the standard. W3-3 below is the assertion it weakened.
 */
const MAX_TX_GAS_PRICE = maxTxGasPrice(MAINNET_LIVE);
const NEW_FLOOR = GRAM('0.04');       // NOTIFY_VALUE 0.02 + MIN_TRANSFER_GAS 0.02
const OLD_FLOOR = GRAM('0.21');

interface Row {
    label: string; value: bigint; exit: number | undefined; moved: boolean;
    registryFollowed: boolean; relay: bigint; skipped: number; regDelta: bigint;
    itemBal: bigint; excesses: bigint;
}

describe('R20 W3 — the transfer floor at resolverCount() == 0', () => {
    let w: W20;
    beforeAll(async () => { w = await worldWithResolvers(0); }, 900000);

    it('W3-1 — every wallet value clears the new floor, relay completes, registry follows', async () => {
        const alice = await w.bc.treasury('w3alice');
        const rows: Row[] = [];
        // One distinct name per row below, so no two measurements collide on a
        // hash. R29 added a seventh row (the REAL v3r3 buy leg alongside the
        // deprecated-v3 1.0), so this list grew with it — it is indexed by row.
        const NAMES = ['🚀🌙', '🎯🎨', '🔥💎', '🐳🦄', '🎵🎸', '🍕🍔', '🌵🐫'];
        // 0.04 is the CONSTANT; the assert reads `in.valueCoins`, which is the
        // sent value minus the forward fee, so the wire minimum sits a fraction
        // above it — exactly as R19/T7 recorded for the old 0.21. The wire
        // minimum itself is measured in W3-2; these rows are the values real
        // clients actually send.
        const values: [string, bigint][] = [
            ['the new floor + a forward fee (0.041)', NEW_FLOOR + GRAM('0.001')],
            ['Tonkeeper nftTransferBase (0.05)', TONKEEPER.transfer],
            ['MyTonWallet NFT_TRANSFER_AMOUNT (0.1)', MYTONWALLET.transfer],
            ['the OLD floor (0.21)', OLD_FLOOR],
            // R29: GETGEMS.saleLeg is now the REAL v3r3 buy leg, 0.098933 — the 1.0
            // this row used to send came from getgems' deprecated v3. Both are run,
            // because the 1.0 row is also the '§1.3 slack at a large value' case.
            ['GetGems v3r3 buy leg (0.0989)', GETGEMS.saleLeg],
            ['GetGems v3 deprecated (1.0)', GETGEMS.legacyV3SaleLeg],
            ['3.0 (a generous marketplace)', GRAM('3')],
        ];
        console.log('');
        for (let i = 0; i < values.length; i++) {
            const [label, value] = values[i];
            const dest = await w.bc.treasury('w3dest' + i);
            const { h, item } = await buyName(w, NAMES[i], 2, alice);
            const regBefore = await bal(w.bc, w.registrar);
            // Tonkeeper's exact wire body: forward 1 nanoton, empty payload.
            const r = await alice.send({ to: item, value,
                body: tkTransfer(dest.address, alice.address, TONKEEPER.fwd, null) });
            const regAfter = await bal(w.bc, w.registrar);
            const o = outs(r, item);
            const relay = o.find(m => m.op === OP_SYNC_OWNER)?.value ?? 0n;
            const ex = o.find(m => m.op === OP_EXCESSES)?.value ?? 0n;
            const owner = await itemOwner(w.bc, item);
            const regOwner = await registryOwner(w, h);
            const sk = skippedActions(r).reduce((a, b) => a + b.skipped, 0);
            rows.push({
                label, value, exit: exitOf(r, item),
                moved: !!owner?.equals(dest.address),
                registryFollowed: !!regOwner?.equals(dest.address),
                relay, skipped: sk, regDelta: regAfter - regBefore,
                itemBal: await bal(w.bc, item), excesses: ex,
            });
            expect(abortedOurs(r, [item, w.collection, w.registrar]),
                   `a contract of ours aborted at ${label}`).toEqual([]);
        }
        console.log('  value                                     exit  moved  registry  relay        skipped  registrar Δ    item bal');
        console.log('  ' + '-'.repeat(112));
        for (const r of rows) {
            console.log(`  ${r.label.padEnd(40)} ${String(r.exit).padEnd(5)} ${String(r.moved).padEnd(6)} `
                      + `${String(r.registryFollowed).padEnd(9)} ${gm(r.relay).padEnd(12)} ${String(r.skipped).padEnd(8)} `
                      + `${gm(r.regDelta).padEnd(14)} ${gm(r.itemBal)}`);
        }
        for (const r of rows) {
            expect(r.exit, `${r.label} did not succeed`).toBe(0);
            expect(r.moved, `${r.label} did not move ownership`).toBe(true);
            expect(r.registryFollowed, `${r.label} left the registry on the seller`).toBe(true);
            expect(r.skipped, `${r.label} skipped an action`).toBe(0);
            // R13-1 / V7-1b: the registrar must not end an ownership sync poorer.
            expect(r.regDelta, `${r.label} left the registrar net negative`).toBeGreaterThanOrEqual(0n);
        }
        PASS('Tonkeeper 0.05 and MyTonWallet 0.1 both transfer, relay end to end, 0 skipped '
           + 'actions, registrar net non-negative at resolverCount() == 0');
    });

    it('W3-2 — the practical minimum, by binary search, is under both wallet constants', async () => {
        const alice = await w.bc.treasury('w3alice2');
        const dest = await w.bc.treasury('w3dest-scan');
        // one name, handed back and forth, exactly as R19/T7 scanned it
        const { item } = await buyName(w, '🌊🏝️', 2, alice);
        let lo = GRAM('0.02'), hi = GRAM('0.08');
        let holder = alice, other = dest;
        while (hi - lo > 100000n) {
            const mid = (lo + hi) / 2n;
            const r = await holder.send({ to: item, value: mid,
                body: tkTransfer(other.address, holder.address, TONKEEPER.fwd, null) });
            if (exitOf(r, item) === 0) { hi = mid; const t = holder; holder = other; other = t; }
            else lo = mid;
        }
        console.log('');
        console.log(`  MEASURED practical minimum transfer value : ${gm(hi)} GRAM`);
        console.log(`  R19 measured on the shipping build        : 0.210010000 GRAM`);
        console.log(`  Tonkeeper  nftTransferBase                : ${gm(TONKEEPER.transfer)}  clears by ${gm(TONKEEPER.transfer - hi)}`);
        console.log(`  MyTonWallet NFT_TRANSFER_AMOUNT           : ${gm(MYTONWALLET.transfer)}  clears by ${gm(MYTONWALLET.transfer - hi)}`);
        expect(hi).toBeLessThan(TONKEEPER.transfer);
        expect(hi).toBeLessThan(MYTONWALLET.transfer);
        PASS(`the floor is ${gm(hi)}, below BOTH wallet constants — R19/T7's launch blocker is closed`);
    });

    it('W3-3 — TEP-62 §1.3: excesses now clears in_value - forward - max_tx_gas_price', async () => {
        // R19/T1 measured a 796,402 nanoton shortfall at every value where the
        // relay capped, because NOTIFY_MAX was EXACTLY basechain max_tx_gas_price.
        //
        // R23b: the floor below is now the LIVE one (0.0667), 6x stricter than
        // the 0.4 this test used to assert. It clears because NOTIFY_MAX is 0.05.
        const alice = await w.bc.treasury('w3alice3');
        let worst: bigint | null = null;
        const rows: string[] = [];
        const EX_NAMES = ['🐶🐱', '🦄🐸', '🍎🍊', '⚽🏀'];
        for (const [i, v] of ['0.2', '0.5', '1.0', '3.0'].entries()) {
            const dest = await w.bc.treasury('w3ex-' + v);
            const { item } = await buyName(w, EX_NAMES[i], 2, alice);
            const r = await alice.send({ to: item, value: GRAM(v),
                body: tkTransfer(dest.address, alice.address, 0n,
                                 beginCell().storeUint(0, 1).endCell()) });
            const o = outs(r, item);
            const ex = o.find(m => m.op === OP_EXCESSES)?.value ?? 0n;
            const relay = o.find(m => m.op === OP_SYNC_OWNER)?.value ?? 0n;
            const floor = GRAM(v) - MAX_TX_GAS_PRICE;
            const slack = ex - floor;
            if (worst === null || slack < worst) worst = slack;
            rows.push(`  in ${v.padEnd(5)} relay ${gm(relay)}  excesses ${gm(ex)}  `
                    + `TEP-62 floor ${gm(floor)}  slack ${slack >= 0n ? '+' : ''}${gm(slack)}`);
        }
        console.log('');
        rows.forEach(r => console.log(r));
        expect(worst!, 'TEP-62 §1.3 still under-pays response_destination').toBeGreaterThanOrEqual(0n);
        PASS(`§1.3 MUST satisfied at every value; worst slack +${gm(worst!)} (R19/T1 measured -0.000796402)`);
    });

    it('W3-4 — OVER-FIX CONTROL: nothing the floor was protecting has moved', async () => {
        const alice = await w.bc.treasury('w3alice4');
        const mallory = await w.bc.treasury('w3mallory');
        const dest = await w.bc.treasury('w3dest4');
        const { item } = await buyName(w, '🦊🐻', 2, alice);
        const probe = async (label: string, from: any, value: bigint, body: Cell) => {
            const r = await from.send({ to: item, value, body });
            const e = exitOf(r, item);
            console.log(`  ${label.padEnd(58)} exit ${e}`);
            return e;
        };
        console.log('');
        // 412 still exists — it just sits at 0.04 instead of 0.21
        expect(await probe('BELOW the new floor (0.039) -> ERR_INSUFFICIENT_VALUE', alice,
            GRAM('0.039'), tkTransfer(dest.address, alice.address, 0n, beginCell().storeUint(0, 1).endCell()))).toBe(412);
        // and forwardTonAmount still has to fit UNDER the value
        expect(await probe('forward 0.05 at 0.05 (fwd + floor > value) -> 412', alice,
            GRAM('0.05'), tkTransfer(dest.address, alice.address, GRAM('0.05'), beginCell().storeUint(0, 1).endCell()))).toBe(412);
        expect(await probe('non-owner transfer -> ERR_NOT_OWNER', mallory,
            GRAM('0.5'), tkTransfer(mallory.address, mallory.address, 0n, beginCell().storeUint(0, 1).endCell()))).toBe(401);
        expect(await probe('masterchain destination -> ERR_BAD_WORKCHAIN', alice, GRAM('0.5'),
            tkTransfer(new Address(-1, Buffer.alloc(32, 7)),
                       alice.address, 0n, beginCell().storeUint(0, 1).endCell()))).toBe(333);
        expect(await probe('body truncated before forward_payload -> 708', alice, GRAM('0.5'),
            beginCell().storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
                .storeAddress(dest.address).storeAddress(alice.address)
                .storeBit(false).storeCoins(0n).endCell())).toBe(708);
        // ResyncOwner's own floor moved with the constants and still refuses under it
        expect(await probe('ResyncOwner under NOTIFY_VALUE+MIN_TRANSFER_GAS -> 412', alice,
            GRAM('0.039'), resyncOwnerBody())).toBe(412);
        const ok = await alice.send({ to: item, value: GRAM('0.04'), body: resyncOwnerBody() });
        console.log(`  ${'ResyncOwner AT the new floor (0.04)'.padEnd(58)} exit ${exitOf(ok, item)}`);
        expect(exitOf(ok, item)).toBe(0);
        PASS('401 / 333 / 708 / 412 all still reached; only the NUMBER the 412 tests against moved');
    });
});

describe('R20 W3 — the same floor at resolverCount() == 3 (MAX_RESOLVERS)', () => {
    let w: W20;
    beforeAll(async () => { w = await worldWithResolvers(3); }, 900000);

    it('W3-5 — MEASURED: what a 0.04 floor costs when the fan-out the 0.16 paid for exists', async () => {
        const alice = await w.bc.treasury('w3ralice');
        const NAMES = ['🚀🌙', '🎯🎨', '🔥💎', '🐳🦄'];
        const values: [string, bigint][] = [
            ['the new floor (0.041)', NEW_FLOOR + GRAM('0.001')],
            ['Tonkeeper (0.05)', TONKEEPER.transfer],
            ['MyTonWallet (0.1)', MYTONWALLET.transfer],
            ['the OLD floor (0.21)', OLD_FLOOR],
        ];
        console.log('');
        console.log('  value                     exit  moved  registry  resolvers bound  skipped  registrar Δ');
        console.log('  ' + '-'.repeat(96));
        const results: { label: string; bound: number; regDelta: bigint; skipped: number }[] = [];
        for (let i = 0; i < values.length; i++) {
            const [label, value] = values[i];
            const dest = await w.bc.treasury('w3rdest' + i);
            const { h, item } = await buyName(w, NAMES[i], 2, alice);
            const regBefore = await bal(w.bc, w.registrar);
            const r = await alice.send({ to: item, value,
                body: tkTransfer(dest.address, alice.address, TONKEEPER.fwd, null) });
            const regAfter = await bal(w.bc, w.registrar);
            let bound = 0;
            for (const res of w.resolvers) {
                const o = await resolverOwner(w.bc, res, h);
                if (o?.equals(dest.address)) bound++;
            }
            const owner = await itemOwner(w.bc, item);
            const regOwner = await registryOwner(w, h);
            const sk = skippedActions(r).reduce((a, b) => a + b.skipped, 0);
            console.log(`  ${label.padEnd(24)} ${String(exitOf(r, item)).padEnd(5)} `
                      + `${String(!!owner?.equals(dest.address)).padEnd(6)} `
                      + `${String(!!regOwner?.equals(dest.address)).padEnd(9)} `
                      + `${(bound + '/' + w.resolvers.length).padEnd(16)} ${String(sk).padEnd(8)} ${gm(regAfter - regBefore)}`);
            expect(exitOf(r, item)).toBe(0);
            expect(owner?.equals(dest.address)).toBe(true);
            expect(regOwner?.equals(dest.address), 'the registry must follow at every value').toBe(true);
            results.push({ label, bound, regDelta: regAfter - regBefore, skipped: sk });
        }
        console.log('');
        // THE FINDING, AS AN ASSERTION. Every resolver still binds — the fan-out
        // is not skipped, it is SUBSIDISED, because syncAllResolvers sends
        // PAY_FEES_SEPARATELY and therefore draws on the registrar's balance
        // rather than on the message value. Nothing goes silently unsynced.
        for (const r of results) {
            expect(r.bound, `${r.label} left a resolver on the seller`).toBe(3);
            expect(r.skipped, `${r.label} skipped a fan-out action`).toBe(0);
        }
        const atFloor = results[0], atOld = results[3];
        console.log(`  At the 0.04 floor the registrar is ${atFloor.regDelta >= 0n ? 'net POSITIVE' : 'net NEGATIVE'} `
                  + `by ${gm(atFloor.regDelta < 0n ? -atFloor.regDelta : atFloor.regDelta)} per transfer.`);
        console.log(`  At the old 0.21 floor it was ${atOld.regDelta >= 0n ? '+' : ''}${gm(atOld.regDelta)}.`);
        console.log(`  Difference (the subsidy the lower floor moves onto the protocol): `
                  + `${gm(atOld.regDelta - atFloor.regDelta)} per transfer, per 3 resolvers.`);
        NOTE('resolverCount() == 3 is NOT the shipping configuration. deployPlan.ts ships '
           + 'resolvers: [], README_BACKEND says "Do not AddResolver", and preflight D-1 is a '
           + 'FAIL if resolverCount() != 0. This row exists so the cost of the choice is on '
           + 'the record, not so the choice is hedged.');
    });

    it('W3-6 — the subsidy is bounded by a reserve that already exists (freeBalance)', async () => {
        // V7-1's own answer to "the registrar subsidises the fan-out" is
        // SYNC_RESERVE_TRANSFERS = 16 per resolver, held back inside
        // freeBalance() so the admin cannot withdraw the money that follows the
        // NFTs. It is sized in SYNC_VALUE units and is therefore unaffected by
        // the item's floor — but it is the thing that makes the subsidy safe, so
        // it is pinned here rather than assumed.
        const free = (await w.bc.runGetMethod(w.registrar, 'freeBalance')).stackReader.readBigNumber();
        const total = await bal(w.bc, w.registrar);
        const rc = Number((await w.bc.runGetMethod(w.registrar, 'resolverCount')).stackReader.readBigNumber());
        const reserved = total - free;
        console.log('');
        console.log(`  resolverCount ${rc}   balance ${gm(total)}   freeBalance ${gm(free)}   reserved ${gm(reserved)}`);
        console.log(`  reserve = MIN_STORAGE(0.15) + resolverCount * SYNC_VALUE(0.012) * 16 = `
                  + `${gm(GRAM('0.15') + BigInt(rc) * 12000000n * 16n)}`);
        expect(reserved).toBeGreaterThanOrEqual(GRAM('0.15') + BigInt(rc) * 12000000n * 16n);
        PASS('the withdrawal reserve that covers the fan-out subsidy is intact and scales with '
           + 'resolverCount — the lower transfer floor did not touch it');
    });
});
