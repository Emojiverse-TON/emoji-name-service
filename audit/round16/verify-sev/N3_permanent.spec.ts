// R16-1/NFT part 3 — the one class of item with NO renewal to refill it:
// a PERMANENT single (MakePermanent, ~1,000 GRAM). If the fat-payload transfer
// is a real hazard anywhere, it is here.
import { describe, it, expect } from 'vitest';
import { beginCell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, GRAM, wire, balOf, item, exitOf, itemOwner, num, regNameHash,
    uriSuffixCell, attest, ATT_PURPOSE, adminMintBody, makePermanentBody, exitOrRefusal,
} from '../nft/_h';
import { legacyFees, g } from '../value/_lib';
import { transferBody } from '../../../wrappers/EmojiNft';
import { bigPayloadCells } from './_payload';

const DAY = 86400;

describe('R16-1/NFT — permanent single, the no-renewal case', () => {
    it('M. starve a permanent single, then try every repair', async () => {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        await wire(s);
        const holder = await s.bc.treasury('holder');
        const buyer = await s.bc.treasury('buyer');
        const name = '🦄', h = regNameHash(name), content = uriSuffixCell(name);
        // admin mints the single to the holder, holder buys permanence
        const mint = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: adminMintBody({
            nameHash: h, owner: holder.address, emojiCount: 1, numYears: 1, name, content,
            signature: attest(h, 1, content, s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n,
                              ATT_PURPOSE.adminMint) }) });
        expect(exitOrRefusal(mint, s.registrar)).toBe(0);
        const price = await num(s, s.registrar, 'permanentPrice');
        const perm = await holder.send({ to: s.registrar, value: price + GRAM('1'), body: makePermanentBody(h) });
        expect(exitOrRefusal(perm, s.registrar)).toBe(0);
        console.log(`[M] permanent? ${await num(s, s.registrar, 'isPermanent', [h])} (paid ${g(price)} GRAM)`);
        const itA = item(s, h);
        console.log(`[M] item balance before sale: ${g(await balOf(s, itA))}`);

        // the sale, with the fat payload
        const res = await holder.send({ to: itA, value: GRAM('0.21') + 1n,
            body: transferBody({ newOwner: buyer.address, responseDestination: holder.address,
                forwardTonAmount: 1n, forwardPayload: bigPayloadCells(250) }) });
        console.log(`[M] sale exit=${exitOf(res, itA)}; buyer's permanent item left with ${g(await balOf(s, itA))}`);
        console.log(`[M] there is NO renewal for a permanent name, so nothing refills this on its own`);

        // years pass with nobody touching it
        s.bc.now! += 3 * 365 * DAY;
        await s.bc.sendMessage(internal({ from: buyer.address, to: itA, value: 1n,
            body: beginCell().endCell(), bounce: false }));
        let st = await s.bc.getContract(itA);
        console.log(`[M] +3y: state=${st.accountState?.type} balance=${g(st.balance)}`);

        // repair A: anyone sends a plain top-up while still active
        await s.bc.sendMessage(internal({ from: buyer.address, to: itA, value: GRAM('0.05'),
            body: beginCell().endCell(), bounce: false }));
        st = await s.bc.getContract(itA);
        console.log(`[M] 0.05 top-up while ACTIVE -> state=${st.accountState?.type} balance=${g(st.balance)}`);
        const mv = await buyer.send({ to: itA, value: GRAM('0.21'),
            body: transferBody({ newOwner: holder.address, responseDestination: buyer.address,
                forwardTonAmount: 0n, forwardPayload: null }) });
        console.log(`[M] transfer after repair: exit=${exitOf(mv, itA)} owner=${await itemOwner(s, h).then(String).catch(() => 'threw')}`);

        // repair B: let it FREEZE, then try a top-up
        s.bc.now! += 60 * 365 * DAY;
        await s.bc.sendMessage(internal({ from: buyer.address, to: itA, value: 1n,
            body: beginCell().endCell(), bounce: false }));
        st = await s.bc.getContract(itA);
        console.log(`[M] +60y: state=${st.accountState?.type}`);
        await s.bc.sendMessage(internal({ from: buyer.address, to: itA, value: GRAM('50'),
            body: beginCell().endCell(), bounce: false }));
        st = await s.bc.getContract(itA);
        console.log(`[M] 50 GRAM top-up after FREEZE -> state=${st.accountState?.type} balance=${g(st.balance)}`);
        const mv2 = await buyer.send({ to: itA, value: GRAM('0.21'),
            body: transferBody({ newOwner: holder.address, responseDestination: buyer.address,
                forwardTonAmount: 0n, forwardPayload: null }) });
        console.log(`[M] transfer after post-freeze top-up: exit=${exitOf(mv2, itA)}`);
        console.log(`[M] registry isPermanent still ${await num(s, s.registrar, 'isPermanent', [h])}, `
            + `ownerOf ${await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any])
                  .then(x => x.stackReader.readAddress().toString().slice(0, 10)).catch(() => 'threw')}`);
    }, 600000);
});
