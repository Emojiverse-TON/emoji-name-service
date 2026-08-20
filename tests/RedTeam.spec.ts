import { announceMinterBody } from '../wrappers/EmojiNft';
// RedTeam.spec.ts — adversarial suite for emoji_registrar_v4
//
// Written from an attacker's seat. Every assertion states what a CORRECT
// registrar must do, so a passing run means the invariant holds and a failing
// run localises the defect. Findings are tagged RT-n and cross-referenced in
// AUDIT_FINDINGS.md.
//
// Run:  node build.mjs && npx vitest run tests/RedTeam.spec.ts

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
// R10-1: the paid handlers now REFUND rather than throw on a rejection (a throw
// keeps the payment when the sender's wallet strips the bounce flag), so the reason
// travels in the RejectedRefund body instead of the compute exit code.
// `exitOrRefusal` reports whichever mechanism the contract used, keeping every
// assertion below about WHAT was refused rather than HOW it was signalled.
import { deployStack, GRAM, YEAR, GRACE, exitOrRefusal as exitOf, totalReceived, Stack, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
    regNameHash, nameCell, uriSuffixCell, commitmentHash, commitBody, revealBody,
    renewV2Body, startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    adminMintBody, makePermanentBody, setPartnerBody, setReferralBpsBody,
    setReferrerRateBody, withdrawFeesBody, sweepCommitmentBody, signAttestationV2,
    MIN_AUCTION_START_BID, ATT_PURPOSE,
    // R21-I4: the whole admin surface, for the enumerated authority test in RT-9.
    updateSignerBody, cancelSignerBody, setNftCollectionBody, cancelNftCollectionBody,
    addResolverBody,
    removeResolverBody, setFirstYearPriceBody, setFeeDestinationBody, setCommitTimingBody,
    initiateAdminTransferBody, cancelAdminTransferBody, setAdminTimelockBody,
    removePartnerBody, removeReferrerRateBody, setPermanentPriceBody, lockPricesBody,
    adminImportBody, lockImportsBody, setNormalizationPolicyBody, lockNormalizationPolicyBody,
} from '../wrappers/EmojiRegistrarV4';
// R21-I4: the admin-gated set is PARSED from the contract, not typed here.
import { adminOnlyArms, registrarArms } from './_opcodes';

// error codes from the contract
const ERR = {
    NOT_ADMIN: 401, BAD_SIG: 402, BAD_YEARS: 404, NAME_TAKEN: 405, INSUFFICIENT: 406,
    NOT_FOUND: 407, EXPIRED: 408, NOT_OWNER: 409, SINGLE_LOCKED: 427,
    AUCTION_EXISTS: 428, NO_AUCTION: 429, AUCTION_ENDED: 430, AUCTION_LIVE: 431,
    BID_TOO_LOW: 432, NAME_UNAVAILABLE: 434, ALREADY_PERMANENT: 442,
    SKIN_TONE: 440, BYTES_MISMATCH: 439, RANGE_CHECK: 5,
};

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;
let partner: SandboxContract<TreasuryContract>;
let kol: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const bool = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBoolean();

/** Launch schedule, mirrored so the harness can quote a sufficient value. */
const LIST_PRICE: Record<number, string> = { 2:'20', 3:'15', 4:'5', 5:'3', 6:'1.5', 7:'1.5' };
const RENEW_PRICE: Record<number, string> = { 1:'50', 2:'10', 3:'7.5', 4:'3', 5:'1.5', 6:'0.75', 7:'0.75' };
function quote(emojiCount: number, numYears: number): bigint {
    return GRAM(LIST_PRICE[emojiCount] ?? '2.5')
         + BigInt(numYears - 1) * GRAM(RENEW_PRICE[emojiCount] ?? '1.25');
}

/** Full happy-path public registration (commit, wait, reveal). */
async function register(buyer: SandboxContract<TreasuryContract>, name: string,
                        emojiCount: number, numYears = 1,
                        o: { value?: bigint; owner?: Address; referrer?: Address | null } = {}) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const sent = o.value ?? (quote(emojiCount, numYears) + GRAM('2'));   // price + ops headroom
    const res = await buyer.send({ to: s.registrar, value: sent,
        body: revealBody({
            nameHash, salt, emojiCount, numYears,
            newOwner: o.owner ?? buyer.address, referrer: o.referrer ?? null,
            name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address),
        }) });
    return { res, nameHash, content, sent, exit: exitOf(res, s.registrar) };
}

async function startAuction(name: string, emojiCount: number, numYears = 1,
                            startBid = GRAM('300'), duration = 86400) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
        body: startAuctionBody({
            nameHash, emojiCount, numYears, startBid, duration,
            name, content, signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
        }) });
    return { res, nameHash, content, exit: exitOf(res, s.registrar) };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    mallory = await s.bc.treasury('mallory');
    partner = await s.bc.treasury('partner');
    kol = await s.bc.treasury('kol');
    // wire NFT collection + resolver, as mainnet will be
    const { setNftCollectionBody, addResolverBody } = await import('../wrappers/EmojiRegistrarV4');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ===========================================================================
// RT-1  AUCTION x PUBLIC REGISTRATION COLLISION
// Reveal never inspects st.auctions; SettleAuction never re-checks
// availability. A drop lot and a public registration can both claim one name.
// ===========================================================================

/** R8-12: the realistic paid-path failures now REFUND and return exit 0 instead
 *  of throwing, because a throw keeps the money when the sender stripped the
 *  bounce flag — verified live on a local net, OpenMask does exactly that. The
 *  reason moved from the exit code into the refund message. */
function rejectCode(r: any, fallbackTo?: any): number {
    for (const t of r?.transactions ?? []) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const sl = (m as any).body?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return 0;
}

