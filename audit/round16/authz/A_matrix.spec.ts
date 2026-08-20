// R16/authz — A. THE COMPLETE HANDLER x SENDER AUTHORITY MATRIX.
//
// Every incoming opcode the registrar accepts, driven from a stranger against a
// state where the op would otherwise SUCCEED, with the registrar's raw storage
// cell hashed before and after. A guard that is missing, wrong or checks the
// wrong field shows up as `changed=true` from `mallory`.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, GRAM, exitOf, exitOrRefusal, rejectionReason, attest, ATT_PURPOSE,
    regNameHash, nameCell, uriSuffixCell, registerOps, sigUntil, YEAR, GRACE,
} from '../../../tests/_fixture';
import * as R from '../../../wrappers/EmojiRegistrarV4';
import { announceMinterBody } from '../../../wrappers/EmojiNft';

const g = (x: bigint) => (Number(x) / 1e9).toFixed(9);

async function storageHash(bc: Blockchain, a: Address): Promise<string> {
    const c = await bc.getContract(a);
    const st: any = c.accountState;
    if (st?.type !== 'active') return 'INACTIVE';
    return (st.state.data as Cell).hash().toString('hex').slice(0, 16);
}

async function num(bc: Blockchain, a: Address, m: string, args: any[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) })) as any);
    return r.stackReader.readBigNumber();
}

const NAME2 = '\u{1F680}\u{1F311}';        // 2-emoji, tier 2
const NAME_S = '\u{1F984}';                // single (auction/adminmint only)
const NAME_A = '\u{1F98A}';                // single for the auction lot
const NAME_M = '\u{1F41D}\u{1F41E}';       // 2-emoji, spare

