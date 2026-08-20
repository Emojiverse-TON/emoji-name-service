// =============================================================================
// P2 — ESCROW CONSERVATION UNDER ADVERSARIAL INTERLEAVING
// =============================================================================
//
// NOT SYMBOLIC EXECUTION. See the header of `_fuzz.ts`: `scripts/tsa-gate.mjs`
// SKIPS on the R26 build because its ratchet was measured on R25, and this
// campaign samples where TSA proves. What this file adds that TSA could not is
// SEQUENCES: an arithmetic checker looks at one transaction, and escrow
// conservation is a property of an interleaving.
//
// -----------------------------------------------------------------------------
// THIS EXTENDS audit/round17/econ/D_escrowfuzz.spec.ts — IT DOES NOT REPEAT IT
// -----------------------------------------------------------------------------
// D1/D2 already run a seeded 260-step lifecycle and check, after every step:
//   I1 balance >= escrow, I2 balance >= escrow + MIN_STORAGE,
//   I3 escrow == the harness's own replayed ledger,
//   I4 freeBalance() agrees with WithdrawFees, I5 every bid refunded or converted.
// Its failure injection is: a hostile withdrawal to exactly freeBalance(), a
// masterchain bidder, reveal/renew races, and two settlers on one lot.
//
// FIVE THINGS D DOES NOT DO, AND THEY ARE THIS FILE:
//
//   E1  BOTH FEE SCHEDULES. D runs `legacyFees` only. A refund clamp is a
//       function of what a send COSTS, so the live row (6x cheaper since
//       2026-04-29) is a different arithmetic regime, not a cheaper one.
//   E2  STRUCTURAL, not ledger, conservation. D compares `totalEscrowedBids()`
//       to a ledger the harness maintains. This compares it to the CONTRACT'S
//       OWN per-lot view — the sum of `auctionOf(h).highBid` over every lot the
//       contract still reports live. A field and the structure it summarises can
//       only be checked against each other; that is R17-6's whole reason for
//       publishing `escrowedTotal` as a field, and nothing checked the two agree.
//   E3  BOUNCE-STRIPPED SENDS. Every send in D sets the default bounce bit. R8-12
//       measured a real wallet stripping it, and the entire R8-12 / R17-35 /
//       R26-4 refund doctrine exists for that population. Half of everything
//       here is sent non-bounceable.
//   E4  SETTLES OF LOTS THAT DO NOT EXIST, and duplicate settles of ones that
//       just did. D races two settlers on a LIVE lot; it never settles a hash
//       that was never listed, nor re-settles after the lot is gone.
//   E5  UNDER-FUNDED MESSAGES at every op, not just at the bid.
//
// THE INVARIANT SET (checked after EVERY step, both schedules):
//   C1  escrow == sum over live lots WITH A BIDDER of auctionOf(h).highBid
//                                                                   (structural)
//   C2  balance >= escrow                                           (hard solvency)
//   C3  liveAuctionCount() == the number of lots auctionOf calls live
//   C4  escrow == 0 whenever no lot remains
//   C5  escrow never negative, never above the balance, never > 2^120-1
import { describe, it, expect } from 'vitest';
import { Address, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    SEED, SCALE, N, Rng, Prop, banner, fuzzStack, FStack, GRAM, MAX_COINS, fmt,
    getInt, balanceOf, outcome, tryGet, isBareVmFault, faultName, constOf,
    MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule, regNameHash, uriSuffixCell,
    signAttestationV2, ATT_PURPOSE, genSingle, genName, register, drive, randomAddr,
} from './_fuzz';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    withdrawFeesBody, commitBody, commitmentHash, sweepCommitmentBody,
} from '../../../wrappers/EmojiRegistrarV4';

const MIN_START = constOf('registrar', 'MIN_AUCTION_START_BID');
const MIN_DUR = Number(constOf('registrar', 'AUCTION_MIN_DURATION'));
const MAX_DUR = Number(constOf('registrar', 'AUCTION_MAX_DURATION'));
const MIN_STORAGE = constOf('registrar', 'MIN_STORAGE');

interface Lot { name: string; h: bigint }

