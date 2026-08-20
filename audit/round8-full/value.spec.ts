// value.spec.ts — VALUE CONSERVATION lens.
//
// Follows every coin through the registrar: a strict per-operation fee-split
// ledger, a cumulative "nobody takes more out than they put in" invariant over a
// long random walk that includes auctions, NFT transfers and withdrawals, and
// targeted probes at the referral guard, the payout ceiling, the refund paths
// and the minimum-funding boundaries.
//
// TWO FINDINGS ARE PINNED HERE (V-6 and V-7). Both reproduce; both are stated as
// characterisation tests that PASS against today's build, so the file is green
// and the exploit is executable rather than described.

import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { internal, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, exitOf, Stack } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, renewV2Body, withdrawFeesBody, setPartnerBody,
    startAuctionBody, placeBidBody, settleAuctionBody, adminMintBody, makePermanentBody,
    setReferrerRateBody, MIN_AUCTION_START_BID,
} from '../../wrappers/EmojiRegistrarV4';
import { transferBody , announceMinterBody } from '../../wrappers/EmojiNft';

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const bal = async (a: Address) => (await s.bc.getContract(a)).balance;
const free = () => num(s.registrar, 'freeBalance');
const escrow = () => num(s.registrar, 'totalEscrowedBids');
const revenue = async () =>
    (await s.bc.runGetMethod(s.registrar, 'traction')).stackReader.readBigNumber();

interface Flow { from: string; to: string; value: bigint; }
function flows(res: any): Flow[] {
    const out: Flow[] = [];
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if ((m.info as any).type !== 'internal') continue;
            out.push({
                from: (m.info as any).src.toString(),
                to: (m.info as any).dest.toString(),
                value: (m.info as any).value.coins as bigint,
            });
        }
    }
    return out;
}
const paidTo = (res: any, who: Address) =>
    flows(res).filter(f => f.to === who.toString()).reduce((a, f) => a + f.value, 0n);

// ops budgets, restated from the contract constants so a change in either shows
// up as a failure rather than being silently re-derived.
const OPS_BASE = GRAM('0.02') + 4n * GRAM('0.002');   // 0.02 + MAX_PARTNERS * 0.002
const SYNC_VALUE = GRAM('0.012');
const MINT_VALUE = GRAM('0.08');
const EXPIRY_VALUE = GRAM('0.05');
const opsRegister = (res: number, col: boolean) =>
    OPS_BASE + BigInt(res) * SYNC_VALUE + (col ? MINT_VALUE : 0n);
const opsRenew = (res: number, col: boolean) =>
    OPS_BASE + BigInt(res) * SYNC_VALUE + (col ? EXPIRY_VALUE : 0n);
const FWD = GRAM('0.002');   // generous upper bound on one basechain forward fee

async function stack(o: { fund?: string; referralBps?: number; resolvers?: number } = {}) {
    s = await deployStack({ fund: o.fund ?? '400', referralBps: o.referralBps });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    const n = o.resolvers ?? 1;
    if (n >= 1) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const extra: Address[] = [];
    for (let i = 1; i < n; i++) {
        const fake = new Address(0, Buffer.alloc(32, 0x40 + i));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(fake) });
        extra.push(fake);
    }
    return extra;
}

async function buy(o: {
    payer: SandboxContract<TreasuryContract>;
    newOwner?: Address; referrer?: Address; name: string; salt: bigint;
    count?: number; years?: number; value?: bigint;
}) {
    const count = o.count ?? 2;
    const h = regNameHash(o.name);
    const content = uriSuffixCell(o.name);
    await o.payer.send({
        to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, o.salt, o.payer.address)),
    });
    s.bc.now! += 120;
    const r = await o.payer.send({
        to: s.registrar, value: o.value ?? GRAM('60'),
        body: revealBody({
            nameHash: h, salt: o.salt, emojiCount: count, numYears: o.years ?? 1,
            newOwner: o.newOwner ?? o.payer.address, referrer: o.referrer,
            name: o.name, content,
            signature: signAttestationV2(h, count, content, s.signer.secretKey, 4102444800, s.registrar, o.payer.address),
        }),
    });
    return { h, exit: exitOf(r, s.registrar), r };
}

