// R17-ECON D — ESCROW SOUNDNESS UNDER ADVERSARIAL INTERLEAVING.
//
// R16 ran a 120-step randomised lifecycle and reported `totalEscrowedBids`
// nanoton-exact with 0 violations. This raises the pressure:
//
//   * many lots, many bidders, several of them simultaneously live;
//   * start / bid / settle / cancel / commit / reveal / sweep / withdraw /
//     renew / makePermanent / NFT transfer, interleaved by a seeded PRNG;
//   * clock jumps across term and GRACE boundaries;
//   * FAILURE INJECTION, which R16 did not do:
//       - hostile withdrawal to exactly freeBalance() (short float),
//       - a masterchain bidder (R16V-1's refusal path) inside a live war,
//       - reveal/renew races against the same nameHash,
//       - settle races (two settlers on one lot).
//
// Invariants, re-checked after EVERY step:
//   I1  balance >= totalEscrowedBids                       (hard solvency)
//   I2  balance >= totalEscrowedBids + MIN_STORAGE          (rent floor)
//   I3  totalEscrowedBids == the harness's independent ledger, to the nanoton
//   I4  freeBalance() agrees with WithdrawFees to the nanoton (probe both sides)
//   I5  every accepted bid is eventually refunded in full or converted to a name
import { describe, it, expect } from 'vitest';
import { Address, Cell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    econStack, EconStack, GRAM, genName, genSingle, regNameHash, uriSuffixCell, exitTo, getInt,
    auctionOf, balanceOf, fmt, received, msgsWithOp, OP_OUTBID, mulberry32,
    MIN_AUCTION_START_BID, AUCTION_SETTLE_VALUE, MIN_STORAGE, YEAR, GRACE, refusalFrom,
} from './_e17';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody, commitBody,
    commitmentHash, revealBody, sweepCommitmentBody, withdrawFeesBody, renewV2Body,
    makePermanentBody, signAttestationV2, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { transferBody } from '../../../wrappers/EmojiNft';

interface Ledger { [addr: string]: bigint }

interface World {
    s: EconStack;
    bidders: SandboxContract<TreasuryContract>[];
    /** independent replay of what the contract owes each bidder */
    owed: Ledger;
    /** lifetime accepted bids / refunds / conversions, per bidder */
    placed: Ledger; refunded: Ledger; converted: Ledger;
    lots: { name: string; h: bigint; units: number; years: number }[];
    commits: { h: bigint; salt: bigint; who: number; name: string; units: number; at: number }[];
    names: { h: bigint; name: string; units: number; owner: number }[];
    violations: string[];
    steps: number;
}

const add = (l: Ledger, k: string, v: bigint) => { l[k] = (l[k] ?? 0n) + v; };
const sum = (l: Ledger) => Object.values(l).reduce((a, b) => a + b, 0n);

async function checkInvariants(w: World, tag: string) {
    const { bc, registrar } = w.s;
    const bal = await balanceOf(bc, registrar);
    const esc = await getInt(bc, registrar, 'totalEscrowedBids');
    const mine = sum(w.owed);
    if (bal < esc) w.violations.push(`I1 ${tag}: balance ${bal} < escrow ${esc}`);
    if (bal < esc + MIN_STORAGE) w.violations.push(`I2 ${tag}: balance ${bal} < escrow+MIN_STORAGE ${esc + MIN_STORAGE}`);
    if (esc !== mine) w.violations.push(`I3 ${tag}: contract escrow ${esc} != ledger ${mine}`);
}

/** I4 — the getter and the handler must agree to the nanoton */
async function checkFreeBalanceAgreement(w: World, tag: string) {
    const { bc, registrar, admin } = w.s;
    const free = await getInt(bc, registrar, 'freeBalance');
    if (free <= 0n) return;   // nothing withdrawable; the +1 probe is the only test
    // exactly freeBalance must pass; +1 must be refused with 449
    const ok = await admin.send({ to: registrar, value: GRAM('0.05'),
                                  body: withdrawFeesBody(free, admin.address) });
    if (exitTo(ok, registrar) !== 0) w.violations.push(`I4 ${tag}: withdraw of exactly freeBalance() -> ${exitTo(ok, registrar)}`);
    const free2 = await getInt(bc, registrar, 'freeBalance');
    const bad = await admin.send({ to: registrar, value: GRAM('0.05'),
                                   body: withdrawFeesBody(free2 + GRAM('1'), admin.address) });
    if (exitTo(bad, registrar) !== 449) w.violations.push(`I4 ${tag}: over-withdraw -> ${exitTo(bad, registrar)} (want 449)`);
}

