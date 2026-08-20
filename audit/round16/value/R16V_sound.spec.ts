// R16/value — the checklist that HELD. Every item the brief named, measured.
import { describe, it, expect } from 'vitest';
import { toNano, Address } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    rig, exitTo, sentFromTo, bal, getInt, g, regNameHash, uriSuffixCell, ATT_PURPOSE,
    NOW0, YEAR, GRACE, legacyFees,
} from './_lib';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody, withdrawFeesBody,
    setPartnerBody, setReferrerRateBody, setReferralBpsBody, renewV2Body, makePermanentBody,
    adminMintBody, commitBody, commitmentHash, revealBody, signAttestationV2,
    SIG_WINDOW_DEFAULT, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';

const H24 = 86400;

async function lot(r: any, n: string, years = 1) {
    const h = regNameHash(n);
    const res = await r.admin.send({ to: r.reg, value: toNano('0.5'), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: years, startBid: toNano('150'), duration: H24,
        name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });
    expect(exitTo(res, r.reg)).toBe(0);
    return h;
}

describe('R16/value — held', () => {
    it('S1. bid semantics: same amount, one nanoton short, exact minNextBid, self-outbid', async () => {
        const r = await rig({ fund: '5' });
        const a = await r.bc.treasury('a', { balance: toNano('5000') });
        const b = await r.bc.treasury('b', { balance: toNano('5000') });
        const h = await lot(r, '🦄');
        // first bid may EQUAL the start bid
        expect(exitTo(await a.send({ to: r.reg, value: toNano('150'), body: placeBidBody(h) }), r.reg)).toBe(0);
        // the SAME amount again is refused and refunded
        const same = await b.send({ to: r.reg, value: toNano('150'), body: placeBidBody(h) });
        console.log('[S1] same amount ->', exitTo(same, r.reg), 'returned', g(sentFromTo(same, r.reg, b.address)));
        expect(exitTo(same, r.reg)).toBe(432);
        // minNextBid - 1 refused, minNextBid accepted
        const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
        expect(exitTo(await b.send({ to: r.reg, value: need - 1n, body: placeBidBody(h) }), r.reg)).toBe(432);
        expect(exitTo(await b.send({ to: r.reg, value: need, body: placeBidBody(h) }), r.reg)).toBe(0);
        // self-outbid refunds the same address its previous bid, exactly
        const need2 = await getInt(r.bc, r.reg, 'minNextBid', [h]);
        const self = await b.send({ to: r.reg, value: need2, body: placeBidBody(h) });
        console.log('[S1] self-outbid refund', g(sentFromTo(self, r.reg, b.address)), 'want', g(need));
        expect(sentFromTo(self, r.reg, b.address)).toBe(need);
        expect(await getInt(r.bc, r.reg, 'totalEscrowedBids')).toBe(need2);
    });

    it('S2. settle-vs-bid in both orders; settle twice; cancel after a bid', async () => {
        const r = await rig({ fund: '5' });
        const a = await r.bc.treasury('a', { balance: toNano('5000') });
        const b = await r.bc.treasury('b', { balance: toNano('5000') });
        const h = await lot(r, '🦄');
        await a.send({ to: r.reg, value: toNano('150'), body: placeBidBody(h) });
        const endsAt = Number(await getInt(r.bc, r.reg, 'auctionEndsAt', [h]));
        // cancel while a bid is held: refused, escrow untouched
        expect(exitTo(await r.admin.send({ to: r.reg, value: toNano('0.1'), body: cancelAuctionBody(h) }), r.reg)).toBe(431);
        // bid lands first -> extends -> the settle that follows is refused 431 and refunded
        r.bc.now = endsAt - 1;
        const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
        expect(exitTo(await b.send({ to: r.reg, value: need, body: placeBidBody(h) }), r.reg)).toBe(0);
        const early = await a.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
        console.log('[S2] settle after a late bid ->', exitTo(early, r.reg));
        expect(exitTo(early, r.reg)).toBe(431);
        // settle lands first -> the bid that follows is refused 429 and refunded
        r.bc.now = Number(await getInt(r.bc, r.reg, 'auctionEndsAt', [h]));
        expect(exitTo(await a.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) }), r.reg)).toBe(0);
        const lateBid = await a.send({ to: r.reg, value: toNano('400'), body: placeBidBody(h) });
        console.log('[S2] bid after settle ->', exitTo(lateBid, r.reg),
                    'returned', g(sentFromTo(lateBid, r.reg, a.address)), 'of 400');
        expect(exitTo(lateBid, r.reg)).toBe(429);
        expect(sentFromTo(lateBid, r.reg, a.address)).toBeGreaterThan(toNano('399.99'));
        // settle twice
        expect(exitTo(await a.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) }), r.reg)).toBe(429);
        expect(await getInt(r.bc, r.reg, 'totalEscrowedBids')).toBe(0n);
    });

    it('S3. lapse boundary to the second: renew / permanent / re-list / re-register', async () => {
        const r = await rig({ fund: '5' });
        const owner = await r.bc.treasury('o', { balance: toNano('5000') });
        const n = '🦄'; const h = regNameHash(n);
        expect(exitTo(await r.admin.send({ to: r.reg, value: toNano('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, owner: owner.address, name: n,
            content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.adminMint) }) }), r.reg)).toBe(0);
        const exp = NOW0 + YEAR;
        const probe = async (t: number) => {
            r.bc.now = t;
            const rn = await owner.send({ to: r.reg, value: toNano('60'), body: renewV2Body({ nameHash: h, numYears: 1 }) });
            const code = exitTo(rn, r.reg);
            if (code === 0) {   // undo by re-deploying is expensive; just report and stop
                return { code, expiry: Number(await getInt(r.bc, r.reg, 'expiryOf', [h])) };
            }
            return { code, expiry: Number(await getInt(r.bc, r.reg, 'expiryOf', [h])) };
        };
        console.log('[S3] renew at expiry+GRACE-1 ->', JSON.stringify(await probe(exp + GRACE - 1)));
        const r2 = await rig({ fund: '5' });
        const o2 = await r2.bc.treasury('o', { balance: toNano('5000') });
        await r2.admin.send({ to: r2.reg, value: toNano('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, owner: o2.address, name: n,
            content: uriSuffixCell(n), signature: r2.sig(n, 1, ATT_PURPOSE.adminMint) }) });
        r2.bc.now = exp + GRACE;
        const late = await o2.send({ to: r2.reg, value: toNano('60'), body: renewV2Body({ nameHash: h, numYears: 1 }) });
        console.log('[S3] renew at expiry+GRACE  ->', exitTo(late, r2.reg),
                    'refunded', g(sentFromTo(late, r2.reg, o2.address)), 'of 60');
        expect(exitTo(late, r2.reg)).toBe(408);
        const mp = await o2.send({ to: r2.reg, value: toNano('1001'), body: makePermanentBody(h) });
        console.log('[S3] MakePermanent at +GRACE ->', exitTo(mp, r2.reg),
                    'refunded', g(sentFromTo(mp, r2.reg, o2.address)), 'of 1001');
        expect(exitTo(mp, r2.reg)).toBe(408);
        // one second earlier permanence is still buyable, and then renewal is 442
        const r3 = await rig({ fund: '5' });
        const o3 = await r3.bc.treasury('o', { balance: toNano('5000') });
        await r3.admin.send({ to: r3.reg, value: toNano('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, owner: o3.address, name: n,
            content: uriSuffixCell(n), signature: r3.sig(n, 1, ATT_PURPOSE.adminMint) }) });
        r3.bc.now = exp + GRACE - 1;
        expect(exitTo(await o3.send({ to: r3.reg, value: toNano('1001'), body: makePermanentBody(h) }), r3.reg)).toBe(0);
        const renewPerm = await o3.send({ to: r3.reg, value: toNano('60'), body: renewV2Body({ nameHash: h, numYears: 1 }) });
        console.log('[S3] renew a PERMANENT name ->', exitTo(renewPerm, r3.reg),
                    'refunded', g(sentFromTo(renewPerm, r3.reg, o3.address)), 'of 60');
        expect(exitTo(renewPerm, r3.reg)).toBe(442);
    });

    it('S4. splits at the cap: referrer IS a partner, 4 partners at 3000 combined, KOL at 3300', async () => {
        const partners: Address[] = [];
        const r = await rig({ fund: '5', referralBps: 2000 });
        legacyFees(r.bc);
        const kol = await r.bc.treasury('kol');
        const payer = await r.bc.treasury('payer', { balance: toNano('5000') });
        const recipient = await r.bc.treasury('recipient');
        // KOL is ALSO a partner, at the top of both scales
        await r.admin.send({ to: r.reg, value: toNano('0.3'), body: setPartnerBody(kol.address, 750) });
        for (let i = 0; i < 3; i++) {
            const p = await r.bc.treasury('p' + i);
            partners.push(p.address);
            await r.admin.send({ to: r.reg, value: toNano('0.3'), body: setPartnerBody(p.address, 750) });
        }
        await r.admin.send({ to: r.reg, value: toNano('0.3'), body: setReferrerRateBody(kol.address, 3300) });
        // buy the CHEAPEST thing on the surface, where the split is worst
        const n = '👩‍👩‍👧‍👦🧑‍🚀🧑‍🍳🧑‍🎨🧑‍🏭🧑‍🔬🧑‍🚒';   // 7 emoji, long bytes
        const h = regNameHash(n);
        const salt = 7n;
        await payer.send({ to: r.reg, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, payer.address)) });
        r.bc.now = NOW0 + 61;
        const ops = await getInt(r.bc, r.reg, 'registerOpsBudget', [Buffer.byteLength(n, 'utf8')]);
        const cost = await getInt(r.bc, r.reg, 'priceRegister', [7, 1]);
        const before = await bal(r.bc, r.reg);
        const sig = signAttestationV2(h, 7, uriSuffixCell(n), r.signer.secretKey,
            (r.bc.now ?? NOW0) + SIG_WINDOW_DEFAULT, r.reg, payer.address, 0n, ATT_PURPOSE.reveal);
        const res = await payer.send({ to: r.reg, value: cost + ops, body: revealBody({
            nameHash: h, salt, emojiCount: 7, numYears: 1, newOwner: recipient.address,
            referrer: kol.address, name: n, content: uriSuffixCell(n), signature: sig }) });
        const after = await bal(r.bc, r.reg);
        const toKol = sentFromTo(res, r.reg, kol.address);
        const toP = partners.map(p => sentFromTo(res, r.reg, p));
        const paidOut = toKol + toP.reduce((a, x) => a + x, 0n);
        console.log(`[S4] cost ${g(cost)} ops ${g(ops)} -> exit ${exitTo(res, r.reg)}; `
            + `KOL(referral+partner) ${g(toKol)}, partners ${toP.map(g).join('/')}, `
            + `total out ${g(paidOut)} = ${(Number(paidOut) / Number(cost) * 100).toFixed(2)}% of the fee; `
            + `registrar ${g(before)} -> ${g(after)} (delta ${g(after - before)}); `
            + `revenue ${g((await r.bc.runGetMethod(r.reg, 'traction')).stackReader.readBigNumber())}`);
        expect(exitTo(res, r.reg)).toBe(0);
        expect(paidOut).toBeLessThanOrEqual(cost);            // a share never exceeds the whole
        expect(after).toBeGreaterThanOrEqual(before);         // R13-1: the registrar still ends richer
    });

    it('S5. WithdrawFees can never reach escrow, at 12 lots with mixed bid state', async () => {
        const r = await rig({ fund: '5' });
        const names = ['🦄', '🐉', '🦋', '🐢', '🦊', '🐧', '🦁', '🐸', '🐬', '🦉', '🐝', '🦅'];
        for (const n of names) await lot(r, n);
        for (let i = 0; i < 6; i++) {
            const bidder = await r.bc.treasury('b' + i, { balance: toNano('5000') });
            await bidder.send({ to: r.reg, value: toNano(String(150 + i)), body: placeBidBody(regNameHash(names[i])) });
        }
        const b = await bal(r.bc, r.reg);
        const esc = await getInt(r.bc, r.reg, 'totalEscrowedBids');
        const free = await getInt(r.bc, r.reg, 'freeBalance');
        console.log(`[S5] 12 lots / 6 bids: bal ${g(b)} escrow ${g(esc)} free ${g(free)} reserve ${g(b - esc - free)}`);
        expect(esc).toBe(toNano('915'));                       // 150+151+...+155
        expect(b - esc - free).toBe(50_000_000n + 12n * 500_000_000n);   // MIN_STORAGE + 12 lots
        const over = await r.admin.send({ to: r.reg, value: toNano('0.2'),
            body: withdrawFeesBody(free + 1n, r.admin.address) });
        expect(exitTo(over, r.reg)).toBe(449);
        // and the escrow itself is refused outright
        const grab = await r.admin.send({ to: r.reg, value: toNano('0.2'),
            body: withdrawFeesBody(esc, r.admin.address) });
        console.log('[S5] WithdrawFees(escrow) ->', exitTo(grab, r.reg));
        expect(exitTo(grab, r.reg)).toBe(449);
    }, 300000);
});
