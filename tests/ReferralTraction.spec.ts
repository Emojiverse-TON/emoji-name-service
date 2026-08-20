// Registrar v3 — referral/affiliate payouts + traction counters + version/metadata.
// Proves: referral share paid from the fee (not on top), bounded by ceiling,
// self-referral blocked, counters/revenue accrue, balance never drained.

import { describe, it, expect, beforeEach } from 'vitest';
// R14B1-16: this suite builds its own chain, so it must quote its own clock.
import { sigUntil } from './_fixture';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, beginCell, toNano, contractAddress } from '@ton/core';
function beginCellAddr(a: Address): Cell { return beginCell().storeAddress(a).endCell(); }
import { runTolkCompiler } from '@ton/tolk-js';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    regNameHash, uriSuffixCell, DEFAULT_PRICES,     DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK,
    registrarV2StorageCell, signAttestationV2, RegistrarV2Config,
    commitmentHash, commitBody, revealBody, renewV2Body, setReferralBpsBody, setPartnerBody, removePartnerBody,
    setReferrerRateBody, removeReferrerRateBody } from '../wrappers/EmojiRegistrarV4';

const ROOT = path.resolve(__dirname, '..');
async function compile(entry: string): Promise<Cell> {
    const r = await runTolkCompiler({ entrypointFileName: entry,
        fsReadCallback: (p: string) => fs.readFileSync(path.join(ROOT, 'contracts', path.basename(p)), 'utf-8') });
    if (r.status === 'error') throw new Error(r.message);
    return Cell.fromBoc(Buffer.from(r.codeBoc64, 'base64'))[0];
}
function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
}
function exitTo(res: any, to: Address): number | undefined {
    const txs = txsTo(res, to); if (!txs.length) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}
function totalValueTo(res: any, to: Address): bigint {
    return txsTo(res, to).reduce((sum: bigint, t: any) => {
        const v = t.inMessage?.info?.value?.coins ?? 0n; return sum + v;
    }, 0n);
}