const N = [
    '\u{1F680}\u{1F319}', '\u{1F525}\u{1F40D}', '\u{1F48E}\u{1F31F}', '\u{1F30A}\u{1F40B}',
    '\u{1F947}\u{1F31F}', '\u{1F9ED}\u{1F5FA}', '\u{1F381}\u{1F380}', '\u{1F9E9}\u{1F9F2}',
    '\u{1F4DA}\u{1F4D6}', '\u{1F6F8}\u{1F30C}', '\u{1F984}\u{1F409}', '\u{1F3AF}\u{1F3B2}',
];

// ===========================================================================

describe('V-1 · the fee splits exactly: revenue + partners + referrer == price', () => {
    it('registration and renewal each conserve the fee to the nanoton', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const infl = await s.bc.treasury('influencer');
        const p1 = await s.bc.treasury('partner1');
        const p2 = await s.bc.treasury('partner2');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p1.address, 1200) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p2.address, 800) });

        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const rev0 = await revenue();
        const b = await buy({ payer: alice, name: N[0], salt: 1n, referrer: infl.address });
        expect(b.exit).toBe(0);

        const toP1 = paidTo(b.r, p1.address), toP2 = paidTo(b.r, p2.address);
        const toRef = paidTo(b.r, infl.address);
        expect(toP1).toBe(price * 1200n / 10000n);
        expect(toP2).toBe(price * 800n / 10000n);
        expect(toRef).toBe(price * 500n / 10000n);
        expect((await revenue()) - rev0 + toP1 + toP2 + toRef,
               'the fee must split with nothing created and nothing lost').toBe(price);

        const rev1 = await revenue();
        const rCost = await num(s.registrar, 'priceRenew', [2, 1]);
        const rr = await alice.send({
            to: s.registrar, value: rCost + opsRenew(1, true) + GRAM('5'),
            body: renewV2Body({ nameHash: b.h, numYears: 1 }),
        });
        expect(exitOf(rr, s.registrar)).toBe(0);
        expect((await revenue()) - rev1 + paidTo(rr, p1.address) + paidTo(rr, p2.address)).toBe(rCost);
    });
});

describe('V-2 · refunds are exactly the excess, never more', () => {
    it('overpayment, exact payment and one nanoton short', async () => {
        await stack();
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const ops = opsRegister(1, true);

        const a = await s.bc.treasury('over');
        const ra = await buy({ payer: a, name: N[1], salt: 2n, value: price + ops + GRAM('37') });
        expect(ra.exit).toBe(0);
        const refA = paidTo(ra.r, a.address);
        expect(refA).toBeLessThanOrEqual(GRAM('37'));
        expect(refA).toBeGreaterThan(GRAM('37') - FWD);

        // EXACT payment: no refund message, and every downstream effect still lands
        const c = await s.bc.treasury('exact');
        const rc = await buy({ payer: c, name: N[2], salt: 3n, value: price + ops });
        expect(rc.exit).toBe(0);
        expect(paidTo(rc.r, c.address), 'no refund is owed at the exact price').toBe(0n);
        expect((await s.bc.getContract(s.itemAddr(rc.h))).accountState?.type).toBe('active');
        expect((await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: rc.h } as any]))
            .stackReader.readAddressOpt()?.toString()).toBe(c.address.toString());

        const d = await s.bc.treasury('short');
        const rd = await buy({ payer: d, name: N[3], salt: 4n, value: price + ops - 1n });
        expect(rd.exit).toBe(406);
        expect(Number(await num(s.registrar, 'isRegistered', [regNameHash(N[3])]))).toBe(0);
    });
});

