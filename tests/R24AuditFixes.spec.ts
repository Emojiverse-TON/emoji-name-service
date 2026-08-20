// R24AuditFixes.spec.ts — REGRESSION PINS FOR THE R24 SECURITY ROUND.
//
// Same contract as R23AuditFixes: every pin below was written against a MEASURED
// pre-fix behaviour, so it goes red if the fix is reverted. The five findings
// this file covers are the ones whose evidence is BEHAVIOURAL — a sequence of
// real transactions on a real sandbox chain — rather than structural. The
// structural half (the preimage's exact bit layout, the domain constant) is
// pinned in audit/round17/signer/A_preimage.spec.ts, which is where it has lived
// since R17.
//
//   R24-1  the attestation binds the PAYER. Two directions, and both matter:
//          a harvested signature is unspendable by anyone else (the fix), and
//          gifting — pay from A, deliver to B — still works (the property the
//          fix had to preserve, and the reason the binding is the SENDER rather
//          than `parties.newOwner`).
//   R24-2  a lot with stakes is untouchable: `SetNormalizationPolicy` after the
//          hammer no longer voids a won auction.
//   R24-4  the collection pointer is staged and the TARGET promotes it.
//   R24-5  `liveCommitments` must move exactly once per real cell allocation —
//          this is the counter the O(1) cell-budget guard is derived from, so a
//          drift of one is a drift in the guard.
//   R24-6  an unbid lot is reclaimable by anyone after UNBID_RECLAIM_WINDOW.
//
// ON `sigValidUntil` IN THIS FILE. The signature and the message body BOTH carry
// the window, and the contract re-derives the hash from the body's copy — so a
// test that calls `sigUntil(bc)` once at signing time and again at body-building
// time, with a clock advance in between, signs one window and transmits another
// and gets a 402 that has nothing to do with what it is testing. Every test here
// that advances the clock between the two therefore pins ONE `until` value and
// uses it twice. (Measured: the gifting pin below failed exactly this way, and
// the harvested-signature pin PASSED for the wrong reason — its assertion is
// satisfied by any refusal, so a window mismatch looked like the payer binding
// working. Both now vary only the thing under test.)
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, wireCollection, GRAM, attest, ATT_PURPOSE, sigUntil,
    regNameHash, nameCell, uriSuffixCell, ADMIN_PATH_VALUE, registerOps,
    exitOf, rejectionReason, exitOrRefusal, totalReceived, stateBudget,
} from './_fixture';
import {
    startAuctionBody, cancelAuctionBody, placeBidBody, settleAuctionBody,
    setNftCollectionBody, confirmNftCollectionBody, cancelNftCollectionBody,
    commitBody, commitmentHash,
    revealBody, sweepCommitmentBody, MIN_AUCTION_START_BID, DEFAULT_PRICES,
    setNormalizationPolicyBody,
} from '../wrappers/EmojiRegistrarV4';
import { announceMinterBody } from '../wrappers/EmojiNft';
// R24-7: `emptyAuctions()` carries the TS mirror of the `Auction` dict value
// (`AuctionValue` in _scale.ts), which is the layout under test in the structural
// pin below. Building the dict through the shared mirror rather than re-declaring
// a serializer here is the point — one mirror, so a struct change cannot pass
// unnoticed. `implant` is the account rewrite the R24-5b ceiling pin needs.
import { emptyAuctions, addrOf, implant } from './_scale';

const UNBID_RECLAIM_WINDOW = 2592000;
const NAME3 = '🚀🌙⭐';
const NAME3B = '🎈🎨🎭';
const NAME2 = '🔥💧';

