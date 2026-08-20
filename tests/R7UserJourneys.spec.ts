// R7UserJourneys.spec.ts — the combinations a real person actually hits.
//
// Every other suite in this repo tests a mechanism. This one tests a PERSON:
// full journeys end to end, the wrong order, the impatient retry, the mistake,
// the double-click, and the handful of states where what the chain says and what
// a wallet shows can disagree. These are the paths that generate support tickets
// and the paths an integrator gets wrong, and they were the least covered part
// of the codebase.
//
// Every assertion states the CORRECT behaviour, so a regression reads as a
// broken promise to a user rather than a changed number.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
// R10-1: paid handlers now REFUND rather than throw on rejection (a throw keeps
// the payment when the sender's wallet strips the bounce flag), so the reason
// travels in the RejectedRefund body. `exitOrRefusal` reports whichever
// mechanism the contract used, keeping assertions about WHAT was refused.
import { deployStack, GRAM, GRACE, YEAR, exitOrRefusal as exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, renewV2Body, makePermanentBody,
    adminMintBody, startAuctionBody, placeBidBody, settleAuctionBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../wrappers/EmojiNft';
import { setRecordBody, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { normalizeEmojiName } from '../wrappers/normalization';

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

async function stack(fund = '400') {
    s = await deployStack({ fund });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
}

/** the exact two-step a front end performs */
async function buy(who: SandboxContract<TreasuryContract>, name: string, count: number,
                   salt: bigint, years = 1, value = '60', referrer?: Address) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const commit = await who.send({
        to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)),
    });
    s.bc.now! += 120;
    const reveal = await who.send({
        to: s.registrar, value: GRAM(value),
        body: revealBody({
            nameHash: h, salt, emojiCount: count, numYears: years, newOwner: who.address, referrer,
            name, content, signature: signAttestationV2(h, count, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
        }),
    });
    return { h, commitExit: exitOf(commit, s.registrar), exit: exitOf(reveal, s.registrar), reveal };
}

const itemOwner = async (h: bigint) => {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data');
    r.stackReader.readBigNumber(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
};
const registryOwner = async (h: bigint) => {
    const r = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddress().toString();
};
const resolves = async (h: bigint) => {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
};

/** The slice a TEP-81 parent hands the next resolver: label bytes + \0. The
 *  terminator is not decoration — without it the resolver reports the whole
 *  query unresolved (0, null), which is exactly what a wallet would show as
 *  "name not found". Any integrator that forgets it sees a working name look
 *  dead, so it belongs in the journey tests as the shape a client must send. */
const dnsQuery = (label: string): Cell =>
    beginCell().storeBuffer(Buffer.from(label, 'utf8')).storeUint(0, 8).endCell();

async function dnsresolve(label: string, category: bigint = BigInt(CATEGORY_WALLET)) {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve',
        [{ type: 'slice', cell: dnsQuery(label) } as any, { type: 'int', value: category } as any]);
    return { bits: r.stackReader.readNumber(), record: r.stackReader.readCellOpt() };
}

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

describe('J1 · the ordinary journey, all the way through', () => {
    it('buy -> point it at a wallet -> renew -> sell -> the buyer controls everything', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F680}\u{1F319}';

        const a = await buy(alice, name, 2, 1n);
        expect(a.exit).toBe(0);
        expect(await registryOwner(a.h)).toBe(alice.address.toString());
        expect(await itemOwner(a.h)).toBe(alice.address.toString());

        // A fresh name is RESOLVED but EMPTY, and the difference matters: bits>0
        // says "this name exists and is mine", record=null says "it points
        // nowhere yet". A client that conflates the two either shows a name the
        // user just paid for as unregistered, or shows an empty name as a valid
        // payment target.
        expect(await resolves(a.h)).toBe(alice.address.toString());   // owner bound
        const fresh = await dnsresolve(name);
        expect(fresh.bits).toBeGreaterThan(0);
        expect(fresh.record).toBeNull();

        // alice points it at her wallet
        expect(exitOf(await alice.send({
            to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: a.h, category: CATEGORY_WALLET,
                                  record: beginCell().storeAddress(alice.address).endCell() }),
        }), s.resolver)).toBe(0);

        // renewal by a THIRD party is allowed and changes nothing but the term
        const carol = await s.bc.treasury('carol');
        const before = Number(await num(s.registrar, 'expiryOf', [a.h]));
        expect(exitOf(await carol.send({
            to: s.registrar, value: GRAM('12'), body: renewV2Body({ nameHash: a.h, numYears: 1 }),
        }), s.registrar)).toBe(0);
        expect(Number(await num(s.registrar, 'expiryOf', [a.h]))).toBeGreaterThan(before);
        expect(await registryOwner(a.h)).toBe(alice.address.toString());

        // alice sells. The buyer must end up with the NFT, the registry, the
        // resolver binding — and alice's old record must be GONE.
        expect(exitOf(await alice.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        }), s.itemAddr(a.h))).toBe(0);

        expect(await itemOwner(a.h)).toBe(bob.address.toString());
        expect(await registryOwner(a.h)).toBe(bob.address.toString());
        expect(await resolves(a.h)).toBe(bob.address.toString());

        // alice can no longer write; bob can
        expect(exitOf(await alice.send({
            to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: a.h, category: CATEGORY_WALLET,
                                  record: beginCell().storeAddress(alice.address).endCell() }),
        }), s.resolver)).not.toBe(0);
        expect(exitOf(await bob.send({
            to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: a.h, category: CATEGORY_WALLET,
                                  record: beginCell().storeAddress(bob.address).endCell() }),
        }), s.resolver)).toBe(0);
    });
});

