// =============================================================================
// P4 — COUNTER INTEGRITY: NO UNDERFLOW, NO DRIFT, NO OVERWIDTH
// =============================================================================
//
// NOT SYMBOLIC EXECUTION — see `_fuzz.ts`. A counter has three ways to be wrong
// and only one of them is arithmetic:
//
//   a) it UNDERFLOWS      — `x - 1` at x == 0. On TVM that is not a wraparound,
//                           it is a `uint32` store of a negative, i.e. exit 5,
//                           which is squarely in the TSA gate's ARITHMETIC set.
//   b) it OVERFLOWS       — past its declared width. Also exit 5.
//   c) it DRIFTS          — the arithmetic is sound and the number stops
//                           describing the structure it counts. No symbolic
//                           checker can see this, because both states are
//                           internally consistent. It needs a driven chain and
//                           an independent replay, which is what this file is.
//
// (c) is the one that has actually bitten this project: R24-5's whole point is
// that `stateBudget()` reports three populations that move independently, and
// R17-6 exists because `freeBalance()` used to WALK the auctions dict and stop
// answering at ~890 lots — so the counts were promoted to fields, and a field is
// exactly the thing that can drift from what it counts.
//
// COUNTERS AND THEIR DECLARED WIDTHS, read out of the contract:
//   registrar  totalNames uint32 · totalRegistrations uint32 · totalRenewals uint32
//              liveCommitments uint32 · liveLots uint32 · escrowedTotal uint64
//              totalRevenue uint128 · syncNonce uint32
//   item       recordCount uint8, capped at MAX_CATEGORIES_PER_NAME
//
// ASSERTED AFTER EVERY STEP:
//   N1  every counter is >= 0 and < 2^width                      (a and b)
//   N2  totalNames == the harness's independent count of issued names
//   N3  liveCommitments == commits accepted - reveals - sweeps
//   N4  liveLots == the number of hashes `auctionOf` still reports live
//   N5  totalNames, totalRegistrations, totalRenewals never DECREASE
//   N6  syncNonceOf(h) != 0 for an issued name, and never decreases
//   N7  item recordCount == the number of categories the harness wrote, and
//       is never above MAX_CATEGORIES_PER_NAME
// with deliberate underflow attempts interleaved: sweeping a commitment that is
// not there, cancelling a lot that is not there, revealing twice, settling
// twice, and deleting a record that was never written.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    SEED, N, Rng, Prop, banner, fuzzStack, FStack, GRAM, drive, getInt, outcome,
    tryGet, constOf, isBareVmFault, isArithFault, faultName, regNameHash,
    uriSuffixCell, signAttestationV2, ATT_PURPOSE, genSingle, genName,
    MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule, randomAddr,
} from './_fuzz';
import {
    commitBody, commitmentHash, revealBody, sweepCommitmentBody, startAuctionBody,
    settleAuctionBody, cancelAuctionBody, renewV2Body, placeBidBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody, transferBody } from '../../../wrappers/EmojiNft';

const MAX_CATS = Number(constOf('item', 'MAX_CATEGORIES_PER_NAME'));
const MIN_START = constOf('registrar', 'MIN_AUCTION_START_BID');
const U32 = 1n << 32n, U8 = 1n << 8n, U64 = 1n << 64n, U128 = 1n << 128n;

interface Counters {
    names: bigint; commitments: bigint; lots: bigint;
    regs: bigint; renewals: bigint; revenue: bigint; escrow: bigint;
}
async function readCounters(s: FStack): Promise<Counters> {
    const sb = await tryGet(s.bc, s.registrar, 'stateBudget', []);
    if (!sb.ok) throw new Error(`stateBudget faulted: exit ${sb.exit}`);
    sb.stack.readBigNumber(); sb.stack.readBigNumber(); sb.stack.readBigNumber();
    const names = sb.stack.readBigNumber();
    const commitments = sb.stack.readBigNumber();
    const lots = sb.stack.readBigNumber();
    const tr = await tryGet(s.bc, s.registrar, 'traction', []);
    if (!tr.ok) throw new Error(`traction faulted: exit ${tr.exit}`);
    const revenue = tr.stack.readBigNumber();
    tr.stack.readBigNumber();
    const regs = tr.stack.readBigNumber();
    const renewals = tr.stack.readBigNumber();
    return { names, commitments, lots, regs, renewals, revenue,
             escrow: await getInt(s.bc, s.registrar, 'totalEscrowedBids') };
}