async function startLot(s: any, name: string, count = 3,
                        opts: { years?: number; dur?: number; startBid?: bigint } = {}) {
    const nh = regNameHash(name);
    const content = uriSuffixCell(name);
    const sig = attest(nh, count, content, s.signer.secretKey, sigUntil(s.bc),
                       s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
    const r = await s.admin.send({
        to: s.registrar, value: ADMIN_PATH_VALUE,
        body: startAuctionBody({
            nameHash: nh, emojiCount: count, numYears: opts.years ?? 1,
            // R24-7: `startBid` is one of the two `coins` fields whose serialized
            // WIDTH decides whether the dict leaf fits 1023 bits, so it is a
            // parameter here rather than a constant.
            startBid: opts.startBid ?? MIN_AUCTION_START_BID, duration: opts.dur ?? 86400,
            sigValidUntil: sigUntil(s.bc), rawName: nameCell(name),
            content, signature: sig,
        }),
    });
    return { nh, r, content };
}

// R24-5: the read itself lives in _fixture.ts (house style — see `registerOps`),
// so this is only the per-stack shorthand these tests call.
const budget = (s: any) => stateBudget(s.bc, s.registrar);
async function commitmentAt(s: any, h: bigint) {
    const r = await s.bc.runGetMethod(s.registrar, 'commitmentAt',
        [{ type: 'int', value: h } as any]);
    return r.stackReader.readBigNumber();
}

// ------------------------------------------------------------------ R24-6
describe('R24-6 permissionless unbid reclaim', () => {
    it('boundary: refused one second early, accepted exactly at the window', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const stranger = await s.bc.treasury('stranger');
        const { nh } = await startLot(s, NAME3);
        const listedAt = s.bc.now!;

        // 1 second early
        s.bc.now = listedAt + UNBID_RECLAIM_WINDOW - 1;
        const before = await stranger.getBalance();
        const early = await stranger.send({ to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(nh), sendMode: 1 });
        console.log('EARLY exit =', exitOf(early, s.registrar),
                    'refund reason =', rejectionReason(early, stranger.address),
                    'value back =', totalReceived(early, stranger.address));
        const after = await stranger.getBalance();
        console.log('EARLY stranger net =', after - before);
        const stillThere = await s.bc.runGetMethod(s.registrar, 'hasAuction', [{ type: 'int', value: nh } as any]);
        expect(stillThere.stackReader.readBoolean()).toBe(true);

        // exactly at the boundary
        s.bc.now = listedAt + UNBID_RECLAIM_WINDOW;
        const ok = await stranger.send({ to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(nh), sendMode: 1 });
        console.log('BOUNDARY exit =', exitOf(ok, s.registrar));
        const gone = await s.bc.runGetMethod(s.registrar, 'hasAuction', [{ type: 'int', value: nh } as any]);
        expect(gone.stackReader.readBoolean()).toBe(false);
        const sb = await budget(s);
        console.log('lots after reclaim =', sb.lots);
        expect(sb.lots).toBe(0);
    }, 200000);

    it('a lot WITH a bid is still untouchable by anyone, at any time', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const stranger = await s.bc.treasury('stranger');
        const bidder = await s.bc.treasury('bidder');
        const { nh } = await startLot(s, NAME3);
        const listedAt = s.bc.now!;
        await bidder.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(nh) });
        s.bc.now = listedAt + UNBID_RECLAIM_WINDOW * 10;
        const r = await stranger.send({ to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(nh), sendMode: 1 });
        console.log('BID LOT stranger cancel exit =', exitOf(r, s.registrar));
        const r2 = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(nh) });
        console.log('BID LOT admin cancel exit =', exitOf(r2, s.registrar));
        const still = await s.bc.runGetMethod(s.registrar, 'hasAuction', [{ type: 'int', value: nh } as any]);
        expect(still.stackReader.readBoolean()).toBe(true);
    }, 200000);

    it('VALUE SAFETY: a stranger who is one second early with a bounce-stripping wallet', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const stranger = await s.bc.treasury('stranger');
        const { nh } = await startLot(s, NAME3);
        const listedAt = s.bc.now!;
        s.bc.now = listedAt + 10;
        // sendMode 0 + bounce false == what a bounce-stripping wallet sends
        const before = await stranger.getBalance();
        const r = await stranger.send({
            to: s.registrar, value: GRAM('1'), body: cancelAuctionBody(nh),
            bounce: false, sendMode: 0,
        });
        const after = await stranger.getBalance();
        console.log('NON-BOUNCEABLE early cancel: exit =', exitOf(r, s.registrar),
                    ' returned =', totalReceived(r, stranger.address),
                    ' stranger net =', after - before);
        // also: a stranger who names a lot that does not exist
        const r2 = await stranger.send({
            to: s.registrar, value: GRAM('1'), body: cancelAuctionBody(regNameHash(NAME3B)),
            bounce: false, sendMode: 0,
        });
        console.log('NON-BOUNCEABLE no-such-lot: exit =', exitOf(r2, s.registrar),
                    ' returned =', totalReceived(r2, stranger.address));
    }, 200000);

    it('SNIPE: after a permissionless reclaim the name is buyable at the tier price', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const sniper = await s.bc.treasury('sniper');
        const { nh } = await startLot(s, NAME3);
        const listedAt = s.bc.now!;
        // sniper pre-commits while the lot is still live
        const salt = 12345n;
        const cmt = commitmentHash(nh, salt, sniper.address);
        s.bc.now = listedAt + UNBID_RECLAIM_WINDOW - 200;
        const cr = await sniper.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
        console.log('pre-commit while lot live: exit =', exitOf(cr, s.registrar),
                    'reason =', rejectionReason(cr, sniper.address));
        s.bc.now = listedAt + UNBID_RECLAIM_WINDOW;
        await sniper.send({ to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(nh), sendMode: 1 });
        const content = uriSuffixCell(NAME3);
        const sig = attest(nh, 3, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, sniper.address);
        const ops = await registerOps(s.bc, s.registrar, NAME3);
        const price = DEFAULT_PRICES.p3;
        const rv = await sniper.send({
            to: s.registrar, value: price + ops + GRAM('0.2'),
            body: revealBody({ nameHash: nh, salt, emojiCount: 3, numYears: 1,
                sigValidUntil: sigUntil(s.bc), newOwner: sniper.address,
                rawName: nameCell(NAME3), content, signature: sig }),
        });
        console.log('SNIPE reveal exit =', exitOf(rv, s.registrar),
                    'reason =', rejectionReason(rv, sniper.address));
        const owned = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: nh } as any]);
        console.log('sniper got the 150-GRAM-floor name for', price, ':', owned.stackReader.readBoolean());
    }, 200000);
});

// ------------------------------------------------------------------ R24-4
describe('R24-4 target-acknowledged collection wiring', () => {
    it('refuses a promotion from a non-staged sender; refuses with nothing staged', async () => {
        const s = await deployStack({});
        const impostor = await s.bc.treasury('impostor');
        // nothing staged
        const r0 = await impostor.send({ to: s.registrar, value: GRAM('0.2'), body: confirmNftCollectionBody() });
        console.log('nothing staged -> exit', exitOf(r0, s.registrar));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        const r1 = await impostor.send({ to: s.registrar, value: GRAM('0.2'), body: confirmNftCollectionBody() });
        console.log('wrong sender -> exit', exitOf(r1, s.registrar));
        const live = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
        expect(live.stackReader.readAddressOpt()).toBe(null);
        const pend = await s.bc.runGetMethod(s.registrar, 'pendingNftCollection', []);
        console.log('pending =', pend.stackReader.readAddressOpt()?.toString());
    }, 200000);

    it('BRICK PROBE: a registration landing between stage and confirm', async () => {
        const s = await deployStack({});
        const buyer = await s.bc.treasury('buyer');
        // step 1 only
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // an ordinary public registration, no collection wired yet
        const nh = regNameHash(NAME2);
        const salt = 999n;
        await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(nh, salt, buyer.address)) });
        s.bc.now = s.bc.now! + 120;
        const content = uriSuffixCell(NAME2);
        const sig = attest(nh, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address);
        const ops = await registerOps(s.bc, s.registrar, NAME2);
        const rv = await buyer.send({
            to: s.registrar, value: DEFAULT_PRICES.p2 + ops + GRAM('0.2'),
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: sigUntil(s.bc), newOwner: buyer.address,
                rawName: nameCell(NAME2), content, signature: sig }),
        });
        console.log('interleaved reveal exit =', exitOf(rv, s.registrar),
                    'reason =', rejectionReason(rv, buyer.address));
        const sb = await budget(s);
        console.log('totalNames now =', sb.names);
        // now step 2
        const r2 = await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });
        console.log('confirm-after-registration exit at registrar =', exitOf(r2, s.registrar));
        const live = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
        console.log('live nftCollection =', live.stackReader.readAddressOpt()?.toString() ?? 'NULL');
        const pend = await s.bc.runGetMethod(s.registrar, 'pendingNftCollection', []);
        console.log('pending still =', pend.stackReader.readAddressOpt()?.toString() ?? 'NULL');
        // any way back?
        const r3 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        console.log('re-stage after a name exists exit =', exitOf(r3, s.registrar));
    }, 200000);

    // R24-4b FLIPPED HALF OF THIS TITLE. It read '...; there is no
    // CancelNftCollection', which was the finding: `pendingSigner` has
    // `CancelSigner` and `pendingAdmin` has `CancelAdminTransfer`, and the staged
    // collection pointer shipped with no exit at all — so a pointer staged and
    // then overtaken by the first registration was frozen non-null FOREVER
    // (promotion needs `totalNames == 0`, and so does re-staging). There IS one
    // now, `0x0000002b`, and it is pinned in the R24-4b block at the end of this
    // file. The rest of this test — replay, and staging a second pointer while
    // one is already live — is unchanged and still measures what it always did.
    it('replay + both-live-and-pending (R24-4b since added the missing CancelNftCollection)', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const live0 = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
        expect(live0.stackReader.readAddressOpt()?.toString()).toBe(s.collection.toString());
        // replay
        const rr = await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });
        console.log('replayed announce -> registrar exit', exitOf(rr, s.registrar));
        // stage a junk-but-live address while the real one is live and registry empty
        const junk = await s.bc.treasury('junkwallet');
        const rs = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(junk.address) });
        console.log('stage junk while live exit =', exitOf(rs, s.registrar));
        const pend = await s.bc.runGetMethod(s.registrar, 'pendingNftCollection', []);
        console.log('pending =', pend.stackReader.readAddressOpt()?.toString());
        // a plain WALLET can acknowledge — the handshake proves liveness, not type
        const rc = await junk.send({ to: s.registrar, value: GRAM('0.2'), body: confirmNftCollectionBody() });
        console.log('WALLET self-promotion exit =', exitOf(rc, s.registrar));
        const live1 = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
        console.log('live nftCollection is now =', live1.stackReader.readAddressOpt()?.toString(),
                    ' (junk =', junk.address.toString(), ')');
    }, 200000);
});