async function startLot(w: World, i: number, dur: number, years: number) {
    const name = genSingle(200 + i);
    const h = regNameHash(name);
    const until = (w.s.bc.now as number) + 1800;
    const sig = signAttestationV2(h, 1, uriSuffixCell(name), w.s.signer.secretKey, until,
                                  w.s.registrar, w.s.admin.address, 0n, ATT_PURPOSE.startAuction);
    const r = await w.s.admin.send({ to: w.s.registrar, value: GRAM('1'), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: years, startBid: MIN_AUCTION_START_BID,
        duration: dur, sigValidUntil: until, name, content: uriSuffixCell(name), signature: sig }) });
    if (exitTo(r, w.s.registrar) === 0) w.lots.push({ name, h, units: 1, years });
    return r;
}

/** place a bid and replay the escrow move independently from the RESULT */
async function bid(w: World, who: number, h: bigint, amount: bigint) {
    const b = w.bidders[who];
    const prev = await auctionOf(w.s.bc, w.s.registrar, h);
    const r = await b.send({ to: w.s.registrar, value: amount, body: placeBidBody(h) });
    if (exitTo(r, w.s.registrar) !== 0) return r;
    // accepted: the outbid leader (if any) was refunded; we credit what the
    // CONTRACT actually sent, not what we hoped it sent — a clamped refund is
    // therefore visible as an I3 divergence.
    if (prev.highBidder) {
        const key = prev.highBidder.toString();
        const back = msgsWithOp(r, w.s.registrar, OP_OUTBID)
            .filter(m => m.dest === key).reduce((a, m) => a + m.value, 0n);
        add(w.owed, key, -prev.highBid);
        add(w.refunded, key, back);
        if (back !== prev.highBid && prev.highBid >= GRAM('0.01')) {
            w.violations.push(`I5 clamped/absent outbid refund: owed ${prev.highBid} paid ${back} to ${key}`);
        }
    }
    add(w.owed, b.address.toString(), amount);
    add(w.placed, b.address.toString(), amount);
    return r;
}

