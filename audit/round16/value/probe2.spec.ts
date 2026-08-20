// R16/value probe 2 — outbid-refund destination workchain, settle under the
// worst legal config at mainnet fees, and startBid extremes.
import { describe, it, expect } from 'vitest';
import { toNano, Address, beginCell, internal as _i } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    rig, exitTo, sentFromTo, bal, getInt, g, regNameHash, uriSuffixCell, ATT_PURPOSE,
    NOW0, legacyFees, txsTo,
} from './_lib';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, setPartnerBody,
} from '../../../wrappers/EmojiRegistrarV4';

const H24 = 86400;

function phase(res: any, addr: Address) {
    const txs = txsTo(res, addr);
    const t = txs[txs.length - 1];
    if (!t) return undefined;
    const d: any = t.description;
    return {
        exit: d?.computePhase?.exitCode,
        gas: d?.computePhase?.gasUsed?.toString(),
        actionSuccess: d?.actionPhase?.success,
        skipped: d?.actionPhase?.skippedActions,
        totalFwd: d?.actionPhase?.totalFwdFees?.toString(),
        totalAction: d?.actionPhase?.totalActionFees?.toString(),
    };
}

describe('R16/value probe 2', () => {
    it('A. outbid refund to a MASTERCHAIN bidder — who pays the forward fee?', async () => {
        for (const label of ['basechain', 'masterchain'] as const) {
            const r = await rig({ fund: '5' });
            legacyFees(r.bc);
            const n = '🦄';
            const h = regNameHash(n);
            await r.admin.send({ to: r.reg, value: toNano('0.5'), body: startAuctionBody({
                nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
                name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });

            // first bidder: either a basechain treasury or a raw masterchain address
            const leader = label === 'basechain'
                ? (await r.bc.treasury('leader')).address
                : new Address(-1, Buffer.alloc(32, 0xCD));
            await r.bc.sendMessage(internal({ from: leader, to: r.reg, value: toNano('150'),
                body: placeBidBody(h) }));

            const before = await bal(r.bc, r.reg);
            const raiser = await r.bc.treasury('raiser');
            const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
            const res = await raiser.send({ to: r.reg, value: need, body: placeBidBody(h) });
            const after = await bal(r.bc, r.reg);
            const refunded = sentFromTo(res, r.reg, leader);
            // contract's own cost = what it had + what came in - what it has - what it paid out
            const ownCost = before + need - after - refunded;
            console.log(`[A ${label}] refund ${g(refunded)} (want ${g(toNano('150'))}) `
                      + `contract own cost ${g(ownCost)} `
                      + `phase ${JSON.stringify(phase(res, r.reg))}`);
            expect(exitTo(res, r.reg)).toBe(0);
            expect(refunded).toBe(toNano('150'));
        }
    });

    it('B. settle at mainnet fees, 4 partners at the cap, minimum 0.05 value', async () => {
        const r = await rig({ fund: '5' });
        const pA = await r.bc.treasury('pa'); const pB = await r.bc.treasury('pb');
        const pC = await r.bc.treasury('pc'); const pD = await r.bc.treasury('pd');
        for (const [p, bps] of [[pA, 750], [pB, 750], [pC, 750], [pD, 750]] as const) {
            const x = await r.admin.send({ to: r.reg, value: toNano('0.2'),
                body: setPartnerBody(p.address, bps) });
            expect(exitTo(x, r.reg)).toBe(0);
        }
        legacyFees(r.bc);
        const n = '🦄'; const h = regNameHash(n);
        await r.admin.send({ to: r.reg, value: toNano('0.5'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });
        const bidder = await r.bc.treasury('bidder');
        await bidder.send({ to: r.reg, value: toNano('150'), body: placeBidBody(h) });
        r.bc.now = NOW0 + H24;
        const before = await bal(r.bc, r.reg);
        const settler = await r.bc.treasury('settler');
        const res = await settler.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
        const after = await bal(r.bc, r.reg);
        console.log('[B] settle', JSON.stringify(phase(res, r.reg)),
            'bal', g(before), '->', g(after),
            'partners got', [pA, pB, pC, pD].map(p => g(sentFromTo(res, r.reg, p.address))).join('/'),
            'revenue', g((await r.bc.runGetMethod(r.reg, 'traction')).stackReader.readBigNumber()));
        expect(exitTo(res, r.reg)).toBe(0);
    });

    it('C. startBid extremes: how large a lot can be listed and still be bid on', async () => {
        const r = await rig({ fund: '5' });
        const n = '🦄'; const h = regNameHash(n);
        // 15-byte coins value — legal on the wire, unpayable in practice
        const huge = (1n << 119n);
        const res = await r.admin.send({ to: r.reg, value: toNano('0.5'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: huge, duration: H24,
            name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });
        console.log('[C] startBid 2^119 exit', exitTo(res, r.reg),
                    'minNextBid', (await getInt(r.bc, r.reg, 'minNextBid', [h])).toString());

        // now the realistic ceiling: a lot whose stored value is as wide as it can be
        const r2 = await rig({ fund: '5' });
        const whale = await r2.bc.treasury('whale', { balance: toNano('9000000000') });
        const bidAmt = toNano('5000000000');   // 5e9 TON — above real supply, 8-byte coins
        const s2 = await r2.admin.send({ to: r2.reg, value: toNano('0.5'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: bidAmt, duration: H24,
            name: n, content: uriSuffixCell(n), signature: r2.sig(n, 1, ATT_PURPOSE.startAuction) }) });
        console.log('[C] startBid 5e9 TON exit', exitTo(s2, r2.reg));
        const b = await whale.send({ to: r2.reg, value: bidAmt, body: placeBidBody(h) });
        console.log('[C] whale bid exit', exitTo(b, r2.reg),
                    'phase', JSON.stringify(phase(b, r2.reg)),
                    'escrow', g(await getInt(r2.bc, r2.reg, 'totalEscrowedBids')));
    });
});
