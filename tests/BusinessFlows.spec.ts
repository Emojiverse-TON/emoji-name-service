// BusinessFlows.spec.ts — does the product actually work as designed?
//
// Every other suite asks "what breaks". This one asks "does the intended thing
// happen". It has two halves:
//
//   1. COVERAGE  — the ops and getters no other suite ever touches.
//   2. JOURNEYS  — the four flows the business plan is built on, end to end:
//                  a retail purchase, a singles drop, a revenue period, and the
//                  emojicoin bridge moment.
//
// Plus the arithmetic invariants an investor deck would quote.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
// R10-1: paid handlers now REFUND rather than throw on rejection (a throw keeps
// the payment when the sender's wallet strips the bounce flag), so the reason
// travels in the RejectedRefund body. `exitOrRefusal` reports whichever
// mechanism the contract used, keeping assertions about WHAT was refused.
import { deployStack, GRAM, YEAR, GRACE, exitOrRefusal as exitOf, totalReceived, Stack, sigUntil, ADMIN_PATH_VALUE, registerOps } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body,
    startAuctionBody, placeBidBody, settleAuctionBody, adminMintBody, adminImportBody,
    makePermanentBody, withdrawFeesBody, setPartnerBody, setReferralBpsBody,
    setReferrerRateBody, setNftCollectionBody, addResolverBody, removeResolverBody,
    initiateAdminTransferBody, signAttestationV2, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET, setRecordBody } from '../wrappers/EmojiResolverV2';
import { transferBody , announceMinterBody } from '../wrappers/EmojiNft';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let carol: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const bool = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBoolean();
async function traction() {
    const r = await s.bc.runGetMethod(s.registrar, 'traction', []);
    const st = r.stackReader;
    return { revenue: st.readBigNumber(), names: st.readNumber(),
             regs: st.readNumber(), renewals: st.readNumber() };
}
/** the suffix a TEP-81 parent hands the resolver: "<label>\0" */
function suffix(label: string): Cell {
    return beginCell().storeBuffer(Buffer.from(label, 'utf8')).storeUint(0, 8).endCell();
}
/** the wallet record for a name, or null if it has none */
async function walletRecordOf(label: string): Promise<Cell | null> {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
        { type: 'slice', cell: suffix(label) } as any,
        { type: 'int', value: CATEGORY_WALLET } as any,
    ]);
    r.stackReader.readNumber();          // bits resolved
    return r.stackReader.readCellOpt();
}

async function resolves(h: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddressOpt();
}

/**
 * The exact retail path: commit, wait, reveal. Returns what was spent.
 *
 * R22-3. THE OPS TOP-UP IS QUOTED FROM THE CHAIN, NOT MIRRORED HERE.
 *
 * This used to send `price + 0.5`, a hand-carried copy of an ops budget that the
 * contract owns. R22-1/R22-2 raised `ITEM_FULL_RENT` 0.36 -> 0.48 and
 * `MINT_VALUE_FUNDED` 0.366 -> 0.5, which took `opsBudgetRegister` from 0.404 to
 * 0.538 before a single resolver is wired — and this fixture's stack has one, so
 * the real floor is 0.55 flat plus 0.002/byte. Every purchase here therefore
 * UNDERPAID by ~0.066 and came back 406 ERR_INSUFFICIENT_PAYMENT, refunded; the
 * 407s downstream were the cascade, a renewal looking for a name that was never
 * registered.
 *
 * `registerOps()` asks `registerOpsBudget` for the contract's own quote, so this
 * cannot drift again, and it moves with the live resolver count exactly as a
 * front end must. INTEGRATION_READINESS.md tells integrators to quote the getter
 * and never a constant; the tests are now the worked example of that rule rather
 * than the counter-example. (R21-I5 flagged this whole shape — a second copy of a
 * contract constant living in the test tree, free to drift.)
 */
