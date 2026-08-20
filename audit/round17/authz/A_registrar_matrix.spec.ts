// R17/authz A — THE REGISTRAR AUTHORITY MATRIX, INDEPENDENTLY REPRODUCED AND WIDENED.
//
// R16 claimed "the authority matrix is clean": 38 opcodes driven from a stranger,
// 26/26 admin ops -> 401 with changed=false. That is ONE principal. A guard of the
// form `sender == X` is only as good as the set of addresses that can be X, and
// this system has ten distinct privileged identities, several of which are
// *contracts the admin can point at whatever they like*.
//
// So: every incoming registrar opcode x every principal class, driven against a
// state where the op would otherwise SUCCEED, with the registrar's storage-cell
// hash taken before and after.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, GRAM, YEAR, legacyFees, stateHash, num, drive, Row, printMatrix,
    register, wire, NAMES, R, regNameHash, uriSuffixCell, attest, ATT_PURPOSE,
    sigUntil, exitOrRefusal, exitOf, registerOps, N,
} from './_authz';
// R21-I4: the opcode set is derived from contracts/emoji_registrar_v4.tolk, so the
// "all N opcodes" claim below cannot be made false by adding one more. It has been
// made false twice since, and the drift guard is what said so: R24-4 added
// ConfirmNftCollection (38 -> 39) and R24-4b added CancelNftCollection (39 -> 40).
import { registrarArms } from '../../../tests/_opcodes';