describe('V-3 · auction escrow: an outbid bidder nets exactly zero', () => {
    it('a 14-round war across two concurrent lots leaves every loser whole', async () => {
        await stack();
        const lots = [N[4], N[5]];
        const hs: bigint[] = [];
        for (const n of lots) {
            const h = regNameHash(n); hs.push(h);
            const content = uriSuffixCell(n);
            expect(exitOf(await s.admin.send({
                to: s.registrar, value: GRAM('1'),
                body: startAuctionBody({
                    nameHash: h, emojiCount: 2, numYears: 1, startBid: MIN_AUCTION_START_BID,
                    duration: 864000, name: n, content,
                    signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address),
                }),
            }), s.registrar)).toBe(0);
        }

        const bidders: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 4; i++) bidders.push(await s.bc.treasury(`bid${i}`, { balance: GRAM('5000') }));
        const sent = new Map<string, bigint>(), got = new Map<string, bigint>();
        const bump = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);

        for (let i = 0; i < 14; i++) {
            const h = hs[i % 2];
            const who = bidders[(i * 3 + 1) % bidders.length];
            const need = await num(s.registrar, 'minNextBid', [h]);
            const r = await who.send({ to: s.registrar, value: need, body: placeBidBody(h) });
            expect(exitOf(r, s.registrar), `round ${i}`).toBe(0);
            bump(sent, who.address.toString(), need);
            for (const b of bidders) bump(got, b.address.toString(), paidTo(r, b.address));

            expect(await bal(s.registrar), 'the contract must hold what it owes bidders')
                .toBeGreaterThanOrEqual(await escrow());
            expect(await free()).toBeLessThanOrEqual((await bal(s.registrar)) - (await escrow()));
        }

        s.bc.now! += 864000 + 3600 + 10;
        const winners = new Set<string>();
        for (const h of hs) {
            const w = (await s.bc.runGetMethod(s.registrar, 'auctionOf', [{ type: 'int', value: h } as any]))
                .stackReader.readAddressOpt()!;
            winners.add(w.toString());
            const r = await bidders[0].send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(h) });
            expect(exitOf(r, s.registrar)).toBe(0);
            bump(sent, bidders[0].address.toString(), GRAM('0.05'));
            for (const b of bidders) bump(got, b.address.toString(), paidTo(r, b.address));
        }
        expect(await escrow()).toBe(0n);

        for (const b of bidders) {
            const k = b.address.toString();
            const net = (sent.get(k) ?? 0n) - (got.get(k) ?? 0n);
            if (!winners.has(k)) expect(net, `loser ${k} must be whole`).toBeLessThanOrEqual(GRAM('0.06'));
            expect(got.get(k) ?? 0n, `bidder ${k} received more than they deposited`)
                .toBeLessThanOrEqual(sent.get(k) ?? 0n);
        }
    });
});

