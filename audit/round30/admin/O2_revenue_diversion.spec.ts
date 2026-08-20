/**
 * R30/O2 — THE LEVERS `LockPrices` DELIBERATELY DOES NOT COVER.
 *
 * PriceConfig.pricesLocked's own comment: "Referral and partner rates are
 * deliberately NOT covered — those are revenue-share configuration, not a price
 * a user pays, and freezing them would break future partner deals."
 *
 * That is a defensible product decision and it is also the widest standing lever
 * a stolen admin key keeps after every one-way lock has been pulled. This spec
 * measures how much of a registration fee it can redirect, in one block, with
 * prices, imports, the policy and the collection handover all locked.
 */
import { describe, it, expect } from 'vitest';
import { Address, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, attest, sigUntil, wireCollection, registerOps, exitOf,
} from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash, revealBody,
    setPartnerBody, setReferrerRateBody, setReferralBpsBody, lockPricesBody,
    lockImportsBody, setNormalizationPolicyBody, lockNormalizationPolicyBody,
    adminMintBody, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { lockHandoverBody } from '../../../wrappers/EmojiNft';
import { policyHash } from '../../../wrappers/normalization';

const log = (s = '') => console.log('  ' + s);
const g = (n: bigint) => (Number(n) / 1e9).toFixed(6);

async function register(s: Stack, buyer: SandboxContract<TreasuryContract>, name: string,
                        salt: bigint, referrer?: Address, pol: bigint = 0n) {
    const h = regNameHash(name), content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now = (s.bc.now ?? 0) + 120;
    const ops = await registerOps(s.bc, s.registrar, name);
    const cost = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const until = sigUntil(s.bc);
    const res = await buyer.send({ to: s.registrar, value: cost + ops + GRAM('0.3'),
        body: revealBody({ nameHash: h, salt, newOwner: buyer.address, referrer: referrer ?? null,
            rawName: nameCell(name), emojiCount: 2, numYears: 1, content, sigValidUntil: until,
            signature: attest(h, 2, content, s.signer.secretKey, until, s.registrar,
                              buyer.address, pol, ATT_PURPOSE.reveal) }) });
    return { h, res, cost };
}