// ------------------------------------------------------------------ R24-5
describe('R24-5 liveCommitments drift', () => {
    it('every mutation path moves the counter exactly once', async () => {
        const s = await deployStack({});
        const u = await s.bc.treasury('u');
        const nh = regNameHash(NAME2);
        const salt = 7n;
        const cmt = commitmentHash(nh, salt, u.address);
        const t0 = s.bc.now!;

        expect((await budget(s)).commitments).toBe(0);
        await u.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
        expect((await budget(s)).commitments).toBe(1);

        // duplicate while live -> refused, counter must not move
        const dup = await u.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
        console.log('dup commit reason =', rejectionReason(dup, u.address));
        expect((await budget(s)).commitments).toBe(1);

        // RE-COMMIT AFTER EXPIRY: overwrite, cell reused, counter must not move
        s.bc.now = t0 + 86400 + 10;
        const re = await u.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
        console.log('re-commit-after-expiry exit =', exitOf(re, s.registrar),
                    'reason =', rejectionReason(re, u.address));
        const afterRe = await budget(s);
        console.log('commits after re-commit =', afterRe.commitments, '(must be 1)');
        expect(afterRe.commitments).toBe(1);

        // sweep too early -> refused, counter must not move
        const early = await u.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(cmt) });
        console.log('early sweep reason =', rejectionReason(early, u.address));
        expect((await budget(s)).commitments).toBe(1);
        // sweep a hash that is not there -> refused, counter must not move
        const nosuch = await u.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(424242n) });
        console.log('no-such sweep reason =', rejectionReason(nosuch, u.address));
        expect((await budget(s)).commitments).toBe(1);

        // sweep for real
        s.bc.now = s.bc.now! + 86400 + 10;
        await u.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(cmt) });
        expect((await budget(s)).commitments).toBe(0);
        // double sweep must not underflow
        await u.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(cmt) });
        expect((await budget(s)).commitments).toBe(0);
    }, 200000);

    it('Reveal decrements exactly once, and a FAILED reveal leaves the counter alone', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const u = await s.bc.treasury('u2');
        const nh = regNameHash(NAME2);
        const salt = 11n;
        const cmt = commitmentHash(nh, salt, u.address);
        await u.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
        s.bc.now = s.bc.now! + 120;
        expect((await budget(s)).commitments).toBe(1);
        const content = uriSuffixCell(NAME2);
        const sig = attest(nh, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, u.address);
        // deliberately UNDERPAY -> refunded, commitment must survive AND stay counted
        const bad = await u.send({
            to: s.registrar, value: GRAM('1'),
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: sigUntil(s.bc), newOwner: u.address,
                rawName: nameCell(NAME2), content, signature: sig }),
        });
        console.log('underpaid reveal reason =', rejectionReason(bad, u.address));
        expect(await commitmentAt(s, cmt)).not.toBe(0n);
        expect((await budget(s)).commitments).toBe(1);
        // now pay properly
        const ops = await registerOps(s.bc, s.registrar, NAME2);
        const ok = await u.send({
            to: s.registrar, value: DEFAULT_PRICES.p2 + ops + GRAM('0.3'),
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: sigUntil(s.bc), newOwner: u.address,
                rawName: nameCell(NAME2), content, signature: sig }),
        });
        console.log('good reveal exit =', exitOf(ok, s.registrar), 'reason =', rejectionReason(ok, u.address));
        const sb = await budget(s);
        console.log('after reveal: names =', sb.names, 'commits =', sb.commitments, 'used =', sb.used);
        expect(sb.commitments).toBe(0);
        expect(sb.names).toBe(1);
        expect(await commitmentAt(s, cmt)).toBe(0n);
    }, 200000);
});