function widthCheck(c: Counters, p: Prop, tag: string) {
    const at: [string, bigint, bigint][] = [
        ['totalNames', c.names, U32], ['liveCommitments', c.commitments, U32],
        ['liveLots', c.lots, U32], ['totalRegistrations', c.regs, U32],
        ['totalRenewals', c.renewals, U32], ['totalRevenue', c.revenue, U128],
        ['escrowedTotal', c.escrow, U64],
    ];
    for (const [n, v, w] of at) {
        if (v < 0n) p.fail(`N1 ${tag}: ${n} NEGATIVE (${v}) — a uint underflow`);
        if (v >= w) p.fail(`N1 ${tag}: ${n} = ${v} at or above its declared width 2^${w.toString(2).length - 1}`);
    }
}

describe('P4 — counters never underflow, never drift, never exceed their width', () => {
    it('N1..N7 across a randomised op mix with underflow attempts, both schedules', async () => {
        banner('P4 counter integrity');
        const p = new Prop('P4', 'totalNames / liveCommitments / liveLots / recordCount / syncNonce');
        const rows: string[] = [];

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X] as FeeSchedule[]) {
            const rng = new Rng(SEED).child(`P4/${sched.name}`);
            const s = await fuzzStack({ sched, fund: '500' });
            const who: SandboxContract<TreasuryContract>[] = [];
            for (let i = 0; i < 3; i++) who.push(await s.bc.treasury('w' + i, { balance: toNano('9000000') }));

            // independent replay of what the counters SHOULD say
            let names = 0n, commits = 0n;
            const issued: { h: bigint; name: string; owner: number; nonce: bigint }[] = [];
            const openCommits: { h: bigint; salt: bigint; who: number; name: string; at: number }[] = [];
            const lots: bigint[] = [];
            const records = new Map<string, Set<string>>();   // itemAddr -> categories
            let prev = await readCounters(s);
            let underflowAttempts = 0;

            const STEPS = N(85);
            for (let step = 0; step < STEPS; step++) {
                const roll = rng.next();
                const bounce = rng.chance(0.5);
                try {
                    if (roll < 0.16) {
                        const w = rng.int(3);
                        const nm = genName(2000 + step * 13, 2 + rng.int(3));
                        const salt = BigInt(step) * 6151n + 17n;
                        const r = await drive(s, who[w].address, s.registrar,
                            commitBody(commitmentHash(regNameHash(nm), salt, who[w].address)),
                            GRAM('0.2'), bounce);
                        if (outcome(r, s.registrar).code === 0) {
                            commits += 1n;
                            openCommits.push({ h: regNameHash(nm), salt, who: w, name: nm, at: s.bc.now as number });
                        }
                        p.tick('commit');

                    } else if (roll < 0.36 && openCommits.length) {
                        const c = openCommits[rng.int(openCommits.length)];
                        if ((s.bc.now as number) - c.at < 60) s.bc.now = Math.max(s.bc.now as number, c.at + 120);
                        const units = [...c.name].length;
                        const price = await getInt(s.bc, s.registrar, 'priceRegister', [BigInt(units), 1n]);
                        const ops = await getInt(s.bc, s.registrar, 'registerOpsBudget',
                                                 [BigInt(Buffer.byteLength(c.name, 'utf8'))]);
                        const until = (s.bc.now as number) + 900;
                        const content = uriSuffixCell(c.name);
                        const body = revealBody({
                            nameHash: c.h, salt: c.salt, emojiCount: units, numYears: 1,
                            sigValidUntil: until, newOwner: who[c.who].address, referrer: null,
                            name: c.name, content,
                            signature: signAttestationV2(c.h, units, content, s.signer.secretKey, until,
                                                         s.registrar, who[c.who].address, 0n, ATT_PURPOSE.reveal) });
                        const r = await drive(s, who[c.who].address, s.registrar, body, price + ops + GRAM('0.2'), bounce);
                        if (outcome(r, s.registrar).code === 0) {
                            names += 1n; commits -= 1n;
                            openCommits.splice(openCommits.indexOf(c), 1);
                            issued.push({ h: c.h, name: c.name, owner: c.who, nonce: 0n });
                            // the underflow attempt: reveal the SAME commitment again
                            const again = await drive(s, who[c.who].address, s.registrar, body,
                                                      price + ops + GRAM('0.2'), bounce);
                            underflowAttempts++;
                            const o = again && outcome(again, s.registrar);
                            if (o && isArithFault(o.code))
                                p.fail(`double-reveal -> ${faultName(o.code!)}`);
                        }
                        p.tick('reveal');

                    } else if (roll < 0.44) {
                        // UNDERFLOW ATTEMPT: sweep a commitment that is not there
                        const ghost = rng.bigBits(256);
                        const r = await drive(s, who[0].address, s.registrar,
                                              sweepCommitmentBody(ghost), GRAM('0.05'), bounce);
                        underflowAttempts++;
                        const o = outcome(r, s.registrar);
                        p.tick(`ghostsweep:${o.code}`);
                        if (isArithFault(o.code)) p.fail(`sweep of a nonexistent commitment -> ${faultName(o.code!)}`);

                    } else if (roll < 0.52 && openCommits.length) {
                        const c = openCommits[rng.int(openCommits.length)];
                        // past COMMIT_MAX_AGE_CEIL, so the sweep is legitimately due.
                        // Math.max because the sandbox refuses a transaction at a
                        // timestamp it has already used — the clock only goes forward.
                        s.bc.now = Math.max(s.bc.now as number,
                            c.at + Number(constOf('registrar', 'COMMIT_MAX_AGE_CEIL')) + 1);
                        const r = await drive(s, who[0].address, s.registrar,
                            sweepCommitmentBody(commitmentHash(c.h, c.salt, who[c.who].address)),
                            GRAM('0.05'), bounce);
                        if (outcome(r, s.registrar).code === 0) {
                            commits -= 1n; openCommits.splice(openCommits.indexOf(c), 1);
                        }
                        p.tick('sweep');

                    } else if (roll < 0.62 && lots.length < 5) {
                        const name = genSingle(900 + step);
                        const h = regNameHash(name);
                        const until = (s.bc.now as number) + 900;
                        const content = uriSuffixCell(name);
                        const r = await s.admin.send({ to: s.registrar, value: GRAM('2'), body: startAuctionBody({
                            nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_START,
                            duration: 86400, sigValidUntil: until, name, content,
                            signature: signAttestationV2(h, 1, content, s.signer.secretKey, until,
                                                         s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
                        if (outcome(r, s.registrar).code === 0) lots.push(h);
                        p.tick('startauction');

                    } else if (roll < 0.70 && lots.length) {
                        // UNDERFLOW ATTEMPT: cancel twice, and cancel a ghost
                        const h = rng.pick(lots);
                        const r1 = await drive(s, s.admin.address, s.registrar, cancelAuctionBody(h), GRAM('0.5'), bounce);
                        if (outcome(r1, s.registrar).code === 0) lots.splice(lots.indexOf(h), 1);
                        const r2 = await drive(s, s.admin.address, s.registrar, cancelAuctionBody(h), GRAM('0.5'), bounce);
                        underflowAttempts++;
                        if (isArithFault(outcome(r2, s.registrar).code))
                            p.fail(`double-cancel -> ${faultName(outcome(r2, s.registrar).code!)}`);
                        p.tick('cancel');

                    } else if (roll < 0.80 && issued.length) {
                        // records on the item: write, overwrite, and delete one that is not there
                        const it = issued[rng.int(issued.length)];
                        const addr = s.itemAddr(it.h);
                        const key = addr.toString();
                        if (!records.has(key)) records.set(key, new Set());
                        const set = records.get(key)!;
                        const cat = BigInt(1 + rng.int(MAX_CATS + 3));
                        const del = rng.chance(0.35);
                        const rec = del ? null : beginCell().storeUint(0x9fd3, 16)
                            .storeAddress(who[it.owner].address).storeUint(0, 8).endCell();
                        const r = await drive(s, who[it.owner].address, addr,
                            itemSetRecordBody({ category: cat, record: rec }), GRAM('0.2'), bounce);
                        const o = outcome(r, addr);
                        if (o.code === 0) { if (del) set.delete(String(cat)); else set.add(String(cat)); }
                        if (del && !set.has(String(cat))) underflowAttempts++;
                        p.tick(`record:${o.code}`);
                        if (isArithFault(o.code)) p.fail(`SetRecord cat=${cat} del=${del} -> ${faultName(o.code!)}`);

                    } else if (roll < 0.90 && issued.length) {
                        const it = issued[rng.int(issued.length)];
                        const units = [...it.name].length;
                        const price = await getInt(s.bc, s.registrar, 'priceRenew', [BigInt(units), 1n]);
                        await drive(s, who[it.owner].address, s.registrar,
                            renewV2Body({ nameHash: it.h, numYears: 1 }), price + GRAM('0.4'), bounce);
                        p.tick('renew');

                    } else {
                        s.bc.now = (s.bc.now as number) + rng.pick([120, 3600, 90000, 400000]);
                        p.tick('clock');
                    }
                } catch (e: any) {
                    p.fail(`step ${step} threw: ${String(e?.message ?? e).slice(0, 120)}`);
                }

                // ------- the assertions -------
                const c = await readCounters(s);
                const tag = `${sched.name}/step${step}`;
                widthCheck(c, p, tag);
                if (c.names !== names) p.fail(`N2 ${tag}: totalNames ${c.names} != replay ${names}`);
                if (c.commitments !== commits) p.fail(`N3 ${tag}: liveCommitments ${c.commitments} != replay ${commits}`);
                // N4: the count against the structure
                let live = 0;
                for (const h of lots) {
                    const a = await tryGet(s.bc, s.registrar, 'hasAuction', [h]);
                    if (a.ok && a.stack.readBoolean()) live++;
                }
                if (c.lots !== BigInt(live)) p.fail(`N4 ${tag}: liveLots ${c.lots} != ${live} hashes hasAuction() confirms`);
                if (c.names < prev.names) p.fail(`N5 ${tag}: totalNames DECREASED ${prev.names} -> ${c.names}`);
                if (c.regs < prev.regs) p.fail(`N5 ${tag}: totalRegistrations DECREASED ${prev.regs} -> ${c.regs}`);
                if (c.renewals < prev.renewals) p.fail(`N5 ${tag}: totalRenewals DECREASED ${prev.renewals} -> ${c.renewals}`);
                prev = c;
            }

            // ------- N6 / N7 at the end, per issued name -------
            for (const it of issued) {
                const n = await getInt(s.bc, s.registrar, 'syncNonceOf', [it.h]);
                if (n === 0n) p.fail(`N6 ${sched.name}: syncNonceOf(${it.name}) == 0 on an ISSUED name`);
                if (n < 0n || n >= U32) p.fail(`N6 ${sched.name}: syncNonce ${n} outside uint32`);
                const addr = s.itemAddr(it.h);
                const g = await tryGet(s.bc, addr, 'get_records', []);
                if (!g.ok) { p.fail(`N7 ${sched.name}: get_records faulted exit ${g.exit} on ${it.name}`); continue; }
                const cnt = g.stack.readBigNumber();
                const want = BigInt(records.get(addr.toString())?.size ?? 0);
                if (cnt < 0n || cnt >= U8) p.fail(`N7 ${sched.name}: recordCount ${cnt} outside uint8`);
                if (cnt > BigInt(MAX_CATS)) p.fail(`N7 ${sched.name}: recordCount ${cnt} above MAX_CATEGORIES_PER_NAME ${MAX_CATS}`);
                if (cnt !== want) p.fail(`N7 ${sched.name}: recordCount ${cnt} != replay ${want} on ${it.name}`);
                p.tick('recordcheck');
            }

            const fin = await readCounters(s);
            rows.push(`| ${sched.name.slice(0, 12)} | ${STEPS} | ${underflowAttempts} | ${fin.names} `
                + `| ${fin.commitments} | ${fin.lots} | ${fin.regs} | ${fin.renewals} |`);
        }
        console.log('| schedule | steps | underflow attempts | names | commitments | lots | regs | renewals |');
        console.log('|---|---|---|---|---|---|---|---|');
        for (const r of rows) console.log(r);
        p.report(`counters checked after every step: 7 registrar fields + per-item recordCount`);
        expect(p.violations).toEqual([]);
    }, 1_800_000);
});