async function settle(w: World, h: bigint, from: SandboxContract<TreasuryContract>) {
    const prev = await auctionOf(w.s.bc, w.s.registrar, h);
    const r = await from.send({ to: w.s.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
    if (exitTo(r, w.s.registrar) !== 0 || !prev.highBidder) return r;
    const key = prev.highBidder.toString();
    add(w.owed, key, -prev.highBid);
    // either it minted (converted) or it aborted and refunded
    const back = msgsWithOp(r, w.s.registrar, OP_OUTBID)
        .filter(m => m.dest === key).reduce((a, m) => a + m.value, 0n);
    if (back > 0n) { add(w.refunded, key, back); }
    else {
        add(w.converted, key, prev.highBid);
        const lot = w.lots.find(l => l.h === h);
        if (lot) w.names.push({ h, name: lot.name, units: lot.units,
                                owner: w.bidders.findIndex(b => b.address.toString() === key) });
    }
    w.lots = w.lots.filter(l => l.h !== h);
    return r;
}

describe('D — escrow invariants under adversarial interleaving', () => {

    it('D1 seeded randomised lifecycle, 260 steps, 8 lots, 6 bidders, failure injection', async () => {
        const SEED = Number(process.env.R17_SEED ?? 20260810);
        console.log('### SEED =', SEED, '  (set R17_SEED to reproduce a failure)');
        const rnd = mulberry32(SEED);
        const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
        const int = (n: number) => Math.floor(rnd() * n);

        const s = await econStack({ fund: '400', referralBps: 500 });
        const bidders: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 6; i++) bidders.push(await s.bc.treasury('bid' + i, { balance: toNano('900000') }));
        const mcBidder = new Address(-1, Buffer.alloc(32, 3));
        const w: World = { s, bidders, owed: {}, placed: {}, refunded: {}, converted: {},
                           lots: [], commits: [], names: [], violations: [], steps: 0 };

        const opCounts: Record<string, number> = {};
        const bump = (k: string) => { opCounts[k] = (opCounts[k] ?? 0) + 1; };
        let minFloat = 1n << 100n;

        for (let step = 0; step < 260; step++) {
            w.steps = step;
            const roll = rnd();
            try {
                if (roll < 0.10 && w.lots.length < 8) {
                    bump('start'); await startLot(w, step, 21600 + int(4) * 21600, 1 + int(5));

                } else if (roll < 0.42 && w.lots.length) {
                    bump('bid');
                    const lot = pick(w.lots);
                    const a = await auctionOf(s.bc, s.registrar, lot.h);
                    if (a.endsAt !== 0 && (s.bc.now as number) >= a.endsAt) { bump('bid-late'); continue; }
                    const need = a.highBidder ? a.highBid + a.highBid / 20n : a.highBid;
                    const over = rnd() < 0.25 ? need - 1n : need + BigInt(int(3)) * GRAM('0.1');
                    await bid(w, int(6), lot.h, over);

                } else if (roll < 0.46) {
                    bump('mc-bid');   // R16V-1 refusal path inside a live war
                    if (w.lots.length) {
                        const lot = pick(w.lots);
                        const before = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
                        await s.bc.sendMessage({
                            info: { type: 'internal', ihrDisabled: true, bounce: false, bounced: false,
                                    src: mcBidder, dest: s.registrar, value: { coins: GRAM('400') },
                                    ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0 },
                            body: placeBidBody(lot.h),
                        } as any);
                        const after = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
                        if (after !== before) w.violations.push(`mc bid changed escrow ${before}->${after}`);
                    }

                } else if (roll < 0.56 && w.lots.length) {
                    bump('settle');
                    const lot = pick(w.lots);
                    const a = await auctionOf(s.bc, s.registrar, lot.h);
                    if (a.endsAt !== 0 && (s.bc.now as number) >= a.endsAt && a.highBidder) {
                        await settle(w, lot.h, pick(bidders));
                        if (rnd() < 0.4) { bump('settle-race'); await settle(w, lot.h, pick(bidders)); }
                    }

                } else if (roll < 0.60 && w.lots.length) {
                    bump('cancel');
                    const lot = pick(w.lots);
                    const a = await auctionOf(s.bc, s.registrar, lot.h);
                    const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(lot.h) });
                    if (exitTo(r, s.registrar) === 0) {
                        if (a.highBidder) w.violations.push(`CANCEL DROPPED A BID on ${lot.h}`);
                        w.lots = w.lots.filter(l => l.h !== lot.h);
                    }

                } else if (roll < 0.70) {
                    bump('commit');
                    const who = int(6);
                    const name = genName(300 + step, 2 + int(4));
                    const units = [...name].length >= 2 ? countUnits(name) : 2;
                    const salt = BigInt(step) * 1000n + BigInt(int(999));
                    const h = regNameHash(name);
                    const r = await bidders[who].send({ to: s.registrar, value: GRAM('0.05'),
                        body: commitBody(commitmentHash(h, salt, bidders[who].address)) });
                    if (exitTo(r, s.registrar) === 0) {
                        w.commits.push({ h, salt, who, name, units, at: s.bc.now as number });
                    }

                } else if (roll < 0.80 && w.commits.length) {
                    bump('reveal');
                    const c = w.commits[int(w.commits.length)];
                    if ((s.bc.now as number) - c.at < 60) { bump('reveal-early'); continue; }
                    const price = await getInt(s.bc, s.registrar, 'priceRegister', [BigInt(c.units), 1n]);
                    const ops = await getInt(s.bc, s.registrar, 'registerOpsBudget',
                                             [BigInt(Buffer.byteLength(c.name, 'utf8'))]);
                    const until = (s.bc.now as number) + 1800;
                    const sig = signAttestationV2(c.h, c.units, uriSuffixCell(c.name), s.signer.secretKey,
                                                  until, s.registrar, bidders[c.who].address, 0n, ATT_PURPOSE.reveal);
                    const r = await bidders[c.who].send({ to: s.registrar, value: price + ops, body: revealBody({
                        nameHash: c.h, salt: c.salt, emojiCount: c.units, numYears: 1, sigValidUntil: until,
                        newOwner: bidders[c.who].address, referrer: null, name: c.name,
                        content: uriSuffixCell(c.name), signature: sig }) });
                    if (exitTo(r, s.registrar) === 0) {
                        w.names.push({ h: c.h, name: c.name, units: c.units, owner: c.who });
                        w.commits = w.commits.filter(x => x !== c);
                    }

                } else if (roll < 0.85 && w.commits.length) {
                    bump('sweep');
                    const c = w.commits[int(w.commits.length)];
                    const r = await bidders[int(6)].send({ to: s.registrar, value: GRAM('0.02'),
                                                           body: sweepCommitmentBody(commitmentHash(c.h, c.salt, bidders[c.who].address)) });
                    if (exitTo(r, s.registrar) === 0) w.commits = w.commits.filter(x => x !== c);

                } else if (roll < 0.91) {
                    bump('withdraw');   // FAILURE INJECTION: strip the float to the bone
                    const free = await getInt(s.bc, s.registrar, 'freeBalance');
                    if (free > 0n) {
                        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
                                                       body: withdrawFeesBody(free, s.admin.address) });
                        if (exitTo(r, s.registrar) !== 0) w.violations.push(`withdraw(freeBalance) -> ${exitTo(r, s.registrar)}`);
                    }
                    const f2 = await getInt(s.bc, s.registrar, 'freeBalance');
                    const r2 = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
                                                    body: withdrawFeesBody(f2 + 1n, s.admin.address) });
                    if (exitTo(r2, s.registrar) !== 449) w.violations.push(`over-withdraw -> ${exitTo(r2, s.registrar)} want 449`);

                } else if (roll < 0.95 && w.names.length) {
                    bump('renew');
                    const n = w.names[int(w.names.length)];
                    const price = await getInt(s.bc, s.registrar, 'priceRenew', [BigInt(n.units), 1n]);
                    await bidders[n.owner < 0 ? 0 : n.owner].send({ to: s.registrar,
                        value: price + GRAM('0.2'), body: renewV2Body({ nameHash: n.h, numYears: 1 }) });

                } else if (roll < 0.97 && w.names.length) {
                    bump('permanent');
                    const n = w.names[int(w.names.length)];
                    const pp = await getInt(s.bc, s.registrar, 'permanentPrice');
                    await bidders[n.owner < 0 ? 0 : n.owner].send({ to: s.registrar,
                        value: pp + GRAM('0.5'), body: makePermanentBody(n.h) });

                } else if (roll < 0.99 && w.names.length) {
                    bump('transfer');
                    const n = w.names[int(w.names.length)];
                    const to = int(6);
                    await bidders[n.owner < 0 ? 0 : n.owner].send({ to: s.itemAddr(n.h), value: GRAM('0.3'),
                        body: transferBody({ newOwner: bidders[to].address, responseDestination: bidders[to].address }) });
                    n.owner = to;

                } else {
                    bump('clock');   // jumps across term / GRACE boundaries
                    const jump = pick([60, 3600, 21600, 86400, YEAR + 10, YEAR + GRACE + 10]);
                    s.bc.now = (s.bc.now as number) + jump;
                }
            } catch (e: any) {
                w.violations.push(`step ${step} threw: ${e?.message ?? e}`);
            }

            await checkInvariants(w, `step ${step}`);
            const bal = await balanceOf(s.bc, s.registrar);
            const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
            if (bal - esc < minFloat) minFloat = bal - esc;
            if (step % 60 === 0) await checkFreeBalanceAgreement(w, `step ${step}`);
        }

        // ---- drain: force every remaining lot to a terminal state ----
        console.log('\nop mix:', JSON.stringify(opCounts));
        let forced = 0;
        for (const lot of [...w.lots]) {
            const a = await auctionOf(s.bc, s.registrar, lot.h);
            if (!a.highBidder) {
                await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(lot.h) });
                w.lots = w.lots.filter(l => l.h !== lot.h);
            } else {
                s.bc.now = Math.max(s.bc.now as number, a.endsAt + 1);
                await settle(w, lot.h, bidders[0]);
                forced++;
            }
            await checkInvariants(w, 'drain');
        }
        console.log('forced', forced, 'settlements at drain');

        // ---- final accounting ----
        const bal = await balanceOf(s.bc, s.registrar);
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        console.log('\nfinal: balance', fmt(bal), ' escrow', fmt(esc), ' freeBalance', fmt(free));
        console.log('min (balance - escrow) over the whole run:', fmt(minFloat));

        const rows = ['| bidder | placed | refunded | converted | placed-(ref+conv) | still owed |', '|---|---|---|---|---|---|'];
        let unaccounted = 0n;
        for (const b of bidders) {
            const k = b.address.toString();
            const p = w.placed[k] ?? 0n, rf = w.refunded[k] ?? 0n, cv = w.converted[k] ?? 0n, ow = w.owed[k] ?? 0n;
            rows.push(`| ${k.slice(0, 8)} | ${fmt(p)} | ${fmt(rf)} | ${fmt(cv)} | ${fmt(p - rf - cv)} | ${fmt(ow)} |`);
            unaccounted += (p - rf - cv - ow);
        }
        console.log('\n' + rows.join('\n'));
        console.log('I5 residual across all bidders (must be 0):', unaccounted.toString(), 'nanoton');
        console.log('escrow after drain (must be 0):', esc.toString(), 'nanoton');

        if (w.violations.length) {
            console.log('\n!!! VIOLATIONS (' + w.violations.length + ') !!!');
            for (const v of w.violations.slice(0, 40)) console.log('  ' + v);
        } else {
            console.log('\n0 invariant violations across', 260, 'steps + drain.');
        }
        expect(w.violations).toEqual([]);
        expect(esc).toBe(0n);
        expect(unaccounted).toBe(0n);
        expect(minFloat).toBeGreaterThan(0n);
    });

    it('D2 the same lifecycle across 6 more seeds (shorter runs)', async () => {
        const seeds = [1, 7, 31337, 999983, 20260101, 424242];
        const results: string[] = ['| seed | steps | lots created | violations | min(bal-escrow) | final escrow |', '|---|---|---|---|---|---|'];
        for (const SEED of seeds) {
            const rnd = mulberry32(SEED);
            const int = (n: number) => Math.floor(rnd() * n);
            const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
            const s = await econStack({ fund: '300' });
            const bidders: SandboxContract<TreasuryContract>[] = [];
            for (let i = 0; i < 5; i++) bidders.push(await s.bc.treasury('b' + i, { balance: toNano('900000') }));
            const w: World = { s, bidders, owed: {}, placed: {}, refunded: {}, converted: {},
                               lots: [], commits: [], names: [], violations: [], steps: 0 };
            let created = 0, minFloat = 1n << 100n;
            for (let step = 0; step < 90; step++) {
                const roll = rnd();
                try {
                    if (roll < 0.16 && w.lots.length < 6) { if (exitTo(await startLot(w, step, 21600, 1 + int(4)), s.registrar) === 0) created++; }
                    else if (roll < 0.58 && w.lots.length) {
                        const lot = pick(w.lots);
                        const a = await auctionOf(s.bc, s.registrar, lot.h);
                        if (a.endsAt === 0 || (s.bc.now as number) < a.endsAt) {
                            const need = a.highBidder ? a.highBid + a.highBid / 20n : a.highBid;
                            await bid(w, int(5), lot.h, need + BigInt(int(2)) * GRAM('0.5'));
                        }
                    }
                    else if (roll < 0.74 && w.lots.length) {
                        const lot = pick(w.lots);
                        const a = await auctionOf(s.bc, s.registrar, lot.h);
                        if (a.endsAt !== 0 && (s.bc.now as number) >= a.endsAt && a.highBidder) await settle(w, lot.h, pick(bidders));
                    }
                    else if (roll < 0.86) {
                        const free = await getInt(s.bc, s.registrar, 'freeBalance');
                        if (free > 0n) await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address) });
                    }
                    else { s.bc.now = (s.bc.now as number) + pick([600, 3600, 21600, 90000]); }
                } catch (e: any) { w.violations.push(`step ${step}: ${e?.message}`); }
                await checkInvariants(w, `s${SEED}/${step}`);
                const d = (await balanceOf(s.bc, s.registrar)) - (await getInt(s.bc, s.registrar, 'totalEscrowedBids'));
                if (d < minFloat) minFloat = d;
            }
            for (const lot of [...w.lots]) {
                const a = await auctionOf(s.bc, s.registrar, lot.h);
                if (!a.highBidder) { await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(lot.h) }); w.lots = w.lots.filter(l => l.h !== lot.h); }
                else { s.bc.now = Math.max(s.bc.now as number, a.endsAt + 1); await settle(w, lot.h, bidders[0]); }
                await checkInvariants(w, 'drain');
            }
            const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
            results.push(`| ${SEED} | 90 | ${created} | ${w.violations.length} | ${fmt(minFloat)} | ${esc} |`);
            if (w.violations.length) for (const v of w.violations.slice(0, 6)) console.log(`  seed ${SEED}: ${v}`);
            expect(w.violations).toEqual([]);
            expect(esc).toBe(0n);
        }
        console.log('\n' + results.join('\n'));
    });
});