describe('R30/O2 — revenue diversion after every lock is pulled', () => {
    it('O2-1 with prices, imports, policy and handover ALL locked, a stolen admin key '
     + 'still redirects up to (partner 30% + referrer 33%) of every fee', async () => {
        const s = await deployStack({ withResolver: false });
        await wireCollection(s);
        const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
        const thief = await s.bc.treasury('thief', { balance: toNano('1') });
        const kol = await s.bc.treasury('kol', { balance: toNano('1') });

        // Everything the runbook says to lock, locked.
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: setNormalizationPolicyBody(policyHash()) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: lockNormalizationPolicyBody() });
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: lockHandoverBody() });
        // (LockImports needs totalNames > 0, so do one honest registration first.)
        const base = await register(s, buyer, '\u{1F680}\u{1F319}', 1n, undefined, policyHash());
        log(`baseline registration exit ${exitOf(base.res, s.registrar)}, totalNames=`
          + `${(await s.bc.runGetMethod(s.registrar, 'totalNames')).stackReader.readNumber()}`);
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: lockImportsBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: lockPricesBody() });
        const locks = await Promise.all(['pricesLocked', 'importsLocked'].map(async m =>
            (await s.bc.runGetMethod(s.registrar, m)).stackReader.readBoolean()));
        const pol = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy');
        pol.stackReader.readBigNumber();
        log(`locks: prices=${locks[0]} imports=${locks[1]} policy=${pol.stackReader.readBoolean()} `
          + `collectionHandover=true`);

        // BASELINE: how much of a 20 GRAM fee reaches the treasury today.
        const t0 = await s.bc.getContract(s.registrar);
        const b1 = await register(s, buyer, '\u{1F41F}\u{1F420}', 2n, undefined, policyHash());
        const t1 = await s.bc.getContract(s.registrar);
        log('');
        log(`clean registration: fee ${g(b1.cost)}, registrar balance +${g(t1.balance - t0.balance)}`);

        // THE THEFT: two instant, un-timelocked, un-lockable admin messages.
        const sp = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: setPartnerBody(thief.address, 3000) });           // PARTNER_BPS_CEIL
        const sr = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: setReferrerRateBody(kol.address, 3300) });        // REFERRAL_KOL_BPS_CEIL
        log(`SetPartner(30%)      exit ${exitOf(sp, s.registrar)}`);
        log(`SetReferrerRate(33%) exit ${exitOf(sr, s.registrar)}`);
        const share = await s.bc.runGetMethod(s.registrar, 'partnerShare');
        log(`partnerShare()       ${share.stackReader.readNumber()} / ${share.stackReader.readNumber()}`);

        const thief0 = await thief.getBalance(), kol0 = await kol.getBalance();
        const t2 = await s.bc.getContract(s.registrar);
        const b2 = await register(s, buyer, '\u{1F41B}\u{1F41C}', 3n, kol.address, policyHash());
        const t3 = await s.bc.getContract(s.registrar);
        const thief1 = await thief.getBalance(), kol1 = await kol.getBalance();
        log('');
        log(`poisoned registration: fee ${g(b2.cost)}`);
        log(`  -> partner  ${g(thief1 - thief0)}   (${((Number(thief1 - thief0) / Number(b2.cost)) * 100).toFixed(1)}% of the fee)`);
        log(`  -> referrer ${g(kol1 - kol0)}   (${((Number(kol1 - kol0) / Number(b2.cost)) * 100).toFixed(1)}%)`);
        log(`  -> registrar balance +${g(t3.balance - t2.balance)}`);
        const diverted = (thief1 - thief0) + (kol1 - kol0);
        log(`  TOTAL DIVERTED ${g(diverted)} of ${g(b2.cost)} = `
          + `${((Number(diverted) / Number(b2.cost)) * 100).toFixed(1)}%`);
        expect(diverted).toBeGreaterThan(b2.cost / 2n);

        // and the ceilings are real — 1 bp over each is refused.
        const over1 = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: setPartnerBody(thief.address, 3001) });
        const over2 = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: setReferrerRateBody(kol.address, 3301) });
        const over3 = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: setReferralBpsBody(2001) });
        log('');
        log(`SetPartner(30.01%)      exit ${exitOf(over1, s.registrar)} (441)`);
        log(`SetReferrerRate(33.01%) exit ${exitOf(over2, s.registrar)} (424)`);
        log(`SetReferralBps(20.01%)  exit ${exitOf(over3, s.registrar)} (423)`);
        expect(exitOf(over1, s.registrar)).toBe(441);
        expect(exitOf(over2, s.registrar)).toBe(424);
        expect(exitOf(over3, s.registrar)).toBe(423);
        log('');
        log('ALERT: partnerShare() and referrerRate() have no lock and no timelock.');
        log('Poll both; any delta is a P1.');
    });

    it('O2-2 AdminMint is FREE issuance — the attestation is the only gate, and the '
     + 'public signer endpoint will sign purpose 3 for anyone who names the admin', async () => {
        const s = await deployStack({ withResolver: false });
        await wireCollection(s);
        const thief = await s.bc.treasury('thief', { balance: toNano('100000') });
        const NAME = '\u{1F984}';   // a single — auction-only for the public
        const h = regNameHash(NAME), content = uriSuffixCell(NAME);
        const until = sigUntil(s.bc);
        const sig = attest(h, 1, content, s.signer.secretKey, until, s.registrar,
                           s.admin.address, 0n, ATT_PURPOSE.adminMint);
        const b0 = await s.admin.getBalance();
        const res = await s.admin.send({ to: s.registrar, value: GRAM('1.2'),
            body: adminMintBody({ nameHash: h, owner: thief.address, emojiCount: 1, numYears: 0,
                                  content, rawName: nameCell(NAME), sigValidUntil: until, signature: sig }) });
        const b1 = await s.admin.getBalance();
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        const perm = (await s.bc.runGetMethod(s.registrar, 'isPermanent',
            [{ type: 'int', value: h } as any])).stackReader.readBoolean();
        log(`AdminMint of a PERMANENT single: exit ${exitOf(res, s.registrar)}`);
        log(`cost to the admin: ${g(b0 - b1)}  (the auction reserve for a single is 150 GRAM)`);
        log(`owner=${owner?.toString().slice(0, 12)}…  isPermanent=${perm}`);
        expect(owner!.equals(thief.address)).toBe(true);
        expect(perm).toBe(true);
        log('');
        log('The ONLY thing between a stolen admin key and the whole unsold namespace');
        log('is an attestation with purpose = ATT_PURPOSE.adminMint (3), and the');
        log('signer service signs purposes 1..4 for any caller (src/attest.ts:569).');
        log('A permanent single is never re-issuable, so this is irreversible.');
    });
});