describe('RT-1 auction / registration collision', () => {
    it('a live auction lot cannot be publicly registered out from under bidders', async () => {
        const name = '🔥🐍💎';
        const { exit: aExit, nameHash } = await startAuction(name, 3);
        expect(aExit).toBe(0);

        await mallory.send({ to: s.registrar, value: GRAM('320'), body: placeBidBody(nameHash) });
        expect(await num(s.registrar, 'minNextBid', [nameHash])).toBeGreaterThan(0n);

        // Mallory now tries to buy the very name that is under the hammer, at list price.
        const { exit } = await register(alice, name, 3, 1);
        expect([ERR.NAME_UNAVAILABLE, ERR.AUCTION_EXISTS, ERR.NAME_TAKEN]).toContain(exit);
        expect(await bool(s.registrar, 'isRegistered', [nameHash])).toBe(false);
    });

    it('settling an auction cannot overwrite a name registered in the meantime', async () => {
        const name = '🌈✨🦄';
        const { nameHash } = await startAuction(name, 3);
        await bob.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(nameHash) });

        await register(alice, name, 3, 1);           // may or may not land, per RT-1a
        const ownerBefore = await bool(s.registrar, 'isRegistered', [nameHash]);

        s.bc.now! += 86400 + 3600 + 10;
        const settle = await mallory.send({ to: s.registrar, value: GRAM('0.05'),
            body: settleAuctionBody(nameHash) });

        // exactly ONE issuance path may own the name; the loser must be refunded,
        // never silently overwritten.
        if (ownerBefore) expect(exitOf(settle, s.registrar)).not.toBe(0);
    });

    it('AdminMint correctly refuses a name with a live auction (control case)', async () => {
        const name = '🎯🎪';
        const { nameHash, content } = await startAuction(name, 2);
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash, emojiCount: 2, numYears: 1, owner: alice.address,
                name, content, signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        expect(exitOf(res, s.registrar)).toBe(ERR.AUCTION_EXISTS);
    });
});