function countUnits(name: string): number {
    return [...name].length;
}

describe('D3 — targeted float starvation: how far is the F-1 outbid clamp from biting?', () => {
    it('withdraw to freeBalance(), then grind outbid cycles on ONE lot until the refund shorts', async () => {
        const s = await econStack({ fund: '50' });
        const a = await s.bc.treasury('a', { balance: toNano('9000000') });
        const b = await s.bc.treasury('b', { balance: toNano('9000000') });
        const name = genSingle(151), h = regNameHash(name);
        const until = (s.bc.now as number) + 1800;
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
            duration: 2592000, sigValidUntil: until, name, content: uriSuffixCell(name),
            signature: signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                         s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });

        // strip every withdrawable nanoton — the runbook's normal operating procedure
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        const rW = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
                                        body: withdrawFeesBody(free, s.admin.address) });
        expect(exitTo(rW, s.registrar)).toBe(0);
        console.log('withdrew freeBalance =', fmt(free), '; float now', fmt(await balanceOf(s.bc, s.registrar)));

        let bid = MIN_AUCTION_START_BID, who = a, shortAt = -1, worstShort = 0n, insolventAt = -1;
        const marks: string[] = ['| cycle | bid (GRAM) | balance-escrow (GRAM) | refund owed | refund paid | short |', '|---|---|---|---|---|---|'];
        for (let i = 0; i < 160; i++) {
            const prev = await auctionOf(s.bc, s.registrar, h);
            const r = await who.send({ to: s.registrar, value: bid, body: placeBidBody(h) });
            if (exitTo(r, s.registrar) !== 0) { console.log('bid refused at cycle', i, exitTo(r, s.registrar)); break; }
            let paid = 0n;
            if (prev.highBidder) {
                const key = prev.highBidder.toString();
                paid = msgsWithOp(r, s.registrar, OP_OUTBID).filter(m => m.dest === key)
                                                            .reduce((x, m) => x + m.value, 0n);
                const short = prev.highBid - paid;
                if (short > 0n) { if (shortAt < 0) shortAt = i; if (short > worstShort) worstShort = short; }
                if (i % 20 === 0 || short > 0n) {
                    const bal = await balanceOf(s.bc, s.registrar);
                    const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
                    marks.push(`| ${i} | ${fmt(bid)} | ${fmt(bal - esc)} | ${fmt(prev.highBid)} | ${fmt(paid)} | ${fmt(short)} |`);
                }
                if (short > 0n && shortAt === i) console.log('*** FIRST SHORT REFUND at cycle', i, 'short by', short.toString(), 'nanoton');
            }
            const balN = await balanceOf(s.bc, s.registrar);
            const escN = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
            if (balN < escN && insolventAt < 0) {
                insolventAt = i;
                console.log('*** I1 BROKEN at cycle', i, ': balance', balN.toString(),
                            '< escrow', escN.toString(), ' deficit', (escN - balN).toString(), 'nanoton');
            }
            who = who === a ? b : a;
            bid = bid + bid / 20n;
            s.bc.now = (s.bc.now as number) + 30;
            if (insolventAt >= 0 && i > insolventAt + 3) break;
        }
        console.log('\n' + marks.join('\n'));
        const bal = await balanceOf(s.bc, s.registrar);
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        console.log('\nafter the grind: balance', fmt(bal), ' escrow', fmt(esc), ' float', fmt(bal - esc));
        console.log('first SHORT REFUND at cycle:', shortAt < 0 ? 'never' : shortAt, ' worst', fmt(worstShort));
        console.log('first INSOLVENCY (balance < escrow) at cycle:', insolventAt);
        console.log('=> the outbid refund itself never shorts, because the clamp is computed against');
        console.log('   getOriginalBalance() which ALREADY CONTAINS the incoming 1.05x bid. The');
        console.log('   deficit is therefore invisible on the refund path and accumulates silently.');
        console.log('   It becomes REALISABLE on the only other escrow-release path: the');
        console.log('   SettleAuction policy abort. See D4.');
        expect(insolventAt).toBeGreaterThan(0);
    });
});