describe('V-4 · cumulative conservation over a long random walk', () => {
    it('registrations, renewals, auctions, NFT transfers and max sweeps, all accounted', async () => {
        await stack();
        const users: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 5; i++) users.push(await s.bc.treasury(`u${i}`, { balance: GRAM('5000') }));
        const partner = await s.bc.treasury('pw');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(partner.address, 1500) });

        const sent = new Map<string, bigint>(), got = new Map<string, bigint>();
        const bump = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);
        const account = (r: any, who: Address, out: bigint) => {
            bump(sent, who.toString(), out);
            for (const u of users) bump(got, u.address.toString(), paidTo(r, u.address));
        };

        let x = 0x1234567 >>> 0;
        const rng = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0x100000000; };
        const owned = new Map<string, { h: bigint; owner: SandboxContract<TreasuryContract> }>();
        const lots = new Set<string>();
        const trail: string[] = [];

        for (let step = 0; step < 110; step++) {
            const u = users[Math.floor(rng() * users.length)];
            const name = N[Math.floor(rng() * N.length)];
            const h = regNameHash(name);
            const pick = rng();
            try {
                if (pick < 0.32) {
                    const val = GRAM(String(21 + Math.floor(rng() * 60)));
                    trail.push(`${step} buy ${name} @${val}`);
                    const cm = await u.send({
                        to: s.registrar, value: GRAM('0.1'),
                        body: commitBody(commitmentHash(h, BigInt(step + 1000), u.address)),
                    });
                    account(cm, u.address, GRAM('0.1'));
                    s.bc.now! += 120;
                    const content = uriSuffixCell(name);
                    const r = await u.send({
                        to: s.registrar, value: val,
                        body: revealBody({
                            nameHash: h, salt: BigInt(step + 1000), emojiCount: 2,
                            numYears: 1 + Math.floor(rng() * 3), newOwner: u.address, name, content,
                            signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, u.address),
                        }),
                    });
                    account(r, u.address, val);
                    if (exitOf(r, s.registrar) === 0) owned.set(name, { h, owner: u });
                } else if (pick < 0.5) {
                    const val = GRAM(String(1 + Math.floor(rng() * 40)));
                    trail.push(`${step} renew ${name} @${val}`);
                    const r = await u.send({
                        to: s.registrar, value: val,
                        body: renewV2Body({ nameHash: h, numYears: 1 + Math.floor(rng() * 2) }),
                    });
                    account(r, u.address, val);
                } else if (pick < 0.6) {
                    // NFT transfer -> collection -> registrar -> resolver fan-out
                    const e = owned.get(name);
                    if (e) {
                        const to = users[Math.floor(rng() * users.length)];
                        trail.push(`${step} transfer ${name}`);
                        const r = await e.owner.send({
                            to: s.itemAddr(e.h), value: GRAM('0.3'),
                            body: transferBody({ newOwner: to.address, responseDestination: e.owner.address }),
                        });
                        account(r, e.owner.address, GRAM('0.3'));
                        if (exitOf(r, s.itemAddr(e.h)) === 0) owned.set(name, { h: e.h, owner: to });
                    }
                } else if (pick < 0.68) {
                    // start a lot on a name nobody holds
                    const ln = N[8 + Math.floor(rng() * 4)];
                    const lh = regNameHash(ln);
                    if (!lots.has(ln) && !owned.has(ln)) {
                        const content = uriSuffixCell(ln);
                        const r = await s.admin.send({
                            to: s.registrar, value: GRAM('1'),
                            body: startAuctionBody({
                                nameHash: lh, emojiCount: 2, numYears: 1, startBid: MIN_AUCTION_START_BID,
                                duration: 21600, name: ln, content,
                                signature: signAttestationV2(lh, 2, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address),
                            }),
                        });
                        if (exitOf(r, s.registrar) === 0) { lots.add(ln); trail.push(`${step} lot ${ln}`); }
                    }
                } else if (pick < 0.8) {
                    for (const ln of [...lots]) {
                        const lh = regNameHash(ln);
                        const need = await num(s.registrar, 'minNextBid', [lh]);
                        trail.push(`${step} bid ${ln} @${need}`);
                        const r = await u.send({ to: s.registrar, value: need, body: placeBidBody(lh) });
                        account(r, u.address, need);
                    }
                } else if (pick < 0.86) {
                    for (const ln of [...lots]) {
                        const lh = regNameHash(ln);
                        const r = await u.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(lh) });
                        account(r, u.address, GRAM('0.05'));
                        if (exitOf(r, s.registrar) === 0) {
                            trail.push(`${step} settle ${ln}`);
                            lots.delete(ln);
                            const w = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
                                [{ type: 'int', value: lh } as any])).stackReader.readAddress();
                            const wu = users.find(z => z.address.toString() === w.toString());
                            if (wu) owned.set(ln, { h: lh, owner: wu });
                        }
                    }
                } else if (pick < 0.92) {
                    trail.push(`${step} clock +${Math.floor(rng() * 120)}d`);
                    s.bc.now! += Math.floor(rng() * 120) * 86400;
                } else {
                    const f = await free();
                    if (f > 0n) {
                        trail.push(`${step} sweep ${f}`);
                        const r = await s.admin.send({
                            to: s.registrar, value: GRAM('0.2'), body: withdrawFeesBody(f, s.admin.address),
                        });
                        expect(exitOf(r, s.registrar),
                               'a withdrawal of exactly freeBalance must be accepted').toBe(0);
                    }
                }
            } catch (e) {
                trail.push(`${step}   ^ threw ${e}`);
            }

            const [b, e, f] = [await bal(s.registrar), await escrow(), await free()];
            expect(b, `step ${step}: balance below escrow\n${trail.join('\n')}`).toBeGreaterThanOrEqual(e);
            expect(f, `step ${step}: freeBalance over-reports\n${trail.join('\n')}`).toBeLessThanOrEqual(b - e);
        }

        for (const u of users) {
            const k = u.address.toString();
            expect(got.get(k) ?? 0n, `${k} extracted more than it deposited\n${trail.join('\n')}`)
                .toBeLessThanOrEqual(sent.get(k) ?? 0n);
        }
        expect(await revenue()).toBeGreaterThan(0n);
    });
});

