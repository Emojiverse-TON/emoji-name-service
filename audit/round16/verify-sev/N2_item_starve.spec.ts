// R16-1/NFT part 2 — starve the item for real and see what is lost.
// Forward-only clock (the sandbox refuses to rewind an account's clock).
import { describe, it, expect } from 'vitest';
import { beginCell } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, GRAM, register, wire, balOf, item, exitOf, itemOwner, regOwner, num,
} from '../nft/_h';
import { legacyFees, g } from '../value/_lib';
import { transferBody } from '../../../wrappers/EmojiNft';
import { renewV2Body } from '../../../wrappers/EmojiRegistrarV4';
import { bigPayloadCells } from './_payload';

const DAY = 86400;

describe('R16-1/NFT — starvation outcome', () => {
    it('K. seller hands the buyer a near-dead item; then the clock runs', async () => {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        await wire(s);
        const seller = await s.bc.treasury('seller');
        const buyer = await s.bc.treasury('buyer');
        const h = await register(s, '🦄🐉', 2, seller);
        const itA = item(s, h);
        console.log(`[K] item at mint: ${g(await balOf(s, itA))} (floor 0.05, ~23 years of rent)`);

        // ---- the sale: seller -> buyer, minimum value, fat forward_payload
        const res = await seller.send({ to: itA, value: GRAM('0.21') + 1n,
            body: transferBody({ newOwner: buyer.address, responseDestination: seller.address,
                forwardTonAmount: 1n, forwardPayload: bigPayloadCells(250) }) });
        console.log(`[K] transfer exit=${exitOf(res, itA)} owner now ${String(await itemOwner(s, h))}`);
        const thin = await balOf(s, itA);
        console.log(`[K] buyer's item balance after the sale: ${g(thin)}`);

        // ---- rent rate, measured forward
        s.bc.now! += 365 * DAY;
        await s.bc.sendMessage(internal({ from: buyer.address, to: itA, value: 1n,
            body: beginCell().endCell(), bounce: false }));
        const after1y = await balOf(s, itA);
        const yearly = thin + 1n - after1y;
        console.log(`[K] one year later: ${g(after1y)} (rent ${g(yearly)}/yr => the sale left `
            + `${(Number(thin) / Number(yearly) * 365).toFixed(0)} days of rent, vs ~23 years from a normal transfer)`);

        // ---- run it into the ground
        for (const yrs of [5, 20, 50]) {
            s.bc.now! += yrs * 365 * DAY;
            await s.bc.sendMessage(internal({ from: buyer.address, to: itA, value: 1n,
                body: beginCell().endCell(), bounce: false }));
            const st = await s.bc.getContract(itA);
            console.log(`[K] +${yrs}y: state=${st.accountState?.type} balance=${g(st.balance)}`);
        }
        const stF = await s.bc.getContract(itA);
        let getOk = 'ok'; try { await itemOwner(s, h); } catch (e: any) { getOk = 'THREW: ' + e.message; }
        console.log(`[K] final account state=${stF.accountState?.type}; get_nft_data ${getOk}`);
        console.log(`[K] registry still says owner=${await regOwner(s, h).then(a => a.toString().slice(0, 12)).catch(e => 'threw')}`);

        // ---- can the buyer still move it? can anyone repair it?
        const mv = await buyer.send({ to: itA, value: GRAM('0.21'),
            body: transferBody({ newOwner: seller.address, responseDestination: buyer.address,
                forwardTonAmount: 0n, forwardPayload: null }) });
        console.log(`[K] buyer transfer attempt: exit=${exitOf(mv, itA)} owner=${await itemOwner(s, h).then(String).catch(e => 'threw')}`);
    }, 600000);

    it('K2. does an ordinary annual renewal refill the item?', async () => {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        await wire(s);
        const seller = await s.bc.treasury('seller');
        const buyer = await s.bc.treasury('buyer');
        const h = await register(s, '🦄🐉', 2, seller);
        const itA = item(s, h);
        await seller.send({ to: itA, value: GRAM('0.21') + 1n,
            body: transferBody({ newOwner: buyer.address, responseDestination: seller.address,
                forwardTonAmount: 1n, forwardPayload: bigPayloadCells(250) }) });
        console.log(`[K2] after the fat-payload sale: ${g(await balOf(s, itA))}`);
        const price = await num(s, s.registrar, 'priceRenew', [2n, 1n]);
        await buyer.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        console.log(`[K2] after one RenewName: ${g(await balOf(s, itA))} (EXPIRY_VALUE tops the item up)`);
    }, 600000);
});