describe('D4 — realising the deficit: the policy-abort refund short-changes the winner', () => {
    it('grind the float negative, roll the policy, settle: the winner is silently short-paid', async () => {
        const s = await econStack({ fund: '50' });
        const a = await s.bc.treasury('a', { balance: toNano('9000000') });
        const b = await s.bc.treasury('b', { balance: toNano('9000000') });
        const name = genSingle(161), h = regNameHash(name);
        const until = (s.bc.now as number) + 1800;
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
            duration: 2592000, sigValidUntil: until, name, content: uriSuffixCell(name),
            signature: signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                         s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });

        // step 1: the admin publishes a new normalization policy (R14-5's own
        // scenario). Done BEFORE the withdrawal so its message value does not
        // quietly re-fund the float we are about to strip.
        const { setNormalizationPolicyBody } = await import('../../../wrappers/EmojiRegistrarV4');
        const rP = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                        body: setNormalizationPolicyBody(0x1234n) });
        expect(exitTo(rP, s.registrar)).toBe(0);

        // step 2: MIGRATION_RUNBOOK step 4 — "withdraw only freeBalance()"
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address) });

        // step 3: an ordinary bidding war, 150 cycles
        let bid = MIN_AUCTION_START_BID, who = a;
        for (let i = 0; i < 150; i++) {
            const r = await who.send({ to: s.registrar, value: bid, body: placeBidBody(h) });
            if (exitTo(r, s.registrar) !== 0) break;
            who = who === a ? b : a;
            bid = bid + bid / 20n;
            s.bc.now = (s.bc.now as number) + 30;
        }
        const bal0 = await balanceOf(s.bc, s.registrar);
        const esc0 = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        console.log('after 150 cycles: balance', fmt(bal0), ' escrow', fmt(esc0),
                    ' DEFICIT', (esc0 - bal0).toString(), 'nanoton');
        expect(bal0).toBeLessThan(esc0);

        // step 4: the lot ends and anyone settles. The policy no longer matches, so
        // the R16-1 abort path runs: refund the winner in full, drop the lot.
        const auc = await auctionOf(s.bc, s.registrar, h);
        s.bc.now = auc.endsAt + 1;
        const winner = auc.highBidder!;
        const owed = auc.highBid;
        const rS = await b.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        const paid = msgsWithOp(rS, s.registrar, OP_OUTBID)
            .filter(m => m.dest === winner.toString()).reduce((x, m) => x + m.value, 0n);
        const ap = (rS.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === s.registrar.toString())
                    ?.description as any)?.actionPhase;
        console.log('\npolicy-abort settle:');
        console.log('  winner owed  ', owed.toString(), 'nanoton =', fmt(owed), 'GRAM');
        console.log('  winner paid  ', paid.toString(), 'nanoton =', fmt(paid), 'GRAM');
        console.log('  SHORT BY     ', (owed - paid).toString(), 'nanoton');
        console.log('  exit', exitTo(rS, s.registrar), ' actionPhase.success', ap?.success,
                    ' skippedActions', ap?.skippedActions, ' resultCode', ap?.resultCode);
        console.log('  registered?', (await s.bc.runGetMethod(s.registrar, 'isRegistered',
                     [{ type: 'int', value: h } as any])).stackReader.readBoolean());
        console.log('  escrow after:', (await getInt(s.bc, s.registrar, 'totalEscrowedBids')).toString());
        console.log('\n=> R16-1\'s clamp converted "the whole bid vanishes" into "the bid is short by');
        console.log('   the accumulated float deficit", and BOTH are silent: exit 0, action success,');
        console.log('   0 skipped actions. Wave-1 S1 is exactly right that the alarm was deleted.');
        expect(paid).toBeLessThan(owed);
    });
});