describe('Registrar v3 — referrals + traction + metadata', () => {
    let regCode: Cell;
    let bc: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let buyer: SandboxContract<TreasuryContract>;
    let referrer: SandboxContract<TreasuryContract>;
    let signer: KeyPair;
    let regAddr: Address;
    const NOW = 1_800_000_000;

    beforeEach(async () => {
        regCode = regCode ?? await compile('emoji_registrar_v4.tolk');
        bc = await Blockchain.create();
        bc.now = NOW;
        admin = await bc.treasury('admin');
        buyer = await bc.treasury('buyer');
        referrer = await bc.treasury('referrer');
        signer = keyPairFromSeed(randomBytes(32));
        const cfg: RegistrarV2Config = {
            admin: admin.address,
            config: { feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                referralBps: 0 },
            resolvers: [], adminTimelock: DEFAULT_ADMIN_TIMELOCK };
        const init = { code: regCode, data: registrarV2StorageCell(cfg) };
        regAddr = contractAddress(0, init);
        await admin.send({ to: regAddr, value: toNano('1'), init, bounce: false });
    });

    async function register(name: string, count: number, who: SandboxContract<TreasuryContract>, salt: bigint, refAddr: Address | null, value: bigint) {
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(h, count, content, signer.secretKey, sigUntil(bc), regAddr, who.address);
        await who.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
        bc.now = (bc.now ?? NOW) + 61;
        const res = await who.send({ to: regAddr, value,
            body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: 1, newOwner: who.address, referrer: refAddr, name, content, signature: sig }) });
        return { h, res };
    }
    const traction = async () => {
        const r = await bc.runGetMethod(regAddr, 'traction', []);
        const st = r.stackReader;
        return { revenue: st.readBigNumber(), names: Number(st.readBigNumber()), regs: Number(st.readBigNumber()), renewals: Number(st.readBigNumber()) };
    };

    // --- default referral rate ---
    it('V0. a default deploy launches at 5% referral (500 bps)', async () => {
        const cfg: RegistrarV2Config = {
            admin: admin.address,
            config: { feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE },   // referralBps omitted -> default
            resolvers: [], adminTimelock: DEFAULT_ADMIN_TIMELOCK };
        const init = { code: regCode, data: registrarV2StorageCell(cfg) };
        const addr = contractAddress(0, init);
        await admin.send({ to: addr, value: toNano('1'), init, bounce: false });
        const bps = Number((await bc.runGetMethod(addr, 'referralBps', [])).stackReader.readBigNumber());
        expect(bps).toBe(500);
    });

    // --- version + metadata ---
    it('V1. version() and contractInfo() are self-describing', async () => {
        expect(Number((await bc.runGetMethod(regAddr, 'version', [])).stackReader.readBigNumber())).toBe(4);
        const info = (await bc.runGetMethod(regAddr, 'contractInfo', [])).stackReader;
        expect(Number(info.readBigNumber())).toBe(4);   // version
        expect(Number(info.readBigNumber())).toBe(0);   // totalNames
        expect(Number(info.readBigNumber())).toBe(0);   // registrations
        expect(Number(info.readBigNumber())).toBe(0);   // renewals
        expect(Number(info.readBigNumber())).toBe(0);   // referralBps
        expect(Number(info.readBigNumber())).toBe(DEFAULT_ADMIN_TIMELOCK); // timelock
        expect(Number(info.readBigNumber())).toBe(7);   // maxEmojiCount (fixed, no setter)
    });

    // --- traction counters ---
    it('V2. registrations + renewals accrue revenue and counts', async () => {
        await register('🌈✨', 2, buyer, 1n, null, toNano('25'));
        let t = await traction();
        expect(t.regs).toBe(1);
        expect(t.names).toBe(1);
        expect(t.revenue).toBe(20_000_000_000n);  // 2-emoji first year = 6 GRAM (no referral)

        // renew +1y -> +3 GRAM, renewals++
        const rn = await buyer.send({ to: regAddr, value: toNano('25'), body: renewV2Body({ nameHash: regNameHash('🌈✨'), numYears: 1 }) });
        expect(exitTo(rn, regAddr)).toBe(0);
        t = await traction();
        expect(t.renewals).toBe(1);
        expect(t.revenue).toBe(30_000_000_000n);  // 20 buy + 10 renew
    });

    // --- referral OFF by default ---
    it('V3. referral share is 0 by default: referrer gets nothing', async () => {
        const { res } = await register('🎯🎪', 2, buyer, 2n, referrer.address, toNano('25'));
        expect(exitTo(res, regAddr)).toBe(0);
        expect(totalValueTo(res, referrer.address)).toBe(0n);
    });

    // --- referral ON: paid from the fee ---
    it('V4. with referralBps set, referrer receives the bounded share from the fee', async () => {
        // admin sets 10% (1000 bps)
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(1000) });
        const { res } = await register('💎💎', 2, buyer, 3n, referrer.address, toNano('25'));
        expect(exitTo(res, regAddr)).toBe(0);
        // 10% of 6 GRAM = 0.6 GRAM to referrer (minus tiny forwarding gas)
        const got = totalValueTo(res, referrer.address);
        expect(got > 1_999_000_000n && got <= 2_000_000_000n).toBe(true);
        // net revenue retained = 6 - 0.6 = 5.4 GRAM
        const t = await traction();
        expect(t.revenue).toBe(18_000_000_000n);   // 20 fee - 10% referral
    });

    // --- self-referral blocked ---
    it('V5. buyer cannot self-refer (referrer == newOwner ignored)', async () => {
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(1000) });
        // buyer sets themselves as referrer
        const { res } = await register('🍀🍀', 2, buyer, 4n, buyer.address, toNano('25'));
        expect(exitTo(res, regAddr)).toBe(0);
        // no self-payment beyond normal excess refund; revenue full 6 GRAM
        const t = await traction();
        expect(t.revenue).toBe(20_000_000_000n);
    });

    // --- referral bounded ---
    it('V6. referralBps above ceiling (20%) is rejected', async () => {
        const bad = await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(2001) });
        expect(exitTo(bad, regAddr)).toBe(423); // ERR_BAD_REFERRAL_BPS
        const ok = await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(2000) });
        expect(exitTo(ok, regAddr)).toBe(0);
    });

    // --- non-admin cannot set referral ---
    it('V7. non-admin cannot set referralBps', async () => {
        const r = await buyer.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(500) });
        expect(exitTo(r, regAddr)).toBe(401);
    });

    // --- balance guard with referral active ---
    it('V8. registrar balance never shrinks even with referral payouts', async () => {
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(2000) }); // max 20%
        const balBefore = (await bc.getContract(regAddr)).balance;
        await register('🎨🎨', 2, buyer, 5n, referrer.address, toNano('25'));
        await register('🎭🎭', 2, buyer, 6n, referrer.address, toNano('25'));
        const balAfter = (await bc.getContract(regAddr)).balance;
        expect(balAfter >= balBefore).toBe(true);
    });

    // --- KOL per-address override ---
    it('V9. admin sets a KOL override; that referrer earns the custom rate, others still 5%', async () => {
        // default deploy is 5% via the beforeEach? no — beforeEach sets referralBps: 0.
        // set public rate to 5% first
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(500) });
        // grant referrer a 20% KOL rate
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferrerRateBody(referrer.address, 2000) });
        // verify effective rate getter
        const kolRate = Number((await bc.runGetMethod(regAddr, 'referrerRate', [{ type: 'slice', cell: beginCellAddr(referrer.address) }])).stackReader.readBigNumber());
        expect(kolRate).toBe(2000);

        // KOL referral pays 20% of 6 GRAM = 1.2 GRAM
        const { res } = await register('🌟🌟', 2, buyer, 20n, referrer.address, toNano('25'));
        const got = totalValueTo(res, referrer.address);
        expect(got > 3_999_000_000n && got <= 4_000_000_000n).toBe(true);
    });

    it('V10. KOL override capped at 33%; above is rejected, at-cap accepted', async () => {
        const bad = await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferrerRateBody(referrer.address, 3301) });
        expect(exitTo(bad, regAddr)).toBe(424); // ERR_BAD_KOL_BPS
        const ok = await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferrerRateBody(referrer.address, 3300) });
        expect(exitTo(ok, regAddr)).toBe(0);
        expect(Number((await bc.runGetMethod(regAddr, 'referrerRate', [{ type: 'slice', cell: beginCellAddr(referrer.address) }])).stackReader.readBigNumber())).toBe(3300);
    });

    it('V11. removing a KOL override reverts them to the public rate', async () => {
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(500) });
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferrerRateBody(referrer.address, 3000) });
        expect(Number((await bc.runGetMethod(regAddr, 'referrerRate', [{ type: 'slice', cell: beginCellAddr(referrer.address) }])).stackReader.readBigNumber())).toBe(3000);
        await admin.send({ to: regAddr, value: toNano('0.1'), body: removeReferrerRateBody(referrer.address) });
        // falls back to public 5%
        expect(Number((await bc.runGetMethod(regAddr, 'referrerRate', [{ type: 'slice', cell: beginCellAddr(referrer.address) }])).stackReader.readBigNumber())).toBe(500);
    });

    it('V12. public referrer (no override) still earns exactly 5%', async () => {
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(500) });
        const publicRef = await bc.treasury('publicRef');
        const { res } = await register('🍄🍄', 2, buyer, 21n, publicRef.address, toNano('25'));
        const got = totalValueTo(res, publicRef.address);
        // 5% of 6 GRAM = 0.3 GRAM
        expect(got > 999_000_000n && got <= 1_000_000_000n).toBe(true);
    });

    it('V13. non-admin cannot set a KOL override', async () => {
        const r = await buyer.send({ to: regAddr, value: toNano('0.1'), body: setReferrerRateBody(referrer.address, 3000) });
        expect(exitTo(r, regAddr)).toBe(401);
    });


    // ================= ecosystem partner revenue share ========================
    it('W1. no partners by default', async () => {
        const r = await bc.runGetMethod(regAddr, 'partnerShare', []);
        expect(Number(r.stackReader.readBigNumber())).toBe(0);   // combined bps
        expect(Number(r.stackReader.readBigNumber())).toBe(0);   // count
    });

    it('W2. admin sets a partner share; partner is paid on every registration', async () => {
        const partner = await bc.treasury('tonPartner');
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(partner.address, 1000) }), regAddr)).toBe(0);   // 10%
        const { res } = await register('🤝🤝', 2, buyer, 30n, null, toNano('25'));
        expect(exitTo(res, regAddr)).toBe(0);
        // 10% of the 12 GRAM fee
        expect(totalValueTo(res, partner.address)).toBe(2_000_000_000n);
    });

    it('W3. partner and referrer are BOTH paid, each on the gross fee', async () => {
        const partner = await bc.treasury('tonPartner2');
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(partner.address, 1000) });
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(500) });
        const { res } = await register('🌐🌐', 2, buyer, 31n, referrer.address, toNano('25'));
        expect(totalValueTo(res, partner.address)).toBe(2_000_000_000n);   // 10%
        expect(totalValueTo(res, referrer.address)).toBe(1_000_000_000n);    // 5%
        // project keeps the rest
        const t = await traction();
        expect(t.revenue).toBe(20_000_000_000n - 2_000_000_000n - 1_000_000_000n);
    });

    it('W4. partner share is bounded at 30%; above is rejected', async () => {
        const partner = await bc.treasury('tonPartner3');
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(partner.address, 3001) }), regAddr)).toBe(441);
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(partner.address, 3000) }), regAddr)).toBe(0);
    });

    it('W5. partner shares RENEWAL revenue too (recurring deal)', async () => {
        const partner = await bc.treasury('tonPartner4');
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(partner.address, 1000) });
        await register('♻️♻️', 2, buyer, 32n, null, toNano('25'));
        const rn = await buyer.send({ to: regAddr, value: toNano('25'),
            body: renewV2Body({ nameHash: regNameHash('♻️♻️'), numYears: 1 }) });
        expect(exitTo(rn, regAddr)).toBe(0);
        // 10% of the 3 GRAM renewal, on top of 10% of the 12 GRAM registration
        expect(totalValueTo(rn, partner.address)).toBe(1_000_000_000n);
    });

    it('W6. clearing the partner address disables the share', async () => {
        const partner = await bc.treasury('tonPartner5');
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(partner.address, 1000) });
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(partner.address, 0) });
        const { res } = await register('🔕🔕', 2, buyer, 33n, null, toNano('25'));
        expect(totalValueTo(res, partner.address)).toBe(0n);
    });

    it('W7. non-admin cannot set a partner share', async () => {
        const partner = await bc.treasury('tonPartner6');
        expect(exitTo(await buyer.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(partner.address, 1000) }), regAddr)).toBe(401);
    });

    it('W8. registrar balance still grows with BOTH partner and referral active', async () => {
        const partner = await bc.treasury('tonPartner7');
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(partner.address, 3000) });
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setReferralBpsBody(2000) });
        const before = (await bc.getContract(regAddr)).balance;
        await register('💠💠', 2, buyer, 34n, referrer.address, toNano('25'));
        const after = (await bc.getContract(regAddr)).balance;
        expect(after >= before).toBe(true);   // 30% + 20% = 50% out, 50% retained
    });


    it('W9. MULTIPLE partners are each paid their own share of the same fee', async () => {
        const p1 = await bc.treasury('partnerAlpha');
        const p2 = await bc.treasury('partnerBeta');
        const p3 = await bc.treasury('partnerGamma');
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(p1.address, 1000) }); // 10%
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(p2.address,  500) }); //  5%
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(p3.address,  250) }); // 2.5%
        const share = await bc.runGetMethod(regAddr, 'partnerShare', []);
        expect(Number(share.stackReader.readBigNumber())).toBe(1750);   // combined bps
        expect(Number(share.stackReader.readBigNumber())).toBe(3);      // count

        const { res } = await register('🤝🤝', 2, buyer, 90n, null, toNano('25'));
        expect(exitTo(res, regAddr)).toBe(0);
        const FEE = 20_000_000_000n;
        expect(totalValueTo(res, p1.address)).toBe(FEE * 1000n / 10000n);
        expect(totalValueTo(res, p2.address)).toBe(FEE *  500n / 10000n);
        expect(totalValueTo(res, p3.address)).toBe(FEE *  250n / 10000n);
        // project keeps the remainder
        const t = await traction();
        expect(t.revenue).toBe(FEE - FEE * 1750n / 10000n);
    });

    it('W10. COMBINED share is capped at 30%', async () => {
        const a = await bc.treasury('capA'), b = await bc.treasury('capB');
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(a.address, 2500) });
        // 25% + 10% = 35% exceeds the ceiling
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(b.address, 1000) }), regAddr)).toBe(441);
        // 25% + 5% = exactly 30% is allowed
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(b.address, 500) }), regAddr)).toBe(0);
    });

    it('W10b. at most 4 partners, regardless of how small their shares are', async () => {
        const ts = [] as any[];
        for (const n of ['cnt1','cnt2','cnt3','cnt4']) {
            const t = await bc.treasury(n); ts.push(t);
            expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
                body: setPartnerBody(t.address, 100) }), regAddr)).toBe(0);   // 1% each
        }
        const t5 = await bc.treasury('cnt5');
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(t5.address, 100) }), regAddr)).toBe(445);
        // and an EXISTING partner can still be updated at the cap
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(ts[0].address, 200) }), regAddr)).toBe(0);
    });

    it('W11. removing one partner leaves the others paying normally', async () => {
        const p1 = await bc.treasury('remA'), p2 = await bc.treasury('remB');
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(p1.address, 1000) });
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(p2.address, 1000) });
        await admin.send({ to: regAddr, value: toNano('0.1'), body: removePartnerBody(p1.address) });
        const { res } = await register('🔗🔗', 2, buyer, 91n, null, toNano('25'));
        expect(totalValueTo(res, p1.address)).toBe(0n);
        expect(totalValueTo(res, p2.address)).toBe(20_000_000_000n / 10n);
        expect(Number((await bc.runGetMethod(regAddr, 'partnerBpsOf',
            [{ type: 'slice', cell: beginCell().storeAddress(p1.address).endCell() }])).stackReader.readBigNumber())).toBe(0);
    });

});
