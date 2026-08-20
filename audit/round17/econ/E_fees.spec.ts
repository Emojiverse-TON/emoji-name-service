// R17-ECON E — FEE SPLIT, REFERRAL GAMING, AND THE ADVERSARIAL MAXIMUM.
//
// The three shares are computed independently off the SAME gross fee:
//   referralCut = cost * effectiveReferralBps / 10000     (0..3300 bps, KOL ceiling)
//   partnerCut  = sum over partners of cost * bps / 10000  (combined <= 3000 bps)
//   ops         = opsBudgetRegister(...) + bytes * 2,000,000   (paid ON TOP by the buyer)
//
// Questions: can a buyer capture their own referral fee; can a referrer also be a
// partner; what is the maximum fraction a colluding set extracts; and does
// sum(shares) <= price survive at the TIER FLOOR with the longest legal name.
import { describe, it, expect } from 'vitest';
import { Address, toNano } from '@ton/core';
import {
    econStack, EconStack, GRAM, genName, regNameHash, uriSuffixCell, exitTo, getInt, fmt,
    received, balanceOf, PARTNER_BPS_CEIL, REFERRAL_KOL_BPS_CEIL, REFERRAL_BPS_CEIL, MAX_PARTNERS,
} from './_e17';
import {
    commitBody, commitmentHash, revealBody, signAttestationV2, ATT_PURPOSE,
    setPartnerBody, setReferrerRateBody, setReferralBpsBody, setFirstYearPriceBody,
} from '../../../wrappers/EmojiRegistrarV4';

const FLOOR_67 = 375_000_000n;   // 0.375 GRAM — the cheapest tier price the admin may set

async function buy(s: EconStack, p: {
    payer: any; name: string; units: number; years: number; owner?: Address;
    referrer?: Address | null; salt: bigint; extra?: bigint;
}) {
    const h = regNameHash(p.name);
    const cmt = commitmentHash(h, p.salt, p.payer.address);
    await p.payer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cmt) });
    s.bc.now = (s.bc.now as number) + 61;
    const price = await getInt(s.bc, s.registrar, 'priceRegister', [BigInt(p.units), BigInt(p.years)]);
    const ops = await getInt(s.bc, s.registrar, 'registerOpsBudget', [BigInt(Buffer.byteLength(p.name, 'utf8'))]);
    const until = (s.bc.now as number) + 1800;
    const sig = signAttestationV2(h, p.units, uriSuffixCell(p.name), s.signer.secretKey, until,
                                  s.registrar, p.payer.address, 0n, ATT_PURPOSE.reveal);
    const pay = price + ops + (p.extra ?? 0n);
    const before = await balanceOf(s.bc, s.registrar);
    const r = await p.payer.send({ to: s.registrar, value: pay, body: revealBody({
        nameHash: h, salt: p.salt, emojiCount: p.units, numYears: p.years, sigValidUntil: until,
        newOwner: p.owner ?? p.payer.address, referrer: p.referrer ?? null,
        name: p.name, content: uriSuffixCell(p.name), signature: sig }) });
    const after = await balanceOf(s.bc, s.registrar);
    return { r, h, price, ops, pay, regDelta: after - before };
}

