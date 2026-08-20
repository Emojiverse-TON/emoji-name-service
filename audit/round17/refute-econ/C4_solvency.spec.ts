import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R17 REFUTE — Candidate 4: "`balance >= totalEscrowedBids` genuinely breaks;
// the deficit is realised as a silent short-pay".
//
// Two questions decide it:
//   (a) is 129 cycles reachable — what CAPITAL does a 5%-compounding ladder need?
//   (b) is the realisation path (SettleAuction's policy/availability abort) live
//       after the documented launch sequence?  If not, "the invariant is false"
//       and "money is at risk" are different statements.
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import {
    econStack, EconStack, GRAM, genSingle, regNameHash, uriSuffixCell, exitTo, getInt,
    auctionOf, MIN_AUCTION_START_BID, fmt, balanceOf, received, totalFees,
    AUCTION_OPS_RESERVE, MIN_STORAGE,
} from '../econ/_e17';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, signAttestationV2, ATT_PURPOSE,
    setNftCollectionBody, withdrawFeesBody, setNormalizationPolicyBody, lockNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';

async function list(s: EconStack, name: string, years = 1, policyHash = 0n) {
    const h = regNameHash(name);
    const until = (s.bc.now as number) + 1800;
    const sig = signAttestationV2(h, 1, uriSuffixCell(name), s.signer.secretKey, until,
                                  s.registrar, s.admin.address, policyHash, ATT_PURPOSE.startAuction);
    await s.admin.send({ to: s.registrar, value: GRAM('1'),
        body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: years,
                                 startBid: MIN_AUCTION_START_BID, duration: 2_592_000,
                                 sigValidUntil: until, name, content: uriSuffixCell(name), signature: sig }) });
    return h;
}