async function buy(buyer: SandboxContract<TreasuryContract>, name: string, count: number,
                   years = 1, o: { referrer?: Address | null; value?: bigint } = {}) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = await num(s.registrar, 'priceRegister', [count, years]);
    const sent = o.value ?? (price + await registerOps(s.bc, s.registrar, name));
    const res = await buyer.send({ to: s.registrar, value: sent,
        body: revealBody({ nameHash, salt, emojiCount: count, numYears: years,
            newOwner: buyer.address, referrer: o.referrer ?? null, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    return { res, nameHash, price, exit: exitOf(res, s.registrar) };
}

async function runDrop(name: string, bidders: SandboxContract<TreasuryContract>[],
                       bids: string[], startBid = GRAM('300')) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const start = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
        body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1,
            startBid, duration: 86400, name, content,
            signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    for (let i = 0; i < bidders.length; i++) {
        await bidders[i].send({ to: s.registrar, value: GRAM(bids[i]), body: placeBidBody(nameHash) });
    }
    return { nameHash, startExit: exitOf(start, s.registrar) };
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

// ===========================================================================
// 1. COVERAGE — ops and getters nothing else exercises
// ===========================================================================
describe('coverage: previously untested ops', () => {
    it('RemoveResolver detaches a resolver and stops syncing to it', async () => {
        expect(await num(s.registrar, 'resolverCount')).toBe(1n);

        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: removeResolverBody(s.resolver) });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(await num(s.registrar, 'resolverCount')).toBe(0n);

        // a registration after removal must NOT bind in the detached resolver
        const { nameHash, exit } = await buy(alice, '🚀🌙', 2);
        expect(exit).toBe(0);
        expect(await resolves(nameHash), 'detached resolver must not be written').toBeNull();
    });

    it('RemoveResolver is admin-only', async () => {
        const r = await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: removeResolverBody(s.resolver) });
        expect(exitOf(r, s.registrar)).toBe(401);
        expect(await num(s.registrar, 'resolverCount')).toBe(1n);
    });

    it('re-adding a resolver restores syncing for NEW issuances', async () => {
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: removeResolverBody(s.resolver) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: addResolverBody(s.resolver) });
        expect(await num(s.registrar, 'resolverCount')).toBe(1n);
        const { nameHash } = await buy(alice, '🎨🎭', 2);
        expect((await resolves(nameHash))?.toString()).toBe(alice.address.toString());
    });
});

describe('coverage: previously uncalled getters', () => {
    it('every configuration getter reports the truth', async () => {
        const admin = (await s.bc.runGetMethod(s.registrar, 'adminAddress', []))
            .stackReader.readAddress();
        expect(admin.toString()).toBe(s.admin.address.toString());

        const coll = (await s.bc.runGetMethod(s.registrar, 'nftCollection', []))
            .stackReader.readAddressOpt();
        expect(coll?.toString()).toBe(s.collection.toString());

        const key = await num(s.registrar, 'signerKey');
        expect(key).toBe(BigInt('0x' + s.signer.publicKey.toString('hex')));

        expect(await num(s.registrar, 'resolverCount')).toBe(1n);
    });

    it('firstYearPrices returns all FIVE tiers in order', async () => {
        const r = await s.bc.runGetMethod(s.registrar, 'firstYearPrices', []);
        const st = r.stackReader;
        expect(st.readBigNumber()).toBe(GRAM('20'));    // p2  Legendary
        expect(st.readBigNumber()).toBe(GRAM('15'));    // p3  Epic
        expect(st.readBigNumber()).toBe(GRAM('5'));     // p4  Rare
        expect(st.readBigNumber()).toBe(GRAM('3'));     // p5  Uncommon
        expect(st.readBigNumber()).toBe(GRAM('1.5'));   // p67 Common
    });

    it('adminTransferReadyAt is 0 with no pending handover, then the unlock time', async () => {
        expect(await num(s.registrar, 'adminTransferReadyAt')).toBe(0n);
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: initiateAdminTransferBody(bob.address) });
        const readyAt = await num(s.registrar, 'adminTransferReadyAt');
        const timelock = await num(s.registrar, 'adminTimelock');
        expect(readyAt).toBe(BigInt(s.bc.now!) + timelock);
    });
});

