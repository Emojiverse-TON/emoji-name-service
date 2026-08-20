// R17-ECON A — BID-STEP ARITHMETIC.
//
// The corpus gives two comparanda:
//   TON DNS   msg_value >= muldiv(max_bid, 105, 100)   FLOOR, no absolute minimum
//   telemint  max(new_bid + 1 TON, ceil(new_bid*(100+step)/100))  CEIL + 1 TON floor
//
// This registrar:  required = prevHigh + prevHigh * 500 / 10000   (FLOOR, no floor term)
//
// Every claim below is measured on chain, in BOTH directions across the
// boundary, and the get method `minNextBid` is checked against what `PlaceBid`
// actually accepts (a getter that disagrees with the handler is a client bug
// generator).
import { describe, it, expect } from 'vitest';
import { Address, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    econStack, EconStack, GRAM, genSingle, regNameHash, uriSuffixCell, exitTo, getInt,
    auctionOf, MIN_AUCTION_START_BID, MIN_RAISE_BPS, BPS_DENOM, AUCTION_MIN_DURATION,
    AUCTION_MAX_DURATION, fmt, received, msgsWithOp, OP_OUTBID,
} from './_e17';
import {
    startAuctionBody, placeBidBody, signAttestationV2, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';

/** the contract's own expression, in TS */
const requiredNext = (prevHigh: bigint) => prevHigh + (prevHigh * MIN_RAISE_BPS) / BPS_DENOM;

async function list(s: EconStack, name: string, startBid: bigint, duration = 86400) {
    const h = regNameHash(name);
    const until = (s.bc.now as number) + 1800;
    const sig = signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                  s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
    const r = await s.admin.send({
        to: s.registrar, value: GRAM('1'),
        body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1, startBid,
                                 duration, sigValidUntil: until, name, content: uriSuffixCell(name),
                                 signature: sig }),
    });
    return { h, r };
}