// ------------------------------------------------------------------ R24-2
describe('R24-2 the admin-voids-a-won-auction path', () => {
    it('SetNormalizationPolicy after the hammer no longer voids the win', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const alice = await s.bc.treasury('alice');
        const { nh } = await startLot(s, NAME3);
        await alice.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(nh) });
        s.bc.now = s.bc.now! + 86400 + 10;
        // admin changes the policy AFTER the outcome is known
        const pr = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNormalizationPolicyBody(0xdeadbeefn) });
        console.log('SetNormalizationPolicy exit =', exitOf(pr, s.registrar));
        const settler = await s.bc.treasury('settler');
        const r = await settler.send({ to: s.registrar, value: GRAM('0.3'), body: settleAuctionBody(nh) });
        console.log('settle exit =', exitOf(r, s.registrar), 'reason =', rejectionReason(r, settler.address));
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nh } as any]);
        const got = owner.stackReader.readAddressOpt();
        console.log('owner after settle =', got?.toString(), ' alice =', alice.address.toString());
        expect(got?.toString()).toBe(alice.address.toString());
        // was: "and the snapshotted policy hash is still readable but no longer
        // enforced". R24-7 removed the field AND the `auctionPolicyHash` getter —
        // an unread 256-bit inline field is what overflowed the 1023-bit dict
        // leaf on a large-`startBid` lot. Nothing reads it, so nothing is left to
        // read: the getter is exit 11 now, pinned here so a revert is visible
        // from the finding that motivated it rather than only from R24-7's own
        // pins below.
        await expect(s.bc.runGetMethod(s.registrar, 'auctionPolicyHash',
            [{ type: 'int', value: nh } as any])).rejects.toThrow(/exit_code: 11/);
    }, 200000);
});

// ------------------------------------------------------------------ R24-1
describe('R24-1 attestation binds the payer', () => {
    it('a harvested signature cannot be spent by a different sender', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const victim = await s.bc.treasury('victim');
        const attacker = await s.bc.treasury('attacker');
        const nh = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        // ONE window, signed and transmitted — see the note at the top of the
        // file. Without this the reveal is refused for a stale `sigValidUntil`
        // and the test passes without ever exercising the payer binding.
        const until = sigUntil(s.bc);
        const sig = attest(nh, 2, content, s.signer.secretKey, until, s.registrar, victim.address);
        // attacker holds their OWN aged commitment
        const salt = 5n;
        const cmt = commitmentHash(nh, salt, attacker.address);
        await attacker.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
        s.bc.now = s.bc.now! + 120;
        const ops = await registerOps(s.bc, s.registrar, NAME2);
        const r = await attacker.send({
            to: s.registrar, value: DEFAULT_PRICES.p2 + ops + GRAM('0.3'),
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: until, newOwner: attacker.address,
                rawName: nameCell(NAME2), content, signature: sig }),
        });
        console.log('harvested-signature replay reason =', rejectionReason(r, attacker.address));
        // 402 ERR_BAD_SIGNATURE specifically: the ONLY difference between this
        // reveal and one that succeeds is who sent it, so any other refusal code
        // would mean the test drifted off its subject.
        expect(rejectionReason(r, attacker.address)).toBe(402);
        const reg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: nh } as any]);
        expect(reg.stackReader.readBoolean()).toBe(false);
    }, 200000);

    it('gifting still works: payer A, recipient B', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const payer = await s.bc.treasury('payer');
        const gift = await s.bc.treasury('giftee');
        const nh = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        // Signed for the PAYER, delivered to someone else entirely. This is the
        // property R24-1 had to preserve and the reason the binding is
        // `in.senderAddress` rather than `parties.newOwner`: bind the recipient
        // and this reveal is a 402, and `StartAuction` — whose eventual owner is
        // a bidder who does not exist at attestation time — becomes unsignable.
        const until = sigUntil(s.bc);
        const sig = attest(nh, 2, content, s.signer.secretKey, until, s.registrar, payer.address);
        const salt = 6n;
        await payer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(nh, salt, payer.address)) });
        s.bc.now = s.bc.now! + 120;
        const ops = await registerOps(s.bc, s.registrar, NAME2);
        const r = await payer.send({
            to: s.registrar, value: DEFAULT_PRICES.p2 + ops + GRAM('0.3'),
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: until, newOwner: gift.address,
                rawName: nameCell(NAME2), content, signature: sig }),
        });
        console.log('gift reveal exit =', exitOf(r, s.registrar), 'reason =', rejectionReason(r, payer.address));
        expect(exitOf(r, s.registrar)).toBe(0);
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nh } as any]);
        expect(owner.stackReader.readAddressOpt()?.toString()).toBe(gift.address.toString());
    }, 200000);
});

// ------------------------------------------------------------- R24-5 / R24-6
// STRUCTURAL: the two structs that grew this round, measured rather than
// assumed. `Aux` gained `pendingNftCollection` (R24-4) and `liveCommitments`
// (R24-5); `Auction` gained `listedAt` as its FIRST field (R24-6). Both live in
// cells with a hard 1023-bit ceiling and both are written on paid paths, so
// "it still fits" is a property worth holding a number against rather than
// re-deriving by hand each time one of them grows again.

/** The raw account-state data cell of a deployed contract. */
async function dataOf(bc: any, addr: Address): Promise<Cell> {
    const c = await bc.getContract(addr);
    return c.account!.account!.storage.state.state.data as Cell;
}

// Storage layout: admin(addr) pendingAdmin(addr?) pendingAdminAt(32)
// adminTimelock(32) pendingTimelock(32) pendingTimelockAt(32) config(ref)
// auctions(dict) aux(ref) totalNames(32) ...
function auctionsDictCell(data: Cell): Cell | null {
    const s = data.beginParse();
    s.loadAddress();            // admin
    s.loadMaybeAddress();       // pendingAdmin
    s.loadUint(32); s.loadUint(32); s.loadUint(32); s.loadUint(32);
    s.loadRef();                // config
    const has = s.loadBit();
    return has ? s.loadRef() : null;
}
function auxCell(data: Cell): Cell {
    const s = data.beginParse();
    s.loadAddress();
    s.loadMaybeAddress();
    s.loadUint(32); s.loadUint(32); s.loadUint(32); s.loadUint(32);
    s.loadRef();
    const has = s.loadBit();
    if (has) s.loadRef();
    return s.loadRef();
}

function walk(c: Cell, out: { bits: number; cells: number; deepest: number }, d = 0) {
    out.cells++;
    out.bits = Math.max(out.bits, c.bits.length);
    out.deepest = Math.max(out.deepest, d);
    for (const r of c.refs) walk(r, out, d + 1);
}

