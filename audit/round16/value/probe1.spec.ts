// R16/value probe 1 — auction lifecycle boundaries and escrow accounting.
import { describe, it, expect } from 'vitest';
import { toNano, Address } from '@ton/core';
import {
    rig, exitTo, sentFromTo, bal, getInt, g, regNameHash, uriSuffixCell, ATT_PURPOSE,
    NOW0, YEAR, GRACE,
} from './_lib';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    withdrawFeesBody, setPartnerBody, renewV2Body, makePermanentBody,
    adminMintBody, commitBody, commitmentHash, revealBody,
} from '../../../wrappers/EmojiRegistrarV4';

const H24 = 86400;
const SINGLE = '🦄';

describe('R16/value probe 1', () => {
    it('A. baseline lifecycle + escrow ledger', async () => {
        const r = await rig({ fund: '5' });
        const bob = await r.bc.treasury('bob');
        const carol = await r.bc.treasury('carol');
        const h = regNameHash(SINGLE);

        const start = await r.admin.send({ to: r.reg, value: toNano('0.3'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: SINGLE, content: uriSuffixCell(SINGLE), signature: r.sig(SINGLE, 1, ATT_PURPOSE.startAuction) }) });
        expect(exitTo(start, r.reg)).toBe(0);

        console.log('free after start   ', g(await getInt(r.bc, r.reg, 'freeBalance')),
                    'bal', g(await bal(r.bc, r.reg)),
                    'escrow', g(await getInt(r.bc, r.reg, 'totalEscrowedBids')));

        const b1 = await bob.send({ to: r.reg, value: toNano('150'), body: placeBidBody(h) });
        expect(exitTo(b1, r.reg)).toBe(0);
        console.log('after bid1         ', 'bal', g(await bal(r.bc, r.reg)),
                    'escrow', g(await getInt(r.bc, r.reg, 'totalEscrowedBids')),
                    'free', g(await getInt(r.bc, r.reg, 'freeBalance')));

        // exact minNextBid accepted
        const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
        const b2 = await carol.send({ to: r.reg, value: need, body: placeBidBody(h) });
        expect(exitTo(b2, r.reg)).toBe(0);
        console.log('outbid refund to bob', g(sentFromTo(b2, r.reg, bob.address)), 'expected', g(toNano('150')));

        // self-outbid: carol raises herself
        const need2 = await getInt(r.bc, r.reg, 'minNextBid', [h]);
        const b3 = await carol.send({ to: r.reg, value: need2, body: placeBidBody(h) });
        expect(exitTo(b3, r.reg)).toBe(0);
        console.log('self-outbid refund ', g(sentFromTo(b3, r.reg, carol.address)), 'expected', g(need));

        // cancel with a bid -> 431
        const c = await r.admin.send({ to: r.reg, value: toNano('0.1'), body: cancelAuctionBody(h) });
        console.log('cancel after bid   ', exitTo(c, r.reg));

        const endsAt = Number(await getInt(r.bc, r.reg, 'auctionEndsAt', [h]));
        // settle one second early
        r.bc.now = endsAt - 1;
        const s0 = await carol.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
        console.log('settle endsAt-1    ', exitTo(s0, r.reg));
        r.bc.now = endsAt;
        const balBefore = await bal(r.bc, r.reg);
        const s1 = await carol.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
        console.log('settle endsAt      ', exitTo(s1, r.reg),
                    'bal', g(balBefore), '->', g(await bal(r.bc, r.reg)),
                    'escrow', g(await getInt(r.bc, r.reg, 'totalEscrowedBids')),
                    'free', g(await getInt(r.bc, r.reg, 'freeBalance')),
                    'revenue', g((await r.bc.runGetMethod(r.reg, 'traction')).stackReader.readBigNumber()));
        // settle twice
        const s2 = await carol.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
        console.log('settle twice       ', exitTo(s2, r.reg));
    });

    it('B. bid at the exact end boundary and anti-snipe extension', async () => {
        const r = await rig({ fund: '5' });
        const bob = await r.bc.treasury('bob');
        const carol = await r.bc.treasury('carol');
        const h = regNameHash(SINGLE);
        await r.admin.send({ to: r.reg, value: toNano('0.3'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: SINGLE, content: uriSuffixCell(SINGLE), signature: r.sig(SINGLE, 1, ATT_PURPOSE.startAuction) }) });
        await bob.send({ to: r.reg, value: toNano('150'), body: placeBidBody(h) });
        const e0 = Number(await getInt(r.bc, r.reg, 'auctionEndsAt', [h]));
        expect(e0).toBe(NOW0 + H24);

        // a bid one second before the close extends by exactly BID_EXTENSION
        r.bc.now = e0 - 1;
        const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
        await carol.send({ to: r.reg, value: need, body: placeBidBody(h) });
        const e1 = Number(await getInt(r.bc, r.reg, 'auctionEndsAt', [h]));
        console.log('extension          ', e0, '->', e1, 'delta', e1 - e0);

        // bid exactly AT the new close -> refused 430
        r.bc.now = e1;
        const need2 = await getInt(r.bc, r.reg, 'minNextBid', [h]);
        const late = await bob.send({ to: r.reg, value: need2, body: placeBidBody(h) });
        console.log('bid at endsAt      ', exitTo(late, r.reg), 'returned',
                    g(sentFromTo(late, r.reg, bob.address)), 'of', g(need2));
    });

    it('C. renew / makePermanent / adminMint / reveal against a live lot', async () => {
        const r = await rig({ fund: '5' });
        const bob = await r.bc.treasury('bob');
        const h = regNameHash(SINGLE);
        // admin-mint the single to bob for 1 year first, let it lapse past grace,
        // then list it for auction — the record survives with bob as owner.
        const am = await r.admin.send({ to: r.reg, value: toNano('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, owner: bob.address, name: SINGLE,
            content: uriSuffixCell(SINGLE), signature: r.sig(SINGLE, 1, ATT_PURPOSE.adminMint) }) });
        expect(exitTo(am, r.reg)).toBe(0);

        r.bc.now = NOW0 + YEAR + GRACE + 10;
        const sig2 = r.sig(SINGLE, 1, ATT_PURPOSE.startAuction);
        const st = await r.admin.send({ to: r.reg, value: toNano('0.3'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: SINGLE, content: uriSuffixCell(SINGLE), signature: sig2 }) });
        console.log('start on lapsed rec', exitTo(st, r.reg));

        const carol = await r.bc.treasury('carol');
        await carol.send({ to: r.reg, value: toNano('150'), body: placeBidBody(h) });

        // the lapsed owner tries to renew while the lot is live
        const rn = await bob.send({ to: r.reg, value: toNano('60'), body: renewV2Body({ nameHash: h, numYears: 1 }) });
        console.log('renew during lot   ', exitTo(rn, r.reg), 'refunded',
                    g(sentFromTo(rn, r.reg, bob.address)));
        // ...and to buy permanence
        const mp = await bob.send({ to: r.reg, value: toNano('1001'), body: makePermanentBody(h) });
        console.log('permanent during lot', exitTo(mp, r.reg), 'refunded',
                    g(sentFromTo(mp, r.reg, bob.address)));
        console.log('ownerOf still      ', (await r.bc.runGetMethod(r.reg, 'ownerOf', [{ type: 'int', value: h } as any])).stackReader.readAddress().toString() === bob.address.toString());
    });

    it('D. escrow vs freeBalance at scale, then WithdrawFees(free) then settle', async () => {
        const r = await rig({ fund: '5' });
        const names = ['🦄', '🐉', '🦋', '🐢', '🦊', '🐧', '🦁', '🐸'];
        const bidders: any[] = [];
        for (let i = 0; i < names.length; i++) bidders.push(await r.bc.treasury('bidder' + i));
        for (let i = 0; i < names.length; i++) {
            const n = names[i];
            await r.admin.send({ to: r.reg, value: toNano('0.3'), body: startAuctionBody({
                nameHash: regNameHash(n), emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
                name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });
        }
        // bid on the first half only
        for (let i = 0; i < 4; i++) {
            await bidders[i].send({ to: r.reg, value: toNano(String(150 + i)), body: placeBidBody(regNameHash(names[i])) });
        }
        const b = await bal(r.bc, r.reg);
        const esc = await getInt(r.bc, r.reg, 'totalEscrowedBids');
        const free = await getInt(r.bc, r.reg, 'freeBalance');
        console.log('8 lots / 4 bids: bal', g(b), 'escrow', g(esc), 'free', g(free),
                    'implied reserve', g(b - esc - free));
        expect(free).toBeLessThanOrEqual(b - esc);

        // admin drains everything free
        if (free > 0n) {
            const w = await r.admin.send({ to: r.reg, value: toNano('0.2'),
                body: withdrawFeesBody(free, r.admin.address) });
            console.log('withdraw free      ', exitTo(w, r.reg), 'sent', g(sentFromTo(w, r.reg, r.admin.address)));
        }
        console.log('post-withdraw bal  ', g(await bal(r.bc, r.reg)),
                    'free', g(await getInt(r.bc, r.reg, 'freeBalance')));

        // now settle every bid lot and confirm each winner gets their name and
        // nothing under-pays
        r.bc.now = NOW0 + H24;
        for (let i = 0; i < 4; i++) {
            const s = await bidders[i].send({ to: r.reg, value: toNano('0.05'),
                body: settleAuctionBody(regNameHash(names[i])) });
            const owner = (await r.bc.runGetMethod(r.reg, 'ownerOf',
                [{ type: 'int', value: regNameHash(names[i]) } as any])).stackReader.readAddress();
            console.log(`settle ${names[i]}`, exitTo(s, r.reg), owner.toString() === bidders[i].address.toString(),
                        'bal', g(await bal(r.bc, r.reg)), 'escrow', g(await getInt(r.bc, r.reg, 'totalEscrowedBids')));
        }
    });
});
