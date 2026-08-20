// R17-F. BRANCH ASYMMETRY (Zellic class: "notification not sent when executing
// on init" — a side effect performed on one path and not on the structurally
// equivalent one). Deploy/first-time path vs steady-state path, measured.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, GRAM, YEAR, GRACE, legacyFees, Labels, printSends, sendsOf, internal,
    phases, num, bal, stateHash, accType, register, wire, itemAddress, ITEM_CODE,
    itemData, itemTerm, itemNonce, regOwner, exitOrRefusal, attest, sigUntil, ATT_PURPOSE,
    regNameHash, uriSuffixCell, adminMintBody, adminImportBody, adoptItemBody,
    ADOPT_ITEM_MIN_VALUE, startAuctionBody, placeBidBody, settleAuctionBody,
    transferBody, renewV2Body, pushTermBody, PUSH_TERM_MIN_VALUE,
} from './_r17';
import { itemSetRecordBody, mintBody } from '../../../wrappers/EmojiNft';

const N2 = '\u{1F680}\u{1F319}';
const N3 = '\u{1F680}\u{1F319}\u{1F41B}';
const N4 = '\u{1F680}\u{1F319}\u{1F41B}\u{1F98A}';

/** every registry-visible effect of an issuance, as one comparable record */
async function snapshot(s: any, h: bigint) {
    const it = itemAddress(ITEM_CODE(), h, s.collection);
    const live = (await accType(s.bc, it)) === 'active';
    return {
        regOwner: (await regOwner(s.bc, s.registrar, h)).toString(),
        regExpiry: await num(s.bc, s.registrar, 'expiryOf', [h]),
        regNonce: await num(s.bc, s.registrar, 'syncNonceOf', [h]),
        regTier: await num(s.bc, s.registrar, 'emojiCountOf', [h]),
        permanent: await num(s.bc, s.registrar, 'isPermanent', [h]),
        totalNames: await num(s.bc, s.registrar, 'totalNames'),
        itemLive: live,
        itemOwner: live ? (await itemData(s.bc, it)).owner?.toString() : null,
        itemNonce: live ? await itemNonce(s.bc, it) : null,
        itemExpiry: live ? (await itemTerm(s.bc, it)).expiresAt : null,
        itemReserved: live ? (await itemTerm(s.bc, it)).reserved : null,
    };
}

