// R18-A — THE DIFFERENTIAL FOR A1 (R17-6).
//
// A1 replaced `escrowAndCount`'s unbounded map walk with two incremental fields
// in the c4 root. The entire claim is:
//
//     st.escrowedTotal == SUM(a.highBid) over lots with highBidder != null
//     st.liveLots      == COUNT(auctions)
//
// AT EVERY POINT, not just at the end. So this file re-implements the deleted walk
// OFF CHAIN, against the raw c4 dictionary (`walkAuctions` in _r18r.ts), and
// compares after EVERY step of a randomised start/bid/settle/cancel lifecycle —
// including the steps that FAIL, since a refused op must not move a counter either.
//
// Modelled on audit/round17/econ/D_escrowfuzz.spec.ts, which is where the
// "replay the ledger independently and diff after every step" shape comes from.
// The difference is what is being diffed: R17 checked the contract against a
// harness ledger; this checks the contract against ITSELF, one representation
// against the other, which is the only thing that can catch an incremental
// counter drifting from the map it summarises.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, YEAR, ERR, regNameHash, uriSuffixCell, signAttestationV2,
    ATT_PURPOSE, sigUntil, exitOf, refusal, genLotName, LOT_UNITS, getInt, tryGetInt, walkAuctions,
    readRoot, balanceOf, mulberry32, MIN_AUCTION_START_BID, AUCTION_SETTLE_VALUE,
    MIN_STORAGE, AUCTION_OPS_RESERVE, RENT_RESERVE_PER_NAME, MIN_RAISE_BPS, BPS_DENOM,
} from './_r18r';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody, withdrawFeesBody,
    commitBody, commitmentHash, sweepCommitmentBody,
} from '../../../wrappers/EmojiRegistrarV4';

/** The invariant, checked against a freshly-walked dictionary. */
async function diff(st: Stack, tag: string, out: string[]) {
    const root = await readRoot(st.bc, st.registrar);
    const walked = await walkAuctions(st.bc, st.registrar);
    if (root.escrowedTotal !== walked.escrowed) {
        out.push(`${tag}: escrowedTotal ${root.escrowedTotal} != walk ${walked.escrowed}`);
    }
    if (root.liveLots !== walked.lots) {
        out.push(`${tag}: liveLots ${root.liveLots} != walk ${walked.lots}`);
    }
    // and the getter must report the same number the field holds
    const g = await getInt(st.bc, st.registrar, 'totalEscrowedBids');
    if (g !== root.escrowedTotal) out.push(`${tag}: getter ${g} != field ${root.escrowedTotal}`);
    const l = await getInt(st.bc, st.registrar, 'liveAuctionCount');
    if (l !== BigInt(root.liveLots)) out.push(`${tag}: liveAuctionCount ${l} != field ${root.liveLots}`);
    return root;
}

/**
 * List lot #i. 3-emoji names, not singles: the ceiling tests need 400 distinct
 * lots and `genSingle` only reaches 96. Nothing in R17-6 is tier-dependent.
 */
async function startLot(st: Stack, i: number, years = 1, duration = 21600) {
    const name = genLotName(i);
    const h = regNameHash(name);
    const until = sigUntil(st.bc);
    const content = uriSuffixCell(name);
    const r = await st.admin.send({ to: st.registrar, value: GRAM('1'), body: startAuctionBody({
        nameHash: h, emojiCount: LOT_UNITS, numYears: years, startBid: MIN_AUCTION_START_BID,
        duration, sigValidUntil: until, name, content,
        signature: signAttestationV2(h, LOT_UNITS, content, st.signer.secretKey, until, st.registrar,
                                     st.admin.address, 0n, ATT_PURPOSE.startAuction),
    }) });
    return { r, h, name };
}