// ===========================================================================
// 2. JOURNEY — retail buyer, cradle to grave
// ===========================================================================
describe('journey: a retail buyer', () => {
    it('buy -> point at a wallet -> resolve -> renew -> sell -> buyer re-points', async () => {
        // --- buy
        const { nameHash, exit, price } = await buy(alice, '🚀🌙', 2);
        expect(exit, 'purchase succeeds').toBe(0);
        expect(price, 'Legendary is 20 GRAM').toBe(GRAM('20'));
        expect(await bool(s.registrar, 'isRegistered', [nameHash])).toBe(true);

        // --- a fresh name resolves to NOTHING until pointed somewhere
        expect(await walletRecordOf('🚀🌙'), 'no wallet record yet').toBeNull();

        // --- point it at a wallet
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        expect(await walletRecordOf('🚀🌙'), 'now it resolves').not.toBeNull();

        // --- renew a year on
        s.bc.now! += YEAR - 86400;
        const before = await num(s.registrar, 'expiryOf', [nameHash]);
        const renewPrice = await num(s.registrar, 'priceRenew', [2, 1]);
        expect(renewPrice, 'Legendary renewal is 10 GRAM').toBe(GRAM('10'));
        const rn = await alice.send({ to: s.registrar, value: renewPrice + GRAM('0.5'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(rn, s.registrar)).toBe(0);
        expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(before + BigInt(YEAR));
        expect((await resolves(nameHash))?.toString(),
            'renewal must not cost the holder their record').toBe(alice.address.toString());

        // --- sell it
        await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address }) });
        const ownerNow = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
        expect(ownerNow.toString(), 'registry follows the NFT').toBe(bob.address.toString());

        // --- the sale wiped the record: it must never resolve to the seller
        expect(await walletRecordOf('🚀🌙'), 'records wiped on sale').toBeNull();

        // --- and the buyer can point it at themselves
        await bob.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(bob.address) }) });
        expect((await resolves(nameHash))?.toString()).toBe(bob.address.toString());
    });

    it('a gift renewal works: anyone may pay to extend someone else\'s name', async () => {
        const { nameHash } = await buy(alice, '🎁🎀', 2);
        const before = await num(s.registrar, 'expiryOf', [nameHash]);
        const r = await carol.send({ to: s.registrar, value: GRAM('12'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(r, s.registrar), 'renewal is permissionless').toBe(0);
        expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(before + BigInt(YEAR));
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
        expect(owner.toString(), 'paying does not transfer ownership').toBe(alice.address.toString());
    });

    it('overpayment is refunded, so a generous send never costs extra', async () => {
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const { res } = await buy(alice, '💱💲', 2, 1, { value: price + GRAM('50') });
        const back = totalReceived(res, alice.address);
        expect(back, 'roughly the 50 GRAM overpayment comes back').toBeGreaterThan(GRAM('49'));
    });

    it('multi-year buy = first year + (N-1) renewals, exactly', async () => {
        for (const count of [2, 3, 4, 5, 6, 7]) {
            const one = await num(s.registrar, 'priceRegister', [count, 1]);
            const renew = await num(s.registrar, 'priceRenew', [count, 1]);
            for (const yrs of [2, 3, 5]) {
                expect(await num(s.registrar, 'priceRegister', [count, yrs]),
                    `tier ${count}, ${yrs}y`).toBe(one + BigInt(yrs - 1) * renew);
            }
        }
    });
});