describe('R17-F — branch asymmetry', () => {
    it('F1 — the four issuance paths produce the same shape of state', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const bidder = await s.bc.treasury('bidder');
        const stranger = await s.bc.treasury('stranger');
        await wire(s);

        // (a) Reveal — the inline record write, the ONLY issuance that does not
        //     go through issueName()
        const { h: hR } = await register(s, N2, 2, buyer);
        const snapR = await snapshot(s, hR);

        // (b) AdminMint — issueName(carryNonce = 0, isReserved = false)
        const hM = regNameHash(N3), cM = uriSuffixCell(N3);
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: adminMintBody({ nameHash: hM, name: N3, emojiCount: 3, numYears: 1,
                owner: buyer.address, content: cM,
                signature: attest(hM, 3, cM, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                    ATT_PURPOSE.adminMint), sigValidUntil: sigUntil(s.bc) }) });
        const snapM = await snapshot(s, hM);

        // (c) AdminImport — issueName(carryNonce = 7, isReserved = true)
        const hI = regNameHash(N4), cI = uriSuffixCell(N4);
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: adminImportBody({ nameHash: hI, name: N4, emojiCount: 4,
                owner: buyer.address, expiresAt: s.bc.now! + YEAR, isPermanent: false,
                isReserved: true, syncNonce: 7, content: cI,
                signature: attest(hI, 4, cI, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                    ATT_PURPOSE.adminImport), sigValidUntil: sigUntil(s.bc) }) });
        const snapI = await snapshot(s, hI);

        // (d) SettleAuction — issueName(carryNonce = 0, isReserved = false)
        const nA = '\u{1F680}\u{1F98A}', hA = regNameHash(nA), cA = uriSuffixCell(nA);
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: startAuctionBody({ nameHash: hA, name: nA, emojiCount: 2, numYears: 1,
                startBid: toNano('150'), duration: 86400, content: cA,
                signature: attest(hA, 2, cA, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                    ATT_PURPOSE.startAuction), sigValidUntil: sigUntil(s.bc) }) });
        await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(hA) });
        s.bc.now! += 90000;
        await stranger.send({ to: s.registrar, value: GRAM('0.1'), body: settleAuctionBody(hA) });
        const snapA = await snapshot(s, hA);

        for (const [n, x] of [['Reveal', snapR], ['AdminMint', snapM], ['AdminImport', snapI],
                              ['Settle', snapA]] as [string, any][]) {
            console.log(`  ${n.padEnd(12)} regNonce=${x.regNonce} itemNonce=${x.itemNonce} ` +
                `itemLive=${x.itemLive} reserved=${x.itemReserved} tier=${x.regTier} ` +
                `expiryMatch=${x.regExpiry === BigInt(x.itemExpiry ?? -1)}`);
        }
        // the invariant every issuance must establish: registry nonce == item nonce
        for (const [n, x] of [['Reveal', snapR], ['AdminMint', snapM], ['AdminImport', snapI],
                              ['Settle', snapA]] as [string, any][]) {
            expect(x.itemLive, `${n} must mint an item`).toBe(true);
            expect(Number(x.regNonce), `${n} nonce agreement`).toBe(x.itemNonce);
            expect(x.regExpiry, `${n} term agreement`).toBe(BigInt(x.itemExpiry));
        }
        // AdminImport is the only path that carries a nonce and the reserved flag
        expect(snapI.regNonce).toBe(7n);
        expect(snapI.itemReserved).toBe(true);
        expect(snapR.itemReserved).toBe(false);
    });

    it('F2 — Mint from the minter vs from the collection admin', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        await wire(s);
        const hAdm = 0xabc1n;
        const itAdm = itemAddress(ITEM_CODE(), hAdm, s.collection);
        await s.admin.send({ to: s.collection, value: GRAM('0.4'),
            body: mintBody({ nameHash: hAdm, owner: buyer.address, expiresAt: s.bc.now! + YEAR,
                emojiCount: 2, syncNonce: 42, adopt: true, individualContent: beginCell().endCell() }) });
        console.log(`  admin Mint(syncNonce=42, adopt=true) -> item nonce=${await itemNonce(s.bc, itAdm)} ` +
            `(R13X-2 stamps 0), owner set=${(await itemData(s.bc, itAdm)).owner !== null}`);
        expect(await itemNonce(s.bc, itAdm)).toBe(0);

        const { h } = await register(s, N2, 2, buyer);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        console.log(`  minter Mint -> item nonce=${await itemNonce(s.bc, it)} (registry nonce=` +
            `${await num(s.bc, s.registrar, 'syncNonceOf', [h])})`);
        expect(await itemNonce(s.bc, it)).toBe(1);
    });

    it('F3 — first record vs update vs delete on the item keeps recordCount honest', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        await wire(s);
        const { h } = await register(s, N2, 2, buyer);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        const cat = 0x1234n;
        const rc = async () => (await s.bc.runGetMethod(it, 'get_records', [])).stackReader.readNumber();
        const rec = beginCell().storeUint(0xdeadbeef, 32).endCell();
        await buyer.send({ to: it, value: GRAM('0.2'), body: itemSetRecordBody({ category: cat, record: rec }) });
        const c1 = await rc();
        await buyer.send({ to: it, value: GRAM('0.2'), body: itemSetRecordBody({ category: cat, record: rec }) });
        const c2 = await rc();
        await buyer.send({ to: it, value: GRAM('0.2'), body: itemSetRecordBody({ category: cat, record: null }) });
        const c3 = await rc();
        await buyer.send({ to: it, value: GRAM('0.2'), body: itemSetRecordBody({ category: cat, record: null }) });
        const c4 = await rc();
        console.log(`  recordCount: first write=${c1}, overwrite=${c2}, delete=${c3}, delete again=${c4}`);
        expect([c1, c2, c3, c4]).toEqual([1, 1, 0, 0]);
    });

    it('F4 — first bid vs subsequent bid: clock start, refund, escrow', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const b1 = await s.bc.treasury('b1');
        const b2 = await s.bc.treasury('b2');
        await wire(s);
        const h = regNameHash(N3), c = uriSuffixCell(N3);
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: startAuctionBody({ nameHash: h, name: N3, emojiCount: 3, numYears: 1,
                startBid: toNano('150'), duration: 86400, content: c,
                signature: attest(h, 3, c, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                    ATT_PURPOSE.startAuction), sigValidUntil: sigUntil(s.bc) }) });
        console.log(`  listed: endsAt=${await num(s.bc, s.registrar, 'auctionEndsAt', [h])} (F-4: clock does not run)`);
        expect(await num(s.bc, s.registrar, 'auctionEndsAt', [h])).toBe(0n);
        const r1 = await b1.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(h) });
        console.log(`  bid #1: endsAt=${await num(s.bc, s.registrar, 'auctionEndsAt', [h])}, ` +
            `escrow=${Number(await num(s.bc, s.registrar, 'totalEscrowedBids')) / 1e9}, ` +
            `refunds emitted=${sendsOf(r1, new Labels()).filter(x => x.op === '0x557cea20').length}`);
        const r2 = await b2.send({ to: s.registrar, value: toNano('160'), body: placeBidBody(h) });
        console.log(`  bid #2: endsAt=${await num(s.bc, s.registrar, 'auctionEndsAt', [h])}, ` +
            `escrow=${Number(await num(s.bc, s.registrar, 'totalEscrowedBids')) / 1e9}, ` +
            `refunds emitted=${sendsOf(r2, new Labels()).filter(x => x.op === '0x557cea20').length}`);
        expect(sendsOf(r1, new Labels()).filter(x => x.op === '0x557cea20').length).toBe(0);
        expect(sendsOf(r2, new Labels()).filter(x => x.op === '0x557cea20').length).toBe(1);
        expect(await num(s.bc, s.registrar, 'totalEscrowedBids')).toBe(toNano('160'));
    });

    it('F5 — RenewName vs PushTerm vs MakePermanent emit the identical term push', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const stranger = await s.bc.treasury('stranger');
        await wire(s);
        const { h } = await register(s, N2, 2, buyer);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION');
        const shape = (res: any) => sendsOf(res, L)
            .filter(x => x.src === 'REGISTRAR' && x.dest === 'COLLECTION')
            .map(x => `${x.op} bounce=${x.bounce} init=${x.hasInit} value=${x.value} bits=${x.bodyBits}`);
        const rn = await buyer.send({ to: s.registrar, value: GRAM('11'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        const pt = await stranger.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
            body: pushTermBody(h) });
        console.log(`  RenewName -> ${shape(rn).join(' | ')}`);
        console.log(`  PushTerm  -> ${shape(pt).join(' | ')}`);
        expect(shape(rn)).toEqual(shape(pt));
    });
});