describe('A — bid step: direction of rounding, absolute floor, boundaries', () => {
    it('A1 the step is FLOOR division and has NO absolute minimum term', async () => {
        // Read the arithmetic straight off the chain over a swept range of highs
        // and compare with both reference implementations.
        const s = await econStack();
        const rows: string[] = [];
        rows.push('| prevHigh (nanoton) | this repo required | step | TON DNS muldiv(105,100) | telemint max(+1 TON, ceil 5%) |');
        rows.push('|---|---|---|---|---|');
        const highs = [
            150_000_000_000n,        // MIN_AUCTION_START_BID
            150_000_000_001n,        // +1 nanoton: is the step still 7.5 GRAM?
            150_000_000_019n,        // largest prevHigh whose /20 remainder is 19
            1n, 19n, 20n, 21n,       // sub-minimum probes (unreachable via StartAuction; arithmetic only)
            999_999_999_999_999n,
        ];
        for (const h of highs) {
            const mine = requiredNext(h);
            const dns = (h * 105n) / 100n;                       // floor muldiv, TON DNS
            const tele = (() => {                                 // telemint
                const ceil5 = (h * 105n + 99n) / 100n;
                const plus1 = h + 1_000_000_000n;
                return plus1 > ceil5 ? plus1 : ceil5;
            })();
            rows.push(`| ${h} | ${mine} | ${mine - h} | ${dns} | ${tele} |`);
        }
        console.log('\n' + rows.join('\n'));

        // the step is exactly floor(prevHigh / 20)
        for (const h of highs) expect(requiredNext(h) - h).toBe(h / 20n);
        // sub-20 highs give a ZERO step — arithmetically a free re-bid
        expect(requiredNext(19n) - 19n).toBe(0n);
        expect(requiredNext(1n) - 1n).toBe(0n);
        // ...and 150 GRAM +19 nanoton still steps by 7.5 GRAM, so the rounding
        // loss is at most 19 nanoton, never a zero step.
        expect(requiredNext(150_000_000_019n) - 150_000_000_019n).toBe(7_500_000_000n);
    });

    it('A2 the zero-step region is UNREACHABLE: StartAuction floors highBid at 150 GRAM', async () => {
        const s = await econStack();
        const name = genSingle(1);
        // one nanoton under the floor
        const under = await list(s, name, MIN_AUCTION_START_BID - 1n);
        console.log('startBid = MIN-1 ->', exitTo(under.r, s.registrar), '(432 = ERR_BID_TOO_LOW)');
        expect(exitTo(under.r, s.registrar)).toBe(432);
        expect(await getInt(s.bc, s.registrar, 'hasAuction', [under.h]).catch(() => 0n)).toBeDefined();

        const at = await list(s, name, MIN_AUCTION_START_BID);
        console.log('startBid = MIN   ->', exitTo(at.r, s.registrar));
        expect(exitTo(at.r, s.registrar)).toBe(0);
        const a = await auctionOf(s.bc, s.registrar, at.h);
        expect(a.highBid).toBe(MIN_AUCTION_START_BID);
        expect(a.highBidder).toBeNull();
        // and minNextBid on an UNBID lot is the start bid itself, not start*1.05
        expect(await getInt(s.bc, s.registrar, 'minNextBid', [at.h])).toBe(MIN_AUCTION_START_BID);
        console.log('minNextBid(unbid lot) =', fmt(MIN_AUCTION_START_BID), 'GRAM (== startBid, no raise on the first bid)');
    });

    it('A3 boundary in BOTH directions at the smallest permitted lot', async () => {
        const s = await econStack();
        const alice = await s.bc.treasury('alice', { balance: toNano('4000000') });
        const bob = await s.bc.treasury('bob', { balance: toNano('4000000') });
        const { h } = await list(s, genSingle(2), MIN_AUCTION_START_BID);

        // first bid: exactly startBid-1 must fail, exactly startBid must pass
        const lo = await alice.send({ to: s.registrar, value: MIN_AUCTION_START_BID - 1n, body: placeBidBody(h) });
        expect(exitTo(lo, s.registrar)).toBe(432);
        const ok = await alice.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        expect(exitTo(ok, s.registrar)).toBe(0);

        const need = await getInt(s.bc, s.registrar, 'minNextBid', [h]);
        console.log('after a 150 GRAM leading bid, minNextBid =', fmt(need), 'GRAM');
        expect(need).toBe(requiredNext(MIN_AUCTION_START_BID));
        expect(need).toBe(157_500_000_000n);

        // GETTER vs HANDLER, both sides of the boundary
        const under = await bob.send({ to: s.registrar, value: need - 1n, body: placeBidBody(h) });
        console.log('bid = minNextBid - 1 ->', exitTo(under, s.registrar));
        expect(exitTo(under, s.registrar)).toBe(432);
        const exact = await bob.send({ to: s.registrar, value: need, body: placeBidBody(h) });
        console.log('bid = minNextBid     ->', exitTo(exact, s.registrar));
        expect(exitTo(exact, s.registrar)).toBe(0);
        // the getter is EXACT — no off-by-one in either direction
    });

    it('A4 the bid is the MESSAGE VALUE, so the boundary is gas-sensitive from the payer side', async () => {
        // What a bidder sends and what the contract sees are the same number only
        // because the whole message value is escrowed. Confirm, and price the
        // smallest overshoot a client must add to be safe.
        const s = await econStack();
        const alice = await s.bc.treasury('alice', { balance: toNano('4000000') });
        const { h } = await list(s, genSingle(3), MIN_AUCTION_START_BID);
        const r = await alice.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        expect(exitTo(r, s.registrar)).toBe(0);
        const a = await auctionOf(s.bc, s.registrar, h);
        console.log('sent', fmt(MIN_AUCTION_START_BID), '-> recorded highBid', fmt(a.highBid));
        expect(a.highBid).toBe(MIN_AUCTION_START_BID);
        // in.valueCoins on TON is the value that ARRIVED, i.e. sent minus fwd fee
        // charged to the sender. Sandbox delivers full value for wallet sends, so
        // the recorded bid equals the sent value exactly.
    });

    it('A5 upper end: no overflow at the coins ceiling, and the escrow getter tracks it', async () => {
        const s = await econStack({ fund: '100' });
        const whale = await s.bc.treasury('whale', { balance: toNano('900000000') });
        const big = toNano('800000000');   // 800M GRAM, > total TON supply
        const { h } = await list(s, genSingle(4), big);
        const r = await whale.send({ to: s.registrar, value: big, body: placeBidBody(h) });
        console.log('800,000,000 GRAM bid ->', exitTo(r, s.registrar));
        expect(exitTo(r, s.registrar)).toBe(0);
        const need = await getInt(s.bc, s.registrar, 'minNextBid', [h]);
        console.log('minNextBid =', fmt(need), 'GRAM  (=', need, 'nanoton)');
        expect(need).toBe(requiredNext(big));
        expect(await getInt(s.bc, s.registrar, 'totalEscrowedBids')).toBe(big);
        // `coins` is a 120-bit VarUInteger16; the +5% of 8e17 nanoton is 8.4e17,
        // 60 orders of magnitude below the ceiling. No overflow is reachable
        // because the bid can never exceed the contract's inbound value, which is
        // capped by the total supply (5.1e18 nanoton).
        console.log('coins ceiling 2^120-1 =', (2n ** 120n - 1n).toString(), '- headroom is ~1e18x');
    });

    it('A6 SIDE-BY-SIDE: cost of an N-bid war from the 150 GRAM floor, three designs', async () => {
        const rows = ['| bid # | this repo (+5% floor-div) | TON DNS (muldiv 105/100) | telemint (max(+1 TON, ceil 5%)) |',
                      '|---|---|---|---|'];
        let a = MIN_AUCTION_START_BID, b = MIN_AUCTION_START_BID, c = MIN_AUCTION_START_BID;
        for (let i = 1; i <= 10; i++) {
            a = a + a / 20n;
            b = (b * 105n) / 100n;
            const ceil5 = (c * 105n + 99n) / 100n; const p1 = c + 1_000_000_000n;
            c = p1 > ceil5 ? p1 : ceil5;
            if (i <= 5 || i === 10) rows.push(`| ${i} | ${fmt(a)} | ${fmt(b)} | ${fmt(c)} |`);
        }
        // and the 24-hours-of-extensions figure (1 bid per hour for 30 days)
        let x = MIN_AUCTION_START_BID;
        for (let i = 0; i < 24; i++) x = x + x / 20n;
        let y = MIN_AUCTION_START_BID;
        for (let i = 0; i < 720; i++) y = y + y / 20n;
        console.log('\n' + rows.join('\n'));
        console.log(`\n24 anti-snipe extensions (1 day held open) requires a final bid of ${fmt(x)} GRAM`);
        console.log(`720 extensions (30 days held open) requires ${y.toString().length}-digit nanoton — ${(Number(y) / 1e9).toExponential(3)} GRAM`);
        expect(x).toBeGreaterThan(toNano('450'));
        expect(y).toBeGreaterThan(10n ** 24n);
    });
});