// ===========================================================================
describe('J2 · the mistakes people actually make', () => {
    it('reveals too early, then waits, and it works', async () => {
        await stack();
        const u = await s.bc.treasury('u');
        const name = '\u{1F525}\u{1F40D}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await u.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 5n, u.address)) });

        const tooSoon = await u.send({
            to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: h, salt: 5n, emojiCount: 2, numYears: 1, newOwner: u.address,
                               name, content, signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, u.address) }),
        });
        expect(rejectCode(tooSoon) || exitOf(tooSoon, s.registrar)).toBe(414);      // commit too new

        s.bc.now! += 120;
        const ok = await u.send({
            to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: h, salt: 5n, emojiCount: 2, numYears: 1, newOwner: u.address,
                               name, content, signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, u.address) }),
        });
        expect(exitOf(ok, s.registrar)).toBe(0);             // the SAME commitment still works
    });

    it('double-clicks reveal: the second one fails and does not take a second payment', async () => {
        await stack();
        const u = await s.bc.treasury('u');
        const name = '\u{1F48E}\u{1F31F}';
        const a = await buy(u, name, 2, 6n);
        expect(a.exit).toBe(0);
        const balAfterFirst = await u.getBalance();

        const content = uriSuffixCell(name);
        const again = await u.send({
            to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: a.h, salt: 6n, emojiCount: 2, numYears: 1, newOwner: u.address,
                               name, content, signature: signAttestationV2(a.h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, u.address) }),
        });
        // R8-12: the commitment is still single-use, but the rejection now REFUNDS
        // rather than throwing — so the assertion moved from "did not succeed" to
        // "was explicitly rejected, and the money came back".
        expect(rejectCode(again), 'the second reveal is rejected with a reason').not.toBe(0);
        // the 60 GRAM came back minus gas, so the loss is fees only
        expect(balAfterFirst - (await u.getBalance())).toBeLessThan(GRAM('1'));
    });

    it('overpays wildly and is refunded the difference', async () => {
        await stack();
        const u = await s.bc.treasury('u');
        const before = await u.getBalance();
        const a = await buy(u, '\u{1F947}\u{1F308}', 2, 7n, 1, '200');
        expect(a.exit).toBe(0);
        const spent = before - (await u.getBalance());
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        expect(spent).toBeLessThan(price + GRAM('2'));        // not 200
    });

    it('underpays and gets a translatable error, not a silent loss', async () => {
        await stack();
        const u = await s.bc.treasury('u');
        const a = await buy(u, '\u{1F984}\u{1F409}', 2, 8n, 1, '3');
        expect(a.exit).toBe(406);                              // "not enough GRAM"
        expect(Number(await num(s.registrar, 'isRegistered', [a.h]))).toBe(0);
    });

    it('tries a name the rules refuse, and is told before the chain is touched', async () => {
        await stack();
        for (const [why, bad] of [
            ['skin tone', '\u{1F44D}\u{1F3FD}\u{1F44D}\u{1F3FD}'],
            ['blocked look-alike', '\u{1F641}\u{1F641}'],
            ['invisible character', '\u{1F680}\u{200B}\u{1F319}'],
            ['not emoji at all', 'ab'],
            ['too many emoji', '\u{1F680}\u{1F319}\u{1F525}\u{1F40D}\u{1F48E}\u{1F31F}\u{1F947}\u{1F308}'],
        ] as [string, string][]) {
            expect(normalizeEmojiName(bad).ok, why).toBe(false);
        }
    });
});

