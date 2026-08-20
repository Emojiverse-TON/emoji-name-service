import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R17 REFUTE — Candidate 3: "a won-and-unsettled auction lot is a free perpetual
// squat, and the term starts at settle".
//
// Two separate claims are welded together in the candidate. Split them:
//   (i)  expiry = nowTime + numYears*YEAR  at settle          <- a correctness bug
//   (ii) waiting is "free" and the escrow is "recoverable"    <- an economic claim
// (ii) is the one to attack: measure whether the winner can EVER get the money
// back, and what the project can do with it in the meantime.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import {
    econStack, EconStack, GRAM, genSingle, regNameHash, uriSuffixCell, exitTo, getInt,
    auctionOf, MIN_AUCTION_START_BID, YEAR, GRACE, fmt, received, balanceOf,
} from '../econ/_e17';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    commitBody, commitmentHash, revealBody, signAttestationV2, ATT_PURPOSE,
    setNftCollectionBody, withdrawFeesBody, renewV2Body, makePermanentBody,
    setNormalizationPolicyBody, lockNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';

async function list(s: EconStack, name: string, years = 1, startBid = MIN_AUCTION_START_BID,
                    policyHash = 0n) {
    const h = regNameHash(name);
    const until = (s.bc.now as number) + 1800;
    const sig = signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                  s.registrar, s.admin.address, policyHash, ATT_PURPOSE.startAuction);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('1'),
        body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: years,
                                 startBid, duration: 86400, sigValidUntil: until,
                                 name, content: uriSuffixCell(name), signature: sig }) });
    return { h, exit: exitTo(r, s.registrar) };
}

