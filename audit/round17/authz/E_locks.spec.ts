// R17/authz E — THE LOCK AND TIMELOCK LATTICE, ADVERSARIALLY.
//
// R16 verified the lattice one edge at a time. A lattice audit misses three
// things and this spec goes after all three:
//   (i)  ORDER OF OPERATIONS between two independent locks;
//   (ii) a one-way lock pulled in a state that makes the system unusable
//        (TOB-MSIG-1: "governance parameter with no lower bound bricked it");
//   (iii) a governance parameter whose INDIVIDUAL bounds are checked but whose
//        DERIVED quantity is not (TOB-MSIG-3: the guarantee holds only on a
//        subset of parameter values).
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, GRAM, YEAR, legacyFees, drive, sendFrom, num, bal, g, stateHash,
    register, wire, NAMES, R, N, V, regNameHash, uriSuffixCell, attest, ATT_PURPOSE,
    sigUntil, exitOf, exitOrRefusal, registerOps,
} from './_authz';

const TL = 172800;

async function tl(bc: any, reg: Address) {
    const cur = await num(bc, reg, 'adminTimelock');
    const p = await bc.runGetMethod(reg, 'pendingAdminTimelock', []);
    const pv = p.stackReader.readBigNumber(), pa = p.stackReader.readBigNumber();
    return { cur, pending: pv, at: pa };
}

