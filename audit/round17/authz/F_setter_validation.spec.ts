// R17/authz F — INPUT VALIDATION ON EVERY ADMIN SETTER, COMPLETED.
//
// Wave-1 found several zero-address gaps (B4/B5/S2/S3). This is the full sweep,
// every setter x {zero, masterchain, out-of-range, equal-to-current, duplicate,
// self-referential} — and the SEMANTIC cases, which is where the interesting
// ones live.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, YEAR, legacyFees, drive, num, g,
    register, wire, NAMES, R, N, V, regNameHash, uriSuffixCell, exitOf,
} from './_authz';

const ZERO = new Address(0, Buffer.alloc(32, 0));
const MC   = (b: number) => new Address(-1, Buffer.alloc(32, b));
const BC   = (b: number) => new Address(0, Buffer.alloc(32, b));

describe('R17-F · admin setter input validation', () => {

    it('F1 registrar setters: the complete grid', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setPartnerBody(BC(0x11), 500) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.addResolverBody(s.resolver) });
        const snap = bc.snapshot();

        const cases: [string, Cell, string][] = [
            // --- addresses ---
            ['SetFeeDestination(ZERO)',       R.setFeeDestinationBody(ZERO), 'zero'],
            ['SetFeeDestination(masterchain)',R.setFeeDestinationBody(MC(1)), 'wc'],
            ['SetNftCollection(ZERO)',        R.setNftCollectionBody(ZERO), 'zero'],
            ['SetNftCollection(masterchain)', R.setNftCollectionBody(MC(2)), 'wc'],
            ['AddResolver(ZERO)',             R.addResolverBody(ZERO), 'zero'],
            ['AddResolver(masterchain)',      R.addResolverBody(MC(3)), 'wc'],
            ['AddResolver(dup existing)',     R.addResolverBody(s.resolver), 'dup'],
            ['RemoveResolver(never added)',   R.removeResolverBody(BC(0x77)), 'absent'],
            ['SetPartner(ZERO,1000)',         R.setPartnerBody(ZERO, 1000), 'zero'],
            ['SetPartner(masterchain,1000)',  R.setPartnerBody(MC(4), 1000), 'wc'],
            ['SetPartner(bps=3001)',          R.setPartnerBody(BC(0x12), 3001), 'range'],
            ['SetPartner(bps=0 on absent)',   R.setPartnerBody(BC(0x13), 0), 'semantic'],
            ['RemovePartner(never added)',    R.removePartnerBody(BC(0x78)), 'absent'],
            ['SetReferrerRate(ZERO,1000)',    R.setReferrerRateBody(ZERO, 1000), 'zero'],
            ['SetReferrerRate(masterchain)',  R.setReferrerRateBody(MC(5), 1000), 'wc'],
            ['SetReferrerRate(bps=9999)',     R.setReferrerRateBody(BC(0x14), 9999), 'range'],
            ['RemoveReferrerRate(absent)',    R.removeReferrerRateBody(BC(0x79)), 'absent'],
            ['InitiateAdminTransfer(ZERO)',   R.initiateAdminTransferBody(ZERO), 'zero'],
            ['InitiateAdminTransfer(mc)',     R.initiateAdminTransferBody(MC(6)), 'wc'],
            ['InitiateAdminTransfer(SELF=admin)', R.initiateAdminTransferBody(s.admin.address), 'semantic'],
            // --- scalars ---
            ['SetFirstYearPrice(tier=1)',     R.setFirstYearPriceBody(1, GRAM('20')), 'range'],
            ['SetFirstYearPrice(tier=8)',     R.setFirstYearPriceBody(8, GRAM('20')), 'range'],
            ['SetFirstYearPrice(2, below floor)', R.setFirstYearPriceBody(2, GRAM('4.99')), 'range'],
            ['SetFirstYearPrice(2, above ceil)',  R.setFirstYearPriceBody(2, GRAM('80.1')), 'range'],
            ['SetFirstYearPrice(2, == current)',  R.setFirstYearPriceBody(2, GRAM('20')), 'noop'],
            ['SetPermanentPrice(249 GRAM)',   R.setPermanentPriceBody(GRAM('249')), 'range'],
            ['SetPermanentPrice(4001 GRAM)',  R.setPermanentPriceBody(GRAM('4001')), 'range'],
            ['SetReferralBps(2001)',          R.setReferralBpsBody(2001), 'range'],
            ['SetAdminTimelock(30d+1)',       R.setAdminTimelockBody(2592001), 'range'],
            ['SetAdminTimelock(0)',           R.setAdminTimelockBody(0), 'range-floor'],
            ['SetCommitTiming(59, 7200)',     R.setCommitTimingBody(59, 7200), 'range'],
            ['SetCommitTiming(3601, 7200)',   R.setCommitTimingBody(3601, 7200), 'range'],
            ['SetCommitTiming(120, 3599)',    R.setCommitTimingBody(120, 3599), 'range'],
            ['SetCommitTiming(120, 604801)',  R.setCommitTimingBody(120, 604801), 'range'],
            ['SetCommitTiming(3599, 3600)',   R.setCommitTimingBody(3599, 3600), 'DERIVED'],
            ['SetNormalizationPolicy(0)',     R.setNormalizationPolicyBody(0n), 'semantic'],
            ['WithdrawFees(to=ZERO)',         R.withdrawFeesBody(GRAM('1'), ZERO), 'zero'],
        ];
        console.log('\n  case                                 | kind        | exit | written');
        console.log('  -------------------------------------+-------------+------+--------');
        const accepted: string[] = [];
        for (const [label, body, kind] of cases) {
            await bc.loadFrom(snap);
            const d = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), body);
            console.log(`  ${label.padEnd(36)} | ${kind.padEnd(11)} | ${String(d.exit).padStart(4)} | ${d.changed}`);
            if (d.exit === 0) accepted.push(`${label} [${kind}]`);
        }
        console.log('\n  ACCEPTED:', accepted);
    }, 600000);

    it('F2 collection + resolver setters', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const snapC = bc.snapshot();
        const colCases: [string, Cell, string][] = [
            ['ChangeAdmin(ZERO)',        N.changeAdminBody(ZERO), 'zero'],
            ['ChangeAdmin(masterchain)', N.changeAdminBody(MC(1)), 'wc'],
            ['SetMinter(ZERO)',          N.setMinterBody(ZERO), 'zero'],
            ['SetMinter(masterchain)',   N.setMinterBody(MC(2)), 'wc'],
            ['SetMinter(== current)',    N.setMinterBody(s.registrar), 'noop'],
            ['SetResolver(ZERO)',        N.setResolverBody(ZERO), 'zero'],
            ['SetResolver(masterchain)', N.setResolverBody(MC(3)), 'wc'],
            ['SetRoyalty(31%)',          N.setRoyaltyBody({ numerator: 31, denominator: 100, destination: s.admin.address }), 'range'],
            ['SetRoyalty(den=0)',        N.setRoyaltyBody({ numerator: 0, denominator: 0, destination: s.admin.address }), 'range'],
            ['SetRoyalty(dest=ZERO)',    N.setRoyaltyBody({ numerator: 10, denominator: 100, destination: ZERO }), 'zero'],
            ['SetRoyalty(dest=masterchain)', N.setRoyaltyBody({ numerator: 10, denominator: 100, destination: MC(4) }), 'wc'],
            ['SetContent(no trailing /)', N.setContentBody(N.offchainContentCell('https://a/c.json'),
                                              beginCell().storeBuffer(Buffer.from('https://a/i')).endCell()), 'shape'],
        ];
        console.log('\n  COLLECTION');
        console.log('  case                             | kind  | exit | written');
        for (const [label, body, kind] of colCases) {
            await bc.loadFrom(snapC);
            let d;
            try { d = await drive(bc, s.admin.address, s.collection, GRAM('0.3'), body); }
            catch (e: any) { console.log(`  ${label.padEnd(32)} | ${kind.padEnd(5)} | WRAPPER REFUSED: ${String(e.message).slice(0, 40)}`); continue; }
            console.log(`  ${label.padEnd(32)} | ${kind.padEnd(5)} | ${String(d.exit).padStart(4)} | ${d.changed}`);
        }
        const resCases: [string, Cell, string][] = [
            ['ChangeAdmin(ZERO)',         V.resolverChangeAdminBody(ZERO), 'zero'],
            ['ChangeAdmin(masterchain)',  V.resolverChangeAdminBody(MC(1)), 'wc'],
            ['SetRegistrar(ZERO)',        V.setResolverRegistrarBody(ZERO), 'zero'],
            ['SetRegistrar(masterchain)', V.setResolverRegistrarBody(MC(2)), 'wc'],
            ['SetRegistrar(== current)',  V.setResolverRegistrarBody(s.registrar), 'noop'],
        ];
        console.log('\n  RESOLVER');
        for (const [label, body, kind] of resCases) {
            await bc.loadFrom(snapC);
            const d = await drive(bc, s.admin.address, s.resolver, GRAM('0.3'), body);
            console.log(`  ${label.padEnd(32)} | ${kind.padEnd(5)} | ${String(d.exit).padStart(4)} | ${d.changed}`);
        }
    }, 600000);

    it('F3 SEMANTIC: a partner can be the fee destination, and a royalty can be paid to nobody', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const partner = await bc.treasury('p1');
        await wire(s);
        // partner == feeDestination: double-dips, silently
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setPartnerBody(partner.address, 3000) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setFeeDestinationBody(partner.address) });
        const pBefore = (await bc.getContract(partner.address)).balance;
        const { h } = await register(s, NAMES.A, 2, alice);
        const pAfter = (await bc.getContract(partner.address)).balance;
        console.log('  partner==feeDestination: partner received', g(pAfter - pBefore), 'on one registration');
        console.log('  registrar freeBalance   ', g(await num(bc, s.registrar, 'freeBalance')));
        expect(pAfter - pBefore).toBeGreaterThan(0n);

        // royalty to the zero address — get_royalty_params publishes it to every marketplace
        const ry = await drive(bc, s.admin.address, s.collection, GRAM('0.3'),
            N.setRoyaltyBody({ numerator: 10, denominator: 100, destination: ZERO }));
        const rp = await bc.runGetMethod(s.collection, 'royalty_params', []);
        rp.stackReader.readBigNumber(); rp.stackReader.readBigNumber();
        const dest = rp.stackReader.readAddress();
        console.log(`  SetRoyalty(dest=addr_none): exit ${ry.exit}; royalty_params now reports ${dest.toString()}`);
    }, 600000);
});