describe('R17-A · registrar authority matrix, every opcode x every principal', () => {
    it('A1 builds the rich state, then drives every union arm (40 since R24-4b) from 10 principals', async () => {
        const s = await deployStack({ withResolver: true });
        const bc = s.bc;
        legacyFees(bc);

        const mallory  = await bc.treasury('mallory');
        const alice    = await bc.treasury('alice');
        const succ     = await bc.treasury('succ');
        const partner  = await bc.treasury('partner');
        const feeDest  = await bc.treasury('feedest');
        const colAdmin = await bc.treasury('coladmin');

        await wire(s);
        // split the collection admin off the registrar admin (bootstrap = immediate)
        await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: N.changeAdminBody(colAdmin.address) });
        expect((await bc.runGetMethod(s.collection, 'handover', []))
            .stackReader.readAddress().toString()).toBe(colAdmin.address.toString());

        // ---------------- rich state ----------------
        const { h: hA } = await register(s, NAMES.A, 2, alice);
        expect(await num(bc, s.registrar, 'totalNames')).toBe(1n);
        const itemA = s.itemAddr(hA);

        // a single held by alice, so MakePermanent is meaningful
        const hS = regNameHash(NAMES.S1);
        {
            const c = uriSuffixCell(NAMES.S1);
            const sig = attest(hS, 1, c, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
            const r = await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: R.adminMintBody({ nameHash: hS, emojiCount: 1, numYears: 2,
                    sigValidUntil: sigUntil(bc), owner: alice.address, name: NAMES.S1,
                    content: c, signature: sig }) });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        // a live auction lot with a bid
        const hAuc = regNameHash(NAMES.S2);
        {
            const c = uriSuffixCell(NAMES.S2);
            const sig = attest(hAuc, 1, c, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            const r = await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: R.startAuctionBody({ nameHash: hAuc, emojiCount: 1, numYears: 1,
                    startBid: R.MIN_AUCTION_START_BID, duration: 21600,
                    sigValidUntil: sigUntil(bc), name: NAMES.S2, content: c, signature: sig }) });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        await alice.send({ to: s.registrar, value: R.MIN_AUCTION_START_BID, body: R.placeBidBody(hAuc) });
        // an unbid lot, so CancelAuction is meaningful
        const hAuc2 = regNameHash(NAMES.E);
        {
            const c = uriSuffixCell(NAMES.E);
            const sig = attest(hAuc2, 2, c, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: R.startAuctionBody({ nameHash: hAuc2, emojiCount: 2, numYears: 1,
                    startBid: R.MIN_AUCTION_START_BID, duration: 21600,
                    sigValidUntil: sigUntil(bc), name: NAMES.E, content: c, signature: sig }) });
        }
        // partner + KOL rate + resolver + fee destination
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setPartnerBody(partner.address, 500) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setReferrerRateBody(partner.address, 900) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.addResolverBody(s.resolver) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setFeeDestinationBody(feeDest.address) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNormalizationPolicyBody(0xdeadn) });
        // staged signer rotation + pending admin transfer
        const newKey = keyPairFromSeed(Buffer.alloc(32, 9));
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.updateSignerBody(newKey.publicKey,
                R.signSignerRotation(newKey.secretKey, newKey.publicKey, s.registrar)) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.initiateAdminTransferBody(succ.address) });
        // commitments: one for mallory to reveal, one victim to sweep
        const hM = regNameHash(NAMES.B), saltM = 0x1234n;
        await mallory.send({ to: s.registrar, value: GRAM('0.15'),
            body: R.commitBody(R.commitmentHash(hM, saltM, mallory.address)) });
        const victimCmt = R.commitmentHash(hA, 999n, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.15'), body: R.commitBody(victimCmt) });

        // mature everything: commit delay, signer rotation, admin timelock, auction end
        bc.now! += 172800 + 60;

        const snap = bc.snapshot();

        // ---------------- principals ----------------
        const principals: [string, Address][] = [
            ['stranger',  mallory.address],
            ['nameOwner', alice.address],
            ['collection', s.collection],
            ['item',      itemA],
            ['resolver',  s.resolver],
            ['feeDest',   feeDest.address],
            ['partner',   partner.address],
            ['successor', succ.address],
            ['self',      s.registrar],
            ['colAdmin',  colAdmin.address],
        ];

        // ---------------- op table ----------------
        const cM = uriSuffixCell(NAMES.B);
        // R24-1: the attestation binds the PAYER. `mallory` holds the only
        // commitment for hM, so the Reveal signature binds mallory; the three
        // admin signatures bind the admin, who is not in `principals` at all —
        // every row of an 'admin' op is expected to be 401, which is asserted
        // before any signature is verified.
        const sigRevealM = attest(hM, 2, cM, s.signer.secretKey, sigUntil(bc), s.registrar, mallory.address, 0xdeadn, ATT_PURPOSE.reveal);
        const sigMintM   = attest(hM, 2, cM, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0xdeadn, ATT_PURPOSE.adminMint);
        const sigImpM    = attest(hM, 2, cM, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0xdeadn, ATT_PURPOSE.adminImport);
        const sigAucM    = attest(hM, 2, cM, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0xdeadn, ATT_PURPOSE.startAuction);
        const rotKey = keyPairFromSeed(Buffer.alloc(32, 11));

        type Expect = 'admin' | 'public' | 'owner' | 'coll' | 'succ';
        const ops: [string, Cell, bigint, Expect][] = [
            ['Commit',                R.commitBody(R.commitmentHash(hM, 77n, mallory.address)), GRAM('0.15'), 'public'],
            ['Reveal',                R.revealBody({ nameHash: hM, salt: saltM, emojiCount: 2, numYears: 1,
                                          sigValidUntil: sigUntil(bc), newOwner: mallory.address, name: NAMES.B,
                                          content: cM, signature: sigRevealM }), GRAM('30'), 'public'],
            ['RenewName',             R.renewV2Body({ nameHash: hA, numYears: 1 }), GRAM('12'), 'public'],
            ['WithdrawFees',          R.withdrawFeesBody(GRAM('1'), mallory.address), GRAM('0.3'), 'admin'],
            ['UpdateSigner',          R.updateSignerBody(rotKey.publicKey,
                                          R.signSignerRotation(rotKey.secretKey, rotKey.publicKey, s.registrar)), GRAM('0.3'), 'admin'],
            ['ApplySigner',           R.applySignerBody(), GRAM('0.3'), 'public'],
            ['CancelSigner',          R.cancelSignerBody(), GRAM('0.3'), 'admin'],
            ['SetNftCollection',      R.setNftCollectionBody(mallory.address), GRAM('0.3'), 'admin'],
            // R24-4: the second half of the staged collection wiring. Not
            // admin-gated by design — the registrar accepts it ONLY from the
            // address the admin already staged, so authorisation happened at
            // staging time. Classed 'coll' for that reason. Nothing is staged in
            // this rig, so every principal here is refused with 481
            // ERR_NO_PENDING_COLLECTION, which is the correct answer for all ten.
            ['ConfirmNftCollection',  R.confirmNftCollectionBody(), GRAM('0.3'), 'coll'],
            // R24-4b: the retraction, and the opposite authorisation rule to the
            // promote directly above — admin-only, because it is a decision about
            // the admin's own staged value rather than a claim by the target.
            // Nothing is staged in this rig either, so the admin gets 481 and
            // every other principal gets 401.
            ['CancelNftCollection',   R.cancelNftCollectionBody(), GRAM('0.3'), 'admin'],
            ['AddResolver',           R.addResolverBody(mallory.address), GRAM('0.3'), 'admin'],
            ['RemoveResolver',        R.removeResolverBody(s.resolver), GRAM('0.3'), 'admin'],
            ['SetFirstYearPrice',     R.setFirstYearPriceBody(2, GRAM('6')), GRAM('0.3'), 'admin'],
            ['SetFeeDestination',     R.setFeeDestinationBody(mallory.address), GRAM('0.3'), 'admin'],
            ['SetCommitTiming',       R.setCommitTimingBody(120, 7200), GRAM('0.3'), 'admin'],
            ['InitiateAdminTransfer', R.initiateAdminTransferBody(mallory.address), GRAM('0.3'), 'admin'],
            ['AcceptAdminTransfer',   R.acceptAdminTransferBody(), GRAM('0.3'), 'succ'],
            ['CancelAdminTransfer',   R.cancelAdminTransferBody(), GRAM('0.3'), 'admin'],
            ['SetAdminTimelock',      R.setAdminTimelockBody(0), GRAM('0.3'), 'admin'],
            ['SetReferralBps',        R.setReferralBpsBody(1000), GRAM('0.3'), 'admin'],
            ['SetPartner',            R.setPartnerBody(mallory.address, 1000), GRAM('0.3'), 'admin'],
            ['RemovePartner',         R.removePartnerBody(partner.address), GRAM('0.3'), 'admin'],
            ['SetReferrerRate',       R.setReferrerRateBody(mallory.address, 3000), GRAM('0.3'), 'admin'],
            ['RemoveReferrerRate',    R.removeReferrerRateBody(partner.address), GRAM('0.3'), 'admin'],
            ['MakePermanent',         R.makePermanentBody(hS), GRAM('1001'), 'owner'],
            ['SetPermanentPrice',     R.setPermanentPriceBody(GRAM('300')), GRAM('0.3'), 'admin'],
            ['LockPrices',            R.lockPricesBody(), GRAM('0.3'), 'admin'],
            ['StartAuction',          R.startAuctionBody({ nameHash: hM, emojiCount: 2, numYears: 1,
                                          startBid: R.MIN_AUCTION_START_BID, duration: 21600,
                                          sigValidUntil: sigUntil(bc), name: NAMES.B, content: cM,
                                          signature: sigAucM }), GRAM('1'), 'admin'],
            ['PlaceBid',              R.placeBidBody(hAuc2), GRAM('200'), 'public'],
            ['SettleAuction',         R.settleAuctionBody(hAuc), GRAM('0.3'), 'public'],
            ['CancelAuction',         R.cancelAuctionBody(hAuc2), GRAM('0.3'), 'admin'],
            ['AdminMint',             R.adminMintBody({ nameHash: hM, emojiCount: 2, numYears: 1,
                                          sigValidUntil: sigUntil(bc), owner: mallory.address, name: NAMES.B,
                                          content: cM, signature: sigMintM }), GRAM('1'), 'admin'],
            ['AdminImport',           R.adminImportBody({ nameHash: hM, emojiCount: 2,
                                          expiresAt: bc.now! + YEAR, sigValidUntil: sigUntil(bc),
                                          owner: mallory.address, name: NAMES.B, content: cM,
                                          signature: sigImpM }), GRAM('1'), 'admin'],
            ['LockImports',           R.lockImportsBody(), GRAM('0.3'), 'admin'],
            ['SetNormalizationPolicy', R.setNormalizationPolicyBody(0x1234n), GRAM('0.3'), 'admin'],
            ['LockNormalizationPolicy', R.lockNormalizationPolicyBody(), GRAM('0.3'), 'admin'],
            ['SweepCommitment',       R.sweepCommitmentBody(victimCmt), GRAM('0.05'), 'public'],
            ['PushTerm',              R.pushTermBody(hA), GRAM('0.1'), 'public'],
            ['AdoptItem',             R.adoptItemBody(hA), GRAM('0.15'), 'public'],
            ['OwnerSynced',           beginCell().storeUint(0x5ea3cc24, 32).storeUint(0, 64)
                                          .storeUint(hA, 256).storeAddress(mallory.address)
                                          .storeUint(1, 32).endCell(), GRAM('0.3'), 'coll'],
        ];
        // -------------------------------------------------------------------
        // R21-I4 · DRIFT GUARD. `expect(ops.length).toBe(38)` was the whole
        // exhaustiveness claim, and 38 is a number a human typed. A 39th arm added
        // to the registrar's `IncomingMessage` union would have failed NOTHING:
        // the table would still have 38 rows, the count assertion would still pass,
        // and the new op would simply never be driven from any principal. The
        // matrix would keep printing "38 opcodes x 10 principals" and keep meaning
        // less than it says.
        //
        // The set is now compared against the union PARSED OUT OF THE CONTRACT
        // (tests/_opcodes.ts). Adding an arm turns this into a named failure.
        // The `expected` column is checked too: an op whose ERR_NOT_ADMIN assert is
        // deleted (the R21 M2 mutation) is caught by the surprises loop below, and
        // an op that GAINS one while this table still calls it 'public' is caught
        // here — the two directions of the same drift.
        {
            const derived = registrarArms();
            const tabled = ops.map(o => o[0]);
            const missing = derived.map(a => a.name).filter(n => !tabled.includes(n));
            const extra = tabled.filter(n => !derived.some(a => a.name === n));
            console.log(`\n  [R21-I4 drift guard] contract union = ${derived.length} arms, `
                + `table = ${tabled.length} rows`);
            expect(missing, 'the contract has opcodes this matrix never drives').toEqual([]);
            expect(extra, 'this matrix drives opcodes the contract no longer has').toEqual([]);
            expect(ops.length, 'derived, not typed').toBe(derived.length);

            // and the expectation column must agree with the contract's own gates
            const wrongClass: string[] = [];
            for (const [name, , , expected] of ops) {
                const arm = derived.find(a => a.name === name)!;
                if (arm.adminOnly && expected !== 'admin')
                    wrongClass.push(`${name}: contract asserts ERR_NOT_ADMIN but the table says '${expected}'`);
                if (!arm.adminOnly && expected === 'admin')
                    wrongClass.push(`${name}: the table says 'admin' but the handler has no ERR_NOT_ADMIN assert`);
            }
            expect(wrongClass, 'the matrix and the contract disagree about who may send what').toEqual([]);
        }

        const rows: Row[] = [];
        const surprises: string[] = [];
        for (const [name, body, value, expected] of ops) {
            const t0 = Date.now();
            for (const [pname, paddr] of principals) {
                await bc.loadFrom(snap);
                // R17-A-SELF: the registrar's `else` arm refunds an unknown opcode with
                // RejectedRefund, which is itself not an IncomingMessage member — so a
                // self-addressed refusal ping-pongs ~317 transactions per GRAM until gas
                // eats the value (measured in Z_timing). Cap the self row's funding so
                // the matrix terminates; the loop itself is characterised in C4.
                const v = pname === 'self' ? GRAM('0.05') : value;
                const d = await drive(bc, paddr, s.registrar, v, body);
                rows.push({ op: name, principal: pname, exit: d.exit, changed: d.changed, kept: d.kept });
                const isLegit =
                    (expected === 'succ' && pname === 'successor') ||
                    (expected === 'coll' && pname === 'collection') ||
                    (expected === 'owner' && pname === 'nameOwner');
                if (expected === 'admin' && (d.changed || d.exit === 0))
                    surprises.push(`${name} <- ${pname}: exit ${d.exit} changed=${d.changed}`);
                if (expected === 'admin' && d.exit !== 401)
                    surprises.push(`${name} <- ${pname}: exit ${d.exit} (expected 401)`);
                if ((expected === 'coll' || expected === 'owner' || expected === 'succ')
                    && !isLegit && (d.changed || d.exit === 0))
                    surprises.push(`${name} <- ${pname}: NON-PRINCIPAL accepted (exit ${d.exit}, changed=${d.changed})`);
            }
            console.log(`  [${name}] ${Date.now() - t0}ms`);
        }
        printMatrix('registrar: opcode x principal (exit + W=storage written)',
            rows, principals.map(p => p[0]));
        console.log('\n  SURPRISES:', surprises.length ? surprises : 'none');
        expect(surprises).toEqual([]);
    }, 900000);
});