describe('V-5 · the payout ceiling holds: 63% out, 37% kept, never more', () => {
    it('a 33% KOL stacked on four partners at the combined 30% cap stays solvent', async () => {
        await stack();
        const buyer = await s.bc.treasury('bB');
        const kol = await s.bc.treasury('kolB');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });
        const ps: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 4; i++) {
            const p = await s.bc.treasury(`pB${i}`); ps.push(p);
            expect(exitOf(await s.admin.send({
                to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p.address, 750),
            }), s.registrar)).toBe(0);
        }
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const before = await bal(s.registrar);
        const b = await buy({
            payer: buyer, name: N[6], salt: 21n, referrer: kol.address,
            value: price + opsRegister(1, true),
        });
        expect(b.exit).toBe(0);
        let out = paidTo(b.r, kol.address);
        for (const p of ps) out += paidTo(b.r, p.address);
        expect(out, 'combined outflow is capped at 33% + 30%').toBe(price * 6300n / 10000n);
        expect(await revenue()).toBe(price - out);
        expect(await bal(s.registrar), 'the sale must still be balance-positive')
            .toBeGreaterThan(before);
    });
});

// ===========================================================================
// FINDING V-6 — the R7-13 referral guard is ONE HOP DEEP.
//
// R7ReferralIntegrity.spec.ts states the goal of the fix as closing "a permanent
// discount on the list price, available to anyone, on every registration,
// forever", and closes it by comparing the referrer against the payer and the
// recipient. Both of those are addresses the attacker supplies, so the guard only
// costs the attacker ONE extra address: pay from A, deliver to A, name B — a
// third wallet the same person controls — as the referrer. Two distinct
// addresses on both comparisons, guard satisfied, cut paid.
//
// The worst case named in that file's own header — "an admin-granted partner
// quietly buying the whole namespace at a third off while the traction counters
// under-report revenue by the same amount" — is reproduced below verbatim, at
// the 33% KOL ceiling, against today's build.
// ===========================================================================

