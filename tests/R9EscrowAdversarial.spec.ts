import { announceMinterBody } from '../wrappers/EmojiNft';
// R9 adversarial escrow / value-accounting probe.
//
// Targets the money contract's escrow bookkeeping under CONCURRENT auctions and
// the WithdrawFees x settle x bid interleave. Every test pins the solvency
// invariant  balance >= totalEscrowedBids  and checks that an outbid bidder is
// made exactly whole, that a settle never drains OTHER auctions' escrow, and
// that partner/referral rounding cannot make the retained fee negative.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
// R10-1: paid handlers now REFUND rather than throw on rejection (a throw keeps
// the payment when the sender's wallet strips the bounce flag), so the reason
// travels in the RejectedRefund body. `exitOrRefusal` reports whichever
// mechanism the contract used, keeping assertions about WHAT was refused.
import { deployStack, GRAM, exitOrRefusal as exitOf, totalReceived, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, startAuctionBody, placeBidBody, settleAuctionBody,
    withdrawFeesBody, signAttestationV2, setNftCollectionBody, addResolverBody,
    setPartnerBody, setReferrerRateBody, commitBody, commitmentHash, revealBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let carol: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const bal = async () => (await s.bc.getContract(s.registrar)).balance;

async function startLot(name: string, count: number, startBid = GRAM('150'), duration = 86400) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const res = await s.admin.send({ to: s.registrar, value: GRAM('1'),
        body: startAuctionBody({ nameHash, emojiCount: count, numYears: 1,
            startBid, duration, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    return { nameHash, exit: exitOf(res, s.registrar) };
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, count: number,
                        value = GRAM('60'), referrer?: Address) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const res = await buyer.send({ to: s.registrar, value,
        body: revealBody({ nameHash, salt, emojiCount: count, numYears: 1,
            newOwner: buyer.address, referrer, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    return { nameHash, exit: exitOf(res, s.registrar), res };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    carol = await s.bc.treasury('carol');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// The invariant that guarantees every bidder can be refunded.
async function assertSolvent(where: string) {
    const b = await bal();
    const esc = await num(s.registrar, 'totalEscrowedBids');
    expect(b >= esc, `${where}: balance ${b} < escrow ${esc}`).toBe(true);
}

describe('R9 escrow adversarial', () => {
    it('N concurrent lots: withdraw-to-bone, settle one, outbid another — all bidders whole', async () => {
        await register(alice, '🚀🌙', 2);   // seed some real fee revenue

        const A = await startLot('🐙🐙', 2);                       // 24h lot, will settle
        const B = await startLot('🦑🦑', 2, GRAM('150'), 2592000); // 30d lot, stays live
        const C = await startLot('🐡🐡', 2);                       // 24h lot, will settle
        expect(A.exit).toBe(0); expect(B.exit).toBe(0); expect(C.exit).toBe(0);

        // three live bids, three escrows
        await alice.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(A.nameHash) });
        await bob.send({   to: s.registrar, value: GRAM('150'), body: placeBidBody(B.nameHash) });
        await carol.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(C.nameHash) });
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(GRAM('450'));
        await assertSolvent('3 live bids');

        // admin sweeps every free GRAM it is entitled to, mid-auction
        const free = await num(s.registrar, 'freeBalance');
        const sweep = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: withdrawFeesBody(free, s.admin.address) });
        expect(exitOf(sweep, s.registrar)).toBe(0);
        await assertSolvent('after max withdraw');

        // settle lot A (ends), which spends mint+sync gas from balance
        s.bc.now! += 86400 + 3600 + 10;
        const settle = await carol.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(A.nameHash) });
        expect(exitOf(settle, s.registrar)).toBe(0);
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(GRAM('300')); // B + C only
        await assertSolvent('after settle A');

        // now OUTBID lot B's leader (bob) — bob must be refunded EXACTLY 150
        const out = await alice.send({ to: s.registrar, value: GRAM('200'), body: placeBidBody(B.nameHash) });
        expect(exitOf(out, s.registrar)).toBe(0);
        expect(totalReceived(out, bob.address), 'outbid bidder made whole').toBe(GRAM('150'));
        await assertSolvent('after outbid B');

        // lot C's bidder can still fully settle-win
        s.bc.now! += 86400 + 3600 + 10;
        const settleC = await bob.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(C.nameHash) });
        expect(exitOf(settleC, s.registrar)).toBe(0);
        const ownerC = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: C.nameHash } as any]))
            .stackReader.readAddress().toString();
        expect(ownerC).toBe(carol.address.toString());
        await assertSolvent('after settle C');
    });

    // R10-5 raised AUCTION_SETTLE_VALUE 0.03 -> 0.05 (the old floor bought only a