// ===========================================================================
// RT-2  RENEWALS — term inflation, permanence bypass, uint32 ceiling
// ===========================================================================
describe('RT-2 renewals', () => {
    it('renewal is permissionless but must not let a name outrun its tier economics', async () => {
        const { nameHash, exit } = await register(alice, '🚀🌙', 2, 5);
        expect(exit, 'setup registration must succeed').toBe(0);
        const start = await num(s.registrar, 'expiryOf', [nameHash]);

        // A stranger renews repeatedly. Nothing in the contract caps TOTAL term.
        let calls = 0;
        for (let i = 0; i < 30; i++) {
            const r = await mallory.send({ to: s.registrar, value: GRAM('60'),
                body: renewV2Body({ nameHash, numYears: 5 }) });
            if (exitOf(r, s.registrar) !== 0) break;
            calls++;
        }
        const end = await num(s.registrar, 'expiryOf', [nameHash]);
        const yearsHeld = Number(end - start) / YEAR;
        console.log(`RT-2: ${calls} renewals bought ${yearsHeld.toFixed(1)} extra years ` +
                    `for ${calls * 37.5} GRAM (permanent upgrade costs 1000 and is singles-only)`);

        // A registrar that means "the 2-7 tiers are not for sale in perpetuity"
        // must bound the total term.
        expect(yearsHeld).toBeLessThanOrEqual(10);
    });

    it('the 16th renewal must fail cleanly, not with a raw range-check', async () => {
        const { nameHash, exit } = await register(alice, '🎨🎭', 2, 5);
        expect(exit, 'setup registration must succeed').toBe(0);
        let last = 0;
        for (let i = 0; i < 20; i++) {
            const r = await mallory.send({ to: s.registrar, value: GRAM('60'),
                body: renewV2Body({ nameHash, numYears: 5 }) });
            last = exitOf(r, s.registrar)!;
            if (last !== 0) break;
        }
        // exit 5 = TVM integer-out-of-range escaping to the user
        expect(last).not.toBe(ERR.RANGE_CHECK);
    });

    it('renewal cannot resurrect a name that is past grace', async () => {
        const { nameHash } = await register(alice, '🌊🐋', 2, 1);
        s.bc.now! += YEAR + GRACE + 1;
        const r = await mallory.send({ to: s.registrar, value: GRAM('20'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(r, s.registrar)).toBe(ERR.EXPIRED);
    });

    it('renewal extends from current expiry, never from now', async () => {
        const { nameHash } = await register(alice, '🍕🍔', 2, 2);
        const before = await num(s.registrar, 'expiryOf', [nameHash]);
        s.bc.now! += YEAR;                       // burn a year
        await alice.send({ to: s.registrar, value: GRAM('20'), body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(before + BigInt(YEAR));
    });

    it('renewal must charge the record tier, not an attacker-supplied one', async () => {
        const { nameHash } = await register(alice, '🎲🎰🃏🎴', 4, 1);
        const quoted = await num(s.registrar, 'priceRenew', [4, 1]);   // 2.5 GRAM
        const under = await mallory.send({ to: s.registrar, value: quoted - 1n,
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(under, s.registrar)).toBe(ERR.INSUFFICIENT);
    });
});

// ===========================================================================
// RT-3  PERMANENCE FLAG INTEGRITY
// issueName() hardcodes isPermanent:false, so AdminMint(numYears=0) produces a
// name that is permanent by timestamp but not by flag.
// ===========================================================================
describe('RT-3 permanence', () => {
    async function adminMintPermanent(name: string, emojiCount: number, owner: Address) {
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash, emojiCount, numYears: 0, owner,
                name, content, signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        return { res, nameHash, exit: exitOf(res, s.registrar) };
    }

    it('AdminMint(numYears=0) must set isPermanent so integrators read the truth', async () => {
        const { nameHash, exit } = await adminMintPermanent('👑', 1, alice.address);
        expect(exit).toBe(0);
        expect(await bool(s.registrar, 'isPermanent', [nameHash])).toBe(true);
        expect(await bool(s.registrar, 'isAvailable', [nameHash])).toBe(false);
    });

    it('an already-permanent name cannot be sold permanence a second time', async () => {
        const { nameHash } = await adminMintPermanent('💎', 1, alice.address);
        const price = await num(s.registrar, 'permanentPrice');
        const r = await alice.send({ to: s.registrar, value: price + GRAM('1'),
            body: makePermanentBody(nameHash) });
        expect(exitOf(r, s.registrar)).toBe(ERR.ALREADY_PERMANENT);
    });

    it('renewing a permanent name fails with ALREADY_PERMANENT, not a range-check', async () => {
        const { nameHash } = await adminMintPermanent('🏆', 1, alice.address);
        const r = await mallory.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(r, s.registrar)).toBe(ERR.ALREADY_PERMANENT);
        expect(exitOf(r, s.registrar)).not.toBe(ERR.RANGE_CHECK);
    });

    it('MakePermanent stays owner-only and singles-only', async () => {
        const { nameHash } = await register(alice, '🚀🌙', 2, 1);
        const price = await num(s.registrar, 'permanentPrice');
        const notOwner = await mallory.send({ to: s.registrar, value: price + GRAM('1'),
            body: makePermanentBody(nameHash) });
        expect(exitOf(notOwner, s.registrar)).toBe(ERR.NOT_OWNER);
        const notSingle = await alice.send({ to: s.registrar, value: price + GRAM('1'),
            body: makePermanentBody(nameHash) });
        expect(exitOf(notSingle, s.registrar)).toBe(443);   // PERMANENT_SINGLES_ONLY
    });
});

// ===========================================================================
// RT-4  AUCTION MECHANICS
// ===========================================================================
describe('RT-4 auctions', () => {
    it('outbid bidders are refunded to the nanoton, fees paid by the contract', async () => {
        const { nameHash } = await startAuction('🦁', 1);
        const bid1 = GRAM('300');
        await alice.send({ to: s.registrar, value: bid1, body: placeBidBody(nameHash) });
        const r = await bob.send({ to: s.registrar, value: GRAM('400'), body: placeBidBody(nameHash) });
        expect(totalReceived(r, alice.address)).toBe(bid1);      // exact, PAY_FEES_SEPARATELY
    });

    it('bids below the +5% raise are rejected', async () => {
        const { nameHash } = await startAuction('🐯', 1);
        await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(nameHash) });
        const min = await num(s.registrar, 'minNextBid', [nameHash]);
        expect(min).toBe(GRAM('315'));
        const low = await bob.send({ to: s.registrar, value: min - 1n, body: placeBidBody(nameHash) });
        expect(rejectCode(low) || exitOf(low, s.registrar)).toBe(ERR.BID_TOO_LOW);
    });

    it('the clock starts at the FIRST bid, and a late snipe reopens a full hour', async () => {
        const { nameHash } = await startAuction('🐻', 1, 1, GRAM('300'), 21600);
        expect(await num(s.registrar, 'auctionEndsAt', [nameHash])).toBe(0n);
        await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(nameHash) });
        const firstEnd = await num(s.registrar, 'auctionEndsAt', [nameHash]);
        expect(firstEnd).toBe(BigInt(s.bc.now!) + 21600n);

        s.bc.now! = Number(firstEnd) - 10;                    // snipe in the final seconds
        await bob.send({ to: s.registrar, value: GRAM('400'), body: placeBidBody(nameHash) });
        expect(await num(s.registrar, 'auctionEndsAt', [nameHash])).toBe(BigInt(s.bc.now!) + 3600n);
    });

    it('an unbid lot has no clock and cannot be settled', async () => {
        const { nameHash } = await startAuction('🐼', 1);
        s.bc.now! += 86400 * 5;
        const r = await mallory.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(nameHash) });
        expect(exitOf(r, s.registrar)).toBe(ERR.AUCTION_LIVE);
    });

    it('admin cannot cancel a lot that already has a bid', async () => {
        const { nameHash } = await startAuction('🐨', 1);
        await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(nameHash) });
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelAuctionBody(nameHash) });
        expect(exitOf(r, s.registrar)).toBe(ERR.AUCTION_LIVE);
    });

    it('settle records the TRUE tier of the lot, not tier 1', async () => {
        const name = '🎼🎹🎺';
        const { nameHash } = await startAuction(name, 3, 2);
        await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(nameHash) });
        s.bc.now! += 86400 + 3600 + 10;
        await mallory.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(nameHash) });
        expect(await num(s.registrar, 'emojiCountOf', [nameHash])).toBe(3n);
        expect(await num(s.registrar, 'priceRenew', [3, 1])).toBe(GRAM('7.5'));
    });

    // DERIVED, NOT HARDCODED. This test read GRAM('299') against a 300 GRAM
    // floor; when the floor moved to 150 it silently became "start an auction
    // 149 above the floor and expect it to fail", and went red for the right
    // reason by luck. The boundary is the constant, so state it as the constant.
    it('a below-floor start bid is refused even from admin', async () => {
        const { exit } = await startAuction('🦊', 1, 1, MIN_AUCTION_START_BID - 1n);
        expect(exit).toBe(ERR.BID_TOO_LOW);
    });

    it('exactly the floor is accepted — the boundary is inclusive', async () => {
        const { exit } = await startAuction('🦝', 1, 1, MIN_AUCTION_START_BID);
        expect(exit).toBe(0);
    });

    it('one nanoton above the floor is accepted', async () => {
        const { exit } = await startAuction('🦔', 1, 1, MIN_AUCTION_START_BID + 1n);
        expect(exit).toBe(0);
    });

    it('bidding on a settled/absent lot fails', async () => {
        const r = await alice.send({ to: s.registrar, value: GRAM('300'),
            body: placeBidBody(regNameHash('🦄')) });
        expect(rejectCode(r) || exitOf(r, s.registrar)).toBe(ERR.NO_AUCTION);
    });
});

