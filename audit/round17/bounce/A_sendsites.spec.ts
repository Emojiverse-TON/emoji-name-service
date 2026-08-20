// R17-A. MEASURED send-site table: drive every reachable outgoing message in the
// three contracts and record the flags that are actually on the wire (bounce bit,
// StateInit, value, body size) rather than the flags the source claims.
import { describe, it, expect } from 'vitest';
import { beginCell, toNano, Address } from '@ton/core';
import {
    deployStack, GRAM, YEAR, legacyFees, Labels, SendTable, printSends, register, wire,
    num, bal, itemAddress, ITEM_CODE, regNameHash, uriSuffixCell, attest, sigUntil,
    ATT_PURPOSE, exitOrRefusal, registerOps, internal,
    commitBody, commitmentHash, revealBody, adoptItemBody, pushTermBody, renewV2Body,
    makePermanentBody, ADOPT_ITEM_MIN_VALUE, PUSH_TERM_MIN_VALUE, startAuctionBody,
    placeBidBody, settleAuctionBody, adminMintBody, withdrawFeesBody, addResolverBody,
    sweepCommitmentBody, transferBody, resyncOwnerBody, Op, RegV4Op,
} from './_r17';
import { getStaticDataBody, getRoyaltyParamsBody } from '../../../wrappers/EmojiNft';

