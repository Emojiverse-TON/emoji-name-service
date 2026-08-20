// R17-ECON F — RENT AND PRICE ECONOMICS AS AN ATTACK SURFACE.
//
// Wave-1's G4/G5 give the mechanics (the rent reserve is sized against one
// param-18 row; an 8-record item freezes at 3.70 years inside a 10-year term).
// This file is the money side of the same facts, plus two things nobody has
// costed: the `names` map is APPEND-ONLY, and the anti-bloat sweeper market can
// be switched off by an ATTACKER rather than only by admin inventory.
import { describe, it, expect } from 'vitest';
import { Address, Cell, toNano } from '@ton/core';
import {
    econStack, EconStack, GRAM, genName, genSingle, regNameHash, uriSuffixCell, exitTo, getInt,
    balanceOf, fmt, received, msgsWithOp, OP_SWEEP_BOUNTY, YEAR, GRACE,
    RENT_RESERVE_PER_NAME, MIN_AUCTION_START_BID, AUCTION_OPS_RESERVE, mulberry32,
} from './_e17';
import { rentPerYear, accountState, SCHEDULES, readParam18 } from '../gas/_g17';
import {
    commitBody, commitmentHash, revealBody, signAttestationV2, ATT_PURPOSE,
    startAuctionBody, placeBidBody, sweepCommitmentBody, withdrawFeesBody,
    makePermanentBody, renewV2Body, setPermanentPriceBody, setPartnerBody, setReferrerRateBody,
    setFirstYearPriceBody,
} from '../../../wrappers/EmojiRegistrarV4';

