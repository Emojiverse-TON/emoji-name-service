// R17 REFUTATION PASS — CANDIDATE 1
// "a permissionless AdoptItem reverses a completed NFT sale"
//
// Everything here is re-derived from the contracts, not copied from the wave-1
// specs. Nothing under contracts/ wrappers/ tests/ scripts/ is touched.
//
// The five questions:
//   (a) is nonce-0-item-transferable-and-adoptable real?
//   (b) what is the COMPLETE set of ways a nonce-0 item comes to exist?
//   (c) for each, how many admin errors deep is it?
//   (d) does AdoptItem reverse a COMPLETED sale, or does something else stop it?
//   (e) is `assert(storage.syncNonce != 0)` in AskTransfer correct + complete?
import { describe, it, expect } from 'vitest';
import { Address, beginCell, toNano } from '@ton/core';
import {
    deployStack, GRAM, YEAR, GRACE, legacyFees, Labels, printSends, internal,
    phases, num, bal, accType, register, wire, itemAddress, ITEM_CODE,
    itemData, itemTerm, itemNonce, regOwner, exitOrRefusal, registerOps, attest, sigUntil,
    ATT_PURPOSE, regNameHash, uriSuffixCell, adoptItemBody, ADOPT_ITEM_MIN_VALUE,
    setNftCollectionBody, transferBody, resyncOwnerBody, adminImportBody, adminMintBody,
    setMinterBody,
} from '../bounce/_r17';
import { mintBody } from '../../../wrappers/EmojiNft';

const NAME  = '\u{1F680}\u{1F319}';        // 🚀🌙  (2 emoji)
const NAME2 = '\u{1F680}\u{1F41B}';        // 🚀🐛
const NAME3 = '\u{1F680}\u{1F319}\u{1F41B}';

const short = (a: any) => (a ? a.toString().slice(0, 10) + '…' : 'null');