describe('R17-A — measured send-site table', () => {
    it('drives every reachable send site and prints the observed flags', async () => {
        const s = await deployStack({ referralBps: 500 });
        legacyFees(s.bc);
        const L = new Labels()
            .add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION')
            .add(s.resolver, 'RESOLVER').add(s.admin.address, 'admin');
        const T = new SendTable();

        const buyer = await s.bc.treasury('buyer');
        const referrer = await s.bc.treasury('referrer');
        const buyer2 = await s.bc.treasury('buyer2');
        const bidder = await s.bc.treasury('bidder');
        const bidder2 = await s.bc.treasury('bidder2');
        const stranger = await s.bc.treasury('stranger');
        L.add(buyer.address, 'buyer').add(referrer.address, 'referrer')
         .add(buyer2.address, 'buyer2').add(bidder.address, 'bidder')
         .add(bidder2.address, 'bidder2').add(stranger.address, 'stranger');

        // wiring
        T.absorb(await wire(s), L);
        T.absorb(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: addResolverBody(s.resolver) }), L);

        // ---- registrar: Commit (no sends on success) and its refund arm
        const h1 = regNameHash('\u{1F680}\u{1F319}'), c1 = uriSuffixCell('\u{1F680}\u{1F319}'), salt = 0x11n;
        T.absorb(await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h1, salt, buyer.address)) }), L);
        // duplicate commit -> refundAndStop
        printSends('Commit duplicate -> RejectedRefund', await buyer.send({ to: s.registrar,
            value: GRAM('0.1'), body: commitBody(commitmentHash(h1, salt, buyer.address)) }), L);
        T.absorb(await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h1, salt, buyer.address)) }), L);

        // ---- registrar: Reveal (mint + resolver sync + referral + excess refund)
        s.bc.now! += 120;
        const price = await num(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(s.bc, s.registrar, '\u{1F680}\u{1F319}');
        const rev = await buyer.send({ to: s.registrar, value: price + ops + GRAM('2'),
            body: revealBody({ nameHash: h1, salt, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: '\u{1F680}\u{1F319}', content: c1, referrer: referrer.address,
                signature: attest(h1, 2, c1, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
        expect(exitOrRefusal(rev, s.registrar)).toBe(0);
        printSends('Reveal (full fan-out)', rev, L);
        T.absorb(rev, L);
        const it1 = itemAddress(ITEM_CODE(), h1, s.collection);
        L.add(it1, 'item1');

        // ---- registrar: RenewName -> collection UpdateExpiryReq -> item UpdateExpiry
        const rp = await num(s.bc, s.registrar, 'priceRenew', [2n, 1n]);
        const rn = await buyer.send({ to: s.registrar, value: rp + GRAM('0.5'),
            body: renewV2Body({ nameHash: h1, numYears: 1 }) });
        printSends('RenewName', rn, L);
        T.absorb(rn, L);

        // ---- registrar: PushTerm (permissionless term re-push)
        const pt = await stranger.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
            body: pushTermBody(h1) });
        printSends('PushTerm', pt, L);
        T.absorb(pt, L);

        // ---- item: AskTransfer -> SyncOwner -> OwnerSynced -> resolver sync
        const tr = await buyer.send({ to: it1, value: GRAM('1'),
            body: transferBody({ newOwner: buyer2.address, responseDestination: buyer.address,
                forwardTonAmount: GRAM('0.05'), forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        printSends('item AskTransfer (full chain)', tr, L);
        T.absorb(tr, L);

        // ---- item: ResyncOwner
        const rs = await stranger.send({ to: it1, value: GRAM('0.5'), body: resyncOwnerBody() });
        printSends('item ResyncOwner', rs, L);
        T.absorb(rs, L);

        // ---- item: AskStaticData
        T.absorb(await stranger.send({ to: it1, value: GRAM('0.1'), body: getStaticDataBody() }), L);
        // ---- collection: AskRoyaltyParams
        T.absorb(await stranger.send({ to: s.collection, value: GRAM('0.1'),
            body: getRoyaltyParamsBody() }), L);

        // ---- registrar: AdoptItem (mint w/ adopt flag)
        const ad = await stranger.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.05'),
            body: adoptItemBody(h1) });
        printSends('AdoptItem', ad, L);
        T.absorb(ad, L);

        // ---- registrar: auction (StartAuction / PlaceBid outbid refund / SettleAuction)
        const an = '\u{1F680}\u{1F319}\u{1F41B}', ha = regNameHash(an), ca = uriSuffixCell(an);
        T.absorb(await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: startAuctionBody({ nameHash: ha, name: an, emojiCount: 3, numYears: 1,
                startBid: toNano('150'), duration: 86400, content: ca,
                signature: attest(ha, 3, ca, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                    ATT_PURPOSE.startAuction), sigValidUntil: sigUntil(s.bc) }) }), L);
        T.absorb(await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(ha) }), L);
        const ob = await bidder2.send({ to: s.registrar, value: toNano('160'), body: placeBidBody(ha) });
        printSends('PlaceBid outbid refund', ob, L);
        T.absorb(ob, L);
        s.bc.now! += 90000;
        const st = await stranger.send({ to: s.registrar, value: GRAM('0.1'), body: settleAuctionBody(ha) });
        printSends('SettleAuction hammer', st, L);
        T.absorb(st, L);

        // ---- registrar: MakePermanent (needs a single -> AdminMint one first)
        const sn = '\u{1F680}', hs = regNameHash(sn), cs = uriSuffixCell(sn);
        T.absorb(await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: adminMintBody({ nameHash: hs, name: sn, emojiCount: 1, numYears: 1,
                owner: buyer.address, content: cs,
                signature: attest(hs, 1, cs, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                    ATT_PURPOSE.adminMint), sigValidUntil: sigUntil(s.bc) }) }), L);
        const mp = await buyer.send({ to: s.registrar, value: toNano('1001'), body: makePermanentBody(hs) });
        printSends('MakePermanent', mp, L);
        T.absorb(mp, L);

        // ---- registrar: SweepCommitment bounty
        const hc = regNameHash('\u{1F680}\u{1F319}\u{1F41B}\u{1F98A}'), cmt = commitmentHash(hc, 7n, stranger.address);
        T.absorb(await stranger.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) }), L);
        s.bc.now! += 200000;
        const sw = await stranger.send({ to: s.registrar, value: GRAM('0.05'),
            body: sweepCommitmentBody(cmt) });
        printSends('SweepCommitment bounty', sw, L);
        T.absorb(sw, L);

        // ---- registrar: WithdrawFees
        const free = await num(s.bc, s.registrar, 'freeBalance');
        const wf = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: withdrawFeesBody(free / 2n, s.admin.address) });
        printSends('WithdrawFees', wf, L);
        T.absorb(wf, L);

        // ---- registrar: unknown-op refund arm
        const uo = await stranger.send({ to: s.registrar, value: GRAM('1'),
            body: beginCell().storeUint(0xdeadbeef, 32).endCell() });
        printSends('unknown op -> RejectedRefund', uo, L);
        T.absorb(uo, L);

        T.print('R17-A MEASURED SEND-SITE TABLE (bounce bit / stateInit / value as observed)');
    });
});