describe('C4 — the solvency invariant', () => {

    it('C4.1 the ladder DOES go negative — and the capital it costs to get there', async () => {
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const a = await s.bc.treasury('a', { balance: toNano('9000000') });
        const b = await s.bc.treasury('b', { balance: toNano('9000000') });
        const h = await list(s, genSingle(61));

        // runbook-compliant withdrawal FIRST (docs/FRONTEND_TOUCHPOINTS §12:
        // "Always read freeBalance() before withdrawing ... withdraw slightly LESS")
        const free0 = await getInt(s.bc, s.registrar, 'freeBalance');
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                       body: withdrawFeesBody(free0, s.admin.address) });
        console.log(`\nWithdrawFees(freeBalance()=${fmt(free0)}) exit ${exitTo(w, s.registrar)}  (O-10: exact reverts)`);
        const w2 = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                        body: withdrawFeesBody(free0 - GRAM('0.01'), s.admin.address) });
        console.log(`WithdrawFees(freeBalance() - 0.01) exit ${exitTo(w2, s.registrar)}  paid ${fmt(received(w2, s.admin.address))}`);
        console.log('post-withdrawal balance', fmt(await balanceOf(s.bc, s.registrar)),
                    ' freeBalance', fmt(await getInt(s.bc, s.registrar, 'freeBalance')));

        let bid = MIN_AUCTION_START_BID;
        let who = a;
        let first = -1;
        let peakBid = 0n;
        const marks: string[] = ['| cycle | bid (GRAM) | balance-escrow (nanoton) |', '|---|---|---|'];
        for (let i = 1; i <= 160; i++) {
            const r = await who.send({ to: s.registrar, value: bid, body: placeBidBody(h) });
            if (exitTo(r, s.registrar) !== 0) { console.log('bid', i, 'refused', exitTo(r, s.registrar)); break; }
            peakBid = bid;
            const bal = await balanceOf(s.bc, s.registrar);
            const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
            const d = bal - esc;
            if (d < 0n && first < 0) first = i;
            if (i % 20 === 0 || i === first || i === 1) marks.push(`| ${i} | ${fmt(bid)} | ${d} |`);
            who = who === a ? b : a;
            bid = bid + bid / 20n;
            s.bc.now = (s.bc.now as number) + 60;
        }
        console.log('\n' + marks.join('\n'));
        const bal = await balanceOf(s.bc, s.registrar);
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        console.log(`\nfirst negative cycle: ${first}`);
        console.log(`final: balance ${fmt(bal)}  escrow ${fmt(esc)}  deficit ${bal - esc} nanoton`);
        console.log(`peak single bid: ${fmt(peakBid)} GRAM`);
        console.log(`AUCTION_OPS_RESERVE per lot = ${fmt(AUCTION_OPS_RESERVE)} GRAM; MIN_STORAGE = ${fmt(MIN_STORAGE)}`);
        console.log(`\nCAPITAL: a wallet must hold ${fmt(peakBid)} GRAM to place the last bid;`);
        console.log(`the two wallets between them front ~${fmt(peakBid * 2n)} GRAM to buy a ${-(bal - esc)} nanoton deficit.`);
        expect(first).toBeGreaterThan(0);
    }, 900000);

    it('C4.2 the realisation path is closed on the documented launch sequence', async () => {
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // LAUNCH_READINESS steps 3+5 / STATUS.md deploy order 1+4
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setNormalizationPolicyBody(0xabcdn) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: lockNormalizationPolicyBody() });

        const bidder = await s.bc.treasury('bd', { balance: toNano('100000') });
        const h = await list(s, genSingle(71), 1, 0xabcdn);      // attestation binds the LIVE policy
        const b0 = await bidder.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        const auc = await auctionOf(s.bc, s.registrar, h);
        console.log('lot listed post-lock; bid exit', exitTo(b0, s.registrar), 'endsAt', auc.endsAt);
        expect(auc.endsAt).toBeGreaterThan(0);
        s.bc.now = auc.endsAt + 1;

        // branch 1: !okPolicyS  — needs the policy hash to move after listing
        const move = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                          body: setNormalizationPolicyBody(0xdeadn) });
        console.log('\nSetNormalizationPolicy after LockNormalizationPolicy -> exit', exitTo(move, s.registrar));
        const np = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy');
        console.log('policy hash still', np.stackReader.readBigNumber().toString(16), 'locked', np.stackReader.readBoolean());

        // branch 2: !freeS — needs a LIVE record for a name that has a live lot
        const isReg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: h } as any]);
        console.log('name has a live record while the lot is open?', isReg.stackReader.readBoolean());
        console.log('StartAuction ran assertAvailableForIssue (no record, or lapsed past GRACE);');
        console.log('RenewName -> 407 and MakePermanent -> 407 both require nowTime < expiresAt+GRACE,');
        console.log('the exact complement, and the condition is monotone in time. No writer of st.names');
        console.log('skips the auction check (Reveal 428 / AdminMint+AdminImport assertAvailableForIssue).');

        // so the settle takes the HAPPY path and pays in full
        const r = await bidder.send({ to: s.registrar, value: GRAM('0.06'), body: settleAuctionBody(h) });
        console.log('\nsettle exit', exitTo(r, s.registrar),
                    ' refund to winner', fmt(received(r, bidder.address)),
                    ' (0 is CORRECT: the hammer buys the name, it is not refunded)');
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        expect(esc).toBe(0n);
    });

    it('C4.3 with the deficit REALLY present, what does a normal settle pay?', async () => {
        // Drive the ladder to a genuine deficit, then settle on the HAPPY path
        // (the only reachable one) and check whether anybody is short-paid.
        const s = await econStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const a = await s.bc.treasury('a3', { balance: toNano('9000000') });
        const b = await s.bc.treasury('b3', { balance: toNano('9000000') });
        const h = await list(s, genSingle(81));
        const free0 = await getInt(s.bc, s.registrar, 'freeBalance');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                            body: withdrawFeesBody(free0 - GRAM('0.01'), s.admin.address) });

        let bid = MIN_AUCTION_START_BID, who = a, shorted = 0;
        for (let i = 1; i <= 150; i++) {
            const bal0 = await balanceOf(s.bc, s.registrar);
            const prev = (await auctionOf(s.bc, s.registrar, h)).highBid;
            const prevBidder = (await auctionOf(s.bc, s.registrar, h)).highBidder;
            const r = await who.send({ to: s.registrar, value: bid, body: placeBidBody(h) });
            if (exitTo(r, s.registrar) !== 0) break;
            if (prevBidder) {
                const back = received(r, prevBidder);
                if (back < prev) { shorted++; if (shorted < 4) console.log(`cycle ${i}: outbid SHORT by ${prev - back}`); }
            }
            who = who === a ? b : a; bid = bid + bid / 20n;
            s.bc.now = (s.bc.now as number) + 60;
        }
        const bal = await balanceOf(s.bc, s.registrar);
        const esc = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        console.log(`\nafter 150 cycles: balance ${fmt(bal)}  escrow ${fmt(esc)}  deficit ${bal - esc} nanoton`);
        console.log(`outbid refunds that were SHORT: ${shorted}`);

        const auc = await auctionOf(s.bc, s.registrar, h);
        s.bc.now = auc.endsAt + 1;
        const winner = auc.highBidder!;
        const r = await (who === a ? b : a).send({ to: s.registrar, value: GRAM('0.06'), body: settleAuctionBody(h) });
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
        console.log('\nsettle (happy path) exit', exitTo(r, s.registrar));
        console.log('name issued to', owner.stackReader.readAddress().toString());
        console.log('winner        ', winner.toString());
        console.log('coins sent back to the winner:', fmt(received(r, winner)), '(0 expected — the hammer BUYS the name)');
        console.log('escrow now', fmt(await getInt(s.bc, s.registrar, 'totalEscrowedBids')));
        console.log('\n=> on the only reachable settle branch the deficit costs nobody anything:');
        console.log('   nothing is refunded there, so there is nothing to short-pay.');
        expect(shorted).toBe(0);
    }, 900000);
});