async function register(s: EconStack, who: any, name: string, units: number, years = 1, salt = 1n) {
    const h = regNameHash(name);
    await who.send({ to: s.registrar, value: GRAM('0.05'),
                     body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now = (s.bc.now as number) + 61;
    const price = await getInt(s.bc, s.registrar, 'priceRegister', [BigInt(units), BigInt(years)]);
    const ops = await getInt(s.bc, s.registrar, 'registerOpsBudget', [BigInt(Buffer.byteLength(name, 'utf8'))]);
    const until = (s.bc.now as number) + 1800;
    const sig = signAttestationV2(h, units, uriSuffixCell(name), s.signer.secretKey, until,
                                  s.registrar, who.address, 0n, ATT_PURPOSE.reveal);
    const r = await who.send({ to: s.registrar, value: price + ops, body: revealBody({
        nameHash: h, salt, emojiCount: units, numYears: years, sigValidUntil: until,
        newOwner: who.address, referrer: null, name, content: uriSuffixCell(name), signature: sig }) });
    return { r, h, price, ops };
}

describe('F — rent, permanence and price economics', () => {

    it('F1 what RENT_RESERVE_PER_NAME actually buys, on both shipped param-18 rows', async () => {
        const s = await econStack({ withCollection: false, withResolver: false, fund: '2000' });
        const buyer = await s.bc.treasury('buyer', { balance: toNano('900000') });
        const rows = readParam18(s.bc);
        console.log('param 18 rows on this chain:', rows.map(r => `utime>=${r.utimeSince} bit=${r.bitPricePs} cell=${r.cellPricePs}`).join(' | '));

        const a0 = await accountState(s.bc, s.registrar);
        const N = 24;
        for (let i = 0; i < N; i++) await register(s, buyer, genName(600 + i, 2), 2, 1, BigInt(1000 + i));
        const a1 = await accountState(s.bc, s.registrar);
        const dCells = (a1.cells - a0.cells) / N, dBits = (a1.bits - a0.bits) / N;
        console.log(`per registered name: +${dCells.toFixed(3)} cells, +${dBits.toFixed(1)} bits (measured over ${N})`);

        const out = ['| param-18 row | rent / name / year | years funded by 0.0016 GRAM | 10-yr term cost |', '|---|---|---|---|'];
        for (const sch of SCHEDULES) {
            // measure the whole delta then divide, so no fractional cell count is needed
            const perYearAll = rentPerYear(a1.cells - a0.cells, a1.bits - a0.bits, sch);
            const perYear = Number(perYearAll) / N;
            const years = perYear > 0 ? Number(RENT_RESERVE_PER_NAME) / perYear : Infinity;
            out.push(`| ${sch.label} | ${(perYear / 1e9).toFixed(9)} | ${years.toFixed(2)} | ${(perYear * 10 / 1e9).toFixed(9)} |`);
        }
        console.log('\n' + out.join('\n'));
        console.log('\nRENT_RESERVE_PER_NAME =', fmt(RENT_RESERVE_PER_NAME), 'GRAM, withheld ONCE at issuance.');
        console.log('MAX_TOTAL_TERM is 10 years and a PERMANENT name has no term at all.');
        console.log('=> on the gen-zerostate row the reserve is short of even the sellable term;');
        console.log('   on the mainnet row it is comfortable. The reserve does not know which row is live.');
        expect(dCells).toBeGreaterThan(0);
    });

    it('F2 the `names` map is APPEND-ONLY: totalNames is LIFETIME issuance, and it never falls', async () => {
        const s = await econStack({ withCollection: false, withResolver: false, fund: '500' });
        const alice = await s.bc.treasury('alice', { balance: toNano('900000') });
        const bob = await s.bc.treasury('bob', { balance: toNano('900000') });
        const name = genName(700, 2);
        const t0 = await getInt(s.bc, s.registrar, 'totalNames');
        await register(s, alice, name, 2, 1, 11n);
        const t1 = await getInt(s.bc, s.registrar, 'totalNames');
        console.log('totalNames', t0.toString(), '->', t1.toString(), 'after the first registration');

        // let it lapse completely
        s.bc.now = (s.bc.now as number) + YEAR + GRACE + 10;
        console.log('after expiry+GRACE: isAvailable =',
            (await s.bc.runGetMethod(s.registrar, 'isAvailable', [{ type: 'int', value: regNameHash(name) } as any]))
                .stackReader.readBoolean(), ' totalNames =', (await getInt(s.bc, s.registrar, 'totalNames')).toString());
        expect(await getInt(s.bc, s.registrar, 'totalNames')).toBe(t1);

        // someone else re-registers it: totalNames must NOT double-count
        await register(s, bob, name, 2, 1, 12n);
        const t2 = await getInt(s.bc, s.registrar, 'totalNames');
        console.log('after re-registration by a different owner: totalNames =', t2.toString());
        expect(t2).toBe(t1);

        console.log('\nno op anywhere calls names.delete(); totalNames only ever += 1.');
        console.log('=> the per-name rent reserve is charged on names EVER ISSUED, not names LIVE.');
        console.log('   An abandoned name keeps its cell, its rent and its 0.0016 GRAM reserve forever.');
        const reserved = t2 * RENT_RESERVE_PER_NAME;
        console.log('   at', t2.toString(), 'names the un-withdrawable rent reserve is', fmt(reserved), 'GRAM;');
        for (const n of [10_000n, 32_600n]) {
            console.log(`   at ${n} names it is ${fmt(n * RENT_RESERVE_PER_NAME)} GRAM (G1's account-cell ceiling is 32,600).`);
        }
    });

    it('F3 MakePermanent: a 20-year breakeven against a 10-year maximum term', async () => {
        const s = await econStack({ withCollection: false, withResolver: false, fund: '3000' });
        const pp = await getInt(s.bc, s.registrar, 'permanentPrice');
        const r1 = await getInt(s.bc, s.registrar, 'priceRenew', [1n, 1n]);
        console.log('permanentPrice =', fmt(pp), 'GRAM;  singles renew =', fmt(r1), 'GRAM/yr');
        console.log('nominal breakeven =', Number(pp / r1), 'years');
        console.log('MAX_TOTAL_TERM = 10 years, so the LONGEST alternative a holder can buy is',
                    fmt(r1 * 10n), 'GRAM of renewals.');

        const out = ['| discount rate | PV of a 50 GRAM/yr perpetuity | vs 1,000 GRAM permanent |', '|---|---|---|'];
        for (const d of [0.02, 0.03, 0.05, 0.08, 0.10, 0.15]) {
            const pv = 50 / d;
            out.push(`| ${(d * 100).toFixed(0)}% | ${pv.toFixed(0)} GRAM | ${pv > 1000 ? 'permanent is CHEAP for the buyer' : 'permanent is dear'} |`);
        }
        console.log('\n' + out.join('\n'));
        console.log('\nadmin band: PERMANENT_PRICE_FLOOR 250 .. CEIL 4,000 GRAM (SetPermanentPrice, instant).');
        console.log('  at the FLOOR the perpetuity sells for 5 years of renewals — breakeven at a 20% discount rate.');
        console.log('  at the CEIL it sells for 80 years — no rational buyer.');
        console.log('  RENEW_1 is a CONSTANT: the project can never reprice the annuity it is giving up.');

        // and the liability: a permanent name is a `names` entry with no further income
        console.log('\nthe liability side: a permanent name still reserves exactly',
                    fmt(RENT_RESERVE_PER_NAME), 'GRAM, ONCE, for an UNBOUNDED lifetime.');
        expect(pp / r1).toBe(20n);
    });

    it('F4 does permanent uptake starve the renewal base? — bounded, because permanence is singles-only', async () => {
        const s = await econStack({ withCollection: false, withResolver: false });
        // MakePermanent requires emojiCount == 1 (ERR_PERMANENT_SINGLES_ONLY 443).
        const buyer = await s.bc.treasury('buyer', { balance: toNano('900000') });
        const name = genName(800, 2);
        await register(s, buyer, name, 2, 1, 21n);
        const pp = await getInt(s.bc, s.registrar, 'permanentPrice');
        const r = await buyer.send({ to: s.registrar, value: pp + GRAM('1'), body: makePermanentBody(regNameHash(name)) });
        console.log('MakePermanent on a TWO-emoji name ->', exitTo(r, s.registrar), '(443 PERMANENT_SINGLES_ONLY)');
        expect(exitTo(r, s.registrar)).toBe(443);
        console.log('  and the payment came back:', fmt(received(r, buyer.address)), 'GRAM');

        console.log(`
model (singles only, ~1,139 usable single codepoints in the frozen table):
| scenario | one-off revenue | annuity given up | 20-yr NPV @5% |
|---|---|---|---|
| 0% permanent uptake | 0 | 0 | 1,139 x 50 x 12.46 = 709,700 GRAM |
| 25% uptake at 1,000 | 284,750 | 285 names x 50/yr | 284,750 + 639,000 = 923,750 |
| 100% uptake at 1,000 | 1,139,000 | 1,139 x 50/yr | 1,139,000 |
(annuity PV factor 12.46 = 20-year annuity at 5%)

=> permanence is CASH-POSITIVE inside 20 years and cash-negative beyond it, but it
   cannot touch the 2-7 tiers, which are where the name count — and therefore the
   RENT liability — actually lives. So permanent uptake does NOT starve the rent
   reserve. What it starves is the singles annuity, which is 1,139 names out of a
   32,600-name account ceiling.`);
        console.log('The real rent exposure is F2: names EVER issued, none of which is ever deleted.');
    });

    it('F5 COMPOSITE: an attacker can switch off the anti-bloat sweeper market (G2 + C3)', async () => {
        // G2: SweepCommitment calls freeBalanceOf -> walks every auction lot, so the
        // sweeper's gas rises with the LOT COUNT and eventually exceeds the 0.02
        // bounty. G2 treated the lot count as admin inventory. C3 shows a WON-AND-
        // UNSETTLED lot never leaves the map and is entirely bidder-controlled.
        const s = await econStack({ fund: '3000' });
        const sweeper = await s.bc.treasury('sweeper', { balance: toNano('900000') });
        const mev = await s.bc.treasury('mev', { balance: toNano('9000000') });
        const committer = await s.bc.treasury('committer', { balance: toNano('900000') });

        const rows = ['| stuck lots | sweep exit | gross bounty | sweeper NET (GRAM) | commitment freed? | profitable? |', '|---|---|---|---|---|---|'];
        let firstLoss = -1;
        for (let lots = 0; lots <= 40; lots++) {
            if (lots > 0) {
                // list, win, never settle -> a permanent lot
                const name = genSingle(400 + lots), h = regNameHash(name);
                const until = (s.bc.now as number) + 1800;
                await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
                    nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
                    duration: 21600, sigValidUntil: until, name, content: uriSuffixCell(name),
                    signature: signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                                 s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
                await mev.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
            }
            if (lots % 8 !== 0) continue;
            // one commit -> let it expire -> a third party sweeps it
            const cn = genName(900 + lots, 2), ch = regNameHash(cn);
            const cmt = commitmentHash(ch, BigInt(lots) + 1n, committer.address);
            await committer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });
            s.bc.now = (s.bc.now as number) + 86401;
            const before = await sweeper.getBalance();
            const rS = await sweeper.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cmt) });
            const net = (await sweeper.getBalance()) - before;
            const gross = msgsWithOp(rS, s.registrar, OP_SWEEP_BOUNTY).reduce((a, m) => a + m.value, 0n);
            const freed = (await getInt(s.bc, s.registrar, 'commitmentAt', [cmt])) === 0n;
            const ok = net > 0n;
            if (!ok && firstLoss < 0) firstLoss = lots;
            rows.push(`| ${lots} | ${exitTo(rS, s.registrar)} | ${fmt(gross)} | ${fmt(net)} | ${freed} | ${ok ? 'yes' : 'NO'} |`);
        }
        console.log('\n' + rows.join('\n'));
        console.log('first loss-making lot count in this sweep:', firstLoss < 0 ? '>40' : firstLoss);
        console.log(`
cost to the attacker of parking N stuck lots: N x 150 GRAM of ESCROW (recoverable
at any time by settling, and they get the name). The registrar's side: N x 0.5
GRAM permanently un-withdrawable AND the commitment-bloat defence goes negative-EV
for every third-party sweeper. R14-2's whole answer to commitment bloat — "make
the cleanup a market" — is switchable off by a party who never breaks a rule.`);
        expect(rows.length).toBeGreaterThan(3);
    });

    it('F7 the exact lot count at which SweepCommitment stops working at its documented funding', async () => {
        const s = await econStack({ fund: '3000' });
        const sweeper = await s.bc.treasury('sweeper', { balance: toNano('900000') });
        const mev = await s.bc.treasury('mev', { balance: toNano('9000000') });
        const committer = await s.bc.treasury('committer', { balance: toNano('900000') });
        const rows = ['| lots | sweep @0.02 exit | freed? | net |', '|---|---|---|---|'];
        let dead = -1;
        for (let lots = 0; lots <= 44; lots++) {
            if (lots > 0) {
                const name = genSingle(700 + lots), h = regNameHash(name);
                const until = (s.bc.now as number) + 1800;
                await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
                    nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
                    duration: 21600, sigValidUntil: until, name, content: uriSuffixCell(name),
                    signature: signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                                 s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
                await mev.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
            }
            if (lots < 30) continue;
            const cn = genName(2000 + lots, 2), ch = regNameHash(cn);
            const cmt = commitmentHash(ch, BigInt(lots) + 500n, committer.address);
            await committer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });
            s.bc.now = (s.bc.now as number) + 86401;
            const before = await sweeper.getBalance();
            const rS = await sweeper.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cmt) });
            const freed = (await getInt(s.bc, s.registrar, 'commitmentAt', [cmt])) === 0n;
            const ex = exitTo(rS, s.registrar);
            if (ex === -14 && dead < 0) dead = lots;
            rows.push(`| ${lots} | ${ex} | ${freed} | ${fmt((await sweeper.getBalance()) - before)} |`);
        }
        console.log('\n' + rows.join('\n'));
        console.log('SweepCommitment at the documented 0.02 GRAM stake first hits exit -14 at', dead, 'live lots.');
        console.log('SWEEP_BOUNTY is a compile-time constant (0.02 GRAM) with no setter; the sweep gas');
        console.log('grows linearly with the lot count via freeBalanceOf -> escrowAndCount.');
        console.log('=> the bloat defence has a HARD, un-repairable lot ceiling, and stuck lots (C3)');
        console.log('   put that ceiling under bidder control.');
        expect(dead).toBeGreaterThan(0);
    });

    it('F6 what a compromised admin extracts, priced', async () => {
        const s = await econStack({ fund: '1000' });
        const evil = await s.bc.treasury('evil');
        const buyer = await s.bc.treasury('buyer', { balance: toNano('900000') });
        const mev = await s.bc.treasury('mev', { balance: toNano('9000000') });

        // a live lot with an escrowed bid, so the WithdrawFees guard has something to protect
        const name = genSingle(500), h = regNameHash(name);
        const until = (s.bc.now as number) + 1800;
        await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
            duration: 2592000, sigValidUntil: until, name, content: uriSuffixCell(name),
            signature: signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                         s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await mev.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });

        // 1. drain everything WithdrawFees allows, in one block
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        const rW = await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address) });
        console.log('1. WithdrawFees(freeBalance) ->', exitTo(rW, s.registrar), ' took', fmt(free), 'GRAM');
        // the escrowed bid is protected
        const rOver = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
                                           body: withdrawFeesBody(MIN_AUCTION_START_BID, s.admin.address) });
        console.log('   attempt to take the escrowed 150 GRAM ->', exitTo(rOver, s.registrar), '(449) - ESCROW IS SAFE');
        expect(exitTo(rOver, s.registrar)).toBe(449);

        // 2. redirect 63% of every FUTURE fee to an address they control — no timelock
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(evil.address, 3000) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setReferrerRateBody(evil.address, 3300) });
        // 3. ...and quadruple the price in the same block
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setFirstYearPriceBody(2, 80_000_000_000n) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPermanentPriceBody(4_000_000_000_000n) });

        const before = await evil.getBalance();
        const reg = await register(s, buyer, genName(950, 2), 2, 1, 33n);
        // the buyer must name the partner as referrer for the full 63%; the partner
        // 30% is unconditional.
        console.log('2. one tier-2 sale at the new ceiling price', fmt(reg.price), 'GRAM ->',
                    'evil received', fmt((await evil.getBalance()) - before), 'GRAM (partner leg only)');
        console.log('3. permanentPrice now', fmt(await getInt(s.bc, s.registrar, 'permanentPrice')), 'GRAM');
        console.log(`
| lever | timelock? | bound | what it takes |
|---|---|---|---|
| WithdrawFees | none | freeBalance() only | the entire float, never the escrow (449) |
| SetPartner x4 | none | 3000 bps combined | 30% of every future fee |
| SetReferrerRate | none | 3300 bps | +33% when the buyer names them (a KOL can self-refer) |
| SetFirstYearPrice | none | tier FLOOR..CEIL (4x) | 4x list price, instantly |
| SetPermanentPrice | none | 250..4000 GRAM | 4x |
| SetCommitTiming | none | (60..3600, 3600..604800) | registration DoS (B10) + expires live commitments (B9) |
| SetFeeDestination | none | ANY address incl. zero (wave-1 B4) | redirects the withdrawal |
| InitiateAdminTransfer | 48 h | - | the one lever that IS timelocked |
| UpdateSigner | 48 h | proof-of-possession | - |
=> the timelock protects the KEYS and nothing else. Every money lever is instant.
   The escrow guard (449) is the single strongest property here and it holds.`);
        expect(exitTo(rW, s.registrar)).toBe(0);
    });
});