/**
 * The contract's own view of one lot.
 *
 * FIELD ORDER IS READ OFF THE GETTER'S OWN COMMENT, not remembered:
 *   `// live auction state: (highBidder, highBid, startBid, endsAt, numYears)`
 * Getting it wrong is not a subtle failure — an earlier draft of this file read
 * `startBid` as `endsAt`, set `bc.now` to 150,000,000,000 and took the emulator
 * out with "Can't decode other params".
 */
async function lotState(s: FStack, h: bigint) {
    const r = await tryGet(s.bc, s.registrar, 'auctionOf', [h]);
    if (!r.ok) return null;
    const st = r.stack;
    const highBidder = st.readAddressOpt();
    const highBid = st.readBigNumber();
    const startBid = st.readBigNumber();
    const endsAt = Number(st.readBigNumber());
    const numYears = Number(st.readBigNumber());
    return { highBidder, highBid, startBid, endsAt, numYears };
}

/**
 * Every lot the contract still reports, and what it says is ESCROWED on them.
 *
 * `highBid` on an UNBID lot is the reserve, not money anybody has paid — the
 * contract's own `minNextBid` says so (`if (a.highBidder == null) return
 * a.highBid`), and `escrowedTotal` counts only real bidder money. So the
 * structural sum is over lots with a `highBidder`, and a lot that is listed at
 * 150 GRAM with nobody on it contributes zero. An earlier draft summed all of
 * them and reported 60 "violations" that were the harness misreading the getter.
 */
async function liveLedger(s: FStack, tracked: Lot[]): Promise<{ sum: bigint; live: Lot[]; bid: number }> {
    let sum = 0n, bid = 0;
    const live: Lot[] = [];
    const seen = new Set<string>();
    for (const l of tracked) {
        const k = l.h.toString();
        if (seen.has(k)) continue;
        seen.add(k);
        const has = await tryGet(s.bc, s.registrar, 'hasAuction', [l.h]);
        if (!has.ok || !has.stack.readBoolean()) continue;
        const a = await lotState(s, l.h);
        if (!a) continue;
        live.push(l);
        if (a.highBidder) { sum += a.highBid; bid++; }
    }
    return { sum, live, bid };
}

async function check(s: FStack, tracked: Lot[], p: Prop, tag: string) {
    const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
    const bal = await balanceOf(s.bc, s.registrar);
    const cnt = await getInt(s.bc, s.registrar, 'liveAuctionCount');
    const { sum, live, bid } = await liveLedger(s, tracked);
    if (esc !== sum) p.fail(`C1 ${tag}: escrowedTotal ${esc} != sum of live high bids ${sum} `
        + `(${live.length} lots, ${bid} of them bid on)`);
    if (bal < esc) p.fail(`C2 ${tag}: balance ${bal} < escrow ${esc}`);
    if (cnt !== BigInt(live.length)) p.fail(`C3 ${tag}: liveAuctionCount ${cnt} != ${live.length} lots hasAuction() confirms`);
    if (live.length === 0 && esc !== 0n) p.fail(`C4 ${tag}: no lots remain but escrow is ${esc}`);
    if (esc < 0n) p.fail(`C5 ${tag}: escrow NEGATIVE ${esc}`);
    if (esc > MAX_COINS) p.fail(`C5 ${tag}: escrow ${esc} above the varuint16 ceiling`);
    return { esc, bal, live };
}