// ===========================================================================
// 3. JOURNEY — a singles drop
// ===========================================================================
describe('journey: a singles drop', () => {
    it('three lots, competitive bidding, a snipe, all settle to the right winners', async () => {
        const lots = ['🦁', '🐯', '🐻'];
        for (const l of lots) {
            const { startExit } = await runDrop(l, [], []);
            expect(startExit, `lot ${l} lists`).toBe(0);
            expect(await bool(s.registrar, 'hasAuction', [regNameHash(l)])).toBe(true);
            expect(await num(s.registrar, 'auctionEndsAt', [regNameHash(l)]),
                'clock does not start until the first bid').toBe(0n);
        }

        // lot 1: alice opens, bob outbids, alice reclaims
        const h1 = regNameHash('🦁');
        await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(h1) });
        const endAfterFirst = await num(s.registrar, 'auctionEndsAt', [h1]);
        expect(endAfterFirst).toBe(BigInt(s.bc.now!) + 86400n);

        const outbid = await bob.send({ to: s.registrar, value: GRAM('315'), body: placeBidBody(h1) });
        expect(totalReceived(outbid, alice.address), 'alice refunded in full').toBe(GRAM('300'));
        await alice.send({ to: s.registrar, value: GRAM('400'), body: placeBidBody(h1) });

        // lot 2: a snipe in the final minutes must reopen an hour
        const h2 = regNameHash('🐯');
        await bob.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(h2) });
        const close2 = await num(s.registrar, 'auctionEndsAt', [h2]);
        s.bc.now! = Number(close2) - 60;
        await carol.send({ to: s.registrar, value: GRAM('315'), body: placeBidBody(h2) });
        expect(await num(s.registrar, 'auctionEndsAt', [h2]),
            'a snipe buys everyone another hour').toBe(BigInt(s.bc.now!) + 3600n);

        // lot 3: single bidder at the floor
        const h3 = regNameHash('🐻');
        await carol.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(h3) });

        // settle everything — permissionlessly, by a stranger
        s.bc.now! += 86400 + 3600 + 10;
        for (const h of [h1, h2, h3]) {
            const st = await bob.send({ to: s.registrar, value: GRAM('0.05'),
                body: settleAuctionBody(h) });
            expect(exitOf(st, s.registrar), 'anyone may settle').toBe(0);
        }

        const ownerOf = async (h: bigint) => (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddress().toString();
        expect(await ownerOf(h1)).toBe(alice.address.toString());
        expect(await ownerOf(h2)).toBe(carol.address.toString());
        expect(await ownerOf(h3)).toBe(carol.address.toString());

        // every winner's name is tier 1 and renews at the flat single rate
        for (const h of [h1, h2, h3]) {
            expect(await num(s.registrar, 'emojiCountOf', [h])).toBe(1n);
        }
        expect(await num(s.registrar, 'priceRenew', [1, 1])).toBe(GRAM('50'));

        // Revenue is booked gross of gas on EVERY path, so this is simply the
        // sum of the three hammer prices (no partner configured in this test).
        const t = await traction();
        expect(t.revenue).toBe(GRAM('1015'));
        expect(t.regs).toBe(3);
        expect(t.names).toBe(3);
    });

    it('a winner can upgrade to permanent, and it then never lapses', async () => {
        const { nameHash } = await runDrop('🦊', [alice], ['300']);
        s.bc.now! += 86400 + 3600 + 10;
        await bob.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(nameHash) });

        const price = await num(s.registrar, 'permanentPrice');
        expect(price, 'permanence is 1,000 GRAM').toBe(GRAM('1000'));
        const up = await alice.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: makePermanentBody(nameHash) });
        expect(exitOf(up, s.registrar)).toBe(0);

        s.bc.now! += YEAR * 40;
        expect(await bool(s.registrar, 'isPermanent', [nameHash])).toBe(true);
        expect(await bool(s.registrar, 'isAvailable', [nameHash])).toBe(false);
        expect((await resolves(nameHash))?.toString(),
            'a permanent name still resolves decades later').toBe(alice.address.toString());
    });
});

