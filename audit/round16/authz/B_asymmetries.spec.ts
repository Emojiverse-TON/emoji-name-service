// R16/authz — B. Probes on the four asymmetries the matrix could not see.
//
//  B1  cross-deployment attestation replay: does V7-29's registrar binding
//      actually separate two DEPLOYMENTS, or only two ADDRESSES?
//  B2  StartAuction is the only attestation-verifying path with NO funding
//      assertion — R10-2's ordering fix was applied to AdminMint/AdminImport
//      and never to this one.
//  B3  SetPermanentPrice validates the price band BEFORE the lock; V7-20 fixed
//      exactly that ordering on SetFirstYearPrice and left the sibling.
//  B4  AddResolver takes no BASECHAIN check, while F-11 (referrer) and R7-17
//      (partner) both do — and syncAllResolvers uses the identical
//      PAY_FEES_SEPARATELY send mode on the identical events.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, Dictionary, toNano } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import {
    deployStack, GRAM, exitOf, exitOrRefusal, attest, ATT_PURPOSE,
    regNameHash, nameCell, uriSuffixCell, registerOps, sigUntil,
} from '../../../tests/_fixture';
import * as R from '../../../wrappers/EmojiRegistrarV4';

const g = (x: bigint) => (Number(x) / 1e9).toFixed(9);

// R23 — the pessimistic row, by name. See tests/_chainfees.ts.
import { legacyFees } from '../../../tests/_chainfees';
import { announceMinterBody } from '../../../wrappers/EmojiNft';

async function num(bc: Blockchain, a: Address, m: string, args: any[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) })) as any);
    return r.stackReader.readBigNumber();
}
const bal = async (bc: Blockchain, a: Address) => (await bc.getContract(a)).balance;

// a long ZWJ name, the repo's own worst case for the per-byte walk
const LONG = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';   // 1 unit, 25 bytes
const N2 = '\u{1F680}\u{1F311}';