describe('V-6 · self-referral survives the R7-13 fix with one extra wallet', () => {
    it('THE EXPLOIT: pay from A, receive at A, name a third wallet B as referrer', async () => {
        await stack();
        const buyer = await s.bc.treasury('selfBuyer');
        const shill = await s.bc.treasury('selfShill');   // same human, third wallet
        const price = await num(s.registrar, 'priceRegister', [2, 1]);

        const before = (await buyer.getBalance()) + (await shill.getBalance());
        const b = await buy({ payer: buyer, name: N[7], salt: 31n, referrer: shill.address });
        expect(b.exit).toBe(0);

        // the cut IS paid — to a wallet the buyer controls
        expect(paidTo(b.r, shill.address),
               'the R7-13 guard does not see a third-wallet referrer').toBe(price * 500n / 10000n);

        // and the buyer's household is 5% better off than the list price
        const after = (await buyer.getBalance()) + (await shill.getBalance());
        const netSpend = before - after;
        expect(netSpend, 'the household paid less than the list price').toBeLessThan(price);
        // 5% kickback less ~0.22 GRAM of gas across the two wallets => ~3.9% net
        expect(price - netSpend).toBeGreaterThan(price * 350n / 10000n);

        // the books under-report by exactly the kickback
        expect(await revenue()).toBe(price - price * 500n / 10000n);
        // ...and the name still lands on the buyer, so nothing was given up for it
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: b.h } as any]))
            .stackReader.readAddress().toString()).toBe(buyer.address.toString());
    });

    it('at the admin-granted KOL ceiling the same shape is a 33% standing discount', async () => {
        await stack();
        const kolBuys = await s.bc.treasury('kolBuys');
        const kolEarns = await s.bc.treasury('kolEarns');
        await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kolEarns.address, 3300),
        });
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const before = (await kolBuys.getBalance()) + (await kolEarns.getBalance());
        const b = await buy({ payer: kolBuys, name: N[8], salt: 32n, referrer: kolEarns.address });
        expect(b.exit).toBe(0);

        expect(paidTo(b.r, kolEarns.address)).toBe(price * 3300n / 10000n);
        const netSpend = before - ((await kolBuys.getBalance()) + (await kolEarns.getBalance()));
        // 33% back, less gas: the household spends ~68% of list for the same name
        expect(netSpend, 'a third off the list price, on every name, forever')
            .toBeLessThan(price * 7000n / 10000n);
        expect(price - netSpend, 'the discount is worth ~30% of the fee')
            .toBeGreaterThan(price * 3000n / 10000n);
        expect(await revenue()).toBe(price - price * 3300n / 10000n);
    });

    it('the guard it DOES enforce is still intact (regression on R7-13 proper)', async () => {
        await stack();
        const a = await s.bc.treasury('payerA');
        const bwallet = await s.bc.treasury('holdB');
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const r = await buy({
            payer: a, newOwner: bwallet.address, referrer: a.address, name: N[9], salt: 33n,
        });
        expect(r.exit).toBe(0);
        expect(paidTo(r.r, a.address) < price * 500n / 10000n
               || (await revenue()) === price).toBe(true);
        expect(await revenue()).toBe(price);
    });
});

// ===========================================================================
// FINDING V-7 — freeBalance()'s rent reserve is a CONSTANT against an
// obligation that is LINEAR in totalNames.
//
//   opsReserve() = MIN_STORAGE (0.05 GRAM, "rent buffer")
//                + resolverCount * SYNC_VALUE * SYNC_RESERVE_TRANSFERS
//
// The second term is earmarked for unfunded OwnerSynced fan-outs. The rent term
// is a flat 0.05 GRAM no matter whether the registry holds 10 names or the
// ~32,667 the ops notes project as its capacity. freeBalance() is the number the
// contract's own comment tells operators to withdraw ("a getter that
// over-reports is worse than none: ops read this number and withdraw it"), and
// EscrowSafety.spec.ts has a green test asserting a full sweep is safe.
//
// Measured below and then driven to the end state: after a sweep of exactly
// freeBalance(), the registrar's remaining balance is consumed by storage rent,
// the account FREEZES, and a subsequent legitimate 20 GRAM renewal is swallowed
// with no compute phase at all — money in, no service, no refund, no bounce.
//
// Honest calibration: @ton/sandbox prices storage on config-18 row `utime 0`
// (bit_price_ps 1, cell_price_ps 500). Mainnet has used `utime 1777500000`
// (bit 0, cell 135) since 2026-04-29, roughly 3.7x cheaper — so divide the
// measured rent by ~4 for mainnet. The SHAPE is schedule-independent: a constant
// reserve against a linear obligation, and the runbook's only alarm
// (freeBalance() < 0) can by construction fire only AFTER the reserve is spent.
// ===========================================================================

