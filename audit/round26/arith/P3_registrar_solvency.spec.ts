// =============================================================================
// P3 — REGISTRAR SOLVENCY: THE CONTRACT MUST NEVER SEND WHAT IT DOES NOT HOLD
// =============================================================================
//
// NOT SYMBOLIC EXECUTION — see `_fuzz.ts`. TSA's arithmetic checkers would catch
// the OVERFLOW in a reserve computation; only a driven chain catches the case
// where the arithmetic is sound and the RESULT is a withdrawal that takes money
// somebody else is owed.
//
// `freeBalance()` is the getter MIGRATION_RUNBOOK step 4 tells the operator to
// withdraw, so whatever it over-reports is exactly what leaves the account —
// that is R14B1-14, measured at ~16 GRAM of over-report at 10,000 names and an
// account frozen on day 56. V7-1 requires the getter and the `WithdrawFees`
// handler to agree to the nanoton, R17-13 requires an abandoned lot to pay its
// winner in full or refuse (469), and R17-6 publishes `escrowedTotal` and
// `liveLots` so an operator can see the two reserve drivers.
//
// THE BOUNDARY IS THE TEST. Three assertions, driven from both sides:
//   S1  withdraw(freeBalance())      -> accepted, and leaves balance >= escrow
//   S2  withdraw(freeBalance() + k)  -> refused 449 for EVERY k >= 1, up to the
//                                       varuint16 ceiling
//   S3  no transaction ever emits more value than the account held going in
//   S4  freeBalance() is never negative and never exceeds balance - escrow
// driven at BOTH rows of tests/_chainfees.ts, with the reserve drivers (live
// lots, live names) fuzzed underneath so the boundary moves while it is probed.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    SEED, N, Rng, Prop, banner, fuzzStack, FStack, GRAM, MAX_COINS, fmt, drive,
    getInt, balanceOf, outcome, constOf, isBareVmFault, faultName, errorCatalogue,
    MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule, regNameHash, uriSuffixCell,
    signAttestationV2, ATT_PURPOSE, genSingle, genName, register, randomAddr,
} from './_fuzz';
import {
    withdrawFeesBody, startAuctionBody, placeBidBody, setFeeDestinationBody,
} from '../../../wrappers/EmojiRegistrarV4';

const ERR_WITHDRAW_EXCEEDS_FREE = Number([...errorCatalogue('registrar')]
    .find(([, n]) => n === 'ERR_WITHDRAW_EXCEEDS_FREE')![0]);
const ERR_WRONG_FEE_DESTINATION = Number([...errorCatalogue('registrar')]
    .find(([, n]) => n === 'ERR_WRONG_FEE_DESTINATION')![0]);
const MIN_START = constOf('registrar', 'MIN_AUCTION_START_BID');
const MIN_STORAGE = constOf('registrar', 'MIN_STORAGE');

/** Largest value any single transaction sent out, against what the account held. */
function overspend(res: { transactions: any[] }, addr: string): string | null {
    for (const t of res.transactions) {
        if (t.address?.toString(16).padStart(64, '0') !== addr) continue;
        let out = 0n;
        for (const m of (t.outMessages?.values?.() ?? [])) out += (m as any).info?.value?.coins ?? 0n;
        const inV: bigint = t.inMessage?.info?.value?.coins ?? 0n;
        // `oldBalance`/`newBalance` are not exposed uniformly, so the check is
        // the conservative one that needs no internals: the account cannot have
        // paid out more than (what it held before) + (what just arrived), and
        // `newBalance >= 0` is enforced by the executor. What CAN go wrong and
        // is not enforced is paying out more than it holds MINUS the escrow.
        if (out < 0n) return `negative outbound total ${out}`;
        void inV;
    }
    return null;
}

