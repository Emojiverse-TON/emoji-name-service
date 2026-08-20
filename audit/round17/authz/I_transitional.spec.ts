// R17/authz I — CROSS-CONTRACT AUTHORITY AND TRANSITIONAL STATES.
//
// Two questions R16's single-contract matrix cannot ask:
//   1. can the registrar be made to do something on the collection that the
//      COLLECTION ADMIN cannot do directly, and vice versa?
//   2. who holds authority DURING a handover — after the nomination, before the
//      accept; after a Set*, before the Apply*?
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, GRAM, YEAR, legacyFees, drive, sendFrom, num, bal, g,
    register, wire, NAMES, R, N, V, regNameHash, uriSuffixCell, attest, ATT_PURPOSE,
    sigUntil, exitOf, exitOrRefusal,
} from './_authz';

const PERMANENT_EXPIRY = 0xffffffff;

describe('R17-I · cross-contract authority and transitional states', () => {

    it('I1 the minter/admin asymmetry on the collection, both directions', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        await wire(s);
        const hFree = regNameHash(NAMES.D);
        const content = uriSuffixCell(NAMES.D);
        const snap = bc.snapshot();

        // (a) PERMANENT_EXPIRY: minter-only (R7-4/R9-5)
        for (const [who, from] of [['registrar(minter)', s.registrar], ['collection admin', s.admin.address]] as [string, Address][]) {
            await bc.loadFrom(snap);
            const d = await drive(bc, from, s.collection, GRAM('0.3'),
                N.mintBody({ nameHash: hFree, owner: alice.address, expiresAt: PERMANENT_EXPIRY,
                    isReserved: false, emojiCount: 2, syncNonce: 1, individualContent: content }));
            console.log(`  Mint(expiresAt=PERMANENT) from ${who.padEnd(18)}: collection exit ${d.exit}`);
        }
        for (const [who, from] of [['registrar(minter)', s.registrar], ['collection admin', s.admin.address]] as [string, Address][]) {
            await bc.loadFrom(snap);
            const d = await drive(bc, from, s.collection, GRAM('0.3'),
                N.updateExpiryBody({ nameHash: hFree, newExpiresAt: PERMANENT_EXPIRY, syncNonce: 1 }));
            console.log(`  UpdateExpiryReq(PERMANENT) from ${who.padEnd(18)}: collection exit ${d.exit}`);
        }

        // (b) syncNonce and `adopt` are stamped by ORIGIN, not by the payload
        for (const [who, from] of [['registrar(minter)', s.registrar], ['collection admin', s.admin.address]] as [string, Address][]) {
            await bc.loadFrom(snap);
            await sendFrom(bc, from, s.collection, GRAM('0.3'),
                N.mintBody({ nameHash: hFree, owner: alice.address, expiresAt: bc.now! + YEAR,
                    isReserved: false, emojiCount: 2, syncNonce: 77, individualContent: content }));
            const t = await bc.runGetMethod(s.itemAddr(hFree), 'get_tier', []);
            t.stackReader.readNumber();
            console.log(`  Mint(syncNonce=77) from ${who.padEnd(18)}: item nonce = ${t.stackReader.readNumber()}`
                + '   (R13X-2: stamped 0 from a non-minter, whatever the payload says)');
        }

        // (c) is there anything the REGISTRAR can be driven to do on the collection
        //     that the collection admin cannot? -> yes: the permanent sentinel and a
        //     non-zero syncNonce, and BOTH are reachable from a PERMISSIONLESS op.
        await bc.loadFrom(snap);
        const alice2 = await bc.treasury('alice2');
        const { h } = await register(s, NAMES.A, 2, alice2);
        const mally = await bc.treasury('mally');
        const ad = await drive(bc, mally.address, s.registrar, GRAM('0.2'), R.adoptItemBody(h));
        console.log(`\n  permissionless AdoptItem drives the registrar to Mint(adopt=true) at the`
            + ` collection: registrar exit ${ad.exit}, item exit ${exitOf(ad.res, s.itemAddr(h))} (421 = in sync)`);
    }, 300000);

    it('I2 authority during a pending registrar handover', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const succ = await bc.treasury('succ');
        const thief = await bc.treasury('thief');
        await wire(s);
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.initiateAdminTransferBody(succ.address));
        bc.now! += 172800 + 10;   // MATURED but not accepted
        const snap = bc.snapshot();
        console.log('\n  state: pendingAdmin matured, not yet accepted');
        const probes: [string, Address, Cell][] = [
            ['incumbent WithdrawFees',       s.admin.address, R.withdrawFeesBody(GRAM('1'), thief.address)],
            ['incumbent SetFeeDestination',  s.admin.address, R.setFeeDestinationBody(thief.address)],
            ['incumbent LockPrices',         s.admin.address, R.lockPricesBody()],
            ['incumbent CancelAdminTransfer',s.admin.address, R.cancelAdminTransferBody()],
            ['successor WithdrawFees',       succ.address,    R.withdrawFeesBody(GRAM('1'), succ.address)],
            ['successor SetFeeDestination',  succ.address,    R.setFeeDestinationBody(succ.address)],
            ['successor CancelAdminTransfer',succ.address,    R.cancelAdminTransferBody()],
            ['successor SetAdminTimelock',   succ.address,    R.setAdminTimelockBody(0)],
        ];
        for (const [label, from, body] of probes) {
            await bc.loadFrom(snap);
            const d = await drive(bc, from, s.registrar, GRAM('0.3'), body);
            console.log(`  ${label.padEnd(32)} exit ${String(d.exit).padStart(4)}  changed ${d.changed}`);
        }
        console.log('  => the incumbent keeps EVERY power right up to the accept, and the successor');
        console.log('     has none. There is no shared/dual-control window.');
    }, 300000);

    it('I3 authority during a pending collection minter rotation', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const newMinter = await bc.treasury('newminter');
        await wire(s);
        await register(s, NAMES.A, 2, alice);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: N.lockHandoverBody() });
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: N.setMinterBody(newMinter.address) });
        const hFree = regNameHash(NAMES.D), content = uriSuffixCell(NAMES.D);
        const mint = (from: Address) => N.mintBody({ nameHash: hFree, owner: alice.address,
            expiresAt: bc.now! + YEAR, isReserved: false, emojiCount: 2, syncNonce: 1,
            individualContent: content });
        console.log('\n  staged (not yet applied):');
        for (const [l, a] of [['old minter (registrar)', s.registrar], ['staged minter', newMinter.address]] as [string, Address][]) {
            const snap = bc.snapshot();
            const d = await drive(bc, a, s.collection, GRAM('0.3'), mint(a));
            console.log(`    Mint from ${l.padEnd(24)} exit ${d.exit}`);
            await bc.loadFrom(snap);
        }
        bc.now! += N.COLLECTION_HANDOVER_TIMELOCK + 10;
        const anyone = await bc.treasury('anyone');
        const ap = await drive(bc, anyone.address, s.collection, GRAM('0.3'), N.applyMinterBody());
        console.log(`  ApplyMinter fired by a STRANGER: exit ${ap.exit} changed ${ap.changed}`);
        console.log('  after the apply:');
        for (const [l, a] of [['old minter (registrar)', s.registrar], ['new minter', newMinter.address]] as [string, Address][]) {
            const snap = bc.snapshot();
            const d = await drive(bc, a, s.collection, GRAM('0.3'), mint(a));
            console.log(`    Mint from ${l.padEnd(24)} exit ${d.exit}`);
            await bc.loadFrom(snap);
        }
        console.log('  the registrar\'s cfg.nftCollection is UNCHANGED and it cannot observe any of this.');
    }, 300000);

    it('I4 SetNormalizationPolicy can un-publish the ruleset back to the 0 sentinel', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setNormalizationPolicyBody(0xfeedn));
        let np = await bc.runGetMethod(s.registrar, 'normalizationPolicy', []);
        console.log('  after publish : hash 0x' + np.stackReader.readBigNumber().toString(16),
                    ' locked', np.stackReader.readBoolean());
        const back = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setNormalizationPolicyBody(0n));
        np = await bc.runGetMethod(s.registrar, 'normalizationPolicy', []);
        const h2 = np.stackReader.readBigNumber();
        console.log(`  SetNormalizationPolicy(0): exit ${back.exit} changed ${back.changed} -> hash now ${h2}`);
        expect(back.exit).toBe(0);
        expect(h2).toBe(0n);
        console.log('  R14B1-11 refuses to LOCK the 0 sentinel. Nothing refuses to WRITE it, so the');
        console.log('  published-ruleset commitment can be silently withdrawn at any time before the lock.');
    }, 300000);

    it('I5 a partner at the zero address: the buyer is charged for a cut nobody receives', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const ZERO = new Address(0, Buffer.alloc(32, 0));
        await wire(s);
        const set = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setPartnerBody(ZERO, 3000));
        console.log(`  SetPartner(addr_none, 30%): exit ${set.exit} changed ${set.changed}`);
        expect(set.exit).toBe(0);
        const rb = await bal(bc, s.registrar);
        const ab = await bal(bc, alice.address);
        const { r } = await register(s, NAMES.A, 2, alice);
        console.log(`  registration: buyer net ${g((await bal(bc, alice.address)) - ab)},`
            + ` registrar net ${g((await bal(bc, s.registrar)) - rb)}`);
        const phases = (r.transactions ?? []).filter((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
        for (const t of phases) {
            const d: any = t.description;
            console.log(`  registrar phase: exit ${d?.computePhase?.exitCode} actionOk ${d?.actionPhase?.success}`
                + ` skipped ${d?.actionPhase?.skippedActions} of ${d?.actionPhase?.totalActions}`);
        }
        console.log('  the 30% partner cut is deducted from the buyer\'s refund and the payout action');
        console.log('  to addr_none is dropped, so the registrar silently keeps it.');
    }, 300000);
});