// ===========================================================================
// 4. JOURNEY — a revenue period, and the numbers an investor would be shown
// ===========================================================================
describe('journey: revenue accounting', () => {
    it('a mixed trading period books revenue exactly and pays everyone correctly', async () => {
        const partner = await s.bc.treasury('partner');
        const kol = await s.bc.treasury('kol');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setPartnerBody(partner.address, 1000) });          // 10%
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setReferralBpsBody(500) });                        // 5% public
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setReferrerRateBody(kol.address, 2000) });         // 20% KOL

        // three sales across three tiers, one with a KOL referral
        const a = await buy(alice, '🚀🌙', 2);                        // 20
        const b = await buy(bob, '🔥🐍💎', 3, 1, { referrer: kol.address });   // 15
        const c = await buy(carol, '🎲🎰🃏🎴', 4);                     // 5
        for (const x of [a, b, c]) expect(x.exit).toBe(0);

        // partner takes 10% of each GROSS fee
        expect(totalReceived(a.res, partner.address)).toBe(GRAM('2'));
        expect(totalReceived(b.res, partner.address)).toBe(GRAM('1.5'));
        expect(totalReceived(c.res, partner.address)).toBe(GRAM('0.5'));
        // the KOL takes 20% of the 15 GRAM sale, and nothing on the others
        expect(totalReceived(b.res, kol.address)).toBe(GRAM('3'));
        expect(totalReceived(a.res, kol.address)).toBe(0n);

        // one renewal: partner shares it, no referral is ever paid
        const rn = await alice.send({ to: s.registrar, value: GRAM('12'),
            body: renewV2Body({ nameHash: a.nameHash, numYears: 1 }) });
        expect(exitOf(rn, s.registrar)).toBe(0);
        expect(totalReceived(rn, partner.address), '10% of the 10 GRAM renewal').toBe(GRAM('1'));
        expect(totalReceived(rn, kol.address), 'never a referral on renewal').toBe(0n);

        // traction, as an investor would read it
        const t = await traction();
        expect(t.regs, 'three sales').toBe(3);
        expect(t.renewals, 'one renewal').toBe(1);
        expect(t.names, 'three distinct names').toBe(3);
        // revenue is booked NET of partner AND referral cuts, ops NOT deducted:
        //   (20 - 2) + (15 - 1.5 - 3) + (5 - 0.5) + (10 - 1) = 42
        expect(t.revenue).toBe(GRAM('42'));

        // and what admin may actually withdraw is bounded and non-negative
        const free = await num(s.registrar, 'freeBalance');
        expect(free).toBeGreaterThan(0n);
        expect(await num(s.registrar, 'totalEscrowedBids'), 'no live lots').toBe(0n);
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: withdrawFeesBody(free, s.admin.address) });
        expect(exitOf(w, s.registrar)).toBe(0);
    });

    it('the project keeps a positive margin on every tier at maximum payouts', async () => {
        const p = await s.bc.treasury('p');
        const k = await s.bc.treasury('k');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(p.address, 3000) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setReferrerRateBody(k.address, 3300) });
        const names: [string, number][] = [
            ['🚀🌙', 2], ['🔥🐍💎', 3], ['🎲🎰🃏🎴', 4], ['🚀🚀🚀🚀🚀', 5], ['🚀🚀🚀🚀🚀🚀', 6],
        ];
        for (const [n, c] of names) {
            const before = (await s.bc.getContract(s.registrar)).balance;
            const { exit } = await buy(alice, n, c, 1, { referrer: k.address });
            expect(exit, n).toBe(0);
            const after = (await s.bc.getContract(s.registrar)).balance;
            expect(after, `tier ${c} must be margin-positive at 63% payout`).toBeGreaterThan(before);
        }
    });
});

// ===========================================================================
// 5. JOURNEY — the emojicoin bridge, and migration
// ===========================================================================
describe('journey: bridge and migration', () => {
    it('the bridge moment: admin mints a reserved single to an auction winner', async () => {
        // the cross-marketing event in the plan — a single is issued directly,
        // free, to a chosen address, with a permanent term.
        const name = '💎', nameHash = regNameHash(name), content = uriSuffixCell(name);
        const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash, emojiCount: 1, numYears: 0, owner: alice.address,
                name, content, signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(await bool(s.registrar, 'isPermanent', [nameHash])).toBe(true);
        expect((await resolves(nameHash))?.toString()).toBe(alice.address.toString());

        // the recipient owns it outright and can sell it
        await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address }) });
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
        expect(owner.toString(), 'a gifted permanent name is fully tradable').toBe(bob.address.toString());
        expect(await bool(s.registrar, 'isPermanent', [nameHash]),
            'permanence conveys with the NFT').toBe(true);
    });

    it('an imported name is indistinguishable from a natively registered one', async () => {
        const exact = s.bc.now! + YEAR - 12345;
        const name = '🌊🐋', nameHash = regNameHash(name), content = uriSuffixCell(name);
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminImportBody({ nameHash, emojiCount: 2, expiresAt: exact,
                owner: alice.address, name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });

        expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(BigInt(exact));
        expect((await resolves(nameHash))?.toString()).toBe(alice.address.toString());
        // renews, transfers and lapses like any other name
        await bob.send({ to: s.registrar, value: GRAM('12'), body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(BigInt(exact + YEAR));
        await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address }) });
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
        expect(owner.toString()).toBe(bob.address.toString());
    });
});