describe('A1 — the incremental counters equal the deleted walk, at every step', () => {
    it('c4 root occupancy after the layout change', async () => {
        const st = await deployStack();
        const empty = await readRoot(st.bc, st.registrar);
        expect(empty.bits).toBe(719);         // was 623 before the two fields
        expect(empty.refs).toBe(2);           // config + aux; the two maps are empty
        expect(empty.escrowedTotal).toBe(0n);
        expect(empty.liveLots).toBe(0);

        // the worst case for the ROOT is a pending admin (267 bits instead of 2)
        const bob = await st.bc.treasury('a1bob');
        await st.admin.send({ to: st.registrar, value: GRAM('0.2'),
            body: (await import('../../../wrappers/EmojiRegistrarV4')).initiateAdminTransferBody(bob.address) });
        const pending = await readRoot(st.bc, st.registrar);
        expect(pending.bits).toBe(984);       // was 888; 39 bits of headroom left
        expect(pending.bits).toBeLessThan(1023);

        // and the worst case for REFS is both maps populated: 4/4, unchanged,
        // which is why the two fields had to be bits and not a third ref.
        const st2 = await deployStack();
        await startLot(st2, 1);
        const alice = await st2.bc.treasury('a1alice');
        await alice.send({ to: st2.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(1n, 2n, alice.address)) });
        const withLot = await readRoot(st2.bc, st2.registrar);
        expect(withLot.refs).toBe(3);         // config, aux, auctions
        expect(withLot.liveLots).toBe(1);
    });

    it('each of the four writers moves the counters exactly as the walk would', async () => {
        const st = await deployStack({ fund: '5000' });
        const v: string[] = [];
        const a = await st.bc.treasury('a1a');
        const b = await st.bc.treasury('a1b');

        await diff(st, 'genesis', v);

        // START: +1 lot, escrow unchanged (a start bid is a floor, not a payment)
        const l1 = await startLot(st, 10);
        expect(exitOf(l1.r, st.registrar)).toBe(0);
        let root = await diff(st, 'after start', v);
        expect(root.liveLots).toBe(1);
        expect(root.escrowedTotal).toBe(0n);

        // BID: +bid
        await a.send({ to: st.registrar, value: GRAM('150'), body: placeBidBody(l1.h) });
        root = await diff(st, 'after first bid', v);
        expect(root.escrowedTotal).toBe(GRAM('150'));

        // OUTBID: the new bid REPLACES the old contribution
        await b.send({ to: st.registrar, value: GRAM('200'), body: placeBidBody(l1.h) });
        root = await diff(st, 'after outbid', v);
        expect(root.escrowedTotal).toBe(GRAM('200'));

        // a REFUSED bid must move nothing
        const low = await a.send({ to: st.registrar, value: GRAM('201'), body: placeBidBody(l1.h) });
        expect(refusal(low, st.registrar)).toBe(432);
        root = await diff(st, 'after refused bid', v);
        expect(root.escrowedTotal).toBe(GRAM('200'));

        // CANCEL on an UNBID lot: -1 lot, escrow unchanged
        const l2 = await startLot(st, 11);
        expect(exitOf(l2.r, st.registrar)).toBe(0);
        await diff(st, 'after second start', v);
        const cx = await st.admin.send({ to: st.registrar, value: GRAM('0.2'), body: cancelAuctionBody(l2.h) });
        expect(exitOf(cx, st.registrar)).toBe(0);
        root = await diff(st, 'after cancel', v);
        expect(root.liveLots).toBe(1);
        expect(root.escrowedTotal).toBe(GRAM('200'));

        // a REFUSED cancel (lot holds a bid) must move nothing
        const badCancel = await st.admin.send({ to: st.registrar, value: GRAM('0.2'), body: cancelAuctionBody(l1.h) });
        expect(exitOf(badCancel, st.registrar)).toBe(ERR.auctionLive);
        root = await diff(st, 'after refused cancel', v);
        expect(root.liveLots).toBe(1);

        // SETTLE: -1 lot, -highBid
        const endsAt = Number(await getInt(st.bc, st.registrar, 'auctionEndsAt', [{ type: 'int', value: l1.h } as any]));
        st.bc.now = endsAt + 1;
        const sx = await b.send({ to: st.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(l1.h) });
        expect(exitOf(sx, st.registrar)).toBe(0);
        root = await diff(st, 'after settle', v);
        expect(root.liveLots).toBe(0);
        expect(root.escrowedTotal).toBe(0n);

        expect(v, v.join('\n')).toEqual([]);
    });

    it('FUZZ: 240 randomised start/bid/settle/cancel steps, diffed after every one', async () => {
        const st = await deployStack({ fund: '20000' });
        const rng = mulberry32(0xA1F00D);
        const bidders: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 5; i++) bidders.push(await st.bc.treasury(`fz${i}`));

        const lots: { h: bigint; high: bigint }[] = [];
        const v: string[] = [];
        let nextLot = 100;
        let accepted = 0, refused = 0;

        await diff(st, 'step 0', v);

        for (let step = 1; step <= 240 && v.length === 0; step++) {
            const roll = rng();
            if (roll < 0.30 || lots.length === 0) {
                // START
                const { r, h } = await startLot(st, nextLot++, 1 + Math.floor(rng() * 5));
                if (exitOf(r, st.registrar) === 0) { lots.push({ h, high: 0n }); accepted++; } else refused++;
            } else if (roll < 0.72) {
                // BID (sometimes deliberately too low, so refusals are covered)
                const idx = Math.floor(rng() * lots.length);
                const lot = lots[idx];
                const need = lot.high === 0n
                    ? MIN_AUCTION_START_BID
                    : lot.high + (lot.high * MIN_RAISE_BPS) / BPS_DENOM;
                const amount = rng() < 0.2 ? need - 1n : need + GRAM(String(Math.floor(rng() * 20)));
                const who = bidders[Math.floor(rng() * bidders.length)];
                const r = await who.send({ to: st.registrar, value: amount, body: placeBidBody(lot.h) });
                if (exitOf(r, st.registrar) === 0 && refusal(r, st.registrar) === 0) { lot.high = amount; accepted++; }
                else refused++;
            } else if (roll < 0.88) {
                // SETTLE (advance the clock past the lot's close for half of them,
                // so both the success and the ERR_AUCTION_LIVE refusal are covered)
                const idx = Math.floor(rng() * lots.length);
                const lot = lots[idx];
                if (lot.high > 0n && rng() < 0.7) {
                    const endsAt = Number(await getInt(st.bc, st.registrar, 'auctionEndsAt',
                                                       [{ type: 'int', value: lot.h } as any]));
                    st.bc.now = Math.max(st.bc.now as number, endsAt + 1);
                }
                const who = bidders[Math.floor(rng() * bidders.length)];
                const r = await who.send({ to: st.registrar, value: AUCTION_SETTLE_VALUE,
                                           body: settleAuctionBody(lot.h) });
                if (exitOf(r, st.registrar) === 0 && refusal(r, st.registrar) === 0) {
                    lots.splice(idx, 1); accepted++;
                } else refused++;
            } else {
                // CANCEL
                const idx = Math.floor(rng() * lots.length);
                const lot = lots[idx];
                const r = await st.admin.send({ to: st.registrar, value: GRAM('0.2'),
                                                body: cancelAuctionBody(lot.h) });
                if (exitOf(r, st.registrar) === 0) { lots.splice(idx, 1); accepted++; } else refused++;
            }
            await diff(st, `step ${step}`, v);
        }

        expect(accepted).toBeGreaterThan(80);
        expect(refused).toBeGreaterThan(10);
        expect(v, v.join('\n')).toEqual([]);
    }, 900_000);

    it('freeBalance() still agrees with WithdrawFees to the nanoton, with lots live', async () => {
        const st = await deployStack({ fund: '5000' });
        const a = await st.bc.treasury('a1fb');
        for (let i = 0; i < 3; i++) await startLot(st, 200 + i);
        await a.send({ to: st.registrar, value: GRAM('160'), body: placeBidBody(regNameHash(genLotName(200))) });

        const root = await readRoot(st.bc, st.registrar);
        const bal = await balanceOf(st.bc, st.registrar);
        const free = await getInt(st.bc, st.registrar, 'freeBalance');
        const expected = bal - root.escrowedTotal
                       - (MIN_STORAGE + BigInt(root.liveLots) * AUCTION_OPS_RESERVE
                          + BigInt(root.totalNames) * RENT_RESERVE_PER_NAME);
        expect(free).toBe(expected);

        // exactly freeBalance passes; +1 is 449
        const ok = await st.admin.send({ to: st.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free, st.admin.address) });
        expect(exitOf(ok, st.registrar)).toBe(0);
        const free2 = await getInt(st.bc, st.registrar, 'freeBalance');
        const bad = await st.admin.send({ to: st.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free2 + 1n, st.admin.address) });
        expect(exitOf(bad, st.registrar)).toBe(ERR.withdrawExceedsFree);
    });
});