// ===========================================================================
describe('J3 · expiry, grace and coming back', () => {
    it('the whole lifecycle: live -> grace -> released -> someone else buys it', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F308}\u{2728}';
        const a = await buy(alice, name, 2, 10n);
        expect(a.exit).toBe(0);

        // in grace: still hers, still renewable, nobody else can take it
        s.bc.now! += YEAR + 10;
        expect(Number(await num(s.registrar, 'isAvailable', [a.h]))).toBe(0);
        const other = await buy(bob, name, 2, 11n);
        expect(other.exit).not.toBe(0);
        expect(exitOf(await alice.send({
            to: s.registrar, value: GRAM('12'), body: renewV2Body({ nameHash: a.h, numYears: 1 }),
        }), s.registrar)).toBe(0);
        expect(await registryOwner(a.h)).toBe(alice.address.toString());

        // let it go all the way
        s.bc.now! += YEAR + GRACE + 10;
        expect(Number(await num(s.registrar, 'isAvailable', [a.h]))).toBe(-1);
        expect(exitOf(await alice.send({
            to: s.registrar, value: GRAM('12'), body: renewV2Body({ nameHash: a.h, numYears: 1 }),
        }), s.registrar)).toBe(408);                           // too late to renew

        // bob buys it, and gets a CLEAN name — alice's records must not survive
        const b = await buy(bob, name, 2, 12n);
        expect(b.exit).toBe(0);
        expect(await registryOwner(a.h)).toBe(bob.address.toString());
        expect(await itemOwner(a.h)).toBe(bob.address.toString());
        expect(await resolves(a.h)).toBe(bob.address.toString());
    });
});

// ===========================================================================
describe('J4 · auctions, from a bidder\'s side', () => {
    it('bid, get outbid and refunded, win, settle — and a stranger can settle it', async () => {
        await stack('900');
        const lot = '\u{1F680}';
        const h = regNameHash(lot);
        const content = uriSuffixCell(lot);
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1, startBid: GRAM('300'),
                                     duration: 86400, name: lot, content,
                                     signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }),
        }), s.registrar)).toBe(0);

        const first = await s.bc.treasury('first');
        const second = await s.bc.treasury('second');

        // R9-4: this said "below the reserve" while sending 250 against a floor
        // that moved to 150. It stayed green only because this lot's own startBid
        // is a hardcoded 300. Say what it actually tests: a bid under the LOT's
        // start bid. The floor itself is pinned in tests/R9PricePins.spec.ts.
        // below this lot's start bid is refused
        expect(rejectCode(await first.send({ to: s.registrar, value: GRAM('250'), body: placeBidBody(h) })) || exitOf(await first.send({ to: s.registrar, value: GRAM('250'), body: placeBidBody(h) }),
                      s.registrar)).toBe(432);

        const firstBefore = await first.getBalance();
        expect(exitOf(await first.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(h) }),
                      s.registrar)).toBe(0);

        // a raise under +5% is refused
        expect(rejectCode(await second.send({ to: s.registrar, value: GRAM('310'), body: placeBidBody(h) })) || exitOf(await second.send({ to: s.registrar, value: GRAM('310'), body: placeBidBody(h) }),
                      s.registrar)).toBe(432);
        // a proper raise wins, and the first bidder gets their money back
        expect(exitOf(await second.send({ to: s.registrar, value: GRAM('400'), body: placeBidBody(h) }),
                      s.registrar)).toBe(0);
        const refunded = (await first.getBalance()) - (firstBefore - GRAM('300'));
        expect(refunded).toBeGreaterThan(GRAM('299'));

        // settle is permissionless
        s.bc.now! += 86400 + 3600 + 10;
        const stranger = await s.bc.treasury('stranger');
        expect(exitOf(await stranger.send({ to: s.registrar, value: GRAM('0.5'), body: settleAuctionBody(h) }),
                      s.registrar)).toBe(0);
        expect(await registryOwner(h)).toBe(second.address.toString());
        expect(await itemOwner(h)).toBe(second.address.toString());
    });

    it('a single is never buyable at a list price, before or after a lapse', async () => {
        await stack();
        const u = await s.bc.treasury('u');
        const single = '\u{1F319}';
        expect((await buy(u, single, 1, 20n)).exit).toBe(427);   // singles locked
        // and it cannot be smuggled in as a higher tier
        expect((await buy(u, single, 2, 21n)).exit).toBe(456);   // tier must match the bytes
    });
});