// ===========================================================================
// RT-5  REVENUE SHARING — escrow safety, split exactness, referral abuse
// ===========================================================================
describe('RT-5 revenue', () => {
    it('WithdrawFees must not be able to reach escrowed auction bids', async () => {
        const { nameHash } = await startAuction('🐙', 1);
        await alice.send({ to: s.registrar, value: GRAM('500'), body: placeBidBody(nameHash) });

        // Admin sweeps "revenue" while 500 GRAM of Alice's money sits in escrow.
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: withdrawFeesBody(GRAM('520'), s.admin.address) });

        // The contract must still be able to honour the escrow.
        const r = await bob.send({ to: s.registrar, value: GRAM('600'), body: placeBidBody(nameHash) });
        expect(totalReceived(r, alice.address)).toBe(GRAM('500'));
    });

    it('partner cut is exact, on the gross fee, and independent of referrals', async () => {
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(partner.address, 1000) });
        const price = await num(s.registrar, 'priceRegister', [2, 1]);     // 17.5 GRAM
        const { res } = await register(alice, '🚀🌙', 2, 1, { referrer: kol.address });
        expect(totalReceived(res, partner.address)).toBe(price / 10n);      // exactly 10%
    });

    it('referrer receives their exact share, forward fee paid by the contract', async () => {
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const { res } = await register(alice, '🌟💫', 2, 1, { referrer: bob.address });
        expect(totalReceived(res, bob.address)).toBe(price * 500n / 10000n);   // 5% public rate
    });

    it('self-referral pays nothing', async () => {
        const { res, sent } = await register(alice, '🎁🎀', 2, 1, { referrer: alice.address });
        // alice gets only her overpayment refund, never a referral cut
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        expect(totalReceived(res, alice.address)).toBeLessThan(sent - price);
    });

    it('combined partner + KOL outflow can never exceed the fee', async () => {
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(partner.address, 3000) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setReferrerRateBody(kol.address, 3300) });
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const { res } = await register(alice, '💰💸', 2, 1, { referrer: kol.address });
        const out = totalReceived(res, partner.address) + totalReceived(res, kol.address);
        expect(out).toBeLessThan(price);
    });

    it('a 5th partner cannot be added, and combined bps is capped at 30%', async () => {
        for (let i = 0; i < 4; i++) {
            const p = await s.bc.treasury('p' + i);
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(p.address, 700) });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        const fifth = await s.bc.treasury('p5');
        const r5 = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(fifth.address, 100) });
        expect(exitOf(r5, s.registrar)).toBe(445);      // TOO_MANY_PARTNERS
        const [tot] = [await num(s.registrar, 'partnerShare')];
        expect(tot).toBeLessThanOrEqual(3000n);
    });

    it('renewals pay partners without draining contract balance', async () => {
        for (let i = 0; i < 4; i++) {
            const p = await s.bc.treasury('rp' + i);
            await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(p.address, 700) });
        }
        const { nameHash } = await register(alice, '🔔🔕', 2, 1);
        const before = (await s.bc.getContract(s.registrar)).balance;
        const cost = await num(s.registrar, 'priceRenew', [2, 1]);
        // pay EXACTLY the quoted cost plus the documented ops budget
        await alice.send({ to: s.registrar, value: cost + GRAM('0.07'), body: renewV2Body({ nameHash, numYears: 1 }) });
        const after = (await s.bc.getContract(s.registrar)).balance;
        expect(after).toBeGreaterThanOrEqual(before);    // renewal must never be balance-negative
    });

    it('no referral is ever paid on a renewal', async () => {
        const { nameHash } = await register(alice, '📕📗', 2, 1);
        const r = await alice.send({ to: s.registrar, value: GRAM('20'), body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(totalReceived(r, kol.address)).toBe(0n);
    });
});

// ===========================================================================
// RT-6  COMMIT-REVEAL
// ===========================================================================
describe('RT-6 commit-reveal', () => {
    it('a front-runner cannot replay a reveal seen in the mempool', async () => {
        const name = '🍎🍊';
        const nameHash = regNameHash(name);
        const salt = 999n;
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        // R24-1: the signature is the one ALICE would spend, so it binds alice.
        // The replay is refused at 413 either way — the commitment lookup runs
        // before the signature check — but the binding is now a second, earlier
        // reason mallory cannot spend it, which is the whole point of R24-1.
        const sig = signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                      alice.address);
        const body = revealBody({ nameHash, salt, emojiCount: 2, numYears: 1,
            newOwner: mallory.address, name, content, signature: sig });
        // Mallory copies Alice's reveal verbatim and races it from her own wallet
        const stolen = await mallory.send({ to: s.registrar, value: GRAM('40'), body });
        expect(rejectCode(stolen) || exitOf(stolen, s.registrar)).toBe(413);      // NO_COMMITMENT
    });

    it('reveal before minDelay and after maxAge both fail', async () => {
        const name = '🥑🥕';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                      alice.address);   // R24-1: alice sends both reveals
        const mk = (salt: bigint) => revealBody({ nameHash, salt, emojiCount: 2, numYears: 1,
            newOwner: alice.address, name, content, signature: sig });

        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(nameHash, 1n, alice.address)) });
        const early = await alice.send({ to: s.registrar, value: GRAM('40'), body: mk(1n) });
        expect(rejectCode(early) || exitOf(early, s.registrar)).toBe(414);       // COMMIT_TOO_NEW

        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(nameHash, 2n, alice.address)) });
        s.bc.now! += 86400 + 60;
        const late = await alice.send({ to: s.registrar, value: GRAM('40'), body: mk(2n) });
        expect(rejectCode(late) || exitOf(late, s.registrar)).toBe(415);        // COMMIT_EXPIRED
    });

    it('a commitment is single-use', async () => {
        const { nameHash } = await register(alice, '🐝🍯', 2, 1);
        expect(await bool(s.registrar, 'isRegistered', [nameHash])).toBe(true);
        // the consumed commitment must be gone
        expect(await num(s.registrar, 'commitmentAt', [0])).toBe(0n);
    });

    it('SweepCommitment only removes provably dead commitments', async () => {
        const c = commitmentHash(regNameHash('🧊🧊'), 7n, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(c) });
        const early = await mallory.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(c) });
        expect(exitOf(early, s.registrar)).toBe(426);       // COMMIT_NOT_EXPIRED
        s.bc.now! += 86400 + 60;
        const ok = await mallory.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(c) });
        expect(exitOf(ok, s.registrar)).toBe(0);
    });
});