// ===========================================================================
// The three consumers R17-6 said the walk had switched off
// ===========================================================================
describe('A1 — the ceilings the walk imposed are gone', () => {
    /**
     * 400 lots was the R17 measurement point where WithdrawFees was already -14
     * (its real ceiling was 853) and the sweeper had been loss-making since 30.
     * Building them through StartAuction costs one admin message each, which is
     * the honest way to do it — no implanted state.
     */
    async function withLots(n: number) {
        const st = await deployStack({ fund: '20000' });
        for (let i = 0; i < n; i++) {
            const r = await startLot(st, 1000 + i);
            if (exitOf(r.r, st.registrar) !== 0) throw new Error(`lot ${i} failed: ${exitOf(r.r, st.registrar)}`);
        }
        return st;
    }

    it('WithdrawFees works at 400 live lots (was -14 from 854, gas now flat)', async () => {
        const st = await withLots(400);
        const root = await readRoot(st.bc, st.registrar);
        expect(root.liveLots).toBe(400);
        const free = await getInt(st.bc, st.registrar, 'freeBalance');
        const r = await st.admin.send({ to: st.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free > 0n ? free : 0n, st.admin.address) });
        expect(exitOf(r, st.registrar)).toBe(0);
    }, 900_000);

    it('the two getters answer at 400 lots and their gas does not scale with the lot count', async () => {
        const st0 = await withLots(0);
        const st4 = await withLots(400);
        const g0 = await tryGetInt(st0.bc, st0.registrar, 'freeBalance');
        const g4 = await tryGetInt(st4.bc, st4.registrar, 'freeBalance');
        expect(g0.ok).toBe(true);
        expect(g4.ok).toBe(true);
        // R17 measured freeBalance() crossing 1,000,000 gas at ~857 lots; flat now.
        expect(g4.gas! - g0.gas!).toBeLessThan(2000);
        const e4 = await tryGetInt(st4.bc, st4.registrar, 'totalEscrowedBids');
        expect(e4.ok).toBe(true);
        expect(e4.gas!).toBeLessThan(20000);
    }, 900_000);

    it('SweepCommitment still PAYS the sweeper at 400 live lots (R14-2 restored)', async () => {
        const st = await withLots(400);
        const alice = await st.bc.treasury('a1sweepA');
        const bot = await st.bc.treasury('a1sweepB');
        const cmt = commitmentHash(999n, 1n, alice.address);
        await alice.send({ to: st.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
        // DEFAULT_COMMIT_MAX_AGE is 86,400 s, and a sweep inside the window is
        // refused (426) — which looks exactly like an unprofitable sweep if you
        // only read the balance delta, so the window is jumped explicitly.
        st.bc.now = (st.bc.now as number) + 86400 + 60;
        expect(await getInt(st.bc, st.registrar, 'freeBalance')).toBeGreaterThan(GRAM('1'));

        const before = await balanceOf(st.bc, bot.address);
        const r = await bot.send({ to: st.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cmt) });
        expect(exitOf(r, st.registrar)).toBe(0);
        expect(refusal(r, st.registrar)).toBe(0);
        const after = await balanceOf(st.bc, bot.address);
        const net = after - before;
        // R17 measured -0.000086 at 30 lots and a hard -14 at 37. It must be
        // PROFITABLE here, which is the whole of R14-2's anti-bloat answer.
        expect(net, `sweeper net ${net} at 400 lots`).toBeGreaterThan(0n);
        expect(await getInt(st.bc, st.registrar, 'commitmentAt', [{ type: 'int', value: cmt } as any])).toBe(0n);
    }, 900_000);
});