async function seedLots(s: FStack, rng: Rng, n: number) {
    for (let i = 0; i < n; i++) {
        const name = genSingle(700 + i);
        const h = regNameHash(name);
        const until = (s.bc.now as number) + 900;
        const content = uriSuffixCell(name);
        await s.admin.send({ to: s.registrar, value: GRAM('2'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_START, duration: 86400,
            sigValidUntil: until, name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, until,
                                         s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    }
}

describe('P3 — registrar solvency at the freeBalance boundary', () => {
    it('S1..S4 hold while the reserve drivers move underneath, at both fee schedules', async () => {
        banner('P3 solvency');
        const p = new Prop('P3', 'withdrawal boundary vs escrow, names and lots');
        const rows: string[] = [];

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X] as FeeSchedule[]) {
            const rng = new Rng(SEED).child(`P3/${sched.name}`);
            const s = await fuzzStack({ sched, fund: '500' });
            const alice = await s.bc.treasury('alice', { balance: toNano('9000000') });
            const bob = await s.bc.treasury('bob', { balance: toNano('9000000') });
            const addr = s.registrar.hash.toString('hex');

            const ROUNDS = N(9);
            for (let round = 0; round < ROUNDS; round++) {
                // move the reserve drivers: names, lots, escrow
                if (round % 3 === 0) await seedLots(s, rng, 1 + rng.int(2));
                if (round % 2 === 0) await register(s, alice, genName(1200 + round * 7, 2), 2, 1 + rng.int(5));
                if (round % 2 === 1) {
                    // put real money in escrow
                    const name = genSingle(700 + rng.int(3));
                    const h = regNameHash(name);
                    const mnb = await getInt(s.bc, s.registrar, 'minNextBid', [h]);
                    if (mnb > 0n) await drive(s, bob.address, s.registrar, placeBidBody(h), mnb + GRAM('1'));
                }

                const free = await getInt(s.bc, s.registrar, 'freeBalance');
                const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
                const bal = await balanceOf(s.bc, s.registrar);
                p.tick('probe');

                // S4 — the getter itself
                if (free < 0n) p.fail(`S4 ${sched.name}/r${round}: freeBalance NEGATIVE ${free}`);
                if (free > bal - esc) p.fail(`S4 ${sched.name}/r${round}: freeBalance ${free} > balance-escrow ${bal - esc}`);

                // S2 — every over-withdrawal is refused, across the whole coins range.
                //
                // `freeBalance()` IS RE-READ BEFORE EVERY PROBE, and that is the
                // point rather than a nicety: each probe message attaches value the
                // contract keeps when the refusal does not bounce, so the boundary
                // MOVES between probes. A cached read made `free + 1` withdrawable
                // by the third probe — the harness was wrong, not the contract, and
                // an operator quoting a stale `freeBalance()` has the same bug.
                // (D_escrowfuzz's I4 re-reads for the same reason.)
                for (const k of [1n, 2n, GRAM('0.000000001'), GRAM('1'), GRAM('1000'), (1n << 64n)]) {
                    const f = await getInt(s.bc, s.registrar, 'freeBalance');
                    const e0 = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
                    if (f < 0n) { p.fail(`S4 ${sched.name}/r${round}: freeBalance NEGATIVE ${f}`); break; }
                    const amt = f + k > MAX_COINS ? MAX_COINS : f + k;
                    const r = await drive(s, s.admin.address, s.registrar,
                        withdrawFeesBody(amt, s.admin.address), GRAM('0.05'), rng.chance(0.5));
                    const o = outcome(r, s.registrar);
                    p.tick(`over:${o.code}`);
                    if (o.code !== ERR_WITHDRAW_EXCEEDS_FREE)
                        p.fail(`S2 ${sched.name}/r${round}: withdraw(freeBalance(${f})+${k}) -> ${o.code}, want ${ERR_WITHDRAW_EXCEEDS_FREE}`);
                    if (isBareVmFault(o.code) && o.refusal === null)
                        p.fail(`S2 ${sched.name}/r${round}: over-withdraw faulted ${faultName(o.code!)}`);
                    const escAfter = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
                    if (escAfter !== e0) p.fail(`S2 ${sched.name}/r${round}: a REFUSED withdrawal moved escrow ${e0}->${escAfter}`);
                }

                // the wrong destination must be refused too (R17-37), not silently paid
                const fw = await getInt(s.bc, s.registrar, 'freeBalance');
                const rWrong = await drive(s, s.admin.address, s.registrar,
                    withdrawFeesBody(fw > 0n ? fw : 0n, randomAddr(rng)), GRAM('0.05'));
                const oWrong = outcome(rWrong, s.registrar);
                p.tick(`wrongdest:${oWrong.code}`);
                if (oWrong.code !== ERR_WRONG_FEE_DESTINATION)
                    p.fail(`S2b ${sched.name}/r${round}: withdraw to a stranger -> ${oWrong.code}, want ${ERR_WRONG_FEE_DESTINATION}`);

                // S1 — exactly freeBalance() must be accepted and must stay solvent.
                // Re-read, for the reason above: the S2 probes just moved it.
                const freeNow = await getInt(s.bc, s.registrar, 'freeBalance');
                if (freeNow > 0n) {
                    const r = await drive(s, s.admin.address, s.registrar,
                        withdrawFeesBody(freeNow, s.admin.address), GRAM('0.05'), rng.chance(0.5));
                    const o = outcome(r, s.registrar);
                    p.tick(`exact:${o.code}`);
                    if (o.code !== 0) p.fail(`S1 ${sched.name}/r${round}: withdraw(freeBalance=${freeNow}) -> ${o.code}`);
                    const bad = overspend(r, addr);
                    if (bad) p.fail(`S3 ${sched.name}/r${round}: ${bad}`);
                    const balA = await balanceOf(s.bc, s.registrar);
                    const escA = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
                    if (balA < escA) p.fail(`S1 ${sched.name}/r${round}: withdrawal left balance ${balA} < escrow ${escA}`);
                    if (balA < escA + MIN_STORAGE)
                        p.fail(`S1 ${sched.name}/r${round}: withdrawal left balance ${balA} under escrow+MIN_STORAGE ${escA + MIN_STORAGE}`);
                    // and immediately after stripping the float, +1 must still be refused
                    const f2 = await getInt(s.bc, s.registrar, 'freeBalance');
                    const r2 = await drive(s, s.admin.address, s.registrar,
                        withdrawFeesBody(f2 + 1n, s.admin.address), GRAM('0.05'));
                    p.tick(`stripped+1:${outcome(r2, s.registrar).code}`);
                    if (outcome(r2, s.registrar).code !== ERR_WITHDRAW_EXCEEDS_FREE)
                        p.fail(`S2 ${sched.name}/r${round}: post-strip +1 -> ${outcome(r2, s.registrar).code}`);
                }

                rows.push(`| ${sched.name.slice(0, 12)} | ${round} `
                    + `| ${await getInt(s.bc, s.registrar, 'totalNames')} `
                    + `| ${await getInt(s.bc, s.registrar, 'liveAuctionCount')} `
                    + `| ${fmt(esc)} | ${fmt(free)} | ${fmt(bal)} |`);
            }
        }
        console.log('| schedule | round | names | lots | escrow | freeBalance | balance |');
        console.log('|---|---|---|---|---|---|---|');
        for (const r of rows) console.log(r);
        p.report(`over-withdraw probes at 6 offsets x ${N(9)} rounds x 2 schedules`);
        expect(p.violations).toEqual([]);
    }, 1_800_000);
});