describe('E — fee split and referral gaming', () => {

    it('E1 self-referral is IGNORED, not refused — the buyer silently pays full price', async () => {
        const s = await econStack({ referralBps: 500 });
        const alice = await s.bc.treasury('alice', { balance: toNano('100000') });
        // referrer == payer == newOwner
        const a = await buy(s, { payer: alice, name: genName(1, 2), units: 2, years: 1,
                                 referrer: alice.address, salt: 1n });
        console.log('referrer == buyer == payer -> exit', exitTo(a.r, s.registrar));
        expect(exitTo(a.r, s.registrar)).toBe(0);
        console.log('  registrar kept', fmt(a.regDelta), 'of a', fmt(a.price), 'GRAM fee (+ ops)');
        const paidToAlice = received(a.r, alice.address);
        console.log('  paid back to alice:', fmt(paidToAlice), '(refundExcess only, no referral)');
        // the whole fee stayed: no 5% went anywhere
        expect(a.regDelta).toBeGreaterThan(a.price - GRAM('0.1'));

        // now with a THIRD wallet as referrer — the same person, one more address
        const shill = await s.bc.treasury('shill');
        const b = await buy(s, { payer: alice, name: genName(2, 2), units: 2, years: 1,
                                 referrer: shill.address, salt: 2n });
        expect(exitTo(b.r, s.registrar)).toBe(0);
        const cut = received(b.r, shill.address);
        console.log('referrer == a third wallet the buyer also owns -> referral paid', fmt(cut), 'GRAM');
        expect(cut).toBe(b.price * 500n / 10000n);
        console.log('  registrar kept', fmt(b.regDelta), 'vs', fmt(a.regDelta), 'in the self-referral case');
        console.log(`  => the R7-13 guard (referrer != newOwner && referrer != payer) is a TWO-WALLET guard.`);
        console.log('     Three wallets defeat it for the cost of one deployment (~0.01 GRAM),');
        console.log('     making the public referral rate a STANDING DISCOUNT on the list price,');
        console.log('     available to anyone, on every registration, forever.');
        console.log(`     Discount at the shipping 500 bps: ${fmt(b.price * 500n / 10000n)} GRAM on a ${fmt(b.price)} GRAM name.`);
    });

    it('E2 referrer == partner double-dips: both cuts are computed off the same gross fee', async () => {
        const s = await econStack({ referralBps: 500 });
        const dual = await s.bc.treasury('dual');
        const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
        // same address is a 30% partner AND a 33% KOL referrer
        expect(exitTo(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setPartnerBody(dual.address, PARTNER_BPS_CEIL) }), s.registrar)).toBe(0);
        expect(exitTo(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setReferrerRateBody(dual.address, REFERRAL_KOL_BPS_CEIL) }), s.registrar)).toBe(0);

        const b = await buy(s, { payer: buyer, name: genName(3, 2), units: 2, years: 1,
                                 referrer: dual.address, salt: 3n });
        expect(exitTo(b.r, s.registrar)).toBe(0);
        const got = received(b.r, dual.address);
        const expected = b.price * BigInt(PARTNER_BPS_CEIL) / 10000n + b.price * BigInt(REFERRAL_KOL_BPS_CEIL) / 10000n;
        console.log('one address, both roles: received', fmt(got), 'of a', fmt(b.price), 'GRAM fee');
        console.log('  = partner', fmt(b.price * 3000n / 10000n), '+ referral', fmt(b.price * 3300n / 10000n));
        console.log('  =', (Number(got) * 100 / Number(b.price)).toFixed(2), '% of the gross fee to ONE party');
        expect(got).toBe(expected);
        console.log('  registrar net on the sale:', fmt(b.regDelta));
        expect(b.regDelta).toBeGreaterThan(0n);
    });

    it('E3 THE ADVERSARIAL MAXIMUM: 4 partners at the combined cap + a KOL referrer', async () => {
        const s = await econStack({ referralBps: 500 });
        const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
        const ps: any[] = [];
        for (let i = 0; i < MAX_PARTNERS; i++) ps.push(await s.bc.treasury('p' + i));
        // 4 partners, 750 bps each = 3000 combined (the ceiling)
        for (const p of ps) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                           body: setPartnerBody(p.address, PARTNER_BPS_CEIL / MAX_PARTNERS) });
            expect(exitTo(r, s.registrar)).toBe(0);
        }
        // a fifth partner must be refused
        const p5 = await s.bc.treasury('p5');
        console.log('5th partner ->', exitTo(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setPartnerBody(p5.address, 1) }), s.registrar), '(445 ERR_TOO_MANY_PARTNERS)');
        // and pushing one over the combined cap must be refused
        console.log('raise p0 to 2000 bps (total 4250) ->', exitTo(await s.admin.send({ to: s.registrar,
            value: GRAM('0.1'), body: setPartnerBody(ps[0].address, 2000) }), s.registrar), '(441)');

        const kol = await s.bc.treasury('kol');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                             body: setReferrerRateBody(kol.address, REFERRAL_KOL_BPS_CEIL) });

        const b = await buy(s, { payer: buyer, name: genName(4, 2), units: 2, years: 1,
                                 referrer: kol.address, salt: 4n });
        expect(exitTo(b.r, s.registrar)).toBe(0);
        let out = received(b.r, kol.address);
        for (const p of ps) out += received(b.r, p.address);
        console.log('gross fee', fmt(b.price), '-> paid out', fmt(out),
                    `(${(Number(out) * 100 / Number(b.price)).toFixed(2)}%)`);
        console.log('  registrar balance delta on the sale:', fmt(b.regDelta));
        expect(out).toBe(b.price * 6300n / 10000n);
        expect(out).toBeLessThan(b.price);
        console.log('  sum(shares) <= price: PASS (6300/10000 by construction: 3000 + 3300)');
    });

    it('E4 THE TIER FLOOR + THE LONGEST NAME: is the registrar still net-positive?', async () => {
        // The adversarial worst case named in the R13-1 comment: tier price at its
        // hard floor, 4 partners at 30%, a KOL referrer at 33%, longest legal name.
        const s = await econStack({ referralBps: 500 });
        const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
        const ps: any[] = [];
        for (let i = 0; i < MAX_PARTNERS; i++) {
            ps.push(await s.bc.treasury('p' + i));
            await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                 body: setPartnerBody(ps[i].address, PARTNER_BPS_CEIL / MAX_PARTNERS) });
        }
        const kol = await s.bc.treasury('kol');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                             body: setReferrerRateBody(kol.address, REFERRAL_KOL_BPS_CEIL) });
        // tier 7 to its FLOOR
        const rP = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                        body: setFirstYearPriceBody(7, FLOOR_67) });
        expect(exitTo(rP, s.registrar)).toBe(0);
        // one nanoton under the floor must be refused
        console.log('SetFirstYearPrice(7, FLOOR-1) ->', exitTo(await s.admin.send({ to: s.registrar,
            value: GRAM('0.1'), body: setFirstYearPriceBody(7, FLOOR_67 - 1n) }), s.registrar), '(410)');

        const name = genName(5, 7);
        const bytes = Buffer.byteLength(name, 'utf8');
        const b = await buy(s, { payer: buyer, name, units: 7, years: 1, referrer: kol.address, salt: 5n });
        expect(exitTo(b.r, s.registrar)).toBe(0);
        let out = received(b.r, kol.address);
        for (const p of ps) out += received(b.r, p.address);
        console.log(`tier-7 name, ${bytes} bytes, price ${fmt(b.price)} GRAM, ops quote ${fmt(b.ops)} GRAM`);
        console.log('  paid to partners+referrer:', fmt(out), `(${(Number(out) * 100 / Number(b.price)).toFixed(2)}%)`);
        console.log('  buyer paid', fmt(b.pay), '; REGISTRAR BALANCE DELTA =', fmt(b.regDelta));
        console.log('  fee retained by the project (gross of gas) =', fmt(b.price - out));
        expect(out).toBeLessThanOrEqual(b.price);
        if (b.regDelta <= 0n) console.log('  *** NET-NEGATIVE REGISTRATION ***');
        expect(b.regDelta).toBeGreaterThan(0n);
    });

    it('E5 ...and at the SAME floor with the maximum term (5 years) — the annuity is NOT floorable', async () => {
        // registerCost = firstYearPrice + (years-1)*renewYearPrice, and renewYearPrice
        // is a hard-coded CONSTANT with no setter. Show which half the admin controls.
        const s = await econStack();
        const rows = ['| tier | floor 1y | default 1y | ceil 1y | renew/yr (immutable) | floor 5y | ceil 5y |', '|---|---|---|---|---|---|---|'];
        const bounds: Record<number, [bigint, bigint]> = {
            2: [5_000_000_000n, 80_000_000_000n], 3: [3_750_000_000n, 60_000_000_000n],
            4: [1_250_000_000n, 20_000_000_000n], 5: [750_000_000n, 12_000_000_000n],
            7: [375_000_000n, 6_000_000_000n],
        };
        for (const t of [2, 3, 4, 5, 7]) {
            const def1 = await getInt(s.bc, s.registrar, 'priceRegister', [BigInt(t), 1n]);
            const def5 = await getInt(s.bc, s.registrar, 'priceRegister', [BigInt(t), 5n]);
            const renew = await getInt(s.bc, s.registrar, 'priceRenew', [BigInt(t), 1n]);
            const [f, c] = bounds[t];
            rows.push(`| ${t} | ${fmt(f)} | ${fmt(def1)} | ${fmt(c)} | ${fmt(renew)} | ${fmt(f + 4n * renew)} | ${fmt(c + 4n * renew)} |`);
        }
        console.log('\n' + rows.join('\n'));
        const r1 = await getInt(s.bc, s.registrar, 'priceRenew', [1n, 1n]);
        console.log('\nsingles renew at', fmt(r1), 'GRAM/yr — hard-coded RENEW_1, no setter, no bound op.');
        console.log('=> the admin can move first-year prices 4x/0.25x instantly but can NEVER move a renewal.');
        console.log('   The recurring-revenue side of the model is frozen at deploy for the life of the contract.');
        expect(r1).toBe(50_000_000_000n);
    });

    it('E6 PRICE MOVES ARE INSTANT — there is no timelock on any price op', async () => {
        const s = await econStack();
        const t0 = s.bc.now as number;
        const lock = await getInt(s.bc, s.registrar, 'adminTimelock');
        console.log('adminTimelock =', lock.toString(), 's (gates handover + signer rotation only)');
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                       body: setFirstYearPriceBody(2, 80_000_000_000n) });
        console.log('SetFirstYearPrice(2, CEIL) in the same second ->', exitTo(r, s.registrar));
        expect(exitTo(r, s.registrar)).toBe(0);
        expect(s.bc.now).toBe(t0);
        const p = await getInt(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
        console.log('  tier-2 first-year price moved 20 ->', fmt(p), 'GRAM with zero notice (4x, the CEIL).');
        console.log('  Same for SetPermanentPrice (250..4000 GRAM), SetReferralBps, SetPartner,');
        console.log('  SetReferrerRate and SetCommitTiming: all instant, all admin-only.');
        console.log('  => a user cannot front-run a raise, because there is no announcement to see;');
        console.log('     but neither can a user rely on a quote surviving the block they read it in.');
        console.log('     The front end MUST re-read priceRegister() inside the reveal, or a buyer');
        console.log('     with a stale quote gets 406 (refunded — so the failure mode is benign).');
    });

    it('E7 the user-side extraction: lock 5 years at the OLD price one block before a raise', async () => {
        const s = await econStack();
        const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
        const cheap = await getInt(s.bc, s.registrar, 'priceRegister', [2n, 5n]);
        // buy at the default
        const b = await buy(s, { payer: buyer, name: genName(6, 2), units: 2, years: 5, salt: 6n });
        expect(exitTo(b.r, s.registrar)).toBe(0);
        // admin now raises to the ceiling
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setFirstYearPriceBody(2, 80_000_000_000n) });
        const dear = await getInt(s.bc, s.registrar, 'priceRegister', [2n, 5n]);
        console.log('5-year lock-in before the raise:', fmt(cheap), 'GRAM; after:', fmt(dear), 'GRAM');
        console.log('  value captured by one block of timing =', fmt(dear - cheap), 'GRAM per name');
        // ...and the renewal price is untouched by the raise
        const renewAfter = await getInt(s.bc, s.registrar, 'priceRenew', [2n, 5n]);
        console.log('  BUT the 5-year RENEWAL is', fmt(renewAfter), 'GRAM before and after — unchanged,');
        console.log('  because renewYearPrice is a constant. So the raise only prices FIRST-YEAR');
        console.log('  issuance, and a holder who renews forever never pays it again.');
        console.log('  => MAX_TOTAL_TERM = 10 years bounds the pre-buy; the real hedge is renewal,');
        console.log('     which is already free of admin risk.');
        expect(dear).toBeGreaterThan(cheap);
        expect(renewAfter).toBe(await getInt(s.bc, s.registrar, 'priceRenew', [2n, 5n]));
    });

    it('E8 the referral cut comes OUT of the fee, never out of the ops budget or the escrow', async () => {
        const s = await econStack({ referralBps: REFERRAL_BPS_CEIL });
        const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
        const ref = await s.bc.treasury('ref');
        const escrowBefore = await getInt(s.bc, s.registrar, 'totalEscrowedBids');
        const b = await buy(s, { payer: buyer, name: genName(7, 2), units: 2, years: 1,
                                 referrer: ref.address, salt: 7n, extra: GRAM('5') });
        expect(exitTo(b.r, s.registrar)).toBe(0);
        const cut = received(b.r, ref.address);
        const back = received(b.r, buyer.address);
        console.log('paid', fmt(b.pay), '= price', fmt(b.price), '+ ops', fmt(b.ops), '+ 5 excess');
        console.log('  referral (20%)  =', fmt(cut));
        console.log('  excess refunded =', fmt(back));
        console.log('  registrar delta =', fmt(b.regDelta));
        expect(cut).toBe(b.price * BigInt(REFERRAL_BPS_CEIL) / 10000n);
        // excess must be exactly what the buyer overpaid, independent of the referral
        expect(back).toBeGreaterThan(GRAM('4.9'));
        expect(back).toBeLessThanOrEqual(GRAM('5'));
        expect(await getInt(s.bc, s.registrar, 'totalEscrowedBids')).toBe(escrowBefore);
        console.log('  => refundExcess nets referral and partner out of BOTH sides, so they cancel:');
        console.log('     excess == paid - ops - cost exactly. No escrow was touched.');
    });

    it('E9 a masterchain referrer earns nothing and the buyer is NOT told', async () => {
        const s = await econStack({ referralBps: 500 });
        const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
        const mc = new Address(-1, Buffer.alloc(32, 9));
        const b = await buy(s, { payer: buyer, name: genName(8, 2), units: 2, years: 1,
                                 referrer: mc, salt: 8n });
        console.log('masterchain referrer -> exit', exitTo(b.r, s.registrar),
                    ', referrer paid', fmt(received(b.r, mc)));
        expect(exitTo(b.r, s.registrar)).toBe(0);
        expect(received(b.r, mc)).toBe(0n);
        console.log('  the sale COMPLETES at full price. Same silent-ignore shape as self-referral.');
        console.log('  (F-11 is the right decision; the missing half is telling anyone it happened.)');
    });
});
