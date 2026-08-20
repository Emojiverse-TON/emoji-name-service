import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R17 REFUTE — Candidate 3, the decisive control the finder did not run.
//
// The candidate asserts "waiting is strictly dominant for the winner ... the
// name is unbuyable by anyone". That is only true if the WINNER controls when
// the lot closes. Settle is documented PERMISSIONLESS (R10-1). Measure whether
// the project — or any bot — can close an abandoned lot without the winner.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import {
    econStack, EconStack, GRAM, genSingle, regNameHash, uriSuffixCell, exitTo, getInt,
    auctionOf, MIN_AUCTION_START_BID, YEAR, fmt, received, balanceOf, AUCTION_SETTLE_VALUE,
} from '../econ/_e17';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, signAttestationV2, ATT_PURPOSE,
    setNftCollectionBody, withdrawFeesBody,
} from '../../../wrappers/EmojiRegistrarV4';

async function list(s: EconStack, name: string, years = 1) {
    const h = regNameHash(name);
    const until = (s.bc.now as number) + 1800;
    const sig = signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                  s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
    await s.admin.send({ to: s.registrar, value: GRAM('1'),
        body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: years,
                                 startBid: MIN_AUCTION_START_BID, duration: 86400, sigValidUntil: until,
                                 name, content: uriSuffixCell(name), signature: sig }) });
    return h;
}

describe('C3b — can anyone close an abandoned lot?', () => {

    it('C3b.1 a STRANGER settles the winner\'s abandoned lot for 0.05 GRAM', async () => {
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const winner = await s.bc.treasury('winner', { balance: toNano('100000') });
        const bot = await s.bc.treasury('bot', { balance: toNano('100') });

        const name = genSingle(41);
        const h = await list(s, name, 5);
        await winner.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const auc = await auctionOf(s.bc, s.registrar, h);
        const hammer = auc.endsAt;
        s.bc.now = hammer + 60;                      // one minute after the hammer

        const freeBefore = await getInt(s.bc, s.registrar, 'freeBalance');
        const botBefore = await bot.getBalance();
        const r = await bot.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE + 10_000_000n,
                                   body: settleAuctionBody(h) });
        const freeAfter = await getInt(s.bc, s.registrar, 'freeBalance');
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
        const exp = await getInt(s.bc, s.registrar, 'expiryOf', [h]);

        console.log('\nstranger settle exit  ', exitTo(r, s.registrar));
        console.log('registry owner        ', owner.stackReader.readAddress().toString());
        console.log('winner address        ', winner.address.toString());
        console.log('expiry - settle       ', (Number(exp) - (s.bc.now as number)) / YEAR, 'years');
        console.log('totalEscrowedBids     ', fmt(esc));
        console.log('freeBalance           ', fmt(freeBefore), '->', fmt(freeAfter),
                    ` (+${fmt(freeAfter - freeBefore)})`);
        console.log('bot net cost          ', fmt(botBefore - (await bot.getBalance())), 'GRAM');
        expect(exitTo(r, s.registrar)).toBe(0);
        expect(esc).toBe(0n);

        // and the project can now actually take the money
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                       body: withdrawFeesBody(freeAfter - GRAM('0.5'), s.admin.address) });
        console.log('WithdrawFees after settle exit', exitTo(w, s.registrar),
                    ' paid', fmt(received(w, s.admin.address)));
        console.log('\n=> the lot is NOT the winner\'s to hold open. Anyone — the project first of all,');
        console.log('   because settling converts escrow into withdrawable revenue — can close it for');
        console.log('   0.05 GRAM the second the hammer falls. "Perpetual squat" requires the whole');
        console.log('   world, including the beneficiary, to decline a positive-value action.');
    });

    it('C3b.2 the ONE thing that survives: whoever settles chooses the term start', async () => {
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const winner = await s.bc.treasury('w2', { balance: toNano('100000') });
        const rows: string[] = ['| settled at | expiry | term granted | exclusivity since hammer |', '|---|---|---|---|'];
        for (const [i, delay] of [60, 30 * 86400, 2 * YEAR].entries()) {
            const name = genSingle(51 + i);
            const h = await list(s, name, 5);
            await winner.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
            const hammer = (await auctionOf(s.bc, s.registrar, h)).endsAt;
            s.bc.now = hammer + delay;
            await winner.send({ to: s.registrar, value: GRAM('0.06'), body: settleAuctionBody(h) });
            const exp = Number(await getInt(s.bc, s.registrar, 'expiryOf', [h]));
            rows.push(`| hammer+${(delay / 86400).toFixed(1)}d | ${exp} | `
                    + `${((exp - (s.bc.now as number)) / YEAR).toFixed(3)}y | `
                    + `${((exp - hammer) / YEAR).toFixed(3)}y |`);
        }
        console.log('\n' + rows.join('\n'));
        console.log('\n=> the value leak is bounded by HOW LONG THE PROJECT LETS A LOT SIT UNSETTLED,');
        console.log('   which is entirely under the project\'s control and is already profitable to fix');
        console.log('   with a cron job. It is an ops item, not an unbounded free option.');
    });
});
