// R7ValueSafety.spec.ts — R7-17/R7-18. Where the money can go, and where it
// must not.
//
// The registrar is the only contract in the system that holds other people's
// money: auction escrow. `freeBalance()` is the line between "the project's fee
// income" and "somebody's bid", and `WithdrawFees` is bounded by it. That line
// is the single most valuable invariant in the codebase and it is enforced by
// one subtraction, so this file attacks it from several directions at once.
//
// It also covers the value BOUNDARIES nobody had tested. Every existing test
// over-funds by a wide margin, which means the minimum-value asserts — the ones
// a real front end will sit exactly on top of — were mostly decorative.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
// R10-1: paid handlers now REFUND rather than throw on rejection (a throw keeps
// the payment when the sender's wallet strips the bounce flag), so the reason
// travels in the RejectedRefund body. `exitOrRefusal` reports whichever
// mechanism the contract used, keeping assertions about WHAT was refused.
import {
    deployStack, GRAM, YEAR, exitOrRefusal as exitOf, totalReceived, registerOps, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, renewV2Body, withdrawFeesBody, setPartnerBody,
    startAuctionBody, placeBidBody, settleAuctionBody, setFeeDestinationBody,
    MIN_AUCTION_START_BID, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { resyncOwnerBody , announceMinterBody } from '../wrappers/EmojiNft';

const ERR_INSUFFICIENT_PAYMENT = 406;
const ERR_WITHDRAW_EXCEEDS_FREE = 449;
const ERR_BAD_PARTNER_WC = 461;
/** R17-37: `WithdrawFees.to` must agree with `cfg.feeDestination`. */
const ERR_WRONG_FEE_DESTINATION = 476;

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

async function stack(o: { fund?: string; collection?: boolean; resolver?: boolean } = {}) {
    s = await deployStack({ fund: o.fund ?? '400' });
    if (o.collection !== false) {
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    }
    if (o.resolver !== false) {
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    }
}

async function buy(who: SandboxContract<TreasuryContract>, name: string, salt: bigint, value = '60') {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({
        to: s.registrar, value: GRAM(value),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: who.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
        }),
    });
    return { h, exit: exitOf(r, s.registrar), r };
}

const free = () => num(s.registrar, 'freeBalance');
const escrow = () => num(s.registrar, 'totalEscrowedBids');
const balance = async () => (await s.bc.getContract(s.registrar)).balance;

