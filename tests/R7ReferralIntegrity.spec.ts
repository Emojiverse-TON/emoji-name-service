import { announceMinterBody } from '../wrappers/EmojiNft';
// R7ReferralIntegrity.spec.ts — R7-13.
//
// THE DEFECT
// ----------
// The referral cut is meant to be a payment to a THIRD PARTY who brought a buyer.
// The contract enforced that with one comparison:
//
//     if (refWc == BASECHAIN && referrerHash != 0 && referrerHash != buyerHash)
//
// where `buyerHash` came from `parties.newOwner`. But `newOwner` is a free field
// in the reveal — the commitment binds `in.senderAddress`, not the recipient:
//
//     val cmt = commitmentHash(msg.nameHash, msg.salt, in.senderAddress);
//
// So the payer and the "buyer" are different values, and only the second was
// checked. One person holding two wallets pays from A, delivers to B, names A as
// the referrer, and the guard sees two distinct addresses and pays out.
//
// The money lands back on the wallet that spent it — `refundExcess` also targets
// `in.senderAddress` — so it is not even a round trip through the recipient.
//
// WHY IT MATTERS
// --------------
// This is not a griefing cost, it is a permanent discount on the list price,
// available to anyone, on every registration, forever. At the 5% default that is
// 5% off. A KOL rate raises it to the 33% ceiling, and `SetReferrerRate` is an
// admin op — so the worst case is an admin-granted partner quietly buying the
// whole namespace at a third off while the traction counters under-report
// revenue by the same amount.
//
// THE FIX
// -------
// Check the PAYER as well as the recipient. The payer is the party the
// commitment already binds, so it is the one identity in the reveal that cannot
// be chosen freely at reveal time.
//
//     referrerHash != buyerHash && referrerHash != payerHash
//
// Both tests below existed in inverted form before the fix and are kept as the
// regression, because the exploit is a two-wallet arrangement that no
// single-wallet test can see — and every referral test in the repo before this
// one used a single wallet for all three roles.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, exitOf, totalReceived, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, setReferrerRateBody, setReferralBpsBody,
} from '../wrappers/EmojiRegistrarV4';

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

async function stack(referralBps = 500) {
    s = await deployStack({ fund: '400', referralBps });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
}

/** A reveal where payer, recipient and referrer are all independently settable —
 *  which is the whole point: the repo's other referral tests collapse them. */
async function buyAs(o: {
    payer: SandboxContract<TreasuryContract>;
    newOwner: Address;
    referrer?: Address;
    name: string;
    salt: bigint;
    count?: number;
}) {
    const count = o.count ?? 2;
    const h = regNameHash(o.name);
    const content = uriSuffixCell(o.name);
    await o.payer.send({
        to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, o.salt, o.payer.address)),   // binds the PAYER
    });
    s.bc.now! += 120;
    const reveal = await o.payer.send({
        to: s.registrar, value: GRAM('60'),
        body: revealBody({
            nameHash: h, salt: o.salt, emojiCount: count, numYears: 1,
            newOwner: o.newOwner, referrer: o.referrer, name: o.name, content,
            signature: signAttestationV2(h, count, content, s.signer.secretKey, sigUntil(), s.registrar, o.payer.address),
        }),
    });
    return { h, exit: exitOf(reveal, s.registrar), reveal };
}

/** What the registrar booked as its own revenue — the number a referral cut
 *  reduces, and therefore the honest oracle for "was a cut paid". */
const revenue = async () => {
    const r = await s.bc.runGetMethod(s.registrar, 'traction');
    return r.stackReader.readBigNumber();
};

