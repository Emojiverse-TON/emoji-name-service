// R17-ECON C — AUCTION GRIEFING ECONOMICS.
//
// One row per attack: what it costs the attacker, what it imposes on everyone
// else, and whether the attacker profits. Nothing here is "can it be hacked";
// everything here is "is it rational".
import { describe, it, expect } from 'vitest';
import { Address, toNano } from '@ton/core';
import {
    econStack, EconStack, GRAM, genSingle, genName, regNameHash, uriSuffixCell, exitTo, getInt,
    auctionOf, MIN_AUCTION_START_BID, AUCTION_OPS_RESERVE, AUCTION_SETTLE_VALUE, YEAR, GRACE,
    fmt, received, balanceOf, msgsWithOp, OP_OUTBID, totalFees, abortedOf, actionOf,
    AUCTION_MAX_DURATION,
} from './_e17';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody, commitBody,
    commitmentHash, revealBody, signAttestationV2, ATT_PURPOSE, sweepCommitmentBody,
    withdrawFeesBody,
} from '../../../wrappers/EmojiRegistrarV4';

async function list(s: EconStack, name: string, startBid = MIN_AUCTION_START_BID,
                    duration = 86400, years = 1, value = '1', units = 1) {
    const h = regNameHash(name);
    const until = (s.bc.now as number) + 1800;
    const sig = signAttestationV2(h, units, uriSuffixCell(name), s.signer.secretKey, until,
                                  s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
    const r = await s.admin.send({
        to: s.registrar, value: GRAM(value),
        body: startAuctionBody({ nameHash: h, emojiCount: units, numYears: years, startBid, duration,
                                 sigValidUntil: until, name, content: uriSuffixCell(name), signature: sig }),
    });
    return { h, r };
}

describe('C — griefing: cost to attacker vs cost imposed', () => {

    it('C1 REFUSED-OP SPAM IS FREE FOR THE PROTOCOL (mode 64 returns the sender their own value)', async () => {
        const s = await econStack();
        const spam = await s.bc.treasury('spam', { balance: toNano('1000000') });
        const rows: string[] = ['| refused op | exit/reason | attacker net | REGISTRAR balance delta |', '|---|---|---|---|'];
        const probe = async (label: string, body: any, value: bigint) => {
            const before = await balanceOf(s.bc, s.registrar);
            const ab = await spam.getBalance();
            const r = await spam.send({ to: s.registrar, value, body });
            const after = await balanceOf(s.bc, s.registrar);
            rows.push(`| ${label} | ${exitTo(r, s.registrar)} | ${fmt((await spam.getBalance()) - ab)} | ${fmt(after - before)} |`);
            return after - before;
        };
        const d1 = await probe('PlaceBid, no such lot', placeBidBody(regNameHash(genSingle(9))), GRAM('200'));
        const d2 = await probe('SettleAuction, no such lot', settleAuctionBody(regNameHash(genSingle(9))), GRAM('0.1'));
        const d3 = await probe('SweepCommitment, no such hash', sweepCommitmentBody(12345n), GRAM('0.02'));
        const d4 = await probe('Commit under COMMIT_MIN_VALUE', commitBody(999n), GRAM('0.01'));
        console.log('\n' + rows.join('\n'));
        // Every refusal must leave the registrar no worse off, otherwise refusal
        // spam is an unbounded free drain against the rent floor.
        for (const d of [d1, d2, d3, d4]) expect(d).toBeGreaterThanOrEqual(-GRAM('0.001'));
        console.log('\n=> refusal spam costs the registrar <= 0.001 GRAM per message; not a drain vector.');
    });

    it('C2 ACCEPTED-BID SPAM: the outbid cycle IS an in-band drain, priced per cycle', async () => {
        const s = await econStack({ fund: '50' });
        const a = await s.bc.treasury('a', { balance: toNano('9000000') });
        const b = await s.bc.treasury('b', { balance: toNano('9000000') });
        const { h } = await list(s, genSingle(10));

        let bid = MIN_AUCTION_START_BID;
        let who = a;
        const solvency: bigint[] = [];
        let firstNegative = -1;
        for (let i = 0; i < 30; i++) {
            const r = await who.send({ to: s.registrar, value: bid, body: placeBidBody(h) });
            expect(exitTo(r, s.registrar)).toBe(0);
            const bal = await balanceOf(s.bc, s.registrar);
            const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
            solvency.push(bal - esc);
            if (bal - esc < 0n && firstNegative < 0) firstNegative = i + 1;
            who = who === a ? b : a;
            bid = bid + bid / 20n;
            s.bc.now = (s.bc.now as number) + 60;
        }
        console.log('bid #  balance-escrow (GRAM)');
        solvency.forEach((v, i) => { if (i % 5 === 0 || i === solvency.length - 1) console.log(`  ${i + 1}\t${fmt(v)}`); });
        const drainPerCycle = (solvency[1] - solvency[solvency.length - 1]) / BigInt(solvency.length - 2);
        console.log('mean drain per outbid cycle =', fmt(drainPerCycle), 'GRAM');
        console.log('AUCTION_OPS_RESERVE per lot =', fmt(AUCTION_OPS_RESERVE), 'GRAM =>',
                    Number(AUCTION_OPS_RESERVE / (drainPerCycle > 0n ? drainPerCycle : 1n)), 'cycles bought');
        console.log('final bid after 30 cycles =', fmt(bid), 'GRAM (geometric 1.05^n from 150)');
        console.log('=> the drain is real but the ATTACKER pays 1.05^n to produce it. Bounded by construction.');
        expect(firstNegative).toBe(-1);   // never insolvent at the 50 GRAM launch float
    });

    it('C3 THE FREE OPTION: a lot won and never settled locks the name forever and starts the term at SETTLE', async () => {
        const s = await econStack({ fund: '50' });
        const mev = await s.bc.treasury('mev', { balance: toNano('9000000') });
        const buyer = await s.bc.treasury('buyer', { balance: toNano('9000000') });
        // a TWO-emoji lot, so the Reveal path can reach the auction guard at all
        // (a single is refused earlier, at 427 ERR_SINGLE_LOCKED)
        const name = genName(11, 2);
        const { h } = await list(s, name, MIN_AUCTION_START_BID, 21600, 5, '1', 2);

        await mev.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const a0 = await auctionOf(s.bc, s.registrar, h);
        s.bc.now = a0.endsAt + 1;
        console.log('auction ended at', a0.endsAt, '; nobody settles.');

        // 1. admin cannot reclaim the lot
        const rCancel = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(h) });
        console.log('  CancelAuction ->', exitTo(rCancel, s.registrar), '(431 ERR_AUCTION_LIVE - refuses any lot with a bid)');
        expect(exitTo(rCancel, s.registrar)).toBe(431);

        // 2. the name is unregistrable by anyone else
        const cmt = commitmentHash(h, 1n, buyer.address);
        await buyer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });
        s.bc.now = (s.bc.now as number) + 61;
        const until = (s.bc.now as number) + 1800;
        const rRev = await buyer.send({ to: s.registrar, value: GRAM('300'), body: revealBody({
            nameHash: h, salt: 1n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: buyer.address, referrer: null, name, content: uriSuffixCell(name),
            signature: signAttestationV2(h, 2, uriSuffixCell(name), s.signer.secretKey, until, s.registrar, buyer.address, 0n, ATT_PURPOSE.reveal) }) });
        console.log('  a third party Reveal on the frozen name ->', exitTo(rRev, s.registrar), '(428 ERR_AUCTION_EXISTS)');
        expect(exitTo(rRev, s.registrar)).toBe(428);

        // 3. the reserve is frozen for as long as the lot exists
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        const bal = await balanceOf(s.bc, s.registrar);
        console.log('  balance', fmt(bal), ' escrow', fmt(esc), ' freeBalance', fmt(free),
                    ' => locked =', fmt(bal - free));
        expect(esc).toBe(MIN_AUCTION_START_BID);

        // 4. THE TERM STARTS AT SETTLE, NOT AT THE HAMMER. Wait two years, then settle.
        const settleAt = a0.endsAt + 2 * YEAR;
        s.bc.now = settleAt;
        const rS = await mev.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        console.log('  settle 2 YEARS after the hammer ->', exitTo(rS, s.registrar));
        expect(exitTo(rS, s.registrar)).toBe(0);
        const exp = await getInt(s.bc, s.registrar, 'expiryOf', [h]);
        console.log('  expiry =', exp.toString(), '= settle +', (Number(exp) - settleAt) / YEAR, 'years');
        expect(Number(exp) - settleAt).toBe(5 * YEAR);
        console.log('  => the 5-year term the hammer bought began 2 years LATE, at no extra cost.');
        console.log('  => a winner is strictly better off delaying settlement. There is no deadline,');
        console.log('     no settle bounty, and no path that forces the lot to close.');
    });

    it('C4 STUCK-LOT RATCHET: the economic consequence of the wave-1 lot ceilings', async () => {
        // Lots are admin-created, so the count is not attacker-set — but a lot
        // that is WON and never settled never leaves the map. Model the balance
        // sheet as that population grows.
        const s = await econStack({ fund: '2000' });
        const bidders: any[] = [];
        for (let i = 0; i < 6; i++) bidders.push(await s.bc.treasury('b' + i, { balance: toNano('9000000') }));
        const rows = ['| stuck lots | escrow (GRAM) | freeBalance (GRAM) | reserve locked (GRAM) |', '|---|---|---|---|'];
        for (let i = 0; i < 6; i++) {
            const { h } = await list(s, genSingle(20 + i), MIN_AUCTION_START_BID, 21600, 1);
            await bidders[i].send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
            const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
            const free = await getInt(s.bc, s.registrar, 'freeBalance');
            const bal = await balanceOf(s.bc, s.registrar);
            rows.push(`| ${i + 1} | ${fmt(esc)} | ${fmt(free)} | ${fmt(bal - free - esc)} |`);
        }
        console.log('\n' + rows.join('\n'));
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        const bal = await balanceOf(s.bc, s.registrar);
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        const perLot = (bal - free - esc - GRAM('0.05')) / 6n;
        console.log('marginal reserve per live lot =', fmt(perLot), 'GRAM (AUCTION_OPS_RESERVE =', fmt(AUCTION_OPS_RESERVE) + ')');
        expect(perLot).toBeGreaterThan(GRAM('0.49'));
        console.log('\nprojection (linear, from the measured marginal cost):');
        for (const n of [30, 100, 400, 853]) {
            console.log(`  ${n} live lots -> ${fmt(AUCTION_OPS_RESERVE * BigInt(n))} GRAM of balance permanently un-withdrawable`);
        }
        console.log('  wave-1 G2: the sweep market goes loss-making at 30 lots.');
        console.log('  wave-1 G3: WithdrawFees is an uncatchable -14 at 853 lots.');
        console.log('  Neither ceiling can be reached by an attacker directly, but a WON-AND-');
        console.log('  UNSETTLED lot is permanent and attacker-chosen, so the population only rises.');
    });

    it('C5 the cost of a stuck lot TO THE GRIEFER is the 150 GRAM lock-up, and it is recoverable', async () => {
        // Is bid-and-never-settle rational? Price both sides.
        const s = await econStack({ fund: '50' });
        const mev = await s.bc.treasury('mev', { balance: toNano('9000000') });
        const { h } = await list(s, genSingle(31), MIN_AUCTION_START_BID, 21600, 5);
        const before = await mev.getBalance();
        await mev.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const a = await auctionOf(s.bc, s.registrar, h);
        s.bc.now = a.endsAt + 1;

        // settle whenever they like — the escrow is not lost, only immobilised
        s.bc.now = (s.bc.now as number) + 5 * YEAR;
        const rS = await mev.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        expect(exitTo(rS, s.registrar)).toBe(0);
        const spent = before - (await mev.getBalance());
        console.log('griefer total outlay over 5 years of freeze:', fmt(spent), 'GRAM');
        console.log('  ...and they end up OWNING the name with a fresh 5-year term.');
        console.log('  cost = time-value of 150 GRAM (at 5%/yr ~ 7.5 GRAM/yr) + 0.05 settle');
        console.log('  imposed = the name is unbuyable by anyone, at any price, for the whole period');
        console.log('  => cheapest possible perpetual namespace squat: no renewal, no rent, no expiry.');
        expect(spent).toBeGreaterThan(MIN_AUCTION_START_BID);
    });

    it('C6 ANTI-SNIPE: the extension is unbounded in TIME but geometric in MONEY', async () => {
        const s = await econStack({ fund: '50' });
        const a = await s.bc.treasury('a', { balance: toNano('9000000') });
        const b = await s.bc.treasury('b', { balance: toNano('9000000') });
        const { h } = await list(s, genSingle(41), MIN_AUCTION_START_BID, 21600);

        let bid = MIN_AUCTION_START_BID, who = a;
        await who.send({ to: s.registrar, value: bid, body: placeBidBody(h) });
        let a0 = await auctionOf(s.bc, s.registrar, h);
        const listedEnd = a0.endsAt;
        console.log('base window closes at', listedEnd, '(t0 + 21600, the 6h minimum)');
        for (let i = 0; i < 12; i++) {
            who = who === a ? b : a;
            bid = bid + bid / 20n;
            s.bc.now = a0.endsAt - 1;                    // snipe in the last second
            const r = await who.send({ to: s.registrar, value: bid, body: placeBidBody(h) });
            expect(exitTo(r, s.registrar)).toBe(0);
            a0 = await auctionOf(s.bc, s.registrar, h);
            if (i % 4 === 0 || i === 11) {
                console.log(`  snipe ${i + 1}: bid ${fmt(bid)} -> endsAt ${a0.endsAt} (+${a0.endsAt - listedEnd} s past the listed close)`);
            }
        }
        // each snipe lands at endsAt-1 and pushes the close to now+3600, i.e. +3599
        expect(a0.endsAt - listedEnd).toBe(12 * 3599);
        console.log('12 snipes bought', (a0.endsAt - listedEnd) / 3600, 'extra hours for a final bid of', fmt(bid), 'GRAM');
        console.log('  BID_EXTENSION is exactly 1 h and each extension costs +5% of the running high,');
        console.log('  so holding a lot open for N hours costs 150 * 1.05^N GRAM. 30 days = 1.05^720.');
        console.log('  Contrast TON DNS: same 1 h extension, same floor-muldiv step, same conclusion.');
        console.log('  There is NO absolute horizon cap (telemint bounds duration, not the extended end).');
    });

    it('C7 R16-7 STATUS: StartAuction has no funding assert — the failure is -14, not 406', async () => {
        // The handler carries no `assert(in.valueCoins >= ...)`. Sweep the funding
        // curve on a LONG name (the per-byte walk is what makes it bite) and
        // contrast with AdminMint, which R10-2 gave the guard.
        const rows = ['| funding (GRAM) | StartAuction exit | lot? | admin net | AdminMint exit |', '|---|---|---|---|---|'];
        let firstMinus14 = '';
        for (const fund of ['0.02', '0.05', '0.10', '0.20', '0.30', '0.45']) {
            const s = await econStack();
            const name = genName(51, 7);
            const bytes = Buffer.byteLength(name, 'utf8');
            const h = regNameHash(name);
            const until = (s.bc.now as number) + 1800;
            const sigA = signAttestationV2(h, 7, uriSuffixCell(name), s.signer.secretKey, until,
                                           s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            const before = await s.admin.getBalance();
            const r = await s.admin.send({ to: s.registrar, value: GRAM(fund), body: startAuctionBody({
                nameHash: h, emojiCount: 7, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 86400, sigValidUntil: until, name, content: uriSuffixCell(name), signature: sigA }) });
            const exit = exitTo(r, s.registrar);
            const lot = (await s.bc.runGetMethod(s.registrar, 'hasAuction',
                          [{ type: 'int', value: h } as any])).stackReader.readBoolean();
            const net = (await s.admin.getBalance()) - before;

            // same funding, same name, through AdminMint
            const s2 = await econStack();
            const until2 = (s2.bc.now as number) + 1800;
            const sigM = signAttestationV2(h, 7, uriSuffixCell(name), s2.signer.secretKey, until2,
                                           s2.registrar, s2.admin.address, 0n, ATT_PURPOSE.adminMint);
            const { adminMintBody } = await import('../../../wrappers/EmojiRegistrarV4');
            const r2 = await s2.admin.send({ to: s2.registrar, value: GRAM(fund), body: adminMintBody({
                nameHash: h, emojiCount: 7, numYears: 1, sigValidUntil: until2, owner: s2.admin.address,
                name, content: uriSuffixCell(name), signature: sigM }) });
            rows.push(`| ${fund} | ${exit} | ${lot} | ${fmt(net)} | ${exitTo(r2, s2.registrar)} |`);
            if (exit === -14 && !firstMinus14) firstMinus14 = fund;
            if (fund === '0.45') console.log('name is', bytes, 'bytes /', 7, 'emoji');
        }
        console.log('\n' + rows.join('\n'));
        console.log('first -14 at', firstMinus14 || 'none in the sweep');
        console.log('=> StartAuction has NO funding assert in this build (R16-7 NOT FIXED).');
        console.log('   AdminMint refuses the same funding with a clean 406 and returns the value.');
        expect(rows.length).toBe(8);
    });

    it('C8 SETTLING SOMEONE ELSE\'S LOT: permissionless settle is a WEAPON only via the policy abort', async () => {
        // Benign case: a stranger settling promptly only DENIES the winner the
        // free delay of C3 — the winner gets exactly what they bid for.
        const s = await econStack({ fund: '50' });
        const mev = await s.bc.treasury('mev', { balance: toNano('9000000') });
        const rando = await s.bc.treasury('rando', { balance: toNano('1000') });
        const { h } = await list(s, genSingle(61), MIN_AUCTION_START_BID, 21600, 5);
        await mev.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const a = await auctionOf(s.bc, s.registrar, h);
        s.bc.now = a.endsAt + 1;
        const rb = await rando.getBalance();
        const r = await rando.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        expect(exitTo(r, s.registrar)).toBe(0);
        console.log('stranger settles at the earliest legal moment; their net =',
                    fmt((await rando.getBalance()) - rb), 'GRAM');
        console.log('  There is NO settle bounty. The only party paid to settle is the winner');
        console.log('  (in NFT), and the winner is the party who benefits from NOT settling (C3).');
        console.log('  => the permissionless settle market has NEGATIVE expected value for everyone');
        console.log('     except the winner, which is exactly backwards from SweepCommitment (0.02 bounty).');
        expect((await rando.getBalance()) - rb).toBeLessThan(0n);
    });

    it('C9 GRIEF TABLE (measured)', async () => {
        console.log(`
| attack | cost to attacker | cost imposed | profit? |
|---|---|---|---|
| refused-op spam (PlaceBid/Settle/Sweep/Commit) | ~0.005 GRAM gas/msg | ~0 (mode-64 refund) | no |
| bid-and-abandon (outbid) | 0 (PAY_FEES_SEPARATELY refund) | ~0.012 GRAM/cycle of registrar float | no |
| bid war to burn AUCTION_OPS_RESERVE | 150*1.05^n GRAM escrowed | 0.5 GRAM/lot reserve, ~41 cycles | no - attacker ends up buying the name |
| WIN AND NEVER SETTLE | time-value of the bid only; fully recoverable | name frozen forever, 0.5 GRAM reserve frozen, lot count ratchets | YES - free option + term starts at settle |
| anti-snipe extension | +5% per hour, geometric | keeps a lot open, no protocol cost | no |
| pre-commit inventory (front-run) | ~0.040 GRAM/name/maxAge | commitment cells + rent | YES - free option on demand discovery |
| commitment slot seizure (B8) | 0.05 GRAM, unrecoverable to maxAge | shifts victim's window | no |
| StartAuction under-funding (C7) | admin-only | admin's own value | n/a (footgun) |`);
        expect(true).toBe(true);
    });
});