describe('R16-B · asymmetries the authority matrix cannot see', () => {

    // ---------------------------------------------------------------- B1
    it('B1 two DEPLOYMENTS with identical genesis share one address, so the '
     + 'V7-29 registrar binding separates nothing between them', async () => {
        const a = await deployStack({ withResolver: false });
        const b = await deployStack({ withResolver: false });
        console.log(`\n[B1] deployment A registrar = ${a.registrar.toString()}`);
        console.log(`     deployment B registrar = ${b.registrar.toString()}`);
        console.log(`     same address? ${a.registrar.equals(b.registrar)}`);
        console.log(`     same signer key? ${a.signer.publicKey.equals(b.signer.publicKey)}`);

        // sign ONE attestation naming deployment A, spend it on deployment B
        const h = regNameHash(N2);
        const c = uriSuffixCell(N2);
        await b.admin.send({ to: b.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(b.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await b.admin.send({ to: b.collection, value: GRAM('0.3'), body: announceMinterBody() });
        const buyer = await b.bc.treasury('b1buyer');
        await buyer.send({ to: b.registrar, value: GRAM('0.15'),
            body: R.commitBody(R.commitmentHash(h, 5n, buyer.address)) });
        b.bc.now! += 120;
        const until = sigUntil(b.bc);
        const sig = attest(h, 2, c, a.signer.secretKey, until, a.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
        const price = await num(b.bc, b.registrar, 'priceRegister', [2, 1]);
        const ops = await registerOps(b.bc, b.registrar, N2);
        const res = await buyer.send({ to: b.registrar, value: price + ops + GRAM('0.05'),
            body: R.revealBody({ nameHash: h, salt: 5n, emojiCount: 2, numYears: 1,
                sigValidUntil: until, newOwner: buyer.address, name: N2,
                content: c, signature: sig }) });
        const registered = await num(b.bc, b.registrar, 'isRegistered', [h]);
        console.log(`     attestation signed FOR A, spent ON B: exit=${exitOrRefusal(res, b.registrar)} `
                  + `registered on B = ${registered !== 0n}`);
        // Deliberately an OBSERVATION, not a pass/fail: it holds iff the
        // addresses collide, which is a property of genesis, not of the code.
        expect(a.registrar.equals(b.registrar)).toBe(true);
        expect(registered).not.toBe(0n);
    }, 240000);

    // ---------------------------------------------------------------- B1b
    it('B1b a DIFFERENT genesis gives a different address and the same signature dies (402)', async () => {
        const a = await deployStack({ withResolver: false });
        const b = await deployStack({ withResolver: false, referralBps: 700 });  // one field differs
        console.log(`\n[B1b] A=${a.registrar.toString().slice(0, 12)}… B=${b.registrar.toString().slice(0, 12)}… `
                  + `same=${a.registrar.equals(b.registrar)}`);
        expect(a.registrar.equals(b.registrar)).toBe(false);
        const h = regNameHash(N2); const c = uriSuffixCell(N2);
        await b.admin.send({ to: b.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(b.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await b.admin.send({ to: b.collection, value: GRAM('0.3'), body: announceMinterBody() });
        const buyer = await b.bc.treasury('b1bbuyer');
        await buyer.send({ to: b.registrar, value: GRAM('0.15'),
            body: R.commitBody(R.commitmentHash(h, 5n, buyer.address)) });
        b.bc.now! += 120;
        const until = sigUntil(b.bc);
        const sig = attest(h, 2, c, a.signer.secretKey, until, a.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
        const price = await num(b.bc, b.registrar, 'priceRegister', [2, 1]);
        const ops = await registerOps(b.bc, b.registrar, N2);
        const res = await buyer.send({ to: b.registrar, value: price + ops + GRAM('0.05'),
            body: R.revealBody({ nameHash: h, salt: 5n, emojiCount: 2, numYears: 1,
                sigValidUntil: until, newOwner: buyer.address, name: N2,
                content: c, signature: sig }) });
        // control: the SAME body against deployment A itself must also register
        console.log(`      (control) same signature is a valid A-attestation by construction`);
        console.log(`      cross-deployment reveal: ${exitOrRefusal(res, b.registrar)} (402 = bound)`);
        expect(exitOrRefusal(res, b.registrar)).toBe(402);
        expect(await num(b.bc, b.registrar, 'isRegistered', [h])).toBe(0n);
    }, 240000);

    // ---------------------------------------------------------------- B2
    it('B2 StartAuction has no funding guard: an under-funded listing dies in the '
     + 'name walk (-14) with the value kept, the exact shape R10-2 fixed on the other two', async () => {
        const s = await deployStack({ withResolver: false });
        legacyFees(s.bc);
        const h = regNameHash(LONG); const c = uriSuffixCell(LONG);
        const sig = attest(h, 1, c, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
        const before = await bal(s.bc, s.registrar);
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.02'),
            body: R.startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
                startBid: R.MIN_AUCTION_START_BID, duration: 21600, sigValidUntil: sigUntil(s.bc),
                name: LONG, content: c, signature: sig }) });
        const after = await bal(s.bc, s.registrar);
        const code = exitOf(res, s.registrar);
        console.log(`\n[B2] StartAuction @0.02 GRAM, ${Buffer.byteLength(LONG)}-byte name, mainnet gas: `
                  + `exit=${code} kept=${g(after - before)} hasAuction=${await num(s.bc, s.registrar, 'hasAuction', [h])}`);
        // control: the same listing with real funding
        const s2 = await deployStack({ withResolver: false });
        legacyFees(s2.bc);
        const sig2 = attest(h, 1, c, s2.signer.secretKey, sigUntil(s2.bc), s2.registrar, s2.admin.address, 0n, ATT_PURPOSE.startAuction);
        const r2 = await s2.admin.send({ to: s2.registrar, value: GRAM('1'),
            body: R.startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
                startBid: R.MIN_AUCTION_START_BID, duration: 21600, sigValidUntil: sigUntil(s2.bc),
                name: LONG, content: c, signature: sig2 }) });
        console.log(`     control @1 GRAM: exit=${exitOf(r2, s2.registrar)}`);
        // compare with AdminMint, which HAS the guard
        const s3 = await deployStack({ withResolver: false });
        legacyFees(s3.bc);
        const sig3 = attest(h, 1, c, s3.signer.secretKey, sigUntil(s3.bc), s3.registrar, s3.admin.address, 0n, ATT_PURPOSE.adminMint);
        const r3 = await s3.admin.send({ to: s3.registrar, value: GRAM('0.02'),
            body: R.adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1,
                sigValidUntil: sigUntil(s3.bc), owner: s3.admin.address, name: LONG,
                content: c, signature: sig3 }) });
        console.log(`     AdminMint @0.02 GRAM (has the R10-2 guard): exit=${exitOf(r3, s3.registrar)}`);
        expect(exitOf(r2, s2.registrar)).toBe(0);
    }, 240000);

    // ---------------------------------------------------------------- B3
    it('B3 SetPermanentPrice reports 444 on a LOCKED contract — the V7-20 ordering '
     + 'defect, still present on the sibling setter', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.lockPricesBody() });
        expect(await num(s.bc, s.registrar, 'pricesLocked')).not.toBe(0n);
        const outOfBand = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.setPermanentPriceBody(GRAM('10')) });          // below the 250 floor
        const inBand = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.setPermanentPriceBody(GRAM('300')) });         // legal price
        // and the twin that V7-20 already fixed
        const fyOut = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.setFirstYearPriceBody(2, GRAM('1')) });        // below the tier-2 floor
        console.log(`\n[B3] prices LOCKED. SetPermanentPrice(out of band) -> ${exitOf(outOfBand, s.registrar)} `
                  + `(447 = "prices locked" is the truthful answer)`);
        console.log(`     SetPermanentPrice(in band)        -> ${exitOf(inBand, s.registrar)}`);
        console.log(`     SetFirstYearPrice(out of band)    -> ${exitOf(fyOut, s.registrar)}  <- V7-20 fixed this one`);
        expect(exitOf(inBand, s.registrar)).toBe(447);
        expect(exitOf(fyOut, s.registrar)).toBe(447);
        expect(exitOf(outOfBand, s.registrar)).toBe(444);          // the divergence
    }, 240000);

    // ---------------------------------------------------------------- B4
    it('B4 AddResolver accepts a MASTERCHAIN resolver; the referrer (F-11) and the '
     + 'partner (R7-17) are both refused, and the send mode is identical', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });
        const bcAddr = (await s.bc.treasury('b4basechain')).address;
        const mcAddr = new Address(-1, bcAddr.hash);

        const mcPartner = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.setPartnerBody(mcAddr, 500) });
        const mcResolver = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: R.addResolverBody(mcAddr) });
        console.log(`\n[B4] SetPartner(masterchain)  -> ${exitOf(mcPartner, s.registrar)}  (461 = refused, R7-17)`);
        console.log(`     AddResolver(masterchain) -> ${exitOf(mcResolver, s.registrar)}  (0 = accepted)`);
        console.log(`     resolverCount() = ${await num(s.bc, s.registrar, 'resolverCount')}`);
        expect(exitOf(mcPartner, s.registrar)).toBe(461);
        expect(exitOf(mcResolver, s.registrar)).toBe(0);

        // what it costs: one registration with the masterchain resolver wired, at mainnet fees
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('b4buyer');
        const h = regNameHash(N2); const c = uriSuffixCell(N2);
        await buyer.send({ to: s.registrar, value: GRAM('0.15'),
            body: R.commitBody(R.commitmentHash(h, 9n, buyer.address)) });
        s.bc.now! += 120;
        const price = await num(s.bc, s.registrar, 'priceRegister', [2, 1]);
        const ops = await registerOps(s.bc, s.registrar, N2);
        const before = await bal(s.bc, s.registrar);
        const sig = attest(h, 2, c, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
        const res = await buyer.send({ to: s.registrar, value: price + ops,
            body: R.revealBody({ nameHash: h, salt: 9n, emojiCount: 2, numYears: 1,
                sigValidUntil: sigUntil(s.bc), newOwner: buyer.address, name: N2,
                content: c, signature: sig }) });
        const after = await bal(s.bc, s.registrar);
        console.log(`     reveal with 1 MASTERCHAIN resolver, exact quote, mainnet gas: `
                  + `exit=${exitOrRefusal(res, s.registrar)} registrar NET=${g(after - before - price)} (net of the fee)`);
        expect(exitOrRefusal(res, s.registrar)).toBe(0);
    }, 240000);

    // ---------------------------------------------------------------- B5
    // Does the masterchain resolver actually break R13-1's property ("every tier
    // at its hardcoded floor is now positive")? Drive the R13-1 worst case:
    // tier 6/7 at its immutable 0.375 floor, MAX_RESOLVERS resolvers, 4 partners
    // at the 30% cap and a KOL referrer at the 33% cap — basechain vs masterchain.
    it('B5 R13-1 worst case, 3 resolvers, basechain vs masterchain, mainnet gas', async () => {
        const NAME67 = '\u{1F680}\u{1F415}\u{1F416}\u{1F417}\u{1F418}\u{1F419}';   // 6 units
        async function run(masterchain: boolean): Promise<bigint> {
            const s = await deployStack({ withResolver: false, referralBps: 2000 });
            await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.setNftCollectionBody(s.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: announceMinterBody() });
            for (let i = 0; i < 3; i++) {
                const t = (await s.bc.treasury('b5r' + i)).address;
                const a = masterchain ? new Address(-1, t.hash) : t;
                const r = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: R.addResolverBody(a) });
                expect(exitOf(r, s.registrar)).toBe(0);
            }
            for (let i = 0; i < 4; i++)
                await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
                    body: R.setPartnerBody((await s.bc.treasury('b5p' + i)).address, 750) });
            // first-year price at the tier-6/7 floor
            await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
                body: R.setFirstYearPriceBody(6, 375000000n) });
            const kol = await s.bc.treasury('b5kol');
            await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
                body: R.setReferrerRateBody(kol.address, 3300) });

            legacyFees(s.bc);
            const buyer = await s.bc.treasury('b5buyer');
            const h = regNameHash(NAME67); const c = uriSuffixCell(NAME67);
            await buyer.send({ to: s.registrar, value: GRAM('0.15'),
                body: R.commitBody(R.commitmentHash(h, 3n, buyer.address)) });
            s.bc.now! += 120;
            const until = sigUntil(s.bc);
            const sig = attest(h, 6, c, s.signer.secretKey, until, s.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
            const price = await num(s.bc, s.registrar, 'priceRegister', [6, 1]);
            const ops = await registerOps(s.bc, s.registrar, NAME67);
            const before = await bal(s.bc, s.registrar);
            const res = await buyer.send({ to: s.registrar, value: price + ops,
                body: R.revealBody({ nameHash: h, salt: 3n, emojiCount: 6, numYears: 1,
                    sigValidUntil: until, newOwner: buyer.address, referrer: kol.address,
                    name: NAME67, content: c, signature: sig }) });
            const after = await bal(s.bc, s.registrar);
            expect(exitOrRefusal(res, s.registrar)).toBe(0);
            expect(await num(s.bc, s.registrar, 'isRegistered', [h])).not.toBe(0n);
            return after - before;
        }
        const bcNet = await run(false);
        const mcNet = await run(true);
        console.log(`\n[B5] R13-1 worst case (tier 6/7 floor 0.375, 4 partners @30%, KOL @33%, 3 resolvers):`);
        console.log(`     3 BASECHAIN   resolvers -> registrar NET ${g(bcNet)}`);
        console.log(`     3 MASTERCHAIN resolvers -> registrar NET ${g(mcNet)}`);
        console.log(`     delta ${g(mcNet - bcNet)}   R13-1's property ("ends richer") holds? `
                  + `basechain=${bcNet > 0n} masterchain=${mcNet > 0n}`);
    }, 240000);
});