describe('R7-13 · a referral must come from someone who is not paying for the name', () => {
    it('THE EXPLOIT: paying from A and delivering to B must not earn A a referral', async () => {
        await stack();
        const attackerPays = await s.bc.treasury('attackerPays');
        const attackerHolds = await s.bc.treasury('attackerHolds');
        const name = '\u{1F680}\u{1F319}';

        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const before = await attackerPays.getBalance();

        const r = await buyAs({
            payer: attackerPays,
            newOwner: attackerHolds.address,   // a second wallet the same person controls
            referrer: attackerPays.address,    // ...naming the FIRST one as the referrer
            name, salt: 1n,
        });
        expect(r.exit).toBe(0);

        // The name is delivered either way — this is not about blocking the
        // purchase, it is about not discounting it.
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: r.h } as any]))
            .stackReader.readAddress().toString()).toBe(attackerHolds.address.toString());

        // The load-bearing assertion. With the defect, `attackerPays` receives
        // cost*500/10000 back and the net spend drops by 5%.
        const spent = before - (await attackerPays.getBalance());
        expect(spent, 'the payer got a kickback on their own purchase')
            .toBeGreaterThan(price - GRAM('0.5'));

        // and the project's books must show the FULL fee, not a discounted one
        expect(await revenue()).toBe(price);
    });

    it('the same trick at an admin-granted KOL rate is a 33% discount, and must also fail', async () => {
        await stack();
        const kolPays = await s.bc.treasury('kolPays');
        const kolHolds = await s.bc.treasury('kolHolds');
        // the worst case: the admin has legitimately granted this address the
        // ceiling rate for real referral work, and it is then turned inward
        await s.admin.send({
            to: s.registrar, value: GRAM('0.2'),
            body: setReferrerRateBody(kolPays.address, 3300),
        });

        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const before = await kolPays.getBalance();
        const r = await buyAs({
            payer: kolPays, newOwner: kolHolds.address, referrer: kolPays.address,
            name: '\u{1F525}\u{1F40D}', salt: 2n,
        });
        expect(r.exit).toBe(0);

        const spent = before - (await kolPays.getBalance());
        expect(spent, 'a KOL bought their own name at a third off').toBeGreaterThan(price - GRAM('0.5'));
        expect(await revenue()).toBe(price);
    });

    it('the recipient still cannot refer themselves either — the original guard is intact', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const before = await alice.getBalance();

        const r = await buyAs({
            payer: alice, newOwner: alice.address, referrer: alice.address,
            name: '\u{1F48E}\u{1F31F}', salt: 3n,
        });
        expect(r.exit).toBe(0);
        expect(before - (await alice.getBalance())).toBeGreaterThan(price - GRAM('0.5'));
        expect(await revenue()).toBe(price);
    });

    it('a GENUINE third-party referral is still paid in full — the fix must not break the product', async () => {
        await stack();
        const buyer = await s.bc.treasury('buyer');
        const influencer = await s.bc.treasury('influencer');
        const name = '\u{1F31F}\u{1F680}';

        const price = await num(s.registrar, 'priceRegister', [2, 1]);

        const r = await buyAs({
            payer: buyer, newOwner: buyer.address, referrer: influencer.address, name, salt: 4n,
        });
        expect(r.exit).toBe(0);

        // Measured on the MESSAGE, not on the wallet balance: a treasury pays its
        // own storage rent between transactions, so a balance delta is short by a
        // few thousand nanotons and cannot express "exact" at all. The whole
        // point of PAY_FEES_SEPARATELY here is that the referrer's message
        // carries the full share, and that is what this reads.
        const expected = price * 500n / 10000n;
        expect(totalReceived(r.reveal, influencer.address)).toBe(expected);
        expect(await revenue()).toBe(price - expected);      // paid FROM the fee, not on top
    });

    it('a gift purchase with a real third-party referrer still works', async () => {
        // the legitimate shape that superficially resembles the exploit: three
        // genuinely different parties. The fix must not catch this.
        await stack();
        const payer = await s.bc.treasury('giftPayer');
        const recipient = await s.bc.treasury('giftRecipient');
        const influencer = await s.bc.treasury('giftInfluencer');

        const price = await num(s.registrar, 'priceRegister', [2, 1]);

        const r = await buyAs({
            payer, newOwner: recipient.address, referrer: influencer.address,
            name: '\u{1F381}\u{1F380}', salt: 5n,
        });
        expect(r.exit).toBe(0);
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: r.h } as any]))
            .stackReader.readAddress().toString()).toBe(recipient.address.toString());
        expect(totalReceived(r.reveal, influencer.address)).toBe(price * 500n / 10000n);
    });

    it('an off-workchain referrer earns nothing and cannot bleed the contract (F-11, still holds)', async () => {
        await stack();
        const buyer = await s.bc.treasury('buyer2');
        const masterchain = new Address(-1, Buffer.alloc(32, 9));
        const price = await num(s.registrar, 'priceRegister', [2, 1]);

        const r = await buyAs({
            payer: buyer, newOwner: buyer.address, referrer: masterchain,
            name: '\u{1F6F8}\u{1F30C}', salt: 6n,
        });
        expect(r.exit).toBe(0);
        expect(await revenue()).toBe(price);   // no cut left the contract
    });

    it('referral bps is bounded even when the admin tries to exceed the ceiling', async () => {
        await stack();
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: setReferralBpsBody(2001),
        }), s.registrar)).not.toBe(0);
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: setReferralBpsBody(2000),
        }), s.registrar)).toBe(0);
        expect(Number(await num(s.registrar, 'referralBps'))).toBe(2000);
    });
});