describe('R24 structural — the two structs that grew', () => {
    it('Aux + Auction cell budgets, measured', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const { nh, r } = await startLot(s, NAME3);
        expect(exitOf(r, s.registrar)).toBe(0);

        const data = await dataOf(s.bc, s.registrar);
        const aux = auxCell(data);
        const au = { bits: 0, cells: 0, deepest: 0 };
        walk(aux, au);
        console.log('AUX root bits =', aux.bits.length, 'refs =', aux.refs.length,
                    'subtree cells =', au.cells);
        // R24-4 + R24-5 added 268 + 32 bits to Aux. The ceiling is what matters,
        // not the exact figure — a struct that no longer fits is a deploy that
        // fails in the action phase with nothing to read.
        expect(aux.bits.length).toBeLessThanOrEqual(1023);

        const ad = auctionsDictCell(data)!;
        const st = { bits: 0, cells: 0, deepest: 0 };
        walk(ad, st);
        console.log('AUCTIONS dict root bits =', ad.bits.length, 'refs =', ad.refs.length);
        console.log('AUCTIONS widest cell bits =', st.bits, 'cells =', st.cells, 'depth =', st.deepest);
        expect(st.bits).toBeLessThanOrEqual(1023);

        // also with a bid present (highBidder non-null = widest form)
        const bidder = await s.bc.treasury('bidder');
        await bidder.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(nh) });
        const data2 = await dataOf(s.bc, s.registrar);
        const ad2 = auctionsDictCell(data2)!;
        const st2 = { bits: 0, cells: 0, deepest: 0 };
        walk(ad2, st2);
        console.log('AUCTIONS (bid) widest cell bits =', st2.bits, 'cells =', st2.cells);
        // R24-6's `listedAt` costs 32 bits on the WIDEST form of the struct —
        // the one carrying a non-null `highBidder` — so this is the arm that
        // would overflow first.
        expect(st2.bits).toBeLessThanOrEqual(1023);

        // two lots: leaf labels shorten, but the branch structure appears
        await startLot(s, NAME3B);
        const data3 = await dataOf(s.bc, s.registrar);
        const ad3 = auctionsDictCell(data3)!;
        const st3 = { bits: 0, cells: 0, deepest: 0 };
        walk(ad3, st3);
        console.log('AUCTIONS (2 lots) widest cell bits =', st3.bits, 'cells =', st3.cells);
        expect(st3.bits).toBeLessThanOrEqual(1023);
    }, 200000);

    it('R24-5: stateBudget reports STATE_BASE_CELLS on a wired-and-empty chain', async () => {
        const s = await deployStack({});
        const sb = await budget(s);
        console.log('stateBudget =', sb);
        // `STATE_BASE_CELLS` = 1024, and every population term is 0 here. This
        // pins the ONE constant in `estimatedStateCells` that is not derived
        // from a live counter — if it moves, the refusal point moves with it.
        expect(sb.used).toBe(1024);
        expect(sb.names).toBe(0);
        expect(sb.commitments).toBe(0);
        expect(sb.lots).toBe(0);
        // STATE_CELL_CEILING and MAX_ACC_STATE_CELLS (TON config 43). The gap
        // between them is the 4,096-cell reserve that keeps renewals, sweeps and
        // every admin op working after new issuance stops.
        expect(sb.ceiling).toBe(61440);
        expect(sb.hardWall).toBe(65536);
        const CELL = 2;
        const maxNames = (sb.ceiling - sb.used - CELL) / CELL;
        console.log('names at which issuance stops (C=L=0):', maxNames);
    }, 200000);
});

// ===========================================================================
// ROUND TWO. The four fixes below were made AFTER the pins above were written,
// and each one closes a hole the first round opened. Same contract as the rest
// of this file: every number was measured on the pre-fix build.
// ===========================================================================

// ------------------------------------------------------------------ R24-7
//
// THE BUG THAT SHIPPED, AND THE ONE THIS BLOCK EXISTS TO STOP COMING BACK.
//
// `Auction` is a DICT VALUE. A dict leaf must hold the key LABEL plus the whole
// serialized struct in ONE 1023-bit cell — there is no overflow ref for an inline
// field — and two of the struct's fields are `coins`, a VarUInteger16 whose width
// GROWS WITH THE VALUE (4-bit length prefix + up to 120 bits of payload).
//
// R14-5 had added a 256-bit `policyHash` snapshot; R24-2 then deleted the only
// thing that read it, leaving 256 inline bits nothing consumed. R24-6 spent 32
// more on `listedAt`. Measured on that build:
//
//     leaf = 918 + coinsBits(startBid) + coinsBits(highBid)
//     unbid lot                    741 bits    ok
//     bid at the 150 GRAM floor  1,006 bits    ok, 17 bits spare
//     the audit suite's 800M GRAM lot (A_bidstep A5)
//                                1,054 bits    EXIT 8
//
// and `PlaceBid` throws AFTER accepting the value, so a bounce-stripping bidder
// lost the whole bid (measured: 144,115,188 GRAM in, 0 returned). Pre-R24-6 that
// same case sat at 1,022 of 1,023 — the struct was correct by ONE BIT.
//
// R24-7 drops the orphan. The worst case is now 910 bits, for ANY `coins` value
// up to the 2^120-1 ceiling, so the struct is bounded BY CONSTRUCTION.
describe('R24-7 the Auction dict leaf fits 1023 bits at any coins value', () => {
    it('A5 CLASS: a lot listed at 800,000,000 GRAM takes its bid — exit 0, not exit 8', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        // The A_bidstep A5 rig: a whale bidding more than the entire TON supply,
        // which is what makes both `coins` fields serialize at full width.
        const whale = await s.bc.treasury('whale', { balance: GRAM('900000000') });
        const big = GRAM('800000000');
        const { nh, r } = await startLot(s, NAME3, 3, { startBid: big });
        expect(exitOf(r, s.registrar), 'the lot lists').toBe(0);

        const before = await whale.getBalance();
        const bid = await whale.send({ to: s.registrar, value: big, body: placeBidBody(nh) });
        const after = await whale.getBalance();
        console.log('800M GRAM bid exit =', exitOf(bid, s.registrar),
                    ' returned =', totalReceived(bid, whale.address),
                    ' whale net =', after - before);
        // Pre-fix this was exit 8 (cell overflow) with the bid CONSUMED. Both
        // halves are pinned: the write succeeds, and the money is where it
        // belongs rather than stranded on a thrown transaction.
        expect(exitOf(bid, s.registrar), 'the bid is accepted, not exit 8').toBe(0);
        const esc = await s.bc.runGetMethod(s.registrar, 'totalEscrowedBids', []);
        expect(esc.stackReader.readBigNumber(), 'and it is escrowed in full').toBe(big);

        // ...and the leaf that used to be 1,054 bits.
        const data = await dataOf(s.bc, s.registrar);
        const ad = auctionsDictCell(data)!;
        const st = { bits: 0, cells: 0, deepest: 0 };
        walk(ad, st);
        console.log('AUCTIONS widest cell with an 800M GRAM bid =', st.bits, 'bits (was 1,054)');
        expect(st.bits, 'the leaf that overflowed').toBeLessThanOrEqual(1023);
    }, 300000);

    it('STRUCTURAL: the widest leaf the struct can produce — both coins at 2^120-1 — is 910 bits', () => {
        // The `coins` ceiling itself, which no chain state can exceed: TON's
        // VarUInteger16 tops out at 2^120-1 nanoton, ~1.3e27 GRAM against a total
        // supply of 5.1e9. Nothing on chain can build this lot, which is exactly
        // why it belongs in a structural pin rather than a sandbox run.
        const MAX_COINS = (1n << 120n) - 1n;
        const content = beginCell().storeBuffer(Buffer.from('x')).endCell();
        const d = emptyAuctions();
        d.set(regNameHash(NAME3), {
            listedAt: 0xffffffff, highBidder: addrOf(1),
            highBid: MAX_COINS, startBid: MAX_COINS,
            duration: 0xffffffff, endsAt: 0xffffffff, numYears: 0xffff, emojiCount: 0xffff,
            content, label: content,
        });
        const leaf = beginCell().storeDictDirect(d).endCell();
        console.log('widest possible Auction leaf =', leaf.bits.length, 'bits,',
                    leaf.refs.length, 'refs');
        // 267 label (hml_long over a 256-bit sha256 key)
        // + 32 listedAt + 267 highBidder (addr_std) + 124 + 124 (two coins at the
        // ceiling) + 32 duration + 32 endsAt + 16 numYears + 16 emojiCount
        // = 910. `content` and `label` are REFS, so they cost the leaf nothing.
        // With `policyHash` present this was 1,166 — 143 bits over, unbuildable at
        // any bid size; at the 800M GRAM bid actually reachable on chain it was
        // 1,054. The exact figure is pinned, not just the ceiling: a future field
        // that fits today can still be the one that does not fit at full `coins`
        // width, and that is precisely the failure mode this round shipped.
        expect(leaf.bits.length).toBe(910);
        expect(leaf.bits.length).toBeLessThanOrEqual(1023);
        expect(leaf.refs.length).toBeLessThanOrEqual(4);
        console.log('headroom at the coins ceiling =', 1023 - leaf.bits.length, 'bits');
    });
});