describe('R7-18 · escrow is not the project\'s money, under any sequence', () => {
    it('withdrawing the full freeBalance leaves every live bid intact and settleable', async () => {
        await stack();
        const admin = s.admin;
        const alice = await s.bc.treasury('alice');
        const bidder = await s.bc.treasury('bidder');
        const name = '\u{1F451}';

        // some fee income, then a live lot with real money in it
        await buy(alice, '\u{1F680}\u{1F319}', 1n);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        expect(exitOf(await admin.send({
            to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({
                nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 86400, name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, admin.address, 0n, ATT_PURPOSE.startAuction),
            }),
        }), s.registrar)).toBe(0);

        const bid = MIN_AUCTION_START_BID + GRAM('50');
        expect(exitOf(await bidder.send({ to: s.registrar, value: bid, body: placeBidBody(h) }),
                      s.registrar)).toBe(0);
        expect(await escrow()).toBe(bid);

        // sweep everything the contract says is ours
        const f = await free();
        expect(f).toBeGreaterThan(0n);
        expect(exitOf(await admin.send({
            to: s.registrar, value: GRAM('0.2'), body: withdrawFeesBody(f, admin.address),
        }), s.registrar)).toBe(0);

        // the escrow is untouched and the lot still settles, paying the winner
        // their name rather than eating their money
        expect(await escrow()).toBe(bid);
        s.bc.now! += 86400 + 10;
        const settle = await bidder.send({ to: s.registrar, value: GRAM('0.2'), body: settleAuctionBody(h) });
        expect(exitOf(settle, s.registrar)).toBe(0);
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress().toString()).toBe(bidder.address.toString());
        expect(await escrow()).toBe(0n);
    });

    it('an outbid bidder is refunded in FULL, and the escrow follows the new leader exactly', async () => {
        await stack();
        const a = await s.bc.treasury('bidderA');
        const b = await s.bc.treasury('bidderB');
        const name = '\u{1F48E}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({
                nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 86400, name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
            }),
        });

        const first = MIN_AUCTION_START_BID;
        await a.send({ to: s.registrar, value: first, body: placeBidBody(h) });
        expect(await escrow()).toBe(first);

        const second = await num(s.registrar, 'minNextBid', [h]);
        const out = await b.send({ to: s.registrar, value: second, body: placeBidBody(h) });
        expect(exitOf(out, s.registrar)).toBe(0);

        // measured on the message: PAY_FEES_SEPARATELY exists so the outbid
        // bidder gets their whole stake back, not their stake minus a fee
        expect(totalReceived(out, a.address)).toBe(first);
        expect(await escrow()).toBe(second);
    });

    it('the escrow floor holds even after a long outbid war — freeBalance never eats a bid', async () => {
        // The concern this rules out: every bid round costs the contract a
        // forward fee and some gas, all of it out of FREE balance while escrow is
        // preserved in full. If that erosion were unbounded relative to the
        // escrow line, a bidding war would eventually let a withdrawal reach
        // somebody's stake. It must not — and the accounting must stay honest
        // the whole way down.
        await stack({ fund: '1500' });
        const name = '\u{1F31F}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({
                nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 864000, name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
            }),
        });

        const bidders: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 6; i++) bidders.push(await s.bc.treasury(`war${i}`, { balance: GRAM('2000') }));

        let last = 0n;
        for (let i = 0; i < 12; i++) {
            const need = await num(s.registrar, 'minNextBid', [h]);
            const who = bidders[i % bidders.length];
            expect(exitOf(await who.send({ to: s.registrar, value: need, body: placeBidBody(h) }),
                          s.registrar)).toBe(0);
            last = need;

            // THE INVARIANT, checked after every single round: the contract
            // physically holds at least what it owes bidders.
            const [bal, esc, f] = [await balance(), await escrow(), await free()];
            expect(esc, 'escrow must track the live high bid exactly').toBe(last);
            expect(bal, 'the contract owes more than it holds').toBeGreaterThanOrEqual(esc);
            expect(f, 'freeBalance must never exceed what is actually spare')
                .toBeLessThanOrEqual(bal - esc);
        }

        // and a withdrawal of exactly freeBalance is still safe at the end of it
        const f = await free();
        if (f > 0n) {
            expect(exitOf(await s.admin.send({
                to: s.registrar, value: GRAM('0.2'), body: withdrawFeesBody(f, s.admin.address),
            }), s.registrar)).toBe(0);
        }
        expect(await escrow()).toBe(last);
        expect(await balance()).toBeGreaterThanOrEqual(last);
    });

    it('one nanoton over freeBalance is refused', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        await buy(alice, '\u{1F525}\u{1F40D}', 5n);

        const f = await free();
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: withdrawFeesBody(f + 1n, s.admin.address),
        }), s.registrar)).toBe(ERR_WITHDRAW_EXCEEDS_FREE);
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: withdrawFeesBody(f, s.admin.address),
        }), s.registrar)).toBe(0);
    });

    it('the withdrawal goes to feeDestination, and a `to` that disagrees is REFUSED (476)', async () => {
        // R17-37 / R18. This test used to pin the defect: the op TOOK a `to`,
        // ignored it, and paid `feeDestination` anyway — "an admin reading only
        // the wrapper signature would reasonably expect otherwise, and the
        // failure is silent: the money simply lands elsewhere."
        //
        // `WithdrawFees` now asserts `msg.to == cfg.feeDestination`
        // (ERR_WRONG_FEE_DESTINATION = 476). The field is a CROSS-CHECK, not a
        // routing argument: an operator who writes "withdraw to the multisig"
        // while `feeDestination` still points at the old EOA now gets a refusal
        // instead of a silent payout to the wrong account. The adversarial
        // pressure is unchanged — a decoy destination must not receive the money
        // — but the mechanism is now loud rather than silent.
        await stack();
        const alice = await s.bc.treasury('alice');
        const treasury = await s.bc.treasury('projectTreasury');
        const decoy = await s.bc.treasury('decoy');
        await buy(alice, '\u{1F947}\u{1F31F}', 6n);

        await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: setFeeDestinationBody(treasury.address),
        });
        const amount = GRAM('5');

        // (a) THE DECOY IS REFUSED, LOUDLY, AND NOBODY IS PAID.
        const bad = await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: withdrawFeesBody(amount, decoy.address),
        });
        expect(exitOf(bad, s.registrar)).toBe(ERR_WRONG_FEE_DESTINATION);
        expect(totalReceived(bad, decoy.address)).toBe(0n);
        expect(totalReceived(bad, treasury.address)).toBe(0n);

        // (b) NAMING THE REAL DESTINATION STILL WORKS, and still pays it.
        const w = await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: withdrawFeesBody(amount, treasury.address),
        });
        expect(exitOf(w, s.registrar)).toBe(0);
        expect(totalReceived(w, decoy.address)).toBe(0n);

        // THE SEND-MODE ASYMMETRY, worth stating once because it decides who
        // absorbs the forward fee and the repo uses BOTH modes deliberately:
        //
        //   referral + partner payouts : PAY_FEES_SEPARATELY -> the CONTRACT
        //       pays the fee, so the recipient receives the exact figure. That
        //       is the point: a referrer's 5% must be 5%.
        //   refunds + withdrawals      : IGNORE_ERRORS only  -> the fee comes
        //       OUT of the amount, so "withdraw 5" means five leaves, slightly
        //       under five arrives. Correct for money going back to the person
        //       who caused the message.
        //
        // An admin sweeping an exact freeBalance() must expect the second shape.
        const landed = totalReceived(w, treasury.address);
        expect(landed).toBeLessThan(amount);
        expect(landed).toBeGreaterThan(amount - GRAM('0.001'));
    });
});