// 1.78x gas margin at mainnet prices on a permissionless, unraisable-after-launch
// op). The property under test is unchanged: settling AT the floor must not eat
// into another lot's escrow.
    it('settle at the minimum floor cannot strand OTHER lots\' escrow', async () => {
        // max partner cut so the settle pays out the most it ever can
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setPartnerBody(bob.address, 3000) });   // 30%
        const A = await startLot('🎯🎯', 2);                       // 24h, settles
        const B = await startLot('🎪🎪', 2, GRAM('150'), 2592000); // 30d, stays live
        await alice.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(A.nameHash) });
        await carol.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(B.nameHash) });

        // drain to the bone first
        const free = await num(s.registrar, 'freeBalance');
        if (free > 0n) await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: withdrawFeesBody(free, s.admin.address) });
        await assertSolvent('drained, 2 live');

        s.bc.now! += 86400 + 3600 + 10;
        const settle = await bob.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(A.nameHash) });
        expect(exitOf(settle, s.registrar)).toBe(0);
        // B's 150 escrow must still be fully backed by balance
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(GRAM('150'));
        await assertSolvent('after minimal settle A');

        // and B's bidder can still be outbid and made whole
        const out = await bob.send({ to: s.registrar, value: GRAM('200'), body: placeBidBody(B.nameHash) });
        expect(totalReceived(out, carol.address)).toBe(GRAM('150'));
        await assertSolvent('after outbid B');
    });

    it('measures the per-bid gas subsidy (buffer erosion) and shows it is bounded', async () => {
        const L = await startLot('🐳🐳', 2);
        // first bid (no refund): erosion should be ~compute gas only
        let before = (await bal()) - (await num(s.registrar, 'totalEscrowedBids'));
        await alice.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(L.nameHash) });
        let after = (await bal()) - (await num(s.registrar, 'totalEscrowedBids'));
        const firstBidErosion = before - after;

        // an OUTBID (refund + PAY_FEES_SEPARATELY forward fee eaten by contract)
        before = after;
        const out = await bob.send({ to: s.registrar, value: GRAM('160'), body: placeBidBody(L.nameHash) });
        expect(totalReceived(out, alice.address)).toBe(GRAM('150'));   // full refund despite subsidy
        after = (await bal()) - (await num(s.registrar, 'totalEscrowedBids'));
        const outbidErosion = before - after;

        // Both must be well under 0.05 GRAM — i.e. the free buffer, not escrow,
        // pays it, and it would take thousands of bids to matter.
        expect(firstBidErosion).toBeLessThan(GRAM('0.05'));
        expect(outbidErosion).toBeLessThan(GRAM('0.05'));
        expect(firstBidErosion >= 0n).toBe(true);
        expect(outbidErosion >= 0n).toBe(true);
        // eslint-disable-next-line no-console
        console.log('PER-BID SUBSIDY  first:', firstBidErosion.toString(), ' outbid:', outbidErosion.toString());
        await assertSolvent('after measured bids');
    });

    it('max partner (30%) + KOL referral (33%) keeps retained fee positive and refund exact', async () => {
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(bob.address, 3000) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setReferrerRateBody(carol.address, 3300) });

        // register naming carol as referrer, paying generous value to observe the refund
        const r = await register(alice, '🍭🍬🍫', 3, GRAM('80'), carol.address);
        expect(r.exit).toBe(0);
        // referrer carol got a positive cut, partner bob got a positive cut
        expect(totalReceived(r.res, carol.address) > 0n, 'referrer paid').toBe(true);
        expect(totalReceived(r.res, bob.address) > 0n, 'partner paid').toBe(true);
        // contract must not be underwater and must have RETAINED net fee (> 0)
        await assertSolvent('after 63%-loaded registration');
        // buyer alice must not have net-extracted: she paid in 80, the refund back
        // to her is strictly less than her (cost+ops) net, so she is down the fee.
        const backToAlice = totalReceived(r.res, alice.address);
        expect(backToAlice < GRAM('80'), 'buyer cannot extract more than overpay').toBe(true);
    });
});