async function startLot(s: FStack, rng: Rng, i: number, dur: number): Promise<Lot | null> {
    const name = genSingle(300 + i);
    const h = regNameHash(name);
    const until = (s.bc.now as number) + 900;
    const content = uriSuffixCell(name);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('2'), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: 1 + rng.int(5), startBid: MIN_START,
        duration: dur, sigValidUntil: until, name, content,
        signature: signAttestationV2(h, 1, content, s.signer.secretKey, until,
                                     s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    return outcome(r, s.registrar).code === 0 ? { name, h } : null;
}

describe('P2 — escrow conservation across randomised interleavings, both fee schedules', () => {
    it('C1..C5 hold after every step, and escrow is exactly 0 at the drain', async () => {
        banner('P2 escrow conservation');
        const p = new Prop('P2', 'escrow == sum of live high bids; 0 when no lot remains');
        const summary: string[] = [];

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X] as FeeSchedule[]) {
            for (let seedIdx = 0; seedIdx < N(2); seedIdx++) {
                const rng = new Rng(SEED).child(`P2/${sched.name}/${seedIdx}`);
                const s = await fuzzStack({ sched, fund: '600' });
                const bidders: SandboxContract<TreasuryContract>[] = [];
                for (let i = 0; i < 5; i++) bidders.push(await s.bc.treasury('b' + i, { balance: toNano('9000000') }));
                const tracked: Lot[] = [];
                const dead: bigint[] = [];          // hashes of lots that are gone
                let minFloat = 1n << 100n;
                let injected = 0;

                const STEPS = N(110);
                for (let step = 0; step < STEPS; step++) {
                    const roll = rng.next();
                    const bounce = rng.chance(0.5);          // E3
                    try {
                        if (roll < 0.12 && tracked.length < 7) {
                            const l = await startLot(s, rng, step + seedIdx * 1000, rng.pick([MIN_DUR, MIN_DUR * 2, 86400, MAX_DUR]));
                            if (l) tracked.push(l);
                            p.tick('start');

                        } else if (roll < 0.46 && tracked.length) {
                            const l = rng.pick(tracked);
                            const mnb = await getInt(s.bc, s.registrar, 'minNextBid', [l.h]);
                            // E5: a quarter of all bids are DELIBERATELY under-funded
                            const amt = rng.chance(0.25) ? (mnb > 0n ? mnb - 1n : 1n)
                                                         : mnb + BigInt(rng.int(4)) * GRAM('0.5');
                            const r = await drive(s, rng.pick(bidders).address, s.registrar,
                                                  placeBidBody(l.h), amt, bounce);
                            p.tick(`bid:${outcome(r, s.registrar).code}`);

                        } else if (roll < 0.58 && tracked.length) {
                            const l = rng.pick(tracked);
                            const r = await drive(s, rng.pick(bidders).address, s.registrar,
                                settleAuctionBody(l.h), rng.chance(0.3) ? GRAM('0.001') : GRAM('0.4'), bounce);
                            const o = outcome(r, s.registrar);
                            p.tick(`settle:${o.code}`);
                            if (o.code === 0) {
                                // E4: settle it AGAIN, immediately, and later
                                const again = await drive(s, rng.pick(bidders).address, s.registrar,
                                                          settleAuctionBody(l.h), GRAM('0.4'), bounce);
                                p.tick(`resettle:${outcome(again, s.registrar).code}`);
                                injected++;
                                const idx = tracked.indexOf(l);
                                if (idx >= 0) { tracked.splice(idx, 1); dead.push(l.h); }
                            }

                        } else if (roll < 0.62) {
                            // E4: settle / cancel a hash that was NEVER listed
                            const ghost = rng.chance(0.5) && dead.length ? rng.pick(dead)
                                                                         : rng.bigBits(256);
                            const body = rng.chance(0.5) ? settleAuctionBody(ghost) : cancelAuctionBody(ghost);
                            const r = await drive(s, rng.chance(0.5) ? s.admin.address : bidders[0].address,
                                                  s.registrar, body, GRAM('0.4'), bounce);
                            const o = outcome(r, s.registrar);
                            p.tick(`ghost:${o.code}`);
                            injected++;
                            if (isBareVmFault(o.code) && o.refusal === null)
                                p.fail(`ghost settle/cancel -> ${faultName(o.code!)} (uncatalogued)`);

                        } else if (roll < 0.70 && tracked.length) {
                            const l = rng.pick(tracked);
                            const r = await drive(s, s.admin.address, s.registrar,
                                                  cancelAuctionBody(l.h), GRAM('0.4'), bounce);
                            const o = outcome(r, s.registrar);
                            p.tick(`cancel:${o.code}`);
                            if (o.code === 0) { tracked.splice(tracked.indexOf(l), 1); dead.push(l.h); }

                        } else if (roll < 0.80) {
                            const free = await getInt(s.bc, s.registrar, 'freeBalance');
                            const amt = rng.pick([free, free + 1n, free / 2n, MAX_COINS, 0n]);
                            if (amt >= 0n) {
                                const r = await drive(s, s.admin.address, s.registrar,
                                    withdrawFeesBody(amt, s.admin.address), GRAM('0.05'), bounce);
                                p.tick(`withdraw:${outcome(r, s.registrar).code}`);
                            }

                        } else if (roll < 0.88) {
                            // commitments and sweeps churn `liveCommitments` alongside the lots
                            const who = rng.pick(bidders);
                            const nm = genName(900 + step, 2);
                            const salt = BigInt(step) * 7919n + 13n;
                            const r = await drive(s, who.address, s.registrar,
                                commitBody(commitmentHash(regNameHash(nm), salt, who.address)),
                                rng.chance(0.3) ? GRAM('0.001') : GRAM('0.2'), bounce);
                            p.tick(`commit:${outcome(r, s.registrar).code}`);
                            if (rng.chance(0.4)) {
                                const sw = await drive(s, who.address, s.registrar,
                                    sweepCommitmentBody(commitmentHash(regNameHash(nm), salt, who.address)),
                                    GRAM('0.05'), bounce);
                                p.tick(`sweep:${outcome(sw, s.registrar).code}`);
                            }

                        } else {
                            s.bc.now = (s.bc.now as number)
                                + rng.pick([60, 3600, 21600, 86400, MIN_DUR + 1, MAX_DUR + 1]);
                            p.tick('clock');
                        }
                    } catch (e: any) {
                        p.fail(`step ${step} threw: ${String(e?.message ?? e).slice(0, 120)}`);
                    }

                    const { esc, bal } = await check(s, [...tracked, ...dead.map(h => ({ name: '', h }))],
                                                     p, `${sched.name}/s${seedIdx}/step${step}`);
                    if (bal - esc < minFloat) minFloat = bal - esc;
                }

                // ---- drain: force every remaining lot to a terminal state ----
                //
                // Bounded retry rather than one pass: a settle can legitimately be
                // refused (431 the lot is still live, 483 the unbid reclaim window
                // has not elapsed), and the point of the drain is to reach the state
                // where C4 has teeth — no lot left, so escrow must be exactly 0.
                const all = () => [...tracked, ...dead.map(h => ({ name: '', h }))];
                for (let pass = 0; pass < 4; pass++) {
                    const { live } = await liveLedger(s, all());
                    if (!live.length) break;
                    for (const l of live) {
                        const a = await lotState(s, l.h);
                        if (!a) continue;
                        if (a.highBidder) {
                            // the clock only ever goes forward — the sandbox refuses
                            // a second transaction at a timestamp it has already used
                            s.bc.now = Math.max(s.bc.now as number, a.endsAt + 1);
                            await s.admin.send({ to: s.registrar, value: GRAM('0.6'), body: settleAuctionBody(l.h) });
                        } else {
                            s.bc.now = (s.bc.now as number) + Number(constOf('registrar', 'UNBID_RECLAIM_WINDOW')) + 1;
                            await s.admin.send({ to: s.registrar, value: GRAM('0.6'), body: cancelAuctionBody(l.h) });
                        }
                        const i = tracked.indexOf(l);
                        if (i >= 0) tracked.splice(i, 1);
                        if (!dead.includes(l.h)) dead.push(l.h);
                        // the union, not just the drained ones: C1/C3/C4 compare the
                        // contract's aggregate against EVERY hash this run has ever
                        // listed, so a lot still awaiting its turn must be in the set
                        await check(s, all(), p, `${sched.name}/s${seedIdx}/drain${pass}`);
                    }
                }

                const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
                const cnt = await getInt(s.bc, s.registrar, 'liveAuctionCount');
                if (cnt !== 0n) p.fail(`drain ${sched.name}/s${seedIdx}: ${cnt} lots survived 4 drain passes`);
                if (esc !== 0n) p.fail(`C4 drain ${sched.name}/s${seedIdx}: escrow is ${esc} with ${cnt} lots left`);
                if (minFloat <= 0n) p.fail(`C2 ${sched.name}/s${seedIdx}: min(balance-escrow) fell to ${minFloat}`);
                summary.push(`| ${sched.name} | ${seedIdx} | ${STEPS} | ${injected} | ${fmt(minFloat)} | ${esc} | ${cnt} |`);
            }
        }

        console.log('| schedule | seed# | steps | injected failures | min(bal-escrow) | final escrow | final lots |');
        console.log('|---|---|---|---|---|---|---|');
        for (const r of summary) console.log(r);
        p.report(`schedules=2 runs=${N(2) * 2} bounce-stripped=~50% of every send`);
        expect(p.violations).toEqual([]);
    }, 1_800_000);
});