describe('R16-A · authority matrix over every registrar opcode', () => {
    it('A1 every op from a stranger, against a state where it would work', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        const mallory = await bc.treasury('mallory16');
        const alice = await bc.treasury('alice16');
        const succ = await bc.treasury('succ16');
        const partner = await bc.treasury('partner16');

        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });

        // --- build a rich state -------------------------------------------------
        // (1) alice owns a 2-emoji name (Reveal path)
        const h2 = regNameHash(NAME2);
        const salt = 0xabcdefn;
        await alice.send({ to: s.registrar, value: GRAM('0.15'),
            body: R.commitBody(R.commitmentHash(h2, salt, alice.address)) });
        bc.now! += 120;
        {
            const c = uriSuffixCell(NAME2);
            const sig = attest(h2, 2, c, s.signer.secretKey, sigUntil(bc), s.registrar, alice.address, 0n, ATT_PURPOSE.reveal);
            const price = await num(bc, s.registrar, 'priceRegister', [2, 1]);
            const ops = await registerOps(bc, s.registrar, NAME2);
            const r = await alice.send({ to: s.registrar, value: price + ops + GRAM('0.05'),
                body: R.revealBody({ nameHash: h2, salt, emojiCount: 2, numYears: 1,
                    sigValidUntil: sigUntil(bc), newOwner: alice.address, name: NAME2,
                    content: c, signature: sig }) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
        }
        // (2) alice owns a SINGLE via AdminMint (so MakePermanent is meaningful)
        const hS = regNameHash(NAME_S);
        {
            const c = uriSuffixCell(NAME_S);
            const sig = attest(hS, 1, c, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
            const r = await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: R.adminMintBody({ nameHash: hS, emojiCount: 1, numYears: 2,
                    sigValidUntil: sigUntil(bc), owner: alice.address, name: NAME_S, content: c, signature: sig }) });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        // (3) a live auction lot with a bid on it (so Settle / Cancel / Bid are meaningful)
        const hA = regNameHash(NAME_A);
        {
            const c = uriSuffixCell(NAME_A);
            const sig = attest(hA, 1, c, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            const r = await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: R.startAuctionBody({ nameHash: hA, emojiCount: 1, numYears: 1,
                    startBid: R.MIN_AUCTION_START_BID, duration: 21600, sigValidUntil: sigUntil(bc),
                    name: NAME_A, content: c, signature: sig }) });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        await alice.send({ to: s.registrar, value: R.MIN_AUCTION_START_BID, body: R.placeBidBody(hA) });
        // (4) a partner + a KOL rate + a resolver
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setPartnerBody(partner.address, 500) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setReferrerRateBody(partner.address, 900) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.addResolverBody(s.resolver) });
        // (5) a staged signer rotation (so ApplySigner / CancelSigner are meaningful)
        const newKey = keyPairFromSeed(Buffer.alloc(32, 9));
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.updateSignerBody(newKey.publicKey,
                R.signSignerRotation(newKey.secretKey, newKey.publicKey, s.registrar)) });
        // (6) a pending admin transfer
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.initiateAdminTransferBody(succ.address) });
        // (7) a commitment that mallory could sweep once it ages, plus one of his own
        const hM = regNameHash(NAME_M);
        const saltM = 0x1234n;
        const cmtM = R.commitmentHash(hM, saltM, mallory.address);
        await mallory.send({ to: s.registrar, value: GRAM('0.15'), body: R.commitBody(cmtM) });
        const victimCmt = R.commitmentHash(h2, 999n, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.15'), body: R.commitBody(victimCmt) });

        // Advance so that: commit min-delay elapsed, signer rotation matured,
        // admin timelock matured, and the auction has ended.
        bc.now! += 172800 + 60;

        const snap = bc.snapshot();

        // --- the op table -------------------------------------------------------
        // value chosen generously so nothing fails for funding reasons.
        const contentM = uriSuffixCell(NAME_M);
        // R24-1: the attestation binds the PAYER. Every row of this table is
        // driven from `mallory` and mallory holds the only commitment, so the
        // Reveal signature binds mallory — the row keeps testing what it tested.
        // The three admin signatures bind the ADMIN, which is who would really
        // spend them; on this table they are refused at ERR_NOT_ADMIN long before
        // any signature is checked, so the binding cannot mask the 401.
        const sigRevealM = attest(hM, 2, contentM, s.signer.secretKey, sigUntil(bc), s.registrar, mallory.address, 0n, ATT_PURPOSE.reveal);
        const sigMintM = attest(hM, 2, contentM, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
        const sigImpM = attest(hM, 2, contentM, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport);
        const sigAucM = attest(hM, 2, contentM, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
        const rotKey = keyPairFromSeed(Buffer.alloc(32, 11));

        // R24-6 added the 'lot' class for `CancelAuction`. See its row.
        const ops: [string, Cell, bigint, 'admin' | 'public' | 'owner' | 'coll' | 'succ' | 'lot'][] = [
            ['Commit',                R.commitBody(R.commitmentHash(hM, 77n, mallory.address)), GRAM('0.15'), 'public'],
            ['Reveal',                R.revealBody({ nameHash: hM, salt: saltM, emojiCount: 2, numYears: 1,
                                          sigValidUntil: sigUntil(bc), newOwner: mallory.address, name: NAME_M,
                                          content: contentM, signature: sigRevealM }), GRAM('25'), 'public'],
            ['RenewName',             R.renewV2Body({ nameHash: h2, numYears: 1 }), GRAM('11'), 'public'],
            ['WithdrawFees',          R.withdrawFeesBody(GRAM('1'), mallory.address), GRAM('0.3'), 'admin'],
            ['UpdateSigner',          R.updateSignerBody(rotKey.publicKey,
                                          R.signSignerRotation(rotKey.secretKey, rotKey.publicKey, s.registrar)), GRAM('0.3'), 'admin'],
            ['ApplySigner',           R.applySignerBody(), GRAM('0.3'), 'public'],
            ['CancelSigner',          R.cancelSignerBody(), GRAM('0.3'), 'admin'],
            ['SetNftCollection',      R.setNftCollectionBody(mallory.address), GRAM('0.3'), 'admin'],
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
                                          sigValidUntil: sigUntil(bc), name: NAME_M, content: contentM,
                                          signature: sigAucM }), GRAM('1'), 'admin'],
            ['PlaceBid',              R.placeBidBody(hA), GRAM('200'), 'public'],
            ['SettleAuction',         R.settleAuctionBody(hA), GRAM('0.1'), 'public'],
            // R24-6 RECLASSIFIED THIS ROW, AND TIGHTENED WHAT IT ASSERTS.
            //
            // `CancelAuction` used to open with `assert(sender == st.admin) throw
            // ERR_NOT_ADMIN`, so a stranger saw 401 here. It is now admin-any-time
            // OR permissionless once `now >= listedAt + UNBID_RECLAIM_WINDOW`
            // (30 days) — because an UNBID lot blocked its name against every
            // issuance path with exactly one exit, so a lost admin key made that
            // name unregisterable by anyone, forever, with no timeout.
            //
            // The sender check therefore moved BELOW the `highBidder == null`
            // assert, and `hA` is a lot WITH A BID. So the answer is 431
            // ERR_AUCTION_LIVE — "never strand a bidder", the predicate both
            // doors now share — and that is a STRICTER pin than 401 was: it says
            // a bidded lot is untouchable by ANY principal including the admin,
            // rather than merely untouchable by a stranger.
            ['CancelAuction',         R.cancelAuctionBody(hA), GRAM('0.3'), 'lot'],
            ['AdminMint',             R.adminMintBody({ nameHash: hM, emojiCount: 2, numYears: 1,
                                          sigValidUntil: sigUntil(bc), owner: mallory.address, name: NAME_M,
                                          content: contentM, signature: sigMintM }), GRAM('1'), 'admin'],
            ['AdminImport',           R.adminImportBody({ nameHash: hM, emojiCount: 2,
                                          expiresAt: bc.now! + YEAR, sigValidUntil: sigUntil(bc),
                                          owner: mallory.address, name: NAME_M, content: contentM,
                                          signature: sigImpM }), GRAM('1'), 'admin'],
            ['LockImports',           R.lockImportsBody(), GRAM('0.3'), 'admin'],
            ['SetNormalizationPolicy', R.setNormalizationPolicyBody(0x1234n), GRAM('0.3'), 'admin'],
            ['LockNormalizationPolicy', R.lockNormalizationPolicyBody(), GRAM('0.3'), 'admin'],
            ['SweepCommitment',       R.sweepCommitmentBody(victimCmt), GRAM('0.05'), 'public'],
            ['PushTerm',              R.pushTermBody(h2), GRAM('0.1'), 'public'],
            ['AdoptItem',             R.adoptItemBody(h2), GRAM('0.15'), 'public'],
            ['OwnerSynced',           beginCell().storeUint(0x5ea3cc24, 32).storeUint(0, 64)
                                          .storeUint(h2, 256).storeAddress(mallory.address)
                                          .storeUint(1, 32).endCell(), GRAM('0.3'), 'coll'],
        ];

        console.log('\n  op                        | expected | from-stranger exit | storage changed | kept(GRAM)');
        console.log('  --------------------------+----------+--------------------+-----------------+-----------');
        const surprises: string[] = [];
        for (const [name, body, value, expected] of ops) {
            await bc.loadFrom(snap);
            const before = await storageHash(bc, s.registrar);
            const balBefore = (await bc.getContract(s.registrar)).balance;
            const malBefore = (await bc.getContract(mallory.address)).balance;
            const res = await mallory.send({ to: s.registrar, value, body, sendMode: 1 });
            const after = await storageHash(bc, s.registrar);
            const balAfter = (await bc.getContract(s.registrar)).balance;
            const malAfter = (await bc.getContract(mallory.address)).balance;
            const code = exitOrRefusal(res, s.registrar);
            const changed = before !== after;
            const kept = (balAfter - balBefore);
            const line = `  ${name.padEnd(25)} | ${expected.padEnd(8)} | ${String(code).padStart(18)} `
                       + `| ${String(changed).padStart(15)} | ${g(kept)}`;
            console.log(line);
            if (expected === 'admin' && (changed || code === 0)) surprises.push(`${name}: stranger changed state / exit 0`);
            if (expected === 'admin' && code !== 401) surprises.push(`${name}: stranger got ${code}, not 401`);
            // R24-6: a bidded lot is refused for the LOT's sake, not the sender's.
            if (expected === 'lot' && (changed || code === 0)) surprises.push(`${name}: a bidded lot was destroyed`);
            if (expected === 'lot' && code !== 431) surprises.push(`${name}: stranger got ${code}, not 431 ERR_AUCTION_LIVE`);
            if (expected === 'coll' && (changed || code === 0)) surprises.push(`${name}: non-collection accepted`);
            if (expected === 'owner' && (changed || code === 0)) surprises.push(`${name}: non-owner accepted`);
            if (expected === 'succ' && (changed || code === 0)) surprises.push(`${name}: non-successor accepted`);
        }
        console.log('\n  SURPRISES:', surprises.length ? surprises : 'none');
        expect(surprises).toEqual([]);
    }, 300000);
});