describe('R7-17 · partner payouts are basechain-only, like referrals', () => {
    it('a masterchain partner is refused instead of bleeding the contract on every sale', async () => {
        await stack();
        const masterchain = new Address(-1, Buffer.alloc(32, 3));
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(masterchain, 500),
        }), s.registrar)).toBe(ERR_BAD_PARTNER_WC);

        const [totalBps] = [(await s.bc.runGetMethod(s.registrar, 'partnerShare')).stackReader.readNumber()];
        expect(totalBps).toBe(0);
    });

    it('a basechain partner is accepted and paid from the fee, not on top of it', async () => {
        await stack();
        const partner = await s.bc.treasury('partner');
        const alice = await s.bc.treasury('alice');
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(partner.address, 1000),
        }), s.registrar)).toBe(0);

        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const b = await buy(alice, '\u{1F30A}\u{1F40B}', 7n);
        expect(b.exit).toBe(0);

        const cut = price * 1000n / 10000n;
        expect(totalReceived(b.r, partner.address)).toBe(cut);
        // the project books the REMAINDER — the partner share is a split, not a surcharge
        expect((await s.bc.runGetMethod(s.registrar, 'traction')).stackReader.readBigNumber())
            .toBe(price - cut);
    });

    it('four basechain partners at the combined ceiling still leave the sale solvent', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const partners: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 4; i++) partners.push(await s.bc.treasury(`p${i}`));
        for (const p of partners) {
            expect(exitOf(await s.admin.send({
                to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p.address, 750),
            }), s.registrar)).toBe(0);   // 4 x 7.5% = 30%, exactly the ceiling
        }

        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const before = await balance();
        const b = await buy(alice, '\u{1F3AF}\u{1F3B2}', 8n);
        expect(b.exit).toBe(0);

        let paidOut = 0n;
        for (const p of partners) {
            const got = totalReceived(b.r, p.address);
            expect(got).toBe(price * 750n / 10000n);
            paidOut += got;
        }
        expect(paidOut).toBe(price * 3000n / 10000n);
        // the contract came out ahead on the sale even after paying everyone
        expect(await balance()).toBeGreaterThan(before);
    });
});