// ------------------------------------------------------------------ R24-5b
//
// THE FIRST DRAFT OF R24-5 GUARDED `Reveal`, AND THAT WAS THE BUG.
//
// A reveal is CELL-NEUTRAL: it deletes one commitment (-2 cells) and writes one
// name (+2). `stateBudget().used` is the same number before and after. So a
// headroom guard on that arm cannot prevent growth — it can only refuse a
// purchase that was already safe, and the refused op is the one that would have
// RELEASED a cell.
//
// The cost scaled badly: at the ceiling EVERY in-flight buyer holding a paid,
// valid, correctly-aged commitment is refused 482, and an attacker needed only
// ~208 concurrent commitments (~10 GRAM/day) to freeze the whole public purchase
// path. `Commit` carries the guard instead — it is the only permissionless op
// that actually grows the account.
//
// The pairing below is the whole fix: ONE account, ONE moment, two ops, opposite
// answers.
describe('R24-5b the headroom guard is on Commit, not on Reveal', () => {
    /**
     * Rewrite `totalNames` in the live c4 and put the account back.
     *
     * 30,207 names is ~2.4 million real transactions away; the guard's refusal
     * point is a property of the COUNTER, so the counter is what the test moves.
     * Everything else in the root — config, aux (which holds the real
     * commitment), the dicts, the balance — is carried across untouched, and the
     * parse asserts it consumed the whole cell so a layout change fails here
     * loudly instead of silently writing a different field.
     */
    async function setTotalNames(bc: any, addr: Address, n: number) {
        const c = await bc.getContract(addr);
        const state: any = c.account.account.storage.state;
        const code: Cell = state.state.code;
        const data: Cell = state.state.data;
        const balance: bigint = c.account.account.storage.balance.coins;
        const p = data.beginParse();
        const admin = p.loadAddress();
        const pendingAdmin = p.loadMaybeAddress();
        const pendingAdminAt = p.loadUint(32), adminTimelock = p.loadUint(32);
        const pendingTimelock = p.loadUint(32), pendingTimelockAt = p.loadUint(32);
        const config = p.loadRef();
        const auctions = p.loadMaybeRef();
        const aux = p.loadRef();
        p.loadUint(32);                                   // totalNames, replaced
        const totalRevenue = p.loadUintBig(128);
        const totalRegistrations = p.loadUint(32), totalRenewals = p.loadUint(32);
        const escrowedTotal = p.loadUintBig(64), liveLots = p.loadUint(32);
        const names = p.loadMaybeRef();
        if (p.remainingBits !== 0 || p.remainingRefs !== 0) {
            throw new Error('registrar c4 layout moved — fix this helper, do not relax the test');
        }
        await implant(bc, addr, code, beginCell()
            .storeAddress(admin).storeAddress(pendingAdmin)
            .storeUint(pendingAdminAt, 32).storeUint(adminTimelock, 32)
            .storeUint(pendingTimelock, 32).storeUint(pendingTimelockAt, 32)
            .storeRef(config).storeMaybeRef(auctions).storeRef(aux)
            .storeUint(n, 32).storeUint(totalRevenue, 128)
            .storeUint(totalRegistrations, 32).storeUint(totalRenewals, 32)
            .storeUint(escrowedTotal, 64).storeUint(liveLots, 32)
            .storeMaybeRef(names).endCell(), balance);
    }

    it('AT THE CEILING: a fresh Commit is refused 482 while an in-flight Reveal still completes', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const buyer = await s.bc.treasury('ceiling-buyer');
        const latecomer = await s.bc.treasury('ceiling-latecomer');

        // A real, paid, correctly-aged commitment — the in-flight buyer.
        const nh = regNameHash(NAME2);
        const salt = 4242n;
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(nh, salt, buyer.address)) });
        s.bc.now = s.bc.now! + 120;
        expect((await budget(s)).commitments).toBe(1);

        // Park the account EXACTLY on the refusal point. `hasStateHeadroom` is
        // `used + CELLS_PER_NAME <= STATE_CELL_CEILING`, and
        // `used = 1024 + 2N + 2C + 2L`, so N + C + L = 30,208 gives
        // used = 61,440 and 61,442 > 61,440 — refused by one entry.
        //
        // 30,207 is also deliberately BELOW `NAMES_SOFT_CAP` (32,000): if the
        // name cap were the thing firing, the reveal would be refused 434 and
        // this test would prove nothing about the cell guard.
        await setTotalNames(s.bc, s.registrar, 30207);
        const at = await budget(s);
        console.log('parked at', at);
        expect(at.used).toBe(61440);
        expect(at.used + 2).toBeGreaterThan(at.ceiling);
        expect(at.names).toBeLessThan(32000);

        // (a) a NEW commitment — the op that would actually grow the account.
        const fresh = await latecomer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(regNameHash(NAME3B), 1n, latecomer.address)) });
        console.log('fresh Commit at the ceiling: exit =', exitOf(fresh, s.registrar),
                    'reason =', rejectionReason(fresh, latecomer.address));
        expect(rejectionReason(fresh, latecomer.address), 'ERR_STATE_BUDGET').toBe(482);
        expect((await budget(s)).commitments, 'and it did not land').toBe(1);

        // (b) the SAME account, the SAME moment: the reveal of the commitment
        // that was already paid for. Cell-neutral, so it must go through — this
        // is the arm the first draft refused, and refusing it at the ceiling is
        // what turned a capacity check into a denial-of-service primitive.
        const content = uriSuffixCell(NAME2);
        const sig = attest(nh, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address);
        const ops = await registerOps(s.bc, s.registrar, NAME2);
        const rv = await buyer.send({
            to: s.registrar, value: DEFAULT_PRICES.p2 + ops + GRAM('0.3'),
            body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1,
                sigValidUntil: sigUntil(s.bc), newOwner: buyer.address,
                rawName: nameCell(NAME2), content, signature: sig }),
        });
        console.log('Reveal at the ceiling: exit =', exitOf(rv, s.registrar),
                    'reason =', rejectionReason(rv, buyer.address));
        expect(rejectionReason(rv, buyer.address), 'NOT refused — a reveal is cell-neutral').toBe(null);
        expect(exitOf(rv, s.registrar)).toBe(0);
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nh } as any]);
        expect(owner.stackReader.readAddressOpt()?.toString()).toBe(buyer.address.toString());

        // and the measurement that proves WHY: the account is no bigger.
        const post = await budget(s);
        console.log('after the reveal:', post);
        expect(post.used, 'cell-neutral: -1 commitment, +1 name').toBe(at.used);
        expect(post.commitments).toBe(0);
        expect(post.names).toBe(30208);
    }, 300000);
});

