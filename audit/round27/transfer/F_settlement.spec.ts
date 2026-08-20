// =============================================================================
// R27-F · WHO PAYS FOR THE 410. Settlement is not atomic on TON, so a refusal
//         at the item lands AFTER the money has already moved.
// =============================================================================
//
// A TON fix-price sale settles in ONE transaction of the sale contract:
//
//     buyer --pay--> sale        (transaction S)
//        S emits, in its action phase:
//            -> seller     full_price - fees        (irreversible on arrival)
//            -> royalty / marketplace               (irreversible on arrival)
//            -> item       transfer(new_owner=buyer, mode 128)
//
// The item's refusal is a SEPARATE, LATER transaction. Nothing in TON can undo
// the first two messages once they land, so a transfer the item refuses does
// not "fail the sale" — it completes the payment leg and drops the delivery
// leg. This file measures that sequencing rather than asserting it, using a
// treasury to play the sale contract's action phase message for message.
//
// It is deliberately NOT a claim about GetGems' bytecode. It is a claim about
// the shape every TON escrow must have, because there is no atomic
// cross-contract transaction to have instead.
import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import {
    rig, Rig, register, ownership, getInt, getStack, verdict, backTo, allOuts,
    ggBuyTransfer, ggCancelTransfer, tkTransfer, TONKEEPER, MYTONWALLET, GETGEMS,
    GRAM, YEAR, GRACE, g, log, transferBody, readNftData,
} from './_t27';

const NAME = '\u{1F680}\u{1F319}';
const UNITS = 2;
const D = 86400;
const PRICE = GRAM('500');          // a plausible hammer price for a 2-emoji name

describe('R27-F · settlement across the 410', () => {
    it('F1 · the buyer pays, the seller is paid, and the NFT does not move', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const expiry = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));
        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.sale.address) });

        // The listing sits. Clock crosses expiry + grace.
        R.bc.now = expiry + GRACE + 3 * D;

        const aliceBefore = (await R.bc.getContract(R.alice.address)).balance;
        const bobBefore = (await R.bc.getContract(R.bob.address)).balance;

        // (1) the buyer pays the sale contract
        await R.bob.send({ to: R.sale.address, value: PRICE + GETGEMS.saleLeg,
            body: beginCell().storeUint(0, 32).endCell() });
        // (2) the sale contract's action phase, message for message:
        //     the seller payout ...
        await R.sale.send({ to: R.alice.address, value: PRICE * 95n / 100n,
            body: beginCell().endCell() });
        //     ... and the delivery
        const deliver = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg,
            body: ggBuyTransfer(R.bob.address) });

        const aliceAfter = (await R.bc.getContract(R.alice.address)).balance;
        const bobAfter = (await R.bc.getContract(R.bob.address)).balance;
        const own = await ownership(R, r.nameHash, r.item);

        log('');
        log(`  hammer price ${g(PRICE)}`);
        log(`  delivery leg -> exit ${verdict(deliver, r.item).exit}   (410 ERR_EXPIRED)`);
        log(`  buyer  balance ${g(bobBefore)} -> ${g(bobAfter)}   (${g(bobAfter - bobBefore)})`);
        log(`  seller balance ${g(aliceBefore)} -> ${g(aliceAfter)}   (+${g(aliceAfter - aliceBefore)})`);
        log(`  NFT owner: ${own.itemOwner!.equals(R.sale.address) ? 'STILL THE SALE CONTRACT' : 'moved'}`);
        expect(verdict(deliver, r.item).exit).toBe(410);
        expect(own.itemOwner!.equals(R.sale.address)).toBe(true);
        expect(bobAfter).toBeLessThan(bobBefore - PRICE);      // the buyer paid
        expect(aliceAfter).toBeGreaterThan(aliceBefore);       // the seller was paid
        log('');
        log('  => the buyer is out the whole hammer price and holds nothing. The');
        log('     seller keeps the money. The NFT is stranded in a sale contract');
        log('     that (in every v3-shaped escrow) has already marked itself');
        log('     complete, so its own cancel path is closed too.');
        log('  => this is the SAME 410 as R27-A, but the loser is the BUYER, not');
        log('     the seller, and the amount is the sale price rather than the');
        log('     registration fee.');
    }, 900_000);

    it('F2 · one day earlier the identical sequence settles perfectly', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const expiry = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));
        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.sale.address) });
        R.bc.now = expiry + GRACE - D;                 // ONE DAY before the wall

        await R.bob.send({ to: R.sale.address, value: PRICE + GETGEMS.saleLeg,
            body: beginCell().storeUint(0, 32).endCell() });
        await R.sale.send({ to: R.alice.address, value: PRICE * 95n / 100n, body: beginCell().endCell() });
        const deliver = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg,
            body: ggBuyTransfer(R.bob.address) });
        const own = await ownership(R, r.nameHash, r.item);
        log(`  at grace-1d: delivery exit ${verdict(deliver, r.item).exit}, owner -> `
            + `${own.itemOwner!.equals(R.bob.address) ? 'BOB' : 'sale'}, registry agrees ${own.agree}`);
        log(`  the buyer receives a name with ${((own.itemExpiry + GRACE - R.bc.now!) / D).toFixed(0)} days `
            + `before it is public again, and nothing in the sale told them so.`);
        expect(verdict(deliver, r.item).exit).toBe(0);
        expect(own.itemOwner!.equals(R.bob.address)).toBe(true);
    }, 900_000);

    it('F3 · transfer destinations a real flow produces: fresh wallet, contract, self', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const fresh = Address.parse(
            '0:' + Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff)).toString('hex'));
        const base = R.bc.snapshot();
        log('');
        log('  destination                          exit   owner moved   registry agrees   forward delivered');
        for (const [label, dest] of [
            ['a FRESH uninitialised wallet       ', fresh],
            ['the marketplace escrow (a contract)', R.sale.address],
            ['the COLLECTION address             ', R.collection],
            ['the REGISTRAR address              ', R.registrar],
            ['the ITEM ITSELF                    ', r.item],
        ] as [string, Address][]) {
            await R.bc.loadFrom(base);
            const res = await R.alice.send({ to: r.item, value: MYTONWALLET.transfer,
                body: transferBody({ newOwner: dest, responseDestination: R.alice.address,
                                     forwardTonAmount: 1n,
                                     forwardPayload: beginCell().storeUint(0xfeed, 32).endCell() }) });
            const v = verdict(res, r.item);
            const own = await ownership(R, r.nameHash, r.item);
            const fwd = allOuts(res).some(o => o.op === 0x05138d91 && o.dest === dest.toString());
            log(`  ${label} ${String(v.exit).padEnd(6)} ${String(own.itemOwner!.equals(dest)).padEnd(13)} `
                + `${String(own.agree).padEnd(17)} ${fwd}`);
            expect(own.agree).toBe(true);
        }
        log('');
        log('  a transfer to the collection / registrar / item is a fat-finger the');
        log('  item accepts (TEP-62 has no destination whitelist) and it is');
        log('  UNRECOVERABLE — none of those three contracts can send an');
        log('  AskTransfer. Same as every TON NFT; noted, not a finding.');
    }, 900_000);
});