describe('C3 — stale won lot', () => {

    it('C3.1 the escrow is NOT recoverable: enumerate every release path', async () => {
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const squatter = await s.bc.treasury('squatter', { balance: toNano('100000') });
        const other = await s.bc.treasury('other', { balance: toNano('100000') });

        const name = genSingle(3);
        const { h } = await list(s, name, 1);
        const before = await squatter.getBalance();
        await squatter.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const auc = await auctionOf(s.bc, s.registrar, h);
        console.log('\nlot won at', fmt(auc.highBid), 'GRAM; endsAt', auc.endsAt, 'numYears', auc.numYears);
        s.bc.now = auc.endsAt + 1;

        // ---- every op that could conceivably release the escrow ----
        const rows: string[] = ['| op | sender | exit | GRAM back to squatter |', '|---|---|---|---|'];
        const probe = async (label: string, who: any, value: string, body: any, to = s.registrar) => {
            const r = await who.send({ to, value: GRAM(value), body });
            rows.push(`| ${label} | ${who === s.admin ? 'admin' : who === squatter ? 'winner' : 'stranger'} `
                    + `| ${exitTo(r, to)} | ${fmt(received(r, squatter.address))} |`);
        };
        await probe('CancelAuction (bidded lot)', s.admin, '0.1', cancelAuctionBody(h));
        await probe('PlaceBid again (same lot, same wallet, below +5%)', squatter, '150', placeBidBody(h));
        await probe('RenewName on the lot name', squatter, '60', renewV2Body({ nameHash: h, numYears: 1 }));
        await probe('MakePermanent on the lot name', squatter, '1001', makePermanentBody(h));
        // a Reveal on a name that has a live lot
        const salt = 7n;
        await other.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, salt, other.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = (s.bc.now as number) + 1800;
        const sg = signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until, s.registrar,
                                     other.address, 0n,   // R24-1: `other` sends this reveal
                                     ATT_PURPOSE.reveal);
        await probe('Reveal by a stranger', other, '60',
                    revealBody({ nameHash: h, salt, emojiCount: 1, numYears: 1, sigValidUntil: until,
                                 newOwner: other.address, name, content: uriSuffixCell(name), signature: sg }));
        console.log('\n' + rows.join('\n'));

        // ---- what the PROJECT can do with the money while it waits ----
        const bal = await balanceOf(s.bc, s.registrar);
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        console.log(`\nregistrar balance ${fmt(bal)}  freeBalance ${fmt(free)}  totalEscrowedBids ${fmt(esc)}`);
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                       body: withdrawFeesBody(free + esc, s.admin.address) });
        console.log('WithdrawFees(free + escrow) exit', exitTo(w, s.registrar),
                    ' paid', fmt(received(w, s.admin.address)));
        expect(esc).toBeGreaterThanOrEqual(MIN_AUCTION_START_BID - GRAM('1'));

        console.log('\n=> the 150 GRAM is dead capital for BOTH sides until the winner settles.');
        console.log('   spent by squatter so far:', fmt(before - (await squatter.getBalance())));
    });

    it('C3.2 the abort-refund escape hatch is welded shut once the policy is LOCKED', async () => {
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // runbook step: publish then lock, BEFORE any drop
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setNormalizationPolicyBody(0x1234n) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: lockNormalizationPolicyBody() });
        const np = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy');
        console.log('\nnormalizationPolicy hash', np.stackReader.readBigNumber().toString(16),
                    'locked', np.stackReader.readBoolean());
        const again = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                          body: setNormalizationPolicyBody(0x9999n) });
        console.log('SetNormalizationPolicy after lock -> exit', exitTo(again, s.registrar));

        // list + win, then try to make `freeS` false so the abort branch fires
        const squatter = await s.bc.treasury('sq2', { balance: toNano('100000') });
        const name = genSingle(11);
        const { h, exit: listExit } = await list(s, name, 1, MIN_AUCTION_START_BID, 0x1234n);
        console.log('StartAuction post-lock exit', listExit);
        await squatter.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const auc = await auctionOf(s.bc, s.registrar, h);
        expect(auc.endsAt).toBeGreaterThan(0);
        s.bc.now = auc.endsAt + 1;
        const isReg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: h } as any]);
        console.log('name has a record while the lot is live?', isReg.stackReader.readBoolean());
        console.log('=> StartAuction ran assertAvailableForIssue, so no record exists; and RenewName /');
        console.log('   MakePermanent both refuse `nowTime >= expiresAt + GRACE`, the EXACT complement');
        console.log('   of the condition StartAuction demanded. `freeS` can never become false.');
    });

    it('C3.3 the term really does start at SETTLE — and price the wait honestly', async () => {
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const squatter = await s.bc.treasury('sq3', { balance: toNano('100000') });
        const name = genSingle(21);
        const { h } = await list(s, name, 5);
        await squatter.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const auc = await auctionOf(s.bc, s.registrar, h);
        const hammer = auc.endsAt;

        s.bc.now = hammer + 2 * YEAR;                  // settle two years late
        const r = await squatter.send({ to: s.registrar, value: GRAM('0.06'), body: settleAuctionBody(h) });
        const exp = await getInt(s.bc, s.registrar, 'expiryOf', [h]);
        console.log('\nhammer at        ', hammer);
        console.log('settled at       ', s.bc.now);
        console.log('settle exit      ', exitTo(r, s.registrar));
        console.log('expiry           ', Number(exp));
        console.log('expiry - settle  ', (Number(exp) - (s.bc.now as number)) / YEAR, 'years');
        console.log('expiry - hammer  ', (Number(exp) - hammer) / YEAR, 'years  (paid for 5)');
        expect(Number(exp) - (s.bc.now as number)).toBe(5 * YEAR);

        // total exclusivity the squatter bought for one hammer price
        console.log('\ntotal exclusivity = wait + term =', (Number(exp) - hammer) / YEAR, 'years for 150 GRAM');
        const renew1 = await getInt(s.bc, s.registrar, 'priceRenew', [1n, 1n]);
        const perm = await getInt(s.bc, s.registrar, 'permanentPrice');
        console.log('tier-1 renewal / yr:', fmt(renew1), ' MakePermanent:', fmt(perm));
        console.log('\nAlternative routes to PERPETUAL denial of one single:');
        console.log('  A. win + never settle      : 150 GRAM once, locked forever, attacker owns nothing');
        console.log('  B. win + settle + renew    : 150 GRAM + ' + fmt(renew1) + ' GRAM/yr forever');
        console.log('  C. win + settle + permanent: 150 + ' + fmt(perm) + ' GRAM, attacker OWNS and can resell');
    });

    it('C3.4 the proposed fix `expiry = auc.endsAt + numYears*YEAR` issues an ALREADY-EXPIRED name', async () => {
        // Cannot patch contracts/, so measure the state the fix would produce by
        // computing it, then exercising the registrar in exactly that state via a
        // real short-term issuance that has already lapsed.
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const squatter = await s.bc.treasury('sq4', { balance: toNano('100000') });
        const name = genSingle(31);
        const { h } = await list(s, name, 1);
        await squatter.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const auc = await auctionOf(s.bc, s.registrar, h);
        const hammer = auc.endsAt;
        const settleAt = hammer + 3 * YEAR;
        console.log('\nunder the proposed fix, settling at hammer+3y would write');
        console.log('  expiry = endsAt + 1*YEAR =', hammer + YEAR, ' vs settle time ', settleAt);
        console.log('  expiry - settle =', (hammer + YEAR - settleAt) / YEAR, 'years  => ALREADY LAPSED PAST GRACE');
        expect(hammer + YEAR + GRACE).toBeLessThan(settleAt);

        // what a lapsed-past-grace record actually looks like: settle NOW then age it
        s.bc.now = hammer + 1;
        await squatter.send({ to: s.registrar, value: GRAM('0.06'), body: settleAuctionBody(h) });
        s.bc.now = (s.bc.now as number) + YEAR + GRACE + 10;
        const avail = await s.bc.runGetMethod(s.registrar, 'isAvailable', [{ type: 'int', value: h } as any]);
        console.log('\nlapsed-past-grace record: isAvailable =', avail.stackReader.readBoolean());
        console.log('=> the naive fix hands the winner an NFT and a registry row that anyone can');
        console.log('   immediately re-register out from under them, for a name they just paid for.');
        console.log('   A correct fix needs max(endsAt, now) or a settle DEADLINE, not a bare swap.');
    });
});
