// R16/value — FINDING R16V-1.
//
// F-11 (referrer) and R7-17 (partner) established this project's rule: every
// payout sent with SEND_MODE_PAY_FEES_SEPARATELY must be refused off basechain,
// because the contract covers the forward fee and a masterchain destination costs
// ~25x a basechain one. Both guards exist (ERR_BAD_PARTNER_WC 461, and the
// `refWc == BASECHAIN` test in Reveal).
//
// The auction module has TWO more PAY_FEES_SEPARATELY payouts whose destination
// is chosen by the counterparty and never checked:
//
//   emoji_registrar_v4.tolk:3433  PlaceBid      -> OutbidNotification to auc.highBidder
//   emoji_registrar_v4.tolk:3535  SettleAuction -> F-1b/policy refund to auc.highBidder
//
// `auc.highBidder` is `in.senderAddress` of whoever bid. Nothing bounds its
// workchain. This file measures what that costs the registrar at the mainnet fee
// schedule, and what it does to the R13-3 reserve that was sized against it.
import { describe, it, expect } from 'vitest';
import { toNano, Address } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    rig, exitTo, sentFromTo, bal, getInt, g, regNameHash, uriSuffixCell, ATT_PURPOSE,
    NOW0, legacyFees, txsTo,
} from './_lib';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, withdrawFeesBody,
    setNormalizationPolicyBody, setPartnerBody,
} from '../../../wrappers/EmojiRegistrarV4';

const H24 = 86400;
// contracts/emoji_registrar_v4.tolk: "0.5 GRAM buys ~100 outbid cycles per lot at
// mainnet gas; lots are admin-created, so the total reserve is bounded by
// inventory, not by attacker action."
const AUCTION_OPS_RESERVE = 500_000_000n;

function lastPhase(res: any, addr: Address) {
    const txs = txsTo(res, addr);
    const t = txs[txs.length - 1];
    const d: any = t?.description;
    return { exit: d?.computePhase?.exitCode, ok: d?.actionPhase?.success,
             skipped: d?.actionPhase?.skippedActions,
             fwd: (d?.actionPhase?.totalFwdFees ?? 0n).toString() };
}

async function lot(r: any, n: string, startBid = toNano('150')) {
    const h = regNameHash(n);
    const res = await r.admin.send({ to: r.reg, value: toNano('0.5'), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: 1, startBid, duration: H24,
        name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });
    expect(exitTo(res, r.reg)).toBe(0);
    return h;
}

describe('R16V-1 — the outbid/settle escrow refunds have no workchain guard', () => {
    it('1. per-outbid cost to the registrar: basechain vs masterchain leader', async () => {
        const out: Record<string, bigint> = {};
        for (const label of ['basechain', 'masterchain'] as const) {
            const r = await rig({ fund: '5' });
            legacyFees(r.bc);
            const h = await lot(r, '🦄');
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
            const ownCost = before + need - after - refunded;
            out[label] = ownCost;
            console.log(`[1] outbid leader on ${label}: refunded ${g(refunded)} (exact), `
                + `registrar's OWN cost ${g(ownCost)}  ${JSON.stringify(lastPhase(res, r.reg))}`);
            expect(refunded).toBe(toNano('150'));          // the bidder is always whole
            expect(exitTo(res, r.reg)).toBe(0);            // and nothing throws
        }
        const ratio = Number(out.masterchain) / Number(out.basechain);
        console.log(`[1] masterchain costs the registrar ${ratio.toFixed(2)}x per outbid cycle; `
            + `AUCTION_OPS_RESERVE 0.5 GRAM funds `
            + `${Number(AUCTION_OPS_RESERVE / out.basechain)} basechain cycles vs `
            + `${Number(AUCTION_OPS_RESERVE / out.masterchain)} masterchain cycles`);
        expect(out.masterchain).toBeGreaterThan(out.basechain);
    });

    it('2. the same hole on the settle-abort refund (F-1b / policy)', async () => {
        for (const label of ['basechain', 'masterchain'] as const) {
            const r = await rig({ fund: '5' });
            legacyFees(r.bc);
            const h = await lot(r, '🦄');
            const winner = label === 'basechain'
                ? (await r.bc.treasury('w')).address
                : new Address(-1, Buffer.alloc(32, 0xAB));
            await r.bc.sendMessage(internal({ from: winner, to: r.reg, value: toNano('150'),
                body: placeBidBody(h) }));
            await r.admin.send({ to: r.reg, value: toNano('0.2'), body: setNormalizationPolicyBody(0x99n) });
            r.bc.now = NOW0 + H24;
            const before = await bal(r.bc, r.reg);
            const settler = await r.bc.treasury('settler');
            const res = await settler.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
            const after = await bal(r.bc, r.reg);
            const back = sentFromTo(res, r.reg, winner);
            console.log(`[2] settle-abort refund to ${label}: ${g(back)} exact, `
                + `registrar delta ${g(after - before + toNano('0.05') - toNano('0.05'))} `
                + `own cost ${g(before + toNano('0.05') - after - back)} ${JSON.stringify(lastPhase(res, r.reg))}`);
            expect(back).toBe(toNano('150'));
        }
    });

    it('3. the reserve is real money: strip the float, then burn outbid cycles', async () => {
        // one lot, float stripped to the reserve, then repeated outbids from a
        // masterchain leader. How far does 0.5 GRAM actually go?
        const r = await rig({ fund: '5' });
        legacyFees(r.bc);
        const h = await lot(r, '🦄');
        const free = await getInt(r.bc, r.reg, 'freeBalance');
        if (free > 0n) {
            await r.admin.send({ to: r.reg, value: toNano('0.2'),
                body: withdrawFeesBody(free - 3_000_000n, r.admin.address) });   // O-10 headroom
        }
        const mcA = new Address(-1, Buffer.alloc(32, 0x01));
        const mcB = new Address(-1, Buffer.alloc(32, 0x02));
        await r.bc.sendMessage(internal({ from: mcA, to: r.reg, value: toNano('150'), body: placeBidBody(h) }));
        let cycles = 0;
        for (let i = 0; i < 40; i++) {
            const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
            const from = i % 2 === 0 ? mcB : mcA;
            const res = await r.bc.sendMessage(internal({ from, to: r.reg, value: need, body: placeBidBody(h) }));
            if (exitTo(res, r.reg) !== 0) break;
            cycles++;
            const b = await bal(r.bc, r.reg);
            const esc = await getInt(r.bc, r.reg, 'totalEscrowedBids');
            if (b < esc) {
                console.log(`[3] BALANCE FELL BELOW ESCROW after ${cycles} masterchain outbids: `
                    + `${g(b)} < ${g(esc)} (deficit ${g(esc - b)})`);
                break;
            }
            if (i % 10 === 9) console.log(`[3] cycle ${cycles}: bal ${g(b)} escrow ${g(esc)} slack ${g(b - esc)}`);
        }
        const b = await bal(r.bc, r.reg);
        const esc = await getInt(r.bc, r.reg, 'totalEscrowedBids');
        console.log(`[3] after ${cycles} masterchain outbid cycles: balance ${g(b)} escrow ${g(esc)} `
            + `slack ${g(b - esc)}  (the reserve that started at ${g(AUCTION_OPS_RESERVE)})`);
        // the bidders are still whole at every step — this is a float bleed, not theft
        expect(b).toBeGreaterThanOrEqual(esc);
    }, 300000);
});