// ===========================================================================
// 6. The arithmetic a pitch deck would quote
// ===========================================================================
describe('business model invariants', () => {
    it('buy-in falls monotonically as the name gets longer', async () => {
        let prev = Infinity;
        for (const c of [2, 3, 4, 5, 6]) {
            const p = Number(await num(s.registrar, 'priceRegister', [c, 1]));
            expect(p, `tier ${c} must be cheaper than tier ${c - 1}`).toBeLessThan(prev);
            prev = p;
        }
        expect(await num(s.registrar, 'priceRegister', [7, 1]),
            '6 and 7 share the Common tier').toBe(await num(s.registrar, 'priceRegister', [6, 1]));
    });

    it('renewal is always cheaper than the original buy-in', async () => {
        for (const c of [2, 3, 4, 5, 6, 7]) {
            const buyIn = await num(s.registrar, 'priceRegister', [c, 1]);
            const renew = await num(s.registrar, 'priceRenew', [c, 1]);
            expect(renew, `tier ${c}`).toBeLessThan(buyIn);
        }
    });

    it('renewal is exactly half of buy-in everywhere EXCEPT Rare', async () => {
        // documented asymmetry: Rare renews at 3 against a 5 buy-in (60%), while
        // every other tier is 50%. Renewals are immutable — if this is a slip it
        // must be caught before launch, so it is pinned rather than left implicit.
        for (const c of [2, 3, 5, 6, 7]) {
            const buyIn = await num(s.registrar, 'priceRegister', [c, 1]);
            expect(await num(s.registrar, 'priceRenew', [c, 1]), `tier ${c}`).toBe(buyIn / 2n);
        }
        expect(await num(s.registrar, 'priceRenew', [4, 1]),
            'Rare is deliberately 60%, not 50%').toBe(GRAM('3'));
    });

    it('permanence pays back against the single renewal rate in 20 years', async () => {
        const perm = await num(s.registrar, 'permanentPrice');
        const renew = await num(s.registrar, 'priceRenew', [1, 1]);
        expect(perm / renew).toBe(20n);
    });

    it('the ten-year horizon is a ROLLING window, not a lifetime cap', async () => {
        const { nameHash } = await buy(alice, '🔔🔕', 2, 5);
        // fill to the horizon
        for (let i = 0; i < 3; i++) {
            await alice.send({ to: s.registrar, value: GRAM('60'),
                body: renewV2Body({ nameHash, numYears: 5 }) });
        }
        const capped = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 5 }) });
        expect(exitOf(capped, s.registrar), 'blocked at the horizon').toBe(448);  // ERR_TERM_TOO_LONG

        // years pass -> runway frees up again. Nobody loses a name at year 10.
        s.bc.now! += YEAR * 3;
        const later = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 2 }) });
        expect(exitOf(later, s.registrar), 'the window rolls forward').toBe(0);
    });

    it('a name is continuously usable across a full lapse-and-recover cycle', async () => {
        const { nameHash } = await buy(alice, '📕📗', 2);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        s.bc.now! += YEAR + 30 * 86400;             // expired, deep in grace
        expect(await bool(s.registrar, 'inGracePeriod', [nameHash])).toBe(true);
        expect((await resolves(nameHash))?.toString(),
            'grace keeps the name working').toBe(alice.address.toString());

        await alice.send({ to: s.registrar, value: GRAM('12'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(await bool(s.registrar, 'inGracePeriod', [nameHash])).toBe(false);
        s.bc.now! += GRACE;                          // past the ORIGINAL grace end
        expect((await resolves(nameHash))?.toString(),
            'rescued in time, still working').toBe(alice.address.toString());
    });
});