// ===========================================================================
// RT-7  NAMESPACE POLICY — the invariants a compromised signer must not break
// ===========================================================================
describe('RT-7 namespace policy', () => {
    it('singles are never publicly registrable', async () => {
        const { exit } = await register(alice, '🚀', 1, 1);
        expect(exit).toBe(ERR.SINGLE_LOCKED);
    });

    it('skin-toned names are rejected in TVM even with a valid signature', async () => {
        const { exit } = await register(alice, '👍🏽👍🏽', 2, 1);
        expect(exit).toBe(ERR.SKIN_TONE);
    });

    it('rawName that does not hash to nameHash is rejected', async () => {
        const name = '🌸🌺';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, 5n, alice.address)) });
        s.bc.now! += 120;
        const r = await alice.send({ to: s.registrar, value: GRAM('40'),
            body: revealBody({ nameHash, salt: 5n, emojiCount: 2, numYears: 1, newOwner: alice.address,
                rawName: nameCell('🍄🍄'),        // lying about the bytes
                name, content, signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
        expect(exitOf(r, s.registrar)).toBe(ERR.BYTES_MISMATCH);
    });

    it('a confusable of a registered name cannot be registered (skeleton defence)', async () => {
        // Enforced in TVM: 😕 is the named survivor of the frown class, so 🙁
        // is never registrable by anyone — not even first. Full matrix lives in
        // tests/Confusables.spec.ts.
        expect((await register(alice, '😕😕', 2, 1)).exit, 'survivor registers').toBe(0);
        expect((await register(bob, '🙁🙁', 2, 1)).exit, 'variant refused').toBe(450);
    });

    it('emoji count above the cap is refused', async () => {
        const { exit } = await register(alice, '1234567 8'.replace(/ /g, ''), 8, 1);
        expect(exit).toBe(435);           // TOO_MANY_EMOJI
    });

    it('an attestation from the wrong key is refused', async () => {
        const name = '🎃🎄';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, 3n, alice.address)) });
        s.bc.now! += 120;
        const bad = Buffer.alloc(64, 1);
        const r = await alice.send({ to: s.registrar, value: GRAM('40'),
            body: revealBody({ nameHash, salt: 3n, emojiCount: 2, numYears: 1,
                newOwner: alice.address, name, content, signature: bad }) });
        expect(exitOf(r, s.registrar)).toBe(ERR.BAD_SIG);
    });

    it('an expired attestation is refused', async () => {
        const name = '🧧🧨';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const validUntil = s.bc.now! + 60;
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, 4n, alice.address)) });
        s.bc.now! += 300;
        const r = await alice.send({ to: s.registrar, value: GRAM('40'),
            body: revealBody({ nameHash, salt: 4n, emojiCount: 2, numYears: 1, newOwner: alice.address,
                sigValidUntil: validUntil, name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, validUntil, s.registrar, alice.address) }) });
        expect(rejectCode(r) || exitOf(r, s.registrar)).toBe(425);   // SIG_EXPIRED
    });
});

// ===========================================================================
// RT-8  RESOLVER — stale resolution is a funds-misdirection path
// ===========================================================================
describe('RT-8 resolver lifecycle', () => {
    it('a lapsed name must stop resolving to its former owner', async () => {
        const { nameHash, exit } = await register(alice, '🏦🏧', 2, 1);
        expect(exit, 'setup registration must succeed').toBe(0);
        const live = await s.bc.runGetMethod(s.resolver, 'name_owner',
            [{ type: 'int', value: nameHash } as any]);
        expect(live.stackReader.readAddressOpt(), 'name should resolve while live').not.toBeNull();

        s.bc.now! += YEAR + GRACE + 1;
        expect(await bool(s.registrar, 'isAvailable', [nameHash])).toBe(true);

        // The registrar knows the name is dead; the resolver must not keep
        // pointing payments at the previous holder.
        const stale = await s.bc.runGetMethod(s.resolver, 'name_owner',
            [{ type: 'int', value: nameHash } as any]);
        expect(stale.stackReader.readAddressOpt(), 'lapsed name must not resolve').toBeNull();
    });
});

