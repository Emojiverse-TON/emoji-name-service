// =============================================================================
// R27-B · THE ORDINARY SALE. List -> sale contract -> buyer, at the values the
// real clients hardcode, and what the buyer actually receives.
// =============================================================================
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    rig, Rig, register, ownership, getInt, getStack, allOuts, verdict, backTo,
    ggBuyTransfer, ggCancelTransfer, tkTransfer, GETGEMS, TONKEEPER, MYTONWALLET,
    GRAM, YEAR, GRACE, g, log, itemSetRecordBody, CATEGORY_WALLET, walletRecordCell,
    readNftData, OP_OWNERSHIP_ASSIGNED, OP_EXCESSES, OP_SYNC_OWNER, OP_OWNER_SYNCED,
} from './_t27';
import { applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule } from '../../../tests/_chainfees';
import { askDns } from '../../../scripts/preflightCore';

const NAME = '\u{1F680}\u{1F319}';
const UNITS = 2;
const D = 86400;

/** dnsresolve the wallet category through the item itself. */
async function walletRecord(R: Rig, item: Address) {
    return askDns(R.bc.provider(item), Buffer.from([0]), CATEGORY_WALLET);
}

describe('R27-B · the two-leg sale at real client values', () => {
    // -----------------------------------------------------------------------
    it('B1 · the value matrix: every leg of a real sale, on BOTH fee schedules', async () => {
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const R = await rig({ sched });
            const r = await register(R, { name: NAME, units: UNITS, years: 1 });
            log('');
            log(`${sched.name}`);
            const base = R.bc.snapshot();

            const legs: [string, () => Promise<any>, Address][] = [
                ['seller lists, Tonkeeper 0.05 / fwd 1n     ',
                 () => R.alice.send({ to: r.item, value: TONKEEPER.transfer,
                     body: tkTransfer(R.sale.address, R.alice.address, TONKEEPER.fwd) }), R.sale.address],
                ['seller lists, MyTonWallet 0.1 / fwd 1n    ',
                 () => R.alice.send({ to: r.item, value: MYTONWALLET.transfer,
                     body: tkTransfer(R.sale.address, R.alice.address, MYTONWALLET.fwd) }), R.sale.address],
                ['seller lists, GetGems body / 0.05        ',
                 () => R.alice.send({ to: r.item, value: TONKEEPER.transfer,
                     body: ggCancelTransfer(R.sale.address) }), R.sale.address],
            ];
            for (const [label, send, expectOwner] of legs) {
                await R.bc.loadFrom(base);
                const before = (await R.bc.getContract(r.item)).balance;
                const res = await send();
                const v = verdict(res, r.item);
                const own = await ownership(R, r.nameHash, r.item);
                const after = (await R.bc.getContract(r.item)).balance;
                const ops = allOuts(res).map(o => o.op);
                log(`  ${label} exit ${String(v.exit).padEnd(4)} `
                    + `owner=${own.itemOwner!.equals(expectOwner) ? 'sale' : 'ALICE'} `
                    + `registry=${own.regOwner!.equals(expectOwner) ? 'sale' : 'ALICE'} `
                    + `sync=${ops.includes(OP_SYNC_OWNER) && ops.includes(OP_OWNER_SYNCED) ? 'BOTH HOPS' : 'BROKEN'} `
                    + `item ${g(before)}->${g(after)} back ${g(backTo(res, R.alice.address))}`);
                expect(v.exit).toBe(0);
                expect(own.agree).toBe(true);
                expect(own.itemOwner!.equals(expectOwner)).toBe(true);
                expect(ops).toContain(OP_SYNC_OWNER);
                expect(ops).toContain(OP_OWNER_SYNCED);
            }

            // now the sale contract's own two legs, from a listed state
            await R.bc.loadFrom(base);
            await R.alice.send({ to: r.item, value: TONKEEPER.transfer,
                body: ggCancelTransfer(R.sale.address) });
            const listed = R.bc.snapshot();
            for (const [label, body, to] of [
                // R29: both legs at the REAL v3r3 value (0.098933), not the 1.0 from
                // getgems' deprecated v3 that this file used to send.
                ['sale contract BUY leg,    v3r3 0.0989  ', ggBuyTransfer(R.bob.address), R.bob.address],
                ['sale contract CANCEL leg, v3r3 0.0989  ', ggCancelTransfer(R.alice.address), R.alice.address],
            ] as [string, Cell, Address][]) {
                await R.bc.loadFrom(listed);
                const before = (await R.bc.getContract(r.item)).balance;
                const res = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg, body });
                const v = verdict(res, r.item);
                const own = await ownership(R, r.nameHash, r.item);
                const after = (await R.bc.getContract(r.item)).balance;
                const ops = allOuts(res).map(o => o.op);
                log(`  ${label} exit ${String(v.exit).padEnd(4)} `
                    + `owner moved=${own.itemOwner!.equals(to)} registry agrees=${own.agree} `
                    + `sync=${ops.includes(OP_OWNER_SYNCED) ? 'BOTH HOPS' : 'BROKEN'} `
                    + `item ${g(before)}->${g(after)} back-to-sale ${g(backTo(res, R.sale.address))}`);
                expect(v.exit).toBe(0);
                expect(own.itemOwner!.equals(to)).toBe(true);
                expect(own.agree).toBe(true);
                expect(after).toBe(GRAM('0.48'));       // ITEM_FULL_RENT, both schedules
            }
        }
    }, 1_200_000);

    // -----------------------------------------------------------------------
    it('B2 · what the BUYER inherits — records, term, balance, and the seller\'s wallet record', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const expiry = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));

        // alice points the name at her own wallet, the way a holder does
        await R.alice.send({ to: r.item, value: MYTONWALLET.transfer,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.alice.address) }) });
        const w0 = await walletRecord(R, r.item);
        expect(w0.address!.equals(R.alice.address)).toBe(true);
        log(`alice's wallet record set: ${w0.address!.toString().slice(0, 12)}…  (= alice)`);

        // LEG 1 — list
        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.sale.address) });
        const w1 = await walletRecord(R, r.item);
        const own1 = await ownership(R, r.nameHash, r.item);
        log(`after LEG 1 (list):  owner=sale  wallet record = ${w1.cell === null ? 'WIPED' : 'STILL ' + w1.address}  `
            + `term unchanged=${own1.itemExpiry === expiry}`);
        expect(w1.cell).toBeNull();
        expect(own1.itemExpiry).toBe(expiry);

        // while it sits in escrow, the escrow could in principle write a record
        // — it is the owner. Prove the buyer does not inherit that either.
        await R.sale.send({ to: r.item, value: MYTONWALLET.transfer,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.sale.address) }) });
        expect((await walletRecord(R, r.item)).address!.equals(R.sale.address)).toBe(true);

        // LEG 2 — buy
        const before = (await R.bc.getContract(r.item)).balance;
        const buy = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg, body: ggBuyTransfer(R.bob.address) });
        const w2 = await walletRecord(R, r.item);
        const own2 = await ownership(R, r.nameHash, r.item);
        const after = (await R.bc.getContract(r.item)).balance;
        const toBob = backTo(buy, R.bob.address);
        log(`after LEG 2 (buy):   owner=bob   wallet record = ${w2.cell === null ? 'WIPED' : 'STILL SET'}  `
            + `term ${own2.itemExpiry} (= ${((own2.itemExpiry - R.bc.now!) / D).toFixed(1)} days left)`);
        log(`  registry agrees: ${own2.agree}   item balance ${g(before)} -> ${g(after)}   `
            + `buyer received ${g(toBob)} = GetGems' ${g(GETGEMS.buyFwd)} forward + the excesses`);
        log(`    (GetGems sets response_destination = buyer on the purchase leg, so the`);
        log(`     sale contract's leg comes back to the BUYER, not the marketplace — a`);
        log(`     real economic property, and it is not lost. R29: that leg is 0.098933,`);
        log(`     v3r3's min_gas_amount 0.1 net of its own fees, NOT the 1.0 this file`);
        log(`     used to name — that came from getgems' deprecated v3.)`);
        expect(w2.cell).toBeNull();
        expect(own2.itemOwner!.equals(R.bob.address)).toBe(true);
        expect(own2.agree).toBe(true);
        expect(own2.itemExpiry).toBe(expiry);
        expect(own2.regExpiry).toBe(expiry);
        expect(after).toBe(GRAM('0.48'));
        expect(toBob).toBeGreaterThan(GETGEMS.buyFwd);       // forward + excesses
        expect(toBob).toBeGreaterThan(GETGEMS.saleLeg);      // and MORE than the leg cost

        // and the buyer can immediately use it at MyTonWallet's hardcoded amount
        const w = await R.bob.send({ to: r.item, value: MYTONWALLET.transfer,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.bob.address) }) });
        expect(verdict(w, r.item).exit).toBe(0);
        const w3 = await walletRecord(R, r.item);
        log(`  buyer writes their own record at MyTonWallet's 0.015-class value -> `
            + `resolves to ${w3.address!.equals(R.bob.address) ? 'BOB' : w3.address!.toString()}`);
        expect(w3.address!.equals(R.bob.address)).toBe(true);
        log(`  => the seller's record cannot survive a sale: it is wiped at LEG 1,`);
        log(`     i.e. the moment the name enters escrow, not when the buyer arrives.`);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('B3 · CANCEL costs the seller their records — a delisting is not a no-op', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        await R.alice.send({ to: r.item, value: MYTONWALLET.transfer,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.alice.address) }) });
        expect((await walletRecord(R, r.item)).address!.equals(R.alice.address)).toBe(true);

        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.sale.address) });
        const c = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg, body: ggCancelTransfer(R.alice.address) });
        expect(verdict(c, r.item).exit).toBe(0);
        const own = await ownership(R, r.nameHash, r.item);
        const w = await walletRecord(R, r.item);
        log(`list -> cancel: owner back to alice=${own.itemOwner!.equals(R.alice.address)}  `
            + `registry agrees=${own.agree}  wallet record = ${w.cell === null ? 'WIPED' : 'intact'}`);
        expect(own.itemOwner!.equals(R.alice.address)).toBe(true);
        expect(own.agree).toBe(true);
        expect(w.cell).toBeNull();
        log(`  => a round trip through a marketplace is two GENUINE owner changes,`);
        log(`     so the name stops resolving to the seller's wallet even though`);
        log(`     nothing was sold. Documented behaviour (R12-2), user-visible as`);
        log(`     "my domain stopped pointing at my wallet after I delisted".`);

        // a self-transfer, by contrast, keeps them — the R12-2 control
        await R.alice.send({ to: r.item, value: MYTONWALLET.transfer,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.alice.address) }) });
        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.alice.address) });
        const w2 = await walletRecord(R, r.item);
        log(`  control: a transfer to SELF keeps the record = ${w2.cell !== null}`);
        expect(w2.cell).not.toBeNull();
    }, 900_000);

    // -----------------------------------------------------------------------
    it('B4 · a buyer purchasing a name that is ALREADY IN GRACE gets days, not years — and nothing says so', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const expiry = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));
        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.sale.address) });

        R.bc.now = expiry + 80 * D;                    // 10 days of grace left
        const nftBefore = readNftData(await getStack(R.bc, r.item, 'get_nft_data'));
        const buy = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg,
            body: ggBuyTransfer(R.bob.address) });
        expect(verdict(buy, r.item).exit).toBe(0);
        const own = await ownership(R, r.nameHash, r.item);
        const nr = await getStack(R.bc, r.item, 'get_name_record');
        nr.readNumber(); nr.readBoolean();
        const inGrace = nr.readBoolean();
        const resolves = await walletRecord(R, r.item);

        log(`bought at expiry+80d: exit 0, owner -> bob, term ${own.itemExpiry} `
            + `(${((own.itemExpiry - R.bc.now!) / D).toFixed(0)} days IN THE PAST)`);
        log(`  get_nft_data.init still ${nftBefore.init}; isWithinGrace ${inGrace}; `
            + `dnsresolve still answers (record ${resolves.cell === null ? 'empty' : 'set'})`);
        log(`  the buyer has ${((expiry + GRACE - R.bc.now!) / D).toFixed(0)} days to renew before the name is public again`);
        expect(own.itemOwner!.equals(R.bob.address)).toBe(true);
        expect(own.itemExpiry).toBe(expiry);
        expect(inGrace).toBe(true);

        // and the renewal that saves them still works, from anyone
        const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
        const ren = await R.bob.send({ to: R.registrar, value: price + GRAM('0.5'),
            body: (await import('./_t27')).renewV2Body({ nameHash: r.nameHash, numYears: 1 }) });
        expect(verdict(ren, R.registrar).exit).toBe(0);
        const own2 = await ownership(R, r.nameHash, r.item);
        log(`  bob renews -> ${own2.regExpiry} (item ${own2.itemExpiry}); `
            + `extends from EXPIRY not from NOW, so he loses the ${((R.bc.now! - expiry) / D).toFixed(0)} elapsed days`);
        expect(own2.regExpiry).toBe(expiry + YEAR);
    }, 900_000);
});
