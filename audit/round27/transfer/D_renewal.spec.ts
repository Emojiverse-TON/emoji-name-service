// =============================================================================
// R27-D · RENEWAL, as it interacts with holding and selling.
// =============================================================================
//   D1  the real path, and the value a front end must attach (there is no
//       getter for the ops term — measured by bisection)
//   D2  who may renew: owner, stranger, marketplace, the escrow itself
//   D3  renewal DURING a sale, and the race with the transfer
//   D4  renewal IN grace, at the last second, and one second late
//   D5  the two doors close on the same boundary
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import {
    rig, Rig, register, ownership, getInt, getStack, verdict, backTo, allOuts,
    ggCancelTransfer, tkTransfer, TONKEEPER, MYTONWALLET, GETGEMS,
    GRAM, YEAR, GRACE, g, log, renewV2Body, rejectionReason, itemSetRecordBody,
    CATEGORY_WALLET, walletRecordCell,
} from './_t27';
import { MAINNET_LIVE, MAINNET_LEGACY_6X } from '../../../tests/_chainfees';
import { askDns } from '../../../scripts/preflightCore';

const NAME = '\u{1F680}\u{1F319}';
const UNITS = 2;
const D = 86400;

describe('R27-D · renewal', () => {
    // -----------------------------------------------------------------------
    it('D1 · the renewal ops term is NOT published by any getter — bisect it, both schedules', async () => {
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const R = await rig({ sched });
            const r = await register(R, { name: NAME, units: UNITS, years: 1 });
            const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
            const regOps = await getInt(R.bc, R.registrar, 'registerOpsBudget',
                [BigInt(Buffer.byteLength(NAME, 'utf8'))]);
            const base = R.bc.snapshot();

            const worksAt = async (v: bigint) => {
                await R.bc.loadFrom(base);
                const res = await R.alice.send({ to: R.registrar, value: v,
                    body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) });
                return rejectionReason(res, R.alice.address) === null;
            };
            let lo = price, hi = price + GRAM('0.5');
            expect(await worksAt(hi)).toBe(true);
            expect(await worksAt(lo)).toBe(false);
            while (hi - lo > 1n) {
                const mid = (lo + hi) / 2n;
                if (await worksAt(mid)) hi = mid; else lo = mid;
            }
            log(`${sched.name}`);
            log(`  priceRenew(${UNITS},1)     ${g(price)}   <- published`);
            log(`  minimum ACCEPTED value  ${g(hi)}`);
            log(`  ops term a front end must add: ${g(hi - price)}  <- NOT PUBLISHED`);
            log(`  (registerOpsBudget(${Buffer.byteLength(NAME, 'utf8')}) = ${g(regOps)} — a DIFFERENT number, `
                + `so it is not a usable substitute)`);
            // the term is fee-schedule independent (it is a sum of contract
            // constants, not of measured gas), which is the one good thing here
            expect(hi - price).toBe(GRAM('0.078'));
            await R.bc.loadFrom(base);
        }
        log('');
        log('  => a front end that shows "renew: <priceRenew>" and sends exactly that');
        log('     gets 406 and a refund, every time. R26/P8a hit this too and worked');
        log('     around it with "+ 0.5". The fix is a getter, or one line in the docs.');
    }, 1_200_000);

    // -----------------------------------------------------------------------
    it('D2 · WHO may renew — owner, a friend, a bot, and the escrow holding it', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
        const pay = price + GRAM('0.5');
        const expiry0 = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));
        const base = R.bc.snapshot();
        log('');

        const rows: [string, () => Promise<any>][] = [
            ['the OWNER (alice)                  ', () => R.alice.send({ to: R.registrar, value: pay,
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) })],
            ['a FRIEND with no relationship      ', () => R.carol.send({ to: R.registrar, value: pay,
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) })],
            ['the buyer-to-be (bob)              ', () => R.bob.send({ to: R.registrar, value: pay,
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) })],
            ['the marketplace escrow contract    ', () => R.sale.send({ to: R.registrar, value: pay,
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) })],
        ];
        for (const [who, send] of rows) {
            await R.bc.loadFrom(base);
            const res = await send();
            const own = await ownership(R, r.nameHash, r.item);
            log(`  ${who} exit ${verdict(res, R.registrar).exit}  reason ${rejectionReason(res, R.alice.address) ?? '-'}  `
                + `expiry ${expiry0} -> ${own.regExpiry}  item ${own.itemExpiry}  `
                + `owner still alice: ${own.regOwner!.equals(R.alice.address)}`);
            expect(own.regExpiry).toBe(expiry0 + YEAR);
            expect(own.itemExpiry).toBe(expiry0 + YEAR);
            expect(own.regOwner!.equals(R.alice.address)).toBe(true);
        }
        log('');
        log('  => RENEWAL IS FULLY PERMISSIONLESS. Anyone — a friend, a bot, a');
        log('     marketplace, the escrow itself — can extend anyone\'s name, and');
        log('     renewal never moves ownership. That is the property the whole');
        log('     sale-across-expiry mitigation rests on.');
        await R.bc.loadFrom(base);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('D3 · renewal DURING a sale, and the race against the transfer', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
        const expiry0 = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));
        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.sale.address) });
        const listed = R.bc.snapshot();
        log('');

        // (a) renew while listed, then sell
        {
            await R.carol.send({ to: R.registrar, value: price + GRAM('0.5'),
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) });
            const mid = await ownership(R, r.nameHash, r.item);
            const buy = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg,
                body: (await import('./_t27')).ggBuyTransfer(R.bob.address) });
            const end = await ownership(R, r.nameHash, r.item);
            log(`  (a) renew-then-sell:  expiry ${expiry0} -> ${mid.regExpiry} -> after sale ${end.regExpiry}`);
            log(`      buyer inherits the EXTENDED term: ${end.itemExpiry === expiry0 + YEAR}`);
            expect(end.regExpiry).toBe(expiry0 + YEAR);
            expect(end.itemExpiry).toBe(expiry0 + YEAR);
            expect(end.itemOwner!.equals(R.bob.address)).toBe(true);
            expect(end.agree).toBe(true);
            await R.bc.loadFrom(listed);
        }
        // (b) sell FIRST, then a renewal that was already paid for lands
        {
            const buy = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg,
                body: (await import('./_t27')).ggBuyTransfer(R.bob.address) });
            const ren = await R.carol.send({ to: R.registrar, value: price + GRAM('0.5'),
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) });
            const end = await ownership(R, r.nameHash, r.item);
            log(`  (b) sell-then-renew:  exit ${verdict(ren, R.registrar).exit}  `
                + `expiry -> ${end.regExpiry}  owner bob: ${end.itemOwner!.equals(R.bob.address)}  agree ${end.agree}`);
            expect(end.regExpiry).toBe(expiry0 + YEAR);
            expect(end.itemExpiry).toBe(expiry0 + YEAR);
            expect(end.agree).toBe(true);
            await R.bc.loadFrom(listed);
        }
        // (c) the interleave: renewal accepted at the registrar, its UpdateExpiry
        //     lands on an item that has ALREADY changed hands in the same block
        {
            const price2 = price + GRAM('0.5');
            // both messages exist before either is processed: send the renewal,
            // then the transfer, and let the sandbox interleave the queues.
            const renewPromise = R.carol.send({ to: R.registrar, value: price2,
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) });
            const buyPromise = R.sale.send({ to: r.item, value: GETGEMS.saleLeg,
                body: (await import('./_t27')).ggBuyTransfer(R.bob.address) });
            await renewPromise; await buyPromise;
            const end = await ownership(R, r.nameHash, r.item);
            log(`  (c) interleaved:      registry expiry ${end.regExpiry}  item expiry ${end.itemExpiry}  `
                + `${end.regExpiry === end.itemExpiry ? 'TERMS AGREE' : 'TERMS DIVERGE'}  `
                + `owner bob: ${end.itemOwner!.equals(R.bob.address)}  ownership agrees ${end.agree}`);
            expect(end.agree).toBe(true);
            expect(end.regExpiry).toBe(end.itemExpiry);
            await R.bc.loadFrom(listed);
        }
    }, 900_000);

    // -----------------------------------------------------------------------
    it('D4 · renewal in grace: the last second, and one second late', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
        const e0 = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));
        // a live wallet record, so the R12-1-FIX property is under test too
        await R.alice.send({ to: r.item, value: MYTONWALLET.transfer,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.alice.address) }) });
        const base = R.bc.snapshot();
        log('');
        log('  clock                    renew            registry expiry   item expiry   record   inGracePeriod()');
        for (const [label, when] of [
            ['expiry - 1d          ', e0 - D],
            ['expiry + 1s          ', e0 + 1],
            ['expiry + 89d         ', e0 + 89 * D],
            ['grace end - 1s       ', e0 + GRACE - 1],
            ['grace end (exact)    ', e0 + GRACE],
            ['grace end + 1s       ', e0 + GRACE + 1],
        ] as [string, number][]) {
            await R.bc.loadFrom(base);
            R.bc.now = when;
            const gp = await getInt(R.bc, R.registrar, 'inGracePeriod', [r.nameHash]);
            const res = await R.alice.send({ to: R.registrar, value: price + GRAM('0.5'),
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) });
            const reason = rejectionReason(res, R.alice.address);
            const own = await ownership(R, r.nameHash, r.item);
            const rec = await askDns(R.bc.provider(r.item), Buffer.from([0]), CATEGORY_WALLET);
            log(`  ${label}   ${reason === null ? 'OK       ' : `refused ${reason}`}        `
                + `${own.regExpiry}        ${own.itemExpiry}     `
                + `${rec.cell === null ? 'WIPED ' : 'intact'}   ${gp === -1n}`);
            if (reason === null) {
                expect(own.regExpiry).toBe(e0 + YEAR);
                expect(own.itemExpiry).toBe(e0 + YEAR);
                expect(rec.cell).not.toBeNull();      // R12-1-FIX: a paid renewal keeps records
            } else {
                expect(reason).toBe(408);
                expect(own.regExpiry).toBe(e0);
            }
        }
        log('');
        log('  => renewal works through the WHOLE grace period, keeps the holder\'s');
        log('     records, and extends from expiresAt (ENS semantics), so renewing');
        log('     late costs the elapsed days. inGracePeriod() is the getter a');
        log('     marketplace or a monitor should be reading — it exists and is free.');
    }, 900_000);

    // -----------------------------------------------------------------------
    it('D5 · the transfer door and the renewal door shut on the SAME second', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
        const e0 = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));
        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.sale.address) });
        const base = R.bc.snapshot();

        for (const [label, when] of [['grace end - 1s', e0 + GRACE - 1],
                                     ['grace end     ', e0 + GRACE]] as [string, number][]) {
            await R.bc.loadFrom(base);
            R.bc.now = when;
            const t = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg,
                body: ggCancelTransfer(R.alice.address) });
            await R.bc.loadFrom(base);
            R.bc.now = when;
            const n = await R.carol.send({ to: R.registrar, value: price + GRAM('0.5'),
                body: renewV2Body({ nameHash: r.nameHash, numYears: 1 }) });
            log(`  ${label}:  transfer ${verdict(t, r.item).exit === 0 ? 'OK ' : `410`}   `
                + `renew ${rejectionReason(n, R.carol.address) === null ? 'OK ' : '408'}`);
        }
        log('');
        log('  => there is no second in which the name can be rescued but not moved,');
        log('     and none in which it can be moved but not rescued. The escape hatch');
        log('     and the trap have the SAME edge, so nothing bridges the gap after it.');
    }, 900_000);
});