// ===========================================================================
// RT-9  ADMIN SURFACE
// ===========================================================================
describe('RT-9 admin', () => {
    // =======================================================================
    // R21-I4. THIS TEST USED TO CLAIM "EVERY" AND DRIVE 5 OF 26.
    //
    // The R21 regression-integrity meta-audit deleted the admin check from
    // `SetNftCollection` (mutation M2) and the ENTIRE 1,405-test suite stayed
    // green — because all 87 `setNftCollectionBody` sends in tests/ come from
    // `s.admin`, and this test, the one place that claims to cover the authority
    // matrix, listed five hand-picked ops. `SetNftCollection` is the op R17-9
    // showed is unrecoverable once set wrong (a self-pointer is a 26-message
    // loop, and after one sale there is no way back), so "admin-only" is not a
    // hygiene property there — it is the property.
    //
    // The claim is now TRUE rather than corrected: the admin-gated set is DERIVED
    // from contracts/emoji_registrar_v4.tolk (tests/_opcodes.ts parses the
    // `IncomingMessage` union and looks for the ERR_NOT_ADMIN assert in each
    // handler), and every one of them is driven from a stranger. A 27th admin op
    // fails at the coverage assertion below with the name of the op nobody wrote
    // a body for, instead of silently not being tested.
    // =======================================================================
    it('every privileged op rejects a non-admin sender — all 26, enumerated from the contract', async () => {
        const derived = adminOnlyArms();

        // one body per admin-gated arm. Values are deliberately plausible: the
        // point is that the SENDER is refused, not that the arguments are junk.
        const ghost = Address.parseRaw('0:' + 'ab'.repeat(32));
        const someName = regNameHash('🚀🌙');
        const attCell = uriSuffixCell('🚀🌙');
        const fakeSig = Buffer.alloc(64, 7);
        const bodies: Record<string, Cell> = {
            WithdrawFees: withdrawFeesBody(GRAM('1'), mallory.address),
            UpdateSigner: updateSignerBody(Buffer.alloc(32, 3), Buffer.alloc(64, 4)),
            CancelSigner: cancelSignerBody(),
            // THE ONE M2 PROVED WAS UNPINNED.
            SetNftCollection: setNftCollectionBody(mallory.address),
            // R24-4b ADDED THIS ONE, and the drift guard below is what found it:
            // the op is `assert(sender == st.admin) throw ERR_NOT_ADMIN` and this
            // table did not drive it, so the parse reported it `missing` rather
            // than letting a new admin door ship untested. It retracts a staged
            // `pendingNftCollection`; the PROMOTE (`ConfirmNftCollection`) is
            // deliberately NOT admin-gated — its authorisation is the staging, and
            // its only accepted sender is the staged address — so it stays in the
            // `other` bucket of the surface test below.
            CancelNftCollection: cancelNftCollectionBody(),
            AddResolver: addResolverBody(mallory.address),
            RemoveResolver: removeResolverBody(mallory.address),
            SetFirstYearPrice: setFirstYearPriceBody(2, GRAM('1')),
            SetFeeDestination: setFeeDestinationBody(mallory.address),
            SetCommitTiming: setCommitTimingBody(60, 3600),
            InitiateAdminTransfer: initiateAdminTransferBody(mallory.address),
            CancelAdminTransfer: cancelAdminTransferBody(),
            SetAdminTimelock: setAdminTimelockBody(172800),
            SetReferralBps: setReferralBpsBody(2000),
            SetPartner: setPartnerBody(mallory.address, 3000),
            RemovePartner: removePartnerBody(mallory.address),
            SetReferrerRate: setReferrerRateBody(mallory.address, 3300),
            RemoveReferrerRate: removeReferrerRateBody(mallory.address),
            SetPermanentPrice: setPermanentPriceBody(GRAM('1')),
            LockPrices: lockPricesBody(),
            StartAuction: startAuctionBody({
                nameHash: regNameHash('🦄'), emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400,
                name: '🦄', content: uriSuffixCell('🦄'), signature: fakeSig }),
            // R24-6 REMOVED CancelAuction FROM THIS TABLE, DELIBERATELY.
            //
            // It is no longer admin-gated: an UNBID lot blocked its name against
            // every issuance path and had exactly one exit, so a lost admin key
            // (or an unreachable multisig quorum) made that name unregisterable
            // by anyone, forever, with no timeout. It is now admin-any-time OR
            // permissionless once `now >= listedAt + UNBID_RECLAIM_WINDOW`
            // (30 days), and it still refuses any lot holding a bid. The drift
            // guard below therefore removes it from the 401 matrix — and the
            // property it used to carry here is pinned harder in the R24-6 test
            // immediately after this one, which drives all three arms.
            AdminMint: adminMintBody({ nameHash: someName, emojiCount: 2, numYears: 1,
                owner: mallory.address, name: '🚀🌙', content: attCell, signature: fakeSig }),
            AdminImport: adminImportBody({ nameHash: someName, emojiCount: 2,
                expiresAt: 1900000000, owner: mallory.address, name: '🚀🌙',
                content: attCell, signature: fakeSig }),
            LockImports: lockImportsBody(),
            SetNormalizationPolicy: setNormalizationPolicyBody(0xc0ffeen),
            LockNormalizationPolicy: lockNormalizationPolicyBody(),
        };

        // THE DRIFT GUARD. The set under test is the contract's, not this file's.
        const covered = new Set(Object.keys(bodies));
        const missing = derived.filter((a) => !covered.has(a.name)).map((a) => a.name);
        const stale = [...covered].filter((n) => !derived.some((a) => a.name === n));
        expect(missing, 'a new admin-gated op exists that this test does not drive').toEqual([]);
        expect(stale, 'this test drives an op that is no longer admin-gated').toEqual([]);
        expect(derived.length, 'sanity: the parse found the whole admin surface')
            .toBeGreaterThanOrEqual(26);   // R24-6 took CancelAuction out (-1),
                                           // R24-4b added CancelNftCollection (+1)

        const results: string[] = [];
        for (const arm of derived) {
            const r = await mallory.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
                                           body: bodies[arm.name] });
            const got = exitOf(r, s.registrar);
            results.push(`${arm.name}(0x${arm.opcode.toString(16)})=${got}`);
            expect(got, `${arm.name} must refuse a stranger with 401`).toBe(ERR.NOT_ADMIN);
            // ...and refusing must not be the only thing it does not do: nothing
            // may leave the contract on a refused admin op except a bounce.
            for (const t of r.transactions) {
                for (const m of t.outMessages.values()) {
                    const info: any = m.info;
                    if (info?.dest?.toString() === s.registrar.toString()) continue;
                    expect(info?.bounced, `${arm.name} emitted a non-bounce message to `
                        + `${info?.dest?.toString()} while refusing a stranger`).toBe(true);
                }
            }
        }
        // eslint-disable-next-line no-console
        console.log(`\n[RT-9] ${derived.length} admin-gated ops, each driven from a stranger:\n  `
                    + results.join('\n  '));
    }, 300000);

    // R24-6 · THE ONE OP THAT LEFT THE ADMIN SET, PINNED ON ITS OWN.
    //
    // `CancelAuction` used to be a plain `assert(sender == admin)`, which is why
    // the matrix above covered it. It is now "admin any time, OR anyone once the
    // lot has been unbid for UNBID_RECLAIM_WINDOW", so a flat 401 assertion is
    // the wrong shape. All three arms are driven here instead, which is strictly
    // more than the single 401 row it replaces.
    it('R24-6: an unbid lot is admin-cancellable at once and permissionless after 30 days', async () => {
        const { startAuctionBody, cancelAuctionBody, MIN_AUCTION_START_BID, ATT_PURPOSE } =
            await import('../wrappers/EmojiRegistrarV4');
        const { signAttestationV2 } = await import('../wrappers/EmojiRegistrarV4');
        const NAME = '\u{1F992}';                 // 🦒, a single: auction-only
        const h = regNameHash(NAME);
        const listedAt = s.bc.now!;
        const list = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400,
                name: NAME, content: uriSuffixCell(NAME),
                signature: signAttestationV2(h, 1, uriSuffixCell(NAME), s.signer.secretKey,
                                             sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                                             ATT_PURPOSE.startAuction) }) });
        expect(exitOf(list, s.registrar), 'the lot must list').toBe(0);
        const hasLot = async () => (await s.bc.runGetMethod(s.registrar, 'hasAuction',
            [{ type: 'int', value: h } as any])).stackReader.readBoolean();
        expect(await hasLot()).toBe(true);

        // (a) a stranger, one second in: 483 ERR_AUCTION_NOT_STALE, lot untouched
        const early = await mallory.send({ to: s.registrar, value: GRAM('0.3'),
                                           body: cancelAuctionBody(h) });
        expect(exitOf(early, s.registrar), 'a stranger must not reclaim a fresh lot').toBe(483);
        expect(await hasLot(), 'the lot must survive a refused reclaim').toBe(true);

        // (b) the admin, at the same instant: still unconditional
        const byAdmin = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
                                             body: cancelAuctionBody(h) });
        expect(exitOf(byAdmin, s.registrar), 'the admin keeps its unconditional door').toBe(0);
        expect(await hasLot()).toBe(false);

        // (c) re-list, then a stranger past the window: accepted, name freed
        s.bc.now = listedAt + 10;
        const relistedAt = s.bc.now!;
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400,
                name: NAME, content: uriSuffixCell(NAME),
                signature: signAttestationV2(h, 1, uriSuffixCell(NAME), s.signer.secretKey,
                                             sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                                             ATT_PURPOSE.startAuction) }) });
        expect(await hasLot()).toBe(true);
        s.bc.now = relistedAt + 2592000 - 1;      // one second short of the window
        expect(exitOf(await mallory.send({ to: s.registrar, value: GRAM('0.3'),
            body: cancelAuctionBody(h) }), s.registrar), 'one second early is still 483').toBe(483);
        s.bc.now = relistedAt + 2592000;          // exactly the window
        const late = await mallory.send({ to: s.registrar, value: GRAM('0.3'),
                                          body: cancelAuctionBody(h) });
        expect(exitOf(late, s.registrar), 'anyone may free a 30-day-unbid lot').toBe(0);
        expect(await hasLot(), 'the lot must be gone').toBe(false);
    }, 120000);

    // R21-I4 · THE MUTATION THAT NOTHING IN THE REPOSITORY CAUGHT, PINNED ON ITS OWN.
    //
    // The matrix above drives all 26 admin ops and asserts 401 on each, which is
    // the general property. This test is separate and deliberately narrow because
    // `SetNftCollection` is not a general case:
    //
    //   * R17-9 showed it is UNRECOVERABLE once set wrong. A self-pointer is a
    //     26-message loop, and after a single sale there is no way back — so this
    //     is not "an admin op a stranger should not call", it is the op V7-18
    //     recorded at "steal any name" severity: point the registrar at a
    //     collection you control and every subsequent mint lands in it.
    //   * an exit code alone is the WRONG assertion for it. `refundAndStop`
    //     returns compute exit 0 and a throw returns 401, but neither says the
    //     POINTER did not move — and the pointer is the whole property. R21's own
    //     unfalsifiability scan (T6) flags exactly this shape.
    //
    // So this asserts the state: the registrar's c4 is byte-identical across the
    // attempt, and the getter still answers the real collection.
    it('M2/V7-18: SetNftCollection from a stranger is refused 401 AND the c4 is byte-identical', async () => {
        const c4 = async () => {
            const st: any = (await s.bc.getContract(s.registrar)).accountState;
            if (!st || st.type !== 'active') return st?.type ?? 'none';
            return (st.state?.data as Cell | undefined)?.hash().toString('hex') ?? 'nodata';
        };
        const pointer = async () => (await s.bc.runGetMethod(s.registrar, 'nftCollection', []))
            .stackReader.readAddressOpt()?.toString() ?? null;

        // the honest wiring the fixture already did, so there is something to steal
        const before = await pointer();
        expect(before, 'the fixture must have wired a real collection').toBe(s.collection.toString());
        const dataBefore = await c4();

        const r = await mallory.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
                                       body: setNftCollectionBody(mallory.address) });
        expect(exitOf(r, s.registrar), 'a stranger must not set the collection').toBe(ERR.NOT_ADMIN);

        // THE PROPERTY: nothing moved.
        expect(await pointer(), 'the collection pointer MOVED on a refused call').toBe(before);
        expect(await c4(), 'the registrar c4 changed on a refused admin op').toBe(dataBefore);

        // ...and the admin can still do it, so the guard is a guard and not a wall
        // (the same over-fix check the B-tests in audit/round16/fixes use).
        const ok = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
                                        body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: ADMIN_PATH_VALUE, body: announceMinterBody() });
        expect(exitOf(ok, s.registrar), 'the admin must still be able to set it').toBe(0);
    });

    it('the admin surface has not silently grown or shrunk', () => {
        // A second, cheaper guard on the same fact, so a contract change shows up
        // even if the driving test above is skipped or times out.
        const all = registrarArms();
        const admin = all.filter((a) => a.adminOnly).map((a) => a.name);
        const other = all.filter((a) => a.otherSenderGate).map((a) => a.name);
        const open = all.filter((a) => !a.adminOnly && !a.otherSenderGate).map((a) => a.name);
        // eslint-disable-next-line no-console
        console.log(`\n[RT-9] IncomingMessage: ${all.length} arms = ${admin.length} admin-only, `
            + `${other.length} other-sender-gated (${other.join(', ')}), `
            + `${open.length} permissionless (${open.join(', ')})`);
        // R24-4 added `ConfirmNftCollection` (0x0000002a): 38 -> 39 arms. It is
        // NOT admin-gated by design — the registrar accepts it only from the
        // address the admin already staged in `pendingNftCollection`, so the
        // authorisation happened at staging time and the admin-only count is
        // unchanged at 26. It joins `other` below for exactly that reason.
        //
        // R24-4b then added `CancelNftCollection` (0x0000002b): 39 -> 40 arms,
        // and this one IS admin-gated (25 -> 26). The asymmetry is the design and
        // is worth stating: the PROMOTE is authorised by the staging and must be
        // sendable by the target, so gating it on the admin would re-introduce
        // the strandable-by-a-lost-key problem V7-30 removed; the RETRACTION is an
        // ordinary admin decision about the admin's own staged value. Every other
        // staged field in the system already had its exit (`CancelSigner`,
        // `CancelAdminTransfer`) — this one shipped without and was frozen
        // non-null forever once a registration closed the promotion gate.
        expect(all.length, 'the registrar message union changed size').toBe(40);
        // R24-6 took `CancelAuction` OUT of the admin set: 26 -> 25. It is now
        // admin-any-time or permissionless after UNBID_RECLAIM_WINDOW, so the
        // parser (which looks for a flat `assert(sender == st.admin) throw
        // ERR_NOT_ADMIN`) correctly stops counting it. Driven in full by the
        // R24-6 test above. R24-4b's `CancelNftCollection` then took it back to
        // 26 — a different op, and the count coinciding is a coincidence, which
        // is exactly why the enumerated test above compares NAMES and not sizes.
        expect(admin.length, 'the admin-gated set changed size').toBe(26);
        // The permissionless set is the attack surface an anonymous sender has.
        // Anything ARRIVING here is a deliberate design decision and must be one.
        //
        // R24-6b MOVED `CancelAuction` OUT OF THIS LIST AND INTO `other`, AND IT
        // IS STILL PERMISSIONLESS. The buckets are what the parser can SEE: `open`
        // means the handler never mentions `in.senderAddress`, `other` means it
        // does without a flat admin assert. R24-6b made the op refuse-and-refund
        // for a non-admin (`val isAdminCancel = in.senderAddress == st.admin`,
        // then `throw` on the admin arms and `refundAndStop` on the rest), which
        // is a sender BRANCH, so the parse reclassifies it. An anonymous sender
        // can still drive it — after `listedAt + UNBID_RECLAIM_WINDOW`, on an
        // unbid lot — and that is pinned behaviourally by the R24-6 boundary test
        // above and the R24-6b refund pins in tests/R24AuditFixes.spec.ts. The
        // reclassification is not a permission change; reading it as one would be
        // the mistake this comment exists to prevent.
        //
        // R25-6b MOVED `MakePermanent` OUT OF THIS LIST, AND IT WAS NEVER
        // PERMISSIONLESS. The parser matched `in.senderAddress ==` only, so the
        // refuse-and-refund shape R8-12's doctrine prescribes —
        // `if (in.senderAddress != rec.owner) { refundAndStop(...); return; }` —
        // was invisible to it. R10-1 converted MakePermanent's six guards to that
        // shape and this list has called the ~1,000 GRAM op "permissionless" ever
        // since. R25-6 wrote `ConfirmNftCollection` the same way, which is what
        // surfaced it. `tests/_opcodes.ts` now matches `!=` too; NOTHING about
        // either handler's authorization changed in this round, and the direction
        // the parser used to fail in was the dangerous one — an arm that LOST its
        // sender check looked identical to one that had it merely rewritten.
        expect(open.sort()).toEqual([
            'AdoptItem', 'ApplySigner', 'Commit',
            'PlaceBid', 'PushTerm', 'RenewName', 'Reveal', 'SettleAuction', 'SweepCommitment',
        ]);
        // R24-4: ConfirmNftCollection gates on `pendingNftCollection` (an `if` +
        // refund since R25-6, not an assert — the same gate, refund not throw).
        // R24-6b: CancelAuction, per the note above — sender-aware, not sender-gated.
        // R25-6b: MakePermanent, gated on `rec.owner` since R10-1.
        expect(other.sort()).toEqual([
            'AcceptAdminTransfer', 'CancelAuction', 'ConfirmNftCollection',
            'MakePermanent', 'OwnerSynced']);
    });

    it('admin handover requires acceptance from the successor after the timelock', async () => {
        const { initiateAdminTransferBody, acceptAdminTransferBody } = await import('../wrappers/EmojiRegistrarV4');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: initiateAdminTransferBody(bob.address) });
        const early = await bob.send({ to: s.registrar, value: GRAM('0.1'), body: acceptAdminTransferBody() });
        expect(exitOf(early, s.registrar)).toBe(420);      // TIMELOCK_ACTIVE
        const wrong = await mallory.send({ to: s.registrar, value: GRAM('0.1'), body: acceptAdminTransferBody() });
        expect(exitOf(wrong, s.registrar)).toBe(419);      // NOT_PENDING_ADMIN
        s.bc.now! += 172800 + 1;
        const ok = await bob.send({ to: s.registrar, value: GRAM('0.1'), body: acceptAdminTransferBody() });
        expect(exitOf(ok, s.registrar)).toBe(0);
    });

    it('WithdrawFees cannot push the contract below its storage floor', async () => {
        await register(alice, '🌍🌎', 2, 1);
        const bal = (await s.bc.getContract(s.registrar)).balance;
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: withdrawFeesBody(bal * 2n, s.admin.address) });
        const after = (await s.bc.getContract(s.registrar)).balance;
        expect(after).toBeGreaterThanOrEqual(GRAM('0.05'));   // MIN_STORAGE
    });
});