describe('R17-E · lock and timelock lattice', () => {

    it('E1 with a decrease staged, NO other opcode commits it (applyPendingTimelock has one caller)', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setAdminTimelockBody(0) });
        let t = await tl(bc, s.registrar);
        console.log(`  staged: adminTimelock=${t.cur} pending=${t.pending} at=${t.at}`);
        expect(t.pending).toBe(0n);          // effectiveTimelock still reports 48h
        bc.now! += TL + 10;                  // the decrease has MATURED but is not committed
        t = await tl(bc, s.registrar);
        console.log(`  matured (uncommitted): effective adminTimelock=${t.cur} pending=${t.pending}`);
        expect(t.cur).toBe(0n);
        const snap = bc.snapshot();

        const rot = keyPairFromSeed(Buffer.alloc(32, 5));
        const ops: [string, Cell, bigint][] = [
            ['WithdrawFees',   R.withdrawFeesBody(GRAM('1'), s.admin.address), GRAM('0.3')],
            ['UpdateSigner',   R.updateSignerBody(rot.publicKey,
                                   R.signSignerRotation(rot.secretKey, rot.publicKey, s.registrar)), GRAM('0.3')],
            ['CancelSigner',   R.cancelSignerBody(), GRAM('0.3')],
            ['AddResolver',    R.addResolverBody(s.resolver), GRAM('0.3')],
            ['RemoveResolver', R.removeResolverBody(s.resolver), GRAM('0.3')],
            ['SetFirstYearPrice', R.setFirstYearPriceBody(2, GRAM('21')), GRAM('0.3')],
            ['SetFeeDestination', R.setFeeDestinationBody(alice.address), GRAM('0.3')],
            ['SetCommitTiming',   R.setCommitTimingBody(120, 7200), GRAM('0.3')],
            ['InitiateAdminTransfer', R.initiateAdminTransferBody(alice.address), GRAM('0.3')],
            ['CancelAdminTransfer',   R.cancelAdminTransferBody(), GRAM('0.3')],
            ['SetReferralBps',  R.setReferralBpsBody(700), GRAM('0.3')],
            ['SetPartner',      R.setPartnerBody(alice.address, 500), GRAM('0.3')],
            ['RemovePartner',   R.removePartnerBody(alice.address), GRAM('0.3')],
            ['SetReferrerRate', R.setReferrerRateBody(alice.address, 1000), GRAM('0.3')],
            ['RemoveReferrerRate', R.removeReferrerRateBody(alice.address), GRAM('0.3')],
            ['SetPermanentPrice', R.setPermanentPriceBody(GRAM('900')), GRAM('0.3')],
            ['LockPrices',      R.lockPricesBody(), GRAM('0.3')],
            ['LockImports',     R.lockImportsBody(), GRAM('0.3')],
            ['SetNormalizationPolicy', R.setNormalizationPolicyBody(0x99n), GRAM('0.3')],
            ['Commit',          R.commitBody(12345n), GRAM('0.15')],
            ['ApplySigner',     R.applySignerBody(), GRAM('0.3')],
            ['SweepCommitment', R.sweepCommitmentBody(1n), GRAM('0.05')],
            ['PushTerm',        R.pushTermBody(1n), GRAM('0.1')],
            ['AdoptItem',       R.adoptItemBody(1n), GRAM('0.15')],
        ];
        const leaks: string[] = [];
        for (const [name, body, v] of ops) {
            await bc.loadFrom(snap);
            await sendFrom(bc, s.admin.address, s.registrar, v, body);
            const after = await tl(bc, s.registrar);
            const committed = after.at === 0n;    // pendingTimelockAt cleared == committed
            if (committed) leaks.push(`${name} committed the staged decrease`);
        }
        // and the ONE op that may
        await bc.loadFrom(snap);
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setAdminTimelockBody(0));
        const after = await tl(bc, s.registrar);
        console.log(`  SetAdminTimelock(0) after maturity: adminTimelock=${after.cur} pending=${after.pending} at=${after.at}`);
        console.log('  LEAKS from the other 24 ops:', leaks.length ? leaks : 'none');
        expect(leaks).toEqual([]);
    }, 600000);

    it('E2 ordering: the timelock cannot be shortened around a nomination', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const succ = await bc.treasury('succ');
        const snap = bc.snapshot();

        // (a) nominate first, then try to lower
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.initiateAdminTransferBody(succ.address));
        const a = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setAdminTimelockBody(0));
        console.log(`  (a) nominate -> SetAdminTimelock(0): exit ${a.exit} changed=${a.changed}`);
        expect(a.exit).toBe(420);

        // (b) lower first, then nominate: how long until the accept lands?
        await bc.loadFrom(snap);
        const t0 = bc.now!;
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setAdminTimelockBody(0));
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.initiateAdminTransferBody(succ.address));
        let landed = -1;
        for (const dt of [0, TL - 10, TL + 10]) {
            const snap2 = bc.snapshot();
            bc.now = t0 + dt;
            const r = await drive(bc, succ.address, s.registrar, GRAM('0.3'), R.acceptAdminTransferBody());
            console.log(`  (b) accept at t0+${dt}: exit ${r.exit} changed=${r.changed}`);
            if (r.exit === 0 && landed < 0) landed = dt;
            await bc.loadFrom(snap2);
        }
        expect(landed).toBe(TL + 10);
        console.log(`  => a stolen key still needs ${TL}s of publicly visible warning. GOOD.`);

        // (c) cancel-and-restage does not reset the clock in the attacker's favour
        await bc.loadFrom(snap);
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setAdminTimelockBody(3600));
        bc.now! += TL / 2;
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setAdminTimelockBody(1800));
        const c = await tl(bc, s.registrar);
        console.log(`  (c) re-stage a LOWER value mid-flight: effective=${c.cur} pending=${c.pending} at=${c.at}`
            + ` (now=${bc.now})  delta=${Number(c.at) - bc.now!}`);
        expect(Number(c.at) - bc.now!).toBe(TL);      // full window again, not the remainder

        // (d) RAISING clears a staged decrease
        await bc.loadFrom(snap);
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setAdminTimelockBody(0));
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setAdminTimelockBody(TL));
        const d = await tl(bc, s.registrar);
        console.log(`  (d) raise back to 48h: effective=${d.cur} pending=${d.pending} at=${d.at}`);
        expect(d.at).toBe(0n);
    }, 600000);

    it('E3 AcceptAdminTransfer clears every staged slot and resets the clock', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const succ = await bc.treasury('succ');
        const nk = keyPairFromSeed(Buffer.alloc(32, 13));
        // predecessor stages EVERYTHING it can, then hands over
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setAdminTimelockBody(0));
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'),
            R.updateSignerBody(nk.publicKey, R.signSignerRotation(nk.secretKey, nk.publicKey, s.registrar)));
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.initiateAdminTransferBody(succ.address));
        bc.now! += TL + 10;
        const before = await bc.runGetMethod(s.registrar, 'pendingSigner', []);
        console.log('  pendingSigner before accept: 0x' + before.stackReader.readBigNumber().toString(16).slice(0, 12));
        const r = await drive(bc, succ.address, s.registrar, GRAM('0.3'), R.acceptAdminTransferBody());
        expect(r.exit).toBe(0);
        const t = await tl(bc, s.registrar);
        const ps = (await bc.runGetMethod(s.registrar, 'pendingSigner', [])).stackReader.readBigNumber();
        console.log(`  after accept: adminTimelock=${t.cur} (expect ${TL}), pendingTimelockAt=${t.at}, pendingSigner=${ps}`);
        expect(t.cur).toBe(BigInt(TL));
        expect(t.at).toBe(0n);
        expect(ps).toBe(0n);
        // and the permissionless ApplySigner now finds nothing
        const ap = await drive(bc, (await bc.treasury('rando')).address, s.registrar, GRAM('0.3'), R.applySignerBody());
        console.log('  stranger ApplySigner after the handover:', ap.exit, 'changed', ap.changed);
        expect(ap.changed).toBe(false);
    }, 600000);

    it('E4 collection AcceptAdmin clears all four staged slots (R7-12/R8-6/R9-5/R14-7)', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const colAdmin = await bc.treasury('ca'), succ = await bc.treasury('cs');
        const evil = await bc.treasury('evil');
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: N.changeAdminBody(colAdmin.address) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.lockHandoverBody() });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.setMinterBody(evil.address) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.setResolverBody(evil.address) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'),
            body: N.setContentBody(N.offchainContentCell('https://evil/c.json'), N.uriPrefixCell('https://evil/i/')) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'),
            body: N.setRoyaltyBody({ numerator: 30, denominator: 100, destination: evil.address }) });
        await colAdmin.send({ to: s.collection, value: GRAM('0.3'), body: N.changeAdminBody(succ.address) });
        bc.now! += N.COLLECTION_HANDOVER_TIMELOCK + 10;
        const acc = await drive(bc, succ.address, s.collection, GRAM('0.3'), N.acceptAdminBody());
        expect(acc.exit).toBe(0);
        const hv = await bc.runGetMethod(s.collection, 'handover', []);
        hv.stackReader.readAddress(); hv.stackReader.readAddressOpt(); hv.stackReader.readBigNumber();
        const minter = hv.stackReader.readAddress();
        const pMinter = hv.stackReader.readAddressOpt();
        const hc = await bc.runGetMethod(s.collection, 'handover_content', []);
        const pc = hc.stackReader.readCellOpt();
        const hr = await bc.runGetMethod(s.collection, 'handover_royalty', []);
        hr.stackReader.readBigNumber(); hr.stackReader.readBigNumber();
        const pr = hr.stackReader.readAddressOpt();
        const cr = await bc.runGetMethod(s.collection, 'collection_resolver', []);
        cr.stackReader.readAddress();
        const presolv = cr.stackReader.readAddressOpt();
        console.log(`  after handover: pendingMinter=${pMinter} pendingResolver=${presolv} `
            + `pendingContent=${pc ? 'SET' : 'null'} pendingRoyaltyDest=${pr}`);
        expect(pMinter).toBeNull();
        expect(presolv).toBeNull();
        expect(pc).toBeNull();
        expect(pr).toBeNull();
        // and the four permissionless Apply* now find nothing
        for (const [n, b] of [['ApplyMinter', N.applyMinterBody()], ['ApplyResolver', N.applyResolverBody()],
                              ['ApplyContent', N.applyContentBody()], ['ApplyRoyalty', N.applyRoyaltyBody()]] as [string, Cell][]) {
            const d = await drive(bc, evil.address, s.collection, GRAM('0.3'), b);
            console.log(`  stranger ${n}: exit ${d.exit} changed ${d.changed}`);
            expect(d.changed).toBe(false);
        }
    }, 600000);

    it('E5 TOB-MSIG-3: SetCommitTiming bounds each field but not the WINDOW between them', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        await wire(s);
        // every individual bound satisfied: 60 <= 3599 <= 3600, 3600 <= 3600 <= 604800, maxAge > minDelay
        const d = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setCommitTimingBody(3599, 3600));
        console.log(`  SetCommitTiming(minDelay=3599, maxAge=3600): exit ${d.exit} changed=${d.changed}`);
        console.log('  => the reveal window is now exactly ONE SECOND wide.');
        expect(d.exit).toBe(0);
        const ct = await bc.runGetMethod(s.registrar, 'commitTiming', []);
        console.log('  commitTiming() reports', ct.stackReader.readBigNumber().toString(),
                    ct.stackReader.readBigNumber().toString());

        // drive a real registration through it
        const h = regNameHash(NAMES.A), c = uriSuffixCell(NAMES.A), salt = 3n;
        await alice.send({ to: s.registrar, value: GRAM('0.15'),
            body: R.commitBody(R.commitmentHash(h, salt, alice.address)) });
        const price = await num(bc, s.registrar, 'priceRegister', [2, 1]);
        const ops = await registerOps(bc, s.registrar, NAMES.A);
        for (const dt of [3598, 3601]) {
            const snap = bc.snapshot();
            bc.now! += dt;
            const sig = attest(h, 2, c, s.signer.secretKey, sigUntil(bc), s.registrar, alice.address);
            const r = await alice.send({ to: s.registrar, value: price + ops + GRAM('1'),
                body: R.revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                    sigValidUntil: sigUntil(bc), newOwner: alice.address, name: NAMES.A,
                    content: c, signature: sig }) });
            console.log(`  reveal at commit+${dt}s: verdict ${exitOrRefusal(r, s.registrar)}`);
            await bc.loadFrom(snap);
        }
        console.log('  the whole public sales channel is closed by one instant, un-timelocked,');
        console.log('  un-lockable admin write. It is reversible by the same key — and by nobody else.');
    }, 600000);

    it('E6 TOB-MSIG-1: one-way locks with no precondition', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const snap = bc.snapshot();

        // (a) LockNormalizationPolicy before publishing — R14B1-11 guards this
        const a = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.lockNormalizationPolicyBody());
        console.log(`  (a) LockNormalizationPolicy with hash==0: exit ${a.exit} changed=${a.changed}  [R14B1-11 guard]`);
        expect(a.changed).toBe(false);

        // (b) LockImports with the migration incomplete — NO precondition at all
        await bc.loadFrom(snap);
        const b = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.lockImportsBody());
        console.log(`  (b) LockImports on an EMPTY registry (0 names imported): exit ${b.exit} changed=${b.changed}`);
        expect(b.exit).toBe(0);
        const hI = regNameHash(NAMES.B), cI = uriSuffixCell(NAMES.B);
        const sigI = attest(hI, 2, cI, s.signer.secretKey, sigUntil(bc), s.registrar,
                            s.admin.address, 0n, ATT_PURPOSE.adminImport);   // R24-1: admin-sent
        const imp = await drive(bc, s.admin.address, s.registrar, GRAM('1'),
            R.adminImportBody({ nameHash: hI, emojiCount: 2, expiresAt: bc.now! + YEAR,
                sigValidUntil: sigUntil(bc), owner: alice.address, name: NAMES.B, content: cI, signature: sigI }));
        console.log(`      any later AdminImport: exit ${imp.exit} — the migration channel is shut FOREVER`);
        expect(imp.exit).not.toBe(0);
        // is it recoverable? nothing clears importsLocked:
        const again = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.lockImportsBody());
        console.log(`      (LockImports is idempotent, exit ${again.exit}; no op clears it)`);

        // (c) LockPrices freezes whatever is there, INCLUDING a genesis value the
        //     setter would refuse.
        await bc.loadFrom(snap);
        const c = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.lockPricesBody());
        expect(c.exit).toBe(0);
        const setAfter = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'),
            R.setFirstYearPriceBody(2, GRAM('21')));
        const permAfter = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'),
            R.setPermanentPriceBody(GRAM('900')));
        console.log(`  (c) after LockPrices: SetFirstYearPrice ${setAfter.exit}, SetPermanentPrice ${permAfter.exit}`);
        expect(setAfter.exit).not.toBe(0);
        expect(permAfter.exit).not.toBe(0);

        // (d) the irreversible-action inventory, and whether each is guarded
        const inv = [
            ['reg  LockPrices',                'freezes p2..p67 + permanentPrice', 'no precondition; genesis values are NOT bounds-checked (G1)'],
            ['reg  LockImports',               'closes AdminImport forever',       'no precondition — measured (b) on an EMPTY registry'],
            ['reg  LockNormalizationPolicy',   'freezes the ruleset hash',         'GUARDED: refuses hash==0 (R14B1-11)'],
            ['col  LockHandover',              'all future writes staged 48h',     'no precondition; no clear'],
            ['res  LockHandover',              'all future writes staged 48h',     'no precondition; no clear'],
            ['reg  MakePermanent',             'name never expires again',         'owner-gated, priced, one-way'],
            ['item isReserved (first init)',   'pinned write-once',                'R7-5/R8-11'],
            ['item expiresAt',                 'EXTEND-ONLY, forever',             'writable by the COLLECTION ADMIN (C7) — no lock covers it'],
            ['reg  AcceptAdminTransfer',       'authority moves',                  'two-step + timelock + full staged-slot clear'],
        ];
        console.log('\n  === irreversible actions ===');
        for (const r of inv) console.log(`  ${r[0].padEnd(30)} | ${r[1].padEnd(35)} | ${r[2]}`);
    }, 600000);

    it('E7 a leaked admin key cannot be rotated away: the thief just cancels', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const rescue = await bc.treasury('rescue');
        // The honest operator and the thief hold the SAME key, so both send from
        // s.admin.address. Model the race as strict alternation.
        for (let round = 1; round <= 3; round++) {
            const nom = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'),
                R.initiateAdminTransferBody(rescue.address));
            const cancel = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.cancelAdminTransferBody());
            console.log(`  round ${round}: nominate exit ${nom.exit}, thief CancelAdminTransfer exit ${cancel.exit}`
                + ` -> pendingAdmin now ${(await bc.runGetMethod(s.registrar, 'adminTransferReadyAt', [])).stackReader.readBigNumber()}`);
            expect(cancel.exit).toBe(0);
        }
        console.log('  CancelAdminTransfer is unconditional, instant, costs one message, and there is');
        console.log('  no "committed nomination" state. The 48h window protects the INCUMBENT from a');
        console.log('  thief; it does nothing for an incumbent whose key the thief also holds.');
        // measure the cheapest structural improvement: is there any way to make a
        // nomination un-cancellable today?
        const t = await tl(bc, s.registrar);
        console.log(`  (adminTimelock=${t.cur}; SetAdminTimelock cannot be used to freeze the cancel,`);
        console.log('   because CancelAdminTransfer is not gated on the timelock at all.)');
    }, 600000);
});
