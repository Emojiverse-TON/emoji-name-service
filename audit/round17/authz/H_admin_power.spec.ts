// R17/authz H — THE ADMIN POWER INVENTORY, MEASURED.
//
// The question an exchange or a large holder asks: what is the worst thing a
// compromised admin key can do to holders, and how fast? Everything below is
// driven from a key that is simply assumed stolen, with the clock advanced only
// where the contract forces it.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, GRAM, YEAR, legacyFees, drive, sendFrom, num, bal, g,
    register, wire, NAMES, R, N, V, regNameHash, uriSuffixCell, attest, ATT_PURPOSE,
    sigUntil, exitOf, exitOrRefusal, registerOps,
} from './_authz';

const TL = 172800;

describe('R17-H · admin power inventory', () => {

    it('H1 T+0: everything a stolen registrar key does in ONE BLOCK', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const bob   = await bc.treasury('bob');
        const thief = await bc.treasury('thief');
        await wire(s);
        await register(s, NAMES.A, 2, alice);
        await register(s, NAMES.B, 2, bob);
        // a live auction with escrowed bidder money
        const hAuc = regNameHash(NAMES.S1);
        const c = uriSuffixCell(NAMES.S1);
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: R.startAuctionBody({ nameHash: hAuc, emojiCount: 1, numYears: 1,
                startBid: R.MIN_AUCTION_START_BID, duration: 86400, sigValidUntil: sigUntil(bc),
                name: NAMES.S1, content: c,
                signature: attest(hAuc, 1, c, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await bob.send({ to: s.registrar, value: GRAM('200'), body: R.placeBidBody(hAuc) });

        const total = await bal(bc, s.registrar);
        const free  = await num(bc, s.registrar, 'freeBalance');
        const escrow = await num(bc, s.registrar, 'totalEscrowedBids');
        console.log(`\n  registrar balance ${g(total)}  freeBalance ${g(free)}  escrowed bids ${g(escrow)}`);

        // 1. drain
        const snap = bc.snapshot();
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setFeeDestinationBody(thief.address));
        const tb = await bal(bc, thief.address);
        const w = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'),
            R.withdrawFeesBody(free, thief.address));
        const got = (await bal(bc, thief.address)) - tb;
        console.log(`  [drain]        SetFeeDestination + WithdrawFees: exit ${w.exit}, thief got ${g(got)}`);
        const over = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'),
            R.withdrawFeesBody(escrow, thief.address));
        console.log(`  [escrow]       a second WithdrawFees for the escrowed ${g(escrow)}: exit ${over.exit} (F-5 holds)`);
        expect(over.exit).not.toBe(0);

        // 2. halt the sales channel two independent ways
        await bc.loadFrom(snap);
        const ct = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setCommitTimingBody(3599, 3600));
        const np = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setNormalizationPolicyBody(0xbadn));
        console.log(`  [halt sales]   SetCommitTiming(3599,3600) exit ${ct.exit};`
            + ` SetNormalizationPolicy(new) exit ${np.exit} (kills every outstanding attestation)`);

        // 3. permanently re-price the namespace
        await bc.loadFrom(snap);
        const before2 = await num(bc, s.registrar, 'priceRegister', [2, 1]);
        for (const [tier, price] of [[2, '80'], [3, '60'], [4, '20'], [5, '12'], [6, '6']] as [number, string][])
            await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setFirstYearPriceBody(tier, GRAM(price)));
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setPermanentPriceBody(GRAM('4000')));
        const lp = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.lockPricesBody());
        const after2 = await num(bc, s.registrar, 'priceRegister', [2, 1]);
        console.log(`  [reprice]      every tier to its CEIL then LockPrices: p2 ${g(before2)} -> ${g(after2)}`
            + `, lock exit ${lp.exit} — IRREVERSIBLE, no key can undo it`);
        const undo = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setFirstYearPriceBody(2, GRAM('20')));
        console.log(`                 a recovered admin trying to undo it: exit ${undo.exit}`);
        expect(undo.exit).toBe(447);

        // 3b. the same lever pointed the other way
        await bc.loadFrom(snap);
        for (const [tier, price] of [[2, '5'], [3, '3.75'], [4, '1.25'], [5, '0.75'], [6, '0.375']] as [number, string][])
            await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setFirstYearPriceBody(tier, GRAM(price)));
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setPermanentPriceBody(GRAM('250')));
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.lockPricesBody());
        console.log(`  [underprice]   every tier to its FLOOR then LockPrices: p2 now ${g(await num(bc, s.registrar, 'priceRegister', [2, 1]))}`
            + ` and permanent singles cost ${g(await num(bc, s.registrar, 'permanentPrice'))} FOREVER`);

        // 4. divert revenue
        await bc.loadFrom(snap);
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setPartnerBody(thief.address, 3000));
        await sendFrom(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setReferralBpsBody(2000));
        const tb2 = await bal(bc, thief.address);
        await register(s, NAMES.C, 2, alice);
        console.log(`  [divert]       SetPartner(thief,30%): thief earns ${g((await bal(bc, thief.address)) - tb2)}`
            + ' on the very next sale, with no timelock');

        // 5. close the migration escape hatch
        await bc.loadFrom(snap);
        const li = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.lockImportsBody());
        console.log(`  [lock imports] exit ${li.exit} — AdminImport closed forever; this is the documented`);
        console.log('                 escape from an NFT-layer divergence (see the AdoptItem header)');
        await bc.loadFrom(snap);
    }, 600000);

    it('H2 T+48h: the signer key is the only thing between a stolen admin key and free issuance', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const thief = await bc.treasury('thief');
        const alice = await bc.treasury('alice');
        await wire(s);
        // a LIVE name, registered honestly BEFORE the key is stolen
        const { h: hLive } = await register(s, NAMES.A, 2, alice);
        // a name the thief wants, still unregistered
        const h = regNameHash(NAMES.C), c = uriSuffixCell(NAMES.C);
        // step 0: AdminMint with the HONEST signer's key is impossible for the thief
        const badSig = Buffer.alloc(64, 0);
        const t0 = await drive(bc, s.admin.address, s.registrar, GRAM('1'),
            R.adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, sigValidUntil: sigUntil(bc),
                owner: thief.address, name: NAMES.C, content: c, signature: badSig }));
        console.log(`  T+0    AdminMint with a forged attestation: exit ${t0.exit} (signer key required)`);
        expect(t0.exit).not.toBe(0);

        // step 1: rotate the signer to a key the thief controls. STAGED 48h.
        const tk = keyPairFromSeed(Buffer.alloc(32, 0x66));
        const u = await drive(bc, s.admin.address, s.registrar, GRAM('0.3'),
            R.updateSignerBody(tk.publicKey, R.signSignerRotation(tk.secretKey, tk.publicKey, s.registrar)));
        const ps = await bc.runGetMethod(s.registrar, 'pendingSigner', []);
        ps.stackReader.readBigNumber();
        const at = ps.stackReader.readBigNumber();
        console.log(`  T+0    UpdateSigner(thiefKey): exit ${u.exit}; matures at ${at}`
            + ` = T+${(Number(at) - bc.now!) / 3600}h, and is PUBLIC for that whole window`);
        expect(Number(at) - bc.now!).toBe(TL);
        // early apply refused
        const early = await drive(bc, thief.address, s.registrar, GRAM('0.3'), R.applySignerBody());
        console.log(`  T+0    ApplySigner (permissionless): exit ${early.exit}`);
        bc.now! += TL + 1;
        const ap = await drive(bc, thief.address, s.registrar, GRAM('0.3'), R.applySignerBody());
        console.log(`  T+48h  ApplySigner: exit ${ap.exit}, changed ${ap.changed}`);
        expect(ap.exit).toBe(0);
        // now the thief can mint any AVAILABLE name for free
        const sig = R.signAttestationV2(h, 2, c, tk.secretKey, sigUntil(bc), s.registrar,
                                        s.admin.address, 0n, ATT_PURPOSE.adminMint);   // R24-1: admin-sent
        const m = await drive(bc, s.admin.address, s.registrar, GRAM('1'),
            R.adminMintBody({ nameHash: h, emojiCount: 2, numYears: 5, sigValidUntil: sigUntil(bc),
                owner: thief.address, name: NAMES.C, content: c, signature: sig }));
        const reg1 = (await num(bc, s.registrar, 'isRegistered', [h])) !== 0n;
        console.log(`  T+48h  AdminMint(free, 5y): exit ${m.exit}, name now registered: ${reg1}`);
        if (reg1) {
            const owner = (await bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
                .stackReader.readAddress();
            console.log(`         owner is the thief: ${owner.toString() === thief.address.toString()}`);
        }
        expect(m.exit).toBe(0);
        // ...but NOT a name someone already holds
        const c2 = uriSuffixCell(NAMES.A);
        const sig2 = R.signAttestationV2(hLive, 2, c2, tk.secretKey, sigUntil(bc), s.registrar,
                                         s.admin.address, 0n, ATT_PURPOSE.adminMint);   // R24-1
        const seize = await drive(bc, s.admin.address, s.registrar, GRAM('1'),
            R.adminMintBody({ nameHash: hLive, emojiCount: 2, numYears: 5, sigValidUntil: sigUntil(bc),
                owner: thief.address, name: NAMES.A, content: c2, signature: sig2 }));
        const stillAlice = (await bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: hLive } as any]))
            .stackReader.readAddress();
        console.log(`  T+48h  AdminMint over a LIVE name: exit ${seize.exit}; owner still alice: `
            + `${stillAlice.toString() === alice.address.toString()}`);
        expect(stillAlice.toString()).toBe(alice.address.toString());
        const imp = await drive(bc, s.admin.address, s.registrar, GRAM('1'),
            R.adminImportBody({ nameHash: hLive, emojiCount: 2, expiresAt: bc.now! + YEAR,
                sigValidUntil: sigUntil(bc), owner: thief.address, name: NAMES.A, content: c2,
                signature: R.signAttestationV2(hLive, 2, c2, tk.secretKey, sigUntil(bc), s.registrar,
                                               s.admin.address, 0n, ATT_PURPOSE.adminImport) }));   // R24-1
        console.log(`  T+48h  AdminImport over a LIVE name: exit ${imp.exit} (assertAvailableForIssue holds)`);
        expect(imp.exit).not.toBe(0);
    }, 600000);

    it('H3 collection admin: what it can do to a holder, and how fast', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const thief = await bc.treasury('thief');
        await wire(s);
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: N.lockHandoverBody() });
        const snap = bc.snapshot();

        // T+0: seize an UNMINTED name's item
        const hFree = regNameHash(NAMES.D);
        const m = await drive(bc, s.admin.address, s.collection, GRAM('0.3'),
            N.mintBody({ nameHash: hFree, owner: thief.address, expiresAt: bc.now! + 9 * YEAR,
                isReserved: false, emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell(NAMES.D) }));
        const d = await bc.runGetMethod(s.itemAddr(hFree), 'get_nft_data', []);
        d.stackReader.readBoolean(); d.stackReader.readBigNumber(); d.stackReader.readAddress();
        console.log(`  T+0  Mint onto an unminted nameHash: exit ${m.exit}, item owner = thief:`
            + ` ${d.stackReader.readAddressOpt()?.toString() === thief.address.toString()}`);
        console.log('       (R13X-2 stamps syncNonce 0, so the registry never follows it — but the');
        console.log('        NFT exists, is listable on a marketplace and the registry says AVAILABLE)');
        console.log('       registrar isAvailable:', (await num(bc, s.registrar, 'isAvailable', [hFree])) !== 0n);

        // T+0: inflate a live holder's term (C7)
        await bc.loadFrom(snap);
        const e0 = (await bc.runGetMethod(item, 'get_name_record', [])).stackReader.readNumber();
        const ue = await drive(bc, s.admin.address, s.collection, GRAM('0.3'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: bc.now! + 10 * YEAR, syncNonce: 1 }));
        const e1 = (await bc.runGetMethod(item, 'get_name_record', [])).stackReader.readNumber();
        console.log(`  T+0  UpdateExpiryReq(+10y) on a LIVE holder's item: exit ${ue.exit},`
            + ` ${e0} -> ${e1}; extend-only, so NOTHING can pull it back`);

        // T+48h: royalty + artwork
        await bc.loadFrom(snap);
        await sendFrom(bc, s.admin.address, s.collection, GRAM('0.3'),
            N.setRoyaltyBody({ numerator: 30, denominator: 100, destination: thief.address }));
        await sendFrom(bc, s.admin.address, s.collection, GRAM('0.3'),
            N.setContentBody(N.offchainContentCell('https://thief/c.json'), N.uriPrefixCell('https://thief/i/')));
        bc.now! += N.COLLECTION_HANDOVER_TIMELOCK + 10;
        const ar = await drive(bc, thief.address, s.collection, GRAM('0.3'), N.applyRoyaltyBody());
        const ac = await drive(bc, thief.address, s.collection, GRAM('0.3'), N.applyContentBody());
        const rp = await bc.runGetMethod(s.collection, 'royalty_params', []);
        const n0 = rp.stackReader.readBigNumber(), d0 = rp.stackReader.readBigNumber();
        console.log(`  T+48h ApplyRoyalty (PERMISSIONLESS) exit ${ar.exit}: royalty now ${n0}/${d0} to the thief`);
        console.log(`  T+48h ApplyContent (PERMISSIONLESS) exit ${ac.exit}: every name's metadata repointed`);
        expect(Number(n0) * 10000 / Number(d0)).toBe(3000);

        // what it CANNOT do
        await bc.loadFrom(snap);
        const over = await drive(bc, s.admin.address, s.collection, GRAM('0.3'),
            N.mintBody({ nameHash: h, owner: thief.address, expiresAt: bc.now! + YEAR,
                isReserved: false, emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell(NAMES.A) }));
        const dd = await bc.runGetMethod(item, 'get_nft_data', []);
        dd.stackReader.readBoolean(); dd.stackReader.readBigNumber(); dd.stackReader.readAddress();
        const own = dd.stackReader.readAddressOpt();
        console.log(`  T+0  Mint over a LIVE item: collection exit ${over.exit}, item exit`
            + ` ${exitOf(over.res, item)}, owner still alice: ${own?.toString() === alice.address.toString()}`);
        expect(own?.toString()).toBe(alice.address.toString());
    }, 600000);

    it('H4 what a stolen key can NOT do — the properties that survive', async () => {
        const s = await deployStack({ withResolver: false });
        const bc = s.bc;
        legacyFees(bc);
        const alice = await bc.treasury('alice');
        const bob = await bc.treasury('bob');
        const thief = await bc.treasury('thief');
        await wire(s);
        const { h } = await register(s, NAMES.A, 2, alice);
        const item = s.itemAddr(h);
        await bob.send({ to: s.registrar, value: GRAM('0.15'),
            body: R.commitBody(R.commitmentHash(regNameHash(NAMES.B), 5n, bob.address)) });
        const checks: [string, () => Promise<any>][] = [
            ['repoint the live collection', async () =>
                drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.setNftCollectionBody(thief.address))],
            ['take a live name via AdminMint', async () => {
                const c = uriSuffixCell(NAMES.A);
                return drive(bc, s.admin.address, s.registrar, GRAM('1'), R.adminMintBody({
                    nameHash: h, emojiCount: 2, numYears: 1, sigValidUntil: sigUntil(bc), owner: thief.address,
                    name: NAMES.A, content: c,
                    signature: attest(h, 2, c, s.signer.secretKey, sigUntil(bc), s.registrar,
                                      s.admin.address, 0n, ATT_PURPOSE.adminMint) }));   // R24-1
            }],
            ['transfer a holder\'s NFT', async () =>
                drive(bc, s.admin.address, item, GRAM('0.5'),
                    N.transferBody({ newOwner: thief.address, responseDestination: thief.address, forwardAmount: 0n }))],
            ['write a holder\'s TEP-81 record', async () =>
                drive(bc, s.admin.address, item, GRAM('0.3'),
                    N.itemSetRecordBody({ category: V.CATEGORY_WALLET, record: V.walletRecordCell(thief.address) }))],
            ['shorten a holder\'s term', async () => {
                const before = (await bc.runGetMethod(item, 'get_name_record', [])).stackReader.readNumber();
                const r = await drive(bc, s.admin.address, s.collection, GRAM('0.3'),
                    N.updateExpiryBody({ nameHash: h, newExpiresAt: bc.now! + 60, syncNonce: 1 }));
                const after = (await bc.runGetMethod(item, 'get_name_record', [])).stackReader.readNumber();
                return { exit: `${r.exit}/item ${exitOf(r.res, item)}`, changed: before !== after };
            }],
            ['cancel a bid-on auction', async () => {
                const hA = regNameHash(NAMES.S1), c = uriSuffixCell(NAMES.S1);
                await s.admin.send({ to: s.registrar, value: GRAM('1'), body: R.startAuctionBody({
                    nameHash: hA, emojiCount: 1, numYears: 1, startBid: R.MIN_AUCTION_START_BID,
                    duration: 86400, sigValidUntil: sigUntil(bc), name: NAMES.S1, content: c,
                    signature: attest(hA, 1, c, s.signer.secretKey, sigUntil(bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
                await bob.send({ to: s.registrar, value: GRAM('200'), body: R.placeBidBody(hA) });
                return drive(bc, s.admin.address, s.registrar, GRAM('0.3'), R.cancelAuctionBody(hA));
            }],
            ['delete another user\'s commitment', async () =>
                drive(bc, s.admin.address, s.registrar, GRAM('0.05'),
                    R.sweepCommitmentBody(R.commitmentHash(regNameHash(NAMES.B), 5n, bob.address)))],
        ];
        console.log('\n  attempt                              | exit | state changed');
        for (const [label, fn] of checks) {
            const r = await fn();
            console.log(`  ${label.padEnd(36)} | ${String(r.exit).padStart(4)} | ${r.changed}`);
        }
        const stillAlice = (await bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress();
        expect(stillAlice.toString()).toBe(alice.address.toString());
    }, 600000);
});