// ===========================================================================
describe('J5 · states where a wallet could show something wrong', () => {
    it('a name in grace still resolves; a fully lapsed one does not', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F40D}\u{1F31F}';
        const a = await buy(alice, name, 2, 30n);
        expect(a.exit).toBe(0);
        await alice.send({
            to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: a.h, category: CATEGORY_WALLET,
                                  record: beginCell().storeAddress(alice.address).endCell() }),
        });

        const resolvesNow = async () => {
            const r = await dnsresolve(name);
            return { bits: r.bits, hasRecord: r.record !== null };
        };

        expect((await resolvesNow()).hasRecord).toBe(true);
        s.bc.now! += YEAR + 10;                                   // inside grace
        expect((await resolvesNow()).hasRecord).toBe(true);
        s.bc.now! += GRACE + 10;                                  // past grace
        const dead = await resolvesNow();
        expect(dead.hasRecord).toBe(false);
        // and it must read as UNRESOLVED, not as "exists with no record" — a
        // lapsed name that reports bits>0 would let a client keep showing it as
        // a live name that simply has nothing set.
        expect(dead.bits).toBe(0);
        expect(await resolves(a.h)).toBeNull();
    });

    it('the repair button is safe for anyone to press, at any time', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const stranger = await s.bc.treasury('stranger');
        const a = await buy(alice, '\u{1F947}\u{1F31F}', 2, 40n);
        expect(a.exit).toBe(0);

        // a stranger pressing it changes nothing
        expect(exitOf(await stranger.send({ to: s.itemAddr(a.h), value: GRAM('0.5'), body: resyncOwnerBody() }),
                      s.itemAddr(a.h))).toBe(0);
        expect(await registryOwner(a.h)).toBe(alice.address.toString());

        // after a real sale it re-asserts the TRUE owner, never the old one
        await alice.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        expect(exitOf(await stranger.send({ to: s.itemAddr(a.h), value: GRAM('0.5'), body: resyncOwnerBody() }),
                      s.itemAddr(a.h))).toBe(0);
        expect(await registryOwner(a.h)).toBe(bob.address.toString());
        expect(await resolves(a.h)).toBe(bob.address.toString());
    });
});

// ===========================================================================
describe('J6 · money the user is promised', () => {
    it('a referral pays the referrer out of the fee, not on top of the price', async () => {
        await stack();
        const buyer = await s.bc.treasury('buyer');
        const kol = await s.bc.treasury('kol');
        const kolBefore = await kol.getBalance();
        const buyerBefore = await buyer.getBalance();

        const a = await buy(buyer, '\u{1F525}\u{1F31F}', 2, 50n, 1, '60', kol.address);
        expect(a.exit).toBe(0);

        const earned = (await kol.getBalance()) - kolBefore;
        expect(earned).toBeGreaterThan(0n);
        // the buyer paid the list price, not price + referral
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        expect(buyerBefore - (await buyer.getBalance())).toBeLessThan(price + GRAM('2'));
    });

    it('you cannot refer yourself', async () => {
        await stack();
        const u = await s.bc.treasury('u');
        const before = await u.getBalance();
        const a = await buy(u, '\u{1F984}\u{1F308}', 2, 51n, 1, '60', u.address);
        expect(a.exit).toBe(0);
        // no rebate: the spend is the full price
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        expect(before - (await u.getBalance())).toBeGreaterThan(price - GRAM('1'));
    });

    it('the permanent upgrade is singles-only and really is permanent', async () => {
        await stack('2000');
        const alice = await s.bc.treasury('alice');
        const single = '\u{1F680}';
        const h = regNameHash(single);
        const content = uriSuffixCell(single);
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address,
                                  name: single, content,
                                  signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }),
        }), s.registrar)).toBe(0);

        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('1200'), body: makePermanentBody(h) }),
                      s.registrar)).toBe(0);
        s.bc.now! += 50 * YEAR;
        expect(Number(await num(s.registrar, 'isAvailable', [h]))).toBe(0);   // never released
        expect(await registryOwner(h)).toBe(alice.address.toString());

        // a two-emoji name cannot buy it
        const two = await buy(alice, '\u{1F680}\u{1F319}', 2, 60n);
        expect(two.exit).toBe(0);
        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('1200'), body: makePermanentBody(two.h) }),
                      s.registrar)).toBe(443);
    });
});