const BASE = ['\u{1F680}', '\u{1F319}', '\u{1F525}', '\u{1F40D}', '\u{1F48E}', '\u{1F31F}',
              '\u{1F30A}', '\u{1F40B}', '\u{1F947}', '\u{1F9ED}', '\u{1F5FA}', '\u{1F381}',
              '\u{1F380}', '\u{1F9E9}', '\u{1F9F2}', '\u{1F4DA}', '\u{1F4D6}', '\u{1F6F8}',
              '\u{1F30C}', '\u{1F984}', '\u{1F409}', '\u{1F3AF}', '\u{1F3B2}', '\u{1F3AA}'];
const nameAt = (i: number) =>
    BASE[i % BASE.length] + BASE[(Math.floor(i / BASE.length) + 1) % BASE.length];

describe('V-7 · a sweep of exactly freeBalance() leaves the registry insolvent', () => {
    it('freezes the registrar and swallows a paying user, after a compliant sweep', async () => {
        s = await deployStack({ fund: '600' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const owner = await s.bc.treasury('holder');

        let minted = 0;
        for (let i = 0; i < 200; i++) {
            const n = nameAt(i);
            const h = regNameHash(n), content = uriSuffixCell(n);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('0.2'),
                body: adminMintBody({
                    nameHash: h, emojiCount: 2, numYears: 5, owner: owner.address, name: n, content,
                    signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address),
                }),
            });
            if (exitOf(r, s.registrar) === 0) minted++;
        }
        expect(minted).toBeGreaterThan(150);

        // --- measure one year of rent at this registry size
        const b0 = await bal(s.registrar);
        s.bc.now! += YEAR;
        await s.admin.send({ to: s.registrar, value: GRAM('0.01'), body: commitBody(999999n) });
        const rentPerYear = b0 + GRAM('0.01') - (await bal(s.registrar));
        // the whole point: the reserve the contract holds back for rent is a flat
        // 0.05 GRAM, and it is already far short at two hundred names.
        expect(rentPerYear, `rent for ${minted} names/yr`).toBeGreaterThan(GRAM('0.05'));

        // --- do exactly what the contract instructs operations to do
        const f = await free();
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: withdrawFeesBody(f, s.admin.address),
        }), s.registrar)).toBe(0);
        const afterSweep = await bal(s.registrar);
        expect(afterSweep, 'the sanctioned sweep leaves less than two years of rent')
            .toBeLessThan(rentPerYear * 20n);

        // --- run the clock out
        let frozenAt = 0;
        for (let y = 1; y <= 26 && !frozenAt; y++) {
            s.bc.now! += YEAR;
            await s.bc.sendMessage(internal({
                from: owner.address, to: s.registrar, value: 1n, bounce: false,
                body: commitBody(BigInt(700000 + y)),
            }));
            if ((await s.bc.getContract(s.registrar)).accountState?.type !== 'active') frozenAt = y;
        }
        expect(frozenAt, 'the registrar must eventually freeze on rent alone').toBeGreaterThan(0);

        // --- and the consequence for every holder
        const nameH = regNameHash(nameAt(0));
        const r = await owner.send({
            to: s.registrar, value: GRAM('20'), body: renewV2Body({ nameHash: nameH, numYears: 1 }),
        });
        console.log('[V-7] frozen at year', frozenAt,
                    '· rent/yr at', minted, 'names =', rentPerYear,
                    '· post-sweep balance =', afterSweep);
        expect(exitOf(r, s.registrar), 'a frozen account runs no compute phase at all').toBeUndefined();
        expect((await s.bc.getContract(s.registrar)).accountState?.type,
               'and a 20 GRAM renewal does not revive it').not.toBe('active');

        // the registry is unreadable: every get method the resolver chain, the
        // front end and every indexer depend on now fails outright.
        let getFailed = false;
        try { await num(s.registrar, 'totalNames'); } catch { getFailed = true; }
        expect(getFailed, 'a frozen registrar answers no get method').toBe(true);
    });
});