// ------------------------------------------------------------------ R24-6b
//
// R24-6 MADE `CancelAuction` PERMISSIONLESS AND THE REFUND SWEEP WAS NOT
// RE-APPLIED.
//
// Six rounds (R8-12, R10-1, R13-2, R14-2, R14B1-1, R23-4) converted every
// permissionless paid handler in this contract from `throw` to `refundAndStop`,
// because real wallets strip the bounce flag and a throw therefore keeps the
// sender's whole value. `CancelAuction` was exempt for exactly one reason — it
// was admin-only — and R24-6 removed that reason.
//
// Measured on the first draft, all non-bounceable, all returning 0:
//   truncated body (96 bits)          -> exit 9,   whole 1 GRAM kept
//   one second before the window      -> exit 483, whole 1 GRAM kept
//   lost the reclaim race to another bot -> exit 429, whole 0.3 GRAM kept
//
// The last is the sharpest: R24-6 CREATES that race by making reclaim a
// bounty-free public good, so a bot that loses one race in two would be PAYING
// the registrar to keep the namespace tidy.
describe('R24-6b a refused permissionless CancelAuction refunds, it does not confiscate', () => {
    it('too early / lost race / truncated body: the value comes BACK, measured on the balance', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const bot = await s.bc.treasury('reclaimbot');
        const rival = await s.bc.treasury('rivalbot');
        const { nh } = await startLot(s, NAME3);
        const listedAt = s.bc.now!;

        // ---- (1) TOO EARLY, from a bounce-stripping wallet -----------------
        // sendMode 0 + bounce false is what a real wallet sends: nothing comes
        // back on a throw, so the refusal has to carry the money itself.
        s.bc.now = listedAt + 10;
        const b0 = await bot.getBalance();
        const early = await bot.send({ to: s.registrar, value: GRAM('1'),
                                       body: cancelAuctionBody(nh), bounce: false, sendMode: 0 });
        const b1 = await bot.getBalance();
        console.log('EARLY  reason =', rejectionReason(early, bot.address),
                    ' returned =', totalReceived(early, bot.address),
                    ' bot net =', b1 - b0);
        expect(rejectionReason(early, bot.address), 'ERR_AUCTION_NOT_STALE').toBe(483);
        // Pre-fix: exit 483 with the whole GRAM kept, i.e. net ~= -1 GRAM.
        expect(totalReceived(early, bot.address), 'the GRAM comes back').toBeGreaterThan(GRAM('0.9'));
        expect(b0 - b1, 'net cost is gas, not the payment').toBeLessThan(GRAM('0.05'));

        // ---- (2) TRUNCATED BODY --------------------------------------------
        // op32 + queryId64 and no nameHash: 96 bits where the op declares 352.
        // Pre-fix this loaded past the end and died with exit 9, uncatalogued and
        // uncorrelated, holding the whole payment.
        const stub = beginCell().storeUint(0x00000043, 32).storeUint(0, 64).endCell();
        const b2 = await bot.getBalance();
        const short = await bot.send({ to: s.registrar, value: GRAM('1'), body: stub,
                                       bounce: false, sendMode: 0 });
        const b3 = await bot.getBalance();
        console.log('SHORT  exit =', exitOf(short, s.registrar),
                    ' reason =', rejectionReason(short, bot.address),
                    ' returned =', totalReceived(short, bot.address), ' bot net =', b3 - b2);
        expect(exitOf(short, s.registrar), 'a refusal, not exit 9').toBe(0);
        expect(rejectionReason(short, bot.address), 'ERR_BAD_BODY').toBe(468);
        expect(b2 - b3, 'net cost is gas, not the payment').toBeLessThan(GRAM('0.05'));

        // ---- (3) LOST RACE --------------------------------------------------
        // The rival reclaims first; ours arrives at a lot that no longer exists.
        s.bc.now = listedAt + UNBID_RECLAIM_WINDOW;
        const won = await rival.send({ to: s.registrar, value: GRAM('0.3'),
                                       body: cancelAuctionBody(nh), sendMode: 1 });
        expect(exitOf(won, s.registrar), 'the rival wins the race').toBe(0);
        const b4 = await bot.getBalance();
        const lost = await bot.send({ to: s.registrar, value: GRAM('0.3'),
                                      body: cancelAuctionBody(nh), bounce: false, sendMode: 0 });
        const b5 = await bot.getBalance();
        console.log('LOST   reason =', rejectionReason(lost, bot.address),
                    ' returned =', totalReceived(lost, bot.address), ' bot net =', b5 - b4);
        expect(rejectionReason(lost, bot.address), 'ERR_NO_AUCTION').toBe(429);
        expect(b4 - b5, 'losing a race must not cost the bot its stake').toBeLessThan(GRAM('0.05'));
    }, 300000);

    it('the ADMIN path still THROWS — an admin mistake is loud, not quietly refunded', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const { nh } = await startLot(s, NAME3);
        const listedAt = s.bc.now!;

        // A lot that does not exist. The admin gets a THROW (429) and no
        // RejectedRefund: an admin op is sent by a known operator from a
        // bounceable wallet, and this contract's house rule (SetPartner,
        // AddResolver) is that admin mistakes fail loudly.
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
                                       body: cancelAuctionBody(regNameHash(NAME3B)) });
        console.log('ADMIN no-such-lot exit =', exitOf(r, s.registrar),
                    ' refund =', rejectionReason(r, s.admin.address));
        expect(exitOf(r, s.registrar), 'ERR_NO_AUCTION, thrown').toBe(429);
        expect(rejectionReason(r, s.admin.address), 'and NOT converted to a refund').toBe(null);

        // ...and the admin's unconditional door is intact: no waiting period.
        // A bad listing must be retractable immediately, not in a fortnight.
        s.bc.now = listedAt + 10;
        const ok = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(nh) });
        console.log('ADMIN early cancel exit =', exitOf(ok, s.registrar), '(the window does NOT bind admin)');
        expect(exitOf(ok, s.registrar)).toBe(0);
        const gone = await s.bc.runGetMethod(s.registrar, 'hasAuction', [{ type: 'int', value: nh } as any]);
        expect(gone.stackReader.readBoolean()).toBe(false);
    }, 300000);
});