describe('R7-18 · the minimum-value asserts a front end will sit exactly on top of', () => {
    it('a renewal one nanoton short is refused, and at the exact figure succeeds', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const a = await buy(alice, '\u{1F984}\u{1F409}', 10n);
        expect(a.exit).toBe(0);

        const renewCost = await num(s.registrar, 'priceRenew', [2, 1]);
        // ops for a RENEWAL: 0.02 base + 4 partner forward slots (0.002 each)
        // + resolvers (1 x SYNC_VALUE 0.012) + EXPIRY_VALUE 0.05 for the
        // collection. Note it is EXPIRY_VALUE here, not the 0.08 MINT_VALUE a
        // registration pays — a renewal updates an item, it does not create one.
        const ops = GRAM('0.02') + 4n * GRAM('0.002') + GRAM('0.012') + GRAM('0.05');
        const need = renewCost + ops;

        expect(exitOf(await alice.send({
            to: s.registrar, value: need - 1n, body: renewV2Body({ nameHash: a.h, numYears: 1 }),
        }), s.registrar)).toBe(ERR_INSUFFICIENT_PAYMENT);

        const before = Number(await num(s.registrar, 'expiryOf', [a.h]));
        expect(exitOf(await alice.send({
            to: s.registrar, value: need, body: renewV2Body({ nameHash: a.h, numYears: 1 }),
        }), s.registrar)).toBe(0);
        expect(Number(await num(s.registrar, 'expiryOf', [a.h]))).toBe(before + YEAR);
    });

    it('a refused renewal takes nothing and extends nothing', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const a = await buy(alice, '\u{1F9ED}\u{1F5FA}', 11n);
        const expiry = Number(await num(s.registrar, 'expiryOf', [a.h]));
        const bal = await balance();

        const bad = await alice.send({
            to: s.registrar, value: GRAM('0.5'), body: renewV2Body({ nameHash: a.h, numYears: 1 }),
        });
        expect(exitOf(bad, s.registrar)).toBe(ERR_INSUFFICIENT_PAYMENT);
        expect(Number(await num(s.registrar, 'expiryOf', [a.h]))).toBe(expiry);
        // the throw reverts the whole transaction, so the attached value bounces
        // back rather than being pocketed
        expect(await balance()).toBeLessThanOrEqual(bal + GRAM('0.01'));
    });

    it('overpaying refunds the true excess and keeps exactly the fee', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const price = await num(s.registrar, 'priceRegister', [2, 1]);

        const b = await buy(alice, '\u{1F9E9}\u{1F9F2}', 12n, '120');   // ~6x the price
        expect(b.exit).toBe(0);

        const refunded = totalReceived(b.r, alice.address);
        // registration ops: 0.02 + 4x0.002 + 1x0.012 + MINT_VALUE 0.08, PLUS the
        // R13-1 per-byte compute term (0.0016/byte; this name is 8 bytes). Quoted
        // from `registerOpsBudget` rather than restated, because the whole point of
        // R13-1 is that this number is no longer a constant a test can mirror.
        const ops = await registerOps(s.bc, s.registrar, '\u{1F9E9}\u{1F9F2}');
        const excess = GRAM('120') - price - ops;
        // the refund is sent IGNORE_ERRORS-only, so the forward fee comes out of
        // it — the buyer absorbs the cost of their own overpayment, which is the
        // right party. Bounded tightly so a real regression still fails.
        expect(refunded).toBeLessThanOrEqual(excess);
        expect(refunded).toBeGreaterThan(excess - GRAM('0.001'));
        // the project's books are unaffected either way
        expect((await s.bc.runGetMethod(s.registrar, 'traction')).stackReader.readBigNumber()).toBe(price);
    });

    it('an overpayment below the dust floor is kept rather than sent as a pointless message', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        // R13-1: quoted, not mirrored — the register budget now carries a per-byte
        // compute term, so the dust window sits on top of a name-dependent floor.
        const ops = await registerOps(s.bc, s.registrar, '\u{1F4DA}\u{1F4D6}');
        const dusty = price + ops + GRAM('0.005');            // under REFUND_DUST (0.01)

        const b = await buy(alice, '\u{1F4DA}\u{1F4D6}', 13n, (Number(dusty) / 1e9).toString());
        expect(b.exit).toBe(0);
        expect(totalReceived(b.r, alice.address)).toBe(0n);   // no refund message at all
    });

    it('a permissionless heal cannot be used to drain the registrar by repetition', async () => {
        // ResyncOwner is free for anyone to call and makes the registrar fan out
        // to every resolver. If each call cost the registrar more than the item
        // forwarded, it would be a metered drain on a public entry point.
        await stack();
        const alice = await s.bc.treasury('alice');
        const griefer = await s.bc.treasury('griefer');
        const a = await buy(alice, '\u{1F6F8}\u{1F30C}', 14n);

        const before = await balance();
        for (let i = 0; i < 25; i++) {
            expect(exitOf(await griefer.send({
                to: s.itemAddr(a.h), value: GRAM('0.5'), body: resyncOwnerBody(),
            }), s.itemAddr(a.h))).toBe(0);
        }
        const after = await balance();
        // the heal is funded by the caller, so 25 of them must not have moved the
        // registrar's balance downward in any meaningful way
        expect(after).toBeGreaterThan(before - GRAM('0.5'));
        // and the state is unchanged: repetition is idempotent, not cumulative
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: a.h } as any]))
            .stackReader.readAddress().toString()).toBe(alice.address.toString());
    });
});