describe('C1 — nonce-0 item / AdoptItem sale reversal', () => {

    // ------------------------------------------------------------------ (a)+(d)
    it('C1-1 — D7 path end to end: register-before-wiring, admin Mint repair, sale, reversal', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const alice = await s.bc.treasury('alice');       // registrant / seller
        const bob   = await s.bc.treasury('bob');         // buyer of the NFT
        const mal   = await s.bc.treasury('mallory');     // anyone
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION')
            .add(alice.address, 'alice').add(bob.address, 'bob').add(mal.address, 'mallory');

        // ---- step 1: registrar is LIVE but cfg.nftCollection is still null.
        console.log(`\n  nftCollection before wiring: ${await (async () => {
            try { const r = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
                  return short(r.stackReader.readAddressOpt()); } catch (e: any) { return 'getter?'; }
        })()}`);
        const { h, r: reg } = await register(s, NAME, 2, alice);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        L.add(it, 'item');
        console.log(`  Reveal with a NULL collection: registrar exit ${exitOrRefusal(reg, s.registrar)}, ` +
            `isRegistered=${await num(s.bc, s.registrar, 'isRegistered', [h])}, ` +
            `totalNames=${await num(s.bc, s.registrar, 'totalNames')}, ` +
            `record nonce=${await num(s.bc, s.registrar, 'syncNonceOf', [h])}`);
        console.log(`  item account: ${await accType(s.bc, it)}   <- the buyer paid and got no NFT`);
        expect(exitOrRefusal(reg, s.registrar)).toBe(0);
        expect(await num(s.bc, s.registrar, 'isRegistered', [h])).toBe(-1n);
        expect(await accType(s.bc, it)).not.toBe('active');

        // ---- step 2: THE ADJUDICATION. SetNftCollection on a registry with one name.
        const wireRes = await wire(s);
        console.log(`\n  SetNftCollection(real) with totalNames=1: exit ${exitOrRefusal(wireRes, s.registrar)}` +
            `   [V7-18b first-wiring clause: (nftCollection == null) || (totalNames == 0)]`);
        expect(exitOrRefusal(wireRes, s.registrar)).toBe(0);

        // control: the SECOND SetNftCollection, now that the field is non-null.
        const wire2 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(mal.address) });
        console.log(`  SetNftCollection(other) a second time: exit ${exitOrRefusal(wire2, s.registrar)} ` +
            `(405 = ERR_NAME_TAKEN)   <- this is what the second specialist measured`);
        expect(exitOrRefusal(wire2, s.registrar)).toBe(405);

        // ---- step 3: the SANCTIONED repair (R14-3 AdoptItem) on a never-minted item.
        const ad0 = await mal.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });
        const itemTx0 = ad0.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        console.log(`\n  AdoptItem on a NEVER-MINTED item: registrar exit ${exitOrRefusal(ad0, s.registrar)}, ` +
            `item exit ${(itemTx0?.description as any)?.computePhase?.exitCode} (405 = item ERR_NOT_INIT) ` +
            `-> item account ${await accType(s.bc, it)}, aborted=${(itemTx0?.description as any)?.aborted}`);
        console.log(`     item after the failed adopt: owner=${short((await itemData(s.bc, it)).owner)} ` +
            `nonce=${await itemNonce(s.bc, it)} balance=${(Number(await bal(s.bc, it)) / 1e9).toFixed(6)}`);
        expect((itemTx0?.description as any)?.computePhase?.exitCode).toBe(405);
        expect((await itemData(s.bc, it)).owner).toBeNull();      // still not initialised

        // ---- step 4: the repair that DOES work — a collection-admin Mint.
        const expiry = Number(await num(s.bc, s.registrar, 'expiryOf', [h]));
        const mintRes = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: expiry,
                isReserved: false, emojiCount: 2, syncNonce: 1, adopt: true,
                individualContent: uriSuffixCell(NAME) }) });
        printSends('admin Mint "repair"', mintRes, L);
        console.log(`  item now: ${await accType(s.bc, it)}  owner=${short((await itemData(s.bc, it)).owner)} ` +
            `NONCE=${await itemNonce(s.bc, it)}   (registry nonce ${await num(s.bc, s.registrar, 'syncNonceOf', [h])})`);
        expect(await accType(s.bc, it)).toBe('active');
        expect(await itemNonce(s.bc, it)).toBe(0);          // R13X-2 sentinel, admin origin

        // ---- step 5: is a nonce-0 item transferable? (question (a), first half)
        const tr = await alice.send({ to: it, value: GRAM('0.3'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        printSends('Alice -> Bob transfer of a nonce-0 item', tr, L);
        const regTx = tr.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
        console.log(`  item exit ${exitOrRefusal(tr, it)}   item owner now ${short((await itemData(s.bc, it)).owner)}`);
        console.log(`  relay reached the registrar: ${!!regTx}, registrar exit ` +
            `${(regTx?.description as any)?.computePhase?.exitCode} (silent drop at reg:2714)`);
        console.log(`  REGISTRY owner after the sale: ${short(await regOwner(s.bc, s.registrar, h))}  ` +
            `(alice=${short(alice.address)}, bob=${short(bob.address)})`);
        expect(exitOrRefusal(tr, it)).toBe(0);
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(bob.address.toString());
        expect((regTx?.description as any)?.computePhase?.exitCode).toBe(0);   // silent
        expect((await regOwner(s.bc, s.registrar, h)).toString()).toBe(alice.address.toString());

        // ---- step 5b: does the OTHER heal (ResyncOwner) rescue Bob? It is the
        // documented answer to a dropped relay.
        const rs = await mal.send({ to: it, value: GRAM('0.3'), body: resyncOwnerBody() });
        const regTx2 = rs.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
        console.log(`\n  ResyncOwner (the documented heal): registrar exit ` +
            `${(regTx2?.description as any)?.computePhase?.exitCode}, registry owner still ` +
            `${short(await regOwner(s.bc, s.registrar, h))}  <- nonce 0 is dropped here too`);
        expect((await regOwner(s.bc, s.registrar, h)).toString()).toBe(alice.address.toString());

        // ---- step 6: THE CLAIM. anyone pays ADOPT_ITEM_MIN_VALUE and reverses it.
        const malBefore = await bal(s.bc, mal.address);
        const ad = await mal.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.15'),
            body: adoptItemBody(h) });
        printSends('permissionless AdoptItem after the sale', ad, L);
        const itemTx = ad.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        const cost = malBefore - (await bal(s.bc, mal.address));
        console.log(`  registrar exit ${exitOrRefusal(ad, s.registrar)}, collection exit ` +
            `${(ad.transactions.find((t: any) => t.address?.toString(16).padStart(64, '0') === s.collection.hash.toString('hex'))?.description as any)?.computePhase?.exitCode}` +
            `, item exit ${(itemTx?.description as any)?.computePhase?.exitCode}`);
        console.log(`  ITEM OWNER: bob -> ${short((await itemData(s.bc, it)).owner)}   ` +
            `nonce ${await itemNonce(s.bc, it)}`);
        console.log(`  attacker's total spend: ${(Number(cost) / 1e9).toFixed(9)} GRAM`);
        expect((itemTx?.description as any)?.computePhase?.exitCode).toBe(0);
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(alice.address.toString());
        expect(await itemNonce(s.bc, it)).toBe(1);

        // ---- step 7: is it a one-shot or can Alice re-sell and be re-reversed?
        const tr2 = await alice.send({ to: it, value: GRAM('0.3'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        console.log(`\n  Alice re-sells the now-IN-SYNC item: item exit ${exitOrRefusal(tr2, it)}, ` +
            `registry owner ${short(await regOwner(s.bc, s.registrar, h))}`);
        const ad2 = await mal.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.15'),
            body: adoptItemBody(h) });
        const itemTx2 = ad2.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        console.log(`  AdoptItem replay: item exit ${(itemTx2?.description as any)?.computePhase?.exitCode} ` +
            `(421 = ERR_ALREADY_IN_SYNC) -> owner ${short((await itemData(s.bc, it)).owner)}`);
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(bob.address.toString());
        console.log(`  => the reversal is a ONE-SHOT bound to the nonce-0 window, not a standing primitive.`);
    });

    // ------------------------------------------------------------------ (b)+(c)
    it('C1-2 — the complete provenance of syncNonce 0: only a collection-ADMIN Mint', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const alice = await s.bc.treasury('alice');
        const other = await s.bc.treasury('other');
        await wire(s);

        // route 1 — normal registration (registrar = minter). nonce starts at 1.
        const { h } = await register(s, NAME, 2, alice);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        console.log(`\n  route: normal Reveal        item nonce=${await itemNonce(s.bc, it)} ` +
            `registry nonce=${await num(s.bc, s.registrar, 'syncNonceOf', [h])}`);
        expect(await itemNonce(s.bc, it)).toBe(1);

        // route 2 — AdminImport carrying syncNonce = 0 (F7 says the field is unbounded).
        const h2 = regNameHash(NAME2), c2 = uriSuffixCell(NAME2);
        const until2 = sigUntil(s.bc);
        const imp = await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: adminImportBody({ nameHash: h2, owner: other.address, emojiCount: 2,
                expiresAt: s.bc.now! + YEAR, isPermanent: false, content: c2, syncNonce: 0,
                isReserved: false, name: NAME2, sigValidUntil: until2,
                signature: attest(h2, 2, c2, s.signer.secretKey, until2, s.registrar, s.admin.address, 0n,
                    ATT_PURPOSE.adminImport) }) });
        const it2 = itemAddress(ITEM_CODE(), h2, s.collection);
        console.log(`  route: AdminImport nonce=0  registrar exit ${exitOrRefusal(imp, s.registrar)} ` +
            `item nonce=${await itemNonce(s.bc, it2)} registry nonce=` +
            `${await num(s.bc, s.registrar, 'syncNonceOf', [h2])}   ` +
            `<- issueName's "0 means derive one" clamp`);
        expect(await itemNonce(s.bc, it2)).toBe(1);

        // route 3 — the collection ADMIN mints onto a fresh nameHash.
        const h3 = regNameHash(NAME3);
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h3, owner: other.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 3, syncNonce: 9, adopt: true,
                individualContent: uriSuffixCell(NAME3) }) });
        const it3 = itemAddress(ITEM_CODE(), h3, s.collection);
        console.log(`  route: collection-ADMIN Mint (asked for nonce 9, adopt=true) -> item nonce=` +
            `${await itemNonce(s.bc, it3)}   <- THE ONLY SOURCE OF 0`);
        expect(await itemNonce(s.bc, it3)).toBe(0);

        // route 4 — admin Mint over a LIVE item (the R13X-2 control).
        const over = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: other.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, syncNonce: 1,
                individualContent: uriSuffixCell(NAME) }) });
        const t4 = over.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        console.log(`  route: admin Mint over a LIVE item -> item exit ` +
            `${(t4?.description as any)?.computePhase?.exitCode} (411 ERR_STILL_VALID), nonce still ` +
            `${await itemNonce(s.bc, it)}   <- cannot zero a live item`);
        expect(await itemNonce(s.bc, it)).toBe(1);

        // route 5 — a NEVER-MINTED item address reads nonce 0 but has no owner.
        const hFree = regNameHash('\u{1F41B}\u{1F319}');
        const itFree = itemAddress(ITEM_CODE(), hFree, s.collection);
        console.log(`  route: never-minted item address -> account ${await accType(s.bc, itFree)}; ` +
            `AskTransfer on it would hit ERR_NOT_INIT (405) — not transferable.`);
        expect(await accType(s.bc, itFree)).not.toBe('active');
    });

    // ------------------------------------------------------------------ (d) hard case
    it('C1-3 — reserved nonce-0 items are already immune; lapsed-item route also lands on 0', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        await wire(s);

        // reserved foundation single, seeded by the admin — the DOCUMENTED admin Mint.
        const hR = regNameHash('\u{1F680}');
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: hR, owner: s.admin.address, expiresAt: 0,
                isReserved: true, emojiCount: 1, individualContent: uriSuffixCell('\u{1F680}') }) });
        const itR = itemAddress(ITEM_CODE(), hR, s.collection);
        console.log(`\n  seeded reserved single: nonce=${await itemNonce(s.bc, itR)} ` +
            `reserved=${(await itemTerm(s.bc, itR)).reserved}`);
        const trR = await s.admin.send({ to: itR, value: GRAM('0.3'),
            body: transferBody({ newOwner: bob.address, responseDestination: s.admin.address,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        console.log(`  AskTransfer of a reserved nonce-0 item: exit ${exitOrRefusal(trR, itR)} ` +
            `(403 ERR_RESERVED)  <- the legitimate admin-Mint product is ALREADY non-transferable`);
        expect(exitOrRefusal(trR, itR)).toBe(403);

        // lapsed route: register, let it lapse past grace, admin-Mint over it.
        const { h } = await register(s, NAME, 2, alice);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        s.bc.now! += YEAR + GRACE + 10;
        const relive = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: bob.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, syncNonce: 5,
                individualContent: uriSuffixCell(NAME) }) });
        const tL = relive.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        console.log(`  admin Mint over a POST-GRACE item: item exit ` +
            `${(tL?.description as any)?.computePhase?.exitCode}, nonce ${await itemNonce(s.bc, it)}, ` +
            `owner ${short((await itemData(s.bc, it)).owner)}   (registry owner still ` +
            `${short(await regOwner(s.bc, s.registrar, h))}, registry nonce ` +
            `${await num(s.bc, s.registrar, 'syncNonceOf', [h])})`);
        expect(await itemNonce(s.bc, it)).toBe(0);
        console.log(`  => second route to a live, transferable nonce-0 item, also one admin action deep.`);
    });
});