// ------------------------------------------------------------------ R24-4b
//
// EVERY OTHER STAGED FIELD IN THIS SYSTEM HAS AN EXIT: `pendingSigner` has
// `CancelSigner`, `pendingAdmin` has `CancelAdminTransfer`. `pendingNftCollection`
// shipped with none — so a pointer staged and then overtaken by the first
// registration was frozen non-null FOREVER (promotion needs `totalNames == 0`,
// and so does re-staging), and `pendingNftCollection()` permanently advertised an
// address that could never land. Inert, but R7-11 / V7-30's rule is that staged
// state must be both READABLE and RETRACTABLE.
describe('R24-4b the staged collection pointer has an exit', () => {
    const pendingOf = async (s: any) =>
        (await s.bc.runGetMethod(s.registrar, 'pendingNftCollection', [])).stackReader.readAddressOpt();

    it('CancelNftCollection clears the staged pointer; a non-admin is refused', async () => {
        const s = await deployStack({});
        const stranger = await s.bc.treasury('stranger4b');

        // nothing staged -> 481, the same code ConfirmNftCollection answers.
        const none = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                                          body: cancelNftCollectionBody() });
        console.log('cancel with nothing staged -> exit', exitOf(none, s.registrar));
        expect(exitOf(none, s.registrar), 'ERR_NO_PENDING_COLLECTION').toBe(481);

        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        expect((await pendingOf(s))?.toString(), 'staged').toBe(s.collection.toString());

        // a stranger cannot retract it — unlike the PROMOTE, which is authorised
        // by the staging itself and must be sendable by the target.
        const bad = await stranger.send({ to: s.registrar, value: GRAM('0.2'),
                                          body: cancelNftCollectionBody() });
        console.log('non-admin cancel -> exit', exitOf(bad, s.registrar));
        expect(exitOf(bad, s.registrar), 'ERR_NOT_ADMIN').toBe(401);
        expect((await pendingOf(s))?.toString(), 'pointer untouched').toBe(s.collection.toString());

        // the admin retracts it.
        const ok = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                                        body: cancelNftCollectionBody() });
        console.log('admin cancel -> exit', exitOf(ok, s.registrar));
        expect(exitOf(ok, s.registrar)).toBe(0);
        expect(await pendingOf(s), 'staged pointer cleared').toBe(null);

        // a retraction is not a brick: the handshake still completes afterwards,
        // which is the whole reason the op is worth having.
        const live0 = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
        expect(live0.stackReader.readAddressOpt(), 'the LIVE pointer was never touched').toBe(null);
        await wireCollection(s);
        const live1 = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
        expect(live1.stackReader.readAddressOpt()?.toString()).toBe(s.collection.toString());
    }, 300000);

    it('a retracted pointer cannot then promote itself', async () => {
        const s = await deployStack({});
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: cancelNftCollectionBody() });
        // The collection announces itself to its own minter, exactly as the
        // deploy runbook's step 2 does — and lands on an empty slot.
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });
        console.log('announce after retraction -> registrar exit', exitOf(r, s.registrar),
                    'reason', rejectionReason(r, s.collection), 'txs', r.transactions.length);
        // R25-6 converted this arm from `assert ... throw ERR_NO_PENDING_COLLECTION`
        // to `refundAndStop`, so the compute exit is 0 and 481 travels in the
        // RejectedRefund body instead. R25-6b then stopped the registrar answering
        // the collection's counter-refusal: between the two fixes this exchange ran
        // to 389 transactions and exit -14, with the operator's value burned.
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(rejectionReason(r, s.collection), 'ERR_NO_PENDING_COLLECTION').toBe(481);
        expect(r.transactions.length, 'no RejectedRefund ping-pong').toBeLessThanOrEqual(6);
        const live = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
        expect(live.stackReader.readAddressOpt(), 'and nothing went live').toBe(null);
    }, 300000);
});
